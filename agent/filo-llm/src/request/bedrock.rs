use super::*;

fn image(i: &Image) -> Result<Value, ModelError> {
    let format = match i.mime_type.as_str() {
        "image/png" => "png",
        "image/jpeg" | "image/jpg" => "jpeg",
        "image/gif" => "gif",
        "image/webp" => "webp",
        _ => {
            return Err(ModelError::InvalidConfiguration(
                "unsupported Bedrock image format",
            ));
        }
    };
    Ok(json!({"image":{"format":format,"source":{"bytes":i.data}}}))
}

fn add(messages: &mut Vec<Value>, role: &str, content: Vec<Value>) {
    if content.is_empty() {
        return;
    }
    if let Some(last) = messages.last_mut()
        && last["role"] == role
        && let Some(blocks) = last["content"].as_array_mut()
    {
        blocks.extend(content);
    } else {
        messages.push(json!({"role":role,"content":content}));
    }
}

impl CompletionsRequest {
    pub(super) fn encode_bedrock(&self) -> Result<Value, ModelError> {
        let mut messages = Vec::new();
        let mut system = Vec::new();
        for msg in &self.messages {
            match msg {
                ChatMessage::System(text) => system.push(json!({"text":text})),
                ChatMessage::User(text) => add(&mut messages, "user", vec![json!({"text":text})]),
                ChatMessage::UserParts(parts) => {
                    let inputs = parts
                        .iter()
                        .map(|p| match p {
                            InputContent::Text(t) => Ok(json!({"text":t})),
                            InputContent::Image(i) => image(i),
                        })
                        .collect::<Result<Vec<_>, _>>()?;
                    add(&mut messages, "user", inputs);
                }
                ChatMessage::Assistant {
                    text,
                    tool_calls,
                    state,
                } => {
                    let parts = if let Some(raw) =
                        self.provider_items(ModelFormat::BedrockConverseStream, state)
                    {
                        raw.to_vec()
                    } else {
                        let mut parts: Vec<_> = text
                            .iter()
                            .filter(|t| !t.is_empty())
                            .map(|t| json!({"text":t}))
                            .collect();
                        parts.extend(tool_calls.iter().map(|c|json!({"toolUse":{"toolUseId":c.id,"name":c.name,"input":c.arguments}})));
                        parts
                    };
                    add(&mut messages, "assistant", parts);
                }
                ChatMessage::Tool {
                    call_id,
                    text,
                    images,
                    is_error,
                } => {
                    let mut results = Vec::new();
                    if !text.is_empty() || images.is_empty() {
                        results.push(json!({"text":if text.is_empty(){"(empty)"}else{text}}));
                    }
                    for img in images {
                        results.push(image(img)?);
                    }
                    let status = if *is_error { "error" } else { "success" };
                    add(
                        &mut messages,
                        "user",
                        vec![
                            json!({"toolResult":{"toolUseId":call_id,"content":results,"status":status}}),
                        ],
                    );
                }
            }
        }
        let mut body = json!({"model":self.model,"messages":messages});
        if !system.is_empty() {
            body["system"] = json!(system);
        }
        if !self.tools.is_empty() && !matches!(self.tool_choice, Some(ToolChoice::None)) {
            let tools: Vec<_> = self
                .tools
                .iter()
                .map(|tool| {
                    let mut spec = json!({"name":tool.name,"inputSchema":{"json":tool.parameters}});
                    if let Some(desc) = &tool.description {
                        spec["description"] = json!(desc);
                    }
                    json!({"toolSpec":spec})
                })
                .collect();
            let choice = if matches!(self.tool_choice, Some(ToolChoice::Required)) {
                json!({"any":{}})
            } else {
                json!({"auto":{}})
            };
            body["toolConfig"] = json!({"tools":tools,"toolChoice":choice});
        }
        if let Some(t) = self.max_tokens {
            body["inferenceConfig"]["maxTokens"] = json!(t);
        }
        if let Some(t) = self.temperature {
            body["inferenceConfig"]["temperature"] = json!(t);
        }
        if let Some(reasoning) = &self.reasoning {
            let fields = match reasoning {
                Reasoning::Budget(n) => json!({"thinking":{"type":"enabled","budget_tokens":n}}),
                Reasoning::Effort(level) if self.model.contains("anthropic.claude") => {
                    if [
                        "opus-4-6",
                        "sonnet-4-6",
                        "opus-4-7",
                        "opus-4-8",
                        "fable-5",
                        "opus-5",
                    ]
                    .iter()
                    .any(|s| self.model.contains(s))
                    {
                        json!({"thinking":{"type":"adaptive"},"output_config":{"effort":level}})
                    } else {
                        let budget = match level.as_str() {
                            "low" => 1024,
                            "medium" => 4096,
                            _ => 8192,
                        };
                        let available = self.max_tokens.unwrap_or(16384).saturating_sub(1024);
                        if available < 1024 {
                            return Err(ModelError::InvalidConfiguration(
                                "insufficient Bedrock thinking budget",
                            ));
                        }
                        json!({"thinking":{"type":"enabled","budget_tokens":budget.min(available)}})
                    }
                }
                Reasoning::Effort(level) if self.model.contains("amazon.nova") => {
                    json!({"reasoningConfig":{"type":"enabled","maxReasoningEffort":level}})
                }
                Reasoning::Effort(level)
                    if self.model.contains("openai.gpt-") && !self.model.contains("gpt-oss") =>
                {
                    json!({"reasoning":{"effort":level}})
                }
                Reasoning::Effort(level) => json!({"reasoning_effort":level}),
            };
            body["additionalModelRequestFields"] = fields;
        }
        Ok(body)
    }
}
