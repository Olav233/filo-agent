//! Thread routing and supervision for a single agent process.

mod abort;
mod actor;
mod catalog;
mod compaction;
mod context_recovery;
mod conversation;
mod dedup;
mod echo;
mod export;
mod model_loop;
mod queue;
mod repetition;
mod sessions;
mod skills;
mod tools;

use std::{
    collections::HashMap,
    future::Future,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
};

use filo_protocol::{
    events::{NotificationBody, ThreadEvent, ThreadExited},
    requests::{
        Command, ModelCompleteParams, ThreadDeleteParams, ThreadExportParams, ThreadOpenResult,
        ThreadReadParams, ThreadRenameParams, ThreadResumeParams, ThreadStartParams,
    },
    rpc::RpcError,
    types::{BasePrompt, ModelRef, SeedMode, SessionRef, ThinkingLevel, ThreadOptions},
};
use filo_session::{Journal, Session};
use serde_json::Value;
use tokio::sync::{mpsc, oneshot, watch};

use crate::rpc::{CommandReply, Connection, error};
use actor::{Actor, Mail, Management, TurnInput};
use catalog::Catalog;
use conversation::Conversation;
use model_loop::ModelLoop;
use tools::Tools;

const MAILBOX_CAPACITY: usize = 32;

#[derive(Clone)]
pub struct Agent {
    registry: Arc<Mutex<Registry>>,
    fault_thread: Option<String>,
    catalog: Arc<Catalog>,
    mcp: Arc<tools::mcp::Pool>,
}

#[derive(Default)]
struct Registry {
    next_generation: u64,
    threads: HashMap<String, Handle>,
}

struct Handle {
    mailbox: mpsc::Sender<Mail>,
    stopped: watch::Receiver<bool>,
    closing: bool,
}

enum Submission {
    Ready(Result<Value, RpcError>),
    Complete(Arc<catalog::Entry>, ModelCompleteParams),
    Pending(oneshot::Receiver<CommandReply>),
    Blocking(tokio::task::JoinHandle<Result<Value, RpcError>>),
    Closing(watch::Receiver<bool>),
}

impl Submission {
    async fn reply(self) -> CommandReply {
        match self {
            Self::Ready(result) => result.into(),
            Self::Complete(entry, params) => match tokio::time::timeout(
                std::time::Duration::from_secs(20),
                entry.complete(params),
            )
            .await
            {
                Ok(Ok(text)) => Ok(Value::String(text)).into(),
                _ => Err(error(-32000, "Could not generate a completion")).into(),
            },
            Self::Pending(reply) => reply
                .await
                .unwrap_or_else(|_| Err(thread_unavailable()).into()),
            Self::Blocking(worker) => worker
                .await
                .unwrap_or_else(|_| Err(error(-32603, "Session task failed")))
                .into(),
            Self::Closing(mut stopped) => stopped
                .wait_for(|closed| *closed)
                .await
                .map(|_| Value::Null)
                .map_err(|_| thread_unavailable())
                .into(),
        }
    }
}

impl Agent {
    pub fn new(fault_thread: Option<String>) -> Self {
        Self {
            registry: Arc::default(),
            fault_thread,
            catalog: Arc::default(),
            mcp: Arc::default(),
        }
    }

    /// Route a decoded message to its mailbox before waiting for a response.
    pub fn dispatch(
        &self,
        command: Command,
        connection: Connection,
    ) -> impl Future<Output = CommandReply> + use<> {
        let submission = match command {
            Command::ProvidersSet(params) => Submission::Ready(
                self.catalog
                    .replace(params.providers)
                    .map(|()| Value::Null)
                    .map_err(|failure| error(-32602, &failure.to_string())),
            ),
            Command::ModelList(_) => Submission::Ready(
                serde_json::to_value(self.catalog.models())
                    .map_err(|_| error(-32603, "Could not encode model catalog")),
            ),
            Command::ModelComplete(params) => match self.catalog.get(&params.model) {
                Some(entry)
                    if (1..=256).contains(&params.max_tokens)
                        && [&params.input, &params.system]
                            .iter()
                            .all(|s| !s.trim().is_empty() && s.chars().count() <= 2048) =>
                {
                    Submission::Complete(entry, params)
                }
                _ => {
                    Submission::Ready(Err(error(-32602, "Invalid model or completion parameters")))
                }
            },
            Command::SkillList(params) => session_query(connection, move |_, _| {
                Ok(serde_json::to_value(skills::list(Path::new(&params.cwd))?)?)
            }),
            Command::ThreadStart(mut params) => match params.options.seed.take() {
                Some(seed) if !matches!(seed.mode, SeedMode::None) => {
                    let source = seed.from_thread.clone();
                    self.manage(&source, Management::Seed(self.clone(), params, seed))
                }
                _ => Submission::Ready(self.start(*params, connection)),
            },
            Command::ThreadResume(params) => {
                let agent = self.clone();
                Submission::Blocking(tokio::task::spawn_blocking(move || {
                    agent.resume(*params, connection)
                }))
            }
            Command::ThreadRead(params) => {
                Submission::Blocking(tokio::task::spawn_blocking(move || {
                    read(params, connection)
                }))
            }
            Command::ThreadList(params) => session_query(connection, |data, root| {
                Ok(serde_json::to_value(sessions::list(data, root, params)?)?)
            }),
            Command::ThreadSearch(params) => session_query(connection, |data, root| {
                Ok(serde_json::to_value(sessions::search(data, root, params)?)?)
            }),
            Command::ThreadUsage(params) => session_query(connection, |data, root| {
                sessions::all_usage(data, root, params)
            }),
            Command::ThreadRename(ThreadRenameParams::Session { session_ref, name }) => {
                session_query(connection, move |_, root| {
                    sessions::rename(root, &session_ref.0, name)
                })
            }
            Command::ThreadRename(ThreadRenameParams::Thread { thread_id, name }) => {
                self.manage(&thread_id, Management::Rename(name))
            }
            Command::ThreadDelete(params) => {
                session_query(connection, move |_, root| match params {
                    ThreadDeleteParams::Single { session_ref } => {
                        sessions::trash(root, &[session_ref])
                    }
                    ThreadDeleteParams::Batch { session_refs } => {
                        sessions::trash(root, &session_refs)
                    }
                })
            }
            Command::ThreadForkPoints(params) => {
                self.manage(&params.thread_id, Management::ForkPoints)
            }
            Command::ThreadFork(params) => self.manage(
                &params.thread_id.clone(),
                Management::Fork(self.clone(), params),
            ),
            Command::ThreadExport(ThreadExportParams::Thread {
                thread_id,
                format,
                locale,
            }) => self.manage(
                &thread_id,
                Management::Export(format, locale.unwrap_or_default()),
            ),
            Command::ThreadExport(ThreadExportParams::Session {
                session_ref,
                format,
                locale,
            }) => session_query(connection, move |_, root| {
                let journal = Journal::read(root, &session_ref.0)?;
                Ok(Value::String(export::render(
                    &journal,
                    format,
                    locale.unwrap_or_default(),
                )))
            }),
            Command::ThreadStats(params) => self.manage(&params.thread_id, Management::Stats),
            Command::ThreadAppend(params) => {
                self.manage(&params.thread_id, Management::Append(params.input))
            }
            Command::ThreadConfigure(params) => self.manage(
                &params.thread_id.clone(),
                Management::Configure(Arc::clone(&self.catalog), params),
            ),
            Command::ThreadMcpConfigure(params) => self.manage(
                &params.thread_id,
                Management::ConfigureMcp(Arc::clone(&self.mcp), params.mcp_servers),
            ),
            Command::ThreadMcpReconnect(params) => {
                self.manage(&params.thread_id, Management::ReconnectMcp(params.server))
            }
            Command::ThreadCompact(params) => {
                self.manage(&params.thread_id, Management::Compact(params.instructions))
            }
            Command::ThreadClose(params) => self
                .close(&params.thread_id)
                .map_or_else(|error| Submission::Ready(Err(error)), Submission::Closing),
            Command::TurnStart(params) => {
                let (reply, receiver) = oneshot::channel();
                let mail = Mail::Start(
                    TurnInput {
                        input: params.input,
                        context: params.context,
                        behavior: params.behavior,
                        expected_turn_id: params.expected_turn_id,
                        fallback: params.fallback,
                    },
                    reply,
                );
                self.submit(&params.thread_id, mail).map_or_else(
                    |error| Submission::Ready(Err(error)),
                    |_| Submission::Pending(receiver),
                )
            }
            Command::QueueClear(params) => {
                let (reply, receiver) = oneshot::channel();
                self.submit(&params.thread_id, Mail::Clear(reply))
                    .map_or_else(
                        |error| Submission::Ready(Err(error)),
                        |_| Submission::Pending(receiver),
                    )
            }
            Command::TurnAbort(params) => {
                let (reply, receiver) = oneshot::channel();
                self.submit(&params.thread_id, Mail::Abort(reply))
                    .map_or_else(
                        |error| Submission::Ready(Err(error)),
                        |_| Submission::Pending(receiver),
                    )
            }
            Command::ShellRun(params) => {
                if params.command.trim().is_empty() || params.command.contains('\0') {
                    Submission::Ready(Err(error(-32602, "A valid shell command is required")))
                } else {
                    let (reply, receiver) = oneshot::channel();
                    self.submit(&params.thread_id.clone(), Mail::Shell(params, reply))
                        .map_or_else(
                            |error| Submission::Ready(Err(error)),
                            |_| Submission::Pending(receiver),
                        )
                }
            }
            Command::ShellAbort(params) => {
                let (reply, receiver) = oneshot::channel();
                self.submit(&params.thread_id, Mail::AbortShell(reply))
                    .map_or_else(
                        |error| Submission::Ready(Err(error)),
                        |_| Submission::Pending(receiver),
                    )
            }
            Command::Initialize(_) => Submission::Ready(Err(error(-32601, "Method not found"))),
        };
        submission.reply()
    }

    fn start(&self, params: ThreadStartParams, connection: Connection) -> Result<Value, RpcError> {
        if params.thread_id.is_empty() || params.cwd.is_empty() {
            return Err(error(-32602, "threadId and cwd must be nonempty"));
        }
        let mut cwd = PathBuf::from(params.cwd);
        let root = Path::new(&connection.initialization().sessions_dir);
        let session = if params.options.persist == Some(false) {
            Session::ephemeral(root, &cwd, params.options.name.clone(), None)
        } else {
            cwd = existing_cwd(&cwd)?;
            Session::create(root, &cwd, params.options.name.clone())
        }
        .map_err(session_error)?;
        self.open(
            params.thread_id,
            cwd,
            params.options,
            Conversation::load(session),
            connection,
        )
    }

    fn resume(
        &self,
        mut params: ThreadResumeParams,
        connection: Connection,
    ) -> Result<Value, RpcError> {
        if params.thread_id.is_empty() {
            return Err(error(-32602, "threadId must be nonempty"));
        }
        let root = Path::new(&connection.initialization().sessions_dir);
        let session = if params.options.persist == Some(false) {
            let snapshot = Journal::read(root, &params.session_ref.0).map_err(session_error)?;
            let cwd = snapshot.cwd().to_owned();
            Session::ephemeral(root, &cwd, params.options.name.clone(), Some(snapshot))
        } else {
            Session::resume(root, &params.session_ref.0)
        }
        .map_err(session_error)?;
        let journal = session.journal();
        if params.options.settings.model.is_none() {
            params.options.settings.model = conversation::model_from(journal);
        }
        if params.options.settings.thinking.is_none()
            && let Some(model) = &params.options.settings.model
            && let Some(level) = conversation::thinking_from(journal)
            && self
                .catalog
                .get(model)
                .is_some_and(|entry| entry.reasoning(&model.id, level).is_ok())
        {
            params.options.settings.thinking = Some(level);
        }
        // The host may have followed a verified directory rename. Keep the
        // original journal header as historical data; tools use the live path.
        let cwd = existing_cwd(
            params
                .cwd
                .as_deref()
                .map(Path::new)
                .unwrap_or_else(|| journal.cwd()),
        )?;
        self.open(
            params.thread_id,
            cwd,
            params.options,
            Conversation::load(session),
            connection,
        )
    }

    fn open(
        &self,
        thread_id: String,
        cwd: PathBuf,
        options: ThreadOptions,
        conversation: Conversation,
        connection: Connection,
    ) -> Result<Value, RpcError> {
        if options
            .seed
            .is_some_and(|seed| !matches!(seed.mode, SeedMode::None))
        {
            return Err(error(-32602, "Seed is supported by thread/start"));
        }
        let model = options.settings.model.unwrap_or_else(echo::model);
        let echo_selected = model.provider == echo::PROVIDER && model.id == echo::MODEL;
        let thinking = options.settings.thinking.unwrap_or(ThinkingLevel::Off);
        if options.repeat_failure_threshold == Some(1) {
            return Err(error(
                -32602,
                "repeatFailureThreshold must be zero or at least two",
            ));
        }
        let (cwd, engine) = if echo_selected {
            (cwd, None)
        } else {
            let entry = self.catalog.get(&model).ok_or_else(|| {
                error(
                    -32602,
                    "Model is unavailable in the current provider catalog",
                )
            })?;
            entry
                .reasoning(&model.id, thinking)
                .map_err(|failure| error(-32602, &failure.to_string()))?;
            let cwd = existing_cwd(&cwd)?;
            let mut tools = Tools::new(
                options.settings.tools,
                options.settings.permission_kinds.unwrap_or_default(),
            )
            .map_err(|failure| error(-32602, &failure.to_string()))?;
            if let Some(threshold) = options.repeat_failure_threshold {
                tools.repeat_failure_threshold = threshold;
            }
            tools
                .set_host_tools(options.host_tools.unwrap_or_default())
                .map_err(|failure| error(-32602, &failure.to_string()))?;
            if let Some(servers) = options.mcp_servers {
                tools
                    .set_mcp(&self.mcp, servers, &cwd, &thread_id)
                    .map_err(|failure| error(-32602, &failure.to_string()))?;
            }
            tools.set_skills(skills::Skills::load(
                options.skills.unwrap_or_default(),
                Path::new(&connection.initialization().data_dir),
            ));
            let selected = ModelRef {
                provider: model.provider.clone(),
                id: model.id.clone(),
            };
            let engine = ModelLoop::new(
                selected,
                Arc::clone(&self.catalog),
                tools,
                !matches!(options.base_prompt, Some(BasePrompt::None)),
                thinking,
            );
            (cwd, Some(engine))
        };
        let outcome = serde_json::to_value(ThreadOpenResult {
            thread_id: thread_id.clone(),
            session_ref: conversation
                .reference()
                .map(|reference| SessionRef(reference.into())),
            model,
            thinking,
        })
        .map_err(|_| error(-32603, "Could not encode thread result"))?;

        let (mailbox, inbox) = mpsc::channel(MAILBOX_CAPACITY);
        let (stopped, finished) = watch::channel(false);
        let mut registry = self.registry.lock().unwrap();
        if registry.threads.contains_key(&thread_id) {
            return Err(error(-32000, "Thread is already open"));
        }
        registry.next_generation = registry
            .next_generation
            .checked_add(1)
            .ok_or_else(|| error(-32603, "Thread generations exhausted"))?;
        let actor = Actor::new(
            thread_id.clone(),
            registry.next_generation,
            cwd,
            engine,
            conversation,
            self.fault_thread.as_ref() == Some(&thread_id),
            connection.clone(),
        );
        registry.threads.insert(
            thread_id.clone(),
            Handle {
                mailbox,
                stopped: finished,
                closing: false,
            },
        );
        drop(registry);

        let registry = Arc::downgrade(&self.registry);
        let task = tokio::spawn(actor.run(inbox));
        tokio::spawn(async move {
            let reason = match task.await {
                Ok(Ok(())) => None,
                Ok(Err(_)) => Some("Thread ended unexpectedly"),
                Err(join) if join.is_panic() => Some("Thread task panicked"),
                Err(_) => Some("Thread task was cancelled"),
            };
            let remove = || {
                if let Some(registry) = registry.upgrade() {
                    registry.lock().unwrap().threads.remove(&thread_id);
                }
            };
            if let Some(reason) = reason {
                let notification = NotificationBody::ThreadExited(ThreadExited {
                    thread: ThreadEvent {
                        thread_id: thread_id.clone(),
                        turn_id: None,
                    },
                    reason: reason.into(),
                });
                if connection
                    .notify_committed(&notification, remove)
                    .await
                    .is_err()
                {
                    remove();
                }
            } else {
                remove();
            }
            let _ = stopped.send(true);
        });
        Ok(outcome)
    }

    async fn open_branch(
        &self,
        id: String,
        cwd: PathBuf,
        options: ThreadOptions,
        mut session: Session,
        connection: Connection,
    ) -> Result<Value, RpcError> {
        if self.registry.lock().unwrap().threads.contains_key(&id) {
            return Err(error(-32000, "Thread is already open"));
        }
        session = tokio::task::spawn_blocking(move || {
            session.append(Vec::new())?;
            Ok::<_, std::io::Error>(session)
        })
        .await
        .map_err(|failure| error(-32603, &failure.to_string()))?
        .map_err(session_error)?;
        self.open(id, cwd, options, Conversation::load(session), connection)
    }

    fn close(&self, thread_id: &str) -> Result<watch::Receiver<bool>, RpcError> {
        let mut registry = self.registry.lock().unwrap();
        let handle = registry
            .threads
            .get_mut(thread_id)
            .ok_or_else(thread_unavailable)?;
        if !handle.closing {
            send(&handle.mailbox, Mail::Close)?;
            handle.closing = true;
        }
        Ok(handle.stopped.clone())
    }

    fn manage(&self, thread_id: &str, command: Management) -> Submission {
        let (reply, receiver) = oneshot::channel();
        self.submit(thread_id, Mail::Manage(Box::new(command), reply))
            .map_or_else(
                |error| Submission::Ready(Err(error)),
                |_| Submission::Pending(receiver),
            )
    }

    fn submit(&self, thread_id: &str, mail: Mail) -> Result<(), RpcError> {
        let registry = self.registry.lock().unwrap();
        let handle = registry
            .threads
            .get(thread_id)
            .filter(|handle| !handle.closing)
            .ok_or_else(thread_unavailable)?;
        send(&handle.mailbox, mail)
    }
}

fn send(mailbox: &mpsc::Sender<Mail>, mail: Mail) -> Result<(), RpcError> {
    mailbox.try_send(mail).map_err(|failure| match failure {
        mpsc::error::TrySendError::Full(_) => error(-32000, "Thread mailbox is busy"),
        mpsc::error::TrySendError::Closed(_) => thread_unavailable(),
    })
}

fn thread_unavailable() -> RpcError {
    error(-32001, "Thread is unavailable")
}

fn existing_cwd(cwd: &Path) -> Result<PathBuf, RpcError> {
    cwd.canonicalize()
        .ok()
        .filter(|path| path.is_dir())
        .ok_or_else(|| error(-32602, "cwd must be an existing directory"))
}

fn session_error(failure: std::io::Error) -> RpcError {
    error(-32000, &format!("Session unavailable: {failure}"))
}

fn read(params: ThreadReadParams, connection: Connection) -> Result<Value, RpcError> {
    let root = Path::new(&connection.initialization().sessions_dir);
    let journal = Journal::read(root, &params.session_ref.0).map_err(session_error)?;
    let mut result = conversation::read_result(&journal, params.include_items);
    if params.include_items {
        result.stats = Some(sessions::stats(&journal, None, None));
    }
    serde_json::to_value(result).map_err(|_| error(-32603, "Could not encode session items"))
}

fn session_query(
    connection: Connection,
    query: impl FnOnce(&Path, &Path) -> std::io::Result<Value> + Send + 'static,
) -> Submission {
    Submission::Blocking(tokio::task::spawn_blocking(move || {
        let config = connection.initialization();
        query(Path::new(&config.data_dir), Path::new(&config.sessions_dir)).map_err(session_error)
    }))
}
