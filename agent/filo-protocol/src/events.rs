//! Agent events and cancellation notifications.

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::{
    rpc::{Id, present},
    types::{CompactionMode, Item, JsonObject, ModelRef, Queue, ThinkingLevel, ToolOutput},
};

#[derive(Deserialize, Serialize, JsonSchema)]
#[serde(tag = "method", content = "params")]
pub enum NotificationBody {
    #[serde(rename = "turn/started")]
    TurnStarted(TurnEvent),
    #[serde(rename = "item/started")]
    ItemStarted(ItemStarted),
    #[serde(rename = "item/delta")]
    ItemDelta(ItemDelta),
    #[serde(rename = "item/completed")]
    ItemCompleted(ItemCompleted),
    #[serde(rename = "tool/started")]
    ToolStarted(ToolStarted),
    #[serde(rename = "tool/progress")]
    ToolProgress(ToolProgress),
    #[serde(rename = "tool/completed")]
    ToolCompleted(ToolCompleted),
    #[serde(rename = "mcp/status")]
    McpStatus(McpStatus),
    #[serde(rename = "turn/settled")]
    TurnSettled(TurnSettled),
    #[serde(rename = "queue/updated")]
    QueueUpdated(QueueUpdated),
    #[serde(rename = "thread/updated")]
    ThreadUpdated(ThreadUpdated),
    #[serde(rename = "compaction/started")]
    CompactionStarted(CompactionEvent),
    #[serde(rename = "compaction/completed")]
    CompactionCompleted(CompactionEvent),
    #[serde(rename = "retry/started")]
    RetryStarted(RetryEvent),
    #[serde(rename = "retry/ended")]
    RetryEnded(RetryEvent),
    #[serde(rename = "model/fallback")]
    ModelFallback(ModelFallback),
    #[serde(rename = "shell/output")]
    ShellOutput(ShellOutput),
    #[serde(rename = "thread/error")]
    ThreadError(ThreadError),
    #[serde(rename = "thread/exited")]
    ThreadExited(ThreadExited),
    #[serde(rename = "$/cancelRequest")]
    CancelRequest(CancelRequest),
}

#[derive(Deserialize, Serialize, JsonSchema)]
pub struct CancelRequest {
    pub id: Id,
}

#[derive(Clone, Deserialize, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct TurnEvent {
    pub thread_id: String,
    pub turn_id: String,
}

#[derive(Clone, Deserialize, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ThreadEvent {
    pub thread_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub turn_id: Option<String>,
}

#[derive(Deserialize, Serialize, JsonSchema)]
pub struct McpStatus {
    #[serde(flatten)]
    pub turn: TurnEvent,
    pub servers: Vec<McpServerStatus>,
}

#[derive(Deserialize, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct McpServerStatus {
    pub name: String,
    pub connection: McpConnection,
    pub tool_count: usize,
}

#[derive(Clone, Copy, Default, Deserialize, Eq, PartialEq, Serialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum McpConnection {
    #[default]
    Idle,
    Connected,
    AuthorizationRequired,
    Unavailable,
}

#[derive(Deserialize, Serialize, JsonSchema)]
pub struct ItemStarted {
    #[serde(flatten)]
    pub turn: TurnEvent,
    pub item: Item,
}

#[derive(Deserialize, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ItemDelta {
    #[serde(flatten)]
    pub turn: TurnEvent,
    pub item_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reasoning: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_args: Option<String>,
}

#[derive(Deserialize, Serialize, JsonSchema)]
pub struct ItemCompleted {
    #[serde(flatten)]
    pub turn: TurnEvent,
    pub item: CompletedItem,
}

#[derive(Deserialize, Serialize, JsonSchema)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum CompletedItem {
    User(ItemContent),
    Assistant(AssistantItem),
    Reasoning(ItemContent),
    ToolCall(ItemContent),
}

#[derive(Deserialize, Serialize, JsonSchema)]
pub struct ItemContent {
    pub id: String,
    #[serde(flatten)]
    pub fields: JsonObject,
}

#[derive(Deserialize, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct AssistantItem {
    pub id: String,
    pub stop_reason: String,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    pub error: Option<Value>,
    pub usage: Value,
    #[serde(flatten)]
    pub fields: JsonObject,
}

#[derive(Deserialize, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ToolStarted {
    #[serde(flatten)]
    pub turn: TurnEvent,
    pub tool_call_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent_tool_call_id: Option<String>,
    pub tool: String,
    pub input: JsonObject,
}

#[derive(Deserialize, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ToolProgress {
    #[serde(flatten)]
    pub turn: TurnEvent,
    pub tool_call_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent_tool_call_id: Option<String>,
    pub partial: Value,
}

#[derive(Deserialize, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ToolCompleted {
    #[serde(flatten)]
    pub turn: TurnEvent,
    pub tool_call_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent_tool_call_id: Option<String>,
    pub tool: String,
    pub result: ToolOutput,
    pub is_error: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub file_change: Option<FileChange>,
}

#[derive(Deserialize, Serialize, JsonSchema)]
pub struct FileChange {
    pub path: String,
    pub add: u64,
    pub del: u64,
}

#[derive(Deserialize, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct TurnSettled {
    #[serde(flatten)]
    pub turn: TurnEvent,
    pub status: TurnStatus,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    pub error: Option<Value>,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    pub model_error: Option<Value>,
}

#[derive(Deserialize, Serialize, JsonSchema)]
#[serde(rename_all = "lowercase")]
pub enum TurnStatus {
    Done,
    Aborted,
    Failed,
}

#[derive(Deserialize, Serialize, JsonSchema)]
pub struct QueueUpdated {
    #[serde(flatten)]
    pub thread: ThreadEvent,
    #[serde(flatten)]
    pub queue: Queue,
}

#[derive(Deserialize, Serialize, JsonSchema)]
pub struct ThreadUpdated {
    #[serde(flatten)]
    pub thread: ThreadEvent,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<ModelRef>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub thinking: Option<ThinkingLevel>,
}

#[derive(Deserialize, Serialize, JsonSchema)]
pub struct CompactionEvent {
    #[serde(flatten)]
    pub thread: ThreadEvent,
    pub reason: String,
    pub mode: CompactionMode,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    pub error: Option<Value>,
}

#[derive(Deserialize, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct RetryEvent {
    #[serde(flatten)]
    pub turn: TurnEvent,
    pub attempt: u64,
    pub delay_ms: u64,
    pub error: Value,
}

#[derive(Deserialize, Serialize, JsonSchema)]
pub struct ModelFallback {
    #[serde(flatten)]
    pub turn: TurnEvent,
    pub model: ModelRef,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub primary: Option<ModelRef>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub thinking: Option<ThinkingLevel>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<Value>,
}

#[derive(Deserialize, Serialize, JsonSchema)]
pub struct ShellOutput {
    #[serde(flatten)]
    pub thread: ThreadEvent,
    pub chunk: String,
}

#[derive(Deserialize, Serialize, JsonSchema)]
pub struct ThreadError {
    #[serde(flatten)]
    pub thread: ThreadEvent,
    pub message: String,
}

#[derive(Deserialize, Serialize, JsonSchema)]
pub struct ThreadExited {
    #[serde(flatten)]
    pub thread: ThreadEvent,
    pub reason: String,
}
