//! Compatibility route. Never pass a Filo-issued grant to a Codex endpoint.
use super::*;

pub(super) const CLIENT: &str = "app_EMoamEEZ73f0CkXaXp7hrann";
pub(super) const TOKEN: &str = "https://auth.openai.com/oauth/token";
pub(super) const RESOURCE: &str = "https://chatgpt.com/backend-api/codex";
pub(super) const CATALOG: &str = "https://chatgpt.com/backend-api/codex/models";
// Protocol compatibility baseline, independent of the local Codex installation.
const CLIENT_VERSION: &str = "0.177.4";
const REDIRECT: &str = "http://localhost:1455/auth/callback";
const ORIGINATOR: &str = "filo";

pub(super) fn authorize_url(state: &str, challenge: &str) -> Url {
    let mut url = Url::parse("https://auth.openai.com/oauth/authorize").expect("fixed URL");
    url.query_pairs_mut().extend_pairs([
        ("client_id", CLIENT),
        ("redirect_uri", REDIRECT),
        ("response_type", "code"),
        ("scope", "openid profile email offline_access"),
        ("state", state),
        ("code_challenge", challenge),
        ("code_challenge_method", "S256"),
        ("id_token_add_organizations", "true"),
        ("codex_cli_simplified_flow", "true"),
        ("originator", ORIGINATOR),
    ]);
    url
}

pub(super) async fn login(
    client: &Client,
    existing: Option<&Identity>,
    open: impl FnOnce(Url) -> Result<(), String>,
) -> Result<SignIn, String> {
    let listener = TcpListener::bind("127.0.0.1:1455").await.map_err(|err| {
        if err.kind() == io::ErrorKind::AddrInUse {
            "端口 1455 被占用，请关闭正在登录的 Codex 后重试。"
        } else {
            "无法启动登录回调。"
        }
    })?;
    login_on(client, existing, open, listener, TOKEN, CATALOG).await
}

pub(super) async fn login_on(
    client: &Client,
    existing: Option<&Identity>,
    open: impl FnOnce(Url) -> Result<(), String>,
    listener: TcpListener,
    endpoint: &str,
    catalog: &str,
) -> Result<SignIn, String> {
    let state = random_parameter()?;
    let verifier = random_parameter()?;
    let challenge = URL_SAFE_NO_PAD.encode(digest::digest(&digest::SHA256, verifier.as_bytes()));
    open(authorize_url(&state, &challenge))?;
    let auth = timeout(
        Duration::from_secs(180),
        wait_callback(listener, &state, Some(CLIENT)),
    )
    .await
    .map_err(|_| "登录等待超时，请重试。")??;
    let response = exchange(
        client,
        endpoint,
        &[
            ("grant_type", "authorization_code"),
            ("client_id", CLIENT),
            ("code", &auth.code),
            ("code_verifier", &verifier),
            ("redirect_uri", REDIRECT),
        ],
    )
    .await
    .map_err(|_| "无法完成 Codex 授权，请重新登录。")?;
    let (identity, tokens) = credentials(response, None).ok_or("Codex 授权缺少有效的账号信息。")?;
    if existing.is_some_and(|old| !identity.same_codex_account(old)) {
        return Err("返回的账号与所选账号不同，请重新登录。".into());
    }
    // Only settings knows whether this account already has a usable cache.
    let models = fetch_models(client, &identity, &tokens.access, catalog)
        .await
        .unwrap_or_default();
    Ok(SignIn {
        identity,
        tokens,
        models,
        notice: None,
    })
}

// Read display and routing claims only from the TLS token exchange. No caller-
// supplied JWTs or locally imported sessions are accepted by the login command.
pub(super) fn credentials(
    response: TokenResponse,
    previous: Option<&Identity>,
) -> Option<(Identity, Tokens)> {
    let access = response.access_token?;
    let refresh = response.refresh_token?;
    let lifetime = response.expires_in?;
    if !(1..=31_536_000).contains(&lifetime)
        || response
            .token_type
            .is_some_and(|t| !t.eq_ignore_ascii_case("bearer"))
        || [&access, &refresh].iter().any(|v| {
            v.is_empty() || v.len() > 64_000 || !v.bytes().all(|c| (0x21..=0x7e).contains(&c))
        })
    {
        return None;
    }
    let (identity, expires_at) = account_claims(&access)?;
    if previous.is_some_and(|old| !identity.same_codex_account(old)) {
        return None;
    }
    let expires = unix_time().checked_add(lifetime)?;
    let expires = expires_at.map_or(expires, |e| e.min(expires));
    if expires <= unix_time() {
        return None;
    }
    Some((
        identity,
        Tokens {
            route: LoginRoute::Codex,
            access,
            refresh: Some(refresh),
            id: None,
            scope: String::new(),
            expires,
            earliest_refresh: None,
        },
    ))
}

pub(super) fn matches(access: &str, identity: &Identity) -> bool {
    account_claims(access).is_some_and(|(user, _)| identity.same_codex_account(&user))
}

fn account_claims(access: &str) -> Option<(Identity, Option<u64>)> {
    let claims: Value =
        serde_json::from_slice(&URL_SAFE_NO_PAD.decode(access.split('.').nth(1)?).ok()?).ok()?;
    let auth = &claims["https://api.openai.com/auth"];
    let account = auth["chatgpt_account_id"].as_str()?;
    if account.is_empty()
        || account.len() > 256
        || !account
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_'))
    {
        return None;
    }
    let subject = claims["sub"]
        .as_str()
        .or_else(|| auth["chatgpt_user_id"].as_str())
        .filter(|s| !s.is_empty())?;
    let email = claims["https://api.openai.com/profile"]["email"]
        .as_str()
        .or_else(|| claims["email"].as_str())
        .filter(|v| v.len() <= 320 && !v.chars().any(char::is_control));
    let identity = Identity {
        client_id: CLIENT.into(),
        subject: subject.into(),
        email: email.unwrap_or_default().into(),
        codex_account: Some(account.into()),
    };
    Some((identity, claims["exp"].as_u64()))
}

pub(super) async fn fetch_models(
    client: &Client,
    identity: &Identity,
    access: &str,
    endpoint: &str,
) -> Result<Vec<PlanModel>, ()> {
    let account = identity
        .codex_account
        .as_deref()
        .filter(|_| identity.route() == LoginRoute::Codex)
        .ok_or(())?;
    let mut url = Url::parse(endpoint).map_err(|_| ())?;
    url.query_pairs_mut()
        .append_pair("client_version", CLIENT_VERSION);
    let response = client
        .get(url)
        .bearer_auth(access)
        .header("chatgpt-account-id", account)
        .header("originator", ORIGINATOR)
        .header("accept", "application/json")
        .timeout(Duration::from_secs(8))
        .send()
        .await
        .map_err(|_| ())?;
    parse_models(read_json(response).await?)
}

pub(super) fn parse_models(mut payload: Value) -> Result<Vec<PlanModel>, ()> {
    let rows = payload
        .get_mut("models")
        .and_then(Value::as_array_mut)
        .ok_or(())?;
    rows.sort_by_key(|m| m["priority"].as_i64().unwrap_or(i64::MAX));
    let models = selectable_models(&payload);
    // A failed or empty response cannot erase an account's last usable catalog.
    if models.is_empty() {
        Err(())
    } else {
        Ok(models)
    }
}

// These built-ins support images. Older cached catalogs lack that capability flag.
pub(super) const FALLBACK_MODELS: &[(&str, &str, u64, bool)] = &[
    ("gpt-6.3-astra", "GPT-6.3 Astra", 272_000, false),
    ("gpt-6.2-astra", "GPT-6.2 Astra", 272_000, false),
    ("gpt-6.2-sol", "GPT-6.2 Sol", 500_000, false),
    ("gpt-6.1-sol", "GPT-6.1 Sol", 500_000, false),
    ("gpt-6.1-terra", "GPT-6.1 Terra", 500_000, true),
    ("gpt-6-astra", "GPT-6 Astra", 272_000, false),
    ("gpt-6-luna", "GPT-6 Luna", 272_000, true),
    ("gpt-6-sol", "GPT-6 Sol", 272_000, true),
    ("gpt-5.6-luna", "GPT-5.6 Luna", 272_000, false),
    ("gpt-5.6-sol", "GPT-5.6 Sol", 272_000, false),
    ("gpt-5.6-terra", "GPT-5.6 Terra", 272_000, false),
];

pub(crate) fn codex_fallback_models() -> Vec<PlanModel> {
    FALLBACK_MODELS
        .iter()
        .map(|&(id, name, context_window, off)| PlanModel {
            vision: Some(true),
            id: id.into(),
            name: name.into(),
            context_window,
            reasoning_levels: ["none", "low", "medium", "high", "xhigh", "max"]
                .into_iter()
                .filter(|level| off || *level != "none")
                .map(String::from)
                .collect(),
        })
        .collect()
}

impl PlanSession {
    pub(crate) fn is_codex(&self) -> bool {
        self.identity.route() == LoginRoute::Codex
    }
    pub(crate) fn resource(&self) -> &'static str {
        if self.is_codex() {
            RESOURCE
        } else {
            super::RESOURCE
        }
    }
    pub(crate) fn with_plan_headers(
        &self,
        request: reqwest::RequestBuilder,
    ) -> reqwest::RequestBuilder {
        if self.is_codex()
            && let Some(account) = &self.identity.codex_account
        {
            return request
                .header("chatgpt-account-id", account)
                .header("originator", ORIGINATOR)
                .header("OpenAI-Beta", "responses=experimental");
        }
        request
    }
}
