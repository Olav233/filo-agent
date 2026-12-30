//! Shared model, thread, input, and tool types.

use std::collections::BTreeMap;

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::rpc::present;

pub type JsonObject = Map<String, Value>;

#[derive(Clone, Deserialize, Serialize, JsonSchema, PartialEq, Eq)]
pub struct ModelRef {
    pub provider: String,
    pub id: String,
}

#[derive(Deserialize, Serialize, JsonSchema, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum ThinkingLevel {
    Off,
    Minimal,
    Low,
    Medium,
    High,
    Xhigh,
    Max,
}

#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Deserialize, Serialize, JsonSchema)]
#[serde(rename_all = "kebab-case")]
pub enum ProviderApi {
    OpenaiCompletions,
    OpenaiResponses,
    AnthropicMessages,
    GoogleGenerativeAi,
    GoogleVertex,
    BedrockConverseStream,
    MistralConversations,
    PiMessages,
}

#[derive(Deserialize, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct Provider {
    pub id: String,
    pub api: ProviderApi,
    pub base_url: String,
    pub token: String,
    pub headers: BTreeMap<String, String>,
    pub models: Vec<ProviderModel>,
}

#[derive(Deserialize, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ProviderModel {
    pub id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub api: Option<ProviderApi>,
    pub name: String,
    pub context_window: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub context_window_override: Option<u64>,
    pub max_tokens: u64,
    pub input: Vec<String>,
    pub cost: JsonObject,
    pub thinking_level_map: JsonObject,
}

impl ProviderModel {
    pub fn context_limit(&self, thread_window: Option<u64>) -> u64 {
        self.context_window_override
            .unwrap_or(self.context_window)
            .min(thread_window.unwrap_or(self.context_window))
    }
}

#[derive(Deserialize, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct AvailableModel {
    #[serde(flatten)]
    pub model: ModelRef,
    pub name: String,
    pub context_window: u64,
    pub max_tokens: u64,
    /// What a message to the model may hold, such as "text" and "image".
    pub input: Vec<String>,
    pub thinking_levels: Vec<ThinkingLevel>,
}

#[derive(Deserialize, Serialize, JsonSchema)]
#[serde(rename_all = "kebab-case")]
pub enum SessionSource {
    Filo,
    ClaudeCode,
    Codex,
}

#[derive(Deserialize, Serialize, JsonSchema)]
#[serde(transparent)]
pub struct SessionRef(pub String);

#[derive(Deserialize, Serialize, JsonSchema, Clone, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum ToolKind {
    Read,
    Write,
    Exec,
    Browser,
    Computer,
    Other,
}

#[derive(Deserialize, Serialize, JsonSchema)]
#[serde(
    tag = "type",
    rename_all = "lowercase",
    rename_all_fields = "camelCase"
)]
pub enum InputPart {
    Text {
        text: String,
    },
    Image {
        data: String,
        mime_type: String,
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        display_only: bool,
        #[serde(skip_serializing_if = "Option::is_none")]
        name: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        source_path: Option<String>,
    },
    File {
        path: String,
    },
}

#[derive(Deserialize, Serialize, JsonSchema)]
pub struct Context {
    pub sections: BTreeMap<String, String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hidden: Option<String>,
}

#[derive(Deserialize, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct HostTool {
    pub name: String,
    pub label: String,
    pub description: String,
    pub parameters: Value,
    pub prompt_snippet: String,
    pub prompt_guidelines: Vec<String>,
    pub read_only: bool,
    pub sequential: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub models: Option<Vec<ModelRef>>,
}

impl HostTool {
    pub fn supports(&self, model: &ModelRef) -> bool {
        self.models
            .as_ref()
            .is_none_or(|allowed| allowed.contains(model))
    }
}

#[derive(Deserialize, Serialize, JsonSchema)]
pub struct McpServer {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub command: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub args: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub env: Option<BTreeMap<String, String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub headers: Option<BTreeMap<String, String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub timeout: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exposure: Option<McpExposure>,
    #[serde(rename = "toolExposure", skip_serializing_if = "Option::is_none")]
    pub tool_exposure: Option<Vec<McpExposureRule>>,
    #[serde(flatten)]
    pub extra: JsonObject,
}

#[derive(Clone, Copy, Deserialize, Serialize, JsonSchema, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum McpExposure {
    Codemode,
    Deferred,
    Direct,
    Hidden,
}

#[derive(Clone, Deserialize, Serialize, JsonSchema, PartialEq, Eq)]
pub struct McpExposureRule {
    pub pattern: String,
    pub exposure: McpExposure,
}

#[derive(Deserialize, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct Seed {
    pub from_thread: String,
    pub up_to_item: String,
    pub mode: SeedMode,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub position: Option<ForkPosition>,
}

#[derive(Clone, Copy, Deserialize, Serialize, JsonSchema)]
#[serde(rename_all = "lowercase")]
pub enum ForkPosition {
    At,
    Before,
}

#[derive(Deserialize, Serialize, JsonSchema)]
#[serde(rename_all = "lowercase")]
pub enum SeedMode {
    Summary,
    Full,
    None,
}

#[derive(Deserialize, Serialize, JsonSchema)]
#[serde(rename_all = "lowercase")]
pub enum BasePrompt {
    Default,
    None,
}

#[derive(Deserialize, Serialize, JsonSchema)]
pub struct Platform {
    pub shell: String,
}

#[derive(Deserialize, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ThreadSettings {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<ModelRef>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub thinking: Option<ThinkingLevel>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tools: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub permission_kinds: Option<Vec<ToolKind>>,
}

#[derive(Deserialize, Serialize, JsonSchema, Clone, Copy, Debug, Default, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum CompactionMode {
    // Retained for previous clients and recorded events.
    Background,
    #[default]
    Blocking,
}

#[derive(Deserialize, Serialize, JsonSchema, Clone, Copy)]
pub struct CompactionOptions {
    pub mode: CompactionMode,
}

#[derive(Deserialize, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ThreadOptions {
    #[serde(flatten)]
    pub settings: ThreadSettings,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schemars(extend("not" = {"const":1}, "maximum" = u32::MAX))]
    pub repeat_failure_threshold: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub persist: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub compaction: Option<CompactionOptions>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub base_prompt: Option<BasePrompt>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub project_context: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub host_tools: Option<Vec<HostTool>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mcp_servers: Option<BTreeMap<String, McpServer>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub skills: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub seed: Option<Seed>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub platform: Option<Platform>,
}

#[derive(Deserialize, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct Queue {
    pub steering: Vec<Value>,
    pub follow_up: Vec<Value>,
}

#[derive(Deserialize, Serialize, JsonSchema)]
pub struct Item {
    pub id: String,
    pub kind: ItemKind,
    #[serde(flatten)]
    pub fields: JsonObject,
}

#[derive(Deserialize, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum ItemKind {
    User,
    Assistant,
    Reasoning,
    ToolCall,
    Shell,
}

#[derive(Deserialize, Serialize, JsonSchema)]
pub struct ToolOutput {
    pub content: Vec<Value>,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    pub details: Option<Value>,
}
