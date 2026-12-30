mod bedrock;
mod google;
mod pi;

use std::collections::{BTreeMap, HashSet, VecDeque};

use eventsource_stream::{EventStreamError, Eventsource};
use futures_util::{Stream, StreamExt, stream};
use serde_json::Value;

use crate::{FinishReason, ModelError, ModelFormat, StreamEvent, ToolCall, Usage};

/// Decode a provider's byte stream into complete calls and incremental display events.
pub fn decode_model_stream<S, B, E>(
    format: ModelFormat,
    body: S,
) -> impl Stream<Item = Result<StreamEvent, ModelError>>
where
    S: Stream<Item = Result<B, E>>,
    B: AsRef<[u8]>,
{
    use futures_util::future::Either;
    match format {
        ModelFormat::OpenaiCompletions | ModelFormat::MistralConversations => Either::Left(
            crate::stream::decode_chat(body, format == ModelFormat::MistralConversations),
        ),
        ModelFormat::OpenaiResponses
        | ModelFormat::AnthropicMessages
        | ModelFormat::GoogleGenerativeAi
        | ModelFormat::PiMessages
        | ModelFormat::GoogleVertex => Either::Right(Either::Left(decode_typed(format, body))),
        ModelFormat::BedrockConverseStream => Either::Right(Either::Right(bedrock::decode(body))),
    }
}

fn decode_typed<S, B, E>(
    format: ModelFormat,
    body: S,
) -> impl Stream<Item = Result<StreamEvent, ModelError>>
where
    S: Stream<Item = Result<B, E>>,
    B: AsRef<[u8]>,
{
    stream::try_unfold(
        (Box::pin(body.eventsource()), TypedDecoder::default()),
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
                if frame.data.trim().is_empty() {
                    continue;
                }
                if frame.data.trim() == "[DONE]" {
                    return Err(ModelError::Interrupted);
                }
                let data = serde_json::from_str(&frame.data)
                    .map_err(|_| ModelError::InvalidEvent("invalid SSE data JSON"))?;
                match format {
                    ModelFormat::OpenaiResponses => decoder.responses(data)?,
                    ModelFormat::AnthropicMessages => decoder.anthropic(data)?,
                    ModelFormat::GoogleGenerativeAi | ModelFormat::GoogleVertex => {
                        decoder.google(data)?
                    }
                    ModelFormat::PiMessages => decoder.pi(data)?,
                    ModelFormat::OpenaiCompletions
                    | ModelFormat::MistralConversations
                    | ModelFormat::BedrockConverseStream => {
                        unreachable!()
                    }
                }
            }
        },
    )
}

#[derive(Default)]
struct TypedDecoder {
    events: VecDeque<StreamEvent>,
    done: bool,
    message_started: bool,
    response_text_seen: bool,
    response_thinking_seen: bool,
    finish: Option<FinishReason>,
    blocks: BTreeMap<u32, Block>,
    usage: ClaudeUsage,
    google: google::GoogleStream,
}

#[derive(Default)]
struct ClaudeUsage {
    input: Option<u64>,
    output: Option<u64>,
    read: Option<u64>,
    write: Option<u64>,
}

impl ClaudeUsage {
    fn update(&mut self, data: &Value) {
        self.input = data["input_tokens"].as_u64().or(self.input);
        self.output = data["output_tokens"].as_u64().or(self.output);
        self.read = data["cache_read_input_tokens"].as_u64().or(self.read);
        self.write = data["cache_creation_input_tokens"].as_u64().or(self.write);
    }

    fn total(&self) -> Option<Usage> {
        let input_tokens = self
            .input?
            .saturating_add(self.read.unwrap_or_default())
            .saturating_add(self.write.unwrap_or_default());
        let output_tokens = self.output?;
        Some(Usage {
            input_tokens,
            output_tokens,
            total_tokens: input_tokens.saturating_add(output_tokens),
            cached_input_tokens: self.read,
            cache_write_tokens: self.write,
            reasoning_tokens: None,
        })
    }
}

struct Block {
    value: Value,
    input: String,
    closed: bool,
}

impl TypedDecoder {
    fn responses(&mut self, data: Value) -> Result<(), ModelError> {
        match kind(&data)? {
            "response.output_text.delta" | "response.refusal.delta" => {
                self.response_text_seen = true;
                self.events.push_back(StreamEvent::TextDelta(delta(&data)?));
            }
            "response.reasoning_summary_text.delta" | "response.reasoning_text.delta" => {
                self.response_thinking_seen = true;
                self.events
                    .push_back(StreamEvent::ReasoningDelta(delta(&data)?));
            }
            "response.output_item.added" if data["item"]["type"] == "function_call" => {
                let item = &data["item"];
                self.events.push_back(StreamEvent::ToolCallDelta {
                    index: index(&data["output_index"])?,
                    id: item["call_id"].as_str().map(str::to_owned),
                    name: item["name"].as_str().map(str::to_owned),
                    arguments: item["arguments"].as_str().unwrap_or_default().into(),
                });
            }
            "response.function_call_arguments.delta" => {
                self.events.push_back(StreamEvent::ToolCallDelta {
                    index: index(&data["output_index"])?,
                    id: None,
                    name: None,
                    arguments: delta(&data)?,
                });
            }
            "response.completed" | "response.incomplete" => {
                let response = &data["response"];
                let usage = responses_usage(&response["usage"]);
                if data["type"] == "response.incomplete" {
                    let reason = match response["incomplete_details"]["reason"].as_str() {
                        Some("max_output_tokens") => FinishReason::Length,
                        Some("content_filter") => FinishReason::ContentFilter,
                        _ => return Err(ModelError::Interrupted),
                    };
                    return self.finish(reason, Vec::new(), Vec::new(), usage);
                }
                if response["status"]
                    .as_str()
                    .is_some_and(|status| status != "completed")
                {
                    return Err(ModelError::InvalidEvent("response was not completed"));
                }
                let output = response["output"]
                    .as_array()
                    .ok_or(ModelError::InvalidEvent("missing response output"))?;
                let mut items = Vec::new();
                let mut calls = Vec::new();
                for (position, item) in output.iter().enumerate() {
                    match item["type"].as_str() {
                        Some("function_call") => {
                            let index = u32::try_from(position)
                                .map_err(|_| ModelError::InvalidEvent("invalid tool index"))?;
                            if item["status"]
                                .as_str()
                                .is_some_and(|status| status != "completed")
                            {
                                return Err(ModelError::InvalidEvent(
                                    "incomplete function call in completed response",
                                ));
                            }
                            let arguments = item["arguments"]
                                .as_str()
                                .and_then(|value| serde_json::from_str(value).ok())
                                .ok_or(ModelError::InvalidToolArguments { index })?;
                            calls.push((index, call(item, "call_id", arguments)?));
                            items.push(item.clone());
                        }
                        Some("web_search_call") => items.push(item.clone()),
                        Some("message") => {
                            if !self.response_text_seen {
                                for segment in item["content"].as_array().into_iter().flatten() {
                                    let text = match segment["type"].as_str() {
                                        Some("output_text") => &segment["text"],
                                        Some("refusal") => &segment["refusal"],
                                        _ => continue,
                                    };
                                    emit_initial(&mut self.events, text, StreamEvent::TextDelta);
                                }
                            }
                            if items.iter().any(|item| item["type"] == "web_search_call") {
                                for segment in item["content"].as_array().into_iter().flatten() {
                                    if let Some(annotations) = segment["annotations"].as_array() {
                                        crate::stream::emit_citations(
                                            &mut self.events,
                                            annotations,
                                        );
                                    }
                                }
                            }
                            items.push(item.clone());
                        }
                        Some("reasoning") => {
                            if !self.response_thinking_seen {
                                for segment in item["summary"].as_array().into_iter().flatten() {
                                    emit_initial(
                                        &mut self.events,
                                        &segment["text"],
                                        StreamEvent::ReasoningDelta,
                                    );
                                }
                            }
                            items.push(item.clone());
                        }
                        _ => (),
                    }
                }
                let reason = if calls.is_empty() {
                    FinishReason::Stop
                } else {
                    FinishReason::ToolCalls
                };
                self.finish(reason, items, calls, usage)?;
            }
            "error" => {
                return Err(
                    ModelError::from_provider(data.get("error").unwrap_or(&data), None)
                        .unwrap_or(ModelError::ProviderError),
                );
            }
            "response.failed" => {
                return Err(ModelError::from_provider(&data["response"]["error"], None)
                    .unwrap_or(ModelError::ProviderError));
            }
            _ => (),
        }
        Ok(())
    }

    fn anthropic(&mut self, data: Value) -> Result<(), ModelError> {
        match kind(&data)? {
            "message_start" if !self.message_started => {
                self.message_started = true;
                self.usage.update(&data["message"]["usage"]);
            }
            "message_start" => return Err(ModelError::InvalidEvent("duplicate message start")),
            "content_block_start" => {
                let index = index(&data["index"])?;
                let block = data["content_block"].clone();
                if !self.message_started
                    || self.finish.is_some()
                    || self.blocks.contains_key(&index)
                {
                    return Err(ModelError::InvalidEvent("unexpected content block start"));
                }
                match kind(&block)? {
                    "tool_use" => self.events.push_back(StreamEvent::ToolCallDelta {
                        index,
                        id: block["id"].as_str().map(str::to_owned),
                        name: block["name"].as_str().map(str::to_owned),
                        arguments: String::new(),
                    }),
                    "text" => {
                        emit_initial(&mut self.events, &block["text"], StreamEvent::TextDelta)
                    }
                    "thinking" => emit_initial(
                        &mut self.events,
                        &block["thinking"],
                        StreamEvent::ReasoningDelta,
                    ),
                    _ => (),
                }
                self.blocks.insert(
                    index,
                    Block {
                        value: block,
                        closed: false,
                        input: String::new(),
                    },
                );
            }
            "content_block_delta" => {
                let index = index(&data["index"])?;
                let block = self
                    .blocks
                    .get_mut(&index)
                    .filter(|block| !block.closed)
                    .ok_or(ModelError::InvalidEvent(
                        "delta for a block that is not open",
                    ))?;
                let delta = &data["delta"];
                match kind(delta)? {
                    "text_delta" if block.value["type"] == "text" => {
                        self.events.push_back(StreamEvent::TextDelta(extend_json(
                            &mut block.value,
                            "text",
                            &delta["text"],
                        )?));
                    }
                    "thinking_delta" if block.value["type"] == "thinking" => {
                        self.events
                            .push_back(StreamEvent::ReasoningDelta(extend_json(
                                &mut block.value,
                                "thinking",
                                &delta["thinking"],
                            )?));
                    }
                    "signature_delta" if block.value["type"] == "thinking" => {
                        extend_json(&mut block.value, "signature", &delta["signature"])?;
                    }
                    "input_json_delta" if block.value["type"] == "tool_use" => {
                        let arguments = delta["partial_json"]
                            .as_str()
                            .ok_or(ModelError::InvalidEvent("missing tool argument delta"))?;
                        block.input.push_str(arguments);
                        self.events.push_back(StreamEvent::ToolCallDelta {
                            index,
                            id: None,
                            name: None,
                            arguments: arguments.into(),
                        });
                    }
                    "text_delta" | "thinking_delta" | "signature_delta" | "input_json_delta" => {
                        return Err(ModelError::InvalidEvent(
                            "content delta does not match its block",
                        ));
                    }
                    _ => (),
                }
            }
            "content_block_stop" => {
                let block = self
                    .blocks
                    .get_mut(&index(&data["index"])?)
                    .filter(|block| !block.closed)
                    .ok_or(ModelError::InvalidEvent(
                        "stop for a block that is not open",
                    ))?;
                block.closed = true;
            }
            "message_delta" if self.message_started => {
                self.usage.update(&data["usage"]);
                if let Some(reason) = data["delta"]["stop_reason"].as_str() {
                    let reason = match reason {
                        "end_turn" | "stop_sequence" => FinishReason::Stop,
                        "max_tokens" => FinishReason::Length,
                        "tool_use" => FinishReason::ToolCalls,
                        "refusal" => FinishReason::ContentFilter,
                        "model_context_window_exceeded" => return Err(ModelError::ContextOverflow),
                        other => FinishReason::Other(other.into()),
                    };
                    if self
                        .finish
                        .as_ref()
                        .is_some_and(|previous| previous != &reason)
                    {
                        return Err(ModelError::InvalidEvent("message stop reason changed"));
                    }
                    self.finish = Some(reason);
                }
            }
            "message_stop" => {
                let reason = self.finish.take().ok_or(ModelError::Interrupted)?;
                if self.blocks.values().any(|block| !block.closed) {
                    return Err(ModelError::Interrupted);
                }
                let mut items = Vec::new();
                let mut calls = Vec::new();
                for (index, mut block) in std::mem::take(&mut self.blocks) {
                    match block.value["type"].as_str() {
                        Some("tool_use") if reason == FinishReason::ToolCalls => {
                            if !block.input.is_empty() {
                                block.value["input"] = serde_json::from_str(&block.input)
                                    .map_err(|_| ModelError::InvalidToolArguments { index })?;
                            }
                            let arguments = block.value["input"]
                                .as_object()
                                .cloned()
                                .ok_or(ModelError::InvalidToolArguments { index })?;
                            calls.push((index, call(&block.value, "id", arguments)?));
                            items.push(block.value);
                        }
                        Some("text" | "redacted_thinking") => items.push(block.value),
                        Some("thinking")
                            if block.value["signature"]
                                .as_str()
                                .is_some_and(|s| !s.is_empty()) =>
                        {
                            items.push(block.value)
                        }
                        _ => (),
                    }
                }
                self.finish(reason, items, calls, self.usage.total())?;
            }
            "error" => {
                return Err(ModelError::from_provider(&data["error"], None)
                    .unwrap_or(ModelError::ProviderError));
            }
            _ => (),
        }
        Ok(())
    }

    fn finish(
        &mut self,
        reason: FinishReason,
        items: Vec<Value>,
        calls: Vec<(u32, ToolCall)>,
        usage: Option<Usage>,
    ) -> Result<(), ModelError> {
        if (reason == FinishReason::ToolCalls) == calls.is_empty() {
            return Err(ModelError::InvalidEvent("inconsistent tool finish"));
        }
        let mut ids = HashSet::new();
        if calls.iter().any(|(_, call)| !ids.insert(&call.id)) {
            return Err(ModelError::InvalidEvent("duplicate tool call id"));
        }
        self.events.extend(
            calls
                .into_iter()
                .map(|(index, call)| StreamEvent::ToolCallReady { index, call }),
        );
        if !items.is_empty() {
            self.events.push_back(StreamEvent::ProviderOutput(items));
        }
        self.events.extend(usage.map(StreamEvent::Usage));
        self.events.push_back(StreamEvent::Finished(reason));
        self.done = true;
        Ok(())
    }
}

fn responses_usage(usage: &Value) -> Option<Usage> {
    let input_tokens = usage["input_tokens"].as_u64()?;
    let output_tokens = usage["output_tokens"].as_u64()?;
    Some(Usage {
        input_tokens,
        output_tokens,
        total_tokens: usage["total_tokens"]
            .as_u64()
            .unwrap_or_else(|| input_tokens.saturating_add(output_tokens)),
        cached_input_tokens: usage["input_tokens_details"]["cached_tokens"].as_u64(),
        cache_write_tokens: usage["input_tokens_details"]["cache_write_tokens"].as_u64(),
        reasoning_tokens: usage["output_tokens_details"]["reasoning_tokens"].as_u64(),
    })
}

fn kind(value: &Value) -> Result<&str, ModelError> {
    value["type"]
        .as_str()
        .ok_or(ModelError::InvalidEvent("missing event type"))
}

fn index(value: &Value) -> Result<u32, ModelError> {
    value
        .as_u64()
        .and_then(|value| u32::try_from(value).ok())
        .ok_or(ModelError::InvalidEvent("missing or invalid block index"))
}

fn delta(value: &Value) -> Result<String, ModelError> {
    value["delta"]
        .as_str()
        .map(str::to_owned)
        .ok_or(ModelError::InvalidEvent("missing text delta"))
}

fn call(
    value: &Value,
    id_field: &str,
    arguments: serde_json::Map<String, Value>,
) -> Result<ToolCall, ModelError> {
    let identifier = |key| {
        value[key]
            .as_str()
            .filter(|text| !text.is_empty())
            .map(str::to_owned)
            .ok_or(ModelError::InvalidEvent(
                "tool call is missing its id or name",
            ))
    };
    Ok(ToolCall {
        id: identifier(id_field)?,
        name: identifier("name")?,
        arguments,
    })
}

fn extend_json(block: &mut Value, key: &str, delta: &Value) -> Result<String, ModelError> {
    let delta = delta
        .as_str()
        .ok_or(ModelError::InvalidEvent("missing block delta"))?;
    let field = block
        .as_object_mut()
        .ok_or(ModelError::InvalidEvent("content block must be an object"))?
        .entry(key)
        .or_insert_with(|| Value::String(String::new()));
    let Value::String(text) = field else {
        return Err(ModelError::InvalidEvent("content block field must be text"));
    };
    text.push_str(delta);
    Ok(delta.into())
}

fn emit_initial(
    events: &mut VecDeque<StreamEvent>,
    text: &Value,
    make: impl FnOnce(String) -> StreamEvent,
) {
    if let Some(text) = text.as_str().filter(|text| !text.is_empty()) {
        events.push_back(make(text.into()));
    }
}
