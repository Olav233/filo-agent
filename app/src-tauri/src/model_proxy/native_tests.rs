use super::*;

#[tokio::test]
async fn native_routes_bind_model_auth_and_payload_to_one_provider() -> io::Result<()> {
    for (format, header, credential, suffix, wire) in [
        (
            "mistral-conversations",
            "authorization",
            "Bearer synthetic",
            "/chat/completions",
            "mistral-conversations",
        ),
        (
            "pi-messages",
            "authorization",
            "Bearer synthetic",
            "/messages",
            "pi-messages",
        ),
        (
            "google-generative-ai",
            "x-goog-api-key",
            "synthetic",
            "/generate",
            "google-generative-ai",
        ),
        (
            "google-vertex",
            "authorization",
            "Bearer synthetic",
            "/generate",
            "google-vertex",
        ),
        (
            "azure-openai-responses",
            "api-key",
            "synthetic",
            "/responses",
            "openai-responses",
        ),
        (
            "azure-openai-completions",
            "api-key",
            "synthetic",
            "/chat/completions",
            "openai-completions",
        ),
    ] {
        let api: Api = serde_json::from_value(json!(format)).unwrap();
        let proxy = ModelProxy::start(vec![ProviderInput::preview(
            "native".into(),
            api,
            "https://provider.example/base/v1".into(),
            "synthetic".into(),
            vec![json!({"id":"fixture", "deployment":"prod-a"})],
        )])
        .await?;
        let catalog = proxy.catalog();
        assert_eq!(catalog["providers"][0]["api"], wire);
        assert!(!catalog.to_string().contains("synthetic"));
        assert!(!catalog.to_string().contains("prod-a"));
        let route = proxy.state.routes.lock().unwrap()["native"].clone();
        assert_eq!(route.api.suffix(), suffix);
        let build = |model: &str, accept| {
            let body = json!({"model":model,"contents":[{}]}).to_string();
            route
                .upstream_request(&proxy.state.client, body.into(), accept)
                .map(|r| r.build().unwrap())
        };
        for accept in ["application/json", "text/event-stream"] {
            let req = build("fixture", accept).unwrap();
            assert_eq!(req.headers()[header], credential);
            assert!(req.headers()[header].is_sensitive());
            assert_eq!(
                req.headers().contains_key(AUTHORIZATION),
                header == "authorization"
            );
            let body: Value =
                serde_json::from_slice(req.body().unwrap().as_bytes().unwrap()).unwrap();
            if format.starts_with("google") {
                let endpoint = if accept == "application/json" {
                    "generateContent"
                } else {
                    "streamGenerateContent?alt=sse"
                };
                assert_eq!(
                    req.url().as_str(),
                    format!("https://provider.example/base/v1/models/fixture:{endpoint}")
                );
                assert!(body.get("model").is_none());
                assert!(build("../bad", accept).is_err());
                assert!(build("another", accept).is_err());
            } else {
                assert_eq!(req.url().path(), format!("/base/v1{suffix}"));
                if format.starts_with("azure") {
                    assert_eq!(body["model"], "prod-a");
                    assert!(build("another", accept).is_err());
                } else {
                    assert_eq!(body["model"], "fixture");
                }
            }
        }
    }
    Ok(())
}

#[test]
fn radius_probe_requires_a_successful_terminal_event() {
    assert!(check_pi_probe(br#"data: {"type":"start"}"#).is_err());
    assert!(
        check_pi_probe(br#"data: {"type":"error","errorMessage":"private data"}"#)
            .unwrap_err()
            .find("private")
            .is_none()
    );
    assert!(
        check_pi_probe(
            br#"data: {"type":"start"}

data: {"type":"done","reason":"stop"}
"#
        )
        .is_ok()
    );
}

#[tokio::test]
async fn copilot_headers_follow_the_mapped_request_and_never_apply_to_other_hosts() -> io::Result<()>
{
    for (base, api, method) in [
        (
            "https://api.individual.githubcopilot.com/v1",
            Api::AnthropicMessages,
            "/v1/messages",
        ),
        (
            "https://api.business.githubcopilot.com",
            Api::OpenaiCompletions,
            "/chat/completions",
        ),
        (
            "https://api.enterprise.githubcopilot.com",
            Api::OpenaiResponses,
            "/responses",
        ),
    ] {
        let proxy = ModelProxy::start(vec![ProviderInput::preview(
            "gh".into(),
            api,
            base.into(),
            "fixture".into(),
            vec![json!({"id":"m"})],
        )])
        .await?;
        let route = proxy.state.routes.lock().unwrap()["gh"].clone();
        let request = |body: Value| {
            route
                .upstream_request(
                    &proxy.state.client,
                    body.to_string().into(),
                    "text/event-stream",
                )
                .unwrap()
                .build()
                .unwrap()
        };
        let user =
            request(json!({"model":"m","messages":[{"role":"user","content":[{"type":"image"}]}]}));
        assert_eq!(user.url().path(), method);
        assert_eq!(user.headers()[AUTHORIZATION], "Bearer fixture");
        assert!(user.headers().get("x-api-key").is_none());
        assert_eq!(user.headers()["x-initiator"], "user");
        assert_eq!(user.headers()["copilot-vision-request"], "true");
        let agent = request(json!({"model":"m","input":[{"type":"function_call_output"}]}));
        assert_eq!(agent.headers()["x-initiator"], "agent");
        assert!(agent.headers().get("copilot-vision-request").is_none());
        let result = request(
            json!({"model":"m","messages":[{"role":"user","content":[{"type":"tool_result"}]}]}),
        );
        assert_eq!(result.headers()["x-initiator"], "agent");
    }
    assert!(!copilot_endpoint(
        &Url::parse("https://api.githubcopilot.com.elsewhere.test").unwrap()
    ));
    Ok(())
}

#[tokio::test]
async fn mixed_catalog_rejects_undeclared_origins_and_keeps_one_public_entry() -> io::Result<()> {
    let make = |base: &str, api: Api, second: Api| {
        ProviderInput::preview(
            "sample".into(),
            api,
            base.into(),
            "synthetic".into(),
            vec![json!({"id":"first"}), json!({"id":"second","api":second})],
        )
    };
    for address in [
        "https://relay.example/v1",
        "https://openrouter.ai.example/api/v1",
        "http://openrouter.ai/api/v1",
        "https://openrouter.ai/api/custom",
        "https://gateway.ai.cloudflare.com/v1/account/invalid/extra/compat",
    ] {
        assert!(
            ModelProxy::start(vec![make(
                address,
                Api::OpenaiCompletions,
                Api::AnthropicMessages
            )])
            .await
            .is_err()
        );
    }
    let base = "https://openrouter.ai/api/v1";
    assert!(
        ModelProxy::start(vec![make(
            base,
            Api::OpenaiCompletions,
            Api::GoogleGenerativeAi
        )])
        .await
        .is_err()
    );
    let proxy = ModelProxy::start(vec![make(
        base,
        Api::OpenaiCompletions,
        Api::AnthropicMessages,
    )])
    .await?;
    let config = proxy.catalog();
    assert_eq!(config["providers"].as_array().unwrap().len(), 1);
    assert_eq!(
        config["providers"][0]["models"][1]["api"],
        "anthropic-messages"
    );
    assert!(!config.to_string().contains("openrouter.ai"));
    assert!(!config.to_string().contains("synthetic"));
    Ok(())
}

#[tokio::test]
async fn mixed_catalog_builds_every_builtin_format_on_the_selected_service() -> io::Result<()> {
    let catalog: Vec<Value> =
        serde_json::from_str(include_str!("../../../src/lib/pi-models.json"))?;
    let defaults: Value = serde_json::from_str(include_str!("../../../src/lib/pi-defaults.json"))?;
    let mut checked = 0;
    let resolve = |route: &Value| {
        route["baseUrl"]
            .as_str()
            .unwrap()
            .replace("{AZURE_RESOURCE}", "sample")
            .replace("{CLOUDFLARE_ACCOUNT_ID}", "account")
            .replace("{CLOUDFLARE_GATEWAY_ID}", "gw_2")
    };
    for service in catalog {
        let routes = service["routes"].as_array().unwrap();
        if routes.len() < 2 || service["id"] == "amazon-bedrock" {
            continue;
        }
        let default = &defaults[service["id"].as_str().unwrap()];
        let primary = routes
            .iter()
            .find(|route| {
                route["models"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|m| m[0] == *default)
            })
            .unwrap();
        let models = routes
            .iter()
            .enumerate()
            .map(|(i, route)| {
                let mut model = json!({"id":format!("m{i}")});
                if primary["api"] != route["api"] {
                    model["api"] = route["api"].clone();
                }
                model
            })
            .collect();
        let proxy = ModelProxy::start(vec![ProviderInput::preview(
            "one".into(),
            serde_json::from_value(primary["api"].clone())?,
            resolve(primary),
            "synthetic".into(),
            models,
        )])
        .await?;
        let published = proxy.catalog();
        let root = proxy.state.routes.lock().unwrap()["one"].clone();
        assert_eq!(root.alternates.len() + 1, routes.len());
        for (i, route) in routes.iter().enumerate() {
            let id = format!("m{i}");
            let api: Api = serde_json::from_value(route["api"].clone())?;
            let selected = root.for_model(&id);
            assert!(std::ptr::eq(
                selected,
                root.for_suffix(api.suffix().trim_start_matches('/'))
                    .unwrap()
            ));
            assert!(
                Arc::ptr_eq(&root.slots, &selected.slots)
                    && Arc::ptr_eq(&root.pause, &selected.pause)
            );
            assert_eq!(
                selected.target.as_str(),
                format!("{}{}", resolve(route), api.suffix())
            );
            let models = &published["providers"][0]["models"];
            let wire = models[i]["api"]
                .as_str()
                .unwrap_or(published["providers"][0]["api"].as_str().unwrap());
            assert_eq!(wire, api.name());
            let body = Bytes::from(
                json!({"model":id,"messages":[{"role":"user","content":"hello"}]}).to_string(),
            );
            let request = selected
                .upstream_request(&proxy.state.client, body, "application/json")
                .unwrap()
                .build()
                .unwrap();
            let header = api.credential_header(request.url());
            assert!(request.headers()[header].is_sensitive());
            assert!(
                request.headers()[header]
                    == if header == "authorization" {
                        "Bearer synthetic"
                    } else {
                        "synthetic"
                    }
            );
            checked += 1;
        }
    }
    assert_eq!(checked, 20);
    Ok(())
}

#[tokio::test]
async fn native_search_uses_the_official_model_wire_without_exa() -> io::Result<()> {
    let proxy = ModelProxy::start(vec![ProviderInput::preview(
        "ds".into(),
        Api::OpenaiCompletions,
        "https://api.deepseek.com".into(),
        "synthetic".into(),
        vec![
            json!({"id":"deepseek-flash"}),
            json!({"id":"deepseek-v4-pro"}),
        ],
    )])
    .await?;
    let root = proxy.state.routes.lock().unwrap()["ds"].clone();
    for (model, path, kinds) in [
        (
            "deepseek-flash",
            "/chat/completions",
            vec!["deepseek_web_search", "deepseek_read_url"],
        ),
        ("deepseek-v4-pro", "/responses", vec!["web_search"]),
    ] {
        let route = root.for_model(model);
        assert_eq!(route.target.path(), path);
        let initial = if model == "deepseek-flash" {
            vec![]
        } else {
            vec![json!({"type":"function","name":"read"})]
        };
        let raw = Bytes::from(
            json!({
                "model":model,"stream":true,"tool_choice":"auto","tools":initial
            })
            .to_string(),
        );
        let prepared = native_search::prepare(&route.target, route.api, raw.clone());
        let body: Value = serde_json::from_slice(&prepared)?;
        assert_eq!(body["tool_choice"], "auto");
        let tools = body["tools"].as_array().unwrap();
        assert_eq!(&tools[..initial.len()], initial);
        assert_eq!(
            tools[initial.len()..]
                .iter()
                .map(|t| t["type"].as_str().unwrap())
                .collect::<Vec<_>>(),
            kinds
        );
        assert_eq!(
            native_search::prepare(&route.target, route.api, prepared.clone()),
            prepared
        );
        let none =
            Bytes::from(json!({"model":model,"tool_choice":"none","stream":true}).to_string());
        assert_eq!(
            native_search::prepare(&route.target, route.api, none.clone()),
            none
        );
    }
    let raw = Bytes::from_static(br#"{"model":"deepseek-flash","stream":true}"#);
    for url in [
        "https://api.deepseek.com.example/chat/completions",
        "https://api.deepseek.com:8443/chat/completions",
        "http://api.deepseek.com/chat/completions",
        "https://api.deepseek.com/relay/chat/completions",
        "http://127.0.0.1/chat/completions",
    ] {
        assert_eq!(
            native_search::prepare(
                &Url::parse(url).unwrap(),
                Api::OpenaiCompletions,
                raw.clone()
            ),
            raw
        );
    }
    let body: Value = serde_json::from_slice(&native_search::prepare(&root.target, root.api, raw))?;
    assert_eq!(body["tools"][0]["type"], "deepseek_web_search");
    assert!(body.get("tool_choice").is_none());
    let url =
        Url::parse("https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions").unwrap();
    let chat = Bytes::from_static(br#"{"model":"qwen3.7-plus","stream":true}"#);
    let qwen: Value =
        serde_json::from_slice(&native_search::prepare(&url, Api::OpenaiCompletions, chat))?;
    assert_eq!(qwen["enable_search"], true);
    assert!(qwen.get("search_options").is_none());
    Ok(())
}

#[test]
fn flash_keeps_function_tools_separate_from_server_search() {
    for api in [Api::OpenaiCompletions, Api::OpenaiResponses] {
        let url = Url::parse(&format!("https://api.deepseek.com/v1{}", api.suffix())).unwrap();
        for count in [1, 4, 13] {
            let functions = (0..count).map(|index| {
                let mut spec = json!({"name":format!("tool_{index}"),"parameters":{"type":"object","properties":{}}});
                if api == Api::OpenaiCompletions {
                    json!({"type":"function","function":spec})
                } else {
                    spec["type"] = json!("function");
                    spec
                }
            }).collect::<Vec<_>>();
            let raw = Bytes::from(json!({"model":"deepseek-flash","stream":true,"tool_choice":"auto","tools": functions}).to_string());
            assert!(
                native_search::prepare(&url, api, raw.clone()) == raw,
                "Flash rejected mixed local and server tools with HTTP 400"
            );
        }
    }
}

#[tokio::test]
async fn project_web_routes_are_private_and_only_for_official_flash() -> io::Result<()> {
    let proxy = ModelProxy::start(
        ["https://api.deepseek.com/v1", "https://other.example/v1"]
            .into_iter()
            .enumerate()
            .map(|(n, base)| {
                ProviderInput::preview(
                    format!("ds{n}"),
                    Api::OpenaiCompletions,
                    base.into(),
                    "synthetic".into(),
                    vec![json!({"id":"deepseek-flash"})],
                )
            })
            .collect(),
    )
    .await?;
    let catalog = proxy.catalog();
    for provider in catalog["providers"].as_array().unwrap() {
        assert_eq!(
            provider["models"][0]["projectWebSearch"] == true,
            provider["id"] == "ds0"
        );
    }
    for (id, auth, path, body, status) in [
        ("ds0", false, "search", "{}", 401),
        ("ds1", true, "fetch", "{}", 404),
        ("ds0", true, "contents", "{}", 404),
        ("ds0", true, "search", r#"{"query":"test","count":0}"#, 400),
        (
            "ds0",
            true,
            "fetch",
            r#"{"url":"file:///tmp/example"}"#,
            400,
        ),
    ] {
        let mut request = proxy
            .state
            .client
            .post(format!(
                "http://{}/providers/{id}/tools/{path}",
                proxy.endpoint
            ))
            .body(body);
        if auth {
            request = request.bearer_auth(&proxy.token);
        }
        assert_eq!(
            request
                .send()
                .await
                .map_err(io::Error::other)?
                .status()
                .as_u16(),
            status
        );
    }
    let routes = proxy.state.routes.lock().unwrap();
    for (path, raw, expected) in [
        (
            "search",
            json!({"query":"example","count":3,"messages":["private"]}),
            json!({"query":"example","count":3}),
        ),
        (
            "fetch",
            json!({"url":"https://example.org","headers":{"extra":"private"}}),
            json!({"url":"https://example.org"}),
        ),
    ] {
        let request = native_search::project_request(
            &routes["ds0"],
            &proxy.state.client,
            path,
            raw.to_string().as_bytes(),
        )
        .unwrap()
        .build()
        .unwrap();
        assert_eq!(
            request.url().as_str(),
            format!("https://api.deepseek.com/v1/tools/{path}")
        );
        assert_eq!(request.headers()[AUTHORIZATION], "Bearer synthetic");
        assert_eq!(
            serde_json::from_slice::<Value>(request.body().unwrap().as_bytes().unwrap())?,
            expected
        );
    }
    Ok(())
}

#[test]
fn opencode_gets_a_session_and_our_name_and_no_other_service_does() {
    let go = Url::parse("https://opencode.ai/inference/go/openai/v1/chat/completions").unwrap();
    let headers = opencode_headers(&go, Some(HeaderValue::from_static("conversation-1")));
    assert_eq!(headers["x-opencode-session"], "conversation-1");
    assert!(headers[USER_AGENT].to_str().unwrap().starts_with("filo/"));
    // A connection test belongs to no conversation, and is refused without a session all the same.
    let first = opencode_headers(&go, None)["x-opencode-session"].clone();
    assert!(!first.is_empty());
    assert_ne!(first, opencode_headers(&go, None)["x-opencode-session"]);
    for other in [
        "https://api.deepseek.com/chat/completions",
        "https://opencode.ai.example.com/v1/chat/completions",
        "http://opencode.ai/inference/go/openai/v1/chat/completions",
    ] {
        let session = Some(HeaderValue::from_static("conversation-1"));
        assert!(opencode_headers(&Url::parse(other).unwrap(), session).is_empty());
    }
}
