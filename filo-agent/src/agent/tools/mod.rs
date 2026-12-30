mod bash;
mod feedback;
mod files;
mod host;
pub(crate) mod mcp;
mod output;
mod permission;
mod repeated;
mod reuse;
mod search;
mod shell_paths;

pub(super) use bash::run_user_shell;
pub(super) use feedback::Feedback;
pub(super) use reuse::Reuse;

use std::{
    io,
    path::{Path, PathBuf},
    sync::Arc,
};

use filo_llm::{Image, ToolCall, ToolDefinition};
use filo_protocol::{
    events::{FileChange, NotificationBody, ToolCompleted, ToolStarted, TurnEvent},
    types::{HostTool, ModelRef, ToolKind, ToolOutput},
};
use filo_session::{Journal, index::content_text};
use futures_util::future::join_all;
use serde::de::DeserializeOwned;
use serde_json::{Value, json};
use tokio::sync::watch;

use super::{abort, conversation, skills::Skills};
use crate::rpc::Connection;

#[derive(Clone, Copy, PartialEq, Eq)]
enum Builtin {
    Read,
    Write,
    Edit,
    Bash,
    Grep,
    Find,
    List,
    History,
}

impl Builtin {
    const ALL: [Self; 8] = [
        Self::Read,
        Self::Write,
        Self::Edit,
        Self::Bash,
        Self::Grep,
        Self::Find,
        Self::List,
        Self::History,
    ];

    fn name(self) -> &'static str {
        match self {
            Self::Read => "read",
            Self::Write => "write",
            Self::Edit => "edit",
            Self::Bash => "bash",
            Self::Grep => "grep",
            Self::Find => "find",
            Self::List => "ls",
            Self::History => "session_history",
        }
    }

    fn kind(self) -> ToolKind {
        match self {
            Self::Read | Self::Grep | Self::Find | Self::List | Self::History => ToolKind::Read,
            Self::Write | Self::Edit => ToolKind::Write,
            Self::Bash => ToolKind::Exec,
        }
    }

    fn definition(self) -> ToolDefinition {
        let path =
            json!({"type":"string","description":"Relative to the working directory or absolute"});
        let string = json!({"type":"string"});
        let positive = json!({"type":"integer","minimum":1});
        let (description, properties, required) = match self {
            Self::Read => (
                "Read a file or line range. Reuse current text unless a fresh read is needed or requested.",
                json!({"path":path,"offset":{"type":"integer","minimum":1,"description":"Starting line, 1-indexed"},"limit":positive,
                    "forceFull":{"type":"boolean","description":"Return the requested range even if already visible. Normal size limits apply."}}),
                vec!["path"],
            ),
            Self::Write => (
                "Create or overwrite a file with the given content.",
                json!({"path":path,"content":string}),
                vec!["path", "content"],
            ),
            Self::Edit => (
                "Replace exact, unique, non-overlapping matches in the original file. Use known current text directly. Include independent changes to this file in edits.",
                json!({"path":path,"edits":{"type":"array","minItems":1,"items":{
                    "type":"object","properties":{"oldText":string,"newText":string},
                    "required":["oldText","newText"]
                }}}),
                vec!["path", "edits"],
            ),
            Self::Bash => (
                "Run a Bash command in the working directory.",
                json!({"command":string,"timeout":{"type":"number","minimum":0,"description":format!("Seconds, default {}", bash::DEFAULT_TIMEOUT_SECS)}}),
                vec!["command"],
            ),
            Self::Grep => (
                "Search file contents, respecting ignore rules.",
                json!({"path":path,"pattern":string,"glob":string,"ignoreCase":{"type":"boolean"},
                    "literal":{"type":"boolean"},"context":{"type":"integer","minimum":0},"limit":positive}),
                vec!["pattern"],
            ),
            Self::Find => (
                "Find paths matching a glob, respecting ignore rules.",
                json!({"path":path,"pattern":string,"limit":positive}),
                vec!["pattern"],
            ),
            Self::History => (
                "Search or page by entryId. results=true: list or get by ID/path.",
                json!({"query":string,"entryId":string,"results":{"type":"boolean"},"path":string,"offset":{"type":"integer","minimum":0}}),
                vec![],
            ),
            Self::List => (
                "List entries in a directory, respecting ignore rules.",
                json!({"path":path,"limit":positive}),
                vec![],
            ),
        };
        ToolDefinition {
            name: self.name().into(),
            description: Some(description.into()),
            parameters: json!({"type":"object","properties":properties,"required":required}),
        }
    }
}

pub(super) struct Tools {
    enabled: Vec<Builtin>,
    disabled: Vec<Builtin>,
    permission_kinds: Vec<ToolKind>,
    pub(super) repeat_failure_threshold: u32,
    scratch: Arc<tempfile::TempDir>,
    host: Arc<host::HostTools>,
    mcp: mcp::McpTools,
    skills: Arc<Skills>,
}

#[derive(Clone)]
pub(super) struct ToolRun<'a> {
    pub model: &'a ModelRef,
    pub connection: &'a Connection,
    pub turn: &'a TurnEvent,
    pub cwd: &'a Path,
    pub cancel: watch::Receiver<bool>,
    pub journal: &'a Journal,
    pub reuse: &'a Reuse,
}

impl Tools {
    pub(super) fn new(
        enabled: Option<Vec<String>>,
        permission_kinds: Vec<ToolKind>,
    ) -> io::Result<Self> {
        let enabled = match enabled {
            Some(names) => {
                let mut tools = Vec::new();
                for name in names {
                    let tool = Builtin::ALL
                        .into_iter()
                        .find(|tool| tool.name() == name)
                        .ok_or_else(|| io::Error::other("Unknown built-in tool"))?;
                    if !tools.contains(&tool) {
                        tools.push(tool);
                    }
                }
                tools
            }
            None => Builtin::ALL.to_vec(),
        };
        let scratch = tempfile::Builder::new().prefix("filo-tools-").tempdir()?;
        Ok(Self {
            enabled,
            disabled: Vec::new(),
            permission_kinds,
            repeat_failure_threshold: 2,
            scratch: Arc::new(scratch),
            host: Arc::new(host::HostTools::new(Vec::new())?),
            mcp: Default::default(),
            skills: Default::default(),
        })
    }

    pub(super) fn set_host_tools(&mut self, definitions: Vec<HostTool>) -> io::Result<()> {
        self.host = Arc::new(host::HostTools::new(definitions)?);
        Ok(())
    }

    pub(super) fn set_skills(&mut self, skills: Skills) {
        self.skills = Arc::new(skills);
    }

    pub(super) fn skill_paths(&self) -> Vec<PathBuf> {
        self.skills.paths()
    }

    pub(super) fn skill_prompt(&mut self, window: u64, replan: bool) -> Option<&str> {
        Arc::make_mut(&mut self.skills).prompt(window, replan)
    }

    pub(super) fn set_mcp(
        &mut self,
        pool: &mcp::Pool,
        specs: std::collections::BTreeMap<String, filo_protocol::types::McpServer>,
        cwd: &Path,
        thread: &str,
    ) -> io::Result<()> {
        self.mcp.configure(pool, specs, cwd, thread)
    }

    pub(super) fn mcp_specs(
        &self,
    ) -> Option<&std::collections::BTreeMap<String, filo_protocol::types::McpServer>> {
        self.mcp.specs()
    }

    pub(super) fn mcp_status(&self) -> Vec<filo_protocol::events::McpServerStatus> {
        self.mcp.status()
    }

    pub(super) async fn reconnect_mcp(
        &self,
        server: &str,
    ) -> io::Result<filo_protocol::events::McpServerStatus> {
        self.mcp.reconnect(server).await
    }

    pub(super) async fn refresh_mcp(
        &mut self,
        window: u64,
        replan: bool,
    ) -> Vec<filo_protocol::events::McpServerStatus> {
        self.mcp.refresh(window, replan).await;
        self.mcp.status()
    }

    pub(super) fn mcp_prompt(&self) -> Option<&str> {
        self.mcp.prompt()
    }

    pub(super) fn mcp_notice(&self) -> Option<String> {
        self.mcp.notice()
    }

    pub(super) fn copy_extensions(&mut self, source: &Self) {
        self.repeat_failure_threshold = source.repeat_failure_threshold;
        self.host = Arc::clone(&source.host);
        self.copy_mcp(source);
        self.skills = Arc::clone(&source.skills);
        self.scratch = Arc::clone(&source.scratch);
    }

    pub(super) fn copy_mcp(&mut self, source: &Self) {
        self.mcp = source.mcp.clone();
    }

    pub(super) fn host_specs(&self) -> impl Iterator<Item = &HostTool> {
        self.host.specs()
    }

    pub(super) fn host_prompt(&self, model: &ModelRef) -> String {
        self.host.prompt(model)
    }

    pub(super) fn is_host(&self, name: &str) -> bool {
        self.host.get(name).is_some()
    }

    pub(super) fn names(&self) -> Vec<String> {
        self.enabled.iter().map(|tool| tool.name().into()).collect()
    }

    pub(super) fn defer_declarations(&mut self, requested: &Self) {
        self.disabled = self
            .enabled
            .iter()
            .copied()
            .filter(|tool| !requested.enabled.contains(tool))
            .collect();
    }

    pub(super) fn changes_notice(&self, requested: &Self) -> String {
        let added = requested
            .enabled
            .iter()
            .filter(|tool| !self.enabled.contains(tool))
            .map(|tool| tool.name())
            .collect::<Vec<_>>();
        let removed = self
            .disabled
            .iter()
            .map(|tool| tool.name())
            .collect::<Vec<_>>();
        format!(
            "Tool settings changed. Removed tools are unavailable immediately: {removed:?}. New tools will be available after the next context checkpoint: {added:?}."
        )
    }

    pub(super) fn permissions(&self) -> Vec<ToolKind> {
        self.permission_kinds.clone()
    }

    pub(super) fn set_permissions(&mut self, kinds: Vec<ToolKind>) {
        self.permission_kinds = kinds;
    }

    pub(super) fn definitions(&self, model: &ModelRef) -> Vec<ToolDefinition> {
        self.enabled
            .iter()
            .map(|tool| tool.definition())
            .chain(self.host.definitions(model))
            .chain(self.mcp.definitions().iter().cloned())
            .collect()
    }

    pub(super) fn can_batch(&self, name: &str) -> bool {
        if let Some(tool) = self.host.get(name) {
            return !tool.spec.sequential;
        }
        self.get(name)
            .is_some_and(|tool| matches!(tool.kind(), ToolKind::Read))
    }

    fn get(&self, name: &str) -> Option<Builtin> {
        self.enabled
            .iter()
            .copied()
            .find(|tool| tool.name() == name)
    }

    pub(super) async fn run_batch(
        &self,
        run: ToolRun<'_>,
        calls: &[ToolCall],
        feedback: &mut Feedback,
    ) -> Vec<io::Result<ToolExecution>> {
        let mut results = join_all(calls.iter().map(|call| self.run_tool(&run, call))).await;
        for (call, result) in calls.iter().zip(&mut results) {
            if let Ok(output) = result {
                let hint = feedback.observe(output.observation);
                feedback.finish(call, output, hint);
            }
        }
        results
    }

    async fn run_tool(&self, run: &ToolRun<'_>, call: &ToolCall) -> io::Result<ToolExecution> {
        let kind = self
            .host
            .get(&call.name)
            .map(host::Registered::kind)
            .or_else(|| self.get(&call.name).map(Builtin::kind))
            .or_else(|| self.mcp.kind_for(call));
        let (paths, annotation, result) = self.execute(run, call).await;
        self.completed(run, call, kind, paths, annotation, result)
            .await
    }

    async fn completed(
        &self,
        run: &ToolRun<'_>,
        call: &ToolCall,
        kind: Option<ToolKind>,
        paths: Vec<String>,
        annotation: Option<String>,
        result: io::Result<Output>,
    ) -> io::Result<ToolExecution> {
        let error_kind = result.as_ref().err().map(io::Error::kind);
        let mut output = result.unwrap_or_else(|error| Output {
            is_error: true,
            ..Output::text(error.to_string())
        });
        let observation = if self.repeat_failure_threshold == 0 {
            feedback::Observation::Other
        } else {
            feedback::observation(call, &paths, error_kind, &output, annotation.is_some())
        };
        if let Some(change) = &mut output.change
            && let Some(path) = paths.first()
        {
            change.path.clone_from(path);
        }
        if !output.is_error
            && let Some(path) = paths.first()
        {
            if let Some(stamp) = output.stamp.take()
                && annotation.is_none()
            {
                output.details["filoWholeFile"] = json!(true);
                output.details["filoReadPath"] = call.arguments["path"].clone();
                if let Some(id) = run.reuse.register(
                    path,
                    stamp,
                    &output.text,
                    self.permission_kinds.contains(&ToolKind::Read),
                ) {
                    output.details["filoSources"] = json!([id]);
                }
            } else if output.change.is_some() {
                run.reuse.written(path, output.saved.take());
            }
        }
        let text = annotation.as_ref().map_or_else(
            || output.text.clone(),
            |note| format!("{note}\n\n{}", output.text),
        );
        let mut content = Vec::new();
        if let Some(note) = annotation {
            content.push(json!({"type":"text","text":note}));
        }
        content.push(json!({"type":"text","text":output.text}));
        content.extend(output.extra);
        let mut details = output.details;
        if let Some(kind) = kind {
            details["kind"] = json!(kind);
            details["paths"] = json!(paths);
        }
        if !output.is_error
            && content.len() == 1
            && super::dedup::large(&text)
            && (matches!(
                self.get(&call.name),
                Some(Builtin::Read | Builtin::Grep | Builtin::Find | Builtin::List | Builtin::Bash)
            ) || details["filoReadOnly"] == true)
        {
            details["filoDedup"] = json!(true);
        }
        if let Some(change) = &output.change {
            details["fileChange"] = json!({
                "path":change.path, "stats":{"add":change.add,"del":change.del},
            });
        }
        let images = conversation::images_of(&content);
        let record = conversation::tool_result(call, &content, &details, output.is_error);
        run.connection
            .notify(&NotificationBody::ToolCompleted(ToolCompleted {
                turn: run.turn.clone(),
                tool_call_id: call.id.clone(),
                tool: call.name.clone(),
                result: ToolOutput {
                    content,
                    details: Some(details),
                },
                is_error: output.is_error,
                file_change: output.change,
            }))
            .await?;
        Ok(ToolExecution {
            text,
            observation,
            images,
            is_error: output.is_error,
            record,
        })
    }

    async fn execute(
        &self,
        run: &ToolRun<'_>,
        call: &ToolCall,
    ) -> (Vec<String>, Option<String>, io::Result<Output>) {
        if let Some(tool) = self.host.get(&call.name) {
            if !tool.spec.supports(run.model) {
                return (
                    vec![],
                    None,
                    Err(io::Error::other("Tool unavailable for this model")),
                );
            }
            if let Err(error) = tool.validate(&Value::Object(call.arguments.clone())) {
                return (vec![], None, Err(error));
            }
            let annotation = if !tool.spec.read_only && self.permission_kinds.contains(&tool.kind())
            {
                match permission::ask(run, call, tool.kind(), &[]).await {
                    Ok(annotation) => annotation,
                    Err(error) => return (vec![], None, Err(error)),
                }
            } else {
                None
            };
            let result = self.perform(run, call, Action::Host).await;
            return (vec![], annotation, result);
        }
        if self.mcp.handles(&call.name) {
            if mcp::McpTools::search_name(&call.name) {
                let result = self.perform(run, call, Action::McpSearch).await;
                return (vec![], None, result);
            }
            let tool = match self.mcp.resolve(&call.name, call.arguments.clone()) {
                Ok(value) => value,
                Err(error) => return (vec![], None, Err(error)),
            };
            let annotation = if self.permission_kinds.contains(&tool.kind()) {
                let effective = tool.permission_call(call.id.clone());
                match permission::ask(run, &effective, tool.kind(), &[]).await {
                    Ok(note) => note,
                    Err(error) => return (vec![], None, Err(error)),
                }
            } else {
                None
            };
            let result = self.perform(run, call, Action::Mcp(tool)).await;
            return (vec![], annotation, result);
        }
        let Some(tool) = self
            .get(&call.name)
            .filter(|tool| !self.disabled.contains(tool))
        else {
            return (
                vec![],
                None,
                Err(io::Error::other("Tool is not available on this thread")),
            );
        };
        let cwd = run.cwd.to_owned();
        let args = Value::Object(call.arguments.clone());
        let prepared = tokio::task::spawn_blocking(move || prepare(tool, &cwd, args))
            .await
            .map_err(io::Error::other)
            .and_then(|result| result);
        let (action, paths) = match prepared {
            Ok(prepared) => prepared,
            Err(error) => return (vec![], None, Err(error)),
        };
        let annotation = if self.permission_kinds.contains(&tool.kind()) {
            match permission::ask(run, call, tool.kind(), &paths).await {
                Ok(annotation) => annotation,
                Err(error) => return (paths, None, Err(error)),
            }
        } else {
            None
        };
        let result = self.perform(run, call, action).await;
        // Write permission does not grant access to surrounding file contents.
        // Limit inline diagnostics to direct project paths, as for tracked reads.
        if tool == Builtin::Edit
            && let Err(error) = &result
            && let Some(hint) = files::edit_hint(error)
            && annotation.is_none()
            && self.enabled.contains(&Builtin::Read)
            && !self.disabled.contains(&Builtin::Read)
            && let [path] = paths.as_slice()
            && let Some(given) = call.arguments["path"].as_str()
            && Path::new(path).starts_with(run.cwd)
            && run.cwd.join(given) == Path::new(path)
            && self.approve_read_context(run, path, false).await
        {
            let detail = io::Error::new(error.kind(), format!("{error}\n{hint}"));
            return (paths, annotation, Err(detail));
        }
        (paths, annotation, result)
    }

    async fn perform(
        &self,
        run: &ToolRun<'_>,
        call: &ToolCall,
        action: Action,
    ) -> io::Result<Output> {
        self.started(run, call).await?;
        let scratch = self.scratch.path();
        match action {
            Action::Host => host::invoke(run, call).await,
            Action::Mcp(tool) => tool.invoke(run, scratch).await,
            Action::McpSearch => self.mcp.search(&call.arguments),
            Action::History(args) => {
                abort::check(&run.cancel)?;
                if args.results {
                    reuse::history(run.journal, run.cwd, run.reuse, args)
                } else if args.path.is_some() {
                    Err(io::Error::other("Use results=true with a path"))
                } else {
                    history(run.journal, args)
                }
            }
            Action::Bash(args) => bash::execute(run, args, scratch, &call.id).await,
            Action::File {
                given,
                path,
                action,
            } => {
                let scratch = scratch.to_owned();
                let cwd = run.cwd.to_owned();
                let cancel = run.cancel.clone();
                let skills = Arc::clone(&self.skills);
                tokio::task::spawn_blocking(move || {
                    abort::check(&cancel)?;
                    if files::resolve(&cwd, &given)? != path {
                        return Err(io::Error::other("The target path changed while the tool was waiting. Request the operation again."));
                    }
                    match action {
                        FileAction::Read(args) => {
                            let direct = std::fs::canonicalize(&cwd)
                                .is_ok_and(|dir| path.starts_with(&dir) && dir.join(&given) == path);
                            let mut output = files::read(&path,args,&cancel)?;
                            // A redirected or external read is a historical snapshot only.
                            if !direct {
                                output.stamp = None;
                            }
                            skills.record_read(&path);
                            Ok(output)
                        },
                        FileAction::Write(args) => files::write(&path,args,&cancel),
                        FileAction::Edit(args) => files::edit(&path,args,&cancel),
                        FileAction::Find(args) => search::find(&path,args,&scratch,&cancel),
                        FileAction::List(args) => search::list(&path,args,&scratch,&cancel),
                        FileAction::Grep(args) => search::grep(&path,args,&scratch,&cancel),
                    }
                }).await.map_err(io::Error::other)?
            }
        }
    }

    async fn started(&self, run: &ToolRun<'_>, call: &ToolCall) -> io::Result<()> {
        abort::check(&run.cancel)?;
        run.connection
            .notify(&NotificationBody::ToolStarted(ToolStarted {
                turn: run.turn.clone(),
                tool_call_id: call.id.clone(),
                tool: call.name.clone(),
                input: call.arguments.clone(),
            }))
            .await
    }
}

enum Action {
    Host,
    Mcp(mcp::Invocation),
    McpSearch,
    File {
        given: String,
        path: PathBuf,
        action: FileAction,
    },
    Bash(bash::Args),
    History(HistoryArgs),
}

enum FileAction {
    Read(files::ReadArgs),
    Write(files::WriteArgs),
    Edit(files::EditArgs),
    Find(search::FindArgs),
    List(search::ListArgs),
    Grep(search::GrepArgs),
}

fn prepare(tool: Builtin, cwd: &Path, args: Value) -> io::Result<(Action, Vec<String>)> {
    if tool == Builtin::History {
        return Ok((Action::History(decode(args)?), vec![]));
    }
    if tool == Builtin::Bash {
        let args: bash::Args = decode(args)?;
        let paths = bash::paths(cwd, &args.command)
            .iter()
            .filter_map(|path| path_text(path).ok())
            .collect();
        return Ok((Action::Bash(args), paths));
    }
    let given = match args.get("path") {
        Some(Value::String(path)) if !path.is_empty() => path.clone(),
        Some(_) => return Err(io::Error::other("path must be a nonempty string")),
        None if matches!(tool, Builtin::Read | Builtin::Write | Builtin::Edit) => {
            return Err(io::Error::other("path is required"));
        }
        None => ".".into(),
    };
    let action = match tool {
        Builtin::Read => FileAction::Read(decode(args)?),
        Builtin::Write => FileAction::Write(decode(args)?),
        Builtin::Edit => FileAction::Edit(decode(args)?),
        Builtin::Find => FileAction::Find(decode(args)?),
        Builtin::List => FileAction::List(decode(args)?),
        Builtin::Grep => FileAction::Grep(decode(args)?),
        Builtin::Bash | Builtin::History => unreachable!(),
    };
    let path = files::resolve(cwd, &given)?;
    let wire_path = path_text(&path)?;
    Ok((
        Action::File {
            given,
            path,
            action,
        },
        vec![wire_path],
    ))
}

fn path_text(path: &Path) -> io::Result<String> {
    let text = path
        .to_str()
        .ok_or_else(|| io::Error::other("Path must be valid UTF-8"))?;
    #[cfg(windows)]
    return Ok(shell_paths::windows_wire_path(text));
    #[cfg(not(windows))]
    Ok(text.into())
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct HistoryArgs {
    #[serde(default)]
    results: bool,
    path: Option<String>,
    entry_id: Option<String>,
    query: Option<String>,
    #[serde(default)]
    offset: usize,
}

fn history(journal: &Journal, args: HistoryArgs) -> io::Result<Output> {
    let path = journal.active_path();
    let visible = path.iter().rev().filter_map(|entry| {
        let message = &entry["message"];
        let role = message["role"].as_str()?;
        if !matches!(role, "user" | "assistant" | "toolResult")
            || message["toolName"] == "session_history"
        {
            return None;
        }
        Some((entry["id"].as_str()?, role, message))
    });
    match (args.entry_id, args.query) {
        (Some(id), None) => {
            let (_, role, message) = visible
                .into_iter()
                .find(|(entry, _, _)| *entry == id)
                .ok_or_else(|| {
                    io::Error::new(
                        io::ErrorKind::NotFound,
                        "No visible entry on this branch has that ID",
                    )
                })?;
            let text = content_text(&message["content"]);
            let start = text.ceil_char_boundary(args.offset.min(text.len()));
            let end = text.floor_char_boundary((start + 16_000).min(text.len()));
            let next = (end < text.len()).then_some(end);
            let mut details = json!({"entryId":id,"nextOffset":next});
            let sources = reuse::sources(&message["details"]);
            if !sources.is_empty() {
                details["filoSources"] = json!(sources);
            }
            Ok(Output::with_details(
                format!("{role} {id}\n{}", &text[start..end]),
                details,
            ))
        }
        (None, Some(query)) if !query.trim().is_empty() => {
            let query = query.trim().to_lowercase();
            let matches = visible
                .into_iter()
                .filter_map(|(id, role, message)| {
                    let text = content_text(&message["content"]);
                    let line = text
                        .lines()
                        .find(|line| line.to_lowercase().contains(&query))?;
                    let excerpt = line.chars().take(240).collect::<String>();
                    Some(format!("{id} {role}: {excerpt}"))
                })
                .skip(args.offset)
                .take(11)
                .collect::<Vec<_>>();
            let next = (matches.len() > 10).then(|| args.offset.saturating_add(10));
            Ok(Output::with_details(
                matches.into_iter().take(10).collect::<Vec<_>>().join("\n"),
                json!({"nextOffset":next}),
            ))
        }
        _ => Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "Provide either a query or an entryId",
        )),
    }
}

fn decode<T: DeserializeOwned>(args: Value) -> io::Result<T> {
    T::deserialize(args).map_err(io::Error::other)
}

pub(super) struct ToolExecution {
    pub text: String,
    observation: feedback::Observation,
    pub images: Vec<Image>,
    pub is_error: bool,
    pub record: Value,
}

impl ToolExecution {
    fn add_feedback(&mut self, hint: Option<String>) {
        if let Some(hint) = hint {
            self.text.push_str("\n\n");
            self.text.push_str(&hint);
            let mut note = json!({"type":"text","text":hint});
            if matches!(self.observation, feedback::Observation::Read(_))
                || self.record["message"]["details"]["filoDedup"] == true
            {
                note["filoReadReminder"] = json!(true);
            }
            self.record["message"]["content"]
                .as_array_mut()
                .expect("tool content array")
                .push(note);
        }
    }
}

struct Output {
    stamp: Option<reuse::Stamp>,
    written: Option<u64>,
    saved: Option<(reuse::Stamp, String)>,
    text: String,
    extra: Vec<Value>,
    details: Value,
    change: Option<FileChange>,
    is_error: bool,
}

impl Output {
    fn text(text: String) -> Self {
        Self::with_details(text, json!({}))
    }

    fn with_details(text: String, details: Value) -> Self {
        Self {
            stamp: None,
            written: None,
            saved: None,
            text,
            extra: Vec::new(),
            details,
            change: None,
            is_error: false,
        }
    }
}
