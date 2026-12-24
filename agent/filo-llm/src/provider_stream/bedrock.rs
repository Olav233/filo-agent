//! Amazon EventStream framing and Bedrock ConverseStream events.
use super::*;
use serde_json::json;

const MAX_FRAME: usize = 32 * 1024 * 1024;
const INVALID: ModelError = ModelError::InvalidEvent("invalid AWS event stream frame");

fn crc32(bytes: &[u8]) -> u32 {
    const TABLE: [u32; 256] = {
        let mut tab = [0; 256];
        let mut i = 0;
        while i < 256 {
            let mut v = i as u32;
            let mut n = 8;
            while n > 0 {
                v = if v & 1 == 0 {
                    v >> 1
                } else {
                    (v >> 1) ^ 0xedb88320
                };
                n -= 1;
            }
            tab[i] = v;
            i += 1;
        }
        tab
    };
    !bytes.iter().fold(u32::MAX, |crc, b| {
        TABLE[((crc as u8) ^ b) as usize] ^ (crc >> 8)
    })
}

fn word(bytes: &[u8]) -> u32 {
    u32::from_be_bytes([bytes[0], bytes[1], bytes[2], bytes[3]])
}

fn take<'a>(data: &mut &'a [u8], n: usize) -> Result<&'a [u8], ModelError> {
    let (part, rest) = data.split_at_checked(n).ok_or(INVALID)?;
    *data = rest;
    Ok(part)
}

fn event_type(mut data: &[u8]) -> Result<&str, ModelError> {
    let mut event = None;
    let mut kind = None;
    let mut error = None;
    while !data.is_empty() {
        let n = take(&mut data, 1)?[0] as usize;
        let key = take(&mut data, n)?;
        let tag = take(&mut data, 1)?[0];
        let size = match tag {
            0 | 1 => 0,
            2 => 1,
            3 => 2,
            4 => 4,
            5 | 8 => 8,
            9 => 16,
            6 | 7 => {
                let len = take(&mut data, 2)?;
                u16::from_be_bytes([len[0], len[1]]) as usize
            }
            _ => return Err(INVALID),
        };
        let value = take(&mut data, size)?;
        if tag != 7 {
            continue;
        }
        let field = match key {
            b":event-type" => &mut event,
            b":message-type" => &mut kind,
            b":exception-type" => &mut error,
            _ => continue,
        };
        if field
            .replace(std::str::from_utf8(value).map_err(|_| INVALID)?)
            .is_some()
        {
            return Err(INVALID);
        }
    }
    match kind {
        Some("event") => event.ok_or(INVALID),
        Some("error" | "exception") => Err(match error {
            Some("throttlingException") => ModelError::Http {
                status: 429,
                retry_after_seconds: None,
                code: None,
            },
            Some("serviceUnavailableException" | "internalServerException") => {
                ModelError::ProviderOverloaded
            }
            _ => ModelError::ProviderError,
        }),
        _ => Err(INVALID),
    }
}

fn frame(bytes: &[u8], decoder: &mut TypedDecoder) -> Result<Option<usize>, ModelError> {
    if bytes.len() < 12 {
        return Ok(None);
    }
    let len = word(bytes) as usize;
    let headers = word(&bytes[4..]) as usize;
    if !(16..=MAX_FRAME).contains(&len)
        || headers > len - 16
        || crc32(&bytes[..8]) != word(&bytes[8..])
    {
        return Err(INVALID);
    }
    if bytes.len() < len {
        return Ok(None);
    }
    if crc32(&bytes[..len - 4]) != word(&bytes[len - 4..]) {
        return Err(INVALID);
    }
    let key = event_type(&bytes[12..12 + headers])?;
    let payload = serde_json::from_slice(&bytes[12 + headers..len - 4]).map_err(|_| INVALID)?;
    decoder.bedrock(key, payload)?;
    Ok(Some(len))
}

pub(super) fn decode<S, B, E>(body: S) -> impl Stream<Item = Result<StreamEvent, ModelError>>
where
    S: Stream<Item = Result<B, E>>,
    B: AsRef<[u8]>,
{
    stream::try_unfold(
        (Box::pin(body), Vec::new(), 0usize, TypedDecoder::default()),
        |(mut body, mut bytes, mut pos, mut decoder)| async move {
            loop {
                if let Some(event) = decoder.events.pop_front() {
                    return Ok(Some((event, (body, bytes, pos, decoder))));
                }
                if decoder.done {
                    return Ok(None);
                }
                if let Some(consumed) = frame(&bytes[pos..], &mut decoder)? {
                    pos += consumed;
                    continue;
                }
                if pos != 0 {
                    bytes.drain(..pos);
                    pos = 0;
                }
                let chunk = body
                    .next()
                    .await
                    .ok_or(ModelError::Interrupted)?
                    .map_err(|_| ModelError::Transport)?;
                bytes.extend_from_slice(chunk.as_ref());
            }
        },
    )
}

impl TypedDecoder {
    fn bedrock(&mut self, event: &str, data: Value) -> Result<(), ModelError> {
        if event == "messageStart" && !self.message_started && data["role"] == "assistant" {
            self.message_started = true;
            return Ok(());
        }
        if !self.message_started || (self.finish.is_some() && event != "metadata") {
            return Err(INVALID);
        }
        match event {
            "contentBlockStart" => {
                let index = index(&data["contentBlockIndex"])?;
                let start = &data["start"];
                if self.blocks.contains_key(&index) {
                    return Err(INVALID);
                }
                if let Some(tool) = start.get("toolUse") {
                    let item = call(tool, "toolUseId", Default::default())?;
                    self.events.push_back(StreamEvent::ToolCallDelta {
                        index,
                        id: Some(item.id),
                        name: Some(item.name),
                        arguments: String::new(),
                    });
                }
                self.blocks.insert(
                    index,
                    Block {
                        value: start.clone(),
                        input: String::new(),
                        closed: false,
                    },
                );
            }
            "contentBlockDelta" => {
                let index = index(&data["contentBlockIndex"])?;
                let block = self.blocks.entry(index).or_insert_with(|| Block {
                    value: json!({}),
                    input: String::new(),
                    closed: false,
                });
                if block.closed || !block.value.is_object() {
                    return Err(INVALID);
                }
                let delta = &data["delta"];
                if let Some(text) = delta.get("text") {
                    let text = extend_json(&mut block.value, "text", text)?;
                    self.events.push_back(StreamEvent::TextDelta(text));
                } else if let Some(input) = delta["toolUse"]["input"].as_str() {
                    if block.value.get("toolUse").is_none() {
                        return Err(INVALID);
                    }
                    block.input.push_str(input);
                    self.events.push_back(StreamEvent::ToolCallDelta {
                        index,
                        id: None,
                        name: None,
                        arguments: input.into(),
                    });
                } else if let Some(reasoning) = delta.get("reasoningContent") {
                    let entry = &mut block.value["reasoningContent"];
                    if let Some(redacted) = reasoning.get("redactedContent") {
                        entry["redactedContent"] = redacted.clone();
                    } else {
                        let item = &mut entry["reasoningText"];
                        if item.is_null() {
                            *item = json!({});
                        }
                        if let Some(text) = reasoning.get("text") {
                            let text = extend_json(item, "text", text)?;
                            self.events.push_back(StreamEvent::ReasoningDelta(text));
                        }
                        if let Some(sig) = reasoning.get("signature") {
                            extend_json(item, "signature", sig)?;
                        }
                    }
                } else {
                    return Err(ModelError::InvalidEvent("unsupported Bedrock block"));
                }
            }
            "contentBlockStop" => {
                let block = self
                    .blocks
                    .get_mut(&index(&data["contentBlockIndex"])?)
                    .ok_or(INVALID)?;
                if block.closed {
                    return Err(INVALID);
                }
                block.closed = true;
            }
            "messageStop" => {
                if self.blocks.values().any(|b| !b.closed) {
                    return Err(ModelError::Interrupted);
                }
                self.finish = Some(match data["stopReason"].as_str().ok_or(INVALID)? {
                    "tool_use" => FinishReason::ToolCalls,
                    "end_turn" | "stop_sequence" => FinishReason::Stop,
                    "max_tokens" => FinishReason::Length,
                    "guardrail_intervened" | "content_filtered" => FinishReason::ContentFilter,
                    "model_context_window_exceeded" => return Err(ModelError::ContextOverflow),
                    other => FinishReason::Other(other.into()),
                });
            }
            "metadata" => {
                let reason = self.finish.take().ok_or(INVALID)?;
                let mut items = Vec::new();
                let mut calls = Vec::new();
                for (index, mut block) in std::mem::take(&mut self.blocks) {
                    if let Some(tool) = block.value.get_mut("toolUse") {
                        if reason != FinishReason::ToolCalls {
                            continue;
                        }
                        let args = if block.input.is_empty() {
                            Default::default()
                        } else {
                            serde_json::from_str(&block.input)
                                .map_err(|_| ModelError::InvalidToolArguments { index })?
                        };
                        let tool_call = call(tool, "toolUseId", args)?;
                        tool["input"] = json!(tool_call.arguments);
                        calls.push((index, tool_call));
                    }
                    items.push(block.value);
                }
                let usage = &data["usage"];
                let usage = match (
                    usage["inputTokens"].as_u64(),
                    usage["outputTokens"].as_u64(),
                ) {
                    (Some(input_tokens), Some(output_tokens)) => Some(Usage {
                        input_tokens,
                        output_tokens,
                        total_tokens: usage["totalTokens"]
                            .as_u64()
                            .unwrap_or_else(|| input_tokens.saturating_add(output_tokens)),
                        cached_input_tokens: usage["cacheReadInputTokens"].as_u64(),
                        cache_write_tokens: usage["cacheWriteInputTokens"].as_u64(),
                        reasoning_tokens: None,
                    }),
                    _ => None,
                };
                return self.finish(reason, items, calls, usage);
            }
            _ => return Err(INVALID),
        }
        Ok(())
    }
}
