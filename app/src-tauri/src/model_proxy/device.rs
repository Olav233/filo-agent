//! Native OAuth device grants. Only public Filo registrations are build inputs.
//! OAuth credentials never enter the upstream API-key path or the Core catalog.

use super::{ACCEPT, Api, CONTENT_TYPE, Client, HeaderValue, Policy, StatusCode, Url};
use crate::chatgpt_auth::form_body;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::time::Duration;
use tokio::{
    sync::Mutex,
    time::{sleep, timeout},
};

const INVALID: &str = "授权服务返回的数据无效，请重试。";
const RELOGIN: &str = "账号授权已失效，请重新登录。";
const EXPIRED: &str = "设备验证码已过期，请重新登录。";
const NETWORK: &str = "无法连接授权服务，请稍后重试。";
const DEVICE_GRANT: &str = "urn:ietf:params:oauth:grant-type:device_code";

#[derive(Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
enum Service {
    GitHub,
    Kimi,
    Xai,
    Meta,
    Radius,
}

const ROUTES: &[(Service, Api, &str)] = &[
    (
        Service::GitHub,
        Api::AnthropicMessages,
        "https://api.individual.githubcopilot.com/v1",
    ),
    (
        Service::GitHub,
        Api::OpenaiCompletions,
        "https://api.individual.githubcopilot.com",
    ),
    (
        Service::GitHub,
        Api::OpenaiResponses,
        "https://api.individual.githubcopilot.com",
    ),
    (
        Service::Kimi,
        Api::OpenaiCompletions,
        "https://api.kimi.com/coding/v1",
    ),
    (Service::Xai, Api::OpenaiResponses, "https://api.x.ai/v1"),
    (
        Service::Meta,
        Api::OpenaiResponses,
        "https://api.meta.ai/v1",
    ),
    (Service::Radius, Api::PiMessages, "https://radius.pi.dev/v1"),
];

fn registration(value: Option<&str>) -> Option<&str> {
    value.filter(|s| {
        !s.is_empty()
            && s.len() <= 256
            && s.bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
    })
}

impl Service {
    fn client_id(self) -> Option<&'static str> {
        match self {
            Self::GitHub => option_env!("FILO_GITHUB_COPILOT_CLIENT_ID"),
            Self::Kimi => option_env!("FILO_KIMI_CLIENT_ID"),
            Self::Xai => option_env!("FILO_XAI_CLIENT_ID"),
            Self::Meta => option_env!("FILO_META_CLIENT_ID"),
            Self::Radius => option_env!("FILO_RADIUS_CLIENT_ID"),
        }
    }

    fn matches(self, base: &str, api: Api) -> bool {
        let base = base.trim_end_matches('/');
        ROUTES
            .iter()
            .any(|&(s, a, b)| self == s && api == a && base == b)
    }

    fn verification(self, raw: &str) -> Result<Url, &'static str> {
        let url = Url::parse(raw).map_err(|_| INVALID)?;
        let host = url.host_str().ok_or(INVALID)?;
        let allowed = match self {
            Self::GitHub => {
                host == "github.com" && url.path().trim_end_matches('/') == "/login/device"
            }
            Self::Kimi => matches!(
                host,
                "kimi.com" | "www.kimi.com" | "auth.kimi.com" | "code.kimi.com"
            ),
            Self::Xai => matches!(
                host,
                "x.ai" | "accounts.x.ai" | "auth.x.ai" | "grok.com" | "www.grok.com"
            ),
            Self::Meta => matches!(
                host,
                "meta.com"
                    | "www.meta.com"
                    | "auth.meta.com"
                    | "meta.ai"
                    | "www.meta.ai"
                    | "accountscenter.meta.com"
            ),
            Self::Radius => matches!(host, "radius.pi.dev" | "pi.dev" | "accounts.pi.dev"),
        };
        if !allowed
            || url.scheme() != "https"
            || !url.username().is_empty()
            || url.password().is_some()
            || url.port().is_some()
            || url.fragment().is_some()
        {
            return Err(INVALID);
        }
        Ok(url)
    }
}

pub(crate) fn published() -> Vec<Value> {
    ROUTES
        .iter()
        .filter(|(s, _, _)| registration(s.client_id()).is_some())
        .map(|(_, api, base)| json!({"baseUrl":base,"api":api}))
        .collect()
}

pub(crate) fn for_route(base: &str, api: Api) -> Option<Profile> {
    let service = ROUTES.iter().find(|(s, _, _)| s.matches(base, api))?.0;
    Some(Profile::new(service, registration(service.client_id())?))
}

#[derive(Clone)]
pub(crate) struct Profile {
    service: Service,
    client_id: &'static str,
    device: String,
    token: String,
    scope: &'static str,
    mint: Option<String>,
}

fn now() -> i64 {
    chrono::Utc::now().timestamp()
}

fn client() -> Result<Client, &'static str> {
    Client::builder()
        .redirect(Policy::none())
        .timeout(Duration::from_secs(15))
        .user_agent("Filo")
        .build()
        .map_err(|_| NETWORK)
}

fn field<'a>(value: &'a Value, key: &str) -> Result<&'a str, &'static str> {
    value[key]
        .as_str()
        .filter(|s| !s.is_empty() && s.len() <= 16384 && s.bytes().all(|b| b.is_ascii_graphic()))
        .ok_or(INVALID)
}

async fn send(request: reqwest::RequestBuilder) -> Result<Value, &'static str> {
    let mut response = request
        .header(ACCEPT, "application/json")
        .timeout(Duration::from_secs(15))
        .send()
        .await
        .map_err(|_| NETWORK)?;
    let status = response.status();
    if matches!(status, StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN) {
        return Err(RELOGIN);
    }
    if status.is_redirection() || status.is_server_error() {
        return Err(NETWORK);
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| NETWORK)? {
        if bytes.len() + chunk.len() > 64 * 1024 {
            return Err(INVALID);
        }
        bytes.extend_from_slice(&chunk);
    }
    let data: Value = serde_json::from_slice(&bytes).map_err(|_| INVALID)?;
    if !status.is_success() && !data["error"].is_string() {
        return Err(INVALID);
    }
    Ok(data)
}

async fn post(client: &Client, url: &str, fields: &[(&str, &str)]) -> Result<Value, &'static str> {
    send(
        client
            .post(url)
            .header(CONTENT_TYPE, "application/x-www-form-urlencoded")
            .body(form_body(fields)),
    )
    .await
}

struct Challenge {
    device_code: String,
    user_code: String,
    url: Url,
    expires: u64,
    interval: u64,
}

impl Challenge {
    fn parse(service: Service, data: &Value) -> Result<Self, &'static str> {
        let url = service.verification(
            field(data, "verification_uri")
                .or_else(|_| field(data, "verification_uri_complete"))?,
        )?;
        let code = field(data, "user_code")?;
        if code.len() > 64
            || !code
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"_-".contains(&b))
        {
            return Err(INVALID);
        }
        Ok(Self {
            device_code: field(data, "device_code")?.into(),
            user_code: code.into(),
            url,
            expires: data["expires_in"]
                .as_u64()
                .filter(|&v| v > 0)
                .ok_or(INVALID)?
                .min(1800),
            interval: data["interval"].as_u64().unwrap_or(5).clamp(1, 1800),
        })
    }
    fn notice(&self) -> Value {
        json!({"userCode":self.user_code,"host":self.url.host_str()})
    }
}

fn poll_delay(data: &Value, delay: u64) -> Result<u64, &'static str> {
    match data["error"].as_str() {
        Some("authorization_pending") => Ok(delay),
        Some("slow_down") => Ok((delay + 5)
            .max(data["interval"].as_u64().unwrap_or_default())
            .min(1800)),
        Some("access_denied" | "authorization_declined") => Err("用户未允许此应用访问账号。"),
        Some("expired_token") => Err(EXPIRED),
        Some("invalid_grant") => Err(RELOGIN),
        _ => Err(INVALID),
    }
}

impl Profile {
    fn new(service: Service, client_id: &'static str) -> Self {
        let (device, token, scope, mint) = match service {
            Service::GitHub => (
                "https://github.com/login/device/code",
                "https://github.com/login/oauth/access_token",
                "read:user",
                Some("https://api.github.com/copilot_internal/v2/token"),
            ),
            Service::Kimi => (
                "https://auth.kimi.com/api/oauth/device_authorization",
                "https://auth.kimi.com/api/oauth/token",
                "",
                None,
            ),
            Service::Xai => (
                "https://auth.x.ai/oauth2/device/code",
                "https://auth.x.ai/oauth2/token",
                "openid offline_access api:access",
                None,
            ),
            Service::Meta => (
                "https://auth.meta.com/oidc/device/authorization/",
                "https://auth.meta.com/oidc/device/token/",
                "",
                Some("https://api.meta.ai/muse-code/key"),
            ),
            Service::Radius => (
                "https://radius.pi.dev/v1/oauth/device",
                "https://radius.pi.dev/v1/oauth/token",
                "gateway offline_access",
                None,
            ),
        };
        Self {
            service,
            client_id,
            device: device.into(),
            token: token.into(),
            scope,
            mint: mint.map(String::from),
        }
    }

    pub(crate) async fn login(
        &self,
        show: impl FnOnce(Url, Value) -> Result<(), String>,
    ) -> Result<Grant, String> {
        let client = client()?;
        let mut fields = vec![("client_id", self.client_id)];
        if !self.scope.is_empty() {
            fields.push(("scope", self.scope));
        }
        let reply = post(&client, &self.device, &fields).await?;
        let challenge = Challenge::parse(self.service, &reply)?;
        show(challenge.url.clone(), challenge.notice())?;
        let mut delay = challenge.interval;
        let result = timeout(Duration::from_secs(challenge.expires), async {
            loop {
                sleep(Duration::from_secs(delay)).await;
                let data = post(
                    &client,
                    &self.token,
                    &[
                        ("client_id", self.client_id),
                        ("device_code", &challenge.device_code),
                        ("grant_type", DEVICE_GRANT),
                    ],
                )
                .await?;
                if data["error"].is_null() {
                    break Ok::<_, &'static str>(data);
                }
                delay = poll_delay(&data, delay)?;
            }
        })
        .await
        .map_err(|_| EXPIRED)??;
        Ok(self.complete(&client, &result, None).await?)
    }

    async fn complete(
        &self,
        client: &Client,
        data: &Value,
        previous: Option<&Grant>,
    ) -> Result<Grant, &'static str> {
        if !data["error"].is_null() {
            return Err(RELOGIN);
        }
        let token = field(data, "access_token")?;
        let lifetime = match data.get("expires_in") {
            Some(v) => Some(v.as_i64().filter(|&n| n > 0).ok_or(INVALID)?),
            None if self.service == Service::Xai => Some(3600),
            None if self.mint.is_some() => None,
            _ => return Err(INVALID),
        };
        let refresh = if data["refresh_token"].is_null() {
            previous.and_then(|old| old.refresh.clone())
        } else {
            Some(field(data, "refresh_token")?.into())
        };
        let expires = lifetime.map(|v| now().saturating_add(v));
        let mut grant = Grant {
            service: self.service,
            client_id: self.client_id.into(),
            access: token.into(),
            expires: expires.unwrap_or(0),
            refresh,
            identity: None,
            identity_expires: None,
        };
        if self.mint.is_some() {
            grant.identity = Some(token.into());
            grant.identity_expires = expires;
            self.mint_access(client, &mut grant).await?;
        }
        Ok(grant)
    }

    async fn mint_access(&self, client: &Client, grant: &mut Grant) -> Result<(), &'static str> {
        let url = self.mint.as_deref().ok_or(INVALID)?;
        let identity = grant.identity.as_ref().ok_or(RELOGIN)?;
        let request = match self.service {
            Service::GitHub => client.get(url).header("user-agent", "Filo"),
            Service::Meta => client
                .post(url)
                .header(CONTENT_TYPE, "application/json")
                .header("x-api-version", "1.0.0")
                .body("{}"),
            _ => return Err(INVALID),
        };
        let data = send(request.bearer_auth(identity)).await?;
        if !data["error"].is_null() {
            return Err(RELOGIN);
        }
        if self.service == Service::Meta {
            grant.access = field(&data, "api_key")?.into();
            grant.expires = now() + 23 * 3600;
        } else {
            grant.access = field(&data, "token")?.into();
            grant.expires = data["expires_at"]
                .as_i64()
                .filter(|&t| t > now())
                .ok_or(INVALID)?;
        }
        Ok(())
    }

    async fn renew(&self, client: &Client, previous: &Grant) -> Result<Grant, &'static str> {
        if previous.identity.is_some()
            && previous.identity_expires.is_none_or(|exp| exp > now() + 60)
        {
            let mut next = previous.clone();
            self.mint_access(client, &mut next).await?;
            return Ok(next);
        }
        let refresh = previous.refresh.as_deref().ok_or(RELOGIN)?;
        let data = post(
            client,
            &self.token,
            &[
                ("client_id", self.client_id),
                ("refresh_token", refresh),
                ("grant_type", "refresh_token"),
            ],
        )
        .await?;
        self.complete(client, &data, Some(previous)).await
    }
}

#[derive(Clone, Serialize, Deserialize)]
pub(crate) struct Grant {
    service: Service,
    client_id: String,
    access: String,
    expires: i64,
    refresh: Option<String>,
    identity: Option<String>,
    identity_expires: Option<i64>,
}

impl Grant {
    pub(crate) fn encode(&self) -> Result<String, &'static str> {
        serde_json::to_string(self).map_err(|_| INVALID)
    }

    fn bearer(&self) -> Result<HeaderValue, &'static str> {
        let mut value =
            HeaderValue::from_str(&format!("Bearer {}", self.access)).map_err(|_| INVALID)?;
        value.set_sensitive(true);
        Ok(value)
    }
}

type Save = dyn Fn(&str, &str, &str) -> Result<(), &'static str> + Send + Sync;
struct Current {
    grant: Grant,
    rejected: bool,
}

pub(crate) struct Session {
    profile: Profile,
    reference: String,
    current: Mutex<Current>,
    save: Box<Save>,
}

impl Session {
    pub(crate) fn restore(
        profile: Profile,
        reference: &str,
        raw: &str,
        save: impl Fn(&str, &str, &str) -> Result<(), &'static str> + Send + Sync + 'static,
    ) -> Result<Self, &'static str> {
        let grant: Grant = serde_json::from_str(raw).map_err(|_| RELOGIN)?;
        if grant.service != profile.service
            || grant.client_id != profile.client_id
            || grant.access.is_empty()
        {
            return Err(RELOGIN);
        }
        Ok(Self {
            profile,
            reference: reference.to_owned(),
            current: Mutex::new(Current {
                grant,
                rejected: false,
            }),
            save: Box::new(save),
        })
    }

    pub(super) fn same_account(&self, other: &Self) -> bool {
        self.reference == other.reference
            && self.profile.service == other.profile.service
            && self.profile.client_id == other.profile.client_id
    }

    pub(super) fn matches(&self, base: &str, api: Api) -> bool {
        self.profile.service.matches(base, api)
    }

    pub(super) async fn access(&self, client: &Client) -> Result<HeaderValue, &'static str> {
        // All live routes with the same credential reference share this lock.
        let mut current = self.current.lock().await;
        if current.rejected || current.grant.expires <= now() + 60 {
            let renewed = self.profile.renew(client, &current.grant).await?;
            (self.save)(
                &self.reference,
                &current.grant.encode()?,
                &renewed.encode()?,
            )?;
            current.grant = renewed;
            current.rejected = false;
        }
        current.grant.bearer()
    }

    pub(super) async fn reject(&self, used: &HeaderValue) {
        let mut current = self.current.lock().await;
        if current.grant.bearer().is_ok_and(|value| value == *used) {
            current.rejected = true;
        }
    }
}

#[cfg(test)]
#[path = "device_tests.rs"]
mod tests;
