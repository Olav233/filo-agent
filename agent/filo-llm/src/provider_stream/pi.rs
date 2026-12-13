//! Pi Messages over SSE, used by Radius.
use super::*;
use serde_json::json;
const INVALID: ModelError = ModelError::InvalidEvent("invalid Pi Messages content sequence");

impl TypedDecoder {
    pub(super) fn pi(&mut self, data: Value) -> Result<(), ModelError> {
        let typ = kind(&data)?;
        if typ == "error" {
            return Err(ModelError::from_provider(&data, None).unwrap_or(ModelError::ProviderError));
        }
        if typ == "start" && !self.message_started {
            self.message_started = true;
            return Ok(());
        }
        if !self.message_started {
            return Err(INVALID);
        }
        if typ == "done" {
            let reason = match data["reason"].as_str() {
                Some("stop") => FinishReason::Stop,
                Some("toolUse") => FinishReason::ToolCalls,
                Some("length") => FinishReason::Length,
                _ => return Err(INVALID),
            };
            let mut parts = vec![];
            let mut calls = vec![];
            for (index, block) in std::mem::take(&mut self.blocks) {
                if !block.closed {
                    return Err(ModelError::Interrupted);
                }
                if block.value["type"] == "toolCall" {
                    if reason == FinishReason::Length {
                        continue;
                    }
                    let args = block.value["arguments"]
                        .as_object()
                        .ok_or(ModelError::InvalidToolArguments { index })?;
                    calls.push((index, call(&block.value, "id", args.clone())?));
                }
                parts.push(block.value);
            }
            return self.finish(reason, parts, calls, pi_usage(&data["usage"]));
        }
        let index = index(&data["contentIndex"])?;
        let (name, action) = typ.split_once('_').ok_or(INVALID)?;
        let field = match name {
            "text" => "text",
            "thinking" => "thinking",
            "toolcall" => "toolCall",
            _ => return Err(INVALID),
        };
        if action == "start" {
            if index as usize != self.blocks.len() {
                return Err(INVALID);
            }
            let value = if field == "toolCall" {
                let id = data["id"].as_str().ok_or(INVALID)?;
                let name = data["toolName"].as_str().ok_or(INVALID)?;
                self.events.push_back(StreamEvent::ToolCallDelta {
                    index,
                    id: Some(id.into()),
                    name: Some(name.into()),
                    arguments: String::new(),
                });
                json!({"type":field,"id":id,"name":name})
            } else {
                json!({"type":field,(field):""})
            };
            self.blocks.insert(
                index,
                Block {
                    value,
                    input: String::new(),
                    closed: false,
                },
            );
            return Ok(());
        }
        let block = self.blocks.get_mut(&index).ok_or(INVALID)?;
        if block.closed || block.value["type"] != field {
            return Err(INVALID);
        }
        match action {
            "delta" => {
                let piece = delta(&data)?;
                block.input.push_str(&piece);
                self.events.push_back(match field {
                    "toolCall" => StreamEvent::ToolCallDelta {
                        index,
                        id: None,
                        name: None,
                        arguments: piece,
                    },
                    "thinking" => StreamEvent::ReasoningDelta(piece),
                    _ => StreamEvent::TextDelta(piece),
                });
            }
            "end" => {
                if field == "toolCall" {
                    let item = &data["toolCall"];
                    if item["type"] != field
                        || item["id"] != block.value["id"]
                        || item["name"] != block.value["name"]
                    {
                        return Err(INVALID);
                    }
                    if !block.input.trim().is_empty() {
                        let args: Value = serde_json::from_str(&block.input)
                            .map_err(|_| ModelError::InvalidToolArguments { index })?;
                        if args != item["arguments"] {
                            return Err(INVALID);
                        }
                    }
                    block.value = item.clone();
                } else {
                    let content = data["content"].as_str().ok_or(INVALID)?;
                    if let Some(tail) = content.strip_prefix(&block.input).filter(|s| !s.is_empty())
                    {
                        self.events.push_back(if field == "thinking" {
                            StreamEvent::ReasoningDelta(tail.into())
                        } else {
                            StreamEvent::TextDelta(tail.into())
                        });
                    }
                    block.value[field] = json!(content);
                    if let Some(sig) = data.get("contentSignature") {
                        block.value[format!("{field}Signature")] = sig.clone();
                    }
                    if field == "thinking" && data["redacted"] == true {
                        block.value["redacted"] = json!(true);
                    }
                }
                block.closed = true;
            }
            _ => return Err(INVALID),
        }
        Ok(())
    }
}

fn pi_usage(v: &Value) -> Option<Usage> {
    let cached_input_tokens = v["cacheRead"].as_u64();
    let cache_write_tokens = v["cacheWrite"].as_u64();
    let input_tokens = v["input"]
        .as_u64()?
        .saturating_add(cached_input_tokens.unwrap_or(0))
        .saturating_add(cache_write_tokens.unwrap_or(0));
    let output_tokens = v["output"].as_u64()?;
    Some(Usage {
        input_tokens,
        output_tokens,
        total_tokens: v["totalTokens"]
            .as_u64()
            .unwrap_or_else(|| input_tokens.saturating_add(output_tokens)),
        cached_input_tokens,
        cache_write_tokens,
        reasoning_tokens: None,
    })
}
