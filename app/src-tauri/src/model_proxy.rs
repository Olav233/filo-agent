//! Loopback model transport. Upstream credentials never enter the core catalog.

mod bedrock;
#[cfg(test)]
mod bedrock_tests;
#[allow(
    dead_code,
    reason = "Login endpoints are installed by the desktop preview"
)]
pub(crate) mod device;
mod presets;
#[allow(
    dead_code,
    reason = "Quota commands are installed in the preview binary"
)]
mod quota;
mod vertex;
#[cfg(test)]
mod vertex_tests;

use std::{
    collections::HashMap,
    convert::Infallible,
    io,
    net::SocketAddr,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

use futures_util::StreamExt;
use http_body_util::{BodyExt, Full, Limited, StreamBody, combinators::UnsyncBoxBody};
use hyper::{
    Method, Request, Response, StatusCode,
    body::{Bytes, Frame, Incoming},
    header::{ACCEPT, AUTHORIZATION, CONTENT_TYPE, HeaderValue, RETRY_AFTER},
    server::conn::http1,
    service::service_fn,
};
use hyper_util::rt::TokioIo;
use reqwest::{Client, Url, redirect::Policy};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use subtle::ConstantTimeEq;
use tokio::{
    net::TcpListener,
    sync::{OwnedSemaphorePermit, Semaphore},
    task::{JoinHandle, JoinSet},
    time::sleep,
};

use crate::chatgpt_auth::{PlanAccess, PlanSession, RESOURCE, plan_request};

const BODY_LIMIT: usize = 64 * 1024 * 1024;
const WEB_SEARCH_PATH: &str = "/__filo_exa";
const WEB_SEARCH_REQUEST_LIMIT: usize = 16 * 1024;
const WEB_SEARCH_RESPONSE_LIMIT: usize = 512 * 1024;
type Body = UnsyncBoxBody<Bytes, reqwest::Error>;

pub(crate) struct ModelProxy {
    endpoint: SocketAddr,
    token: String,
    state: Arc<State>,
    task: JoinHandle<()>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ProviderInput {
    id: String,
    api: Api,
    base_url: String,
    #[serde(default)]
    key: String,
    models: Vec<Value>,
    limit: Option<usize>,
    #[serde(skip)]
    share_origin_budget: bool,
    #[serde(skip)]
    owner: Option<String>,
    #[serde(skip)]
    plan: Option<Arc<PlanSession>>,
    #[serde(skip)]
    device: Option<Arc<device::Session>>,
}

impl ProviderInput {
    #[allow(dead_code, reason = "Used by the dispatch-preview binary")]
    pub(crate) fn preview(
        id: String,
        api: Api,
        base_url: String,
        key: String,
        models: Vec<Value>,
    ) -> Self {
        Self {
            id,
            api,
            base_url,
            key,
            models,
            limit: None,
            share_origin_budget: true,
            owner: None,
            plan: None,
            device: None,
        }
    }

    #[allow(dead_code, reason = "Used by the desktop preview binary")]
    pub(crate) fn with_device(mut self, session: device::Session) -> Self {
        self.device = Some(Arc::new(session));
        self
    }

    #[allow(dead_code, reason = "Used by the desktop preview binary")]
    pub(crate) fn owned_by(mut self, provider: String) -> Self {
        self.owner = Some(provider);
        self
    }
}

#[derive(Clone, Copy, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub(crate) enum Api {
    OpenaiCompletions,
    OpenaiResponses,
    AnthropicMessages,
    GoogleGenerativeAi,
    GoogleVertex,
    BedrockConverseStream,
    MistralConversations,
    PiMessages,
    AzureOpenaiResponses,
    AzureOpenaiCompletions,
}

enum CloudAuth {
    Device(Arc<device::Session>),
    Static,
    Vertex(Box<vertex::Account>),
    Aws(bedrock::Credentials),
}

impl Api {
    fn cloud_auth(self, base: &Url, raw: &str) -> Result<CloudAuth, &'static str> {
        if !raw.trim_start().starts_with('{') {
            return Ok(CloudAuth::Static);
        }
        match self {
            Self::GoogleVertex if vertex::official(base) => {
                Ok(CloudAuth::Vertex(Box::new(vertex::Account::parse(raw)?)))
            }
            Self::BedrockConverseStream => {
                Ok(CloudAuth::Aws(bedrock::Credentials::parse(base, raw)?))
            }
            _ => Err("云服务凭据仅可用于相应的官方 HTTPS 地址。"),
        }
    }

    #[allow(dead_code, reason = "Used by desktop settings")]
    pub(crate) fn validate_key(self, base: &str, key: &str) -> Result<(), String> {
        let url = Url::parse(base).map_err(|_| "API 地址无效。")?;
        if !matches!(self.cloud_auth(&url, key)?, CloudAuth::Static) {
            return Ok(());
        }
        if key.len() > 4096 || key.bytes().any(|byte| !(0x21..=0x7e).contains(&byte)) {
            return Err("API Key 包含无效字符。".into());
        }
        Ok(())
    }

    fn header(self, target: &Url, key: &str, auth: &CloudAuth) -> io::Result<HeaderValue> {
        let mut header = if !matches!(auth, CloudAuth::Static) {
            HeaderValue::from_static("")
        } else if key.is_empty() || self.credential_header(target) != "authorization" {
            HeaderValue::from_str(key)
                .map_err(|_| io::Error::other("Invalid provider credential"))?
        } else {
            HeaderValue::from_str(&format!("Bearer {key}"))
                .map_err(|_| io::Error::other("Invalid provider credential"))?
        };
        header.set_sensitive(true);
        Ok(header)
    }

    fn credential_header(self, target: &Url) -> &'static str {
        if copilot_endpoint(target) {
            return "authorization";
        }
        match self {
            Self::AnthropicMessages => "x-api-key",
            Self::GoogleGenerativeAi => "x-goog-api-key",
            Self::AzureOpenaiResponses | Self::AzureOpenaiCompletions => "api-key",
            _ => "authorization",
        }
    }

    fn suffix(self) -> &'static str {
        match self {
            Self::OpenaiCompletions | Self::AzureOpenaiCompletions | Self::MistralConversations => {
                "/chat/completions"
            }
            Self::OpenaiResponses | Self::AzureOpenaiResponses => "/responses",
            Self::AnthropicMessages | Self::PiMessages => "/messages",
            Self::GoogleGenerativeAi | Self::GoogleVertex => "/generate",
            Self::BedrockConverseStream => "/converse-stream",
        }
    }

    fn name(self) -> &'static str {
        match self {
            Self::OpenaiCompletions | Self::AzureOpenaiCompletions => "openai-completions",
            Self::OpenaiResponses | Self::AzureOpenaiResponses => "openai-responses",
            Self::AnthropicMessages => "anthropic-messages",
            Self::GoogleGenerativeAi => "google-generative-ai",
            Self::GoogleVertex => "google-vertex",
            Self::BedrockConverseStream => "bedrock-converse-stream",
            Self::MistralConversations => "mistral-conversations",
            Self::PiMessages => "pi-messages",
        }
    }
}

pub(crate) struct Route {
    alternates: Vec<Route>,
    quota: quota::Quota,
    cloud_auth: CloudAuth,
    target: Url,
    api: Api,
    models: Vec<Value>,
    key: HeaderValue,
    slots: Arc<Semaphore>,
    pause: Arc<Mutex<Option<Instant>>>,
    share_origin_budget: bool,
    owner: Option<String>,
    plan: Option<Arc<PlanSession>>,
}

struct State {
    quota_changed: tokio::sync::watch::Sender<()>,
    routes: Mutex<HashMap<String, Arc<Route>>>,
    authorization: HeaderValue,
    client: Client,
    web_search: Mutex<Option<WebSearchRoute>>,
    web_search_origin: String,
}

#[allow(dead_code, reason = "Configured by the desktop preview binary")]
pub(crate) struct WebSearchRoute {
    token: String,
    authorization: HeaderValue,
    key: HeaderValue,
}

impl WebSearchRoute {
    #[allow(dead_code, reason = "Configured by the desktop preview binary")]
    pub(crate) fn new(key: &str) -> Result<Self, String> {
        if key.is_empty()
            || key.len() > 4096
            || key.bytes().any(|byte| !(0x21..=0x7e).contains(&byte))
        {
            return Err("Exa API key 包含无效字符。".into());
        }
        let mut key = HeaderValue::from_str(key).map_err(|_| "Exa API key 格式无效。")?;
        key.set_sensitive(true);
        let token = uuid::Uuid::new_v4().to_string();
        let mut authorization =
            HeaderValue::from_str(&format!("Bearer {token}")).expect("Valid UUID");
        authorization.set_sensitive(true);
        Ok(Self {
            token,
            authorization,
            key,
        })
    }
}

impl ModelProxy {
    pub(crate) async fn start(inputs: Vec<ProviderInput>) -> io::Result<Self> {
        Self::listen(inputs, "https://api.exa.ai".into()).await
    }

    async fn listen(inputs: Vec<ProviderInput>, web_search_origin: String) -> io::Result<Self> {
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let endpoint = listener.local_addr()?;
        let token = uuid::Uuid::new_v4().to_string();
        let client = Client::builder()
            .no_proxy()
            .redirect(Policy::none())
            .connect_timeout(Duration::from_secs(10))
            .read_timeout(Duration::from_secs(120))
            .build()
            .map_err(io::Error::other)?;
        let mut authorization =
            HeaderValue::from_str(&format!("Bearer {token}")).map_err(io::Error::other)?;
        authorization.set_sensitive(true);
        let state = Arc::new(State {
            quota_changed: tokio::sync::watch::channel(()).0,
            routes: Mutex::new(HashMap::new()),
            authorization,
            client,
            web_search: Mutex::new(None),
            web_search_origin,
        });
        let shared_state = Arc::clone(&state);
        let task = tokio::spawn(async move {
            let mut sockets = JoinSet::new();
            loop {
                tokio::select! {
                    stream = listener.accept() => {
                        let Ok((socket,_)) = stream else {break;};
                        let state = Arc::clone(&shared_state);
                        sockets.spawn(async move {
                            let handler = service_fn(move |request| {
                                let state = Arc::clone(&state);
                                async move { Ok::<_,Infallible>(route(state,request).await) }
                            });
                            let _ = http1::Builder::new().serve_connection(TokioIo::new(socket),handler).await;
                        });
                    }
                    _ = sockets.join_next(), if !sockets.is_empty() => (),
                }
            }
        });
        let proxy = Self {
            endpoint,
            token,
            state,
            task,
        };
        for input in inputs {
            proxy.add(input)?;
        }
        Ok(proxy)
    }

    #[allow(dead_code, reason = "Configured by the desktop preview binary")]
    pub(crate) fn replace_web_search(
        &self,
        route: Option<WebSearchRoute>,
    ) -> Option<WebSearchRoute> {
        std::mem::replace(&mut *self.state.web_search.lock().unwrap(), route)
    }

    #[allow(dead_code, reason = "Configured by the desktop preview binary")]
    pub(crate) fn web_search_config(&self) -> Value {
        self.state.web_search.lock().unwrap().as_ref().map_or(Value::Null, |route| {
            json!({"baseUrl":format!("http://{}{WEB_SEARCH_PATH}", self.endpoint), "token":route.token})
        })
    }

    pub(crate) fn add(&self, input: ProviderInput) -> io::Result<()> {
        self.register(input, false).map(|_| ())
    }

    #[allow(dead_code, reason = "Installed by the desktop preview binary")]
    pub(crate) fn update_plan(
        &self,
        id: String,
        models: Vec<Value>,
        session: Arc<PlanSession>,
    ) -> io::Result<Option<Arc<Route>>> {
        self.register(
            ProviderInput {
                id,
                api: Api::OpenaiResponses,
                base_url: RESOURCE.into(),
                key: String::new(),
                models,
                limit: None,
                share_origin_budget: true,
                owner: None,
                plan: Some(session),
                device: None,
            },
            true,
        )
    }

    fn register(&self, input: ProviderInput, replace: bool) -> io::Result<Option<Arc<Route>>> {
        let ProviderInput {
            id,
            api,
            base_url,
            key,
            models,
            limit,
            share_origin_budget,
            owner,
            plan,
            device,
        } = input;
        if id.is_empty()
            || !id
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
        {
            return Err(io::Error::other("Invalid provider identifier"));
        }
        let mut url =
            Url::parse(&base_url).map_err(|_| io::Error::other("Invalid provider URL"))?;
        if !matches!(url.scheme(), "https" | "http")
            || url.host().is_none()
            || !url.username().is_empty()
            || url.password().is_some()
            || url.query().is_some()
            || url.fragment().is_some()
        {
            return Err(io::Error::other("Invalid provider URL"));
        }
        let local = url.host_str().is_some_and(|host| {
            host == "localhost"
                || host == "[::1]"
                || host
                    .parse::<std::net::IpAddr>()
                    .is_ok_and(|addr| addr.is_loopback())
        });
        let limit = limit.unwrap_or(if local { 1 } else { 7 });
        if !(1..=1024).contains(&limit) {
            return Err(io::Error::other("Invalid provider request limit"));
        }
        url.path_segments_mut()
            .map_err(|_| io::Error::other("Invalid provider path"))?
            .pop_if_empty()
            .extend(api.suffix().trim_start_matches('/').split('/'));
        let mut cloud_auth = if let Some(session) = device {
            if !key.is_empty() || plan.is_some() || !session.matches(&base_url, api) {
                return Err(io::Error::other("Device grant route mismatch"));
            }
            CloudAuth::Device(session)
        } else {
            api.cloud_auth(&url, &key).map_err(io::Error::other)?
        };
        let header = api.header(&url, &key, &cloud_auth)?;
        let mut routes = self.state.routes.lock().unwrap();
        if !replace && routes.contains_key(&id) {
            return Err(io::Error::other("Duplicate provider identifier"));
        }
        if let CloudAuth::Device(session) = &mut cloud_auth
            && let Some(active) = routes.values().find_map(|route| match &route.cloud_auth {
                CloudAuth::Device(active) if active.same_account(session) => Some(active),
                _ => None,
            })
        {
            *session = Arc::clone(active);
        }
        let shared = routes.values().find(|route| {
            share_origin_budget
                && route.share_origin_budget
                && route.target.origin() == url.origin()
        });
        let (slots, pause) = shared
            .map(|route| (Arc::clone(&route.slots), Arc::clone(&route.pause)))
            .unwrap_or_else(|| (Arc::new(Semaphore::new(limit)), Arc::new(Mutex::new(None))));
        let mut route = Route {
            alternates: Vec::new(),
            quota: quota::Quota::default(),
            cloud_auth,
            target: url,
            api,
            models,
            key: header,
            slots,
            pause,
            share_origin_budget,
            owner,
            plan,
        };
        route.bind_formats(&base_url, &key)?;
        Ok(routes.insert(id, Arc::new(route)))
    }

    #[allow(dead_code, reason = "Used by the dispatch-preview binary")]
    pub(crate) fn remove(&self, id: &str) {
        self.state.routes.lock().unwrap().remove(id);
    }

    #[allow(dead_code, reason = "Used by the desktop preview binary")]
    pub(crate) fn take(&self, id: &str) -> Option<Arc<Route>> {
        self.state.routes.lock().unwrap().remove(id)
    }

    #[allow(dead_code, reason = "Used by the desktop preview binary")]
    pub(crate) fn restore(&self, id: &str, previous: Option<Arc<Route>>) {
        let mut routes = self.state.routes.lock().unwrap();
        if let Some(route) = previous {
            routes.insert(id.to_owned(), route);
        } else {
            routes.remove(id);
        }
    }

    #[allow(dead_code, reason = "Used by the desktop preview binary")]
    pub(crate) fn take_custom_routes(&self, provider: &str) -> Vec<(String, Arc<Route>)> {
        let mut removed = Vec::new();
        self.state.routes.lock().unwrap().retain(|id, route| {
            if route.plan.is_none() && route.owner.as_deref().unwrap_or(id) == provider {
                removed.push((id.clone(), Arc::clone(route)));
                false
            } else {
                true
            }
        });
        removed
    }

    #[allow(dead_code, reason = "Used by the desktop preview binary")]
    pub(crate) async fn test_custom_model(&self, id: &str, model: &str) -> Result<(), String> {
        let route = {
            let routes = self.state.routes.lock().unwrap();
            routes.get(id).filter(|route| route.plan.is_none()).cloned()
        }
        .ok_or("请先启用并保存此供应商。")?;
        let route = route.for_model(model);
        let entry = route
            .models
            .iter()
            .find(|entry| entry["id"] == model)
            .ok_or("请先启用并保存此模型。")?;
        let max_tokens = entry["maxTokens"].as_u64().unwrap_or(32).min(32);
        let draft = match route.api {
            Api::OpenaiCompletions | Api::AzureOpenaiCompletions | Api::MistralConversations => {
                json!({
                    "model":model,"messages":[{"role":"user","content":"Reply OK."}],
                    "max_tokens":max_tokens,"stream":false,
                })
            }
            Api::OpenaiResponses | Api::AzureOpenaiResponses => json!({
                "model":model,"input":"Reply OK.","max_output_tokens":max_tokens,"stream":false,"store":false,
            }),
            Api::PiMessages => {
                json!({"model":model,"context":{"messages":[{"role":"user","content":"Reply OK.","timestamp":0}]},"options":{"maxTokens":max_tokens}})
            }
            Api::BedrockConverseStream => {
                json!({"model":model,"messages":[{"role":"user","content":[{"text":"Reply OK."}]}],"inferenceConfig":{"maxTokens":max_tokens}})
            }
            Api::GoogleGenerativeAi | Api::GoogleVertex => json!({
                "model":model,"contents":[{"role":"user","parts":[{"text":"Reply OK."}]}],
                "generationConfig":{"maxOutputTokens":max_tokens},
            }),
            Api::AnthropicMessages => json!({
                "model":model,"messages":[{"role":"user","content":"Reply OK."}],
                "max_tokens":max_tokens,"stream":false,
            }),
        };
        let _ticket = tokio::time::timeout(Duration::from_secs(10), route.permit())
            .await
            .map_err(|_| "供应商当前繁忙，请稍后测试。")?;
        let request = route
            .upstream_request(
                &self.state.client,
                Bytes::from(draft.to_string()),
                if route.api == Api::PiMessages {
                    "text/event-stream"
                } else {
                    "application/json"
                },
            )?
            .timeout(Duration::from_secs(20));
        let (request, access) = route.authorize(&self.state.client, request).await?;
        let mut reply = request.send().await.map_err(|error| {
            if error.is_timeout() {
                "连接测试超时。"
            } else {
                "无法访问模型进行连接测试。"
            }
        })?;
        route.check_access(reply.status(), access.as_ref()).await;
        if !reply.status().is_success() {
            return Err(format!(
                "模型未通过连接测试（HTTP {}）。",
                reply.status().as_u16()
            ));
        }
        let mut bytes = Vec::new();
        while let Some(chunk) = reply.chunk().await.map_err(|_| "无法读取连接测试响应。")?
        {
            if bytes.len() + chunk.len() > 256 * 1024 {
                return Err("连接测试响应超出大小限制。".into());
            }
            bytes.extend_from_slice(&chunk);
        }
        if route.api == Api::PiMessages {
            return check_pi_probe(&bytes);
        }
        let result: Value =
            serde_json::from_slice(&bytes).map_err(|_| "测试返回了无法识别的模型响应。")?;
        let generated = match route.api {
            Api::OpenaiCompletions | Api::AzureOpenaiCompletions | Api::MistralConversations => {
                result["choices"].as_array()
            }
            Api::PiMessages => unreachable!(),
            Api::OpenaiResponses | Api::AzureOpenaiResponses => result["output"].as_array(),
            Api::AnthropicMessages => result["content"].as_array(),
            Api::BedrockConverseStream => result["output"]["message"]["content"].as_array(),
            Api::GoogleGenerativeAi | Api::GoogleVertex => result["candidates"].as_array(),
        };
        if result.get("error").is_some_and(|error| !error.is_null()) || generated.is_none() {
            return Err("测试返回了无法使用的模型响应。".into());
        }
        Ok(())
    }

    pub(crate) fn catalog(&self) -> Value {
        let providers: Vec<_> = self
            .state
            .routes
            .lock()
            .unwrap()
            .iter()
            .map(|(id, entry)| {
                json!({
                    "id":id,"api":entry.api.name(),
                    "baseUrl":format!("http://{}/providers/{}",self.endpoint,id),
                    "token":self.token,"headers":{},"models":entry.models.iter().map(|model|{
                        let mut public=model.clone();
                        if let Some(object)=public.as_object_mut(){object.remove("deployment");}
                        public
                    }).collect::<Vec<_>>(),
                })
            })
            .collect();
        json!({"providers":providers})
    }
}

fn check_pi_probe(data: &[u8]) -> Result<(), String> {
    let invalid = "测试未收到完整的 Radius 回复。";
    for line in std::str::from_utf8(data).map_err(|_| invalid)?.lines() {
        let Some(raw) = line.strip_prefix("data:") else {
            continue;
        };
        let event: Value = serde_json::from_str(raw).map_err(|_| invalid)?;
        match event["type"].as_str() {
            Some("error") => return Err("Radius 返回了错误，请检查授权和模型。".into()),
            Some("done") if matches!(event["reason"].as_str(), Some("stop" | "length")) => {
                return Ok(());
            }
            _ => (),
        }
    }
    Err(invalid.into())
}

impl Drop for ModelProxy {
    fn drop(&mut self) {
        self.task.abort();
    }
}

fn copilot_endpoint(target: &Url) -> bool {
    target.scheme() == "https"
        && target.port().is_none()
        && matches!(
            target.host_str(),
            Some(
                "api.githubcopilot.com"
                    | "api.individual.githubcopilot.com"
                    | "api.business.githubcopilot.com"
                    | "api.enterprise.githubcopilot.com"
            )
        )
}

fn copilot_request(
    request: reqwest::RequestBuilder,
    body: &[u8],
) -> Result<reqwest::RequestBuilder, &'static str> {
    let payload: Value = serde_json::from_slice(body).map_err(|_| "Invalid Copilot request")?;
    let messages = payload.get("messages").unwrap_or(&payload["input"]);
    let last = messages.as_array().and_then(|items| items.last());
    let agent = last.is_some_and(|item| {
        item["role"] != "user"
            || item["content"]
                .as_array()
                .is_some_and(|parts| parts.iter().any(|p| p["type"] == "tool_result"))
    });
    fn vision(value: &Value) -> bool {
        match value {
            Value::Array(parts) => parts.iter().any(vision),
            Value::Object(item) => {
                matches!(
                    item.get("type").and_then(Value::as_str),
                    Some("image" | "image_url" | "input_image")
                ) || item.get("content").is_some_and(vision)
            }
            _ => false,
        }
    }
    let mut request = request
        .header("x-initiator", if agent { "agent" } else { "user" })
        .header("openai-intent", "conversation-edits");
    if vision(messages) {
        request = request.header("copilot-vision-request", "true");
    }
    Ok(request)
}

impl Route {
    async fn authorize(
        &self,
        client: &Client,
        request: reqwest::RequestBuilder,
    ) -> Result<(reqwest::RequestBuilder, Option<HeaderValue>), &'static str> {
        let value = match &self.cloud_auth {
            CloudAuth::Vertex(account) => account.access(client).await?,
            CloudAuth::Device(account) => account.access(client).await?,
            _ => return Ok((request, None)),
        };
        Ok((request.header(AUTHORIZATION, value.clone()), Some(value)))
    }

    async fn check_access(&self, status: StatusCode, access: Option<&HeaderValue>) {
        if status == StatusCode::UNAUTHORIZED
            && let Some(value) = access
        {
            match &self.cloud_auth {
                CloudAuth::Vertex(account) => account.reject(value).await,
                CloudAuth::Device(account) => account.reject(value).await,
                _ => {}
            }
        }
    }

    fn upstream_request(
        &self,
        client: &Client,
        body: Bytes,
        accept: &'static str,
    ) -> Result<reqwest::RequestBuilder, &'static str> {
        let mut target = self.target.clone();
        let body = if self.api == Api::BedrockConverseStream {
            bedrock::request(
                &mut target,
                &self.models,
                body,
                accept == "text/event-stream",
            )?
        } else if matches!(
            self.api,
            Api::AzureOpenaiCompletions | Api::AzureOpenaiResponses
        ) {
            let mut payload: Value =
                serde_json::from_slice(&body).map_err(|_| "Invalid Azure request")?;
            let model = self
                .models
                .iter()
                .find(|m| m["id"] == payload["model"])
                .ok_or("Unknown Azure model")?;
            if let Some(name) = model["deployment"].as_str().filter(|name| !name.is_empty()) {
                payload["model"] = json!(name);
                Bytes::from(payload.to_string())
            } else {
                body
            }
        } else if matches!(self.api, Api::GoogleGenerativeAi | Api::GoogleVertex) {
            let mut payload: Value =
                serde_json::from_slice(&body).map_err(|_| "Invalid Google request")?;
            let model = payload
                .get_mut("model")
                .map(Value::take)
                .ok_or("Missing model")?;
            let id = model
                .as_str()
                .filter(|id| {
                    !id.is_empty()
                        && id
                            .bytes()
                            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.'))
                })
                .filter(|_| self.models.iter().any(|m| m["id"] == model))
                .ok_or("Unknown Google model")?;
            let stream = accept == "text/event-stream";
            let method = if stream {
                "streamGenerateContent"
            } else {
                "generateContent"
            };
            target
                .path_segments_mut()
                .map_err(|_| "Invalid model endpoint")?
                .pop()
                .push("models")
                .push(&format!("{id}:{method}"));
            if stream {
                target.query_pairs_mut().append_pair("alt", "sse");
            }
            payload
                .as_object_mut()
                .ok_or("Invalid Google request")?
                .remove("model");
            Bytes::from(payload.to_string())
        } else {
            body
        };
        let accept = if self.api == Api::BedrockConverseStream && accept == "text/event-stream" {
            "application/vnd.amazon.eventstream"
        } else {
            accept
        };
        let mut request = client.post(target.clone());
        if copilot_endpoint(&target) {
            request = copilot_request(request, &body)?;
        }
        if let CloudAuth::Aws(aws) = &self.cloud_auth {
            request = request.headers(aws.sign(
                &target,
                &body,
                &chrono::Utc::now().format("%Y%m%dT%H%M%SZ").to_string(),
            )?);
        }
        let mut request = request
            .header(ACCEPT, accept)
            .header(CONTENT_TYPE, "application/json")
            .body(body);
        if !self.key.is_empty() {
            request = request.header(self.api.credential_header(&target), self.key.clone());
        }
        if matches!(self.api, Api::AnthropicMessages) {
            request = request.header("anthropic-version", "2023-06-01");
        }
        Ok(request)
    }

    async fn permit(&self) -> OwnedSemaphorePermit {
        loop {
            let permit = Arc::clone(&self.slots)
                .acquire_owned()
                .await
                .expect("proxy semaphore remains open");
            let wait = self
                .pause
                .lock()
                .unwrap()
                .and_then(|deadline| deadline.checked_duration_since(Instant::now()));
            if let Some(wait) = wait.filter(|wait| !wait.is_zero()) {
                drop(permit);
                sleep(wait).await;
            } else {
                return permit;
            }
        }
    }
}

async fn route(state: Arc<State>, request: Request<Incoming>) -> Response<Body> {
    if let Some(suffix) = request.uri().path().strip_prefix(WEB_SEARCH_PATH) {
        let upstream = match suffix {
            "/search" => "/search",
            "/contents" => "/contents",
            _ => return failure(StatusCode::NOT_FOUND, "Unknown web search route"),
        };
        return web_search(&state, request, upstream).await;
    }
    let authenticated = request
        .headers()
        .get(AUTHORIZATION)
        .is_some_and(|token| bool::from(token.as_bytes().ct_eq(state.authorization.as_bytes())));
    if !authenticated {
        return failure(StatusCode::UNAUTHORIZED, "Invalid proxy token");
    }
    let Some((id, suffix)) = request
        .uri()
        .path()
        .strip_prefix("/providers/")
        .and_then(|path| path.split_once('/'))
    else {
        return failure(StatusCode::NOT_FOUND, "Unknown model route");
    };
    let matched = state.routes.lock().unwrap().get(id).cloned();
    let Some(route) = matched else {
        return failure(StatusCode::NOT_FOUND, "Unknown provider");
    };
    let Some(route) = route.for_suffix(suffix) else {
        return failure(StatusCode::NOT_FOUND, "Unknown model route");
    };
    if request.method() != Method::POST || request.uri().query().is_some() {
        return failure(StatusCode::NOT_FOUND, "Unknown model route");
    }
    let body = match Limited::new(request.into_body(), BODY_LIMIT)
        .collect()
        .await
    {
        Ok(body) => body.to_bytes(),
        Err(_) => return failure(StatusCode::PAYLOAD_TOO_LARGE, "Model request is too large"),
    };
    let ticket = route.permit().await;
    let (body, plan_access) = if let Some(plan) = &route.plan {
        let Ok(prepared) = plan_request(&body) else {
            return failure(StatusCode::BAD_REQUEST, "Invalid ChatGPT plan request");
        };
        let access = match plan.access().await {
            Ok(access) => access,
            Err(issue) => {
                return failure(
                    if issue == PlanAccess::Unavailable {
                        StatusCode::SERVICE_UNAVAILABLE
                    } else {
                        StatusCode::UNAUTHORIZED
                    },
                    issue.message(),
                );
            }
        };
        (Bytes::from(prepared), Some(access))
    } else {
        (body, None)
    };
    let request_body = body.clone();
    let mut upstream = match route.upstream_request(&state.client, body, "text/event-stream") {
        Ok(request) => request,
        Err(reason) => return failure(StatusCode::BAD_REQUEST, reason),
    };
    if let Some(access) = &plan_access {
        let Ok(mut authorization) = HeaderValue::from_str(&format!("Bearer {access}")) else {
            return failure(StatusCode::UNAUTHORIZED, PlanAccess::NeedsLogin.message());
        };
        authorization.set_sensitive(true);
        upstream = upstream.header(AUTHORIZATION, authorization);
    }
    let (upstream, access) = match route.authorize(&state.client, upstream).await {
        Ok(pair) => pair,
        Err(error) => return failure(StatusCode::UNAUTHORIZED, error),
    };
    let response = match upstream.send().await {
        Ok(response) => response,
        Err(_) => return failure(StatusCode::BAD_GATEWAY, "Model provider is unavailable"),
    };
    let status = response.status();
    route.check_access(status, access.as_ref()).await;
    let mut quota = route.quota.observe(
        &route,
        &request_body,
        response.headers(),
        status,
        &state.quota_changed,
    );
    drop(request_body);
    if status == StatusCode::UNAUTHORIZED
        && let (Some(plan), Some(access)) = (&route.plan, &plan_access)
    {
        plan.reject_access(access).await;
        return failure(status, PlanAccess::NeedsLogin.message());
    }
    if status == StatusCode::TOO_MANY_REQUESTS {
        let duration = response
            .headers()
            .get(RETRY_AFTER)
            .and_then(|header| header.to_str().ok())
            .and_then(retry_after)
            .unwrap_or(Duration::from_secs(1));
        if let Some(deadline) = Instant::now().checked_add(duration) {
            let mut paused = route.pause.lock().unwrap();
            *paused = Some(paused.map_or(deadline, |last| last.max(deadline)));
        }
    }
    let mut output = Response::builder().status(status);
    for name in [CONTENT_TYPE, RETRY_AFTER] {
        if let Some(value) = response.headers().get(&name) {
            output = output.header(name, value);
        }
    }
    let stream = response.bytes_stream().map(move |chunk| {
        let _ticket = &ticket;
        if let (Ok(bytes), Some(observer)) = (&chunk, quota.as_mut()) {
            observer.push(bytes);
        }
        chunk.map(Frame::data)
    });
    output
        .body(BodyExt::boxed_unsync(StreamBody::new(stream)))
        .expect("valid response")
}

async fn web_search(state: &State, request: Request<Incoming>, path: &str) -> Response<Body> {
    if request.method() != Method::POST || request.uri().query().is_some() {
        return failure(StatusCode::NOT_FOUND, "Unknown web search route");
    }
    let key = state.web_search.lock().unwrap().as_ref().and_then(|route| {
        let token = request.headers().get(AUTHORIZATION)?;
        bool::from(token.as_bytes().ct_eq(route.authorization.as_bytes()))
            .then(|| route.key.clone())
    });
    let Some(key) = key else {
        return failure(StatusCode::UNAUTHORIZED, "Web search is unavailable");
    };
    let Ok(body) = Limited::new(request.into_body(), WEB_SEARCH_REQUEST_LIMIT)
        .collect()
        .await
    else {
        return failure(
            StatusCode::PAYLOAD_TOO_LARGE,
            "Web search request is too large",
        );
    };
    let unavailable = || {
        failure(
            StatusCode::BAD_GATEWAY,
            "Web search provider is unavailable",
        )
    };
    let request = state
        .client
        .post(format!("{}{path}", state.web_search_origin))
        .timeout(Duration::from_secs(30))
        .header(CONTENT_TYPE, "application/json")
        .header("x-api-key", key)
        .body(body.to_bytes());
    let Ok(mut upstream) = request.send().await else {
        return unavailable();
    };
    if !upstream.status().is_success() {
        return failure(
            upstream.status(),
            "Web search provider rejected the request",
        );
    }
    let mut bytes = Vec::new();
    loop {
        match upstream.chunk().await {
            Ok(Some(chunk)) if bytes.len() + chunk.len() <= WEB_SEARCH_RESPONSE_LIMIT => {
                bytes.extend_from_slice(&chunk)
            }
            Ok(None) => break,
            _ => return unavailable(),
        }
    }
    Response::builder()
        .header(CONTENT_TYPE, "application/json")
        .body(
            Full::new(Bytes::from(bytes))
                .map_err(|never| match never {})
                .boxed_unsync(),
        )
        .expect("valid web search response")
}

fn retry_after(value: &str) -> Option<Duration> {
    if let Ok(seconds) = value.parse::<u64>() {
        return Some(Duration::from_secs(seconds));
    }
    chrono::DateTime::parse_from_rfc2822(value)
        .ok()
        .and_then(|date| (date.to_utc() - chrono::Utc::now()).to_std().ok())
}

fn failure(status: StatusCode, message: &str) -> Response<Body> {
    let bytes = Bytes::from(json!({"error":{"message":message}}).to_string());
    Response::builder()
        .status(status)
        .header(CONTENT_TYPE, "application/json")
        .body(
            Full::new(bytes)
                .map_err(|never| match never {})
                .boxed_unsync(),
        )
        .expect("valid error response")
}

#[cfg(test)]
mod native_tests;

#[cfg(test)]
mod tests {
    use super::*;
    use crate::core_process::{CorePaths, CoreProcess};
    use std::sync::{
        atomic::{AtomicUsize, Ordering},
        mpsc,
    };

    struct Observed {
        active: AtomicUsize,
        peak: AtomicUsize,
        limited: AtomicUsize,
    }

    #[tokio::test]
    async fn web_search_restricts_routes_and_keeps_the_upstream_key_at_the_proxy() -> io::Result<()>
    {
        let upstream = TcpListener::bind("127.0.0.1:0").await?;
        let origin = format!("http://{}", upstream.local_addr()?);
        let served = Arc::new(AtomicUsize::new(0));
        let observed = Arc::clone(&served);
        let server = tokio::spawn(async move {
            while let Ok((socket, _)) = upstream.accept().await {
                let count = Arc::clone(&observed);
                tokio::spawn(async move {
                    let handler = service_fn(move |request: Request<Incoming>| {
                        count.fetch_add(1, Ordering::Relaxed);
                        async move {
                            assert_eq!(request.headers()["x-api-key"], "synthetic-exa-key");
                            assert!(!request.headers().contains_key(AUTHORIZATION));
                            let path = request.uri().path().to_owned();
                            let body = request.into_body().collect().await.unwrap().to_bytes();
                            let json: Value = serde_json::from_slice(&body).unwrap();
                            let response = match path.as_str() {
                                "/search" => {
                                    assert_eq!(json["query"], "filo fixture");
                                    Response::new(Full::new(Bytes::from_static(
                                        br#"{"results":[{"title":"Fixture"}]}"#,
                                    )))
                                }
                                "/contents" => Response::builder()
                                    .status(429)
                                    .body(Full::new(Bytes::from_static(
                                        b"private upstream response",
                                    )))
                                    .unwrap(),
                                _ => panic!("unexpected route {path}"),
                            };
                            Ok::<_, Infallible>(response)
                        }
                    });
                    let _ = http1::Builder::new()
                        .serve_connection(TokioIo::new(socket), handler)
                        .await;
                });
            }
        });
        let proxy = ModelProxy::listen(Vec::new(), origin).await?;
        assert!(proxy.web_search_config().is_null());
        proxy.replace_web_search(Some(WebSearchRoute::new("synthetic-exa-key").unwrap()));
        let config = proxy.web_search_config();
        let base = config["baseUrl"].as_str().unwrap();
        let token = config["token"].as_str().unwrap();
        assert_ne!(token, proxy.token);
        assert!(!config.to_string().contains("synthetic-exa-key"));
        assert!(!proxy.catalog().to_string().contains(token));
        let client = Client::new();
        let send = |path: &str, access: &str| {
            client
                .post(format!("{base}/{path}"))
                .bearer_auth(access)
                .header(CONTENT_TYPE, "application/json")
                .body(r#"{"query":"filo fixture"}"#)
                .send()
        };
        assert_eq!(
            send("search", &proxy.token).await.unwrap().status(),
            StatusCode::UNAUTHORIZED
        );
        assert_eq!(
            send("unlisted", token).await.unwrap().status(),
            StatusCode::NOT_FOUND
        );
        let response = send("search", token).await.unwrap();
        let result: Value = serde_json::from_slice(&response.bytes().await.unwrap()).unwrap();
        assert_eq!(result["results"][0]["title"], "Fixture");
        let failure = send("contents", token).await.unwrap();
        assert_eq!(failure.status(), StatusCode::TOO_MANY_REQUESTS);
        assert!(
            !failure
                .text()
                .await
                .unwrap()
                .contains("private upstream response")
        );
        proxy.replace_web_search(None);
        assert_eq!(
            send("search", token).await.unwrap().status(),
            StatusCode::UNAUTHORIZED
        );
        assert_eq!(served.load(Ordering::Relaxed), 2);
        server.abort();
        Ok(())
    }

    #[tokio::test]
    async fn connection_test_uses_the_saved_catalog_and_proxy_route() -> io::Result<()> {
        let upstream = TcpListener::bind("127.0.0.1:0").await?;
        let address = upstream.local_addr()?;
        let server = tokio::spawn(async move {
            while let Ok((socket, _)) = upstream.accept().await {
                tokio::spawn(async move {
                    let handler = service_fn(|request: Request<Incoming>| async move {
                        let path = request.uri().path().to_owned();
                        let body = request.into_body().collect().await.unwrap().to_bytes();
                        let body: Value = serde_json::from_slice(&body).unwrap();
                        assert_eq!(body["model"], "fixture-model");
                        assert_eq!(body["stream"], false);
                        let output = match path.as_str() {
                            "/v1/chat/completions" => {
                                json!({"choices":[{"message":{"content":"OK"}}]})
                            }
                            "/v1/responses" => json!({"output":[{"type":"message"}]}),
                            "/v1/messages" => json!({"content":[{"type":"text","text":"OK"}]}),
                            _ => panic!("unexpected route {path}"),
                        };
                        Ok::<_, Infallible>(
                            Response::builder()
                                .header(CONTENT_TYPE, "application/json")
                                .body(Full::new(Bytes::from(output.to_string())))
                                .unwrap(),
                        )
                    });
                    let _ = http1::Builder::new()
                        .serve_connection(TokioIo::new(socket), handler)
                        .await;
                });
            }
        });
        let base = format!("http://{address}/v1");
        let proxy = ModelProxy::start(
            [
                ("completions", Api::OpenaiCompletions),
                ("responses", Api::OpenaiResponses),
                ("messages", Api::AnthropicMessages),
            ]
            .map(|(id, api)| {
                ProviderInput::preview(
                    id.into(),
                    api,
                    base.clone(),
                    "".into(),
                    vec![json!({"id":"fixture-model","maxTokens":32})],
                )
            })
            .into(),
        )
        .await?;
        for id in ["completions", "responses", "messages"] {
            assert!(proxy.test_custom_model(id, "fixture-model").await.is_ok());
            assert!(proxy.test_custom_model(id, "unknown-model").await.is_err());
        }
        assert_eq!(proxy.take_custom_routes("completions").len(), 1);
        assert!(
            proxy
                .test_custom_model("completions", "fixture-model")
                .await
                .is_err()
        );
        assert!(
            proxy
                .test_custom_model("responses", "fixture-model")
                .await
                .is_ok()
        );
        assert!(
            proxy
                .test_custom_model("messages", "fixture-model")
                .await
                .is_ok()
        );
        server.abort();
        Ok(())
    }

    #[tokio::test]
    async fn chatgpt_plan_proxy_adds_authorization_and_adapts_responses() -> io::Result<()> {
        let remote = TcpListener::bind("127.0.0.1:0").await?;
        let address = remote.local_addr()?;
        let server = tokio::spawn(async move {
            let (socket, _) = remote.accept().await.unwrap();
            let handler = service_fn(move |request: Request<Incoming>| async move {
                assert_eq!(request.uri().path(), "/v1/responses");
                assert_eq!(request.headers()[AUTHORIZATION], "Bearer synthetic-access");
                let body = request.into_body().collect().await.unwrap().to_bytes();
                let body: Value = serde_json::from_slice(&body).unwrap();
                assert!(body.get("max_output_tokens").is_none());
                assert_eq!(body["input"][0]["role"], "developer");
                assert_eq!(body["input"][1]["content"], "fixture request");
                Ok::<_, Infallible>(
                    Response::builder()
                        .header(CONTENT_TYPE, "text/event-stream")
                        .body(Full::new(Bytes::from_static(
                            b"data: {\"type\":\"response.completed\"}\n\n",
                        )))
                        .unwrap(),
                )
            });
            let _ = http1::Builder::new()
                .serve_connection(TokioIo::new(socket), handler)
                .await;
        });
        let proxy = ModelProxy::start(Vec::new()).await?;
        let session = PlanSession::fixture(false, None);
        proxy.update_plan(
            "chatgpt-fixture".into(),
            vec![json!({"id":"fixture"})],
            Arc::clone(&session),
        )?;
        {
            let mut routes = proxy.state.routes.lock().unwrap();
            let route = Arc::get_mut(routes.get_mut("chatgpt-fixture").unwrap()).unwrap();
            route.target = Url::parse(&format!("http://{address}/v1/responses")).unwrap();
        }
        let catalog = proxy.catalog();
        assert!(!catalog.to_string().contains("synthetic-access"));
        assert!(!catalog.to_string().contains("synthetic-refresh"));
        let endpoint = format!(
            "{}/responses",
            catalog["providers"][0]["baseUrl"].as_str().unwrap()
        );
        let client = Client::builder().no_proxy().build().unwrap();
        let response = client
            .post(&endpoint)
            .bearer_auth(&proxy.token)
            .body(r#"{"model":"fixture","max_output_tokens":100,"input":[{"role":"system","content":"rules"},{"role":"user","content":"fixture request"}]}"#)
            .send().await.unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        assert!(
            response
                .text()
                .await
                .unwrap()
                .contains("response.completed")
        );
        proxy.take("chatgpt-fixture");
        let after = client
            .post(endpoint)
            .bearer_auth(&proxy.token)
            .body("{}")
            .send()
            .await
            .unwrap();
        assert_eq!(after.status(), StatusCode::NOT_FOUND);
        server.abort();
        Ok(())
    }

    #[tokio::test]
    async fn restricts_requests_and_pauses_only_the_limited_provider() -> io::Result<()> {
        let upstream = TcpListener::bind("127.0.0.1:0").await?;
        let address = upstream.local_addr()?;
        let observed = Arc::new(Observed {
            active: AtomicUsize::new(0),
            peak: AtomicUsize::new(0),
            limited: AtomicUsize::new(0),
        });
        let stats = Arc::clone(&observed);
        let upstream = tokio::spawn(async move {
            while let Ok((stream, _)) = upstream.accept().await {
                let stats = Arc::clone(&stats);
                tokio::spawn(async move {
                    let handle = service_fn(move |request: Request<Incoming>| {
                        let stats = Arc::clone(&stats);
                        async move {
                            let credential = request
                                .headers()
                                .get(AUTHORIZATION)
                                .and_then(|value| value.to_str().ok());
                            if credential != Some("Bearer fixture-key") {
                                return Ok::<_, Infallible>(failure(
                                    StatusCode::UNAUTHORIZED,
                                    "Fixture key missing",
                                ));
                            }
                            match request.uri().path() {
                                "/limited/chat/completions"
                                    if stats.limited.fetch_add(1, Ordering::SeqCst) == 0 =>
                                {
                                    Ok(Response::builder()
                                        .status(429)
                                        .header(RETRY_AFTER, "1")
                                        .body(
                                            Full::new(Bytes::from_static(b"{}"))
                                                .map_err(|never| match never {})
                                                .boxed_unsync(),
                                        )
                                        .unwrap())
                                }
                                "/serial/chat/completions" => {
                                    let active = stats.active.fetch_add(1, Ordering::SeqCst) + 1;
                                    stats.peak.fetch_max(active, Ordering::SeqCst);
                                    sleep(Duration::from_millis(150)).await;
                                    stats.active.fetch_sub(1, Ordering::SeqCst);
                                    Ok(failure(StatusCode::OK, "fixture"))
                                }
                                _ => Ok(failure(StatusCode::OK, "fixture")),
                            }
                        }
                    });
                    let _ = http1::Builder::new()
                        .serve_connection(TokioIo::new(stream), handle)
                        .await;
                });
            }
        });
        let provider = |id: &str| ProviderInput {
            id: id.into(),
            api: Api::OpenaiCompletions,
            base_url: format!("http://{address}/{id}"),
            key: "fixture-key".into(),
            models: vec![],
            limit: Some(1),
            share_origin_budget: false,
            owner: None,
            plan: None,
            device: None,
        };
        let proxy = ModelProxy::start(vec![
            provider("serial"),
            provider("limited"),
            provider("unaffected"),
        ])
        .await?;
        let catalog = proxy.catalog();
        assert!(!catalog.to_string().contains("fixture-key"));
        let client = Client::builder()
            .no_proxy()
            .build()
            .map_err(io::Error::other)?;
        let post = |id: &str, authenticated: bool| {
            let request = client
                .post(format!(
                    "http://{}/providers/{id}/chat/completions",
                    proxy.endpoint
                ))
                .body("{}");
            let request = if authenticated {
                request.bearer_auth(&proxy.token)
            } else {
                request
            };
            async move {
                let response = request.send().await.map_err(io::Error::other)?;
                let status = response.status();
                response.bytes().await.map_err(io::Error::other)?;
                Ok::<_, io::Error>(status)
            }
        };
        assert_eq!(post("serial", false).await?, StatusCode::UNAUTHORIZED);
        let (a, b, c) = tokio::join!(
            post("serial", true),
            post("serial", true),
            post("serial", true)
        );
        assert!(
            [a?, b?, c?]
                .into_iter()
                .all(|status| status == StatusCode::OK)
        );
        assert_eq!(observed.peak.load(Ordering::SeqCst), 1);
        for revision in ["before-update", "after-update"] {
            proxy.add(ProviderInput::preview(
                revision.into(),
                Api::OpenaiCompletions,
                format!("http://{address}/serial"),
                "fixture-key".into(),
                vec![],
            ))?;
        }
        let (old, current) = tokio::join!(post("before-update", true), post("after-update", true));
        assert_eq!(old?, StatusCode::OK);
        assert_eq!(current?, StatusCode::OK);
        assert_eq!(observed.peak.load(Ordering::SeqCst), 1);
        assert_eq!(post("limited", true).await?, StatusCode::TOO_MANY_REQUESTS);
        let check = async {
            assert_eq!(post("unaffected", true).await?, StatusCode::OK);
            sleep(Duration::from_millis(100)).await;
            assert_eq!(observed.limited.load(Ordering::SeqCst), 1);
            Ok::<_, io::Error>(())
        };
        let (next, other) = tokio::join!(post("limited", true), check);
        assert_eq!(next?, StatusCode::OK);
        other?;
        assert_eq!(observed.limited.load(Ordering::SeqCst), 2);
        upstream.abort();
        Ok(())
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn restores_pending_write_approval_during_a_proxied_agent_turn() -> io::Result<()> {
        let (Some(core), Some(agent)) = (
            std::env::var_os("FILO_TEST_CORE"),
            std::env::var_os("FILO_TEST_AGENT"),
        ) else {
            return Ok(());
        };
        let fixture = tempfile::tempdir()?;
        let target = fixture.path().join("approved.txt");
        let upstream = TcpListener::bind("127.0.0.1:0").await?;
        let address = upstream.local_addr()?;
        let calls = Arc::new(AtomicUsize::new(0));
        let recorded_calls = Arc::clone(&calls);
        let server = tokio::spawn(async move {
            while let Ok((stream, _)) = upstream.accept().await {
                let calls = Arc::clone(&recorded_calls);
                tokio::spawn(async move {
                    let handler = service_fn(move |request: Request<Incoming>| {
                        let calls = Arc::clone(&calls);
                        async move {
                            if request.headers()[AUTHORIZATION] != "Bearer fixture-key"
                                || request.uri().path() != "/v1/chat/completions"
                            {
                                return Ok::<_, Infallible>(failure(
                                    StatusCode::UNAUTHORIZED,
                                    "Invalid fixture request",
                                ));
                            }
                            let body = request.collect().await.unwrap().to_bytes();
                            let model_input: Value = serde_json::from_slice(&body).unwrap();
                            let past_tool = model_input["messages"]
                                .as_array()
                                .unwrap()
                                .iter()
                                .any(|message| message["role"] == "tool");
                            calls.fetch_add(1, Ordering::SeqCst);
                            let (delta, finish_reason) = if past_tool {
                                (json!({"content":"The fixture was written."}), "stop")
                            } else {
                                let arguments = json!({"path":"approved.txt","content":"written after approval\n"}).to_string();
                                (
                                    json!({"tool_calls":[{"index":0,"id":"fixture-write","type":"function",
                                    "function":{"name":"write","arguments":arguments}}]}),
                                    "tool_calls",
                                )
                            };
                            let start =
                                json!({"choices":[{"index":0,"delta":delta,"finish_reason":null}]});
                            let finish = json!({"choices":[{"index":0,"delta":{},"finish_reason":finish_reason}]});
                            let body =
                                format!("data: {start}\n\ndata: {finish}\n\ndata: [DONE]\n\n");
                            Ok(Response::builder()
                                .header(CONTENT_TYPE, "text/event-stream")
                                .body(
                                    Full::new(Bytes::from(body))
                                        .map_err(|never| match never {})
                                        .boxed_unsync(),
                                )
                                .unwrap())
                        }
                    });
                    let _ = http1::Builder::new()
                        .serve_connection(TokioIo::new(stream), handler)
                        .await;
                });
            }
        });
        let proxy = ModelProxy::start(vec![ProviderInput {
            id: "fixture".into(),
            api: Api::OpenaiCompletions,
            base_url: format!("http://{address}/v1"),
            key: "fixture-key".into(),
            models: vec![json!({
                "id":"scripted","name":"Scripted fixture","contextWindow":16000,"maxTokens":1024,
                "input":["text"],"cost":{},"thinkingLevelMap":{}
            })],
            limit: Some(1),
            share_origin_budget: false,
            owner: None,
            plan: None,
            device: None,
        }])
        .await?;
        let (notify, events) = mpsc::channel();
        let bridge = CoreProcess::start(
            CorePaths {
                core: core.into(),
                agent: agent.into(),
                core_data: fixture.path().join("core"),
                sessions: fixture.path().join("sessions"),
                providers: Some(proxy.catalog()),
                runtime: None,
                tools: None,
            },
            Arc::new(move |event| {
                let _ = notify.send(event);
            }),
        )?;
        let until = |method: &str| {
            let deadline = Instant::now() + Duration::from_secs(10);
            loop {
                let event = events
                    .recv_timeout(deadline.saturating_duration_since(Instant::now()))
                    .unwrap_or_else(|_| panic!("No {method} event"));
                if event["method"] == method {
                    break event["params"].clone();
                }
            }
        };
        until("ui/core/status");
        let call = |method: &str, params| bridge.request(method.into(), params).unwrap();
        let initial = call("ui/model/list", json!({}));
        assert_eq!(initial[0]["id"], "scripted");
        assert!(!initial.to_string().contains("fixture-key"));
        call(
            "ui/thread/start",
            json!({
                "threadId":"preview","cwd":fixture.path().canonicalize()?,
                "model":{"provider":"fixture","id":"scripted"},"tools":["write"]
            }),
        );
        call("ui/thread/open", json!({"threadId":"preview"}));
        call(
            "ui/turn/start",
            json!({
                "threadId":"preview","input":[{"type":"text","text":"Write the fixture file."}],"context":{"sections":{}}
            }),
        );
        let request = until("ui/request/added");
        assert_eq!(request["params"]["kind"], "write");
        assert!(!target.exists());
        let refreshed = call("ui/subscribe", json!({}));
        assert_eq!(refreshed["threads"][0]["status"], "running");
        assert_eq!(refreshed["requests"][0]["id"], request["id"]);
        call("ui/thread/open", json!({"threadId":"preview"}));
        call(
            "ui/request/answer",
            json!({"id":request["id"],"result":{"decision":"allow"}}),
        );
        let completed = until("tool/completed");
        assert_eq!(completed["isError"], false);
        assert_eq!(until("turn/settled")["status"], "done");
        assert_eq!(std::fs::read_to_string(target)?, "written after approval\n");
        assert_eq!(calls.load(Ordering::SeqCst), 2);
        bridge.stop();
        server.abort();
        Ok(())
    }
}
