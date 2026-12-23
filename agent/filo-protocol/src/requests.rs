//! Commands, host requests, and the results associated with their methods.

use std::collections::BTreeMap;

use schemars::{JsonSchema, Schema, SchemaGenerator, json_schema};
use serde::{Deserialize, Deserializer, Serialize, Serializer, de};
use serde_json::Value;

use crate::{
    events::McpServerStatus,
    types::{
        AvailableModel, CompactionOptions, Context, ForkPosition, InputPart, Item, JsonObject,
        McpServer, ModelRef, Provider, SessionRef, SessionSource, ThinkingLevel, ThreadOptions,
        ThreadSettings, ToolKind,
    },
};

// A reply has no method on the wire. Keep each method's parameters and result together here.
macro_rules! methods {
    ($request:ident, $result:ident; $($variant:ident($params:ty) => $reply:ty = $method:literal),+ $(,)?) => {
        #[derive(Deserialize, Serialize, JsonSchema)]
        #[serde(tag = "method", content = "params")]
        pub enum $request {
            $(#[serde(rename = $method)] $variant($params)),+
        }

        impl $request {
            pub const METHODS: &'static [&'static str] = &[$($method),+];
        }

        #[derive(Deserialize, Serialize, JsonSchema)]
        #[serde(tag = "method", content = "result")]
        pub enum $result {
            $(#[serde(rename = $method)] $variant($reply)),+
        }
    };
}

#[derive(Deserialize, Serialize, JsonSchema)]
#[serde(untagged)]
pub enum RequestBody {
    Command(Command),
    HostRequest(HostRequest),
}

methods!(Command, CommandResult;
    Initialize(InitializeParams) => InitializeResult = "initialize",
    ProvidersSet(ProvidersParams) => Value = "providers/set",
    ModelList(EmptyParams) => Vec<AvailableModel> = "model/list",
    ModelComplete(ModelCompleteParams) => String = "model/complete",
    SkillList(SkillListParams) => Vec<SkillEntry> = "skill/list",
    ThreadStart(Box<ThreadStartParams>) => ThreadOpenResult = "thread/start",
    ThreadResume(Box<ThreadResumeParams>) => ThreadOpenResult = "thread/resume",
    ThreadClose(ThreadParams) => Value = "thread/close",
    ThreadList(ThreadListParams) => Vec<ThreadSummary> = "thread/list",
    ThreadRead(ThreadReadParams) => ThreadReadResult = "thread/read",
    ThreadSearch(ThreadSearchParams) => Vec<ThreadSearchEntry> = "thread/search",
    ThreadUsage(ThreadUsageParams) => Value = "thread/usage",
    ThreadRename(ThreadRenameParams) => Value = "thread/rename",
    ThreadDelete(ThreadDeleteParams) => Value = "thread/delete",
    ThreadForkPoints(ThreadParams) => Value = "thread/forkPoints",
    ThreadFork(ThreadForkParams) => Value = "thread/fork",
    ThreadCompact(ThreadCompactParams) => Value = "thread/compact",
    ThreadExport(ThreadExportParams) => String = "thread/export",
    ThreadStats(ThreadParams) => Value = "thread/stats",
    ThreadAppend(ThreadAppendParams) => Value = "thread/append",
    ThreadConfigure(ThreadConfigureParams) => Value = "thread/configure",
    ThreadMcpConfigure(ThreadMcpConfigureParams) => Vec<McpServerStatus> = "thread/mcp/configure",
    ThreadMcpReconnect(ThreadMcpReconnectParams) => McpServerStatus = "thread/mcp/reconnect",
    TurnStart(TurnStartParams) => TurnStartResult = "turn/start",
    TurnAbort(ThreadParams) => Value = "turn/abort",
    QueueClear(ThreadParams) => Value = "queue/clear",
    ShellRun(ShellRunParams) => Item = "shell/run",
    ShellAbort(ThreadParams) => Value = "shell/abort",
);

methods!(HostRequest, HostResult;
    ToolPermission(ToolPermissionParams) => ToolPermissionResult = "tool/permission",
    HostToolCall(HostToolCallParams) => HostToolResult = "hostTool/call",
    UserInput(UserInputParams) => UserInputResult = "user/input",
);

#[derive(Deserialize, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct InitializeParams {
    /// Reports the protocol version for diagnostics.
    pub protocol_version: Value,
    pub client: Value,
    pub data_dir: String,
    pub sessions_dir: String,
}

#[derive(Deserialize, Serialize, JsonSchema)]
pub struct InitializeResult {
    pub agent: Value,
    pub version: Value,
    pub capabilities: Value,
}

#[derive(Deserialize, Serialize, JsonSchema)]
pub struct ProvidersParams {
    pub providers: Vec<Provider>,
}

#[derive(Deserialize, Serialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct EmptyParams {}

#[derive(Deserialize, Serialize, JsonSchema)]
pub struct SkillListParams {
    pub cwd: String,
}

#[derive(Deserialize, Serialize, JsonSchema)]
pub struct SkillEntry {
    pub name: String,
    pub path: String,
    pub source: String,
}

#[derive(Deserialize, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ModelCompleteParams {
    pub model: ModelRef,
    pub system: String,
    pub input: String,
    pub max_tokens: u32,
}

#[derive(Deserialize, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ThreadStartParams {
    pub thread_id: String,
    pub cwd: String,
    #[serde(flatten)]
    pub options: ThreadOptions,
}

#[derive(Deserialize, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ThreadResumeParams {
    pub thread_id: String,
    pub session_ref: SessionRef,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    #[serde(flatten)]
    pub options: ThreadOptions,
}

#[derive(Deserialize, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ThreadOpenResult {
    pub thread_id: String,
    pub session_ref: Option<SessionRef>,
    pub model: ModelRef,
    pub thinking: ThinkingLevel,
}

#[derive(Deserialize, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ThreadParams {
    pub thread_id: String,
}

#[derive(Deserialize, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SessionParams {
    pub session_ref: SessionRef,
}

#[derive(Deserialize, Serialize, JsonSchema)]
#[serde(untagged, rename_all_fields = "camelCase", deny_unknown_fields)]
pub enum ThreadDeleteParams {
    Single { session_ref: SessionRef },
    Batch { session_refs: Vec<SessionRef> },
}

#[derive(Deserialize, Serialize, JsonSchema)]
pub struct ThreadListParams {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cwds: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sources: Option<Vec<SessionSource>>,
}

#[derive(Deserialize, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ThreadSummary {
    pub session_ref: SessionRef,
    pub source: SessionSource,
    pub cwd: String,
    pub name: Option<String>,
    pub preview: String,
    pub created: Value,
    pub modified: Value,
    pub message_count: u64,
}

#[derive(Deserialize, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ThreadReadParams {
    pub session_ref: SessionRef,
    pub include_items: bool,
}

#[derive(Deserialize, Serialize, JsonSchema)]
pub struct ThreadReadResult {
    pub name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stats: Option<Value>,
    pub items: Vec<Item>,
}

#[derive(Deserialize, Serialize, JsonSchema)]
pub struct ThreadSearchParams {
    pub query: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cwds: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sources: Option<Vec<SessionSource>>,
}

#[derive(Deserialize, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ThreadSearchEntry {
    pub session_ref: SessionRef,
    pub source: SessionSource,
    pub matched_text: String,
}

#[derive(Deserialize, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ThreadUsageParams {
    pub since: Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub include_activity: Option<bool>,
}

#[derive(Deserialize, Serialize, JsonSchema)]
#[serde(untagged, rename_all_fields = "camelCase", deny_unknown_fields)]
pub enum ThreadRenameParams {
    Thread {
        thread_id: String,
        name: String,
    },
    Session {
        session_ref: SessionRef,
        name: String,
    },
}

#[derive(Deserialize, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ThreadForkParams {
    pub thread_id: String,
    pub item_id: String,
    pub new_thread_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub position: Option<ForkPosition>,
}

#[derive(Deserialize, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ThreadCompactParams {
    pub thread_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub instructions: Option<String>,
}

#[derive(Deserialize, Serialize, JsonSchema)]
#[serde(untagged, rename_all_fields = "camelCase", deny_unknown_fields)]
pub enum ThreadExportParams {
    Thread {
        thread_id: String,
        format: ExportFormat,
        #[serde(skip_serializing_if = "Option::is_none")]
        locale: Option<ExportLocale>,
    },
    Session {
        session_ref: SessionRef,
        format: ExportFormat,
        #[serde(skip_serializing_if = "Option::is_none")]
        locale: Option<ExportLocale>,
    },
}

#[derive(Clone, Copy, Default, Deserialize, Serialize, JsonSchema)]
pub enum ExportLocale {
    #[default]
    #[serde(rename = "en")]
    En,
    #[serde(rename = "zh-CN")]
    Zh,
}

#[derive(Deserialize, Serialize, JsonSchema)]
#[serde(rename_all = "lowercase")]
pub enum ExportFormat {
    Html,
    Markdown,
}

#[derive(Deserialize, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ThreadConfigureParams {
    pub thread_id: String,
    #[serde(flatten)]
    pub settings: ThreadSettings,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub context_window: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub auto_compaction: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub compaction: Option<CompactionOptions>,
}

#[derive(Deserialize, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ThreadMcpConfigureParams {
    pub thread_id: String,
    pub mcp_servers: BTreeMap<String, McpServer>,
}

#[derive(Deserialize, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ThreadMcpReconnectParams {
    pub thread_id: String,
    pub server: String,
}

#[derive(Deserialize, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct TurnStartParams {
    pub thread_id: String,
    pub input: Vec<InputPart>,
    pub context: Context,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub behavior: Option<TurnBehavior>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expected_turn_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fallback: Option<TurnFallback>,
}

/// Records a user message in an idle thread without running the model; the model sees it with
/// the next turn. The core uses it to file a project report in its hub thread.
#[derive(Deserialize, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ThreadAppendParams {
    pub thread_id: String,
    pub input: Vec<InputPart>,
}

#[derive(Deserialize, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct TurnFallback {
    pub model: ModelRef,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub thinking: Option<ThinkingLevel>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unavailable_primary: Option<ModelRef>,
}

#[derive(Deserialize, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub enum TurnBehavior {
    Steer,
    FollowUp,
}

#[derive(Deserialize, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct TurnStartResult {
    pub turn_id: String,
}

#[derive(Deserialize, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ShellRunParams {
    pub thread_id: String,
    pub command: String,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub exclude_from_context: bool,
}

#[derive(Deserialize, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ToolPermissionParams {
    pub thread_id: String,
    pub tool_call_id: String,
    pub tool: String,
    pub kind: ToolKind,
    pub input: JsonObject,
    pub paths: Vec<String>,
}

#[derive(Deserialize, Serialize, JsonSchema)]
#[serde(tag = "decision", rename_all = "lowercase", deny_unknown_fields)]
pub enum ToolPermissionResult {
    Allow {
        #[serde(skip_serializing_if = "Option::is_none")]
        annotate: Option<String>,
    },
    Deny {
        reason: String,
    },
}

#[derive(Deserialize, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct HostToolCallParams {
    pub thread_id: String,
    pub tool_call_id: String,
    pub name: String,
    pub args: JsonObject,
}

#[derive(Deserialize, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct HostToolResult {
    pub content: Vec<Value>,
    pub is_error: bool,
}

#[derive(Deserialize, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct UserInputParams {
    pub thread_id: String,
    pub kind: UserInputKind,
    pub title: String,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub options: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub placeholder: Option<String>,
}

#[derive(Deserialize, Serialize, JsonSchema)]
#[serde(rename_all = "lowercase")]
pub enum UserInputKind {
    Select,
    Confirm,
    Input,
    Editor,
}

#[derive(Deserialize, Serialize, JsonSchema)]
#[serde(untagged, deny_unknown_fields)]
pub enum UserInputResult {
    Answer { value: Value },
    Cancelled { cancelled: Cancelled },
}

/// The wire cancellation marker is the literal boolean `true`.
pub struct Cancelled;

impl Serialize for Cancelled {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_bool(true)
    }
}

impl<'de> Deserialize<'de> for Cancelled {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        if bool::deserialize(deserializer)? {
            Ok(Self)
        } else {
            Err(de::Error::custom("The cancelled field must be true"))
        }
    }
}

impl JsonSchema for Cancelled {
    fn schema_name() -> std::borrow::Cow<'static, str> {
        "Cancelled".into()
    }

    fn json_schema(_: &mut SchemaGenerator) -> Schema {
        json_schema!({ "const": true })
    }
}
