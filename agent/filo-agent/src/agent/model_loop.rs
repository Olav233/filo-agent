use std::{
    collections::{BTreeMap, hash_map::RandomState},
    hash::BuildHasher,
    io,
    path::Path,
    sync::Arc,
    time::Duration,
};

use filo_llm::{
    ChatMessage, FinishReason, InputContent, ModelError, ModelFormat, ModelRequest, ProviderState,
    QuotaFailure, StreamEvent, ToolCall, ToolChoice, Usage,
};
use filo_protocol::{
    events::{
        AssistantItem, CompletedItem, ItemCompleted, ItemContent, ItemDelta, ItemStarted,
        McpServerStatus, ModelFallback, NotificationBody, QueueUpdated, RetryEvent, ThreadEvent,
        TurnEvent, TurnSettled, TurnStatus,
    },
    requests::ThreadConfigureParams,
    types::{
        CompactionMode, InputPart, Item, ItemKind, JsonObject, McpServer, ModelRef, Queue,
        ThinkingLevel,
    },
};
use futures_util::{StreamExt, future::join_all};
use serde_json::{Value, json};
use tokio::sync::watch;

use super::{
    abort,
    actor::TurnInput,
    catalog::{Catalog, Entry, Rates},
    compaction::{self, Compactor, RequestContext},
    context_recovery,
    conversation::{self, Conversation, ResponseRecord, UserSetup},
    echo::emit_user,
    queue::{self, TurnQueue},
    tools::{ToolRun, Tools},
};
use crate::rpc::Connection;

pub(super) struct ModelLoop {
    model: ModelRef,
    catalog: Arc<Catalog>,
    tools: Tools,
    default_prompt: bool,
    thinking: ThinkingLevel,
    compactor: Compactor,
    next_tools: Option<Tools>,
    refresh_tools_at_boundary: bool,
    skill_directory: Option<String>,
}

#[derive(Clone, Copy)]
pub(super) struct TurnRun<'a> {
    pub connection: &'a Connection,
    pub turn: &'a TurnEvent,
    pub cwd: &'a Path,
    pub cache_key: &'a str,
    pub queue: &'a TurnQueue,
}

impl ModelLoop {
    pub(super) fn new(
        model: ModelRef,
        catalog: Arc<Catalog>,
        tools: Tools,
        default_prompt: bool,
        thinking: ThinkingLevel,
        mode: CompactionMode,
    ) -> Self {
        Self {
            model,
            catalog,
            tools,
            default_prompt,
            thinking,
            compactor: Compactor::new(mode),
            next_tools: None,
            refresh_tools_at_boundary: false,
            skill_directory: None,
        }
    }

    pub(super) fn context_window(&self) -> Option<u64> {
        self.window_at(self.catalog.get(&self.model).as_deref())
    }

    fn window_at(&self, entry: Option<&Entry>) -> Option<u64> {
        entry
            .and_then(|entry| entry.model(&self.model.id))
            .map(|model| model.context_limit(self.compactor.window))
            .or(self.compactor.window)
    }

    pub(super) fn fork_options(&self) -> filo_protocol::types::ThreadOptions {
        serde_json::from_value(json!({
            "model":self.model,"thinking":self.thinking,"tools":self.tools.names(),
            "permissionKinds":self.tools.permissions(),
            "ptc":self.tools.ptc_enabled(),
            "basePrompt":if self.default_prompt {"default"} else {"none"},
            "compaction":{"mode":self.compactor.mode},
            "hostTools":self.tools.host_specs().collect::<Vec<_>>(),
            "mcpServers":self.tools.mcp_specs(),
            "skills":self.tools.skill_paths(),
        }))
        .expect("valid thread options")
    }

    pub(super) fn configure_mcp(
        &mut self,
        pool: &super::tools::mcp::Pool,
        servers: BTreeMap<String, McpServer>,
        cwd: &Path,
        thread: &str,
    ) -> io::Result<Vec<McpServerStatus>> {
        self.tools.set_mcp(pool, servers, cwd, thread)?;
        if let Some(next) = &mut self.next_tools {
            next.copy_mcp(&self.tools);
        }
        Ok(self.tools.mcp_status())
    }

    pub(super) async fn reconnect_mcp(&self, server: &str) -> io::Result<McpServerStatus> {
        self.tools.reconnect_mcp(server).await
    }

    pub(super) fn configure(
        &mut self,
        params: ThreadConfigureParams,
    ) -> io::Result<(ModelRef, ThinkingLevel)> {
        let model = params.settings.model.as_ref().unwrap_or(&self.model);
        let thinking = params.settings.thinking.unwrap_or(self.thinking);
        let entry = self
            .catalog
            .get(model)
            .ok_or_else(|| io::Error::other("Model is unavailable in the provider catalog"))?;
        entry
            .reasoning(&model.id, thinking)
            .map_err(io::Error::other)?;
        if let Some(window) = params.context_window
            && (window == 0
                || entry
                    .model(&model.id)
                    .is_some_and(|model| window > model.context_window))
        {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "contextWindow exceeds the selected model's limits",
            ));
        }
        if let Some(names) = params.settings.tools {
            let permissions = params
                .settings
                .permission_kinds
                .clone()
                .unwrap_or_else(|| self.tools.permissions());
            let mut requested = Tools::new(Some(names), permissions, self.tools.ptc_enabled())?;
            requested.copy_extensions(&self.tools);
            self.tools.defer_declarations(&requested);
            self.next_tools = Some(requested);
        }
        if let Some(permissions) = params.settings.permission_kinds {
            if let Some(tools) = &mut self.next_tools {
                tools.set_permissions(permissions.clone());
            }
            self.tools.set_permissions(permissions);
        }
        if model.provider != self.model.provider || model.id != self.model.id {
            self.compactor.window = None;
        }
        if let Some(model) = params.settings.model {
            self.model = model;
        }
        self.thinking = thinking;
        if let Some(window) = params.context_window {
            self.compactor.window = Some(window);
        }
        if let Some(enabled) = params.auto_compaction {
            self.compactor.enabled = enabled;
        }
        if let Some(options) = params.compaction {
            self.compactor.mode = options.mode;
        }
        Ok((
            ModelRef {
                provider: self.model.provider.clone(),
                id: self.model.id.clone(),
            },
            thinking,
        ))
    }

    fn request(&self, messages: Vec<ChatMessage>, cache_key: &str) -> ModelRequest {
        let mut request = ModelRequest::new(&self.model.id, messages);
        request.provider.clone_from(&self.model.provider);
        request.tools = self.tools.definitions();
        request.tool_choice = (!request.tools.is_empty()).then_some(ToolChoice::Auto);
        request.cache_key = Some(cache_key.into());
        request
    }

    fn seed_snapshot(&self, conversation: &Conversation) -> SeedSource {
        SeedSource {
            session: conversation.snapshot(),
            model: self.catalog.get(&self.model).map(|entry| SeedModel {
                entry,
                request: self.request(
                    Vec::new(),
                    conversation.cache_identity().unwrap_or_default(),
                ),
                window: self.compactor.window,
                default_prompt: self.default_prompt,
            }),
        }
    }

    pub(super) async fn handoff(
        &self,
        conversation: &Conversation,
        leaf: &str,
    ) -> io::Result<(String, Vec<Value>)> {
        let entry = self
            .catalog
            .get(&self.model)
            .ok_or_else(|| io::Error::other("Model is unavailable"))?;
        let (prompts, history) =
            Conversation::seed_messages(conversation.journal(), leaf, self.default_prompt)?;
        let request = self.request(prompts, conversation.cache_identity().unwrap_or_default());
        let path = conversation.journal().path(Some(leaf))?;
        compaction::handoff(entry, request, history, &path, self.compactor.window).await
    }

    pub(super) async fn compact(
        &mut self,
        event: ThreadEvent,
        connection: &Connection,
        cache_key: &str,
        conversation: &mut Conversation,
        instructions: Option<String>,
    ) -> io::Result<Value> {
        let entry = self
            .catalog
            .get(&self.model)
            .ok_or_else(|| io::Error::other("Model is unavailable"))?;
        let request = self.request(
            conversation.prompts(self.default_prompt),
            conversation.cache_identity().unwrap_or(cache_key),
        );
        let (_signal, mut cancel) = watch::channel(false);
        let checkpoints = checkpoint_count(conversation);
        self.compactor
            .prepare(
                RequestContext {
                    connection,
                    event,
                    entry,
                    request,
                },
                conversation,
                Some(instructions),
                &mut cancel,
            )
            .await?;
        let applied = checkpoint_count(conversation) > checkpoints;
        if applied {
            self.refresh_tools_at_boundary = true;
            if let Some(tools) = self.next_tools.take() {
                self.tools = tools;
            }
        }
        Ok(json!({"compacted":applied}))
    }

    async fn append_input(
        &self,
        run: TurnRun<'_>,
        input: TurnInput,
        id: &str,
        conversation: &mut Conversation,
    ) -> io::Result<(Vec<ChatMessage>, bool)> {
        let TurnInput { input, context, .. } = input;
        let mut context = context;
        let host_prompt = self.tools.host_prompt();
        if !host_prompt.is_empty() {
            context.sections.insert("host-tools".into(), host_prompt);
        }
        if let Some(directory) = self.tools.mcp_prompt() {
            context
                .sections
                .insert("mcp-tools".into(), directory.into());
        }
        if let Some(directory) = &self.skill_directory {
            context.sections.insert("skills".into(), directory.clone());
        }
        let definitions = self.tools.definitions();
        let hidden = context
            .hidden
            .into_iter()
            .chain(
                self.next_tools
                    .as_ref()
                    .map(|requested| self.tools.changes_notice(requested)),
            )
            .chain(self.tools.mcp_notice())
            .collect::<Vec<_>>();
        let hidden = (!hidden.is_empty()).then(|| hidden.join("\n\n"));
        let prompts = conversation
            .user(
                id,
                &input,
                hidden.as_deref(),
                UserSetup {
                    cwd: run.cwd,
                    model: &self.model,
                    default_prompt: self.default_prompt,
                    thinking: self.thinking,
                    sections: context.sections,
                    tools: &definitions,
                },
            )
            .await?;
        emit_user(run.connection, run.turn, id, &input).await?;
        let has_image = input.iter().any(|part| {
            matches!(
                part,
                InputPart::Image {
                    display_only: false,
                    ..
                }
            )
        });

        Ok((prompts, has_image))
    }

    pub(super) async fn run(
        &mut self,
        run: TurnRun<'_>,
        mut input: TurnInput,
        mut cancel: watch::Receiver<bool>,
        conversation: &mut Conversation,
    ) -> io::Result<()> {
        let mut entry = self.catalog.get(&self.model);
        let fallback = input.fallback.take();
        let mut primary_failure = None;
        run.send(NotificationBody::TurnStarted(run.turn.clone()))
            .await?;
        if let Some(plan) = &fallback
            && plan.model == self.model
            && let Some(primary) = plan
                .unavailable_primary
                .as_ref()
                .filter(|model| **model != self.model)
            && !*cancel.borrow()
        {
            let error = json!({"code":"model_unavailable","message":"The selected model is unavailable","retryable":false});
            primary_failure = Some(
                run.model_fallback(&self.model, self.thinking, primary.clone(), error)
                    .await?,
            );
        }
        let mut alternative = fallback
            .filter(|plan| plan.unavailable_primary.is_none() && plan.model != self.model)
            .and_then(|plan| self.catalog.get(&plan.model).map(|entry| (plan, entry)));
        let replaced = self
            .compactor
            .at_boundary(run.connection, conversation)
            .await?;
        if (replaced || self.refresh_tools_at_boundary || conversation.history.is_empty())
            && let Some(tools) = self.next_tools.take()
        {
            self.tools = tools;
        }
        let replan = replaced || self.refresh_tools_at_boundary;
        if replan {
            conversation.begin_context_window();
        }
        self.refresh_tools_at_boundary = false;
        let window = self.window_at(entry.as_deref()).unwrap_or(0);
        let servers = tokio::select! {
            biased;
            _ = abort::requested(&mut cancel) => return run.settle(RoundEnd::Aborted).await,
            servers = self.tools.refresh_mcp(window,replan) => servers,
        };
        if !servers.is_empty() {
            run.connection
                .notify(&NotificationBody::McpStatus(
                    filo_protocol::events::McpStatus {
                        turn: run.turn.clone(),
                        servers,
                    },
                ))
                .await?;
        }
        self.skill_directory = self.tools.skill_prompt(window, replan).map(str::to_owned);
        let mut input_number = 0;
        let (mut prompts, mut has_image) = self
            .append_input(
                run,
                input,
                &format!("{}-user", run.turn.turn_id),
                conversation,
            )
            .await?;

        let cache_key: String = conversation
            .cache_identity()
            .unwrap_or(run.cache_key)
            .chars()
            .take(64)
            .collect();
        let mut tried_compaction = false;
        for index in 1.. {
            let checkpoints = checkpoint_count(conversation);
            let mut request_override = if let Some(entry) = &entry {
                let request = self.request(prompts.clone(), &cache_key);
                self.compactor
                    .prepare(
                        RequestContext {
                            connection: run.connection,
                            event: ThreadEvent {
                                thread_id: run.turn.thread_id.clone(),
                                turn_id: Some(run.turn.turn_id.clone()),
                            },
                            entry: Arc::clone(entry),
                            request,
                        },
                        conversation,
                        None,
                        &mut cancel,
                    )
                    .await?
            } else {
                None
            };
            self.refresh_tools_at_boundary |= checkpoint_count(conversation) > checkpoints;
            let mut estimated = 0;
            let mut retry: Option<RetryEvent> = None;
            let mut attempt = 0;
            let mut response_index = 0;
            let (round, result) = loop {
                let mut round = Round::new(run, index, response_index);
                response_index += 1;
                let outcome = match entry.as_ref() {
                    Some(entry) => {
                        let mut messages: Vec<_> = prompts
                            .iter()
                            .chain(request_override.as_ref().unwrap_or(&conversation.history))
                            .cloned()
                            .collect();
                        let model = entry
                            .model(&self.model.id)
                            .expect("catalog resolved the model");
                        round.format = entry.endpoint.format();
                        round.rates = Rates::from(model);
                        let supports_images = model.input.iter().any(|input| input == "image");
                        if has_image && !supports_images {
                            RoundEnd::Failed(ModelError::InvalidConfiguration(
                                "the model does not accept image input",
                            ))
                        } else {
                            if !supports_images {
                                messages.iter_mut().for_each(text_only);
                            }
                            estimated = compaction::estimate(&messages);
                            let mut request = self.request(messages, &cache_key);
                            if round.format != ModelFormat::OpenaiCompletions {
                                request.max_tokens = u32::try_from(model.max_tokens)
                                    .ok()
                                    .filter(|tokens| *tokens > 0);
                            }
                            match entry.reasoning(&self.model.id, self.thinking) {
                                Ok(reasoning) => {
                                    request.reasoning = reasoning;
                                    round.receive(entry, &request, &mut cancel).await?
                                }
                                Err(error) => RoundEnd::Failed(error),
                            }
                        }
                    }
                    None => RoundEnd::Failed(ModelError::InvalidConfiguration(
                        "model is no longer in the provider catalog",
                    )),
                };
                if let Some(mut event) = retry.take() {
                    event.error = outcome.error().unwrap_or(Value::Null);
                    run.send(NotificationBody::RetryEnded(event)).await?;
                }
                if matches!(outcome, RoundEnd::Failed(ModelError::ContextOverflow))
                    && !tried_compaction
                    && let Some(entry) = &entry
                {
                    tried_compaction = true;
                    self.compactor.cancel_pending(run.connection).await?;
                    if context_recovery::recover(
                        entry,
                        &self.model,
                        self.compactor.window,
                        run,
                        conversation,
                        &mut cancel,
                    )
                    .await?
                    {
                        if round.assistant_started {
                            round
                                .complete(&outcome, &self.model, self.thinking, None)
                                .await?;
                        }
                        self.refresh_tools_at_boundary = true;
                        request_override = None;
                        continue;
                    }
                    if *cancel.borrow() {
                        break (round, RoundEnd::Aborted);
                    }
                }
                let Some(delay) = retry_delay(&outcome, attempt) else {
                    break (round, outcome);
                };
                if round.assistant_started {
                    round
                        .complete(&outcome, &self.model, self.thinking, None)
                        .await?;
                }
                attempt += 1;
                let event = RetryEvent {
                    turn: run.turn.clone(),
                    attempt,
                    delay_ms: u64::try_from(delay.as_millis()).unwrap_or(u64::MAX),
                    error: outcome.error().unwrap_or(Value::Null),
                };
                run.send(NotificationBody::RetryStarted(RetryEvent {
                    turn: event.turn.clone(),
                    attempt,
                    delay_ms: event.delay_ms,
                    error: event.error.clone(),
                }))
                .await?;
                tokio::select! {
                    biased;
                    _ = abort::requested(&mut cancel) => {
                        run.send(NotificationBody::RetryEnded(RetryEvent {error:json!({"code":"aborted"}), ..event})).await?;
                        return run.settle(RoundEnd::Aborted).await;
                    },
                    _ = tokio::time::sleep(delay) => (),
                }
                retry = Some(event);
            };

            self.compactor.measured(estimated, round.usage);
            let round = round
                .complete(&result, &self.model, self.thinking, Some(conversation))
                .await?;
            if let RoundEnd::Done(_) = result {
                conversation.history.push(ChatMessage::Assistant {
                    text: (!round.text.is_empty()).then_some(round.text),
                    tool_calls: round.calls.clone(),
                    state: round.state,
                });
                let finishing = round.calls.is_empty();
                if !finishing {
                    self.run_tools(run, &round.calls, &cancel, conversation)
                        .await?;
                }
                if *cancel.borrow() {
                    return run.settle(RoundEnd::Aborted).await;
                }
                if let Some(input) = run.next_input(finishing).await? {
                    input_number += 1;
                    (prompts, has_image) = self
                        .append_input(
                            run,
                            input,
                            &format!("{}-user-{input_number}", run.turn.turn_id),
                            conversation,
                        )
                        .await?;
                } else if finishing {
                    return run.settle(result).await;
                }
                continue;
            }
            if *cancel.borrow() {
                return run.settle(RoundEnd::Aborted).await;
            }
            if let Some(error) = result.error()
                && let Some((plan, next)) = alternative.take()
            {
                let thinking = plan
                    .thinking
                    .filter(|level| next.reasoning(&plan.model.id, *level).is_ok())
                    .unwrap_or(ThinkingLevel::Off);
                self.compactor.switch_model(run.connection).await?;
                conversation.switch_model(&plan.model, thinking).await?;
                let primary = std::mem::replace(&mut self.model, plan.model);
                self.thinking = thinking;
                entry = Some(next);
                tried_compaction = false;
                prompts.push(ChatMessage::System(
                    "Continue the current request using the tool results already in the conversation. Avoid repeating completed actions."
                        .into(),
                ));
                primary_failure = Some(
                    run.model_fallback(&self.model, thinking, primary, error)
                        .await?,
                );
                continue;
            }
            return run
                .settle_with_primary_failure(result, primary_failure)
                .await;
        }
        unreachable!()
    }

    async fn run_tools(
        &self,
        run: TurnRun<'_>,
        calls: &[ToolCall],
        cancel: &watch::Receiver<bool>,
        conversation: &mut Conversation,
    ) -> io::Result<()> {
        let mut completed_batch = false;
        for batch in calls.chunk_by(|left, right| {
            self.tools.can_batch(&left.name) && self.tools.can_batch(&right.name)
        }) {
            let mut records = Vec::new();
            let tools = ToolRun {
                connection: run.connection,
                turn: run.turn,
                cwd: run.cwd,
                cancel: cancel.clone(),
                journal: conversation.journal(),
                parent_tool_call_id: None,
            };
            let skipped = if *cancel.borrow() {
                Some("Tool was skipped after turn abort")
            } else if completed_batch && run.queue.has_steering() {
                Some("Tool was skipped because the user changed the request")
            } else {
                None
            };
            if let Some(text) = skipped {
                for call in batch {
                    {
                        records.push(conversation::tool_result(
                            call,
                            &[json!({"type":"text","text":text})],
                            &Value::Null,
                            true,
                        ));
                    }
                    conversation.history.push(ChatMessage::Tool {
                        call_id: call.id.clone(),
                        text: text.into(),
                        images: Vec::new(),
                        is_error: true,
                    });
                }
            } else {
                if batch.iter().any(|call| self.tools.is_host(&call.name)) {
                    run.queue.set_seed(Some(self.seed_snapshot(conversation)));
                }
                // Read-only batches may finish in any order; preserve the model's call order.
                let results =
                    join_all(batch.iter().map(|call| self.tools.run(tools.clone(), call))).await;
                run.queue.set_seed(None);
                for (call, result) in batch.iter().zip(results) {
                    let result = result?;
                    records.push(result.record);
                    conversation.history.push(ChatMessage::Tool {
                        call_id: call.id.clone(),
                        text: result.text,
                        images: result.images,
                        is_error: result.is_error,
                    });
                }
            }
            conversation.append(records).await?;
            completed_batch = true;
        }
        Ok(())
    }
}

pub(super) struct SeedSource {
    pub session: filo_session::SessionSnapshot,
    model: Option<SeedModel>,
}

struct SeedModel {
    entry: Arc<Entry>,
    request: ModelRequest,
    window: Option<u64>,
    default_prompt: bool,
}

impl SeedSource {
    pub(super) async fn summarize(&self, leaf: &str) -> io::Result<(String, Vec<Value>)> {
        let model = self
            .model
            .as_ref()
            .ok_or_else(|| io::Error::other("Source model is unavailable"))?;
        let path = self.session.journal.path(Some(leaf))?;
        let (prompts, history) =
            Conversation::seed_messages(&self.session.journal, leaf, model.default_prompt)?;
        let mut request = ModelRequest::new(&model.request.model, prompts);
        request.provider.clone_from(&model.request.provider);
        request.tools.clone_from(&model.request.tools);
        request.tool_choice = model.request.tool_choice;
        request.cache_key.clone_from(&model.request.cache_key);
        compaction::handoff(
            Arc::clone(&model.entry),
            request,
            history,
            &path,
            model.window,
        )
        .await
    }
}

fn checkpoint_count(conversation: &Conversation) -> usize {
    conversation
        .journal()
        .entries()
        .iter()
        .filter(|entry| entry["type"] == "compaction")
        .count()
}

fn text_only(message: &mut ChatMessage) {
    match message {
        ChatMessage::UserParts(parts) => {
            let content = parts
                .iter()
                .map(|part| match part {
                    InputContent::Text(text) => text.clone(),
                    InputContent::Image(image) => format!("[image: {}]", image.mime_type),
                })
                .collect::<Vec<_>>()
                .join("\n\n");
            *message = ChatMessage::User(content);
        }
        ChatMessage::Tool { images, .. } => images.clear(),
        _ => (),
    }
}

fn retry_delay(outcome: &RoundEnd, attempt: u64) -> Option<Duration> {
    const MAX_RETRIES: u64 = 3;
    let RoundEnd::Failed(error) = outcome else {
        return None;
    };
    if attempt >= MAX_RETRIES || !error.is_retryable() {
        return None;
    }
    if let ModelError::Http {
        retry_after_seconds: Some(seconds),
        ..
    } = error
    {
        return Some(Duration::from_secs(*seconds));
    }
    let jitter = RandomState::new().hash_one(attempt) % 125;
    Some(Duration::from_millis(250 * (1 << attempt) + jitter))
}

enum RoundEnd {
    Done(FinishReason),
    Aborted,
    Failed(ModelError),
}

impl RoundEnd {
    fn reason(&self) -> &str {
        match self {
            Self::Done(FinishReason::Stop) => "stop",
            Self::Done(FinishReason::Length) => "length",
            Self::Done(FinishReason::ToolCalls) => "tool_calls",
            Self::Done(FinishReason::ContentFilter) => "content_filter",
            Self::Done(FinishReason::Other(reason)) => reason,
            Self::Aborted => "aborted",
            Self::Failed(_) => "error",
        }
    }

    fn session_reason(&self) -> &str {
        match self {
            Self::Done(FinishReason::ToolCalls) => "toolUse",
            Self::Done(FinishReason::Length) => "length",
            Self::Done(_) => "stop",
            Self::Aborted => "aborted",
            Self::Failed(_) => "error",
        }
    }

    fn error(&self) -> Option<Value> {
        match self {
            Self::Failed(error) => {
                let mut details =
                    json!({"message":error.to_string(),"retryable":error.is_retryable()});
                let code = match error {
                    ModelError::ContextOverflow => Some("context_length_exceeded"),
                    ModelError::Quota(QuotaFailure::Provider) => Some("insufficient_quota"),
                    ModelError::Quota(QuotaFailure::ChatGptLimit) => {
                        Some("subscription_sharing_usage_limit_exceeded")
                    }
                    ModelError::Quota(QuotaFailure::ChatGptUnavailable) => {
                        Some("subscription_sharing_usage_unavailable")
                    }
                    _ => None,
                };
                if let Some(code) = code {
                    details["code"] = json!(code);
                }
                if matches!(
                    error,
                    ModelError::Quota(
                        QuotaFailure::ChatGptLimit | QuotaFailure::ChatGptUnavailable
                    )
                ) {
                    details["manageUsageUrl"] = json!("https://chatgpt.com/settings/usage");
                }
                Some(details)
            }
            _ => None,
        }
    }
}

impl TurnRun<'_> {
    async fn send(&self, event: NotificationBody) -> io::Result<()> {
        self.connection.notify(&event).await
    }

    async fn model_fallback(
        &self,
        model: &ModelRef,
        thinking: ThinkingLevel,
        primary: ModelRef,
        error: Value,
    ) -> io::Result<Value> {
        let failure = json!({"model":primary,"error":error});
        self.send(NotificationBody::ModelFallback(ModelFallback {
            turn: self.turn.clone(),
            model: model.clone(),
            primary: Some(primary),
            thinking: Some(thinking),
            error: Some(error),
        }))
        .await?;
        Ok(failure)
    }

    pub(super) async fn queue_updated(&self, queue: Queue) -> io::Result<()> {
        self.send(NotificationBody::QueueUpdated(QueueUpdated {
            thread: ThreadEvent {
                thread_id: self.turn.thread_id.clone(),
                turn_id: Some(self.turn.turn_id.clone()),
            },
            queue,
        }))
        .await
    }

    pub(super) async fn next_input(&self, finishing: bool) -> io::Result<Option<TurnInput>> {
        let Some((input, state)) = self.queue.next(finishing) else {
            return Ok(None);
        };
        self.queue_updated(state).await?;
        Ok(Some(input))
    }

    pub(super) async fn clear_queue_on_exit(&self) -> io::Result<()> {
        let removed = self.queue.clear(true);
        if !(removed.steering.is_empty() && removed.follow_up.is_empty()) {
            self.queue_updated(queue::empty()).await?;
        }
        Ok(())
    }

    async fn settle(&self, result: RoundEnd) -> io::Result<()> {
        self.settle_with_primary_failure(result, None).await
    }

    async fn settle_with_primary_failure(
        &self,
        result: RoundEnd,
        primary_failure: Option<Value>,
    ) -> io::Result<()> {
        self.clear_queue_on_exit().await?;
        let status = match result {
            RoundEnd::Done(_) => TurnStatus::Done,
            RoundEnd::Aborted => TurnStatus::Aborted,
            RoundEnd::Failed(_) => TurnStatus::Failed,
        };
        let mut model_error = result.error();
        if let (Some(error), Some(primary)) = (&mut model_error, primary_failure) {
            let primary_message = primary["error"]["message"].as_str().unwrap_or_default();
            let fallback_message = error["message"].as_str().unwrap_or_default();
            error["message"] = json!(format!(
                "Primary model failed ({primary_message}). Fallback model failed ({fallback_message})."
            ));
            error["primaryFailure"] = primary;
        }
        self.send(NotificationBody::TurnSettled(TurnSettled {
            turn: self.turn.clone(),
            status,
            error: None,
            model_error,
        }))
        .await
    }
}

struct Round<'a> {
    run: TurnRun<'a>,
    id: String,
    assistant_started: bool,
    text: String,
    reasoning: String,
    usage: Option<Usage>,
    format: ModelFormat,
    rates: Rates,
    native_items: Vec<Value>,
    items: BTreeMap<u32, Option<ToolCall>>,
}

struct Response {
    text: String,
    calls: Vec<ToolCall>,
    state: Option<ProviderState>,
}

impl<'a> Round<'a> {
    fn new(run: TurnRun<'a>, index: usize, attempt: u64) -> Self {
        Self {
            run,
            id: format!("{}-assistant-{index}-{attempt}", run.turn.turn_id),
            assistant_started: false,
            text: String::new(),
            reasoning: String::new(),
            usage: None,
            format: ModelFormat::OpenaiCompletions,
            rates: Rates::default(),
            native_items: Vec::new(),
            items: BTreeMap::new(),
        }
    }

    async fn receive(
        &mut self,
        entry: &Entry,
        request: &ModelRequest,
        cancel: &mut watch::Receiver<bool>,
    ) -> io::Result<RoundEnd> {
        let stream = tokio::select! {
            biased;
            _ = abort::requested(cancel) => return Ok(RoundEnd::Aborted),
            result = entry.client.stream(&entry.endpoint, request) => result,
        };
        let stream = match stream {
            Ok(stream) => stream,
            Err(error) => return Ok(RoundEnd::Failed(error)),
        };
        tokio::pin!(stream);
        loop {
            let event = tokio::select! {
                biased;
                _ = abort::requested(cancel) => return Ok(RoundEnd::Aborted),
                event = stream.next() => event,
            };
            match event {
                Some(Ok(StreamEvent::Finished(reason))) => return Ok(RoundEnd::Done(reason)),
                Some(Ok(event)) => self.record(event).await?,
                Some(Err(error)) => return Ok(RoundEnd::Failed(error)),
                None => return Ok(RoundEnd::Failed(ModelError::Interrupted)),
            }
        }
    }

    async fn start_assistant(&mut self) -> io::Result<()> {
        if !self.assistant_started {
            self.assistant_started = true;
            self.start_item(self.id.clone(), ItemKind::Assistant, JsonObject::new())
                .await?;
        }
        Ok(())
    }

    async fn start_item(&self, id: String, kind: ItemKind, fields: JsonObject) -> io::Result<()> {
        self.run
            .send(NotificationBody::ItemStarted(ItemStarted {
                turn: self.run.turn.clone(),
                item: Item { id, kind, fields },
            }))
            .await
    }

    async fn complete_item(&self, item: CompletedItem) -> io::Result<()> {
        self.run
            .send(NotificationBody::ItemCompleted(ItemCompleted {
                turn: self.run.turn.clone(),
                item,
            }))
            .await
    }

    async fn record(&mut self, event: StreamEvent) -> io::Result<()> {
        self.start_assistant().await?;
        let mut delta = ItemDelta {
            turn: self.run.turn.clone(),
            item_id: self.id.clone(),
            text: None,
            reasoning: None,
            tool_args: None,
        };
        match event {
            StreamEvent::TextDelta(text) => {
                self.text.push_str(&text);
                delta.text = Some(text);
            }
            StreamEvent::ReasoningDelta(text) => {
                self.reasoning.push_str(&text);
                delta.reasoning = Some(text);
            }
            StreamEvent::ToolCallDelta {
                index,
                id,
                name,
                arguments,
            } => {
                delta.item_id = self.tool_item(index);
                if self.items.insert(index, None).is_none() {
                    self.start_item(
                        delta.item_id.clone(),
                        ItemKind::ToolCall,
                        fields(json!({
                            "toolCallId": id, "tool": name,
                        })),
                    )
                    .await?;
                }
                delta.tool_args = Some(arguments);
            }
            StreamEvent::ToolCallReady { index, call } => {
                self.items.insert(index, Some(call));
                return Ok(());
            }
            StreamEvent::ProviderOutput(items) => {
                self.native_items = items;
                return Ok(());
            }
            StreamEvent::Usage(usage) => {
                self.usage = Some(usage);
                return Ok(());
            }
            StreamEvent::Finished(_) => unreachable!(),
        }
        self.run.send(NotificationBody::ItemDelta(delta)).await
    }

    fn tool_item(&self, index: u32) -> String {
        format!("{}-tool-{index}", self.id)
    }

    async fn complete(
        mut self,
        end: &RoundEnd,
        model: &ModelRef,
        thinking: ThinkingLevel,
        conversation: Option<&mut Conversation>,
    ) -> io::Result<Response> {
        self.start_assistant().await?;
        let calls: Vec<_> = if matches!(end, RoundEnd::Done(_)) {
            self.items.values().filter_map(Clone::clone).collect()
        } else {
            Vec::new()
        };
        let state = if matches!(end, RoundEnd::Done(_)) && !self.native_items.is_empty() {
            Some(ProviderState {
                format: self.format,
                provider: model.provider.clone(),
                model: model.id.clone(),
                items: std::mem::take(&mut self.native_items),
            })
        } else {
            None
        };
        if let Some(conversation) = conversation {
            let error = end.error();
            let record = ResponseRecord {
                id: &self.id,
                text: &self.text,
                reasoning: &self.reasoning,
                calls: &calls,
                usage: self.usage,
                format: self.format,
                thinking,
                rates: self.rates,
                state: state.as_ref(),
                reason: end.session_reason(),
                error: error.as_ref().and_then(|error| error["message"].as_str()),
            };
            conversation.append(record.entries(model)).await?;
        }
        for (index, call) in &self.items {
            let item_fields = match (end, call) {
                (RoundEnd::Done(_), Some(call)) => {
                    fields(json!({"toolCallId":call.id, "tool":call.name, "input":call.arguments}))
                }
                _ => fields(json!({"stopReason":end.reason()})),
            };
            self.complete_item(CompletedItem::ToolCall(ItemContent {
                id: self.tool_item(*index),
                fields: item_fields,
            }))
            .await?;
        }
        let usage = self.usage.map_or(Value::Null, |usage| {
            json!({
                "input":usage.input_tokens,
                "output":usage.output_tokens,
                "totalTokens":usage.total_tokens,
                "cacheRead":usage.cached_input_tokens,
                "cacheWrite":usage.cache_write_tokens,
                "cost":self.rates.estimate(Some(usage)),
                "reasoningTokens":usage.reasoning_tokens,
            })
        });
        self.complete_item(CompletedItem::Assistant(AssistantItem {
            id: self.id.clone(),
            stop_reason: end.reason().into(),
            error: end.error(),
            usage,
            fields: fields(json!({"text": self.text, "reasoning": self.reasoning})),
        }))
        .await?;
        Ok(Response {
            text: self.text,
            calls,
            state,
        })
    }
}

fn fields(value: Value) -> JsonObject {
    match value {
        Value::Object(fields) => fields,
        _ => unreachable!("item fields must be a JSON object"),
    }
}
