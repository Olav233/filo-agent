use std::collections::{BTreeMap, HashSet, VecDeque};
use std::fmt;

use eventsource_stream::{EventStreamError, Eventsource};
use futures_util::{Stream, StreamExt, stream};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ToolCall {
    pub id: String,
    pub name: String,
    pub arguments: Map<String, Value>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct Usage {
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub total_tokens: u64,
    pub cached_input_tokens: Option<u64>,
    pub cache_write_tokens: Option<u64>,
    pub reasoning_tokens: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum FinishReason {
    Stop,
    Length,
    ToolCalls,
    ContentFilter,
    Other(String),
}

impl From<String> for FinishReason {
    fn from(reason: String) -> Self {
        match reason.as_str() {
            "stop" => Self::Stop,
            "length" => Self::Length,
            "tool_calls" => Self::ToolCalls,
            "content_filter" => Self::ContentFilter,
            _ => Self::Other(reason),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "type", content = "data", rename_all = "snake_case")]
pub enum StreamEvent {
    TextDelta(String),
    ReasoningDelta(String),
    ToolCallDelta {
        index: u32,
        id: Option<String>,
        name: Option<String>,
        arguments: String,
    },
    ToolCallReady {
        index: u32,
        call: ToolCall,
    },
    ProviderOutput(Vec<Value>),
    Usage(Usage),
    Finished(FinishReason),
}

#[derive(Debug, PartialEq, Eq)]
pub enum ModelError {
    InvalidConfiguration(&'static str),
    Http {
        status: u16,
        retry_after_seconds: Option<u64>,
        /// What the provider calls this error, such as `MissingSessionID`.
        code: Option<String>,
    },
    ContextOverflow,
    ImageInput,
    MediaBudget,
    Quota(QuotaFailure),
    ProviderOverloaded,
    Transport,
    Interrupted,
    InvalidEvent(&'static str),
    ProviderError,
    InvalidToolArguments {
        index: u32,
    },
}

#[derive(Debug, PartialEq, Eq)]
pub enum QuotaFailure {
    Provider,
    ChatGptLimit,
    ChatGptUnavailable,
}

impl ModelError {
    /// The provider's name for an error. Anything that is not a plain identifier is left out,
    /// because it could be text from the request.
    pub(crate) fn code(payload: &Value) -> Option<String> {
        [&payload["code"], &payload["type"]]
            .into_iter()
            .filter_map(Value::as_str)
            .find(|code| {
                (1..=64).contains(&code.len())
                    && code.bytes().all(|byte| {
                        byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-' | b'.')
                    })
            })
            .map(str::to_owned)
    }

    pub(crate) fn from_provider(payload: &Value, status: Option<u16>) -> Option<Self> {
        for code in [payload["code"].as_str(), payload["type"].as_str()]
            .into_iter()
            .flatten()
        {
            let error = match code {
                "image_too_large"
                | "invalid_image_dimensions"
                | "image_size_exceeded"
                | "invalid_image" => Self::ImageInput,
                "media_payload_too_large" | "too_many_images" => Self::MediaBudget,
                "context_length_exceeded"
                | "context_window_exceeded"
                | "model_context_window_exceeded" => Self::ContextOverflow,
                "subscription_sharing_usage_limit_exceeded" => {
                    Self::Quota(QuotaFailure::ChatGptLimit)
                }
                "subscription_sharing_usage_unavailable" => {
                    Self::Quota(QuotaFailure::ChatGptUnavailable)
                }
                "insufficient_quota" | "billing_hard_limit_reached" | "credit_balance_too_low" => {
                    Self::Quota(QuotaFailure::Provider)
                }
                "overloaded_error" | "rate_limit_error" | "api_error" | "server_error"
                    if status.is_none() =>
                {
                    Self::ProviderOverloaded
                }
                _ => continue,
            };
            return Some(error);
        }
        if status.is_none_or(|value| value == 400 || value == 413)
            && let Some(message) = payload["message"].as_str()
        {
            let lower = message.to_ascii_lowercase();
            if lower.contains("image")
                && ["dimension", "too large", "exceeds", "pixels", "resolution"]
                    .iter()
                    .any(|marker| lower.contains(marker))
            {
                return Some(Self::ImageInput);
            }
            if lower.contains("prompt is too long") || lower.contains("maximum context length") {
                return Some(Self::ContextOverflow);
            }
            if lower.contains("credit balance is too low") {
                return Some(Self::Quota(QuotaFailure::Provider));
            }
        }
        None
    }

    pub fn is_retryable(&self) -> bool {
        matches!(
            self,
            Self::ProviderOverloaded
                | Self::Transport
                | Self::Interrupted
                | Self::Http {
                    status: 429 | 500..=599,
                    ..
                }
        )
    }
}

impl fmt::Display for ModelError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidConfiguration(message) => {
                write!(formatter, "Invalid model configuration: {message}")
            }
            Self::Http { status, code, .. } => {
                write!(formatter, "Model endpoint returned HTTP {status}")?;
                match code {
                    Some(code) => write!(formatter, " ({code})"),
                    None => Ok(()),
                }
            }
            Self::ContextOverflow => formatter.write_str("Model context window exceeded"),
            Self::ImageInput => {
                formatter.write_str("图片尺寸或格式无法处理，请缩小图片或改用局部截图。")
            }
            Self::MediaBudget => {
                formatter.write_str("图片数量或请求体积超限，请减少附件或压缩会话后重试。")
            }
            Self::Quota(QuotaFailure::Provider) => {
                formatter.write_str("Model provider quota exhausted")
            }
            Self::Quota(QuotaFailure::ChatGptLimit) => {
                formatter.write_str("ChatGPT subscription quota exhausted")
            }
            Self::Quota(QuotaFailure::ChatGptUnavailable) => {
                formatter.write_str("This ChatGPT subscription is unavailable for Filo")
            }
            Self::ProviderOverloaded => {
                formatter.write_str("Model provider is temporarily unavailable")
            }
            Self::Transport => formatter.write_str("Model connection failed"),
            Self::Interrupted => {
                formatter.write_str("Model stream ended before its terminal event")
            }
            Self::InvalidEvent(message) => write!(formatter, "Invalid model event: {message}"),
            Self::ProviderError => {
                formatter.write_str("Model provider reported an error in the stream")
            }
            Self::InvalidToolArguments { index } => {
                write!(formatter, "Invalid JSON arguments for tool index {index}")
            }
        }
    }
}

impl std::error::Error for ModelError {}

/// Decode a single Chat Completions choice from arbitrary HTTP body chunks.
/// Partial tool arguments are diagnostic events until `ToolCallReady` arrives.
pub fn decode_completions<S, B, E>(body: S) -> impl Stream<Item = Result<StreamEvent, ModelError>>
where
    S: Stream<Item = Result<B, E>>,
    B: AsRef<[u8]>,
{
    decode_chat(body, false)
}

pub(crate) fn decode_chat<S, B, E>(
    body: S,
    mistral: bool,
) -> impl Stream<Item = Result<StreamEvent, ModelError>>
where
    S: Stream<Item = Result<B, E>>,
    B: AsRef<[u8]>,
{
    stream::try_unfold(
        (Box::pin(body.eventsource()), Decoder::default()),
        move |(mut body, mut decoder)| async move {
            loop {
                if let Some(event) = decoder.events.pop_front() {
                    return Ok(Some((event, (body, decoder))));
                }
                if decoder.done {
                    return Ok(None);
                }
                let frame = match body.next().await {
                    Some(Ok(frame)) => frame,
                    Some(Err(EventStreamError::Transport(_))) => return Err(ModelError::Transport),
                    Some(Err(_)) => return Err(ModelError::InvalidEvent("malformed SSE frame")),
                    None => return Err(ModelError::Interrupted),
                };
                decoder.frame(&frame.data, mistral)?;
            }
        },
    )
}

#[derive(Default)]
struct Decoder {
    events: VecDeque<StreamEvent>,
    tools: BTreeMap<u32, PartialTool>,
    usage: Option<Usage>,
    finish: Option<FinishReason>,
    done: bool,
}

impl Decoder {
    fn frame(&mut self, data: &str, mistral: bool) -> Result<(), ModelError> {
        if data.trim() == "[DONE]" {
            return self.finish();
        }
        if data.trim().is_empty() {
            return Ok(());
        }
        let chunk: Chunk = if mistral {
            let data = normalize_mistral(data)?;
            serde_json::from_value(data)
        } else {
            serde_json::from_str(data)
        }
        .map_err(|_| ModelError::InvalidEvent("invalid completion JSON"))?;
        if let Some(error) = chunk.error {
            return Err(
                ModelError::from_provider(&error, None).unwrap_or(ModelError::ProviderError)
            );
        }
        if let Some(usage) = chunk.usage {
            self.usage = Some(usage.into());
        }
        for choice in chunk.choices {
            if choice.index != 0 {
                return Err(ModelError::InvalidEvent(
                    "expected a single choice at index zero",
                ));
            }
            let pending_events = self.events.len();
            let reason = choice.finish_reason.map(FinishReason::from);
            if let Some(delta) = choice.delta {
                self.delta(delta)?;
            }
            if let Some(previous) = &self.finish {
                if self.events.len() != pending_events
                    || reason.as_ref().is_some_and(|current| current != previous)
                {
                    return Err(ModelError::InvalidEvent(
                        "choice data after its finish reason",
                    ));
                }
            } else {
                self.finish = reason;
            }
        }
        Ok(())
    }

    fn delta(&mut self, delta: Delta) -> Result<(), ModelError> {
        if let Some(reasoning) = delta
            .reasoning_content
            .or(delta.reasoning)
            .filter(|part| !part.is_empty())
        {
            self.events
                .push_back(StreamEvent::ReasoningDelta(reasoning));
        }
        for text in [delta.content, delta.refusal]
            .into_iter()
            .flatten()
            .filter(|part| !part.is_empty())
        {
            self.events.push_back(StreamEvent::TextDelta(text));
        }
        if let Some(steps) = delta.server_tool_calls.filter(|steps| !steps.is_empty()) {
            self.events.push_back(StreamEvent::ProviderOutput(steps));
            emit_citations(
                &mut self.events,
                delta.annotations.as_deref().unwrap_or_default(),
            );
        }
        for chunk in delta.tool_calls.unwrap_or_default() {
            let slot = self.tools.entry(chunk.index).or_default();
            let function = chunk.function.unwrap_or_default();
            store_metadata(&mut slot.id, &chunk.id)?;
            store_metadata(&mut slot.name, &function.name)?;
            let arguments = function.arguments.unwrap_or_default();
            slot.arguments.push_str(&arguments);
            self.events.push_back(StreamEvent::ToolCallDelta {
                index: chunk.index,
                id: chunk.id,
                name: function.name,
                arguments,
            });
        }
        Ok(())
    }

    fn finish(&mut self) -> Result<(), ModelError> {
        let reason = self.finish.take().ok_or(ModelError::Interrupted)?;
        if reason == FinishReason::ToolCalls {
            if self.tools.is_empty() {
                return Err(ModelError::InvalidEvent("tool finish without calls"));
            }
            let mut ids = HashSet::new();
            // Validate the entire batch before emitting ready calls.
            let calls: Vec<StreamEvent> = std::mem::take(&mut self.tools)
                .into_iter()
                .map(|(index, slot)| {
                    let id = slot
                        .id
                        .ok_or(ModelError::InvalidEvent("tool call is missing its id"))?;
                    if !ids.insert(id.clone()) {
                        return Err(ModelError::InvalidEvent("duplicate tool call id"));
                    }
                    let name = slot
                        .name
                        .ok_or(ModelError::InvalidEvent("tool call is missing its name"))?;
                    let arguments = serde_json::from_str(&slot.arguments)
                        .map_err(|_| ModelError::InvalidToolArguments { index })?;
                    Ok(StreamEvent::ToolCallReady {
                        index,
                        call: ToolCall {
                            id,
                            name,
                            arguments,
                        },
                    })
                })
                .collect::<Result<_, _>>()?;
            self.events.extend(calls);
        } else if reason == FinishReason::Stop && !self.tools.is_empty() {
            return Err(ModelError::InvalidEvent(
                "tool deltas without a tool finish",
            ));
        }
        if let Some(usage) = self.usage.take() {
            self.events.push_back(StreamEvent::Usage(usage));
        }
        self.events.push_back(StreamEvent::Finished(reason));
        self.done = true;
        Ok(())
    }
}

pub(crate) fn emit_citations(events: &mut VecDeque<StreamEvent>, annotations: &[Value]) {
    let mut seen = HashSet::new();
    let mut links = String::new();
    for annotation in annotations {
        if annotation["type"] != "url_citation" {
            continue;
        }
        let source = annotation.get("url_citation").unwrap_or(annotation);
        let Some(raw) = source["url"].as_str() else {
            continue;
        };
        if raw.len() > 4096 || seen.len() >= 20 {
            continue;
        }
        let Ok(url) = reqwest::Url::parse(raw) else {
            continue;
        };
        if matches!(url.scheme(), "http" | "https")
            && url.has_host()
            && url.username().is_empty()
            && url.password().is_none()
            && seen.insert(url.clone())
        {
            links.push_str(&format!("\n\n<{}>", url.as_str()));
        }
    }
    if !links.is_empty() {
        events.push_back(StreamEvent::TextDelta(links));
    }
}

fn store_metadata(slot: &mut Option<String>, value: &Option<String>) -> Result<(), ModelError> {
    let Some(value) = value.as_ref().filter(|value| !value.is_empty()) else {
        return Ok(());
    };
    if slot.as_ref().is_some_and(|previous| previous != value) {
        return Err(ModelError::InvalidEvent(
            "tool call metadata changed within a slot",
        ));
    }
    if slot.is_none() {
        *slot = Some(value.clone());
    }
    Ok(())
}

#[derive(Default)]
struct PartialTool {
    id: Option<String>,
    name: Option<String>,
    arguments: String,
}

#[derive(Deserialize)]
struct Chunk {
    #[serde(default)]
    choices: Vec<Choice>,
    usage: Option<WireUsage>,
    error: Option<Value>,
}

#[derive(Deserialize)]
struct Choice {
    index: u32,
    delta: Option<Delta>,
    finish_reason: Option<String>,
}

#[derive(Deserialize)]
struct Delta {
    content: Option<String>,
    refusal: Option<String>,
    reasoning: Option<String>,
    reasoning_content: Option<String>,
    tool_calls: Option<Vec<ToolDelta>>,
    server_tool_calls: Option<Vec<Value>>,
    annotations: Option<Vec<Value>>,
}

#[derive(Deserialize)]
struct ToolDelta {
    index: u32,
    id: Option<String>,
    function: Option<FunctionDelta>,
}

#[derive(Default, Deserialize)]
struct FunctionDelta {
    name: Option<String>,
    arguments: Option<String>,
}

#[derive(Deserialize)]
struct WireUsage {
    prompt_tokens: u64,
    completion_tokens: u64,
    total_tokens: u64,
    prompt_tokens_details: Option<PromptDetails>,
    completion_tokens_details: Option<CompletionDetails>,
}

#[derive(Deserialize)]
struct PromptDetails {
    cached_tokens: Option<u64>,
    cache_write_tokens: Option<u64>,
}

#[derive(Deserialize)]
struct CompletionDetails {
    reasoning_tokens: Option<u64>,
}

impl From<WireUsage> for Usage {
    fn from(usage: WireUsage) -> Self {
        Self {
            input_tokens: usage.prompt_tokens,
            output_tokens: usage.completion_tokens,
            total_tokens: usage.total_tokens,
            cached_input_tokens: usage
                .prompt_tokens_details
                .as_ref()
                .and_then(|details| details.cached_tokens),
            cache_write_tokens: usage
                .prompt_tokens_details
                .and_then(|details| details.cache_write_tokens),
            reasoning_tokens: usage
                .completion_tokens_details
                .and_then(|details| details.reasoning_tokens),
        }
    }
}

fn normalize_mistral(data: &str) -> Result<Value, ModelError> {
    use serde_json::json;
    let invalid = || ModelError::InvalidEvent("invalid Mistral content");
    let mut body: Value = serde_json::from_str(data).map_err(|_| invalid())?;
    if let Some(choices) = body["choices"].as_array_mut() {
        for choice in choices {
            if choice["finish_reason"] == "model_length" {
                choice["finish_reason"] = json!("length");
            }
            let Some(delta) = choice.get_mut("delta") else {
                continue;
            };
            if let Some(items) = delta["content"].as_array() {
                let mut text = String::new();
                let mut thinking = String::new();
                for item in items {
                    if let Some(value) = item.as_str() {
                        text.push_str(value);
                    } else if item["type"] == "text" {
                        text.push_str(item["text"].as_str().ok_or_else(invalid)?);
                    } else if item["type"] == "thinking" {
                        for part in item["thinking"].as_array().ok_or_else(invalid)? {
                            thinking.push_str(part["text"].as_str().ok_or_else(invalid)?);
                        }
                    }
                }
                delta["content"] = json!(text);
                if !thinking.is_empty() {
                    delta["reasoning_content"] = json!(thinking);
                }
            }
            if let Some(calls) = delta["tool_calls"].as_array_mut() {
                for (position, call) in calls.iter_mut().enumerate() {
                    if !call.is_object() {
                        return Err(invalid());
                    }
                    if call["index"].is_null() {
                        call["index"] = json!(position);
                    }
                    if call["function"]["arguments"].is_object() {
                        call["function"]["arguments"] =
                            json!(call["function"]["arguments"].to_string());
                    }
                }
            }
        }
    }
    Ok(body)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn an_http_error_names_the_provider_code_but_never_its_text() {
        let shown = |payload: Value| {
            ModelError::Http {
                status: 400,
                retry_after_seconds: None,
                code: ModelError::code(&payload),
            }
            .to_string()
        };
        assert_eq!(
            shown(json!({"type":"MissingSessionID","message":"private text"})),
            "Model endpoint returned HTTP 400 (MissingSessionID)"
        );
        assert_eq!(
            shown(json!({"code":null,"type":"invalid_request_error"})),
            "Model endpoint returned HTTP 400 (invalid_request_error)"
        );
        for payload in [
            json!({"type":"private text"}),
            json!({"code":400}),
            Value::Null,
        ] {
            assert_eq!(shown(payload), "Model endpoint returned HTTP 400");
        }
    }
}
