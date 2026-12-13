use super::*;
use std::collections::HashMap;

fn inline(image: &Image) -> Value {
    json!({"inlineData":{"mimeType":image.mime_type,"data":image.data}})
}

fn flush(contents: &mut Vec<Value>, results: &mut Vec<Value>, images: &mut Vec<Value>) {
    if !results.is_empty() {
        results.append(images);
        contents.push(json!({"role":"user","parts":std::mem::take(results)}));
    }
}

impl CompletionsRequest {
    pub(super) fn encode_google(&self, format: ModelFormat) -> Result<Value, ModelError> {
        let mut system = Vec::new();
        let mut contents = Vec::new();
        let mut pending = HashMap::new();
        let mut results = Vec::new();
        let mut images = Vec::new();
        for message in &self.messages {
            if !matches!(message, ChatMessage::Tool { .. }) {
                flush(&mut contents, &mut results, &mut images);
                pending.clear();
            }
            match message {
                ChatMessage::System(text) => system.push(json!({"text":text})),
                ChatMessage::User(text) => {
                    contents.push(json!({"role":"user","parts":[{"text":text}]}))
                }
                ChatMessage::UserParts(parts) => {
                    let parts: Vec<_> = parts
                        .iter()
                        .map(|p| match p {
                            InputContent::Text(t) => json!({"text":t}),
                            InputContent::Image(i) => inline(i),
                        })
                        .collect();
                    contents.push(json!({"role":"user","parts":parts}));
                }
                ChatMessage::Assistant {
                    text,
                    tool_calls,
                    state,
                } => {
                    // Signatures belong to the original, unmodified sequence of parts.
                    let parts =
                        if let Some(original) = self.provider_items(format, state) {
                            original.to_vec()
                        } else {
                            let mut parts: Vec<_> = text
                                .iter()
                                .filter(|t| !t.is_empty())
                                .map(|t| json!({"text":t}))
                                .collect();
                            parts.extend(tool_calls.iter().map(
                                |c| json!({"functionCall":{"name":c.name,"args":c.arguments}}),
                            ));
                            parts
                        };
                    let mut ids = parts
                        .iter()
                        .filter_map(|part| part.get("functionCall"))
                        .map(|call| call["id"].as_str());
                    for call in tool_calls {
                        pending.insert(
                            &call.id,
                            (&call.name, ids.next().flatten().map(str::to_owned)),
                        );
                    }
                    if !parts.is_empty() {
                        contents.push(json!({"role":"model","parts":parts}));
                    }
                }
                ChatMessage::Tool {
                    call_id,
                    text,
                    images: attached,
                    is_error,
                } => {
                    let (name, id) =
                        pending
                            .remove(call_id)
                            .ok_or(ModelError::InvalidConfiguration(
                                "tool output has no matching call",
                            ))?;
                    let payload = if *is_error {
                        json!({"error":text})
                    } else {
                        json!({"output":text})
                    };
                    let mut response = json!({"name":name,"response":payload});
                    if let Some(id) = id {
                        response["id"] = id.into();
                    }
                    results.push(json!({"functionResponse":response}));
                    images.extend(attached.iter().map(inline));
                }
            }
        }
        flush(&mut contents, &mut results, &mut images);
        // The local proxy binds the model to the URL and removes this routing field.
        let mut body = json!({"model":self.model,"contents":contents});
        if !system.is_empty() {
            body["systemInstruction"] = json!({"parts":system});
        }
        if !self.tools.is_empty() {
            let declarations: Vec<_> = self
                .tools
                .iter()
                .map(|tool| {
                    let mut decl = json!({"name":tool.name,"parametersJsonSchema":tool.parameters});
                    if let Some(desc) = &tool.description {
                        decl["description"] = json!(desc);
                    }
                    decl
                })
                .collect();
            body["tools"] = json!([{"functionDeclarations":declarations}]);
            if let Some(choice) = self.tool_choice {
                let mode = match choice {
                    ToolChoice::Auto => "AUTO",
                    ToolChoice::Required => "ANY",
                    ToolChoice::None => "NONE",
                };
                body["toolConfig"] = json!({"functionCallingConfig":{"mode":mode}});
            }
        }
        let mut config = json!({});
        if let Some(max) = self.max_tokens {
            config["maxOutputTokens"] = json!(max);
        }
        if let Some(t) = self.temperature {
            config["temperature"] = json!(t);
        }
        if let Some(reasoning) = &self.reasoning {
            let thinking = match reasoning {
                Reasoning::Budget(budget) => json!({"thinkingBudget":budget}),
                Reasoning::Effort(level) if self.model.contains("gemini-2.5") => {
                    let budget = match level.as_str() {
                        "minimal" => 512,
                        "low" => 1024,
                        "medium" => 8192,
                        _ => 16384,
                    };
                    json!({"thinkingBudget":budget})
                }
                Reasoning::Effort(level) => {
                    let level = match level.as_str() {
                        "medium" if self.model.contains("gemini-3-pro") => "HIGH".to_string(),
                        "xhigh" | "max" => "HIGH".to_string(),
                        _ => level.to_ascii_uppercase(),
                    };
                    json!({"thinkingLevel":level})
                }
            };
            config["thinkingConfig"] = thinking;
            config["thinkingConfig"]["includeThoughts"] = json!(true);
        }
        if config.as_object().is_some_and(|m| !m.is_empty()) {
            body["generationConfig"] = config;
        }
        Ok(body)
    }
}
