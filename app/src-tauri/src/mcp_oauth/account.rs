use std::{
    collections::{BTreeMap, HashMap},
    io,
    net::{IpAddr, Ipv4Addr, SocketAddr},
    sync::{Arc, Mutex},
    time::Duration,
};

use http_body_util::Full;
use hyper::{
    Method, Request, Response, StatusCode,
    body::{Bytes, Incoming},
    server::conn::http1,
    service::service_fn,
};
use hyper_util::rt::TokioIo;
use oauth2::TokenResponse;
use reqwest::Url;
use rmcp::transport::auth::{
    AuthError, AuthorizationManager, AuthorizationMetadata, AuthorizationMetadataSource,
    CredentialStore, InMemoryCredentialStore, OAuthClientConfig, StoredCredentials,
};
use serde::{Deserialize, Serialize};
use subtle::ConstantTimeEq;
use tokio::{
    net::TcpListener,
    sync::{Mutex as AsyncMutex, oneshot, watch},
    task::JoinSet,
    time::timeout,
};
use tracing::{Dispatch, instrument::WithSubscriber};

const AUTHORIZATION_TIMEOUT: Duration = Duration::from_secs(180);

#[derive(Clone, Deserialize, Serialize, Default)]
#[serde(default, rename_all = "camelCase")]
pub(super) struct Options {
    client_id: Option<String>,
    client_secret: Option<String>,
    client_name: Option<String>,
    client_metadata_url: Option<String>,
    client_registration: Option<String>,
    callback_port: Option<u16>,
    callback_url: Option<String>,
    auth_server_metadata_url: Option<String>,
    scope: Option<String>,
}

#[derive(Clone, Deserialize, Serialize)]
pub(super) struct Remote {
    pub url: Url,
    pub headers: BTreeMap<String, String>,
    pub oauth: Options,
}

#[derive(Clone, Deserialize, Serialize)]
struct Saved {
    credentials: StoredCredentials,
    client_secret: Option<String>,
    redirect_uri: String,
    challenge: Option<String>,
}

pub(super) enum Vault {
    System,
    Fixture(Mutex<HashMap<String, Vec<u8>>>),
}

impl Vault {
    pub fn available(&self) -> bool {
        cfg!(any(target_os = "macos", windows)) || matches!(self, Self::Fixture(_))
    }

    async fn read(self: &Arc<Self>, key: &str) -> Result<Option<Vec<u8>>, String> {
        let vault = Arc::clone(self);
        let key = key.to_owned();
        tokio::task::spawn_blocking(move || match &*vault {
            Self::Fixture(records) => Ok(records.lock().unwrap().get(&key).cloned()),
            Self::System => read_secret(&key),
        })
        .await
        .map_err(|_| "无法读取 MCP 凭证。")?
    }

    async fn write(self: &Arc<Self>, key: &str, record: Option<Vec<u8>>) -> Result<(), String> {
        let vault = Arc::clone(self);
        let key = key.to_owned();
        tokio::task::spawn_blocking(move || match &*vault {
            Self::Fixture(records) => {
                let mut records = records.lock().unwrap();
                if let Some(record) = record {
                    records.insert(key, record);
                } else {
                    records.remove(&key);
                }
                Ok(())
            }
            Self::System => write_secret(&key, record.as_deref()),
        })
        .await
        .map_err(|_| "无法保存 MCP 凭证。")?
    }
}

#[cfg(any(target_os = "macos", windows))]
fn read_secret(key: &str) -> Result<Option<Vec<u8>>, String> {
    crate::local_credentials::Purpose::Mcp
        .read(key)
        .map_err(|_| "无法读取 MCP 凭证，请重新登录。".into())
}

#[cfg(any(target_os = "macos", windows))]
fn write_secret(key: &str, record: Option<&[u8]>) -> Result<(), String> {
    let store = crate::local_credentials::Purpose::Mcp;
    match record {
        Some(value) => store.save(key, value),
        None => store.remove(key),
    }
    .map_err(|_| "无法更新本机 MCP 凭证。".into())
}

#[cfg(not(any(target_os = "macos", windows)))]
fn read_secret(_: &str) -> Result<Option<Vec<u8>>, String> {
    Err("当前平台尚未接入 MCP 凭证存储。".into())
}

#[cfg(not(any(target_os = "macos", windows)))]
fn write_secret(_: &str, _: Option<&[u8]>) -> Result<(), String> {
    Err("当前平台尚未接入 MCP 凭证存储。".into())
}

type Fingerprint = [u8; 32];

fn fingerprint(value: &str) -> Fingerprint {
    ring::digest::digest(&ring::digest::SHA256, value.as_bytes())
        .as_ref()
        .try_into()
        .expect("SHA-256 length")
}

struct Engine {
    manager: AuthorizationManager,
    store: InMemoryCredentialStore,
    saved: Saved,
    persisted: Vec<u8>,
}

impl Engine {
    async fn persist(&mut self, vault: &Arc<Vault>, key: &str) -> Result<(), String> {
        self.saved.credentials = self
            .store
            .load()
            .await
            .map_err(|_| "无法读取 MCP 凭证。")?
            .ok_or("MCP 服务尚未授权。")?;
        let record = serde_json::to_vec(&self.saved).map_err(|_| "无法保存 MCP 凭证。")?;
        if record != self.persisted {
            vault.write(key, Some(record.clone())).await?;
            self.persisted = record;
        }
        Ok(())
    }
}

#[derive(Default)]
struct State {
    loaded: bool,
    needs_login: bool,
    engine: Option<Engine>,
    latest: Option<Fingerprint>,
    last_forced: Option<Fingerprint>,
    force_refresh: bool,
}

struct PendingLogin {
    id: String,
    cancel: watch::Sender<bool>,
    committing: bool,
}

pub(crate) struct Account {
    pub(super) remote: Remote,
    key: String,
    vault: Arc<Vault>,
    state: AsyncMutex<State>,
    challenge: Mutex<Option<String>>,
    pending: Mutex<Option<PendingLogin>>,
}

impl Account {
    pub(super) fn new(remote: Remote, key: String, vault: Arc<Vault>) -> Self {
        Self {
            remote,
            key,
            vault,
            state: AsyncMutex::default(),
            challenge: Mutex::default(),
            pending: Mutex::default(),
        }
    }

    pub(super) async fn credential(&self) -> Result<Option<String>, String> {
        let mut state = self.state.lock().await;
        if !state.loaded {
            if let Some(record) = self.vault.read(&self.key).await? {
                let saved: Saved = serde_json::from_slice(&record)
                    .map_err(|_| "MCP 凭证格式无效，请重新登录。")?;
                let (mut manager, metadata) = self.discover(saved.challenge.as_deref()).await?;
                if metadata.issuer != saved.credentials.issuer {
                    state.needs_login = true;
                } else {
                    let mut client =
                        OAuthClientConfig::new(&saved.credentials.client_id, &saved.redirect_uri);
                    client.client_secret = saved.client_secret.clone();
                    manager
                        .configure_client(client)
                        .map_err(|_| "无法恢复 MCP 客户端授权。")?;
                    let store = InMemoryCredentialStore::new();
                    store
                        .save(saved.credentials.clone())
                        .await
                        .map_err(|_| "无法读取 MCP 凭证。")?;
                    manager.set_credential_store(store.clone());
                    state.engine = Some(Engine {
                        manager,
                        store,
                        saved,
                        persisted: record,
                    });
                }
            }
            state.loaded = true;
        }
        if state.needs_login {
            return Ok(None);
        }
        let forced = state.force_refresh;
        let Some(engine) = state.engine.as_mut() else {
            return Ok(None);
        };
        engine.persist(&self.vault, &self.key).await?;
        let refreshed = if forced {
            engine
                .manager
                .refresh_token()
                .await
                .map(|tokens| tokens.access_token().secret().to_owned())
        } else {
            engine.manager.get_access_token().await
        };
        match refreshed {
            Ok(token) => {
                // A rotated credential must be saved before it can be used upstream.
                let persisted = engine.persist(&self.vault, &self.key).await;
                let digest = fingerprint(&token);
                state.latest = Some(digest);
                if forced {
                    state.last_forced = Some(digest);
                }
                state.force_refresh = false;
                persisted?;
                Ok(Some(token))
            }
            Err(AuthError::AuthorizationRequired | AuthError::TokenRefreshRejected(_)) => {
                state.needs_login = true;
                Ok(None)
            }
            Err(_) => Err("MCP 授权暂时无法续期。".into()),
        }
    }

    pub(super) async fn rejected(
        &self,
        token: Option<&str>,
        challenge: Option<String>,
        refreshable: bool,
    ) {
        if let Some(challenge) = challenge {
            *self.challenge.lock().unwrap() = Some(challenge);
        }
        if let Some(token) = token {
            let mut state = self.state.lock().await;
            let digest = fingerprint(token);
            if state.latest == Some(digest) {
                if refreshable && state.last_forced != Some(digest) {
                    state.force_refresh = true;
                } else {
                    state.needs_login = true;
                }
            }
        }
    }

    pub(super) fn cancel(&self, id: Option<&str>) -> bool {
        let active = self.pending.lock().unwrap();
        if let Some(login) = active.as_ref()
            && !login.committing
            && id.is_none_or(|id| login.id == id)
        {
            login.cancel.send_replace(true);
            return true;
        }
        false
    }

    pub(crate) async fn status(&self) -> Result<&'static str, String> {
        if self.pending.lock().unwrap().is_some() {
            return Ok("authorizing");
        }
        let state = self.state.lock().await;
        if state.needs_login {
            return Ok("authorization_required");
        }
        let authorized = if state.loaded {
            state.engine.is_some()
        } else {
            self.vault.read(&self.key).await?.is_some()
        };
        Ok(if authorized {
            "authorized"
        } else {
            "signed_out"
        })
    }

    pub async fn logout(&self) -> Result<(), String> {
        self.cancel(None);
        let mut state = self.state.lock().await;
        self.vault.write(&self.key, None).await?;
        *state = State {
            loaded: true,
            ..State::default()
        };
        Ok(())
    }

    pub async fn login(
        &self,
        id: String,
        open: impl FnOnce(Url) -> Result<(), String>,
    ) -> Result<(), String> {
        if uuid::Uuid::parse_str(&id).is_err() {
            return Err("授权编号无效。".into());
        }
        let mut cancel = {
            let mut pending = self.pending.lock().unwrap();
            if pending.is_some() {
                return Err("此 MCP 服务器已有正在进行的授权。".into());
            }
            let (tx, rx) = watch::channel(false);
            *pending = Some(PendingLogin {
                id,
                cancel: tx,
                committing: false,
            });
            rx
        };
        let _pending = LoginGuard(&self.pending);
        let mut engine = tokio::select! {
            biased;
            _ = cancel.wait_for(|cancel| *cancel) => return Err("MCP 授权已取消。".into()),
            // RMCP's debug instrumentation includes the authorization code and token response.
            result = timeout(AUTHORIZATION_TIMEOUT, self.authorize(open).with_subscriber(Dispatch::none())) => result.map_err(|_| "MCP 授权等待超时。")??,
        };
        let mut state = self.state.lock().await;
        {
            let mut pending = self.pending.lock().unwrap();
            if *cancel.borrow() {
                return Err("MCP 授权已取消。".into());
            }
            if let Some(login) = pending.as_mut() {
                login.committing = true;
            }
        }
        // Once the callback is accepted, finish persisting before another action uses the account.
        engine.persist(&self.vault, &self.key).await?;
        *state = State {
            loaded: true,
            engine: Some(engine),
            ..State::default()
        };
        Ok(())
    }

    async fn authorize(
        &self,
        open: impl FnOnce(Url) -> Result<(), String>,
    ) -> Result<Engine, String> {
        let options = &self.remote.oauth;
        let challenge = self.challenge.lock().unwrap().clone();
        let (mut manager, metadata) = self.discover(challenge.as_deref()).await?;
        let (listener, redirect) = callback_address(options).await?;
        let defaults: Vec<_> = options
            .scope
            .as_deref()
            .unwrap_or("")
            .split_whitespace()
            .collect();
        let mut scopes = manager.select_initial_scopes(&defaults).await;
        for scope in defaults {
            if !scopes.iter().any(|value| value == scope) {
                scopes.push(scope.to_owned());
            }
        }
        let scope_refs: Vec<_> = scopes.iter().map(String::as_str).collect();
        let supports_cimd = metadata
            .additional_fields
            .get("client_id_metadata_document_supported")
            .and_then(serde_json::Value::as_bool)
            == Some(true);
        let redirect_uri = redirect.to_string();
        let cimd = options
            .client_metadata_url
            .as_ref()
            .filter(|_| supports_cimd && options.client_registration.as_deref() != Some("dcr"));
        let client = if let Some(id) = &options.client_id {
            let mut client = OAuthClientConfig::new(id, &redirect_uri).with_scopes(scopes.clone());
            client.client_secret = options.client_secret.clone();
            client
        } else if let Some(cimd) = cimd {
            let document = Url::parse(cimd).map_err(|_| "MCP 客户端元数据地址无效。")?;
            if document.scheme() != "https" || document.path() == "/" || !safe_url(&document, false)
            {
                return Err("MCP 客户端元数据需使用 HTTPS 文档地址。".into());
            }
            OAuthClientConfig::new(cimd, &redirect_uri).with_scopes(scopes.clone())
        } else if options.client_registration.as_deref() == Some("cimd") {
            return Err("此服务器需要可用的 Filo 客户端元数据文档。".into());
        } else {
            let previous = self
                .vault
                .read(&self.key)
                .await?
                .and_then(|value| serde_json::from_slice::<Saved>(&value).ok());
            if let Some(previous) = previous.filter(|saved| {
                saved.redirect_uri == redirect_uri && saved.credentials.issuer == metadata.issuer
            }) {
                let mut client =
                    OAuthClientConfig::new(previous.credentials.client_id, &redirect_uri)
                        .with_scopes(scopes.clone());
                client.client_secret = previous.client_secret;
                client
            } else {
                manager
                    .register_client(
                        options.client_name.as_deref().unwrap_or("Filo"),
                        &redirect_uri,
                        &scope_refs,
                    )
                    .await
                    .map_err(|_| "无法注册 MCP 客户端，请检查服务器授权设置。")?
            }
        };
        manager
            .configure_client(client.clone())
            .map_err(|_| "无法配置 MCP 授权客户端。")?;
        let store = InMemoryCredentialStore::new();
        manager.set_credential_store(store.clone());
        let authorization = Url::parse(
            &manager
                .get_authorization_url(&scope_refs)
                .await
                .map_err(|_| "无法生成 MCP 授权地址。")?,
        )
        .map_err(|_| "MCP 授权地址无效。")?;
        let state = authorization
            .query_pairs()
            .find(|(name, _)| name == "state")
            .ok_or("MCP 授权缺少验证参数。")?
            .1
            .into_owned();
        open(authorization)?;
        let callback = wait_callback(listener, &redirect, &state, &metadata).await?;
        manager
            .exchange_code_for_token_with_issuer(&callback.code, &state, callback.issuer.as_deref())
            .await
            .map_err(|_| "无法完成 MCP 授权，请重新登录。")?;
        let credentials = store
            .load()
            .await
            .map_err(|_| "无法读取 MCP 授权结果。")?
            .ok_or("MCP 返回的授权凭证缺失。")?;
        Ok(Engine {
            manager,
            store,
            saved: Saved {
                credentials,
                client_secret: client.client_secret,
                redirect_uri,
                challenge,
            },
            persisted: Vec::new(),
        })
    }

    async fn discover(
        &self,
        challenge: Option<&str>,
    ) -> Result<(AuthorizationManager, AuthorizationMetadata), String> {
        let mut manager = AuthorizationManager::new(self.remote.url.clone())
            .await
            .map_err(|_| "无法初始化 MCP 授权。")?;
        let local = is_loopback(&self.remote.url);
        let metadata = if let Some(configured) = &self.remote.oauth.auth_server_metadata_url {
            let url = Url::parse(configured).map_err(|_| "MCP 授权元数据地址无效。")?;
            if !safe_url(&url, local) {
                return Err("MCP 授权元数据地址无效。".into());
            }
            explicit_metadata(url).await?
        } else {
            let resolution = manager
                .resolve_metadata_from_challenge(challenge)
                .await
                .map_err(|_| "无法发现 MCP 授权服务器。")?;
            if resolution.source == AuthorizationMetadataSource::LegacyEndpointFallback {
                return Err("此 MCP 服务器没有提供可用的 OAuth 元数据。".into());
            }
            resolution.metadata
        };
        for value in [
            Some(&metadata.authorization_endpoint),
            Some(&metadata.token_endpoint),
            metadata.issuer.as_ref(),
            metadata.registration_endpoint.as_ref(),
        ]
        .into_iter()
        .flatten()
        {
            if !Url::parse(value).is_ok_and(|url| safe_url(&url, local)) {
                return Err("MCP 授权端点须使用 HTTPS。".into());
            }
        }
        if metadata.issuer.is_none()
            || !metadata
                .code_challenge_methods_supported
                .as_ref()
                .is_some_and(|methods| methods.iter().any(|method| method == "S256"))
        {
            return Err("MCP 授权服务器须声明发行方并支持 PKCE S256。".into());
        }
        manager.set_metadata(metadata.clone());
        Ok((manager, metadata))
    }
}

struct LoginGuard<'a>(&'a Mutex<Option<PendingLogin>>);

impl Drop for LoginGuard<'_> {
    fn drop(&mut self) {
        self.0.lock().unwrap().take();
    }
}

pub(super) fn is_loopback(url: &Url) -> bool {
    url.host_str().is_some_and(|host| {
        host == "localhost"
            || host
                .trim_matches(['[', ']'])
                .parse::<IpAddr>()
                .is_ok_and(|addr| addr.is_loopback())
    })
}

fn safe_url(url: &Url, allow_loopback: bool) -> bool {
    (url.scheme() == "https" || (allow_loopback && url.scheme() == "http" && is_loopback(url)))
        && url.host().is_some()
        && url.username().is_empty()
        && url.password().is_none()
        && url.fragment().is_none()
}

async fn explicit_metadata(url: Url) -> Result<AuthorizationMetadata, String> {
    let mut client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(12));
    if is_loopback(&url) {
        client = client.no_proxy();
    }
    let client = client.build().map_err(|_| "无法读取 MCP 授权元数据。")?;
    let mut response = client
        .get(url)
        .send()
        .await
        .map_err(|_| "无法读取 MCP 授权元数据。")?;
    if !response.status().is_success() {
        return Err("无法读取 MCP 授权元数据。".into());
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| "无法读取 MCP 授权元数据。")?
    {
        if bytes.len() + chunk.len() > 256 * 1024 {
            return Err("MCP 授权元数据过大。".into());
        }
        bytes.extend(chunk);
    }
    serde_json::from_slice(&bytes).map_err(|_| "MCP 授权元数据格式无效。".into())
}

async fn callback_address(options: &Options) -> Result<(TcpListener, Url), String> {
    let mut url = Url::parse(
        options
            .callback_url
            .as_deref()
            .unwrap_or("http://127.0.0.1/callback"),
    )
    .map_err(|_| "MCP 回调地址无效。")?;
    if url.scheme() != "http"
        || !is_loopback(&url)
        || !safe_url(&url, true)
        || url.query().is_some()
    {
        return Err("MCP 回调需使用本机回环地址。".into());
    }
    let ip = url
        .host_str()
        .and_then(|host| host.trim_matches(['[', ']']).parse::<IpAddr>().ok())
        .unwrap_or(IpAddr::V4(Ipv4Addr::LOCALHOST));
    let port = url.port().or(options.callback_port).unwrap_or(0);
    let listener = TcpListener::bind(SocketAddr::new(ip, port))
        .await
        .map_err(|_| "无法监听 MCP 登录回调端口。")?;
    url.set_port(Some(
        listener
            .local_addr()
            .map_err(|_| "无法读取回调地址。")?
            .port(),
    ))
    .map_err(|_| "无法设置回调端口。")?;
    Ok((listener, url))
}

struct Callback {
    code: String,
    issuer: Option<String>,
}

async fn wait_callback(
    listener: TcpListener,
    redirect: &Url,
    state: &str,
    metadata: &AuthorizationMetadata,
) -> Result<Callback, String> {
    let (send, mut receive) = oneshot::channel();
    let send = Arc::new(Mutex::new(Some(send)));
    let redirect = Arc::new(redirect.clone());
    let state = Arc::<str>::from(state);
    let issuer = Arc::<str>::from(metadata.issuer.as_deref().unwrap_or(""));
    let require_issuer = metadata
        .additional_fields
        .get("authorization_response_iss_parameter_supported")
        .and_then(serde_json::Value::as_bool)
        == Some(true);
    let mut connections = JoinSet::new();
    loop {
        tokio::select! {
            result = &mut receive => return result.map_err(|_| "MCP 回调已关闭。")?,
            Some(_) = connections.join_next(), if !connections.is_empty() => {},
            accepted = listener.accept(), if connections.len() < 16 => {
                let (socket, _) = accepted.map_err(|_| "无法接收 MCP 回调。")?;
                let send = Arc::clone(&send);
                let redirect = Arc::clone(&redirect);
                let state = Arc::clone(&state);
                let issuer = Arc::clone(&issuer);
                connections.spawn(async move {
                    let callback = Arc::new(Mutex::new(None));
                    let received = Arc::clone(&callback);
                    let _ = timeout(Duration::from_secs(8), http1::Builder::new().keep_alive(false).serve_connection(
                        TokioIo::new(socket), service_fn(move |request| {
                            let (response, result) = callback_response(request, &redirect, &state, &issuer, require_issuer);
                            if result.is_some() { *received.lock().unwrap() = result; }
                            std::future::ready(Ok::<_, io::Error>(response))
                        }),
                    )).await;
                    if let Some(result) = callback.lock().unwrap().take() && let Some(send) = send.lock().unwrap().take() {
                        let _ = send.send(result);
                    }
                });
            }
        }
    }
}

fn callback_response(
    request: Request<Incoming>,
    redirect: &Url,
    state: &str,
    issuer: &str,
    require_issuer: bool,
) -> (Response<Full<Bytes>>, Option<Result<Callback, String>>) {
    let mut host = redirect.host_str().unwrap_or("").to_owned();
    if let Some(port) = redirect.port() {
        host.push_str(&format!(":{port}"));
    }
    let result = if request.method() == Method::GET
        && request.uri().path() == redirect.path()
        && request
            .headers()
            .get("host")
            .and_then(|value| value.to_str().ok())
            == Some(host.as_str())
    {
        request.uri().query().and_then(|query| {
            if query.len() > 8192 {
                return None;
            }
            let url = redirect.join(&format!("?{query}")).ok()?;
            let mut values = HashMap::new();
            for (name, value) in url.query_pairs() {
                if matches!(name.as_ref(), "state" | "code" | "iss" | "error")
                    && values.insert(name, value).is_some()
                {
                    return None;
                }
            }
            let returned_state = values.remove("state")?;
            if !bool::from(returned_state.as_bytes().ct_eq(state.as_bytes())) {
                return None;
            }
            let returned_issuer = values.remove("iss").map(|value| value.into_owned());
            if returned_issuer
                .as_deref()
                .is_some_and(|value| value != issuer)
                || (require_issuer && returned_issuer.is_none())
            {
                return None;
            }
            if values.contains_key("error") {
                return Some(Err("授权服务器未完成 MCP 登录。".into()));
            }
            let code = values.remove("code")?.into_owned();
            (!code.is_empty()).then_some(Ok(Callback {
                code,
                issuer: returned_issuer,
            }))
        })
    } else {
        None
    };
    let (status, message) = match &result {
        Some(Ok(_)) => (StatusCode::OK, "已收到授权，请返回 Filo。"),
        Some(Err(_)) => (StatusCode::BAD_REQUEST, "授权未完成，请返回 Filo。"),
        None => (StatusCode::BAD_REQUEST, "此回调无效，请返回 Filo。"),
    };
    let response = Response::builder()
        .status(status)
        .header("Content-Type", "text/plain; charset=utf-8")
        .header("Cache-Control", "no-store")
        .header("Referrer-Policy", "no-referrer")
        .body(Full::new(Bytes::from_static(message.as_bytes())))
        .expect("fixed callback response");
    (response, result)
}
