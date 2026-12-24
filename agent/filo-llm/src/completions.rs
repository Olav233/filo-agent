use std::collections::BTreeMap;
use std::time::{Duration, SystemTime};

use futures_util::{Stream, StreamExt};
use reqwest::{
    Client, Url,
    header::{
        ACCEPT, AUTHORIZATION, CONTENT_TYPE, HeaderMap, HeaderName, HeaderValue, RETRY_AFTER,
    },
    redirect::Policy,
};
use serde::Serialize;
use serde_json::{Value, json};

use crate::{
    ModelError, ModelFormat, StreamEvent, ToolCall, decode_model_stream,
    request::{Image, InputContent, ProviderState, Reasoning, text_block},
};

#[derive(Clone)]
pub enum ChatMessage {
    System(String),
    User(String),
    UserParts(Vec<InputContent>),
    Assistant {
        text: Option<String>,
        tool_calls: Vec<ToolCall>,
        state: Option<ProviderState>,
    },
    Tool {
        call_id: String,
        text: String,
        images: Vec<Image>,
        is_error: bool,
    },
}

impl ChatMessage {
    fn encode(&self) -> Value {
        match self {
            Self::System(text) => json!({"role":"system","content":text}),
            Self::User(text) => json!({"role":"user","content":text}),
            Self::UserParts(parts) => {
                let content: Vec<_> = parts
                    .iter()
                    .map(|part| match part {
                        InputContent::Text(text) => text_block(text),
                        InputContent::Image(image) => image.completions(),
                    })
                    .collect();
                json!({"role":"user","content":content})
            }
            Self::Assistant {
                text, tool_calls, ..
            } => {
                let mut message = json!({"role":"assistant","content":text});
                if !tool_calls.is_empty() {
                    message["tool_calls"] = Value::Array(tool_calls.iter().map(|tool| json!({
                        "type":"function","id":tool.id,
                        "function":{"name":tool.name,"arguments":json!(tool.arguments).to_string()},
                    })).collect());
                }
                message
            }
            Self::Tool { call_id, text, .. } => {
                json!({"role":"tool","tool_call_id":call_id,"content":text})
            }
        }
    }
}

#[derive(Clone, Serialize)]
pub struct ToolDefinition {
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    pub parameters: Value,
}

#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ToolChoice {
    Auto,
    Required,
    None,
}

#[derive(Clone)]
pub struct CompletionsRequest {
    pub model: String,
    pub messages: Vec<ChatMessage>,
    pub tools: Vec<ToolDefinition>,
    pub tool_choice: Option<ToolChoice>,
    pub include_usage: bool,
    pub max_tokens: Option<u32>,
    pub temperature: Option<f32>,
    pub provider: String,
    pub cache_key: Option<String>,
    /// The conversation this request belongs to. Only the desktop proxy sees it, and passes it on to
    /// services that route by conversation. It never becomes part of the request body.
    pub session: Option<String>,
    pub reasoning: Option<Reasoning>,
}

impl CompletionsRequest {
    pub fn new(model: impl Into<String>, messages: Vec<ChatMessage>) -> Self {
        Self {
            model: model.into(),
            messages,
            tools: Vec::new(),
            tool_choice: None,
            include_usage: true,
            max_tokens: None,
            temperature: None,
            provider: String::new(),
            cache_key: None,
            session: None,
            reasoning: None,
        }
    }

    pub fn encode(&self) -> Result<Value, ModelError> {
        self.encode_for(ModelFormat::OpenaiCompletions)
    }

    pub(crate) fn encode_completions(&self) -> Result<Value, ModelError> {
        let mut messages = Vec::new();
        let mut tool_images = Vec::new();
        let flush = |messages: &mut Vec<Value>, images: &mut Vec<Value>| {
            if !images.is_empty() {
                messages.push(json!({"role":"user","content":std::mem::take(images)}));
            }
        };
        for message in &self.messages {
            if let ChatMessage::Tool {
                call_id, images, ..
            } = message
            {
                if !images.is_empty() {
                    tool_images.push(text_block(&format!(
                        "Images returned by tool call {call_id}:"
                    )));
                    tool_images.extend(images.iter().map(Image::completions));
                }
            } else {
                flush(&mut messages, &mut tool_images);
            }
            let mut encoded = message.encode();
            if let ChatMessage::Assistant { state, .. } = message
                && let Some(steps) = self.provider_items(ModelFormat::OpenaiCompletions, state)
            {
                encoded["server_tool_calls"] = json!(steps);
            }
            messages.push(encoded);
        }
        flush(&mut messages, &mut tool_images);
        let mut request = json!({"model":self.model,"messages":messages,"stream":true});
        if self.include_usage {
            request["stream_options"] = json!({"include_usage":true});
        }
        if !self.tools.is_empty() {
            request["tools"] = Value::Array(
                self.tools
                    .iter()
                    .map(|tool| json!({"type":"function","function":tool}))
                    .collect(),
            );
        }
        if let Some(choice) = self.tool_choice {
            request["tool_choice"] = json!(choice);
        }
        if let Some(max_tokens) = self.max_tokens {
            request["max_tokens"] = json!(max_tokens);
        }
        if let Some(temperature) = self.temperature {
            request["temperature"] = json!(temperature);
        }
        if let Some(key) = &self.cache_key {
            request["prompt_cache_key"] = json!(key);
        }
        match &self.reasoning {
            Some(Reasoning::Effort(effort)) => {
                request["reasoning_effort"] = json!(effort);
            }
            Some(Reasoning::Budget(_)) => {
                return Err(ModelError::InvalidConfiguration(
                    "OpenAI expects a reasoning effort",
                ));
            }
            None => (),
        }
        Ok(request)
    }
}

pub struct CompletionsEndpoint {
    url: Url,
    headers: HeaderMap,
    format: ModelFormat,
}

impl CompletionsEndpoint {
    /// The token is issued by the Filo model proxy, not by the upstream provider.
    pub fn via_proxy(
        base_url: &str,
        token: &str,
        headers: &BTreeMap<String, String>,
    ) -> Result<Self, ModelError> {
        Self::via_proxy_format(ModelFormat::OpenaiCompletions, base_url, token, headers)
    }

    pub fn via_proxy_format(
        format: ModelFormat,
        base_url: &str,
        token: &str,
        headers: &BTreeMap<String, String>,
    ) -> Result<Self, ModelError> {
        if token.trim().is_empty() {
            return Err(ModelError::InvalidConfiguration("proxy token is required"));
        }
        Self::new(format, base_url, Some(token), headers)
    }

    pub fn format(&self) -> ModelFormat {
        self.format
    }

    /// Direct access is only available to development builds.
    #[cfg(debug_assertions)]
    pub fn debug_direct(base_url: &str) -> Result<Self, ModelError> {
        let token = match std::env::var("FILO_LLM_TEST_API_KEY") {
            Ok(token) => Some(token),
            Err(std::env::VarError::NotPresent) => None,
            Err(_) => {
                return Err(ModelError::InvalidConfiguration(
                    "test API key must be UTF-8",
                ));
            }
        };
        Self::new(
            ModelFormat::OpenaiCompletions,
            base_url,
            token.as_deref(),
            &BTreeMap::new(),
        )
    }

    fn new(
        format: ModelFormat,
        base_url: &str,
        token: Option<&str>,
        headers: &BTreeMap<String, String>,
    ) -> Result<Self, ModelError> {
        let mut url = Url::parse(base_url)
            .map_err(|_| ModelError::InvalidConfiguration("invalid endpoint URL"))?;
        if !matches!(url.scheme(), "http" | "https")
            || url.host().is_none()
            || !url.username().is_empty()
            || url.password().is_some()
            || url.fragment().is_some()
        {
            return Err(ModelError::InvalidConfiguration(
                "expected an HTTP endpoint without embedded credentials or a fragment",
            ));
        }
        url.path_segments_mut()
            .map_err(|_| ModelError::InvalidConfiguration("endpoint has no hierarchical path"))?
            .pop_if_empty()
            .extend(format.path().iter().copied());

        let mut request_headers = HeaderMap::new();
        for (name, value) in headers {
            let name = HeaderName::from_bytes(name.as_bytes())
                .map_err(|_| ModelError::InvalidConfiguration("invalid header name"))?;
            let mut value = HeaderValue::from_str(value)
                .map_err(|_| ModelError::InvalidConfiguration("invalid header value"))?;
            value.set_sensitive(true);
            request_headers.insert(name, value);
        }
        if format == ModelFormat::AnthropicMessages {
            request_headers
                .entry("anthropic-version")
                .or_insert(HeaderValue::from_static("2023-06-01"));
        }
        request_headers.insert(ACCEPT, HeaderValue::from_static("text/event-stream"));
        request_headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
        if let Some(token) = token {
            let mut value = HeaderValue::from_str(&format!("Bearer {token}"))
                .map_err(|_| ModelError::InvalidConfiguration("invalid token header"))?;
            value.set_sensitive(true);
            request_headers.insert(AUTHORIZATION, value);
        }
        Ok(Self {
            url,
            headers: request_headers,
            format,
        })
    }
}

/// Reuse a client across requests to share the HTTP connection pool.
pub struct CompletionsClient {
    client: Client,
    previews: std::sync::Arc<crate::media::PreviewCache>,
}

impl CompletionsClient {
    pub fn new() -> Result<Self, ModelError> {
        let client = Client::builder()
            .no_proxy()
            .redirect(Policy::none())
            .connect_timeout(Duration::from_secs(10))
            .read_timeout(Duration::from_secs(60))
            .build()
            .map_err(|_| ModelError::InvalidConfiguration("could not initialize HTTP client"))?;
        Ok(Self {
            client,
            previews: Default::default(),
        })
    }

    pub async fn stream(
        &self,
        endpoint: &CompletionsEndpoint,
        request: &CompletionsRequest,
    ) -> Result<impl Stream<Item = Result<StreamEvent, ModelError>> + use<>, ModelError> {
        self.stream_request(endpoint, request, false).await
    }

    /// Only interactive turns may opt into server tools at the desktop proxy.
    pub async fn stream_turn(
        &self,
        endpoint: &CompletionsEndpoint,
        request: &CompletionsRequest,
    ) -> Result<impl Stream<Item = Result<StreamEvent, ModelError>> + use<>, ModelError> {
        self.stream_request(endpoint, request, true).await
    }

    async fn stream_request(
        &self,
        endpoint: &CompletionsEndpoint,
        request: &CompletionsRequest,
        turn: bool,
    ) -> Result<impl Stream<Item = Result<StreamEvent, ModelError>> + use<>, ModelError> {
        let format = endpoint.format;
        let body = if request.has_images() {
            // Decoding and scaling must not block the turn's cancellation or input.
            let mut copy = request.clone();
            let previews = self.previews.clone();
            tokio::task::spawn_blocking(move || {
                copy.prepare_images(&previews)?;
                copy.request_bytes(format)
            })
            .await
            .map_err(|_| ModelError::ImageInput)??
        } else {
            request.request_bytes(format)?
        };
        let mut headers = endpoint.headers.clone();
        headers.remove("x-filo-turn");
        headers.remove("x-filo-session");
        if endpoint.url.host_str() == Some("127.0.0.1")
            && endpoint.url.path().starts_with("/providers/")
        {
            if turn {
                headers.insert("x-filo-turn", HeaderValue::from_static("1"));
            }
            if let Some(session) = request.session.as_deref().filter(|id| !id.is_empty())
                && let Ok(session) = HeaderValue::from_str(session)
            {
                headers.insert("x-filo-session", session);
            }
        }
        let response = self
            .client
            .post(endpoint.url.clone())
            .headers(headers)
            .body(body)
            .send()
            .await
            .map_err(|_| ModelError::Transport)?;

        let status = response.status();
        if !status.is_success() {
            let retry_after_seconds = response
                .headers()
                .get(RETRY_AFTER)
                .and_then(|value| value.to_str().ok())
                .and_then(|value| retry_after(value, SystemTime::now()));
            // Error text can contain user data and is never returned to the caller, only its code.
            let mut stream = response.bytes_stream();
            let mut bytes = Vec::new();
            while let Some(Ok(chunk)) = stream.next().await {
                if bytes.len() + chunk.len() > 16 * 1024 {
                    break;
                }
                bytes.extend_from_slice(&chunk);
            }
            let payload = serde_json::from_slice::<Value>(&bytes).unwrap_or_default();
            let payload = payload.get("error").unwrap_or(&payload);
            return Err(
                ModelError::from_provider(payload, Some(status.as_u16())).unwrap_or_else(|| {
                    ModelError::Http {
                        status: status.as_u16(),
                        retry_after_seconds,
                        code: ModelError::code(payload),
                    }
                }),
            );
        }
        if let Some(content_type) = response.headers().get(CONTENT_TYPE)
            && content_type.to_str().is_ok_and(|value| {
                value
                    .split(';')
                    .next()
                    .unwrap_or_default()
                    .trim()
                    .eq_ignore_ascii_case("application/json")
            })
        {
            return Err(ModelError::InvalidEvent(
                "endpoint returned JSON instead of a stream",
            ));
        }
        Ok(decode_model_stream(
            endpoint.format,
            response.bytes_stream(),
        ))
    }
}

fn retry_after(value: &str, now: SystemTime) -> Option<u64> {
    let value = value.trim();
    if let Ok(seconds) = value.parse() {
        return Some(seconds);
    }
    let date = chrono::DateTime::parse_from_rfc2822(value).ok()?;
    let now: chrono::DateTime<chrono::Utc> = now.into();
    let millis = date.signed_duration_since(now).num_milliseconds();
    Some(u64::try_from(millis.max(0)).ok()?.div_ceil(1000))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn retry_after_accepts_seconds_and_http_dates() {
        let now = SystemTime::UNIX_EPOCH + Duration::from_millis(1_000_000_000_500);
        assert_eq!(retry_after(" 2 ", now), Some(2));
        assert_eq!(retry_after("Sun, 09 Sep 2001 01:46:42 GMT", now), Some(2));
        assert_eq!(retry_after("invalid", now), None);
    }

    #[test]
    fn endpoint_preserves_proxy_path_and_prevents_header_override() {
        let endpoint = CompletionsEndpoint::via_proxy(
            "http://127.0.0.1:1234/proxy/model/v1/?profile=local",
            "fixture",
            &BTreeMap::from([("Authorization".into(), "not-the-proxy-token".into())]),
        )
        .unwrap();
        assert_eq!(
            endpoint.url.as_str(),
            "http://127.0.0.1:1234/proxy/model/v1/chat/completions?profile=local"
        );
        assert_eq!(endpoint.headers[AUTHORIZATION], "Bearer fixture");
        assert!(endpoint.headers[AUTHORIZATION].is_sensitive());
        assert!(
            CompletionsEndpoint::via_proxy(
                "http://user:pass@127.0.0.1/v1",
                "fixture",
                &BTreeMap::new()
            )
            .is_err()
        );
    }
}
