//! Native tools belong to the selected official endpoint, never to a model name alone.
use super::{
    Api, Body, BodyExt, Bytes, CONTENT_TYPE, Client, Duration, Full, Incoming, Limited, Method,
    Request, Response, Route, StatusCode, Url, Value, failure, json,
};

pub(super) fn deepseek_base(base: &str) -> bool {
    matches!(
        base.trim_end_matches('/'),
        "https://api.deepseek.com" | "https://api.deepseek.com/v1"
    )
}

fn qwen_chat(model: &str) -> bool {
    let family = model.split('-').next().unwrap_or_default();
    let tier = model.split('-').nth(1).unwrap_or_default();
    matches!(
        family,
        "qwen" | "qwen3.5" | "qwen3.6" | "qwen3.7" | "qwen3.8" | "qwen4"
    ) && matches!(tier, "plus" | "flash" | "max")
}

pub(super) fn prepare(target: &Url, api: Api, raw: Bytes) -> Bytes {
    let Some(base) = target.as_str().strip_suffix(api.suffix()) else {
        return raw;
    };
    let deepseek = deepseek_base(base);
    let dashscope = matches!(
        base,
        "https://dashscope.aliyuncs.com/compatible-mode/v1"
            | "https://dashscope-intl.aliyuncs.com/compatible-mode/v1"
            | "https://dashscope-us.aliyuncs.com/compatible-mode/v1"
    );
    if !deepseek && !dashscope {
        return raw;
    }
    let Ok(mut body) = serde_json::from_slice::<Value>(&raw) else {
        return raw;
    };
    if body["stream"] != true || !(body["tool_choice"].is_null() || body["tool_choice"] == "auto") {
        return raw;
    }
    let model = body["model"].as_str().unwrap_or_default();
    if dashscope && api == Api::OpenaiCompletions && qwen_chat(model) {
        body["enable_search"] = json!(true);
    } else {
        let kinds: &[&str] = match (deepseek, api, model) {
            (true, Api::OpenaiCompletions | Api::OpenaiResponses, "deepseek-flash") => {
                &["deepseek_web_search", "deepseek_read_url"]
            }
            (true, Api::OpenaiResponses, "deepseek-v4-pro") => &["web_search"],
            (false, Api::OpenaiResponses, id) if qwen_chat(id) => &["web_search"],
            _ => return raw,
        };
        let Some(tools) = body.as_object_mut().and_then(|map| {
            map.entry("tools")
                .or_insert_with(|| json!([]))
                .as_array_mut()
        }) else {
            return raw;
        };
        // Flash rejects its chatbot search tools alongside client functions (HTTP 400).
        if (kinds.contains(&"deepseek_web_search") && !tools.is_empty())
            || tools.iter().any(|tool| tool["type"] != "function")
        {
            return raw;
        }
        tools.extend(kinds.iter().map(|kind| json!({"type":kind})));
    }
    Bytes::from(body.to_string())
}

pub(super) fn project_search(route: &Route) -> bool {
    let flash = route.for_model("deepseek-flash");
    matches!(flash.api, Api::OpenaiCompletions | Api::OpenaiResponses)
        && flash
            .target
            .as_str()
            .strip_suffix(flash.api.suffix())
            .is_some_and(deepseek_base)
        && !flash.key.is_empty()
        && flash
            .models
            .iter()
            .any(|model| model["id"] == "deepseek-flash")
}

// Keep the request independent of the model conversation and caller-supplied headers.
pub(super) fn project_request(
    route: &Route,
    client: &Client,
    action: &str,
    raw: &[u8],
) -> Option<reqwest::RequestBuilder> {
    let body: Value = serde_json::from_slice(raw).ok()?;
    let payload = match action {
        "search" => {
            let query = body["query"].as_str()?.trim();
            let count = body["count"].as_u64()?;
            if query.is_empty() || query.chars().count() > 2000 || !(1..=10).contains(&count) {
                return None;
            }
            json!({"query":query,"count":count})
        }
        "fetch" => {
            let url = body["url"].as_str()?;
            let target = Url::parse(url).ok()?;
            if url.len() > 8192
                || !matches!(target.scheme(), "https" | "http")
                || target.host().is_none()
                || !target.username().is_empty()
                || target.password().is_some()
            {
                return None;
            }
            json!({"url":url})
        }
        _ => return None,
    };
    Some(
        client
            .post(format!("https://api.deepseek.com/v1/tools/{action}"))
            .header(
                super::AUTHORIZATION,
                route.for_model("deepseek-flash").key.clone(),
            )
            .header(super::CONTENT_TYPE, "application/json")
            .body(payload.to_string()),
    )
}

pub(super) async fn execute(
    route: &Route,
    client: &Client,
    action: String,
    request: Request<Incoming>,
) -> Response<Body> {
    if request.method() != Method::POST
        || request.uri().query().is_some()
        || !matches!(action.as_str(), "search" | "fetch")
        || !project_search(route)
    {
        return failure(StatusCode::NOT_FOUND, "Unknown web route");
    }

    let Ok(body) = Limited::new(request.into_body(), 32 * 1024).collect().await else {
        return failure(StatusCode::PAYLOAD_TOO_LARGE, "Web request is too large");
    };
    let Some(upstream) = project_request(route, client, &action, &body.to_bytes()) else {
        return failure(StatusCode::BAD_REQUEST, "Invalid web request");
    };
    let _ticket = route.permit().await;
    let Ok(mut response) = upstream.timeout(Duration::from_secs(30)).send().await else {
        return failure(StatusCode::BAD_GATEWAY, "Web service unavailable");
    };
    if !response.status().is_success() {
        return failure(response.status(), "Web request failed");
    }
    let mut bytes = Vec::new();
    loop {
        match response.chunk().await {
            Ok(Some(chunk)) if bytes.len() + chunk.len() <= 4 * 1024 * 1024 => {
                bytes.extend_from_slice(&chunk)
            }
            Ok(None) => break,
            _ => return failure(StatusCode::BAD_GATEWAY, "Invalid web response"),
        }
    }
    Response::builder()
        .header(CONTENT_TYPE, "application/json")
        .body(
            Full::new(Bytes::from(bytes))
                .map_err(|never| match never {})
                .boxed_unsync(),
        )
        .expect("valid web response")
}
