use super::*;
use std::collections::{HashMap, HashSet};

// Mistral requires a unique nine-character alphanumeric id. Reuse legal ids
// and reserve them before assigning short aliases to calls from other APIs.
fn mistral_aliases(messages: &[ChatMessage]) -> HashMap<String, String> {
    let ids = messages
        .iter()
        .filter_map(|msg| {
            if let ChatMessage::Assistant { tool_calls, .. } = msg {
                Some(tool_calls)
            } else {
                None
            }
        })
        .flatten()
        .map(|c| c.id.as_str());
    let mut reserved: HashSet<String> = ids
        .clone()
        .filter(|id| id.len() == 9 && id.bytes().all(|b| b.is_ascii_alphanumeric()))
        .map(str::to_string)
        .collect();
    let mut next = 0u64;
    ids.filter(|id| id.len() != 9 || !id.bytes().all(|b| b.is_ascii_alphanumeric()))
        .map(|id| {
            let alias = loop {
                let value = format!("f{next:08x}");
                next += 1;
                if reserved.insert(value.clone()) {
                    break value;
                }
            };
            (id.to_string(), alias)
        })
        .collect()
}

fn inline(i: &Image) -> Value {
    json!({"type":"image","data":i.data,"mimeType":i.mime_type})
}
fn text_part(t: &str) -> Value {
    json!({"type":"text","text":t})
}

impl CompletionsRequest {
    pub(super) fn encode_mistral(&self) -> Result<Value, ModelError> {
        let mut body = self.encode_completions()?;
        body.as_object_mut().unwrap().remove("stream_options");
        let ids = mistral_aliases(&self.messages);
        for message in body["messages"].as_array_mut().unwrap() {
            if let Some(content) = message["content"].as_array_mut() {
                for part in content {
                    if let Some(url) = part["image_url"]["url"].as_str() {
                        part["image_url"] = json!(url);
                    }
                }
            }
            if let Some(calls) = message["tool_calls"].as_array_mut() {
                for call in calls {
                    if let Some(alias) = call["id"].as_str().and_then(|id| ids.get(id)) {
                        call["id"] = json!(alias);
                    }
                }
            }
            if let Some(alias) = message["tool_call_id"].as_str().and_then(|id| ids.get(id)) {
                message["tool_call_id"] = json!(alias);
            }
        }
        Ok(body)
    }

    pub(super) fn encode_pi(&self) -> Result<Value, ModelError> {
        let mut messages = Vec::new();
        let mut pending = HashMap::new();
        for msg in &self.messages {
            let item = match msg {
                ChatMessage::System(t) => json!({"role":"system","content":t,"timestamp":0}),
                ChatMessage::User(t) => json!({"role":"user","content":t,"timestamp":0}),
                ChatMessage::UserParts(parts) => {
                    let content: Vec<_> = parts
                        .iter()
                        .map(|p| match p {
                            InputContent::Text(t) => text_part(t),
                            InputContent::Image(i) => inline(i),
                        })
                        .collect();
                    json!({"role":"user","content":content,"timestamp":0})
                }
                ChatMessage::Assistant {
                    text,
                    tool_calls,
                    state,
                } => {
                    pending.clear();
                    for call in tool_calls {
                        pending.insert(&call.id, &call.name);
                    }
                    let parts = if let Some(raw) =
                        self.provider_items(ModelFormat::PiMessages, state)
                    {
                        raw.to_vec()
                    } else {
                        let mut items: Vec<_> = text.iter().map(|t| text_part(t)).collect();
                        items.extend(tool_calls.iter().map(|c|json!({"type":"toolCall","id":c.id,"name":c.name,"arguments":c.arguments})));
                        items
                    };
                    let reason = if tool_calls.is_empty() {
                        "stop"
                    } else {
                        "toolUse"
                    };
                    json!({"role":"assistant","content":parts,"api":"pi-messages","provider":"radius","model":self.model,
                         "usage":{"input":0,"output":0,"cacheRead":0,"cacheWrite":0,"totalTokens":0,"cost":{"input":0,"output":0,"cacheRead":0,"cacheWrite":0,"total":0}},
                         "stopReason":reason,"timestamp":0})
                }
                ChatMessage::Tool {
                    call_id,
                    text,
                    images,
                    is_error,
                } => {
                    let name = pending
                        .remove(call_id)
                        .ok_or(ModelError::InvalidConfiguration("orphaned tool result"))?;
                    let mut content = vec![text_part(text)];
                    content.extend(images.iter().map(inline));
                    json!({"role":"toolResult","toolCallId":call_id,"toolName":name,"isError":is_error,"content":content,"timestamp":0})
                }
            };
            messages.push(item);
        }
        if !self.tools.is_empty() {
            if messages[0]["role"] != "system" {
                messages.insert(0, json!({"role":"system","content":"","timestamp":0}));
            }
            messages[0]["toolsAdded"] = json!(self.tools);
        }
        let mut options = json!({});
        if let Some(n) = self.max_tokens {
            options["maxTokens"] = json!(n);
        }
        if let Some(t) = self.temperature {
            options["temperature"] = json!(t);
        }
        if let Some(Reasoning::Effort(level)) = &self.reasoning {
            options["reasoning"] = json!(level);
        }
        if let Some(key) = &self.cache_key {
            options["sessionId"] = json!(key);
        }
        if let Some(choice) = self.tool_choice {
            options["toolChoice"] = json!(choice);
        }
        Ok(json!({"model":self.model,"context":{"messages":messages},"options":options}))
    }
}
