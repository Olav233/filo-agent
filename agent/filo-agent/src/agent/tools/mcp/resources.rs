use std::{io, io::Write, path::Path, sync::Arc};

use base64::{Engine, engine::general_purpose::STANDARD};
use filo_llm::ToolDefinition;
use rmcp::{
    ServiceError,
    model::{ErrorCode, PaginatedRequestParams, ReadResourceRequestParams, ResourceContents},
    service::{Peer, RoleClient},
};
use serde::Deserialize;
use serde_json::{Map, Value, json};

use super::{McpTools, Server, ToolRun, abort};
use crate::agent::tools::{Output, decode, output::Spool};

const LIST: &str = "list_mcp_resources";
const TEMPLATES: &str = "list_mcp_resource_templates";
const READ: &str = "read_mcp_resource";
pub(in crate::agent::tools) const RESOURCE_TOOLS: [&str; 3] = [LIST, TEMPLATES, READ];

pub(super) fn definitions() -> [ToolDefinition; 3] {
    let list_parameters = json!({"type":"object","additionalProperties":false,"properties":{
        "server":{"type":"string","description":"Server name. Omit to list every available server."},
        "cursor":{"type":"string","description":"Opaque cursor from the same server and operation."}
    }});
    [
        ToolDefinition {
            name: LIST.into(),
            description: Some(
                "List MCP resources such as files, schemas, or application data.".into(),
            ),
            parameters: list_parameters.clone(),
        },
        ToolDefinition {
            name: TEMPLATES.into(),
            description: Some("List parameterized MCP resource URI templates.".into()),
            parameters: list_parameters,
        },
        ToolDefinition {
            name: READ.into(),
            description: Some("Read an MCP resource using its server name and URI.".into()),
            parameters: json!({"type":"object","additionalProperties":false,"properties":{
                "server":{"type":"string"},"uri":{"type":"string"}},"required":["server","uri"]}),
        },
    ]
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ListArgs {
    server: Option<String>,
    cursor: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ReadArgs {
    server: String,
    uri: String,
}

enum Query {
    List(ListArgs),
    Read(ReadArgs),
}

pub(in crate::agent::tools) struct ResourceCall {
    pub name: String,
    pub args: Map<String, Value>,
    query: Query,
    servers: Vec<(String, Arc<Server>)>,
}

impl ResourceCall {
    pub fn prepare(
        tools: &McpTools,
        name: String,
        mut args: Map<String, Value>,
    ) -> io::Result<Self> {
        let query = if name == READ {
            let read: ReadArgs = decode(Value::Object(args.clone()))?;
            if read.uri.trim().is_empty() || is_app_resource(&read.uri, None) {
                return Err(io::Error::other("Provide a readable MCP resource URI"));
            }
            Query::Read(read)
        } else {
            let list: ListArgs = decode(Value::Object(args.clone()))?;
            if list.server.is_none() && list.cursor.is_some() {
                return Err(io::Error::other("A cursor requires a server name"));
            }
            Query::List(list)
        };
        let server = match &query {
            Query::Read(read) => Some(read.server.as_str()),
            Query::List(list) => list.server.as_deref(),
        };
        let servers: Vec<_> = tools
            .resource_servers()
            .filter(|(alias, _)| server.is_none_or(|server| server == *alias))
            .map(|(alias, binding)| (alias.to_owned(), Arc::clone(&binding.server)))
            .collect();
        if servers.is_empty() {
            return Err(io::Error::other(
                "No resources are available from the requested MCP servers",
            ));
        }
        if server.is_none() {
            args.insert(
                "servers".into(),
                json!(servers.iter().map(|(alias, _)| alias).collect::<Vec<_>>()),
            );
        }
        Ok(Self {
            name,
            args,
            query,
            servers,
        })
    }

    pub async fn invoke(self, run: &ToolRun<'_>, scratch: &Path) -> io::Result<Output> {
        match self.query {
            Query::List(args) => {
                let templates = self.name == TEMPLATES;
                let key = if templates {
                    "resourceTemplates"
                } else {
                    "resources"
                };
                let pages = futures_util::future::join_all(self.servers.iter().map(
                    |(alias, server)| async {
                        let before = server.status(alias).connection;
                        let page = server
                            .request(run, true, |peer| {
                                let args = &args;
                                async move { list(&peer, args, templates).await }
                            })
                            .await;
                        super::publish_status(server, alias, before, run).await?;
                        Ok::<_, io::Error>(page)
                    },
                ))
                .await;
                abort::check(&run.cancel)?;
                let mut entries = Vec::new();
                let mut errors = Vec::new();
                let mut payload = json!({});
                for ((alias, _), page) in self.servers.iter().zip(pages) {
                    match page? {
                        Ok((items, cursor)) => {
                            entries
                                .extend(items.into_iter().filter_map(|item| listed(alias, item)));
                            if let Some(cursor) = cursor {
                                payload["nextCursor"] = json!(cursor);
                            }
                        }
                        Err(error) if args.server.is_none() => {
                            errors.push(json!({"server":alias,"error":error.to_string()}))
                        }
                        Err(error) => return Err(error),
                    }
                }
                if let Some(server) = args.server {
                    payload["server"] = json!(server);
                }
                if !errors.is_empty() {
                    payload["errors"] = json!(errors);
                }
                payload[key] = json!(entries);
                let mut output = Output::text(serde_json::to_string(&payload)?);
                if run.parent_tool_call_id.is_some() {
                    output.script_data = Some(payload);
                }
                limit_text(output, scratch)
            }
            Query::Read(args) => {
                let (alias, server) = &self.servers[0];
                let before = server.status(alias).connection;
                let result = server
                    .request(run, true, |peer| {
                        let uri = &args.uri;
                        async move {
                            peer.read_resource(ReadResourceRequestParams::new(uri))
                                .await
                        }
                    })
                    .await;
                super::publish_status(server, alias, before, run).await?;
                let mut data = Vec::new();
                let mut output = Output::text(String::new());
                let result = result?;
                let labeled = result.contents.len() > 1;
                for item in result.contents {
                    if append_resource(&mut output, &item, labeled, scratch)?
                        && run.parent_tool_call_id.is_some()
                    {
                        let mut item = serde_json::to_value(item)?;
                        item.as_object_mut()
                            .expect("resource content object")
                            .remove("_meta");
                        data.push(item);
                    }
                }
                if output.text.is_empty() && output.extra.is_empty() {
                    output.text = format!("Resource {} is empty.", args.uri);
                }
                if run.parent_tool_call_id.is_some() {
                    output.script_data =
                        Some(json!({"server":alias,"uri":args.uri,"contents":data}));
                }
                limit_text(output, scratch)
            }
        }
    }
}

async fn list(
    peer: &Peer<RoleClient>,
    args: &ListArgs,
    templates: bool,
) -> Result<(Vec<Value>, Option<String>), ServiceError> {
    let page = args
        .cursor
        .clone()
        .map(|cursor| PaginatedRequestParams::default().with_cursor(Some(cursor)));
    if templates {
        let result = if args.server.is_some() {
            peer.list_resource_templates(page)
                .await
                .map(|result| (result.resource_templates, result.next_cursor))
        } else {
            peer.list_all_resource_templates()
                .await
                .map(|items| (items, None))
        };
        return match result {
            Ok((items, cursor)) => {
                Ok((items.into_iter().map(|item| json!(item)).collect(), cursor))
            }
            Err(ServiceError::McpError(error)) if error.code == ErrorCode::METHOD_NOT_FOUND => {
                Ok((vec![], None))
            }
            Err(error) => Err(error),
        };
    }
    let (items, cursor) = if args.server.is_some() {
        let result = peer.list_resources(page).await?;
        (result.resources, result.next_cursor)
    } else {
        (peer.list_all_resources().await?, None)
    };
    Ok((items.into_iter().map(|item| json!(item)).collect(), cursor))
}

fn listed(alias: &str, mut item: Value) -> Option<Value> {
    let fields = item.as_object_mut()?;
    let uri = fields
        .get("uri")
        .or_else(|| fields.get("uriTemplate"))?
        .as_str()?;
    if is_app_resource(uri, fields.get("mimeType").and_then(Value::as_str)) {
        return None;
    }
    fields.remove("icons");
    fields.remove("_meta");
    fields.insert("server".into(), json!(alias));
    Some(item)
}

pub(super) fn is_app_resource(uri: &str, mime: Option<&str>) -> bool {
    uri.get(..5)
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case("ui://"))
        || mime.is_some_and(|mime| {
            mime.split(';').skip(1).any(|parameter| {
                parameter.split_once('=').is_some_and(|(name, value)| {
                    name.trim().eq_ignore_ascii_case("profile")
                        && value
                            .trim()
                            .trim_matches('"')
                            .eq_ignore_ascii_case("mcp-app")
                })
            })
        })
}

pub(super) fn append_resource(
    output: &mut Output,
    item: &ResourceContents,
    labeled: bool,
    scratch: &Path,
) -> io::Result<bool> {
    let (uri, mime) = match item {
        ResourceContents::TextResourceContents { uri, mime_type, .. }
        | ResourceContents::BlobResourceContents { uri, mime_type, .. } => {
            (uri, mime_type.as_deref())
        }
        _ => return Ok(false),
    };
    if is_app_resource(uri, mime) {
        return Ok(false);
    }
    if labeled {
        append_text(output, &format!("{uri}:"));
    }
    match item {
        ResourceContents::TextResourceContents { text, .. } => append_text(output, text),
        ResourceContents::BlobResourceContents { blob, .. } => {
            let decoded = STANDARD
                .decode(blob)
                .map_err(|_| io::Error::other("MCP resource contains invalid base64 data"))?;
            if matches!(
                mime,
                Some("image/png" | "image/jpeg" | "image/webp" | "image/gif")
            ) {
                output
                    .extra
                    .push(json!({"type":"image","mimeType":mime,"data":blob}));
            } else {
                let mut file = tempfile::Builder::new()
                    .prefix("mcp-resource-")
                    .tempfile_in(scratch)?;
                file.write_all(&decoded)?;
                let (_, path) = file.keep()?;
                append_text(
                    output,
                    &format!(
                        "Binary MCP resource {uri} ({}). Saved to {}.",
                        mime.unwrap_or("application/octet-stream"),
                        path.display()
                    ),
                );
            }
        }
        _ => unreachable!("resource variants checked above"),
    }
    Ok(true)
}

pub(super) fn append_text(output: &mut Output, text: &str) {
    if !output.text.is_empty() && !text.is_empty() {
        output.text.push('\n');
    }
    output.text.push_str(text);
}

pub(super) fn limit_text(mut output: Output, scratch: &Path) -> io::Result<Output> {
    if output.text.len() > crate::agent::tools::output::MAX_BYTES
        || output.text.lines().count() > crate::agent::tools::output::MAX_LINES
    {
        let mut spool = Spool::new(scratch)?;
        spool.append(output.text.as_bytes())?;
        let (text, details) = spool.finish()?;
        output.text = text;
        output.details = details;
    }
    Ok(output)
}
