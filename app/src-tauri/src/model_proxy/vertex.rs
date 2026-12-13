//! OAuth service account assertions. The token server and audience are fixed.
use super::*;
use base64::{
    Engine as _,
    engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD},
};
use ring::{
    rand::SystemRandom,
    signature::{RSA_PKCS1_SHA256, RsaKeyPair},
};
use tokio::sync::Mutex as AsyncMutex;

const TOKEN: &str = "https://oauth2.googleapis.com/token";
const INVALID: &str = "请检查 Google 服务账号 JSON 和私钥格式。";
const UNAVAILABLE: &str = "Google 授权失败，请检查服务账号、权限和系统时间。";

pub(super) fn official(target: &Url) -> bool {
    target.scheme() == "https"
        && target.port().is_none()
        && target.host_str().is_some_and(|host| {
            host == "aiplatform.googleapis.com"
                || host
                    .strip_suffix("-aiplatform.googleapis.com")
                    .is_some_and(|region| {
                        !region.is_empty()
                            && region
                                .bytes()
                                .all(|b| b.is_ascii_alphanumeric() || b == b'-')
                    })
        })
}

pub(super) struct Account {
    email: String,
    key: RsaKeyPair,
    cached: AsyncMutex<Option<(Instant, HeaderValue)>>,
    #[cfg(test)]
    pub(super) test_endpoint: Option<String>,
}

impl Account {
    pub(super) fn parse(raw: &str) -> Result<Self, &'static str> {
        if raw.len() > 16 * 1024 {
            return Err(INVALID);
        }
        let obj: Value = serde_json::from_str(raw).map_err(|_| INVALID)?;
        if obj["type"] != "service_account" || obj.get("token_uri").is_some_and(|v| v != TOKEN) {
            return Err(INVALID);
        }
        let email = obj["client_email"]
            .as_str()
            .filter(|s| s.contains('@') && !s.chars().any(char::is_whitespace))
            .ok_or(INVALID)?;
        let raw = obj["private_key"]
            .as_str()
            .ok_or(INVALID)?
            .trim()
            .strip_prefix("-----BEGIN PRIVATE KEY-----")
            .and_then(|key| key.strip_suffix("-----END PRIVATE KEY-----"))
            .ok_or(INVALID)?;
        let der = STANDARD
            .decode(raw.split_whitespace().collect::<String>())
            .map_err(|_| INVALID)?;
        let key = RsaKeyPair::from_pkcs8(&der).map_err(|_| INVALID)?;
        Ok(Self {
            key,
            email: email.to_string(),
            cached: AsyncMutex::new(None),
            #[cfg(test)]
            test_endpoint: None,
        })
    }

    fn assertion(&self) -> Result<String, &'static str> {
        let now = chrono::Utc::now().timestamp();
        let claims = json!({"iss":self.email,"scope":"https://www.googleapis.com/auth/cloud-platform","aud":TOKEN,"iat":now,"exp":now+3600});
        let header = URL_SAFE_NO_PAD.encode(br#"{"alg":"RS256","typ":"JWT"}"#);
        let unsigned = format!("{header}.{}", URL_SAFE_NO_PAD.encode(claims.to_string()));
        let mut sig = vec![0; self.key.public().modulus_len()];
        self.key
            .sign(
                &RSA_PKCS1_SHA256,
                &SystemRandom::new(),
                unsigned.as_bytes(),
                &mut sig,
            )
            .map_err(|_| INVALID)?;
        Ok(format!("{unsigned}.{}", URL_SAFE_NO_PAD.encode(sig)))
    }

    pub(super) async fn access(&self, client: &Client) -> Result<HeaderValue, &'static str> {
        let mut cached = self.cached.lock().await;
        if let Some((expiry, value)) = &*cached
            && *expiry > Instant::now()
        {
            return Ok(value.clone());
        }
        let endpoint = TOKEN;
        #[cfg(test)]
        let endpoint = self.test_endpoint.as_deref().unwrap_or(endpoint);
        let assertion = self.assertion()?;
        let body = format!(
            "grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer&assertion={assertion}"
        );
        let issued = Instant::now();
        let mut response = client
            .post(endpoint)
            .header(CONTENT_TYPE, "application/x-www-form-urlencoded")
            .body(body)
            .timeout(Duration::from_secs(12))
            .send()
            .await
            .map_err(|_| UNAVAILABLE)?;
        if !response.status().is_success() {
            return Err(UNAVAILABLE);
        }
        let mut data = Vec::new();
        while let Some(chunk) = response.chunk().await.map_err(|_| UNAVAILABLE)? {
            if data.len() + chunk.len() > 64 * 1024 {
                return Err(UNAVAILABLE);
            }
            data.extend_from_slice(&chunk);
        }
        let result: Value = serde_json::from_slice(&data).map_err(|_| UNAVAILABLE)?;
        let ttl = result["expires_in"]
            .as_u64()
            .filter(|n| *n > 0)
            .ok_or(UNAVAILABLE)?
            .min(3600);
        let token = result["access_token"]
            .as_str()
            .filter(|v| !v.is_empty() && !v.chars().any(char::is_whitespace))
            .ok_or(UNAVAILABLE)?;
        let mut header =
            HeaderValue::from_str(&format!("Bearer {token}")).map_err(|_| UNAVAILABLE)?;
        header.set_sensitive(true);
        *cached = Some((
            issued + Duration::from_secs(ttl.saturating_sub(60)),
            header.clone(),
        ));
        Ok(header)
    }

    pub(super) async fn reject(&self, stale: &HeaderValue) {
        let mut cached = self.cached.lock().await;
        if cached.as_ref().is_some_and(|(_, value)| value == stale) {
            *cached = None;
        }
    }
}
