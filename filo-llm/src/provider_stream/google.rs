use super::*;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

#[derive(Default)]
pub(super) struct GoogleStream {
    parts: Vec<Value>,
    calls: Vec<(u32, ToolCall)>,
    usage: Option<Usage>,
}

fn local_id() -> String {
    static NEXT: AtomicU64 = AtomicU64::new(0);
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    format!("gemini_{now}_{}", NEXT.fetch_add(1, Ordering::Relaxed))
}

impl TypedDecoder {
    pub(super) fn google(&mut self, data: Value) -> Result<(), ModelError> {
        if let Some(err) = data.get("error") {
            return Err(ModelError::from_provider(err, None)
                .unwrap_or(ModelError::InvalidEvent("Google API error")));
        }
        if let Some(meta) = data.get("usageMetadata")
            && let Some(input_tokens) = meta["promptTokenCount"].as_u64()
        {
            let reasoning_tokens = meta["thoughtsTokenCount"].as_u64();
            let output_tokens = meta["candidatesTokenCount"]
                .as_u64()
                .unwrap_or_default()
                .saturating_add(reasoning_tokens.unwrap_or_default());
            self.google.usage = Some(Usage {
                input_tokens,
                output_tokens,
                total_tokens: meta["totalTokenCount"]
                    .as_u64()
                    .unwrap_or_else(|| input_tokens.saturating_add(output_tokens)),
                cached_input_tokens: meta["cachedContentTokenCount"].as_u64(),
                cache_write_tokens: None,
                reasoning_tokens,
            });
        }
        if data["promptFeedback"]["blockReason"]
            .as_str()
            .is_some_and(|r| r != "BLOCK_REASON_UNSPECIFIED")
        {
            let usage = self.google.usage.take();
            return self.finish(FinishReason::ContentFilter, vec![], vec![], usage);
        }
        let candidate = &data["candidates"][0];
        if let Some(parts) = candidate["content"].get("parts") {
            for part in parts
                .as_array()
                .ok_or(ModelError::InvalidEvent("invalid Google content"))?
            {
                if let Some(text) = part["text"].as_str().filter(|s| !s.is_empty()) {
                    self.events.push_back(if part["thought"] == true {
                        StreamEvent::ReasoningDelta(text.into())
                    } else {
                        StreamEvent::TextDelta(text.into())
                    });
                }
                if let Some(fc) = part.get("functionCall") {
                    if fc.get("partialArgs").is_some() || fc["willContinue"] == true {
                        return Err(ModelError::InvalidEvent(
                            "unexpected partial Google tool call",
                        ));
                    }
                    let mut value = fc.clone();
                    if !value.is_object() {
                        return Err(ModelError::InvalidEvent("malformed Google tool call"));
                    }
                    if value["id"].is_null() {
                        value["id"] = local_id().into();
                    }
                    let args = match value.get("args") {
                        None => Default::default(),
                        Some(Value::Object(args)) => args.clone(),
                        _ => return Err(ModelError::InvalidEvent("invalid Google tool arguments")),
                    };
                    let call = call(&value, "id", args)?;
                    let index = self.google.calls.len() as u32;
                    self.events.push_back(StreamEvent::ToolCallDelta {
                        index,
                        id: Some(call.id.clone()),
                        name: Some(call.name.clone()),
                        arguments: serde_json::json!(call.arguments).to_string(),
                    });
                    self.google.calls.push((index, call));
                }
                self.google.parts.push(part.clone());
            }
        }
        let reason = match candidate["finishReason"].as_str() {
            None | Some("FINISH_REASON_UNSPECIFIED") => return Ok(()),
            Some("STOP") if self.google.calls.is_empty() => FinishReason::Stop,
            Some("STOP") => FinishReason::ToolCalls,
            Some("MAX_TOKENS") => FinishReason::Length,
            Some(
                "SAFETY" | "RECITATION" | "BLOCKLIST" | "PROHIBITED_CONTENT" | "SPII"
                | "IMAGE_SAFETY",
            ) => FinishReason::ContentFilter,
            Some("MALFORMED_FUNCTION_CALL" | "UNEXPECTED_TOOL_CALL") => {
                return Err(ModelError::InvalidEvent("invalid Google tool call"));
            }
            Some(other) => FinishReason::Other(other.into()),
        };
        let mut state = std::mem::take(&mut self.google);
        if reason != FinishReason::ToolCalls && !state.calls.is_empty() {
            state.calls.clear();
            state.parts.clear();
        }
        self.finish(reason, state.parts, state.calls, state.usage)
    }
}
