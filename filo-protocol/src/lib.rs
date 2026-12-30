//! Filo agent protocol types and JSON Schema generation.
//!
//! Decode a JSON-RPC message first, then decode its method-specific body.
//! Responses use the method from the matching request to decode their result.
//!
//! Regenerate the checked-in schema from the workspace with
//! `cargo run -p filo-protocol --example export_schema`.

pub mod events;
pub mod requests;
pub mod rpc;
pub mod types;

mod schema;

pub use rpc::Message;
pub use schema::message_schema;
