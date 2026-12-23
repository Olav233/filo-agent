mod bedrock;
mod google;
mod specialized;

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::{ChatMessage, CompletionsRequest, ModelError, ToolCall, ToolChoice};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ModelFormat {
    OpenaiCompletions,
    OpenaiResponses,
    AnthropicMessages,
    GoogleGenerativeAi,
    GoogleVertex,
    BedrockConverseStream,
    MistralConversations,
    PiMessages,
}

impl ModelFormat {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::OpenaiCompletions => "openai-completions",
            Self::OpenaiResponses => "openai-responses",
            Self::AnthropicMessages => "anthropic-messages",
            Self::GoogleGenerativeAi => "google-generative-ai",
            Self::GoogleVertex => "google-vertex",
            Self::BedrockConverseStream => "bedrock-converse-stream",
            Self::MistralConversations => "mistral-conversations",
            Self::PiMessages => "pi-messages",
        }
    }

    pub(crate) fn path(self) -> &'static [&'static str] {
        match self {
            Self::OpenaiCompletions | Self::MistralConversations => &["chat", "completions"],
            Self::OpenaiResponses => &["responses"],
            Self::AnthropicMessages | Self::PiMessages => &["messages"],
            Self::GoogleGenerativeAi | Self::GoogleVertex => &["generate"],
            Self::BedrockConverseStream => &["converse-stream"],
        }
    }
}

#[derive(Clone)]
pub enum Reasoning {
    Effort(String),
    Budget(u32),
}

#[derive(Clone)]
pub struct Image {
    pub mime_type: String,
    pub data: String,
}

impl Image {
    pub(crate) fn data_url(&self) -> String {
        format!("data:{};base64,{}", self.mime_type, self.data)
    }

    fn anthropic(&self) -> Value {
        json!({"type":"image","source":{"type":"base64","media_type":self.mime_type,"data":self.data}})
    }

    fn responses(&self) -> Value {
        json!({"type":"input_image","image_url":self.data_url(),"detail":"auto"})
    }

    pub(crate) fn completions(&self) -> Value {
        json!({"type":"image_url","image_url":{"url":self.data_url()}})
    }
}

#[derive(Clone)]
pub enum InputContent {
    Text(String),
    Image(Image),
}

/// Provider-specific assistant data scoped to the originating route and model.
#[derive(Clone, Serialize, Deserialize)]
pub struct ProviderState {
    pub format: ModelFormat,
    pub provider: String,
    pub model: String,
    pub items: Vec<Value>,
}

impl CompletionsRequest {
    pub fn encode_for(&self, format: ModelFormat) -> Result<Value, ModelError> {
        if self.has_images() {
            let mut copy = self.clone();
            copy.prepare_images(&Default::default())?;
            return copy.encode_prepared(format);
        }
        self.encode_prepared(format)
    }

    pub(crate) fn request_bytes(&self, format: ModelFormat) -> Result<Vec<u8>, ModelError> {
        let bytes = serde_json::to_vec(&self.encode_prepared(format)?)
            .map_err(|_| ModelError::InvalidConfiguration("invalid request body"))?;
        if self.is_deepseek() && bytes.len() > 48 * 1024 * 1024 {
            return Err(ModelError::MediaBudget);
        }
        Ok(bytes)
    }

    fn encode_prepared(&self, format: ModelFormat) -> Result<Value, ModelError> {
        if self.model.trim().is_empty() || self.messages.is_empty() {
            return Err(ModelError::InvalidConfiguration(
                "a model and messages are required",
            ));
        }
        if self.max_tokens == Some(0) {
            return Err(ModelError::InvalidConfiguration(
                "max_tokens must be positive",
            ));
        }
        if let Some(temperature) = self.temperature
            && !(0.0..=2.0).contains(&temperature)
        {
            return Err(ModelError::InvalidConfiguration(
                "temperature must be between zero and two",
            ));
        }
        match format {
            ModelFormat::OpenaiCompletions => self.encode_completions(),
            ModelFormat::OpenaiResponses => self.encode_responses(),
            ModelFormat::AnthropicMessages => self.encode_anthropic(),
            ModelFormat::BedrockConverseStream => self.encode_bedrock(),
            ModelFormat::MistralConversations => self.encode_mistral(),
            ModelFormat::PiMessages => self.encode_pi(),
            ModelFormat::GoogleGenerativeAi | ModelFormat::GoogleVertex => {
                self.encode_google(format)
            }
        }
    }

    pub(crate) fn provider_items<'a>(
        &self,
        format: ModelFormat,
        state: &'a Option<ProviderState>,
    ) -> Option<&'a [Value]> {
        state
            .as_ref()
            .filter(|state| {
                !state.items.is_empty()
                    && state.format == format
                    && state.provider == self.provider
                    && state.model == self.model
            })
            .map(|state| state.items.as_slice())
    }

    fn encode_responses(&self) -> Result<Value, ModelError> {
        let mut input = Vec::new();
        for message in &self.messages {
            match message {
                ChatMessage::System(text) => input.push(json!({"role":"system","content":text})),
                ChatMessage::User(text) => input.push(json!({"role":"user","content":text})),
                ChatMessage::UserParts(parts) => {
                    let content: Vec<_> = parts
                        .iter()
                        .map(|part| match part {
                            InputContent::Text(text) => json!({"type":"input_text","text":text}),
                            InputContent::Image(image) => image.responses(),
                        })
                        .collect();
                    input.push(json!({"role":"user","content":content}));
                }
                ChatMessage::Assistant {
                    text,
                    tool_calls,
                    state,
                } => {
                    if let Some(items) = self.provider_items(ModelFormat::OpenaiResponses, state) {
                        input.extend(items.iter().cloned());
                    } else {
                        if let Some(text) = text {
                            input.push(json!({"role":"assistant","content":text}));
                        }
                        input.extend(tool_calls.iter().map(|call| {
                            json!({
                                "type":"function_call","call_id":call.id,
                                "name":call.name,"arguments":json!(call.arguments).to_string(),
                            })
                        }));
                    }
                }
                ChatMessage::Tool {
                    call_id,
                    text,
                    images,
                    ..
                } => {
                    let output = if images.is_empty() {
                        json!(text)
                    } else {
                        let mut content = vec![json!({"type":"input_text","text":text})];
                        content.extend(images.iter().map(Image::responses));
                        json!(content)
                    };
                    input.push(
                        json!({"type":"function_call_output","call_id":call_id,"output":output}),
                    );
                }
            }
        }
        let mut body = json!({
            "model":self.model,"stream":true,"input":input,"store":false,
            "include":["reasoning.encrypted_content"],
        });
        if !self.tools.is_empty() {
            body["tools"] = json!(
                self.tools
                    .iter()
                    .map(|tool| {
                        let mut value = json!(tool);
                        value["type"] = json!("function");
                        value["strict"] = json!(false);
                        value
                    })
                    .collect::<Vec<_>>()
            );
        }
        if let Some(choice) = self.tool_choice {
            body["tool_choice"] = json!(choice);
        }
        if let Some(max_tokens) = self.max_tokens {
            body["max_output_tokens"] = json!(max_tokens);
        }
        if let Some(temperature) = self.temperature {
            body["temperature"] = json!(temperature);
        }
        if let Some(cache_key) = &self.cache_key {
            body["prompt_cache_key"] = json!(cache_key);
        }
        match &self.reasoning {
            Some(Reasoning::Effort(effort)) => {
                body["reasoning"] = json!({"effort":effort,"summary":"auto"});
            }
            Some(Reasoning::Budget(_)) => {
                return Err(ModelError::InvalidConfiguration(
                    "OpenAI expects a reasoning effort",
                ));
            }
            None => (),
        }
        Ok(body)
    }

    fn encode_anthropic(&self) -> Result<Value, ModelError> {
        let max_tokens = self.max_tokens.ok_or(ModelError::InvalidConfiguration(
            "Anthropic requires max_tokens",
        ))?;
        let mut system = Vec::new();
        let mut messages = Vec::new();
        let mut pending_results = Vec::new();
        for message in &self.messages {
            if !matches!(message, ChatMessage::Tool { .. }) {
                flush_results(&mut messages, &mut pending_results);
            }
            match message {
                ChatMessage::System(text) => system.push(text_block(text)),
                ChatMessage::User(text) => {
                    messages.push(json!({"role":"user","content":[text_block(text)]}))
                }
                ChatMessage::UserParts(parts) => {
                    let content: Vec<_> = parts
                        .iter()
                        .map(|part| match part {
                            InputContent::Text(text) => text_block(text),
                            InputContent::Image(image) => image.anthropic(),
                        })
                        .collect();
                    messages.push(json!({"role":"user","content":content}));
                }
                ChatMessage::Assistant {
                    text,
                    tool_calls,
                    state,
                } => {
                    let blocks = match self.provider_items(ModelFormat::AnthropicMessages, state) {
                        Some(items) => items.to_vec(),
                        None => text
                            .iter()
                            .map(|text| text_block(text))
                            .chain(tool_calls.iter().map(anthropic_call))
                            .collect(),
                    };
                    if !blocks.is_empty() {
                        messages.push(json!({"role":"assistant","content":blocks}));
                    }
                }
                ChatMessage::Tool {
                    call_id,
                    text,
                    images,
                    is_error,
                } => {
                    let mut content = vec![text_block(text)];
                    content.extend(images.iter().map(Image::anthropic));
                    pending_results.push(json!({
                        "type":"tool_result","tool_use_id":call_id,"content":content,"is_error":is_error,
                    }));
                }
            }
        }
        flush_results(&mut messages, &mut pending_results);
        if self.cache_key.is_some() {
            if let Some(block) = system.last_mut() {
                cache_breakpoint(block);
            }
            if let Some(block) = messages
                .last_mut()
                .and_then(|last| last["content"].as_array_mut())
                .and_then(|blocks| {
                    blocks.iter_mut().rev().find(|block| {
                        !matches!(
                            block["type"].as_str(),
                            Some("thinking" | "redacted_thinking")
                        )
                    })
                })
            {
                cache_breakpoint(block);
            }
        }
        let mut body =
            json!({"model":self.model,"stream":true,"max_tokens":max_tokens,"messages":messages});
        if !system.is_empty() {
            body["system"] = json!(system);
        }
        if !self.tools.is_empty() {
            body["tools"] = json!(self.tools.iter().map(|tool| json!({
                "name":tool.name,"description":tool.description,"input_schema":tool.parameters,
            })).collect::<Vec<_>>());
            if let Some(choice) = self.tool_choice {
                let kind = match choice {
                    ToolChoice::Auto => "auto",
                    ToolChoice::Required => "any",
                    ToolChoice::None => "none",
                };
                body["tool_choice"] = json!({"type":kind});
            }
        }
        if let Some(temperature) = self.temperature {
            body["temperature"] = json!(temperature);
        }
        match &self.reasoning {
            Some(Reasoning::Effort(effort)) => {
                body["thinking"] = json!({"type":"adaptive","display":"summarized"});
                body["output_config"] = json!({"effort":effort});
            }
            Some(Reasoning::Budget(budget)) if *budget >= 1024 && *budget < max_tokens => {
                body["thinking"] = json!({"type":"enabled","budget_tokens":budget});
            }
            Some(Reasoning::Budget(_)) => {
                return Err(ModelError::InvalidConfiguration(
                    "Anthropic thinking budget must be at least 1024 and less than max_tokens",
                ));
            }
            None => (),
        }
        Ok(body)
    }
}

pub(crate) fn text_block(text: &str) -> Value {
    json!({"type":"text","text":text})
}

fn anthropic_call(call: &ToolCall) -> Value {
    json!({"type":"tool_use","id":call.id,"name":call.name,"input":call.arguments})
}

fn flush_results(messages: &mut Vec<Value>, pending: &mut Vec<Value>) {
    if !pending.is_empty() {
        messages.push(json!({"role":"user","content":std::mem::take(pending)}));
    }
}

fn cache_breakpoint(block: &mut Value) {
    block["cache_control"] = json!({"type":"ephemeral"});
}
