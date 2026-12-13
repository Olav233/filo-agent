//! Account authorization for the desktop provider editor.
use super::*;
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use ring::digest;
use tokio::{net::TcpListener, time::timeout};

const EXCHANGE: &str = "https://openrouter.ai/api/v1/auth/keys";
const INVALID: &str = "OpenRouter 授权失败，请重新授权。";
const CANCELLED: &str = "授权已取消。";

fn eligible(base: &str, api: Api) -> bool {
    matches!(api, Api::AnthropicMessages | Api::OpenaiCompletions)
        && base.trim_end_matches('/') == "https://openrouter.ai/api/v1"
}

fn challenge(verifier: &str) -> String {
    URL_SAFE_NO_PAD.encode(digest::digest(&digest::SHA256, verifier.as_bytes()))
}

fn callback(target: &str, path: &str) -> Result<Option<String>, String> {
    let Some(query) = target.strip_prefix(path).and_then(|s| s.strip_prefix('?')) else {
        return Ok(None);
    };
    let url = Url::parse(&format!("http://127.0.0.1/?{query}")).map_err(|_| INVALID)?;
    let mut code = None;
    for (name, value) in url.query_pairs() {
        match name.as_ref() {
            "error" => return Err(INVALID.into()),
            "code" => {
                if code.is_some() || value.trim().is_empty() || value.len() > 4096 {
                    return Err(INVALID.into());
                }
                code = Some(value.into_owned());
            }
            _ => {}
        }
    }
    code.map(Some).ok_or_else(|| INVALID.into())
}

async fn login(
    open: impl FnOnce(Url) -> Result<(), String>,
    exchange: &str,
) -> Result<String, String> {
    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .map_err(|_| "无法启动本机登录回调。")?;
    let address = listener.local_addr().map_err(|_| INVALID)?;
    // The provider does not echo OAuth state. A fresh unguessable callback path
    // and a fresh PKCE verifier bind the response to this one attempt.
    let path = format!("/oauth/{}", chatgpt_auth::random_parameter()?);
    let redirect = format!("http://{address}{path}");
    let verifier = chatgpt_auth::random_parameter()?;
    let mut target = Url::parse("https://openrouter.ai/auth").expect("fixed endpoint");
    target
        .query_pairs_mut()
        .append_pair("callback_url", &redirect)
        .append_pair("code_challenge", &challenge(&verifier))
        .append_pair("code_challenge_method", "S256");
    open(target)?;
    let code = timeout(
        Duration::from_secs(300),
        chatgpt_auth::wait_loopback(listener, |s| callback(s, &path)),
    )
    .await
    .map_err(|_| "等待授权超时，请重试。")??;
    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(15))
        .build()
        .map_err(|_| INVALID)?;
    let mut response = client
        .post(exchange)
        .header("content-type", "application/json")
        .body(
            json!({"code":code,"code_verifier":verifier,"code_challenge_method":"S256"})
                .to_string(),
        )
        .send()
        .await
        .map_err(|_| "无法连接 OpenRouter 授权服务。")?;
    if !response.status().is_success() {
        return Err(INVALID.into());
    }
    let mut data = vec![];
    while let Some(chunk) = response.chunk().await.map_err(|_| INVALID)? {
        if data.len() + chunk.len() > 64 * 1024 {
            return Err(INVALID.into());
        }
        data.extend_from_slice(&chunk);
    }
    let reply: Value = serde_json::from_slice(&data).map_err(|_| INVALID)?;
    reply["key"]
        .as_str()
        .filter(|s| !s.is_empty() && s.len() <= 4096 && s.bytes().all(|b| b.is_ascii_graphic()))
        .map(str::to_owned)
        .ok_or_else(|| INVALID.into())
}

impl PreviewSettings {
    pub(crate) async fn login_provider(
        &self,
        mut config: ProviderDraft,
        attempt: &str,
        core: Arc<CoreProcess>,
        open: impl FnOnce(Url) -> Result<(), String>,
        notify: impl FnOnce(Value) -> Result<(), String>,
    ) -> Result<Value, String> {
        let profile = device::for_route(&config.models.base_url, config.models.api);
        if config.api_key.is_some()
            || (profile.is_none() && !eligible(&config.models.base_url, config.models.api))
        {
            return Err("当前地址和格式不支持账号授权。".into());
        }
        let catalog = config.catalog.as_mut().ok_or("请先选择模型。")?;
        catalog.validate()?;
        catalog.apply_roles(&mut config.models);
        config.models.validate()?;
        let auth = &self.chatgpt_auth;
        let mut cancelled = auth.begin(attempt).await?;
        let result = tokio::select! {
            biased;
            _=cancelled.wait_for(|v|*v)=>Err(CANCELLED.into()),
            result=async {
                if let Some(profile)=profile {
                    profile.login(|url,notice|{notify(notice)?; open(url)}).await.map(Some)
                } else {
                    config.api_key=Some(login(open,EXCHANGE).await?);
                    Ok(None)
                }
            }=>result,
        };
        if !auth.finish(attempt).await {
            return Err(CANCELLED.into());
        }
        self.save_authorized_provider(config, core, result?).await
    }
}

#[cfg(test)]
#[path = "provider_login_tests.rs"]
mod tests;
