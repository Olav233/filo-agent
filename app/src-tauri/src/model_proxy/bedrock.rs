//! Bedrock Converse routes and AWS Signature Version 4.
use super::*;
use hyper::HeaderMap;
use ring::{digest, hmac};
use std::fmt::Write;

const INVALID: &str = "AWS 凭据需要 accessKeyId、secretAccessKey 和可选的 sessionToken。";

fn encode(input: &str, keep_slash: bool) -> String {
    let mut s = String::new();
    for b in input.bytes() {
        if b.is_ascii_alphanumeric()
            || matches!(b, b'-' | b'.' | b'_' | b'~')
            || (keep_slash && b == b'/')
        {
            s.push(b as char);
        } else {
            let _ = write!(s, "%{b:02X}");
        }
    }
    s
}

pub(super) fn request(
    target: &mut Url,
    models: &[Value],
    body: Bytes,
    stream: bool,
) -> Result<Bytes, &'static str> {
    let mut payload: Value =
        serde_json::from_slice(&body).map_err(|_| "Invalid Bedrock request")?;
    let id = payload
        .as_object_mut()
        .and_then(|v| v.remove("model"))
        .filter(|id| models.iter().any(|m| m["id"] == *id))
        .ok_or("Unknown Bedrock model")?;
    let id = id
        .as_str()
        .filter(|s| !matches!(*s, "" | "." | ".."))
        .ok_or("Invalid Bedrock model")?;
    let method = if stream {
        "converse-stream"
    } else {
        "converse"
    };
    let base = target
        .path()
        .strip_suffix("/converse-stream")
        .ok_or("Invalid Bedrock endpoint")?;
    target.set_path(&format!("{base}/model/{}/{method}", encode(id, false)));
    Ok(payload.to_string().into())
}

fn hex(bytes: &[u8]) -> String {
    let mut text = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        let _ = write!(text, "{byte:02x}");
    }
    text
}
fn sha(data: &[u8]) -> String {
    hex(digest::digest(&digest::SHA256, data).as_ref())
}
fn mac(key: &[u8], data: &str) -> hmac::Tag {
    hmac::sign(&hmac::Key::new(hmac::HMAC_SHA256, key), data.as_bytes())
}

pub(super) struct Credentials {
    region: String,
    access: String,
    secret: String,
    session: Option<String>,
}
impl Credentials {
    pub(super) fn parse(url: &Url, raw: &str) -> Result<Self, &'static str> {
        let region = url
            .host_str()
            .and_then(|h| {
                h.strip_prefix("bedrock-runtime.")
                    .or_else(|| h.strip_prefix("bedrock-runtime-fips."))
            })
            .and_then(|h| {
                h.strip_suffix(".amazonaws.com")
                    .or_else(|| h.strip_suffix(".amazonaws.com.cn"))
            })
            .filter(|r| {
                !r.is_empty()
                    && r.bytes().all(|b| b == b'-' || b.is_ascii_alphanumeric())
                    && url.scheme() == "https"
                    && url.port().is_none()
            })
            .ok_or("AWS 签名仅可用于 Bedrock 官方区域 HTTPS 地址。")?;
        if raw.len() > 16384 {
            return Err(INVALID);
        }
        let obj: Value = serde_json::from_str(raw).map_err(|_| INVALID)?;
        let field = |key: &str| {
            obj[key]
                .as_str()
                .filter(|s| !s.is_empty() && s.bytes().all(|b| b.is_ascii_graphic()))
                .map(str::to_string)
                .ok_or(INVALID)
        };
        let access = field("accessKeyId")?;
        if !access.bytes().all(|b| b.is_ascii_alphanumeric()) {
            return Err(INVALID);
        }
        Ok(Self {
            region: region.into(),
            access,
            secret: field("secretAccessKey")?,
            session: obj
                .get("sessionToken")
                .map(|_| field("sessionToken"))
                .transpose()?,
        })
    }
    pub(super) fn sign(
        &self,
        target: &Url,
        body: &[u8],
        time: &str,
    ) -> Result<HeaderMap, &'static str> {
        let host = target.host_str().ok_or(INVALID)?;
        let day = &time[..8];
        let path = encode(target.path(), true);
        let hash = sha(body);
        let mut fields = format!(
            "content-type:application/json\nhost:{host}\nx-amz-content-sha256:{hash}\nx-amz-date:{time}\n"
        );
        let mut names = String::from("content-type;host;x-amz-content-sha256;x-amz-date");
        let mut headers = HeaderMap::new();
        headers.insert(
            "x-amz-content-sha256",
            HeaderValue::from_str(&hash).map_err(|_| INVALID)?,
        );
        headers.insert(
            "x-amz-date",
            HeaderValue::from_str(time).map_err(|_| INVALID)?,
        );
        if let Some(token) = &self.session {
            names.push_str(";x-amz-security-token");
            let _ = writeln!(fields, "x-amz-security-token:{token}");
            let mut value = HeaderValue::from_str(token).map_err(|_| INVALID)?;
            value.set_sensitive(true);
            headers.insert("x-amz-security-token", value);
        }
        let canonical = format!("POST\n{path}\n\n{fields}\n{names}\n{hash}");
        let scope = format!("{day}/{}/bedrock/aws4_request", self.region);
        let message = format!(
            "AWS4-HMAC-SHA256\n{time}\n{scope}\n{}",
            sha(canonical.as_bytes())
        );
        let k_date = mac(format!("AWS4{}", self.secret).as_bytes(), day);
        let region = mac(k_date.as_ref(), &self.region);
        let service = mac(region.as_ref(), "bedrock");
        let signing = mac(service.as_ref(), "aws4_request");
        let signature = hex(mac(signing.as_ref(), &message).as_ref());
        let auth = format!(
            "AWS4-HMAC-SHA256 Credential={}/{scope}, SignedHeaders={names}, Signature={signature}",
            self.access
        );
        let mut value = HeaderValue::from_str(&auth).map_err(|_| INVALID)?;
        value.set_sensitive(true);
        headers.insert(AUTHORIZATION, value);
        Ok(headers)
    }
}
