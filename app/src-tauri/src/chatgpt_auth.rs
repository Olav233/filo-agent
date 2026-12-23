//! Sign in with ChatGPT. Only the host and its model proxy can read tokens.

use std::{
    collections::{HashMap, HashSet},
    fs, io,
    path::Path,
    sync::Arc,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use reqwest::{Client, Response, StatusCode, Url};
use ring::{digest, signature};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::Value;
use subtle::ConstantTimeEq;
use tokio::{
    net::TcpListener,
    sync::{Mutex, watch},
    time::{sleep, timeout},
};

mod codex;
pub(crate) fn codex_fallback_models() -> Vec<PlanModel> {
    codex::codex_fallback_models()
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum LoginRoute {
    #[default]
    Official,
    Codex,
}

pub(crate) const RESOURCE: &str = "https://api.openai.com/v1";
pub(crate) const CONTEXT_WINDOW: u64 = 128_000;
pub(crate) const MAX_TOKENS: u64 = 8192;
const ISSUER: &str = "https://auth.openai.com";
const AUTHORIZE: &str = "https://auth.openai.com/api/accounts/authorize";
const TOKEN: &str = "https://auth.openai.com/api/accounts/oauth/token";
const JWKS: &str = "https://auth.openai.com/.well-known/jwks.json";
const REVOKE: &str = "https://auth.openai.com/api/accounts/oauth/revoke";
const CALLBACK: &str = "/auth/callback";
const PLAN_SCOPE: &str = "chatgpt.tokens.use.direct";
const SCOPE: &str = "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct";

pub(crate) const AVAILABLE: bool = cfg!(any(target_os = "macos", windows));

#[derive(Clone, Serialize, Deserialize)]
pub(crate) struct Identity {
    pub(crate) client_id: String,
    pub(crate) subject: String,
    pub(crate) email: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) codex_account: Option<String>,
}

impl Identity {
    pub(crate) fn route(&self) -> LoginRoute {
        if self.client_id == codex::CLIENT {
            LoginRoute::Codex
        } else {
            LoginRoute::Official
        }
    }

    pub(crate) fn same_codex_account(&self, other: &Self) -> bool {
        self.route() == LoginRoute::Codex
            && other.route() == LoginRoute::Codex
            && self.codex_account.is_some()
            && self.codex_account == other.codex_account
            && self.subject == other.subject
    }

    pub(crate) fn permitted(&self, tokens: &Tokens) -> bool {
        if tokens.route != self.route() {
            return false;
        }
        match self.route() {
            LoginRoute::Official => self.codex_account.is_none() && tokens.permits_plan(),
            LoginRoute::Codex => {
                self.codex_account.is_some() && !tokens.permits_plan() && !tokens.access.is_empty()
            }
        }
    }
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PlanModel {
    pub(crate) id: String,
    pub(crate) name: String,
    pub(crate) context_window: u64,
    // Missing on older catalogs. An explicit text-only list always takes priority.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) vision: Option<bool>,
    /// The reasoning efforts the plan lists for this model, in its order. Accounts saved before
    /// this field existed load with none; the refresh at start-up fills it in.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub(crate) reasoning_levels: Vec<String>,
}

impl PlanModel {
    pub(crate) fn accepts_images(&self, route: LoginRoute) -> bool {
        self.vision.unwrap_or_else(|| {
            route == LoginRoute::Codex && codex::FALLBACK_MODELS.iter().any(|m| m.0 == self.id)
        })
    }
}

/// Efforts Filo can offer: `none` is its "off", the rest share Filo's level names. Plan-only
/// presets such as `ultra` or `persistent` are left out.
const REASONING_EFFORTS: [&str; 7] = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];

fn reasoning_levels(model: &Value) -> Vec<String> {
    let mut levels: Vec<String> = Vec::new();
    for effort in model["supported_reasoning_levels"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|level| level["effort"].as_str())
    {
        if REASONING_EFFORTS.contains(&effort) && !levels.iter().any(|known| known == effort) {
            levels.push(effort.into());
        }
    }
    levels
}

#[derive(Deserialize)]
struct TokenResponse {
    access_token: Option<String>,
    refresh_token: Option<String>,
    id_token: Option<String>,
    token_type: Option<String>,
    expires_in: Option<u64>,
    scope: Option<String>,
    earliest_refresh_at: Option<Value>,
}

#[derive(Serialize, Deserialize)]
pub(crate) struct Tokens {
    #[serde(default)]
    route: LoginRoute,
    access: String,
    refresh: Option<String>,
    id: Option<String>,
    scope: String,
    expires: u64,
    earliest_refresh: Option<u64>,
}

impl Tokens {
    fn from_exchange(response: TokenResponse, previous: Option<&Self>) -> Option<Self> {
        let valid = |value: &str| {
            !value.is_empty()
                && value.len() <= 64_000
                && value.bytes().all(|byte| (0x21..=0x7e).contains(&byte))
        };
        let scope = response
            .scope
            .or_else(|| previous.map(|tokens| tokens.scope.clone()))
            .unwrap_or_default();
        let has_plan = scope
            .split_ascii_whitespace()
            .any(|entry| entry == PLAN_SCOPE);
        let access = response.access_token.unwrap_or_default();
        let lifetime = response.expires_in.unwrap_or_default();
        if (has_plan || !access.is_empty())
            && (!response
                .token_type
                .as_deref()
                .is_some_and(|value| value.eq_ignore_ascii_case("bearer"))
                || !valid(&access)
                || !(1..=86_400).contains(&lifetime))
        {
            return None;
        }
        if response
            .refresh_token
            .as_deref()
            .is_some_and(|value| !valid(value))
        {
            return None;
        }
        Some(Self {
            route: LoginRoute::Official,
            access,
            // A replacement is required because the previous refresh token may already be used.
            refresh: response.refresh_token,
            id: previous
                .and_then(|tokens| tokens.id.clone())
                .or(response.id_token),
            scope,
            expires: unix_time() + lifetime,
            earliest_refresh: response.earliest_refresh_at.and_then(|value| {
                value.as_u64().or_else(|| {
                    u64::try_from(
                        chrono::DateTime::parse_from_rfc3339(value.as_str()?)
                            .ok()?
                            .timestamp(),
                    )
                    .ok()
                })
            }),
        })
    }

    pub(crate) fn permits_plan(&self) -> bool {
        self.scope
            .split_ascii_whitespace()
            .any(|scope| scope == PLAN_SCOPE)
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum PlanAccess {
    Connected,
    NeedsLogin,
    PlanDisabled,
    Unavailable,
}

impl PlanAccess {
    pub(crate) fn status(self) -> &'static str {
        match self {
            Self::Connected => "connected",
            Self::NeedsLogin => "needs-login",
            Self::PlanDisabled => "plan-disabled",
            Self::Unavailable => "unavailable",
        }
    }

    pub(crate) fn message(self) -> &'static str {
        match self {
            Self::Connected => "ChatGPT 套餐已连接。",
            Self::NeedsLogin => "ChatGPT 登录已失效，请重新授权。",
            Self::PlanDisabled => "这个账号没有允许 Filo 使用 ChatGPT 套餐。",
            Self::Unavailable => "暂时无法访问 ChatGPT 授权服务，请稍后重试。",
        }
    }
}

struct Session {
    tokens: Option<Tokens>,
    failed: Option<(Instant, PlanAccess)>,
    needs_login: bool,
    needs_save: bool,
}

pub(crate) struct PlanSession {
    identity: Identity,
    reference: String,
    client: Client,
    state: Mutex<Session>,
    pub(crate) catalog_refresh: Mutex<()>,
    #[cfg(test)]
    pub(crate) test_catalog: Option<String>,
    status: watch::Sender<PlanAccess>,
    #[cfg(test)]
    test_endpoint: Option<String>,
}

impl PlanSession {
    pub(crate) fn load(
        client: Client,
        identity: Identity,
        reference: String,
    ) -> Result<Arc<Self>, String> {
        let tokens = read_tokens(&reference)?;
        if tokens.route != identity.route()
            || (tokens.route == LoginRoute::Codex && !codex::matches(&tokens.access, &identity))
        {
            return Err("登录方式或账号不匹配，请重新授权。".into());
        }
        Ok(Self::new(client, identity, reference, tokens))
    }

    fn new(client: Client, identity: Identity, reference: String, tokens: Tokens) -> Arc<Self> {
        let status = if identity.permitted(&tokens) {
            PlanAccess::Connected
        } else {
            PlanAccess::PlanDisabled
        };
        Arc::new(Self {
            identity,
            reference,
            client,
            catalog_refresh: Mutex::new(()),
            #[cfg(test)]
            test_catalog: None,
            state: Mutex::new(Session {
                tokens: Some(tokens),
                failed: None,
                needs_login: false,
                needs_save: false,
            }),
            status: watch::channel(status).0,
            #[cfg(test)]
            test_endpoint: None,
        })
    }

    #[cfg(test)]
    pub(crate) fn fixture(expired: bool, token_endpoint: Option<String>) -> Arc<Self> {
        let mut session = Self::new(
            Client::builder().no_proxy().build().unwrap(),
            Identity {
                client_id: "oaiapp_fixture".into(),
                subject: "fixture".into(),
                email: String::new(),
                codex_account: None,
            },
            String::new(),
            Tokens {
                route: LoginRoute::Official,
                access: "synthetic-access".into(),
                refresh: Some("synthetic-refresh".into()),
                id: None,
                scope: PLAN_SCOPE.into(),
                expires: if expired { 0 } else { unix_time() + 600 },
                earliest_refresh: None,
            },
        );
        Arc::get_mut(&mut session).unwrap().test_endpoint = token_endpoint;
        session
    }

    fn token_endpoint(&self) -> &str {
        #[cfg(test)]
        if let Some(endpoint) = &self.test_endpoint {
            return endpoint;
        }
        if self.is_codex() { codex::TOKEN } else { TOKEN }
    }

    fn persist(&self, tokens: &Tokens) -> Result<(), String> {
        #[cfg(test)]
        if self.reference.is_empty() {
            return Ok(());
        }
        save_tokens(&self.reference, tokens)
    }

    pub(crate) fn status(&self) -> PlanAccess {
        *self.status.borrow()
    }

    pub(crate) async fn access(&self) -> Result<String, PlanAccess> {
        let mut state = self.state.lock().await;
        if state.needs_login {
            return Err(PlanAccess::NeedsLogin);
        }
        if state.needs_save {
            let tokens = state.tokens.as_ref().ok_or(PlanAccess::NeedsLogin)?;
            self.persist(tokens).map_err(|_| PlanAccess::Unavailable)?;
            let status = if self.identity.permitted(tokens) {
                PlanAccess::Connected
            } else {
                PlanAccess::PlanDisabled
            };
            state.needs_save = false;
            self.status.send_replace(status);
        }
        let tokens = state.tokens.as_ref().ok_or(PlanAccess::NeedsLogin)?;
        if !self.identity.permitted(tokens) {
            return Err(PlanAccess::PlanDisabled);
        }
        let now = unix_time();
        let still_valid = tokens.expires > now;
        if still_valid
            && (tokens.expires > now + 60 || tokens.earliest_refresh.is_some_and(|time| time > now))
        {
            return Ok(tokens.access.clone());
        }
        if let Some((retry_at, issue)) = state.failed
            && retry_at > Instant::now()
        {
            return if still_valid {
                Ok(tokens.access.clone())
            } else {
                Err(issue)
            };
        }
        let Some(refresh) = tokens.refresh.as_deref() else {
            if still_valid {
                return Ok(tokens.access.clone());
            }
            state.needs_login = true;
            self.status.send_replace(PlanAccess::NeedsLogin);
            return Err(PlanAccess::NeedsLogin);
        };
        let mut params = vec![
            ("grant_type", "refresh_token"),
            ("client_id", self.identity.client_id.as_str()),
            ("refresh_token", refresh),
        ];
        if !self.is_codex() {
            params.push(("resource", RESOURCE));
        }
        let response = exchange(&self.client, self.token_endpoint(), &params).await;
        let next = match response {
            Ok(response) if self.is_codex() => {
                let Some((_, rotated)) = codex::credentials(response, Some(&self.identity)) else {
                    state.needs_login = true;
                    self.status.send_replace(PlanAccess::NeedsLogin);
                    return Err(PlanAccess::NeedsLogin);
                };
                Some(rotated)
            }
            Ok(response) => Tokens::from_exchange(response, Some(tokens)),
            Err(ExchangeError::Rejected) => {
                state.needs_login = true;
                self.status.send_replace(PlanAccess::NeedsLogin);
                return Err(PlanAccess::NeedsLogin);
            }
            Err(ExchangeError::Unavailable) => None,
        };
        let Some(next) = next else {
            let result = if still_valid {
                Ok(tokens.access.clone())
            } else {
                Err(PlanAccess::Unavailable)
            };
            state.failed = Some((
                Instant::now() + Duration::from_secs(10),
                PlanAccess::Unavailable,
            ));
            if !still_valid {
                self.status.send_replace(PlanAccess::Unavailable);
            }
            return result;
        };
        // Keep the rotated credentials in memory even if a temporary storage error occurs.
        // This avoids attempting another exchange with the already-used refresh token.
        let stored = self.persist(&next).is_ok();
        let permitted = self.identity.permitted(&next);
        let access = next.access.clone();
        state.tokens = Some(next);
        state.failed = None;
        state.needs_save = !stored;
        self.status.send_replace(if !permitted {
            PlanAccess::PlanDisabled
        } else if !stored {
            PlanAccess::Unavailable
        } else {
            PlanAccess::Connected
        });
        if !stored {
            Err(PlanAccess::Unavailable)
        } else if permitted {
            Ok(access)
        } else {
            Err(PlanAccess::PlanDisabled)
        }
    }

    pub(crate) async fn models(&self) -> Result<Vec<PlanModel>, String> {
        let access = self
            .access()
            .await
            .map_err(|issue| issue.message().to_owned())?;
        if self.is_codex() {
            let endpoint = codex::CATALOG;
            #[cfg(test)]
            let endpoint = self.test_catalog.as_deref().unwrap_or(endpoint);
            return codex::fetch_models(&self.client, &self.identity, &access, endpoint)
                .await
                .map_err(|_| "Codex 模型目录刷新失败，已保留现有列表。".to_owned());
        }
        match list_models(&self.client, &access).await {
            Ok(models) => Ok(models),
            Err(issue) => {
                if issue == PlanAccess::NeedsLogin {
                    self.reject_access(&access).await;
                }
                Err(issue.message().into())
            }
        }
    }

    pub(crate) async fn reject_access(&self, used: &str) {
        let mut state = self.state.lock().await;
        if state
            .tokens
            .as_ref()
            .is_some_and(|tokens| tokens.access == used)
        {
            state.needs_login = true;
            self.status.send_replace(PlanAccess::NeedsLogin);
        }
    }

    pub(crate) async fn end(&self) -> bool {
        let tokens = {
            let mut state = self.state.lock().await;
            state.needs_login = true;
            self.status.send_replace(PlanAccess::NeedsLogin);
            state.tokens.take()
        };
        let Some(tokens) = tokens else { return true };
        let confirmed = if self.is_codex() {
            false
        } else if let Some(refresh) = tokens.refresh.as_deref() {
            revoke(&self.client, &self.identity.client_id, refresh).await
        } else {
            true
        };
        let deleted = delete_tokens(&self.reference);
        confirmed && deleted
    }

    pub(crate) async fn retire(&self) {
        let mut state = self.state.lock().await;
        state.needs_login = true;
        self.status.send_replace(PlanAccess::NeedsLogin);
        state.tokens = None;
        let _ = delete_tokens(&self.reference);
    }
}

type Pending = Mutex<Option<(String, watch::Sender<bool>)>>;

pub(crate) struct ChatGptAuth {
    pub(crate) client: Client,
    host_path: std::path::PathBuf,
    pending: Pending,
}

impl ChatGptAuth {
    pub(crate) fn open(data: &Path) -> io::Result<Self> {
        let client = Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(8))
            .timeout(Duration::from_secs(15))
            .build()
            .map_err(io::Error::other)?;
        Ok(Self {
            client,
            host_path: data.join("chatgpt-host-id"),
            pending: Mutex::new(None),
        })
    }

    pub(crate) async fn begin(&self, id: &str) -> Result<watch::Receiver<bool>, String> {
        if !AVAILABLE {
            return Err("此预览尚未接入当前系统的账号凭证存储。".into());
        }
        if uuid::Uuid::parse_str(id).is_err() {
            return Err("登录编号无效。".into());
        }
        let mut pending = self.pending.lock().await;
        if pending.is_some() {
            return Err("已有一个进行中的登录。".into());
        }
        let (tx, rx) = watch::channel(false);
        *pending = Some((id.to_owned(), tx));
        Ok(rx)
    }

    pub(crate) async fn cancel(&self, id: &str) {
        if let Some((current, tx)) = self.pending.lock().await.as_ref()
            && current == id
        {
            tx.send_replace(true);
        }
    }

    pub(crate) async fn finish(&self, id: &str) -> bool {
        let mut pending = self.pending.lock().await;
        if pending.as_ref().is_none_or(|(current, _)| current != id) {
            return false;
        }
        !*pending.take().expect("matched attempt").1.borrow()
    }

    pub(crate) async fn login(
        &self,
        route: LoginRoute,
        existing: Option<&Identity>,
        open: impl FnOnce(Url) -> Result<(), String>,
    ) -> Result<SignIn, String> {
        if existing.map_or(route, Identity::route) == LoginRoute::Codex {
            return codex::login(&self.client, existing, open).await;
        }
        let host = self.host_id()?;
        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .map_err(|_| "无法启动登录回调。")?;
        let port = listener
            .local_addr()
            .map_err(|_| "无法读取登录回调地址。")?
            .port();
        let redirect = format!("http://127.0.0.1:{port}{CALLBACK}");
        let state = random_parameter()?;
        let nonce = random_parameter()?;
        let verifier = random_parameter()?;
        let challenge =
            URL_SAFE_NO_PAD.encode(digest::digest(&digest::SHA256, verifier.as_bytes()));
        let mut url = Url::parse(AUTHORIZE).expect("fixed authorization URL");
        {
            let mut query = url.query_pairs_mut();
            query.extend_pairs([
                (
                    "client_id",
                    existing.map_or("dynamic_agent_client", |identity| &identity.client_id),
                ),
                ("ext_agent_host_id", &host),
                ("redirect_uri", &redirect),
                ("state", &state),
                ("nonce", &nonce),
                ("code_challenge", &challenge),
                ("code_challenge_method", "S256"),
                ("scope", SCOPE),
                ("resource", RESOURCE),
                ("response_type", "code"),
            ]);
            if let Some(identity) = existing {
                if !identity.email.is_empty() {
                    query.append_pair("login_hint", &identity.email);
                }
            } else {
                query.append_pair("agent_name_hint", "Filo");
            }
        }
        open(url)?;
        let authorization = timeout(
            Duration::from_secs(180),
            wait_callback(
                listener,
                &state,
                existing.map(|value| value.client_id.as_str()),
            ),
        )
        .await
        .map_err(|_| "登录等待超时，请重试。")??;
        let response = exchange(
            &self.client,
            TOKEN,
            &[
                ("grant_type", "authorization_code"),
                ("client_id", &authorization.client_id),
                ("code", &authorization.code),
                ("code_verifier", &verifier),
                ("redirect_uri", &redirect),
                ("resource", RESOURCE),
            ],
        )
        .await
        .map_err(|_| "无法完成 ChatGPT 授权，请重新登录。")?;
        let tokens = Tokens::from_exchange(response, None).ok_or("授权响应缺少有效凭证。")?;
        let id_token = tokens.id.as_deref().ok_or("授权响应缺少身份凭证。")?;
        let keys: Jwks = read_json(
            self.client
                .get(JWKS)
                .send()
                .await
                .map_err(|_| "无法取得 OpenAI 登录公钥。")?,
        )
        .await
        .map_err(|_| "无法取得 OpenAI 登录公钥。")?;
        let claims = verified_id(
            id_token,
            &keys,
            &authorization.client_id,
            &nonce,
            unix_time(),
        )
        .ok_or("无法验证 ChatGPT 登录身份。")?;
        if existing.is_some_and(|value| value.subject != claims.subject) {
            return Err("返回的账号与所选账号不同，请重新登录。".into());
        }
        let (models, notice) = if tokens.permits_plan() {
            match list_models(&self.client, &tokens.access).await {
                Ok(models) if !models.is_empty() => (models, None),
                Ok(_) => (
                    Vec::new(),
                    Some("这个账号暂时没有可用的 ChatGPT 套餐模型。".into()),
                ),
                Err(error) => (Vec::new(), Some(error.message().into())),
            }
        } else {
            (Vec::new(), Some(PlanAccess::PlanDisabled.message().into()))
        };
        Ok(SignIn {
            identity: Identity {
                client_id: authorization.client_id,
                subject: claims.subject,
                email: claims.email.unwrap_or_default(),
                codex_account: None,
            },
            tokens,
            models,
            notice,
        })
    }

    fn host_id(&self) -> Result<String, String> {
        match fs::read_to_string(&self.host_path) {
            Ok(id) if id.starts_with("urn:uuid:") && uuid::Uuid::parse_str(&id[9..]).is_ok() => {
                return Ok(id);
            }
            Ok(_) => return Err("Filo 的 ChatGPT 主机标识无效。".into()),
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(_) => return Err("无法读取 Filo 的 ChatGPT 主机标识。".into()),
        }
        let id = format!("urn:uuid:{}", uuid::Uuid::new_v4());
        let folder = self.host_path.parent().expect("host ID has parent");
        use std::io::Write;
        let mut file = tempfile::NamedTempFile::new_in(folder)
            .map_err(|_| "无法保存 Filo 的 ChatGPT 主机标识。")?;
        file.write_all(id.as_bytes())
            .and_then(|()| file.as_file().sync_all())
            .map_err(|_| "无法保存 Filo 的 ChatGPT 主机标识。")?;
        file.persist_noclobber(&self.host_path)
            .map_err(|_| "无法保存 Filo 的 ChatGPT 主机标识。")?;
        Ok(id)
    }
}

pub(crate) struct SignIn {
    pub(crate) identity: Identity,
    pub(crate) tokens: Tokens,
    pub(crate) models: Vec<PlanModel>,
    pub(crate) notice: Option<String>,
}

pub(crate) fn store_session(
    client: Client,
    identity: Identity,
    reference: String,
    tokens: Tokens,
) -> Result<Arc<PlanSession>, String> {
    save_tokens(&reference, &tokens)?;
    Ok(PlanSession::new(client, identity, reference, tokens))
}

pub(crate) fn discard_session(reference: &str) {
    let _ = delete_tokens(reference);
}

pub(crate) fn random_parameter() -> Result<String, String> {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).map_err(|_| "无法初始化本次授权。")?;
    Ok(URL_SAFE_NO_PAD.encode(bytes))
}

fn unix_time() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

struct Authorization {
    code: String,
    client_id: String,
}

fn parse_callback(
    target: &str,
    expected: &str,
    existing: Option<&str>,
) -> Result<Option<Authorization>, String> {
    let Some(query) = target
        .strip_prefix(CALLBACK)
        .and_then(|s| s.strip_prefix('?'))
    else {
        return Ok(None);
    };
    let url = Url::parse(&format!("http://127.0.0.1{CALLBACK}?{query}"))
        .map_err(|_| "登录回调格式无效。")?;
    let mut params = HashMap::new();
    for (key, value) in url.query_pairs() {
        if params.insert(key, value).is_some() {
            return Err("登录回调包含重复参数。".into());
        }
    }
    let state = params.get("state").ok_or("登录回调缺少状态。")?;
    if !bool::from(state.as_bytes().ct_eq(expected.as_bytes())) {
        return Err("登录回调与本次授权请求不匹配。".into());
    }
    if params.contains_key("error") {
        return Err("ChatGPT 授权未完成。".into());
    }
    let code = params
        .get("code")
        .filter(|code| !code.is_empty())
        .ok_or("登录回调缺少授权码。")?;
    let returned = params.get("client_id").map(std::borrow::Cow::as_ref);
    let client_id = match (existing, returned) {
        (Some(expected), Some(actual)) if expected != actual => {
            return Err("登录回调对应的授权客户端不一致。".into());
        }
        (Some(expected), _) => expected,
        (None, Some(actual)) if actual.starts_with("oaiapp_") && actual.len() <= 256 => actual,
        _ => return Err("登录回调缺少 Filo 的授权客户端编号。".into()),
    };
    Ok(Some(Authorization {
        code: code.to_string(),
        client_id: client_id.to_owned(),
    }))
}

async fn wait_callback(
    listener: TcpListener,
    state: &str,
    existing: Option<&str>,
) -> Result<Authorization, String> {
    wait_loopback(listener, |target| parse_callback(target, state, existing)).await
}

pub(crate) async fn wait_loopback<T>(
    listener: TcpListener,
    parse: impl Fn(&str) -> Result<Option<T>, String>,
) -> Result<T, String> {
    loop {
        let (stream, _) = listener
            .accept()
            .await
            .map_err(|_| "无法接收浏览器登录回调。")?;
        let captured = std::sync::Mutex::new(Ok(None));
        let handler =
            hyper::service::service_fn(|request: hyper::Request<hyper::body::Incoming>| {
                let result = if request.method() == hyper::Method::GET {
                    request
                        .uri()
                        .path_and_query()
                        .map_or(Ok(None), |target| parse(target.as_str()))
                } else {
                    Ok(None)
                };
                let (status, body) = match &result {
                    Ok(Some(_)) => (
                        200,
                        "Filo received the response. Return to Filo to complete sign-in.",
                    ),
                    Err(_) => (400, "Sign-in was not completed. Return to Filo."),
                    Ok(None) => (404, "Not found."),
                };
                *captured.lock().unwrap() = result;
                std::future::ready(Ok::<_, std::convert::Infallible>(
                    hyper::Response::builder()
                        .status(status)
                        .header("Content-Type", "text/plain; charset=utf-8")
                        .header("Cache-Control", "no-store")
                        .header("Referrer-Policy", "no-referrer")
                        .body(http_body_util::Full::new(hyper::body::Bytes::from_static(
                            body.as_bytes(),
                        )))
                        .expect("fixed callback response"),
                ))
            });
        let mut server = hyper::server::conn::http1::Builder::new();
        server.keep_alive(false).max_buf_size(8192);
        let _ = timeout(
            Duration::from_secs(5),
            server.serve_connection(hyper_util::rt::TokioIo::new(stream), handler),
        )
        .await;
        if let Some(authorization) = captured.into_inner().unwrap()? {
            return Ok(authorization);
        }
    }
}

enum ExchangeError {
    Rejected,
    Unavailable,
}

pub(crate) fn form_body(values: &[(&str, &str)]) -> String {
    let mut url = Url::parse(ISSUER).expect("fixed issuer");
    url.query_pairs_mut().extend_pairs(values.iter().copied());
    url.query().unwrap_or_default().to_owned()
}

async fn exchange(
    client: &Client,
    endpoint: &str,
    values: &[(&str, &str)],
) -> Result<TokenResponse, ExchangeError> {
    let response = client
        .post(endpoint)
        .header(
            reqwest::header::CONTENT_TYPE,
            "application/x-www-form-urlencoded",
        )
        .body(form_body(values))
        .send()
        .await
        .map_err(|_| ExchangeError::Unavailable)?;
    if matches!(
        response.status(),
        StatusCode::BAD_REQUEST | StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN
    ) {
        let error: Value = read_body(response).await.unwrap_or_default();
        return Err(
            if matches!(
                error["error"].as_str(),
                Some("invalid_grant" | "invalid_client" | "unauthorized_client")
            ) {
                ExchangeError::Rejected
            } else {
                ExchangeError::Unavailable
            },
        );
    }
    read_json(response)
        .await
        .map_err(|_| ExchangeError::Unavailable)
}

async fn revoke(client: &Client, id: &str, refresh: &str) -> bool {
    for retry in 0..2 {
        if retry > 0 {
            sleep(Duration::from_millis(350)).await;
        }
        match client
            .post(REVOKE)
            .timeout(Duration::from_secs(5))
            .header(
                reqwest::header::CONTENT_TYPE,
                "application/x-www-form-urlencoded",
            )
            .body(form_body(&[
                ("token", refresh),
                ("token_type_hint", "refresh_token"),
                ("client_id", id),
            ]))
            .send()
            .await
        {
            Ok(response) if response.status() == StatusCode::OK => return true,
            Ok(response) if !response.status().is_server_error() => return false,
            _ => {}
        }
    }
    false
}

async fn list_models(client: &Client, token: &str) -> Result<Vec<PlanModel>, PlanAccess> {
    let response = client
        .get(format!("{RESOURCE}/models"))
        .bearer_auth(token)
        .send()
        .await
        .map_err(|_| PlanAccess::Unavailable)?;
    if response.status() == StatusCode::UNAUTHORIZED {
        return Err(PlanAccess::NeedsLogin);
    }
    let payload = read_json(response)
        .await
        .map_err(|_| PlanAccess::Unavailable)?;
    Ok(selectable_models(&payload))
}

fn selectable_models(payload: &Value) -> Vec<PlanModel> {
    let mut seen = HashSet::new();
    payload["models"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|model| model["visibility"] == "list")
        .filter_map(|model| {
            let slug = model["slug"].as_str()?;
            if slug.is_empty()
                || slug.len() > 256
                || slug.chars().any(char::is_control)
                || !seen.insert(slug)
            {
                return None;
            }
            let name = model["display_name"]
                .as_str()
                .filter(|name| !name.is_empty() && name.len() <= 256)
                .unwrap_or(slug);
            let context_window = model["context_window"]
                .as_u64()
                .filter(|capacity| (1000..=10_000_000).contains(capacity))
                .unwrap_or(CONTEXT_WINDOW);
            Some(PlanModel {
                id: slug.into(),
                name: name.into(),
                context_window,
                vision: model["input_modalities"]
                    .as_array()
                    .map(|inputs| inputs.iter().any(|input| input == "image")),
                reasoning_levels: reasoning_levels(model),
            })
        })
        .collect()
}

async fn read_json<T: DeserializeOwned>(response: Response) -> Result<T, ()> {
    if !response.status().is_success() {
        return Err(());
    }
    read_body(response).await
}

async fn read_body<T: DeserializeOwned>(mut response: Response) -> Result<T, ()> {
    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| ())? {
        if body.len() + chunk.len() > 2 * 1024 * 1024 {
            return Err(());
        }
        body.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&body).map_err(|_| ())
}

#[derive(Deserialize)]
struct Jwks {
    keys: Vec<Jwk>,
}

#[derive(Deserialize)]
struct Jwk {
    kid: String,
    kty: String,
    n: Option<String>,
    e: Option<String>,
}

#[derive(Deserialize)]
struct IdClaims {
    #[serde(rename = "iss")]
    issuer: String,
    #[serde(rename = "aud")]
    audience: Value,
    azp: Option<String>,
    #[serde(rename = "exp")]
    expires: u64,
    nonce: String,
    #[serde(rename = "sub")]
    subject: String,
    email: Option<String>,
}

impl IdClaims {
    fn matches(&self, client_id: &str, nonce: &str, now: u64) -> bool {
        let audience = self.audience.as_str() == Some(client_id)
            || self.audience.as_array().is_some_and(|entries| {
                entries
                    .iter()
                    .any(|entry| entry.as_str() == Some(client_id))
                    && (entries.len() == 1 || self.azp.as_deref() == Some(client_id))
            });
        self.issuer == ISSUER
            && audience
            && self.expires > now
            && bool::from(self.nonce.as_bytes().ct_eq(nonce.as_bytes()))
            && !self.subject.is_empty()
    }
}

fn verified_id(
    token: &str,
    keys: &Jwks,
    client_id: &str,
    nonce: &str,
    now: u64,
) -> Option<IdClaims> {
    let (signed, encoded_signature) = token.rsplit_once('.')?;
    let (header, payload) = signed.split_once('.')?;
    let header: Value = serde_json::from_slice(&URL_SAFE_NO_PAD.decode(header).ok()?).ok()?;
    if header["alg"] != "RS256" {
        return None;
    }
    let kid = header["kid"].as_str()?;
    let key = keys
        .keys
        .iter()
        .find(|key| key.kid == kid && key.kty == "RSA")?;
    let components = signature::RsaPublicKeyComponents {
        n: URL_SAFE_NO_PAD.decode(key.n.as_ref()?).ok()?,
        e: URL_SAFE_NO_PAD.decode(key.e.as_ref()?).ok()?,
    };
    components
        .verify(
            &signature::RSA_PKCS1_2048_8192_SHA256,
            signed.as_bytes(),
            &URL_SAFE_NO_PAD.decode(encoded_signature).ok()?,
        )
        .ok()?;
    let claims: IdClaims = serde_json::from_slice(&URL_SAFE_NO_PAD.decode(payload).ok()?).ok()?;
    claims.matches(client_id, nonce, now).then_some(claims)
}

pub(crate) fn prepare_request(body: &[u8], codex: bool) -> Result<Vec<u8>, ()> {
    let mut value: Value = serde_json::from_slice(body).map_err(|_| ())?;
    let request = value.as_object_mut().ok_or(())?;
    request.insert("store".into(), Value::Bool(false));
    request.insert("stream".into(), Value::Bool(true));
    for field in [
        "background",
        "conversation",
        "max_output_tokens",
        "max_tool_calls",
        "metadata",
        "moderation",
        "multi_agent",
        "prompt",
        "prompt_cache_retention",
        "safety_identifier",
        "temperature",
        "top_logprobs",
        "truncation",
        "user",
        "previous_response_id",
    ] {
        request.remove(field);
    }
    if codex {
        request.insert(
            "include".into(),
            serde_json::json!(["reasoning.encrypted_content"]),
        );
        request.insert("text".into(), serde_json::json!({"verbosity":"low"}));
    }
    for item in request
        .get_mut("input")
        .and_then(Value::as_array_mut)
        .ok_or(())?
    {
        if item["role"] == "system" {
            item["role"] = Value::String("developer".into());
        }
    }
    serde_json::to_vec(&value).map_err(|_| ())
}

#[cfg(any(target_os = "macos", windows))]
fn read_tokens(reference: &str) -> Result<Tokens, String> {
    let bytes = crate::local_credentials::Purpose::ChatGpt
        .read(reference)
        .ok()
        .flatten()
        .ok_or("无法读取 ChatGPT 账号凭证，请重新授权。")?;
    serde_json::from_slice(&bytes).map_err(|_| "ChatGPT 账号凭证无效，请重新授权。".into())
}

#[cfg(any(target_os = "macos", windows))]
fn save_tokens(reference: &str, tokens: &Tokens) -> Result<(), String> {
    let bytes = serde_json::to_vec(tokens).map_err(|_| "无法编码 ChatGPT 账号凭证。")?;
    crate::local_credentials::Purpose::ChatGpt
        .save(reference, &bytes)
        .map_err(|_| "无法保存 ChatGPT 账号凭证。".into())
}

#[cfg(any(target_os = "macos", windows))]
fn delete_tokens(reference: &str) -> bool {
    crate::local_credentials::Purpose::ChatGpt
        .remove(reference)
        .is_ok()
}

#[cfg(not(any(target_os = "macos", windows)))]
fn read_tokens(_: &str) -> Result<Tokens, String> {
    Err("当前平台的 ChatGPT 凭证存储尚不可用。".into())
}

#[cfg(not(any(target_os = "macos", windows)))]
fn save_tokens(_: &str, _: &Tokens) -> Result<(), String> {
    Err("当前平台的 ChatGPT 凭证存储尚不可用。".into())
}

#[cfg(not(any(target_os = "macos", windows)))]
fn delete_tokens(_: &str) -> bool {
    false
}

#[cfg(test)]
pub(crate) mod tests;
