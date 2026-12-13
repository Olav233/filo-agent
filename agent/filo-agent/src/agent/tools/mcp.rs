//! Session-lived MCP connections and context-window tool declarations.

mod resources;

use std::{
    collections::{BTreeMap, BTreeSet, HashMap, HashSet},
    future::Future,
    io,
    path::{Path, PathBuf},
    process::Stdio,
    sync::{Arc, Mutex, Weak},
    time::Duration,
};

use filo_llm::ToolDefinition;
use filo_protocol::{
    events::{McpConnection, McpServerStatus, McpStatus, NotificationBody},
    requests::{HostRequest, HostResult, UserInputKind, UserInputParams, UserInputResult},
    types::{McpExposure, McpExposureRule, McpServer, ToolKind},
};
use reqwest::{
    Client, Url,
    header::{HeaderName, HeaderValue},
};
use rmcp::{
    ClientHandler, ServiceError, ServiceExt,
    model::{
        CallToolRequestParams, ClientCapabilities, ClientConfig, ContentBlock, ElicitRequestParams,
        ElicitResult, ElicitationAction, ErrorData, Implementation, Tool,
    },
    service::{Peer, RequestContext, RoleClient, RunningService},
    transport::{
        StreamableHttpClientTransport, TokioChildProcess,
        streamable_http_client::{StreamableHttpClientTransportConfig, StreamableHttpError},
    },
};
use serde::Deserialize;
use serde_json::{Map, Value, json};
use tokio::{
    process::Command,
    sync::{Mutex as AsyncMutex, watch},
};

use super::{Output, ToolRun, abort, permission};
use crate::rpc::Connection;

const SEARCH: &str = "tool_search";
pub(super) const INVOKE: &str = "mcp_invoke";
pub(super) use resources::RESOURCE_TOOLS;

#[derive(Default)]
pub(crate) struct Pool(Mutex<HashMap<String, Weak<Server>>>);

struct Server {
    endpoint: Endpoint,
    timeout: Option<Duration>,
    running: AsyncMutex<Option<RunningService<RoleClient, InputHandler>>>,
    observed: Mutex<Observed>,
    route: Arc<Mutex<Option<InputRoute>>>,
}

enum Endpoint {
    Stdio {
        command: String,
        args: Vec<String>,
        env: BTreeMap<String, String>,
        cwd: PathBuf,
    },
    Http {
        url: Url,
        headers: HashMap<HeaderName, HeaderValue>,
    },
}

#[derive(Default)]
struct Observed {
    connection: McpConnection,
    tools: Vec<Tool>,
    resources: bool,
}

enum RequestFailure {
    Connection(McpConnection),
    Service(ServiceError),
}

#[derive(Clone)]
struct InputRoute {
    thread: String,
    connection: Connection,
    cancel: watch::Receiver<bool>,
}

struct InputHandler(Arc<Mutex<Option<InputRoute>>>);

impl ClientHandler for InputHandler {
    fn get_info(&self) -> ClientConfig {
        ClientConfig::new(
            serde_json::from_value::<ClientCapabilities>(
                json!({"elicitation":{"form":{},"url":{}}}),
            )
            .expect("valid MCP client capabilities"),
            Implementation::new("filo-agent", env!("CARGO_PKG_VERSION")),
        )
    }

    async fn create_elicitation(
        &self,
        request: ElicitRequestParams,
        _: RequestContext<RoleClient>,
    ) -> Result<ElicitResult, ErrorData> {
        let Some(route) = self.0.lock().unwrap().clone() else {
            return Ok(ElicitResult::new(ElicitationAction::Decline));
        };
        let mut options = None;
        let (message, mode, schema, field) = match request {
            ElicitRequestParams::FormElicitationParams {
                message,
                requested_schema,
                ..
            } => {
                let schema = serde_json::to_value(requested_schema)
                    .map_err(|_| ErrorData::invalid_params("Invalid input schema", None))?;
                let mut mode = UserInputKind::Editor;
                let mut field = None;
                if let Some(properties) = schema["properties"].as_object()
                    && properties.len() == 1
                    && let Some((name, spec)) = properties.iter().next()
                {
                    if spec["type"] == "boolean" {
                        mode = UserInputKind::Confirm;
                    } else if spec["type"] == "string" {
                        if let Some(choices) = spec.get("enum") {
                            if let Ok(values) =
                                serde_json::from_value::<Vec<String>>(choices.clone())
                                && !values.is_empty()
                                && values.iter().all(|item| !item.trim().is_empty())
                            {
                                mode = UserInputKind::Select;
                                options = Some(values);
                            }
                        } else if spec.get("oneOf").is_none() {
                            mode = UserInputKind::Input;
                        }
                    }
                    if !matches!(mode, UserInputKind::Editor) {
                        field = Some(name.clone());
                    }
                }
                let text = if matches!(mode, UserInputKind::Editor) {
                    format!("{message}\n\nEnter a JSON object matching this schema:\n{schema}")
                } else {
                    message
                };
                (text, mode, Some(schema), field)
            }
            ElicitRequestParams::UrlElicitationParams { message, url, .. } => (
                format!("{message}\n\n{url}"),
                UserInputKind::Confirm,
                None,
                None,
            ),
            _ => return Ok(ElicitResult::new(ElicitationAction::Decline)),
        };
        let request = HostRequest::UserInput(UserInputParams {
            thread_id: route.thread,
            kind: mode,
            title: "MCP requests input".into(),
            message,
            options,
            placeholder: None,
        });
        // The SDK can drop an elicitation handler while shutting down its server.
        // Let the pending core request still emit its withdrawal on turn cancellation.
        let reply = tokio::spawn(async move {
            permission::call_host(&route.connection, route.cancel, request, "user/input").await
        })
        .await
        .map_err(|_| ErrorData::internal_error("MCP input request task failed", None))?;
        match reply {
            Ok(HostResult::UserInput(UserInputResult::Answer { mut value })) => {
                let Some(schema) = schema else {
                    return Ok(ElicitResult::new(if value == true {
                        ElicitationAction::Accept
                    } else {
                        ElicitationAction::Decline
                    }));
                };
                if let Some(field) = field
                    && !value.is_object()
                {
                    value = json!({(field):value});
                } else if let Some(string) = value.as_str() {
                    value = serde_json::from_str(string).map_err(|_| {
                        ErrorData::invalid_params("Input must be a JSON object", None)
                    })?;
                }
                if !jsonschema::validator_for(&schema)
                    .is_ok_and(|validator| validator.is_valid(&value))
                {
                    return Err(ErrorData::invalid_params(
                        "Input does not match the requested schema",
                        None,
                    ));
                }
                Ok(ElicitResult::new(ElicitationAction::Accept).with_content(value))
            }
            _ => Ok(ElicitResult::new(ElicitationAction::Cancel)),
        }
    }
}

impl Pool {
    fn attach(
        &self,
        config: &McpServer,
        cwd: &Path,
        thread: &str,
        kind: &ToolKind,
    ) -> io::Result<Arc<Server>> {
        let owner = matches!(kind, ToolKind::Browser | ToolKind::Computer).then_some(thread);
        let endpoint = Endpoint::parse(config, cwd, owner)?;
        let timeout = config
            .timeout
            .or_else(|| config.url.is_some().then_some(60))
            .map(|seconds| Duration::from_secs(seconds.clamp(1, 86_400)));
        let key = serde_json::to_string(&(
            &config.command,
            &config.args,
            &config.env,
            &config.url,
            &config.headers,
            config.extra.get("cwd"),
            cwd,
            owner,
            timeout,
        ))?;
        let mut servers = self.0.lock().unwrap();
        servers.retain(|_, server| server.strong_count() > 0);
        if let Some(server) = servers.get(&key).and_then(Weak::upgrade) {
            return Ok(server);
        }
        let server = Arc::new(Server {
            endpoint,
            timeout,
            running: Default::default(),
            observed: Default::default(),
            route: Default::default(),
        });
        servers.insert(key, Arc::downgrade(&server));
        Ok(server)
    }
}

impl Endpoint {
    fn parse(config: &McpServer, cwd: &Path, owner: Option<&str>) -> io::Result<Self> {
        match (&config.command, &config.url) {
            (Some(command), None) if !command.trim().is_empty() => {
                let mut env = config.env.clone().unwrap_or_default();
                if let Some(owner) = owner {
                    env.insert("FILO_BROWSER_OWNER".into(), owner.into());
                }
                let cwd = match config.extra.get("cwd") {
                    Some(value) => cwd
                        .join(
                            value
                                .as_str()
                                .ok_or_else(|| io::Error::other("MCP cwd must be a path"))?,
                        )
                        .canonicalize()?,
                    None => cwd.to_owned(),
                };
                Ok(Self::Stdio {
                    command: command.clone(),
                    args: config.args.clone().unwrap_or_default(),
                    env,
                    cwd,
                })
            }
            (None, Some(value)) => {
                let url =
                    Url::parse(value).map_err(|_| io::Error::other("Invalid MCP endpoint URL"))?;
                if !matches!(url.scheme(), "http" | "https")
                    || url.host().is_none()
                    || !url.username().is_empty()
                    || url.password().is_some()
                    || url.fragment().is_some()
                {
                    return Err(io::Error::other("Invalid MCP endpoint URL"));
                }
                let mut headers = HashMap::new();
                for (name, value) in config.headers.iter().flatten() {
                    let name = HeaderName::from_bytes(name.as_bytes())
                        .map_err(|_| io::Error::other("Invalid MCP header name"))?;
                    if matches!(
                        name.as_str(),
                        "accept"
                            | "connection"
                            | "content-length"
                            | "content-type"
                            | "host"
                            | "last-event-id"
                            | "mcp-session-id"
                            | "transfer-encoding"
                    ) {
                        return Err(io::Error::other("MCP header is managed by the transport"));
                    }
                    let mut value = HeaderValue::from_str(value)
                        .map_err(|_| io::Error::other("Invalid MCP header value"))?;
                    value.set_sensitive(true);
                    headers.insert(name, value);
                }
                if url.scheme() == "http" && !headers.is_empty() && !is_loopback(&url) {
                    return Err(io::Error::other(
                        "MCP request headers require HTTPS or loopback",
                    ));
                }
                Ok(Self::Http { url, headers })
            }
            _ => Err(io::Error::other(
                "MCP server requires exactly one of command or URL",
            )),
        }
    }

    async fn connect(
        &self,
        handler: InputHandler,
    ) -> Result<RunningService<RoleClient, InputHandler>, McpConnection> {
        let result = match self {
            Self::Stdio {
                command,
                args,
                env,
                cwd,
            } => {
                let mut command = Command::new(command);
                command.args(args).envs(env).current_dir(cwd);
                let (transport, _) = TokioChildProcess::builder(command)
                    .stderr(Stdio::null())
                    .spawn()
                    .map_err(|_| McpConnection::Unavailable)?;
                handler.serve(transport).await
            }
            Self::Http { url, headers } => {
                let builder = Client::builder()
                    .redirect(reqwest::redirect::Policy::none())
                    .retry(reqwest::retry::never())
                    .connect_timeout(Duration::from_secs(8));
                let builder = if is_loopback(url) {
                    builder.no_proxy()
                } else {
                    builder
                };
                let client = builder.build().map_err(|_| McpConnection::Unavailable)?;
                let config = StreamableHttpClientTransportConfig::with_uri(url.as_str())
                    .custom_headers(headers.clone())
                    .max_error_response_size(0)
                    .reinit_on_expired_session(false);
                handler
                    .serve(StreamableHttpClientTransport::with_client(client, config))
                    .await
            }
        };
        result.map_err(|error| {
            failed_connection(error.is_authorization_required() || error.auth_challenge().is_some())
        })
    }
}

fn is_loopback(url: &Url) -> bool {
    match url.host_str() {
        Some("localhost") => true,
        Some(host) => host
            .trim_matches(['[', ']'])
            .parse::<std::net::IpAddr>()
            .is_ok_and(|ip| ip.is_loopback()),
        None => false,
    }
}

fn failed_connection(authorization: bool) -> McpConnection {
    if authorization {
        McpConnection::AuthorizationRequired
    } else {
        McpConnection::Unavailable
    }
}

fn connection_error(connection: McpConnection) -> io::Error {
    io::Error::other(if connection == McpConnection::AuthorizationRequired {
        "MCP server requires authorization"
    } else {
        "MCP server is unavailable"
    })
}

impl Server {
    async fn service<'a>(
        &self,
        state: &'a mut Option<RunningService<RoleClient, InputHandler>>,
    ) -> Result<&'a RunningService<RoleClient, InputHandler>, McpConnection> {
        if state.as_ref().is_none_or(RunningService::is_closed) {
            *state = Some(
                self.endpoint
                    .connect(InputHandler(Arc::clone(&self.route)))
                    .await?,
            );
        }
        Ok(state.as_ref().expect("MCP client initialized"))
    }

    async fn list(&self) -> Vec<Tool> {
        if let Ok(mut state) = self.running.try_lock() {
            let retry = matches!(self.endpoint, Endpoint::Http { .. }) && state.is_some();
            self.refresh_observed(&mut state, retry).await;
        }
        self.observed.lock().unwrap().tools.clone()
    }

    async fn reconnect(&self, name: &str) -> io::Result<McpServerStatus> {
        let mut state = self
            .running
            .try_lock()
            .map_err(|_| io::Error::new(io::ErrorKind::WouldBlock, "MCP server is in use"))?;
        state.take();
        self.set_observed(Observed::default());
        self.refresh_observed(&mut state, false).await;
        Ok(self.status(name))
    }

    async fn refresh_observed(
        &self,
        state: &mut Option<RunningService<RoleClient, InputHandler>>,
        retry: bool,
    ) {
        let result = tokio::time::timeout(Duration::from_secs(8), async {
            let tools = self.discover(state).await;
            if retry && matches!(tools, Err(McpConnection::Unavailable)) {
                // Discovery can be retried after an expired session. Tool calls return their first outcome.
                state.take();
                self.discover(state).await
            } else {
                tools
            }
        })
        .await;
        self.set_observed(match result {
            Ok(Ok(observed)) => observed,
            failure => {
                state.take();
                Observed {
                    connection: failure
                        .ok()
                        .and_then(Result::err)
                        .unwrap_or(McpConnection::Unavailable),
                    ..Observed::default()
                }
            }
        });
    }

    async fn discover(
        &self,
        state: &mut Option<RunningService<RoleClient, InputHandler>>,
    ) -> Result<Observed, McpConnection> {
        let service = self.service(state).await?;
        let info = service.peer_info();
        let resources = info
            .as_ref()
            .is_some_and(|info| info.capabilities.resources.is_some());
        let tools = if resources
            && info
                .as_ref()
                .is_some_and(|info| info.capabilities.tools.is_none())
        {
            Vec::new()
        } else {
            service
                .peer()
                .list_all_tools_with_max_pages(16)
                .await
                .map_err(|error| {
                    failed_connection(
                        error.is_authorization_required() || error.auth_challenge().is_some(),
                    )
                })?
                .items
        };
        Ok(Observed {
            connection: McpConnection::Connected,
            tools,
            resources,
        })
    }

    fn set_observed(&self, observed: Observed) {
        *self.observed.lock().unwrap() = observed;
    }

    fn status(&self, name: &str) -> McpServerStatus {
        let observed = self.observed.lock().unwrap();
        McpServerStatus {
            name: name.to_owned(),
            connection: observed.connection,
            tool_count: observed.tools.len(),
        }
    }

    fn supports_resources(&self) -> bool {
        self.observed.lock().unwrap().resources
    }

    async fn request<T: Send, F: Future<Output = Result<T, ServiceError>> + Send>(
        &self,
        run: &ToolRun<'_>,
        read_only: bool,
        send: impl Fn(Peer<RoleClient>) -> F + Send,
    ) -> io::Result<T> {
        let mut signal = run.cancel.clone();
        let mut state = tokio::select! {
            biased;
            _ = abort::requested(&mut signal) => return Err(interrupted()),
            lock = self.running.lock() => lock,
        };
        let _route = RouteGuard(&self.route);
        *self.route.lock().unwrap() = Some(InputRoute {
            thread: run.turn.thread_id.clone(),
            connection: run.connection.clone(),
            cancel: run.cancel.clone(),
        });
        let result = tokio::select! {
            biased;
            _ = abort::requested(&mut signal) => {
                if matches!(self.endpoint, Endpoint::Stdio { .. }) {
                    state.take();
                    self.set_observed(Observed::default());
                }
                return Err(interrupted());
            }
            result = async {
                let operation = async {
                    let service = self.service(&mut state).await.map_err(RequestFailure::Connection)?;
                    let result = send(service.peer().clone()).await;
                    if read_only && matches!(self.endpoint, Endpoint::Http { .. })
                        && let Err(error) = &result
                        && let Some(reconnect) = read_retry(error)
                    {
                        if reconnect { state.take(); }
                        let service = self.service(&mut state).await.map_err(RequestFailure::Connection)?;
                        return send(service.peer().clone()).await.map_err(RequestFailure::Service);
                    }
                    result.map_err(RequestFailure::Service)
                };
                match self.timeout {
                    Some(timeout) => tokio::time::timeout(timeout, operation).await,
                    None => Ok(operation.await),
                }
            } => result,
        };
        let connection = match result {
            Ok(Ok(result)) => return Ok(result),
            Ok(Err(RequestFailure::Service(ServiceError::ListPaginationExceeded { .. }))) => {
                return Err(io::Error::other(
                    "MCP listing exceeded the page limit. Select a server and paginate with its cursor.",
                ));
            }
            Ok(Err(RequestFailure::Service(
                ServiceError::McpError(_) | ServiceError::UnexpectedResponse,
            ))) => {
                return Err(io::Error::other("MCP request failed"));
            }
            Ok(Err(RequestFailure::Connection(connection))) => connection,
            Ok(Err(RequestFailure::Service(error))) => failed_connection(
                error.is_authorization_required() || error.auth_challenge().is_some(),
            ),
            Err(_) => {
                return Err(io::Error::new(
                    io::ErrorKind::TimedOut,
                    "MCP request timed out",
                ));
            }
        };
        state.take();
        self.set_observed(Observed {
            connection,
            ..Observed::default()
        });
        Err(connection_error(connection))
    }
}

fn read_retry(error: &ServiceError) -> Option<bool> {
    let ServiceError::TransportSend(transport) = error else {
        return None;
    };
    let mut source: Option<&(dyn std::error::Error + 'static)> = Some(transport.error.as_ref());
    while let Some(error) = source {
        if let Some(error) = error.downcast_ref::<StreamableHttpError<reqwest::Error>>() {
            let status = match error {
                StreamableHttpError::SessionExpired => return Some(true),
                StreamableHttpError::HttpStatus(error) => Some(error.status),
                StreamableHttpError::Client(error) => error.status().map(|status| status.as_u16()),
                _ => None,
            };
            if matches!(status, Some(408 | 429 | 500 | 502..=599)) {
                return Some(false);
            }
        }
        source = error.source();
    }
    None
}

pub(super) struct DesktopState {
    pub snapshot_id: String,
    pub tree: Option<String>,
}

impl DesktopState {
    fn from_observation(state: &Value) -> Option<Self> {
        let snapshot_id = state["snapshot_id"]
            .as_str()
            .filter(|value| !value.is_empty() && value.len() <= 128)?;
        let tree = state["tree_diff"]
            .as_str()
            .or_else(|| state["tree_markdown"].as_str());
        Some(Self {
            snapshot_id: snapshot_id.into(),
            tree: tree.map(str::to_owned),
        })
    }
}

struct RouteGuard<'a>(&'a Mutex<Option<InputRoute>>);

impl Drop for RouteGuard<'_> {
    fn drop(&mut self) {
        self.0.lock().unwrap().take();
    }
}

fn interrupted() -> io::Error {
    io::Error::new(io::ErrorKind::Interrupted, "MCP call was cancelled")
}

#[derive(Clone)]
struct Binding {
    server: Arc<Server>,
    kind: ToolKind,
    exposure: Option<McpExposure>,
    tool_exposure: Arc<[McpExposureRule]>,
}

impl Binding {
    fn tool_exposure(&self, name: &str) -> Option<McpExposure> {
        self.tool_exposure
            .iter()
            .find(|rule| rule.pattern == name)
            .or_else(|| {
                self.tool_exposure
                    .iter()
                    .find(|rule| wildcard_matches(&rule.pattern, name))
            })
            .map(|rule| rule.exposure)
            .or(self.exposure)
    }
}

fn wildcard_matches(pattern: &str, name: &str) -> bool {
    let Some((prefix, rest)) = pattern.split_once('*') else {
        return false;
    };
    let Some(name) = name.strip_prefix(prefix) else {
        return false;
    };
    let Some((middle, suffix)) = rest.rsplit_once('*') else {
        return name.ends_with(rest);
    };
    let Some(mut name) = name.strip_suffix(suffix) else {
        return false;
    };
    for segment in middle.split('*') {
        let Some(position) = name.find(segment) else {
            return false;
        };
        name = &name[position + segment.len()..];
    }
    true
}

#[derive(Clone)]
pub(super) struct Remote {
    name: String,
    alias: String,
    schema: Value,
    description: Option<String>,
    exposure: Option<McpExposure>,
    binding: Binding,
}

impl Remote {
    fn definition(&self, name: String) -> ToolDefinition {
        ToolDefinition {
            name,
            description: self.description.clone(),
            parameters: self.schema.clone(),
        }
    }

    pub(super) fn public_name(&self) -> String {
        format!("mcp__{}__{}", self.alias, self.name)
    }

    pub(super) fn kind(&self) -> ToolKind {
        self.binding.kind.clone()
    }

    async fn invoke(
        self,
        args: Map<String, Value>,
        run: &ToolRun<'_>,
        scratch: &Path,
    ) -> io::Result<Output> {
        let desktop_state = run.parent_tool_call_id.is_some()
            && super::ptc::remote_kind(&self.public_name()) == Some(ToolKind::Computer);
        let server = &self.binding.server;
        let before = server.status(&self.alias).connection;
        let params = CallToolRequestParams::new(self.name.clone()).with_arguments(args);
        let result = server
            .request(run, false, |peer| {
                let params = params.clone();
                async move { peer.call_tool(params).await }
            })
            .await;
        publish_status(server, &self.alias, before, run).await?;
        let result = result?;
        let mut output = Output::text(String::new());
        for block in &result.content {
            match block {
                ContentBlock::Text(text) => resources::append_text(&mut output, &text.text),
                ContentBlock::Image(image) => output.extra.push(json!({
                    "type":"image","mimeType":image.mime_type,"data":image.data,
                })),
                ContentBlock::Resource(item) => {
                    resources::append_resource(&mut output, &item.resource, false, scratch)?;
                }
                ContentBlock::ResourceLink(item)
                    if self.binding.exposure != Some(McpExposure::Hidden)
                        && server.supports_resources()
                        && !resources::is_app_resource(&item.uri, item.mime_type.as_deref()) =>
                {
                    resources::append_text(
                        &mut output,
                        &format!(
                            "MCP resource {}: {}. Read it with read_mcp_resource (server: {}, uri: {}).",
                            item.name,
                            item.description.as_deref().unwrap_or(&item.uri),
                            self.alias,
                            item.uri,
                        ),
                    );
                }
                _ => {}
            }
        }
        if output.text.is_empty()
            && let Some(structured) = &result.structured_content
        {
            output.text = structured.to_string();
        }
        if desktop_state && let Some(state) = &result.structured_content {
            let state = if self.name == "run_steps" {
                &state["observation"]
            } else {
                state
            };
            output.desktop_state = DesktopState::from_observation(state);
        }
        output.is_error = result.is_error.unwrap_or(false);
        if run.parent_tool_call_id.is_some() && self.kind() == ToolKind::Other {
            let mut data = json!({"content":result.content, "isError":output.is_error});
            if let Some(structured) = result.structured_content {
                data["structuredContent"] = structured;
            }
            if let Some(content) = data["content"].as_array_mut() {
                for block in content {
                    if let Some(fields) = block.as_object_mut() {
                        fields.remove("_meta");
                        if let Some(resource) =
                            fields.get_mut("resource").and_then(Value::as_object_mut)
                        {
                            resource.remove("_meta");
                        }
                    }
                }
            }
            output.script_data = Some(data);
        }
        resources::limit_text(output, scratch)
    }
}

async fn publish_status(
    server: &Server,
    alias: &str,
    before: McpConnection,
    run: &ToolRun<'_>,
) -> io::Result<()> {
    let status = server.status(alias);
    if status.connection != before {
        run.connection
            .notify(&NotificationBody::McpStatus(McpStatus {
                turn: run.turn.clone(),
                servers: vec![status],
            }))
            .await?;
    }
    Ok(())
}

pub(super) enum Invocation {
    Tool(Remote, Map<String, Value>),
    Resource(resources::ResourceCall),
}

impl Invocation {
    pub(super) fn kind(&self) -> ToolKind {
        match self {
            Self::Tool(tool, _) => tool.kind(),
            Self::Resource(_) => ToolKind::Other,
        }
    }

    pub(super) fn permission_call(&self, id: String) -> filo_llm::ToolCall {
        let (name, arguments) = match self {
            Self::Tool(tool, args) => (tool.public_name(), args.clone()),
            Self::Resource(call) => (call.name.clone(), call.args.clone()),
        };
        filo_llm::ToolCall {
            id,
            name,
            arguments,
        }
    }

    pub(super) async fn invoke(self, run: &ToolRun<'_>, scratch: &Path) -> io::Result<Output> {
        match self {
            Self::Tool(tool, args) => tool.invoke(args, run, scratch).await,
            Self::Resource(call) => call.invoke(run, scratch).await,
        }
    }
}

#[derive(Clone, Default)]
pub(super) struct McpTools {
    servers: BTreeMap<String, Binding>,
    live: BTreeMap<String, Remote>,
    frozen: Option<Plan>,
    specs: Option<Arc<BTreeMap<String, McpServer>>>,
}

#[derive(Clone)]
struct Plan {
    tools: Vec<ToolDefinition>,
    directory: String,
    visible: HashSet<String>,
    known: BTreeMap<String, ToolDefinition>,
    browser_page: bool,
    desktop: bool,
}

impl McpTools {
    pub(super) fn configure(
        &mut self,
        pool: &Pool,
        specs: BTreeMap<String, McpServer>,
        cwd: &Path,
        thread: &str,
    ) -> io::Result<()> {
        let mut servers = BTreeMap::new();
        for (alias, config) in &specs {
            if !valid_name(alias) {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidInput,
                    "Invalid MCP server name",
                ));
            }
            let kind = classify(alias, config);
            let server = pool.attach(config, cwd, thread, &kind)?;
            servers.insert(
                alias.clone(),
                Binding {
                    server,
                    kind,
                    exposure: config.exposure,
                    tool_exposure: config.tool_exposure.clone().unwrap_or_default().into(),
                },
            );
        }
        self.live.retain(|_, tool| {
            servers.get(&tool.alias).is_some_and(|binding| {
                Arc::ptr_eq(&tool.binding.server, &binding.server)
                    && tool.exposure == binding.tool_exposure(&tool.name)
            })
        });
        self.servers = servers;
        self.specs = Some(Arc::new(specs));
        Ok(())
    }

    pub(super) fn specs(&self) -> Option<&BTreeMap<String, McpServer>> {
        self.specs.as_deref()
    }

    pub(super) async fn reconnect(&self, name: &str) -> io::Result<McpServerStatus> {
        let binding = self.servers.get(name).ok_or_else(|| {
            io::Error::new(
                io::ErrorKind::NotFound,
                "MCP server is not enabled on this thread",
            )
        })?;
        binding.server.reconnect(name).await
    }

    pub(super) fn status(&self) -> Vec<McpServerStatus> {
        self.servers
            .iter()
            .map(|(name, binding)| binding.server.status(name))
            .collect()
    }

    fn resource_servers(&self) -> impl Iterator<Item = (&str, &Binding)> {
        self.servers
            .iter()
            .filter(|(_, binding)| {
                binding.exposure != Some(McpExposure::Hidden) && binding.server.supports_resources()
            })
            .map(|(alias, binding)| (alias.as_str(), binding))
    }

    fn catalog(&self) -> Vec<(ToolDefinition, Option<McpExposure>)> {
        let mut tools: Vec<_> = self
            .live
            .iter()
            .map(|(name, tool)| (tool.definition(name.clone()), tool.exposure))
            .collect();
        // Prefer an explicit direct resource declaration, then the default automatic policy.
        let resource_rank = self
            .resource_servers()
            .map(|(_, binding)| match binding.exposure {
                Some(McpExposure::Direct) => 0,
                None => 1,
                _ => 2,
            })
            .min();
        if let Some(rank) = resource_rank {
            let exposure = [Some(McpExposure::Direct), None, Some(McpExposure::Deferred)][rank];
            tools.extend(
                resources::definitions()
                    .into_iter()
                    .map(|tool| (tool, exposure)),
            );
        }
        tools
    }

    pub(super) async fn refresh(&mut self, window: u64, replan: bool) {
        if self.specs.is_none() {
            return;
        }
        let results =
            futures_util::future::join_all(self.servers.iter().map(
                |(alias, binding)| async move { (alias, binding, binding.server.list().await) },
            ))
            .await;
        self.live.clear();
        for (alias, binding, tools) in results {
            for tool in tools {
                let name = format!("mcp__{alias}__{}", tool.name);
                let exposure = binding.tool_exposure(&tool.name);
                if !valid_name(&name) || exposure == Some(McpExposure::Hidden) {
                    continue;
                }
                self.live.insert(
                    name,
                    Remote {
                        name: tool.name.into_owned(),
                        alias: alias.clone(),
                        schema: Value::Object((*tool.input_schema).clone()),
                        description: tool.description.map(|text| text.into_owned()),
                        exposure,
                        binding: binding.clone(),
                    },
                );
            }
        }
        if self.frozen.is_none() || replan {
            self.frozen = Some(self.plan(window));
        }
    }

    fn plan(&self, window: u64) -> Plan {
        let budget = (window.saturating_mul(15) / 100).min(27_500) as usize;
        let catalog = self.catalog();
        let mut direct: Vec<_> = catalog
            .iter()
            .filter(|(_, exposure)| matches!(exposure, None | Some(McpExposure::Direct)))
            .collect();
        if !fits_declarations(&direct, budget) {
            direct.retain(|(_, exposure)| *exposure == Some(McpExposure::Direct));
            if !fits_declarations(&direct, budget) {
                direct.clear();
            }
        }
        let mut tools = utilities();
        let visible: HashSet<_> = direct.iter().map(|(tool, _)| tool.name.clone()).collect();
        tools.extend(direct.into_iter().map(|(tool, _)| tool.clone()));
        let mut directory = String::new();
        if visible.len() < catalog.len() {
            let limit = budget.min(2000) * 4;
            if catalog.iter().any(|(tool, _)| {
                RESOURCE_TOOLS.contains(&tool.name.as_str()) && !visible.contains(&tool.name)
            }) {
                let line = "MCP resources and templates are available through tool_search.\n";
                if line.len() <= limit {
                    directory.push_str(line);
                }
            }
            for alias in self.servers.keys() {
                let names: Vec<_> = self
                    .live
                    .iter()
                    .filter(|(name, tool)| &tool.alias == alias && !visible.contains(*name))
                    .map(|(_, tool)| tool.name.as_str())
                    .collect();
                if names.is_empty() {
                    continue;
                }
                let line = format!("{alias}: {}\n", names.join(", "));
                if directory.len() + line.len() <= limit {
                    directory.push_str(&line);
                } else {
                    let header = format!("{alias}: {} tools. Search by task.\n", names.len());
                    if directory.len() + header.len() <= limit {
                        directory.push_str(&header);
                    }
                }
            }
        }
        let available = |names: [&str; 2], kind| {
            names
                .iter()
                .all(|name| self.live.get(*name).is_some_and(|tool| tool.kind() == kind))
        };
        let browser_page = available(
            [super::ptc::BROWSER_OPEN, super::ptc::BROWSER_LOCATOR],
            ToolKind::Browser,
        );
        // The bundled Cua server's tools disappear while the setting is off.
        // Keep the script API stable for threads that already have the service configured.
        let desktop = self
            .servers
            .get("filo_cua")
            .is_some_and(|server| server.kind == ToolKind::Computer);
        Plan {
            tools,
            directory,
            visible,
            known: catalog
                .into_iter()
                .map(|(tool, _)| (tool.name.clone(), tool))
                .collect(),
            browser_page,
            desktop,
        }
    }

    pub(super) fn definitions(&self) -> &[ToolDefinition] {
        self.frozen
            .as_ref()
            .map_or(&[], |plan| plan.tools.as_slice())
    }

    pub(super) fn prompt(&self) -> Option<&str> {
        self.frozen
            .as_ref()
            .map(|plan| plan.directory.as_str())
            .filter(|text| !text.is_empty())
    }

    pub(super) fn notice(&self) -> Option<String> {
        let plan = self.frozen.as_ref()?;
        let has_resources = self.resource_servers().next().is_some();
        let resource_changes = RESOURCE_TOOLS
            .iter()
            .filter(|name| plan.known.contains_key(**name) != has_resources)
            .count();
        let new = self
            .live
            .keys()
            .filter(|name| !plan.known.contains_key(*name))
            .count()
            + if has_resources { resource_changes } else { 0 };
        let removed = plan
            .known
            .keys()
            .filter(|name| {
                !RESOURCE_TOOLS.contains(&name.as_str()) && !self.live.contains_key(*name)
            })
            .count()
            + if has_resources { 0 } else { resource_changes };
        let updated = self
            .live
            .iter()
            .filter(|(name, tool)| {
                plan.known.get(*name).is_some_and(|saved| {
                    saved.parameters != tool.schema || saved.description != tool.description
                })
            })
            .count();
        (new + removed + updated > 0).then(|| format!(
            "MCP tools changed: {new} added, {removed} removed, {updated} updated. Use tool_search for the current catalog."
        ))
    }

    pub(super) fn handles(&self, name: &str) -> bool {
        self.frozen
            .as_ref()
            .is_some_and(|plan| name == SEARCH || name == INVOKE || plan.visible.contains(name))
    }

    pub(super) fn search_name(name: &str) -> bool {
        name == SEARCH
    }

    pub(super) fn browser_page(&self) -> bool {
        self.frozen.as_ref().is_some_and(|plan| plan.browser_page)
    }

    pub(super) fn desktop(&self) -> bool {
        self.frozen.as_ref().is_some_and(|plan| plan.desktop)
    }

    pub(super) fn script_api(&self) -> bool {
        self.frozen.is_some()
    }

    pub(super) fn script_allows(&self, name: &str) -> bool {
        self.script_api() && (name == INVOKE || RESOURCE_TOOLS.contains(&name))
    }

    pub(super) fn kind_for(&self, call: &filo_llm::ToolCall) -> Option<ToolKind> {
        let name = if call.name == INVOKE {
            call.arguments.get("name").and_then(Value::as_str)?
        } else {
            &call.name
        };
        if RESOURCE_TOOLS.contains(&name) {
            Some(ToolKind::Other)
        } else {
            self.live.get(name).map(Remote::kind)
        }
    }

    pub(super) fn search(&self, args: &Map<String, Value>) -> io::Result<Output> {
        let query = args
            .get("query")
            .and_then(Value::as_str)
            .filter(|text| !text.trim().is_empty())
            .ok_or_else(|| io::Error::other("A search query is required"))?;
        let terms: BTreeSet<_> = tokens(query).into_iter().collect();
        let catalog = self.catalog();
        let docs: Vec<_> = catalog
            .iter()
            .map(|(tool, _)| {
                let mut words = tokens(&tool.name);
                if let Some(remote) = self.live.get(&tool.name) {
                    words.extend(tokens(&remote.name));
                }
                let name_words = words.clone();
                words.extend(name_words);
                words.extend(tokens(tool.description.as_deref().unwrap_or_default()));
                words.extend(tokens(&tool.parameters.to_string()));
                (&tool.name, tool, words)
            })
            .collect();
        let average = docs.iter().map(|(_, _, words)| words.len()).sum::<usize>() as f64
            / docs.len().max(1) as f64;
        let idf: Vec<_> = terms
            .iter()
            .map(|term| {
                let documents = docs
                    .iter()
                    .filter(|(_, _, words)| words.contains(term))
                    .count() as f64;
                (
                    term,
                    (1.0 + (docs.len() as f64 - documents + 0.5) / (documents + 0.5)).ln(),
                )
            })
            .collect();
        let mut ranked: Vec<_> = docs
            .iter()
            .filter_map(|(name, tool, words)| {
                let score = idf
                    .iter()
                    .map(|(term, weight)| {
                        let frequency = words.iter().filter(|word| *word == *term).count() as f64;
                        weight * frequency * 2.2
                            / (frequency
                                + 1.2 * (0.25 + 0.75 * words.len() as f64 / average.max(1.0)))
                    })
                    .sum::<f64>();
                (score > 0.0).then_some((score, name, tool))
            })
            .collect();
        ranked.sort_by(|a, b| b.0.total_cmp(&a.0).then(a.1.cmp(b.1)));
        let found: Vec<_> = ranked
            .into_iter()
            .take(6)
            .map(|(_, _, tool)| *tool)
            .collect();
        Ok(Output::text(serde_json::to_string(&found)?))
    }

    pub(super) fn resolve(&self, name: &str, args: Map<String, Value>) -> io::Result<Invocation> {
        #[derive(Deserialize)]
        #[serde(deny_unknown_fields)]
        struct InvokeArgs {
            name: String,
            arguments: Map<String, Value>,
        }
        let (name, args) = if name == INVOKE {
            let invocation: InvokeArgs = serde_json::from_value(Value::Object(args))?;
            (invocation.name, invocation.arguments)
        } else {
            (name.into(), args)
        };
        if RESOURCE_TOOLS.contains(&name.as_str()) {
            return resources::ResourceCall::prepare(self, name, args).map(Invocation::Resource);
        }
        let tool = self
            .live
            .get(&name)
            .ok_or_else(|| io::Error::other("This MCP tool is unavailable"))?;
        let validator = jsonschema::validator_for(&tool.schema)
            .map_err(|_| io::Error::other("Invalid MCP tool schema"))?;
        let mut args = Value::Object(args);
        if !validator.is_valid(&args) {
            repair(&mut args, &tool.schema);
            if !validator.is_valid(&args) {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidInput,
                    "MCP arguments do not match the schema",
                ));
            }
        }
        Ok(Invocation::Tool(
            tool.clone(),
            args.as_object()
                .ok_or_else(|| {
                    io::Error::new(
                        io::ErrorKind::InvalidInput,
                        "MCP tool input must be an object",
                    )
                })?
                .clone(),
        ))
    }
}

fn fits_declarations(tools: &[&(ToolDefinition, Option<McpExposure>)], budget: usize) -> bool {
    tools.len() <= 64
        && tools
            .iter()
            .map(|(tool, _)| {
                (tool.name.len()
                    + tool.description.as_deref().map_or(0, str::len)
                    + tool.parameters.to_string().len())
                .div_ceil(4)
            })
            .sum::<usize>()
            <= budget
}

fn utilities() -> Vec<ToolDefinition> {
    vec![
        ToolDefinition {
            name: SEARCH.into(),
            description: Some("Find current MCP tools and their parameter schemas.".into()),
            parameters: json!({"type":"object","properties":{"query":{"type":"string"}},"required":["query"]}),
        },
        ToolDefinition {
            name: INVOKE.into(),
            description: Some("Invoke a tool listed by tool_search.".into()),
            parameters: json!({"type":"object","properties":{"name":{"type":"string"},"arguments":{"type":"object"}},
                "required":["name","arguments"]}),
        },
    ]
}

fn valid_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 64
        && name
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-'))
}

fn classify(alias: &str, config: &McpServer) -> ToolKind {
    if config.url.is_some() {
        return ToolKind::Other;
    }
    if let Some(kind) = config.extra.get("kind").and_then(Value::as_str) {
        return match kind {
            "browser" => ToolKind::Browser,
            "computer" => ToolKind::Computer,
            _ => ToolKind::Other,
        };
    }
    let alias = alias.to_ascii_lowercase();
    if alias.contains("browser") {
        ToolKind::Browser
    } else if alias.contains("computer") || alias.contains("desktop") || alias.contains("cua") {
        ToolKind::Computer
    } else {
        ToolKind::Other
    }
}

fn tokens(text: &str) -> Vec<String> {
    text.split(|ch: char| !ch.is_alphanumeric())
        .filter(|word| !word.is_empty())
        .map(str::to_lowercase)
        .collect()
}

fn repair(value: &mut Value, schema: &Value) {
    match schema["type"].as_str() {
        Some("integer" | "number") if value.is_string() => {
            let raw = value.as_str().unwrap_or_default();
            if let Ok(Value::Number(number)) = serde_json::from_str(raw)
                && (number.is_i64()
                    || number.is_u64()
                    || (schema["type"] == "number" && number.to_string() == raw))
            {
                *value = Value::Number(number);
            }
        }
        Some("array") => {
            if let Some(object) = value.as_object()
                && object.len() == 1
                && let Some(array) = object.values().next().filter(|value| value.is_array())
            {
                *value = array.clone();
            }
            if let Some(array) = value.as_array_mut() {
                for item in array {
                    repair(item, &schema["items"]);
                }
            }
        }
        Some("object") => {
            if let Some(object) = value.as_object_mut() {
                for (key, value) in object {
                    repair(value, &schema["properties"][key]);
                }
            }
        }
        _ => (),
    }
}
