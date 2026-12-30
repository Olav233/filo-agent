use std::{collections::BTreeMap, io, path::PathBuf, sync::Arc};

use filo_protocol::{
    events::{NotificationBody, ThreadEvent, ThreadUpdated, TurnEvent, TurnSettled, TurnStatus},
    requests::{
        ExportFormat, ExportLocale, ShellRunParams, ThreadConfigureParams, ThreadForkParams,
        ThreadStartParams, TurnBehavior, TurnFallback, TurnStartResult,
    },
    rpc::RpcError,
    types::{Context, InputPart, McpServer, Seed, SeedMode, ThinkingLevel},
};
use serde_json::{Value, json};
use tokio::sync::{mpsc, oneshot, watch};

use crate::rpc::{CommandReply, Connection, error};

use super::{
    Agent,
    catalog::Catalog,
    conversation::{Conversation, SaveFailure, fork_leaf},
    echo,
    model_loop::{ModelLoop, TurnRun},
    queue::{self, TurnQueue},
    session_error, sessions, tools,
};

pub(super) struct TurnInput {
    pub input: Vec<InputPart>,
    pub context: Context,
    pub behavior: Option<TurnBehavior>,
    pub expected_turn_id: Option<String>,
    pub fallback: Option<TurnFallback>,
}

pub(super) enum Mail {
    Start(TurnInput, oneshot::Sender<CommandReply>),
    Abort(oneshot::Sender<CommandReply>),
    Shell(ShellRunParams, oneshot::Sender<CommandReply>),
    AbortShell(oneshot::Sender<CommandReply>),
    Clear(oneshot::Sender<CommandReply>),
    Manage(Box<Management>, oneshot::Sender<CommandReply>),
    Close,
}

pub(super) enum Management {
    Rename(String),
    Export(ExportFormat, ExportLocale),
    ForkPoints,
    Fork(Agent, ThreadForkParams),
    Seed(Agent, Box<ThreadStartParams>, Seed),
    Stats,
    Append(Vec<InputPart>),
    Configure(Arc<Catalog>, ThreadConfigureParams),
    ConfigureMcp(Arc<tools::mcp::Pool>, BTreeMap<String, McpServer>),
    ReconnectMcp(String),
    Compact(Option<String>),
}

pub(super) struct Actor {
    id: String,
    generation: u64,
    cache_key: String,
    next_turn: u64,
    cwd: PathBuf,
    engine: Option<ModelLoop>,
    conversation: Conversation,
    shell_scratch: Option<tempfile::TempDir>,
    inject_fault: bool,
    connection: Connection,
}

impl Actor {
    pub(super) fn new(
        id: String,
        generation: u64,
        cwd: PathBuf,
        engine: Option<ModelLoop>,
        conversation: Conversation,
        inject_fault: bool,
        connection: Connection,
    ) -> Self {
        Self {
            id,
            generation,
            cache_key: filo_session::entry_id(),
            next_turn: 0,
            cwd,
            engine,
            conversation,
            shell_scratch: None,
            inject_fault,
            connection,
        }
    }

    pub(super) async fn run(mut self, mut inbox: mpsc::Receiver<Mail>) -> io::Result<()> {
        while let Some(command) = inbox.recv().await {
            match command {
                Mail::Start(input, reply) => {
                    if input.expected_turn_id.is_some() {
                        let _ =
                            reply.send(Err(error(-32000, "The requested turn has ended")).into());
                        continue;
                    }
                    let running = self.run_turn(input, reply, &mut inbox).await;
                    self.conversation.stop_live();
                    if !running? {
                        break;
                    }
                }
                Mail::Clear(reply) => {
                    let _ = reply.send(Ok(json!(queue::empty())).into());
                }
                Mail::Abort(reply) | Mail::AbortShell(reply) => {
                    let _ = reply.send(Ok(Value::Null).into());
                }
                Mail::Shell(params, reply) => {
                    if !self.run_shell(params, reply, &mut inbox).await {
                        break;
                    }
                }
                Mail::Manage(command, reply) => {
                    let _ = reply.send(self.manage(*command).await.into());
                }
                Mail::Close => break,
            }
        }
        Ok(())
    }

    async fn run_shell(
        &mut self,
        params: ShellRunParams,
        reply: oneshot::Sender<CommandReply>,
        inbox: &mut mpsc::Receiver<Mail>,
    ) -> bool {
        let (cancel, signal) = watch::channel(false);
        let thread = ThreadEvent {
            thread_id: self.id.clone(),
            turn_id: None,
        };
        let execution = async {
            if self.shell_scratch.is_none() {
                self.shell_scratch = Some(
                    tempfile::Builder::new()
                        .prefix("filo-shell-")
                        .tempdir()
                        .map_err(session_error)?,
                );
            }
            let scratch = self.shell_scratch.as_ref().expect("shell output directory");
            let record = tools::run_user_shell(
                &self.cwd,
                &params.command,
                scratch.path(),
                signal,
                &self.connection,
                &thread,
            )
            .await
            .map_err(session_error)?;
            let result = self
                .conversation
                .record_shell(record, params.exclude_from_context)
                .await
                .map_err(session_error)?;
            serde_json::to_value(result).map_err(|failure| error(-32603, &failure.to_string()))
        };
        tokio::pin!(execution);
        loop {
            tokio::select! {
                result = &mut execution => {
                    let _ = reply.send(result.into());
                    return true;
                }
                command = inbox.recv() => match command {
                    Some(Mail::AbortShell(ack)) => {
                        let _ = cancel.send(true);
                        let _ = reply.send(execution.await.into());
                        let _ = ack.send(Ok(Value::Null).into());
                        return true;
                    }
                    Some(Mail::Close) | None => {
                        let _ = cancel.send(true);
                        let _ = reply.send(execution.await.into());
                        return false;
                    }
                    Some(Mail::Start(_, ack) | Mail::Shell(_, ack) | Mail::Abort(ack) |
                        Mail::Clear(ack) | Mail::Manage(_, ack)) => {
                        let _ = ack.send(Err(error(-32000, "Thread is busy running a shell command")).into());
                    }
                }
            }
        }
    }

    async fn manage(&mut self, command: Management) -> Result<Value, RpcError> {
        let thread = ThreadEvent {
            thread_id: self.id.clone(),
            turn_id: None,
        };
        match command {
            Management::Rename(name) => {
                self.conversation
                    .append(vec![json!({"type":"session_info","name":name})])
                    .await
                    .map_err(session_error)?;
                self.connection
                    .notify(&NotificationBody::ThreadUpdated(ThreadUpdated {
                        thread,
                        name: Some(name.clone()),
                        model: None,
                        thinking: None,
                    }))
                    .await
                    .map_err(session_error)?;
                Ok(json!({"name":name}))
            }
            Management::Export(format, locale) => {
                super::export::render(self.conversation.journal(), format, locale)
                    .map(Value::String)
                    .map_err(session_error)
            }
            Management::ForkPoints => Ok(sessions::fork_points(self.conversation.journal())),
            Management::Fork(agent, params) => {
                if params.new_thread_id.is_empty() {
                    return Err(error(-32602, "newThreadId must be nonempty"));
                }
                let session = self
                    .conversation
                    .fork(
                        &params.item_id,
                        params.position,
                        self.conversation.reference().is_some(),
                        &self.cwd,
                    )
                    .map_err(session_error)?;
                let options = match &self.engine {
                    Some(engine) => engine.fork_options(),
                    None => serde_json::from_value(json!({})).expect("valid thread options"),
                };
                agent
                    .open_branch(
                        params.new_thread_id,
                        self.cwd.clone(),
                        options,
                        session,
                        self.connection.clone(),
                    )
                    .await
            }
            Management::Seed(agent, params, seed) => {
                let cwd = super::existing_cwd(std::path::Path::new(&params.cwd))?;
                if params.thread_id.is_empty() || params.thread_id == self.id {
                    return Err(error(-32602, "Seed requires a distinct, nonempty threadId"));
                }
                let mut session = match seed.mode {
                    SeedMode::Full => self.conversation.fork(
                        &seed.up_to_item, seed.position, params.options.persist != Some(false), &cwd,
                    ),
                    SeedMode::Summary => {
                        let engine = self.engine.as_ref()
                            .ok_or_else(|| error(-32000, "A summary seed requires a model on the source thread"))?;
                        let (summary, usage) = engine.handoff(&self.conversation, &seed.up_to_item)
                            .await.map_err(session_error)?;
                        self.conversation.append(usage).await.map_err(session_error)?;
                        let root = std::path::Path::new(&self.connection.initialization().sessions_dir);
                        let mut session = if params.options.persist == Some(false) {
                            filo_session::Session::ephemeral(root, &cwd, None, None)
                        } else {
                            filo_session::Session::create(root, &cwd, None)
                        }.map_err(session_error)?;
                        let entry = json!({"type":"branch_summary","summary":summary,"fromId":seed.up_to_item});
                        tokio::task::spawn_blocking(move || {
                            session.append(vec![entry])?;
                            Ok::<_, io::Error>(session)
                        }).await.map_err(|failure| error(-32603,&failure.to_string()))?
                    }
                    SeedMode::None => unreachable!("none is handled by thread/start"),
                }.map_err(session_error)?;
                if let Some(name) = params.options.name.clone() {
                    session = tokio::task::spawn_blocking(move || {
                        session.append(vec![json!({"type":"session_info","name":name})])?;
                        Ok::<_, io::Error>(session)
                    })
                    .await
                    .map_err(|failure| error(-32603, &failure.to_string()))?
                    .map_err(session_error)?;
                }
                agent
                    .open_branch(
                        params.thread_id,
                        cwd,
                        params.options,
                        session,
                        self.connection.clone(),
                    )
                    .await
            }
            Management::Append(input) => {
                let id = format!("append-{}", filo_session::entry_id());
                self.conversation
                    .append_user(&id, &input)
                    .await
                    .map_err(session_error)?;
                let turn = TurnEvent {
                    thread_id: self.id.clone(),
                    turn_id: id.clone(),
                };
                echo::emit_user(&self.connection, &turn, &id, &input)
                    .await
                    .map_err(session_error)?;
                Ok(json!({"id": id}))
            }
            Management::Stats => {
                let tokens = super::compaction::estimate(&self.conversation.history);
                let window = self.engine.as_ref().and_then(ModelLoop::context_window);
                Ok(sessions::stats(
                    self.conversation.journal(),
                    Some(tokens),
                    window,
                ))
            }
            Management::Configure(catalog, params) => {
                let (model, thinking) = if let Some(engine) = &mut self.engine {
                    engine.configure(params).map_err(session_error)?
                } else if let Some(model) = params.settings.model.as_ref()
                    && !(model.provider == echo::PROVIDER && model.id == echo::MODEL)
                {
                    let model = filo_protocol::types::ModelRef {
                        provider: model.provider.clone(),
                        id: model.id.clone(),
                    };
                    let tools =
                        super::tools::Tools::new(None, Vec::new()).map_err(session_error)?;
                    let mut engine =
                        ModelLoop::new(model, catalog, tools, true, ThinkingLevel::Off);
                    let result = engine.configure(params).map_err(session_error)?;
                    self.engine = Some(engine);
                    result
                } else {
                    if params
                        .settings
                        .thinking
                        .is_some_and(|level| level != ThinkingLevel::Off)
                    {
                        return Err(error(-32602, "The echo model does not support thinking"));
                    }
                    (echo::model(), ThinkingLevel::Off)
                };
                self.connection
                    .notify(&NotificationBody::ThreadUpdated(ThreadUpdated {
                        thread,
                        name: None,
                        model: Some(model),
                        thinking: Some(thinking),
                    }))
                    .await
                    .map_err(session_error)?;
                Ok(Value::Null)
            }
            Management::ConfigureMcp(pool, servers) => {
                let engine = self
                    .engine
                    .as_mut()
                    .ok_or_else(|| error(-32000, "MCP requires a model thread"))?;
                let status = engine
                    .configure_mcp(&pool, servers, &self.cwd, &self.id)
                    .map_err(session_error)?;
                Ok(json!(status))
            }
            Management::ReconnectMcp(server) => {
                let engine = self
                    .engine
                    .as_ref()
                    .ok_or_else(|| error(-32000, "MCP requires a model thread"))?;
                Ok(json!(
                    engine.reconnect_mcp(&server).await.map_err(session_error)?
                ))
            }
            Management::Compact(instructions) => {
                let engine = self
                    .engine
                    .as_mut()
                    .ok_or_else(|| error(-32000, "Compaction requires a configured model"))?;
                engine
                    .compact(
                        thread,
                        &self.connection,
                        &self.cache_key,
                        &mut self.conversation,
                        instructions,
                    )
                    .await
                    .map_err(session_error)
            }
        }
    }

    async fn run_turn(
        &mut self,
        input: TurnInput,
        reply: oneshot::Sender<CommandReply>,
        inbox: &mut mpsc::Receiver<Mail>,
    ) -> io::Result<bool> {
        let Some(next_turn) = self.next_turn.checked_add(1) else {
            let _ = reply.send(Err(error(-32603, "Turn ids exhausted")).into());
            return Ok(true);
        };
        self.next_turn = next_turn;
        let turn_id = if self.conversation.reference().is_some() {
            format!("turn-{}", filo_session::entry_id())
        } else {
            format!("turn-{}-{next_turn}", self.generation)
        };
        let result = serde_json::to_value(TurnStartResult {
            turn_id: turn_id.clone(),
        })?;
        let (enqueued, ready) = oneshot::channel();
        if reply
            .send(CommandReply::with_receipt(result, enqueued))
            .is_err()
        {
            return Ok(true);
        }

        let window = self.engine.as_ref().and_then(ModelLoop::context_window);
        let live = self.conversation.start_live(window);
        let (cancel, signal) = watch::channel(false);
        let event = TurnEvent {
            thread_id: self.id.clone(),
            turn_id,
        };
        let queued = TurnQueue::default();
        let run = TurnRun {
            connection: &self.connection,
            turn: &event,
            cwd: &self.cwd,
            cache_key: &self.cache_key,
            queue: &queued,
        };
        let turn = async {
            if ready.await.is_err() {
                return Ok(());
            }
            let result = match &mut self.engine {
                Some(engine) => {
                    assert!(!self.inject_fault, "injected model actor fault");
                    engine.run(run, input, signal, &mut self.conversation).await
                }
                None => {
                    echo::run(
                        run,
                        input,
                        signal,
                        self.inject_fault,
                        &mut self.conversation,
                    )
                    .await
                }
            };
            if let Err(failure) = &result
                && failure
                    .get_ref()
                    .is_some_and(|source| source.is::<SaveFailure>())
            {
                run.clear_queue_on_exit().await?;
                self.connection
                    .notify(&NotificationBody::TurnSettled(TurnSettled {
                        turn: event.clone(),
                        status: TurnStatus::Failed,
                        error: Some(json!({"message":failure.to_string()})),
                        model_error: None,
                    }))
                    .await?;
            }
            result
        };
        tokio::pin!(turn);

        loop {
            tokio::select! {
                outcome = &mut turn => return outcome.map(|_| true),
                command = inbox.recv() => match command {
                    Some(Mail::Start(input, reply)) => {
                        if input.expected_turn_id.as_ref().is_some_and(|id| id != &event.turn_id) {
                            let _ = reply.send(Err(error(-32000, "The requested turn has changed")).into());
                            continue;
                        }
                        match queued.push(input) {
                            Ok(state) => {
                                let result = json!({"turnId":event.turn_id});
                                let (enqueued, receipt) = oneshot::channel();
                                if reply.send(CommandReply::with_receipt(result, enqueued)).is_ok() {
                                    let _ = receipt.await;
                                }
                                run.queue_updated(state).await?;
                            }
                            Err(message) => {
                                let _ = reply.send(Err(error(-32602, message)).into());
                            }
                        }
                    }
                    Some(Mail::Clear(reply)) => {
                        let state = queued.clear(false);
                        run.queue_updated(queue::empty()).await?;
                        let _ = reply.send(Ok(json!(state)).into());
                    }
                    Some(Mail::Shell(_, reply)) => {
                        let _ = reply.send(Err(error(-32000, "Thread is busy; retry after the turn settles")).into());
                    }
                    Some(Mail::AbortShell(reply)) => {
                        let _ = reply.send(Ok(Value::Null).into());
                    }
                    Some(Mail::Manage(command, reply)) if matches!(&*command, Management::Seed(..)) => {
                        if let (Some(source),Management::Seed(agent,params,seed)) = (queued.seed(), *command) {
                            let connection = self.connection.clone();
                            tokio::spawn(async move {
                                let _ = reply.send(seed_running(source, agent, *params, seed, connection).await.into());
                            });
                        } else {
                            let _ = reply.send(Err(error(-32000, "The source thread does not have a tool checkpoint")).into());
                        }
                    }
                    Some(Mail::Manage(command, reply)) if matches!(&*command, Management::Stats) => {
                        let stats = live.get().ok_or_else(|| error(-32000, "Thread is busy; retry after the turn settles"));
                        let _ = reply.send(stats.into());
                    }
                    Some(Mail::Manage(_, reply)) => {
                        let _ = reply.send(Err(error(-32000, "Thread is busy; retry after the turn settles")).into());
                    }
                    Some(Mail::Abort(reply)) => {
                        let _ = cancel.send(true);
                        turn.await?;
                        let _ = reply.send(Ok(Value::Null).into());
                        return Ok(true);
                    }
                    Some(Mail::Close) | None => {
                        let _ = cancel.send(true);
                        return turn.await.map(|_| false);
                    }
                }
            }
        }
    }
}

async fn seed_running(
    source: Arc<super::model_loop::SeedSource>,
    agent: Agent,
    params: ThreadStartParams,
    seed: Seed,
    connection: Connection,
) -> Result<Value, RpcError> {
    let cwd = super::existing_cwd(std::path::Path::new(&params.cwd))?;
    if params.thread_id.is_empty() || params.thread_id == seed.from_thread {
        return Err(error(-32602, "Seed requires a distinct, nonempty threadId"));
    }
    let persistent = params.options.persist != Some(false);
    let (mut session, mut records) = match seed.mode {
        SeedMode::Full => {
            let leaf = fork_leaf(&source.session.journal, &seed.up_to_item, seed.position)
                .map_err(session_error)?;
            (
                source
                    .session
                    .fork_prefix(leaf, persistent, &cwd)
                    .map_err(session_error)?,
                Vec::new(),
            )
        }
        SeedMode::Summary => {
            let (summary, mut records) = source
                .summarize(&seed.up_to_item)
                .await
                .map_err(session_error)?;
            let root = std::path::Path::new(&connection.initialization().sessions_dir);
            let session = if persistent {
                filo_session::Session::create(root, &cwd, None)
            } else {
                filo_session::Session::ephemeral(root, &cwd, None, None)
            }
            .map_err(session_error)?;
            records.insert(
                0,
                json!({"type":"branch_summary","summary":summary,"fromId":seed.up_to_item}),
            );
            (session, records)
        }
        SeedMode::None => unreachable!("none is handled by thread/start"),
    };
    if let Some(name) = &params.options.name {
        records.push(json!({"type":"session_info","name":name}));
    }
    if !records.is_empty() {
        session = tokio::task::spawn_blocking(move || {
            session.append(records)?;
            Ok::<_, io::Error>(session)
        })
        .await
        .map_err(|failure| error(-32603, &failure.to_string()))?
        .map_err(session_error)?;
    }
    agent
        .open_branch(params.thread_id, cwd, params.options, session, connection)
        .await
}
