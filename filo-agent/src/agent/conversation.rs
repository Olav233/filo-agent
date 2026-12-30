use std::{
    collections::{BTreeMap, BTreeSet},
    fmt, io,
    path::Path,
    sync::{Arc, Mutex},
};

use filo_llm::{
    ChatMessage, Image, InputContent, ModelFormat, ProviderState, ToolCall, ToolDefinition, Usage,
};
use filo_protocol::{
    requests::ThreadReadResult,
    types::{ForkPosition, InputPart, Item, ItemKind, ModelRef, ThinkingLevel},
};
use filo_session::{Journal, Session, timestamp};
use serde_json::{Value, json};

use super::catalog::{Rates, level_name};
use super::dedup::{Index, project, project_with_ids};

const HIDDEN: &str = "filo.hidden-input";
const ATTACHMENTS: &str = "filo.attachments";
const BASE: &str = "filo.base";
const CWD: &str = "filo.cwd";
const CONTEXT: &str = "filo.context.";

pub(super) struct Conversation {
    session: Option<Session>,
    prompt: Prompt,
    last_model: Option<ModelRef>,
    last_thinking: Option<ThinkingLevel>,
    pub history: Vec<ChatMessage>,
    results: Index,
    pub reuse: super::tools::Reuse,
    live: LiveStats,
}

/// What `thread/stats` answers while a turn runs. The turn holds the conversation, so the actor's
/// mailbox loop cannot compute stats then; instead every append during the turn refreshes this
/// snapshot (the user message, each model reply, each tool result).
#[derive(Clone, Default)]
pub(super) struct LiveStats(Arc<Mutex<Option<LiveSnapshot>>>);

struct LiveSnapshot {
    window: Option<u64>,
    stats: Value,
}

impl LiveStats {
    /// The context window to recompute with, or None while no turn is tracked.
    fn window(&self) -> Option<Option<u64>> {
        self.0.lock().unwrap().as_ref().map(|live| live.window)
    }

    fn refresh(&self, stats: Value) {
        if let Some(live) = self.0.lock().unwrap().as_mut() {
            live.stats = stats;
        }
    }

    pub(super) fn get(&self) -> Option<Value> {
        self.0
            .lock()
            .unwrap()
            .as_ref()
            .map(|live| live.stats.clone())
    }
}

#[derive(Default)]
struct Prompt {
    sections: BTreeMap<String, String>,
    frozen: Option<(Vec<String>, BTreeMap<String, String>)>,
    text: Vec<String>,
    tools: BTreeMap<String, Value>,
}

impl Prompt {
    // Legacy checkpoints without a directory section retain their original key order.
    fn render(
        text: &[String],
        sections: &BTreeMap<String, String>,
        default_prompt: bool,
    ) -> Vec<ChatMessage> {
        let first: &[&str] = if sections.contains_key(CWD) {
            &[BASE, "filo.context.host-tools", "filo.context.role", CWD]
        } else {
            &[]
        };
        text.iter()
            .filter(|_| default_prompt)
            .chain(first.iter().filter_map(|key| sections.get(*key)))
            .chain(
                sections
                    .iter()
                    .filter_map(|(key, value)| (!first.contains(&key.as_str())).then_some(value)),
            )
            .cloned()
            .map(ChatMessage::System)
            .collect()
    }

    fn freeze(&mut self) {
        if self.frozen.is_none() {
            self.frozen = Some((self.text.clone(), self.sections.clone()));
        }
    }

    fn update_notice(&self, patch: &Value) -> Option<String> {
        let (_, frozen) = self.frozen.as_ref()?;
        let mut next = self.sections.clone();
        if let Some(changes) = patch["message"]["sections"].as_object() {
            for (name, change) in changes {
                if let Some(value) = change.as_str() {
                    next.insert(name.clone(), value.into());
                } else {
                    next.remove(name);
                }
            }
        }
        let mut changes = serde_json::Map::new();
        for (name, value) in &next {
            if frozen.get(name) != Some(value) {
                changes.insert(name.clone(), json!(value));
            }
        }
        for name in frozen.keys().filter(|name| !next.contains_key(*name)) {
            changes.insert(name.clone(), Value::Null);
        }
        // Each notice lists every difference from the system prompt, so a section that went back
        // to its system prompt value is simply absent. When all of them did, an empty notice still
        // has to replace the last one, or the model keeps following the values it announced.
        if changes.is_empty() && self.sections == *frozen {
            return None;
        }
        Some(format!(
            "<filo-context-update>\nUse these current context sections for this turn and disregard superseded values. Sections not listed are as in the system prompt. Null removes a section.\n{}\n</filo-context-update>",
            Value::Object(changes.clone())
        ))
    }

    fn apply(&mut self, message: &Value) {
        if let Some(sections) = message["sections"].as_object() {
            for (key, value) in sections {
                if let Some(text) = value.as_str() {
                    self.sections.insert(key.clone(), text.into());
                } else if value.is_null() {
                    self.sections.remove(key);
                }
            }
        }
        if let Some(text) = text_of(&message["content"]).filter(|text| !text.is_empty()) {
            self.text.push(text);
        }
        if let Some(added) = message["toolsAdded"].as_array() {
            for tool in added {
                if let Some(name) = tool["name"].as_str() {
                    self.tools.insert(name.into(), tool.clone());
                }
            }
        }
        if let Some(removed) = message["toolsRemoved"].as_array() {
            for name in removed
                .iter()
                .filter_map(|tool| tool.as_str().or_else(|| tool["name"].as_str()))
            {
                self.tools.remove(name);
            }
        }
    }

    fn update(
        &self,
        default_prompt: bool,
        cwd: &Path,
        context: BTreeMap<String, String>,
        tools: &[ToolDefinition],
    ) -> Value {
        let mut desired = self.sections.clone();
        desired.retain(|key, _| {
            !key.starts_with(CONTEXT) && key != BASE && key != CWD && default_prompt
        });
        if default_prompt {
            desired.insert(
                BASE.into(),
                "You are Filo. Use available tools to help the user.".into(),
            );
            desired.insert(CWD.into(), format!("Working directory: {}", cwd.display()));
        }
        desired.extend(
            context
                .into_iter()
                .map(|(name, value)| (format!("{CONTEXT}{name}"), value)),
        );

        let mut sections = serde_json::Map::new();
        for (name, value) in &desired {
            if self.sections.get(name) != Some(value) {
                sections.insert(name.clone(), json!(value));
            }
        }
        for name in self
            .sections
            .keys()
            .filter(|name| !desired.contains_key(*name))
        {
            sections.insert(name.clone(), Value::Null);
        }

        let names = tools
            .iter()
            .map(|tool| tool.name.as_str())
            .collect::<BTreeSet<_>>();
        let added = tools
            .iter()
            .map(|tool| (tool.name.as_str(), json!(tool)))
            .filter_map(|(name, tool)| (self.tools.get(name) != Some(&tool)).then_some(tool))
            .collect::<Vec<_>>();
        let removed = self
            .tools
            .keys()
            .filter(|name| !names.contains(name.as_str()))
            .collect::<Vec<_>>();
        if sections.is_empty() && added.is_empty() && removed.is_empty() {
            Value::Null
        } else {
            message(json!({"role":"system","content":"","sections":sections,
                           "toolsAdded":added,"toolsRemoved":removed}))
        }
    }
}

#[derive(Debug)]
pub(super) struct SaveFailure(io::Error);

impl fmt::Display for SaveFailure {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(formatter, "Could not save the session: {}", self.0)
    }
}

impl std::error::Error for SaveFailure {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        Some(&self.0)
    }
}

impl Conversation {
    pub(super) fn load(session: Session) -> Self {
        let (prompt, history, results) = Self::restore(session.journal());
        let last_model = model_from(session.journal());
        let last_thinking = thinking_from(session.journal());
        Self {
            live: LiveStats::default(),
            reuse: Default::default(),
            session: Some(session),
            prompt,
            last_model,
            last_thinking,
            history,
            results,
        }
    }

    fn restore(journal: &Journal) -> (Prompt, Vec<ChatMessage>, Index) {
        let mut index = Index::default();
        let messages = index.rebuild(&journal.active_path());
        let (prompt, history) = Self::restore_messages(messages.into_iter().map(|(_, m)| m));
        (prompt, history, index)
    }

    pub(super) fn result_reference(
        &mut self,
        call: &ToolCall,
        record: &mut Value,
    ) -> Option<String> {
        if !matches!(call.name.as_str(), "write" | "edit")
            && record["message"]["details"]["filoDedup"] != true
        {
            return None;
        }
        let id = filo_session::entry_id();
        record["id"] = json!(id);
        let args = if matches!(call.name.as_str(), "write" | "edit") {
            Value::Null
        } else {
            Value::Object(call.arguments.clone())
        };
        self.results
            .observe(&id, &args, &record["message"])
            .map(|reference| reference.text)
    }

    fn restore_messages(messages: impl IntoIterator<Item = Value>) -> (Prompt, Vec<ChatMessage>) {
        let mut prompt = Prompt::default();
        let mut history = Vec::new();
        for value in messages {
            match value["role"].as_str() {
                Some("system") => prompt.apply(&value),
                Some("user") => {
                    prompt.freeze();
                    history.push(user_message(&value["content"]));
                }
                Some("bashExecution") => history.extend(shell_context(&value)),
                Some("custom") if value["customType"] == HIDDEN => {
                    if let Some(hidden) = text_of(&value["content"]) {
                        append_hidden(history.last_mut(), &hidden);
                    }
                }
                Some("custom") => {
                    if let Some(text) = text_of(&value["content"]) {
                        history.push(ChatMessage::User(text));
                    }
                }
                Some("assistant")
                    if !matches!(
                        value["stopReason"].as_str(),
                        Some("error" | "aborted" | "pending")
                    ) =>
                {
                    history.push(ChatMessage::Assistant {
                        text: text_of(&value["content"]).filter(|text| !text.is_empty()),
                        tool_calls: calls(&value["content"]),
                        state: value
                            .get("filo.provider-output")
                            .and_then(|state| serde_json::from_value(state.clone()).ok()),
                    });
                }
                Some("toolResult") => {
                    if let Some(id) = value["toolCallId"].as_str() {
                        history.push(ChatMessage::Tool {
                            call_id: id.into(),
                            text: text_only(&value["content"]).unwrap_or_default(),
                            images: value["content"]
                                .as_array()
                                .map_or_else(Vec::new, |content| images_of(content)),
                            is_error: value["isError"].as_bool().unwrap_or(false),
                        });
                    }
                }
                Some("compactionSummary" | "branchSummary") => {
                    if value["role"] == "compactionSummary" && !prompt.sections.is_empty() {
                        prompt.freeze();
                    }
                    if let Some(summary) = value["summary"].as_str() {
                        history.push(summary_message(summary));
                    }
                }
                _ => (),
            }
        }
        (prompt, complete_pairs(history))
    }

    pub(super) fn journal(&self) -> &Journal {
        self.session
            .as_ref()
            .expect("thread owns a session")
            .journal()
    }

    pub(super) fn fork(
        &self,
        item: &str,
        position: Option<ForkPosition>,
        persistent: bool,
        cwd: &Path,
    ) -> io::Result<Session> {
        let leaf = fork_leaf(self.journal(), item, position)?;
        self.session
            .as_ref()
            .expect("thread owns a session")
            .fork_prefix(leaf, persistent, cwd)
    }

    pub(super) fn snapshot(&self) -> filo_session::SessionSnapshot {
        self.session
            .as_ref()
            .expect("thread owns a session")
            .snapshot()
    }

    pub(super) fn seed_messages(
        journal: &Journal,
        leaf: &str,
        default_prompt: bool,
    ) -> io::Result<(Vec<ChatMessage>, Vec<ChatMessage>)> {
        let (prompt, history) = Self::restore_messages(project(&journal.path(Some(leaf))?));
        let prompts = Prompt::render(&prompt.text, &prompt.sections, default_prompt);
        Ok((prompts, history))
    }

    pub(super) fn reference(&self) -> Option<&str> {
        self.session
            .as_ref()
            .filter(|session| session.is_persistent())
            .map(Session::reference)
    }

    pub(super) fn cache_identity(&self) -> Option<&str> {
        self.session.as_ref()?.journal().header()["id"].as_str()
    }

    pub(super) fn reload(&mut self) {
        let (prompt, history, results) = Self::restore(self.journal());
        self.prompt = prompt;
        self.history = history;
        self.results = results;
    }

    pub(super) fn prefix(&self, keep: &str) -> Vec<ChatMessage> {
        let (_, history) = Self::restore_messages(
            project_with_ids(&self.journal().active_path())
                .into_iter()
                .take_while(|(id, _)| *id != Some(keep))
                .map(|(_, message)| message),
        );
        history
    }

    pub(super) fn begin_context_window(&mut self) {
        self.prompt.frozen = None;
    }

    pub(super) fn prompts(&self, default_prompt: bool) -> Vec<ChatMessage> {
        let (text, sections) = self.prompt.frozen.as_ref().map_or(
            (&self.prompt.text, &self.prompt.sections),
            |(text, sections)| (text, sections),
        );
        Prompt::render(text, sections, default_prompt)
    }

    fn checkpoint(&self) -> Value {
        json!({
            "role":"system","content":self.prompt.text.join("\n\n"),"sections":self.prompt.sections,
            "toolsAdded":self.prompt.tools.values().collect::<Vec<_>>(),
            "timestamp":timestamp().timestamp_millis(),
        })
    }

    pub(super) async fn commit_compaction(
        &mut self,
        keep: &str,
        summary: &str,
        details: Value,
        tokens: usize,
        additional: Vec<Value>,
    ) -> io::Result<()> {
        let mut records = vec![json!({
            "type":"compaction","firstKeptEntryId":keep,"summary":summary,
            "tokensBefore":tokens,"systemMessage":self.checkpoint(),"details":details,
        })];
        records.extend(additional);
        self.append(records).await?;
        self.reload();
        Ok(())
    }

    pub(super) fn preview(
        &self,
        checkpoint: Option<(&str, &str)>,
        edits: &[Value],
    ) -> Vec<ChatMessage> {
        let mut path = self.journal().active_path();
        let marker = checkpoint.map(|(keep, summary)| {
            json!({
                "type":"compaction","firstKeptEntryId":keep,"summary":summary
            })
        });
        path.extend(marker.as_ref());
        path.extend(edits);
        Self::restore_messages(project(&path)).1
    }

    pub(super) async fn compact(
        &mut self,
        split: usize,
        summary: &str,
        estimated_tokens: usize,
        recorded_usage: Option<Value>,
        budget: usize,
    ) -> io::Result<bool> {
        if let Some(session) = &self.session {
            let path = session.journal().active_path();
            let Some(first_kept) = path
                .iter()
                .rev()
                .find(|entry| entry["message"]["role"] == "user")
                .and_then(|entry| entry["id"].as_str())
                .map(str::to_owned)
            else {
                return Ok(false);
            };
            let Some((guarded, details)) =
                super::compaction::fallback(&path, &first_kept, summary, budget)
            else {
                return Ok(false);
            };
            self.commit_compaction(
                &first_kept,
                &guarded,
                details,
                estimated_tokens,
                recorded_usage.into_iter().collect(),
            )
            .await?;
        } else {
            self.history.splice(..split, [summary_message(summary)]);
        }
        Ok(true)
    }

    /// A user message recorded without a model reply (`thread/append`). Context sections and the
    /// model stay as they are; the next turn's user message follows it in the history.
    pub(super) async fn append_user(&mut self, id: &str, input: &[InputPart]) -> io::Result<()> {
        let (content, attachments) = input_content(input)?;
        let content = json!(content);
        let mut entries = Vec::new();
        if !attachments.is_empty() {
            entries.push(json!({
                "type":"custom","customType":ATTACHMENTS,
                "data":{"userId":id,"parts":attachments},
            }));
        }
        let mut user = message(json!({"role":"user","content":content}));
        user["id"] = json!(id);
        entries.push(user);
        self.append(entries).await?;
        self.prompt.freeze();
        self.history.push(user_message(&content));
        Ok(())
    }

    /// Starts answering `thread/stats` from a snapshot for the turn about to run.
    pub(super) fn start_live(&mut self, window: Option<u64>) -> LiveStats {
        let tokens = super::compaction::estimate(&self.history);
        let stats = super::sessions::stats(self.journal(), Some(tokens), window);
        *self.live.0.lock().unwrap() = Some(LiveSnapshot { window, stats });
        self.live.clone()
    }

    pub(super) fn stop_live(&self) {
        *self.live.0.lock().unwrap() = None;
    }

    pub(super) async fn append_notice(&mut self, text: String) -> io::Result<()> {
        self.append(vec![json!({
            "type":"custom_message","customType":HIDDEN,"content":text,"display":false,
        })])
        .await?;
        append_hidden(self.history.last_mut(), &text);
        Ok(())
    }

    pub(super) async fn append(&mut self, entries: Vec<Value>) -> io::Result<()> {
        if entries.is_empty() {
            return Ok(());
        }
        let live = self.live.window();
        let snapshot = move |session: &Session| {
            live.map(|window| super::sessions::stats(session.journal(), None, window))
        };
        if let Some(mut session) = self.session.take() {
            if !session.is_persistent() {
                let result = session.append(entries);
                if result.is_ok()
                    && let Some(stats) = snapshot(&session)
                {
                    self.live.refresh(stats);
                }
                self.session = Some(session);
                return result;
            }
            let (session, result, stats) = tokio::task::spawn_blocking(move || {
                let result = session.append(entries);
                let stats = result.is_ok().then(|| snapshot(&session)).flatten();
                (session, result, stats)
            })
            .await
            .map_err(|failure| io::Error::other(SaveFailure(failure.into())))?;
            self.session = Some(session);
            result.map_err(|failure| io::Error::other(SaveFailure(failure)))?;
            if let Some(stats) = stats {
                self.live.refresh(stats);
            }
        }
        Ok(())
    }

    pub(super) async fn user(
        &mut self,
        id: &str,
        input: &[InputPart],
        hidden: Option<&str>,
        setup: UserSetup<'_>,
    ) -> io::Result<Vec<ChatMessage>> {
        let patch =
            self.prompt
                .update(setup.default_prompt, setup.cwd, setup.sections, setup.tools);
        let mut records = self.model_records(setup.model, setup.thinking);
        if !patch.is_null() {
            records.push(patch.clone());
        }
        let (content, attachments) = input_content(input)?;
        let content = json!(content);
        let mut visible_message = user_message(&content);
        if !attachments.is_empty() {
            records.push(json!({
                "type":"custom","customType":ATTACHMENTS,
                "data":{"userId":id,"parts":attachments},
            }));
        }
        let mut user = message(json!({"role":"user","content":content}));
        user["id"] = json!(id);
        records.push(user);
        let notice = self.prompt.update_notice(&patch);
        for hidden in notice.as_deref().into_iter().chain(hidden) {
            records.push(json!({
                "type":"custom_message","customType":HIDDEN,"content":hidden,"display":false,
            }));
            append_hidden(Some(&mut visible_message), hidden);
        }
        self.append(records).await?;
        if !patch.is_null() {
            self.prompt.apply(&patch["message"]);
        }
        self.last_thinking = Some(setup.thinking);
        self.last_model = Some(setup.model.clone());

        self.prompt.freeze();
        self.history.push(visible_message);
        Ok(self.prompts(setup.default_prompt))
    }

    fn model_records(&self, model: &ModelRef, thinking: ThinkingLevel) -> Vec<Value> {
        let mut records = Vec::new();
        if self.last_model.as_ref() != Some(model) {
            records
                .push(json!({"type":"model_change","provider":model.provider,"modelId":model.id}));
        }
        if self.last_thinking != Some(thinking) {
            records
                .push(json!({"type":"thinking_level_change","thinkingLevel":level_name(thinking)}));
        }
        records
    }

    pub(super) async fn switch_model(
        &mut self,
        model: &ModelRef,
        thinking: ThinkingLevel,
    ) -> io::Result<()> {
        self.append(self.model_records(model, thinking)).await?;
        self.last_model = Some(model.clone());
        self.last_thinking = Some(thinking);
        Ok(())
    }

    pub(super) async fn record_shell(
        &mut self,
        mut result: Value,
        excluded: bool,
    ) -> io::Result<Item> {
        result["excludeFromContext"] = json!(excluded);
        let id = filo_session::entry_id();
        let mut entry = message(result);
        entry["id"] = json!(id);
        let history = shell_context(&entry["message"]);
        let item = Item {
            id,
            kind: ItemKind::Shell,
            fields: shell_fields(&entry["message"])
                .as_object()
                .cloned()
                .unwrap_or_default(),
        };
        self.append(vec![entry]).await?;
        self.history.extend(history);
        Ok(item)
    }
}

pub(super) fn shell_text(value: &Value) -> String {
    format!(
        "$ {}\n{}",
        value["command"].as_str().unwrap_or_default(),
        value["output"].as_str().unwrap_or_default()
    )
}

fn shell_context(value: &Value) -> Option<ChatMessage> {
    (value["excludeFromContext"] != true && value["command"].is_string()).then(|| {
        ChatMessage::User(format!(
            "Shell command run by the user\n{}",
            shell_text(value)
        ))
    })
}

fn shell_fields(value: &Value) -> Value {
    let mut fields = json!({
        "command": value["command"], "output": value["output"], "exitCode": value["exitCode"],
        "cancelled": value["cancelled"] == true, "truncated": value["truncated"] == true,
        "excludeFromContext": value["excludeFromContext"] == true, "timestamp": value["timestamp"],
    });
    if let Some(path) = value.get("fullOutputPath") {
        fields["fullOutputPath"] = path.clone();
    }
    fields
}

pub(super) fn fork_leaf<'a>(
    journal: &'a Journal,
    item: &'a str,
    position: Option<ForkPosition>,
) -> io::Result<Option<&'a str>> {
    let Some(position) = position else {
        return Ok(Some(item));
    };
    let path = journal.active_path();
    let index = path
        .iter()
        .position(|entry| entry["id"] == item)
        .ok_or_else(|| io::Error::other("会话记录已更新，请重新选择消息。"))?;
    let target = &path[index]["message"];
    if matches!(position, ForkPosition::Before) {
        if target["role"] != "user" {
            return Err(io::Error::other("请选择一条用户消息进行编辑。"));
        }
        // The selected turn's setup and attachment records accompany that user message.
        return Ok(path[..index]
            .iter()
            .rev()
            .find(|entry| {
                matches!(
                    entry["message"]["role"].as_str(),
                    Some("user" | "assistant" | "toolResult" | "bashExecution")
                ) || matches!(
                    entry["type"].as_str(),
                    Some("compaction" | "branch_summary")
                ) || entry["customType"] == "filo.provider-output"
            })
            .and_then(|entry| entry["id"].as_str()));
    }
    if target["role"] != "assistant" {
        return Ok(Some(item));
    }
    let incomplete = || io::Error::other("这条回答的工具结果不完整，请从其他回答创建分支。");
    let mut pending = target["content"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|block| block["type"] == "toolCall")
        .map(|block| block["id"].as_str())
        .collect::<Option<BTreeSet<_>>>()
        .ok_or_else(incomplete)?;
    let mut leaf = Some(item);
    for entry in &path[index + 1..] {
        let message = &entry["message"];
        match message["role"].as_str() {
            Some("user" | "assistant" | "bashExecution") => break,
            Some("toolResult")
                if message["toolCallId"]
                    .as_str()
                    .is_some_and(|id| pending.remove(id)) =>
            {
                leaf = entry["id"].as_str();
            }
            _ if entry["customType"] == "filo.provider-output"
                && entry["data"]["assistantId"] == item =>
            {
                leaf = entry["id"].as_str();
            }
            _ => {}
        }
    }
    if !pending.is_empty() {
        return Err(incomplete());
    }
    Ok(leaf)
}

pub(super) struct UserSetup<'a> {
    pub cwd: &'a Path,
    pub model: &'a ModelRef,
    pub default_prompt: bool,
    pub thinking: ThinkingLevel,
    pub sections: BTreeMap<String, String>,
    pub tools: &'a [ToolDefinition],
}

fn input_content(input: &[InputPart]) -> io::Result<(Vec<Value>, Vec<Value>)> {
    let mut visible = Vec::new();
    let mut attachments = Vec::new();
    for (index, part) in input.iter().enumerate() {
        match part {
            InputPart::Image {
                display_only: true, ..
            } => {
                attachments.push(json!({"index": index, "part": serde_json::to_value(part)?}));
            }
            InputPart::Image { .. } => visible.push(serde_json::to_value(part)?),
            InputPart::File { path } => {
                visible.push(json!({"type":"text","text":format!("[file: {path}]")}));
            }
            InputPart::Text { .. } => visible.push(serde_json::to_value(part)?),
        }
    }
    Ok((visible, attachments))
}

pub(super) fn message(mut value: Value) -> Value {
    value["timestamp"] = json!(timestamp().timestamp_millis());
    json!({"type":"message","message":value})
}

pub(super) struct ResponseRecord<'a> {
    pub id: &'a str,
    pub text: &'a str,
    pub reasoning: &'a str,
    pub calls: &'a [ToolCall],
    pub reason: &'a str,
    pub usage: Option<Usage>,
    pub format: ModelFormat,
    pub thinking: ThinkingLevel,
    pub rates: Rates,
    pub state: Option<&'a ProviderState>,
    pub error: Option<&'a str>,
}

impl ResponseRecord<'_> {
    pub(super) fn entries(&self, model: &ModelRef) -> Vec<Value> {
        let mut content = Vec::new();
        if !self.reasoning.is_empty() {
            content.push(json!({"type":"thinking","thinking":self.reasoning}));
        }
        if !self.text.is_empty() {
            content.push(json!({"type":"text","text":self.text}));
        }
        content.extend(self.calls.iter().map(|call| {
            json!({
                "type":"toolCall","id":call.id,"name":call.name,"arguments":call.arguments,
            })
        }));
        let mut response = json!({
            "role":"assistant","api":self.format.as_str(),"provider":model.provider,"model":model.id,
            "thinkingLevel":level_name(self.thinking),
            "content":content,"stopReason":self.reason,"usage":usage_value(self.usage, self.rates),
        });
        if self.usage.is_some_and(|u| u.cached_input_tokens.is_none()) {
            response["usage"]["cacheReadReported"] = json!(false);
        }
        if let Some(error) = self.error {
            response["errorMessage"] = json!(error);
        }
        let mut record = message(response);
        record["id"] = json!(self.id);
        let mut entries = vec![record];
        if let Some(state) = self.state {
            entries.push(json!({
                "type":"custom","customType":"filo.provider-output",
                "data":{"assistantId":self.id,"state":state},
            }));
        }
        entries
    }
}

pub(super) fn usage_value(usage: Option<Usage>, rates: Rates) -> Value {
    json!({
        "input":usage.map_or(0, |usage| usage.input_tokens),
        "output":usage.map_or(0, |usage| usage.output_tokens),
        "cacheRead":usage.and_then(|usage| usage.cached_input_tokens).unwrap_or(0),
        "cacheWrite":usage.and_then(|usage| usage.cache_write_tokens).unwrap_or(0),
        "reasoning":usage.and_then(|usage| usage.reasoning_tokens),
        "totalTokens":usage.map_or(0, |usage| usage.total_tokens),
        "cost":rates.estimate(usage),
    })
}

pub(super) fn tool_result(
    call: &ToolCall,
    content: &[Value],
    details: &Value,
    is_error: bool,
) -> Value {
    message(json!({
        "role":"toolResult","toolCallId":call.id,"toolName":call.name,
        "content":content,"details":details,"isError":is_error,
    }))
}

fn image_of(block: &Value) -> Option<Image> {
    if block["type"] != "image" {
        return None;
    }
    Some(Image {
        mime_type: block["mimeType"].as_str()?.into(),
        data: block["data"].as_str()?.into(),
    })
}

pub(super) fn images_of(content: &[Value]) -> Vec<Image> {
    content.iter().filter_map(image_of).collect()
}

fn text_only(content: &Value) -> Option<String> {
    if let Some(text) = content.as_str() {
        return Some(text.into());
    }
    Some(
        content
            .as_array()?
            .iter()
            .filter(|block| block["type"] == "text")
            .filter_map(|block| block["text"].as_str())
            .collect::<Vec<_>>()
            .join("\n\n"),
    )
}

fn append_hidden(message: Option<&mut ChatMessage>, hidden: &str) {
    match message {
        Some(ChatMessage::User(previous) | ChatMessage::Tool { text: previous, .. }) => {
            previous.push_str("\n\n");
            previous.push_str(hidden);
        }
        Some(ChatMessage::UserParts(parts)) => parts.push(InputContent::Text(hidden.into())),
        _ => (),
    }
}

fn summary_message(summary: &str) -> ChatMessage {
    ChatMessage::User(format!("Summary of earlier conversation:\n{summary}"))
}

fn user_message(content: &Value) -> ChatMessage {
    if let Some(blocks) = content.as_array()
        && blocks
            .iter()
            .any(|block| block["type"] == "image" && block["displayOnly"] != true)
    {
        ChatMessage::UserParts(
            blocks
                .iter()
                .filter(|block| block["type"] != "image" || block["displayOnly"] != true)
                .filter_map(|block| {
                    image_of(block).map(InputContent::Image).or_else(|| {
                        block["text"]
                            .as_str()
                            .map(|text| InputContent::Text(text.into()))
                    })
                })
                .collect(),
        )
    } else if let Some(blocks) = content.as_array() {
        ChatMessage::User(
            blocks
                .iter()
                .filter(|block| block["type"] == "text")
                .filter_map(|block| block["text"].as_str())
                .collect::<Vec<_>>()
                .join("\n\n"),
        )
    } else {
        ChatMessage::User(text_of(content).unwrap_or_default())
    }
}

fn text_of(content: &Value) -> Option<String> {
    if let Some(text) = content.as_str() {
        return Some(text.into());
    }
    Some(
        content
            .as_array()?
            .iter()
            .filter_map(|block| match block["type"].as_str() {
                Some("text") => block["text"].as_str().map(str::to_owned),
                Some("image") => block["mimeType"]
                    .as_str()
                    .map(|mime| format!("[image: {mime}]")),
                _ => None,
            })
            .collect::<Vec<_>>()
            .join("\n\n"),
    )
}

fn calls(content: &Value) -> Vec<ToolCall> {
    content
        .as_array()
        .into_iter()
        .flatten()
        .filter(|block| block["type"] == "toolCall")
        .filter_map(|block| {
            Some(ToolCall {
                id: block["id"].as_str()?.into(),
                name: block["name"].as_str()?.into(),
                arguments: block["arguments"].as_object()?.clone(),
            })
        })
        .collect()
}

fn read_path<'a>(call: &'a ToolCall, result: &ChatMessage) -> Option<&'a str> {
    if call.name == "read"
        && let ChatMessage::Tool {
            call_id,
            is_error: false,
            images,
            ..
        } = result
        && call_id == &call.id
        && images.is_empty()
    {
        return call.arguments.get("path")?.as_str();
    }
    None
}

// Apply after deduplication and pairing, only to the model's copy. Use the path
// the model supplied rather than disclosing a resolved path or symlink target.
pub(super) fn label_read_batch(messages: &mut [ChatMessage]) {
    let Some((ChatMessage::Assistant { tool_calls, .. }, results)) = messages.split_first_mut()
    else {
        return;
    };
    let mut paths = tool_calls
        .iter()
        .zip(results.iter())
        .filter_map(|(call, result)| read_path(call, result));
    let Some(first) = paths.next() else { return };
    if !paths.any(|path| path != first) {
        return;
    }
    for (call, result) in tool_calls.iter().zip(results) {
        if let Some(path) = read_path(call, result)
            && let ChatMessage::Tool { text, .. } = result
        {
            let start = path.ceil_char_boundary(path.len().saturating_sub(160));
            let prefix = if start == 0 { "" } else { "…" };
            let name = path[start..].escape_debug().to_string().replace(']', "\\]");
            text.insert_str(0, &format!("[{prefix}{name}]\n"));
        }
    }
}

fn complete_pairs(messages: Vec<ChatMessage>) -> Vec<ChatMessage> {
    let mut messages = messages.into_iter().peekable();
    let mut paired = Vec::new();
    while let Some(entry) = messages.next() {
        match entry {
            ChatMessage::Assistant { ref tool_calls, .. } if !tool_calls.is_empty() => {
                let ids = tool_calls
                    .iter()
                    .map(|call| call.id.clone())
                    .collect::<Vec<_>>();
                let start = paired.len();
                paired.push(entry);
                let mut by_call = BTreeMap::new();
                while matches!(messages.peek(), Some(ChatMessage::Tool { .. })) {
                    if let Some(tool @ ChatMessage::Tool { .. }) = messages.next()
                        && let ChatMessage::Tool { call_id, .. } = &tool
                    {
                        by_call.insert(call_id.clone(), tool);
                    }
                }
                paired.extend(ids.into_iter().map(|call_id| {
                    by_call
                        .remove(&call_id)
                        .unwrap_or_else(|| ChatMessage::Tool {
                            call_id,
                            text: "No tool result was saved before the session stopped.".into(),
                            images: Vec::new(),
                            is_error: true,
                        })
                }));
                label_read_batch(&mut paired[start..]);
            }
            ChatMessage::Tool { .. } => (),
            _ => paired.push(entry),
        }
    }
    paired
}

pub(super) fn model_from(journal: &Journal) -> Option<ModelRef> {
    journal.active_path().iter().rev().find_map(|entry| {
        let (provider, id) = match entry["type"].as_str()? {
            "model_change" => (&entry["provider"], &entry["modelId"]),
            "message" if entry["message"]["role"] == "assistant" => {
                (&entry["message"]["provider"], &entry["message"]["model"])
            }
            _ => return None,
        };
        Some(ModelRef {
            provider: provider.as_str()?.into(),
            id: id.as_str()?.into(),
        })
    })
}

pub(super) fn thinking_from(journal: &Journal) -> Option<ThinkingLevel> {
    journal.active_path().iter().rev().find_map(|entry| {
        (entry["type"] == "thinking_level_change")
            .then(|| serde_json::from_value(entry["thinkingLevel"].clone()).ok())
            .flatten()
    })
}

// Keep the desktop's display units (UTF-16 length and 4,800 units per image)
// separate from the engine's compaction budget. Only numbers cross this boundary.
fn display_length(value: &Value) -> usize {
    value.as_str().map_or(0, |s| s.encode_utf16().count())
}

fn block_length(content: &Value) -> usize {
    let Some(blocks) = content.as_array() else {
        return display_length(content);
    };
    blocks
        .iter()
        .map(|block| match block["type"].as_str() {
            Some("text") => display_length(&block["text"]),
            Some("thinking") => display_length(&block["thinking"]),
            Some("image") if block["displayOnly"] != true => 4800,
            Some("toolCall") => {
                display_length(&block["name"])
                    + block
                        .get("arguments")
                        .filter(|v| !v.is_null())
                        .map_or(2, |args| args.to_string().encode_utf16().count())
            }
            _ => 0,
        })
        .sum()
}

fn composition(messages: &[Value]) -> Value {
    let mut prompt = Prompt::default();
    let (mut dialogue, mut results, mut system, mut project, mut skills) = (0, 0, 0, 0, 0);
    for message in messages {
        match message["role"].as_str() {
            Some("system") => prompt.apply(message),
            Some("user" | "assistant" | "custom") => dialogue += block_length(&message["content"]),
            Some("toolResult") => results += block_length(&message["content"]),
            Some("bashExecution") if message["excludeFromContext"] != true => {
                results += display_length(&message["command"]) + display_length(&message["output"]);
            }
            Some("compactionSummary" | "branchSummary") => {
                dialogue += display_length(&message["summary"])
            }
            _ => (),
        }
    }
    for text in &prompt.text {
        system += text.encode_utf16().count();
    }
    for (key, value) in &prompt.sections {
        let length = value.encode_utf16().count();
        match key.strip_prefix(CONTEXT).unwrap_or(key) {
            "skills" => skills += length,
            "project_context" | "project-map" | "project-rules" => project += length,
            _ => system += length,
        }
    }
    let tools = if prompt.tools.is_empty() {
        0
    } else {
        json!(prompt.tools.values().collect::<Vec<_>>())
            .to_string()
            .encode_utf16()
            .count()
    };
    json!({"messages":dialogue.div_ceil(4),"results":results.div_ceil(4),
        "tools":tools.div_ceil(4),"system":system.div_ceil(4),
        "project":project.div_ceil(4),"skills":skills.div_ceil(4)})
}

pub(super) fn context_stats(
    journal: &Journal,
    live_tokens: Option<usize>,
    window: Option<u64>,
) -> Value {
    let path = journal.active_path();
    let messages = project(&path);
    let composition = composition(&messages);
    let tokens = live_tokens.unwrap_or_else(|| {
        let (_, history) = Conversation::restore_messages(messages);
        super::compaction::estimate(&history)
    });
    let mut stats =
        json!({"estimatedInputTokens":tokens, "window":window,"composition":composition});
    if let Some(metrics) = super::compaction::last_compaction(&path) {
        stats["lastCompaction"] = metrics;
    }
    stats
}

// Only the user-facing transcript and offline viewer join these parts back in.
// Keep the model history independent of display-only images.
#[derive(Default)]
pub(super) struct DisplayImages<'a>(BTreeMap<&'a str, &'a [Value]>);

impl<'a> DisplayImages<'a> {
    pub(super) fn collect(&mut self, entry: &'a Value) {
        if entry["type"] == "custom"
            && entry["customType"] == ATTACHMENTS
            && entry["display"] != false
            && let (Some(id), Some(parts)) = (
                entry["data"]["userId"].as_str(),
                entry["data"]["parts"].as_array(),
            )
        {
            self.0.insert(id, parts);
        }
    }

    pub(super) fn restore<'b>(&mut self, id: &str, blocks: &'b [Value]) -> Vec<&'b Value>
    where
        'a: 'b,
    {
        let mut result: Vec<_> = blocks.iter().collect();
        if let Some(parts) = self.0.remove(id) {
            for display in parts {
                let part = &display["part"];
                if let Some(index) = display["index"]
                    .as_u64()
                    .and_then(|i| usize::try_from(i).ok())
                    && part["type"] == "image"
                    && part["displayOnly"] == true
                {
                    result.insert(result.len().min(index), part);
                }
            }
        }
        result
    }
}

pub(super) fn read_result(journal: &Journal, include_items: bool) -> ThreadReadResult {
    let mut items = Vec::new();
    if include_items {
        let mut attachments = DisplayImages::default();
        let mut pending_calls = BTreeMap::new();
        for entry in journal.active_path() {
            attachments.collect(entry);
            let message = &entry["message"];
            let id = entry["id"].as_str().unwrap_or_default().to_owned();
            let (kind, fields) = match message["role"].as_str() {
                Some("user") => {
                    pending_calls.clear();
                    let content = &message["content"];
                    let normalized;
                    let blocks = if let Some(text) = content.as_str() {
                        normalized = [json!({"type":"text","text":text})];
                        &normalized[..]
                    } else {
                        content.as_array().map_or(&[][..], Vec::as_slice)
                    };
                    let input = attachments.restore(&id, blocks);
                    (ItemKind::User, json!({"input":input}))
                }
                Some("assistant") => {
                    // A provider may reuse the same call ID in a later assistant round.
                    pending_calls = message["content"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .filter(|block| block["type"] == "toolCall")
                        .filter_map(|block| Some((block["id"].as_str()?, block)))
                        .collect();
                    let text = text_of(&message["content"]).unwrap_or_default();
                    let reasoning = message["content"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .filter_map(|block| block["thinking"].as_str())
                        .collect::<Vec<_>>()
                        .join("");
                    let mut fields = json!({"text":text,"reasoning":reasoning,
                        "usage": message["usage"],"stopReason":message["stopReason"]});
                    if let Some(error) = message["errorMessage"].as_str() {
                        fields["errorMessage"] = json!(error);
                    }
                    (ItemKind::Assistant, fields)
                }
                Some("toolResult") => {
                    let mut fields = json!({
                        "toolCallId":message["toolCallId"],"tool":message["toolName"],
                        "result":{"content":message["content"],"details":message["details"]},
                        "isError":message["isError"],
                    });
                    if let Some(call) = message["toolCallId"]
                        .as_str()
                        .and_then(|id| pending_calls.remove(id))
                        .filter(|call| {
                            call["name"] == message["toolName"] || message["toolName"].is_null()
                        })
                    {
                        if fields["tool"].is_null() {
                            fields["tool"] = call["name"].clone();
                        }
                        if call["arguments"].is_object() {
                            fields["input"] = call["arguments"].clone();
                        }
                        if matches!(call["name"].as_str(), Some("write" | "edit"))
                            && let Some(path) = call["arguments"]["path"].as_str()
                        {
                            fields["filePath"] = json!(path);
                        }
                    }
                    (ItemKind::ToolCall, fields)
                }
                Some("bashExecution") => (ItemKind::Shell, shell_fields(message)),
                _ => continue,
            };
            items.push(Item {
                id,
                kind,
                fields: fields.as_object().cloned().unwrap_or_default(),
            });
        }
    }
    ThreadReadResult {
        stats: None,
        name: journal.name().map(str::to_owned),
        items,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn restored_batch_sources_follow_call_ids_without_changing_the_original_text() {
        let read = |id: &str, path: &str| {
            json!({"type":"toolCall","id":id,
            "name":"read","arguments":{"path":path}})
        };
        let result = |id: &str, text: &str, failed: bool| {
            json!({
                "role":"toolResult","toolName":"read","toolCallId":id,
                "content":[{"type":"text","text":text}],"isError":failed
            })
        };
        let (_, history) = Conversation::restore_messages([
            json!({"role":"assistant","content":[read("a","left/x"),read("b","right/x"),
                 read("c","gone"),read("d","strange\nname")]}),
            result("b", "2", false),
            result("c", "denied", true),
            result("d", "3", false),
            result("a", "1", false),
            json!({"role":"assistant","content":[read("a","only"),read("b","only")]}),
            result("a", "[only]\noriginal", false),
            result("b", "again", false),
        ]);
        let text = history
            .iter()
            .filter_map(|m| match m {
                ChatMessage::Tool { text, .. } => Some(text.as_str()),
                _ => None,
            })
            .collect::<Vec<_>>();
        assert_eq!(
            text,
            [
                "[left/x]\n1",
                "[right/x]\n2",
                "denied",
                "[strange\\nname]\n3",
                "[only]\noriginal",
                "again"
            ]
        );
    }

    #[test]
    fn base_prompt_separates_the_directory_from_stable_content() {
        let prompt = Prompt::default();
        let sections = BTreeMap::from([
            ("host-tools".into(), "tools".into()),
            ("role".into(), "lead".into()),
            ("project-map".into(), "project".into()),
            ("date".into(), "today".into()),
        ]);
        let patch = prompt.update(true, Path::new("sample"), sections.clone(), &[]);
        assert!(
            !patch["message"]["sections"][BASE]
                .as_str()
                .unwrap()
                .contains("sample")
        );
        assert_eq!(
            patch["message"]["sections"]["filo.cwd"],
            "Working directory: sample"
        );
        let no_base = prompt.update(false, Path::new("sample"), sections, &[]);
        assert!(no_base["message"]["sections"].get("filo.cwd").is_none());
        assert!(no_base["message"]["sections"].get(BASE).is_none());
    }

    #[test]
    fn a_section_back_at_its_system_prompt_value_is_still_announced() {
        let role = |value: &str| json!({"message":{"sections":{"filo.context.role":value}}});
        let mut prompt = Prompt::default();
        prompt.apply(&role("lead")["message"]);
        prompt.freeze();

        let direct = role("direct");
        let notice = prompt.update_notice(&direct).unwrap();
        assert!(notice.contains(r#""filo.context.role":"direct""#));
        prompt.apply(&direct["message"]);

        // Back to the system prompt's value: an empty notice replaces the one that said "direct".
        let lead = role("lead");
        let notice = prompt.update_notice(&lead).unwrap();
        assert!(notice.contains("Sections not listed are as in the system prompt."));
        assert!(notice.contains("\n{}\n"));
        prompt.apply(&lead["message"]);

        assert!(prompt.update_notice(&Value::Null).is_none());
    }

    #[test]
    fn display_only_images_stay_out_of_model_history() {
        let content = json!([
            {"type":"text","text":"Please dispatch this image."},
            {"type":"image","mimeType":"image/png","data":"dGVzdA==","displayOnly":true},
        ]);
        assert!(
            matches!(user_message(&content), ChatMessage::User(text) if text == "Please dispatch this image.")
        );
        assert_eq!(content[1]["data"], "dGVzdA==");
    }

    #[test]
    fn restoring_a_partially_written_tool_round_keeps_calls_paired() {
        let output = complete_pairs(vec![
            ChatMessage::Assistant {
                text: None,
                state: None,
                tool_calls: ["complete", "missing"]
                    .into_iter()
                    .map(|id| ToolCall {
                        id: id.into(),
                        name: "read".into(),
                        arguments: serde_json::Map::new(),
                    })
                    .collect(),
            },
            ChatMessage::Tool {
                call_id: "complete".into(),
                text: "recorded".into(),
                images: Vec::new(),
                is_error: false,
            },
            ChatMessage::User("continue".into()),
        ]);
        assert!(matches!(&output[1], ChatMessage::Tool { call_id, text, .. }
                         if call_id == "complete" && text == "recorded"));
        assert!(matches!(&output[2], ChatMessage::Tool { call_id, text, .. }
                         if call_id == "missing" && text.contains("No tool result was saved")));
        assert!(matches!(&output[3], ChatMessage::User(text) if text == "continue"));
    }
}
