//! Model providers adapt their wire formats into the same stream events.

mod completions;
mod media;
mod provider_stream;
mod request;
mod stream;

pub use completions::{
    ChatMessage, CompletionsClient, CompletionsEndpoint, CompletionsRequest, ToolChoice,
    ToolDefinition,
};
pub use stream::{FinishReason, ModelError, StreamEvent, ToolCall, Usage, decode_completions};

pub use provider_stream::decode_model_stream;
pub use request::{Image, InputContent, ModelFormat, ProviderState, Reasoning};
pub use stream::QuotaFailure;
pub type ModelClient = CompletionsClient;
pub type ModelEndpoint = CompletionsEndpoint;
pub type ModelRequest = CompletionsRequest;
