//! MCP OAuth authorization and Streamable HTTP relay owned by the desktop host.
mod account;
#[cfg(test)]
mod tests;

use std::{
    collections::{BTreeMap, HashMap},
    io,
    net::SocketAddr,
    sync::{Arc, Mutex},
    time::Duration,
};

pub(crate) use account::Account;
use account::{Remote, Vault, is_loopback};
use futures_util::TryStreamExt;
use http_body_util::{BodyExt, Full, Limited, StreamBody, combinators::UnsyncBoxBody};
use hyper::{
    Method, Request, Response, StatusCode,
    body::{Bytes, Frame, Incoming},
    header,
    server::conn::http1,
    service::service_fn,
};
use hyper_util::rt::TokioIo;
use reqwest::Client;
use serde_json::{Value, json};
use subtle::ConstantTimeEq;
use tokio::{
    net::TcpListener,
    task::{JoinHandle, JoinSet},
};
use tracing::{Dispatch, instrument::WithSubscriber};

type Body = UnsyncBoxBody<Bytes, reqwest::Error>;
const REQUEST_LIMIT: usize = 32 * 1024 * 1024;

pub(crate) struct McpOAuth {
    relay: Arc<Relay>,
    task: JoinHandle<()>,
}

struct Relay {
    endpoint: SocketAddr,
    vault: Arc<Vault>,
    client: Client,
    local_client: Client,
    routes: Mutex<BTreeMap<String, Arc<Route>>>,
}

struct Route {
    id: String,
    proof: String,
    account: Arc<Account>,
}

impl McpOAuth {
    pub(crate) async fn start(fixture: bool) -> io::Result<Self> {
        let vault = if fixture {
            Vault::Fixture(Mutex::new(HashMap::new()))
        } else {
            Vault::System
        };
        Self::listen(Arc::new(vault)).await
    }

    async fn listen(vault: Arc<Vault>) -> io::Result<Self> {
        let local = TcpListener::bind("127.0.0.1:0").await?;
        let client = || {
            Client::builder()
                .redirect(reqwest::redirect::Policy::none())
                .connect_timeout(Duration::from_secs(8))
                .retry(reqwest::retry::never())
        };
        let relay = Arc::new(Relay {
            endpoint: local.local_addr()?,
            vault,
            client: client().build().map_err(io::Error::other)?,
            local_client: client().no_proxy().build().map_err(io::Error::other)?,
            routes: Mutex::default(),
        });
        let service = Arc::clone(&relay);
        let task = tokio::spawn(async move {
            let mut connections = JoinSet::new();
            loop {
                tokio::select! {
                    Some(_) = connections.join_next(), if !connections.is_empty() => {},
                    accepted = local.accept() => {
                        let Ok((socket, _)) = accepted else { break };
                        let service = Arc::clone(&service);
                        connections.spawn(async move {
                            let _ = http1::Builder::new().serve_connection(TokioIo::new(socket),
                                service_fn(move |request| Arc::clone(&service).handle(request))).await;
                        });
                    }
                }
            }
        });
        Ok(Self { relay, task })
    }

    pub(crate) fn bind_catalog(&self, catalog: &mut Value) {
        self.bind_scope(&mut catalog["user"]);
        if let Some(projects) = catalog["projects"].as_array_mut() {
            for project in projects {
                self.bind_scope(project);
            }
        }
    }

    fn bind_scope(&self, scope: &mut Value) {
        let Some(servers) = scope["mcp"].as_array_mut() else {
            return;
        };
        for server in servers {
            let Some(name) = server["name"].as_str().map(str::to_owned) else {
                continue;
            };
            let Some(spec) = server["spec"].as_object_mut() else {
                continue;
            };
            let Some(oauth) = spec.remove("oauth") else {
                continue;
            };
            if !self.relay.vault.available() {
                continue;
            }
            let data = json!({"url":spec.get("url"),"headers":spec.get("headers"),"oauth":oauth});
            let Ok(remote) = serde_json::from_value::<Remote>(data) else {
                server["status"] = json!("unavailable");
                server["spec"] = Value::Null;
                continue;
            };
            let route = self.relay.register(&name, remote);
            spec.insert(
                "url".into(),
                json!(format!("http://{}/mcp/{}", self.relay.endpoint, route.id)),
            );
            spec.insert("headers".into(), json!({"authorization":route.proof}));
            server["oauthAvailable"] = json!(true);
        }
    }

    pub(crate) fn account(&self, loopback_url: &str) -> Option<Arc<Account>> {
        let prefix = format!("http://{}/mcp/", self.relay.endpoint);
        let id = loopback_url.strip_prefix(&prefix)?;
        self.relay.route(id).map(|route| Arc::clone(&route.account))
    }

    pub(crate) fn cancel(&self, id: &str) -> bool {
        self.relay
            .routes
            .lock()
            .unwrap()
            .values()
            .any(|route| route.account.cancel(Some(id)))
    }
}

impl Drop for McpOAuth {
    fn drop(&mut self) {
        self.task.abort();
    }
}

impl Relay {
    fn register(&self, name: &str, remote: Remote) -> Arc<Route> {
        let identity = serde_json::to_vec(&(name, &remote)).expect("validated MCP configuration");
        let hash = ring::digest::digest(&ring::digest::SHA256, &identity);
        let key = base64::Engine::encode(
            &base64::engine::general_purpose::URL_SAFE_NO_PAD,
            hash.as_ref(),
        );
        self.routes
            .lock()
            .unwrap()
            .entry(key.clone())
            .or_insert_with(|| {
                Arc::new(Route {
                    id: uuid::Uuid::new_v4().simple().to_string(),
                    proof: format!(
                        "Bearer {}{}",
                        uuid::Uuid::new_v4().simple(),
                        uuid::Uuid::new_v4().simple()
                    ),
                    account: Arc::new(Account::new(remote, key, Arc::clone(&self.vault))),
                })
            })
            .clone()
    }

    fn route(&self, id: &str) -> Option<Arc<Route>> {
        self.routes
            .lock()
            .unwrap()
            .values()
            .find(|route| route.id == id)
            .cloned()
    }

    async fn handle(
        self: Arc<Self>,
        request: Request<Incoming>,
    ) -> Result<Response<Body>, io::Error> {
        Ok(self.relay(request).await)
    }

    async fn relay(&self, request: Request<Incoming>) -> Response<Body> {
        let (parts, incoming) = request.into_parts();
        let host = self.endpoint.to_string();
        if parts.headers.contains_key(header::ORIGIN)
            || parts
                .headers
                .get(header::HOST)
                .and_then(|value| value.to_str().ok())
                != Some(host.as_str())
        {
            return empty(StatusCode::FORBIDDEN);
        }
        if !matches!(parts.method, Method::GET | Method::POST | Method::DELETE)
            || parts.uri.query().is_some()
        {
            return empty(StatusCode::METHOD_NOT_ALLOWED);
        }
        let Some(route) = parts
            .uri
            .path()
            .strip_prefix("/mcp/")
            .and_then(|id| self.route(id))
        else {
            return empty(StatusCode::NOT_FOUND);
        };
        if !parts
            .headers
            .get(header::AUTHORIZATION)
            .is_some_and(|value| bool::from(value.as_bytes().ct_eq(route.proof.as_bytes())))
        {
            return empty(StatusCode::UNAUTHORIZED);
        }
        let body = match Limited::new(incoming, REQUEST_LIMIT).collect().await {
            Ok(body) => body.to_bytes(),
            Err(_) => return empty(StatusCode::PAYLOAD_TOO_LARGE),
        };
        // A dropped agent connection should not interrupt a credential rotation already in progress.
        let account = Arc::clone(&route.account);
        let renewal = async move { account.credential().await }.with_subscriber(Dispatch::none());
        let credential = match tokio::spawn(renewal).await {
            Ok(Ok(credential)) => credential,
            _ => return empty(StatusCode::BAD_GATEWAY),
        };
        let remote = &route.account.remote;
        let client = if is_loopback(&remote.url) {
            &self.local_client
        } else {
            &self.client
        };
        let mut headers = header::HeaderMap::new();
        for (name, value) in &remote.headers {
            let (Ok(name), Ok(mut value)) = (
                header::HeaderName::from_bytes(name.as_bytes()),
                header::HeaderValue::from_str(value),
            ) else {
                return empty(StatusCode::BAD_GATEWAY);
            };
            value.set_sensitive(true);
            headers.insert(name, value);
        }
        for (name, value) in &parts.headers {
            if matches!(name.as_str(), "accept" | "content-type" | "last-event-id")
                || name.as_str().starts_with("mcp-")
            {
                headers.insert(name, value.clone());
            }
        }
        let mut upstream = client
            .request(parts.method, remote.url.clone())
            .headers(headers);
        if let Some(credential) = &credential {
            upstream = upstream.bearer_auth(credential);
        }
        let response = match upstream.body(body).send().await {
            Ok(response) => response,
            Err(_) => return empty(StatusCode::BAD_GATEWAY),
        };
        let status = response.status();
        let challenge = response
            .headers()
            .get(header::WWW_AUTHENTICATE)
            .and_then(|value| value.to_str().ok())
            .filter(|value| value.len() <= 8192)
            .map(str::to_owned);
        if status == StatusCode::UNAUTHORIZED
            || (status == StatusCode::FORBIDDEN && challenge.is_some())
        {
            route
                .account
                .rejected(
                    credential.as_deref(),
                    challenge,
                    status == StatusCode::UNAUTHORIZED,
                )
                .await;
            let view = if status == StatusCode::FORBIDDEN {
                "Bearer error=\"insufficient_scope\""
            } else {
                "Bearer"
            };
            return Response::builder()
                .status(status)
                .header(header::WWW_AUTHENTICATE, view)
                .body(
                    Full::new(Bytes::new())
                        .map_err(|never| match never {})
                        .boxed_unsync(),
                )
                .expect("fixed authorization response");
        }
        let mut relay = Response::builder().status(status);
        for name in ["content-type", "mcp-session-id", "retry-after"] {
            if let Some(value) = response.headers().get(name) {
                relay = relay.header(name, value);
            }
        }
        if !status.is_success() {
            return relay
                .body(
                    Full::new(Bytes::new())
                        .map_err(|never| match never {})
                        .boxed_unsync(),
                )
                .expect("validated MCP response headers");
        }
        relay
            .body(StreamBody::new(response.bytes_stream().map_ok(Frame::data)).boxed_unsync())
            .expect("validated MCP response headers")
    }
}

fn empty(status: StatusCode) -> Response<Body> {
    Response::builder()
        .status(status)
        .body(
            Full::new(Bytes::new())
                .map_err(|never| match never {})
                .boxed_unsync(),
        )
        .expect("fixed loopback response")
}
