use std::io;

use filo_llm::{ToolCall, ToolDefinition};
use filo_protocol::{
    requests::{HostRequest, HostResult, HostToolCallParams},
    types::{HostTool, ModelRef, ToolKind},
};
use serde_json::{Value, json};

use super::{Builtin, Output, ToolRun, permission};

pub(super) struct HostTools(Vec<Registered>);
pub(super) struct Registered {
    pub spec: HostTool,
    validator: jsonschema::Validator,
}

impl HostTools {
    pub fn new(tools: Vec<HostTool>) -> io::Result<Self> {
        let mut registered: Vec<Registered> = Vec::new();
        for spec in tools {
            if spec.name.starts_with("mcp__")
                || spec.name.is_empty()
                || spec.name.len() > 64
                || !spec
                    .name
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-'))
                || Builtin::ALL.iter().any(|tool| tool.name() == spec.name)
                || spec.name == "run_code" // Reserved for historical sessions.
                || matches!(spec.name.as_str(), "tool_search" | "mcp_invoke")
                || registered.iter().any(|tool| tool.spec.name == spec.name)
                || !spec.parameters.is_object()
            {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidInput,
                    "Invalid or duplicate host tool definition",
                ));
            }
            let validator = jsonschema::validator_for(&spec.parameters).map_err(|_| {
                io::Error::new(
                    io::ErrorKind::InvalidInput,
                    "Invalid host tool parameter schema",
                )
            })?;
            registered.push(Registered { spec, validator });
        }
        Ok(Self(registered))
    }

    pub fn get(&self, name: &str) -> Option<&Registered> {
        self.0.iter().find(|tool| tool.spec.name == name)
    }

    pub fn specs(&self) -> impl Iterator<Item = &HostTool> {
        self.0.iter().map(|tool| &tool.spec)
    }

    pub fn definitions<'a>(
        &'a self,
        model: &'a ModelRef,
    ) -> impl Iterator<Item = ToolDefinition> + 'a {
        self.specs()
            .filter(|tool| tool.supports(model))
            .map(|spec| ToolDefinition {
                name: spec.name.clone(),
                description: Some(spec.description.clone()),
                parameters: spec.parameters.clone(),
            })
    }

    pub fn prompt(&self, model: &ModelRef) -> String {
        self.specs()
            .filter(|tool| tool.supports(model))
            .filter_map(|spec| {
                // The model already receives the description in the tool definition.
                let extra = (spec.prompt_snippet != spec.description)
                    .then_some(&spec.prompt_snippet)
                    .into_iter()
                    .chain(&spec.prompt_guidelines)
                    .map(String::as_str)
                    .collect::<Vec<_>>()
                    .join("\n");
                (!extra.is_empty()).then(|| format!("{}: {extra}", spec.name))
            })
            .collect::<Vec<_>>()
            .join("\n\n")
    }
}

impl Registered {
    pub fn kind(&self) -> ToolKind {
        if self.spec.read_only {
            ToolKind::Read
        } else {
            ToolKind::Other
        }
    }

    pub fn validate(&self, args: &Value) -> io::Result<()> {
        self.validator.validate(args).map_err(|error| {
            io::Error::new(
                io::ErrorKind::InvalidInput,
                format!("Invalid host tool arguments at {}", error.instance_path()),
            )
        })
    }
}

pub(super) async fn invoke(run: &ToolRun<'_>, call: &ToolCall) -> io::Result<Output> {
    let request = HostRequest::HostToolCall(HostToolCallParams {
        thread_id: run.turn.thread_id.clone(),
        tool_call_id: call.id.clone(),
        name: call.name.clone(),
        args: call.arguments.clone(),
    });
    let HostResult::HostToolCall(result) =
        permission::call_host(run.connection, run.cancel.clone(), request, "hostTool/call").await?
    else {
        return Err(io::Error::other("Unexpected host tool reply"));
    };
    let mut output = Output::with_details(
        filo_session::index::content_text(&json!(result.content)),
        json!({}),
    );
    output.extra = result
        .content
        .into_iter()
        .filter(|block| block["type"] == "image")
        .collect();
    output.is_error = result.is_error;
    Ok(output)
}
