use schemars::{Schema, SchemaGenerator, json_schema};

use crate::{
    events::NotificationBody,
    requests::{CommandResult, HostResult, RequestBody},
    rpc::Message,
};

/// Schema for a single Filo message with a known method, where applicable.
///
/// Use `CommandResult` or `HostResult` from `$defs` to validate a successful
/// response with its original method supplied by the caller.
pub fn message_schema() -> Schema {
    let mut generator = SchemaGenerator::default();
    let envelope = generator.subschema_for::<Message>();
    let request = generator.subschema_for::<RequestBody>();
    let notification = generator.subschema_for::<NotificationBody>();
    generator.subschema_for::<CommandResult>();
    generator.subschema_for::<HostResult>();
    let definitions = generator.take_definitions(true);

    json_schema!({
        "$schema": "https://json-schema.org/draft/2020-12/schema",
        "title": "Filo agent protocol message",
        "$defs": definitions,
        "allOf": [envelope, {
            "if": { "required": ["method"] },
            "then": {
                "if": { "required": ["id"] },
                "then": request,
                "else": notification
            }
        }]
    })
}
