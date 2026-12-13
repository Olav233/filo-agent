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
