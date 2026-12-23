use super::*;

#[test]
fn callback_matches_the_attempt_and_rejects_ambiguous_parameters() {
    let state = "fixture-state";
    let result = parse_callback(
        "/auth/callback?state=fixture-state&code=fixture-code&client_id=oaiapp_example",
        state,
        None,
    )
    .unwrap()
    .unwrap();
    assert_eq!(result.code, "fixture-code");
    assert_eq!(result.client_id, "oaiapp_example");
    assert!(
        parse_callback("/favicon.ico", state, None)
            .unwrap()
            .is_none()
    );
    assert!(parse_callback("/auth/callback?code=wrong&state=wrong", state, None).is_err());
    assert!(
        parse_callback(
            "/auth/callback?state=fixture-state&state=fixture-state&code=x",
            state,
            None
        )
        .is_err()
    );
    assert!(
        parse_callback(
            "/auth/callback?state=fixture-state&error=access_denied",
            state,
            None
        )
        .is_err()
    );
    assert!(
        parse_callback(
            "/auth/callback?state=fixture-state&code=x&client_id=oaiapp_other",
            state,
            Some("oaiapp_original"),
        )
        .is_err()
    );
}

#[test]
fn extracts_only_selectable_models_and_uses_each_model_once() {
    let models = selectable_models(&serde_json::json!({"models":[
        {"slug":"show","display_name":"Visible","visibility":"list","context_window":32000},
        {"slug":"hide","display_name":"Hidden","visibility":"hidden"},
        {"slug":"show","display_name":"Duplicate","visibility":"list"}
    ]}));
    assert_eq!(models.len(), 1);
    assert_eq!(models[0].id, "show");
    assert_eq!(models[0].name, "Visible");
    assert_eq!(models[0].context_window, 32000);
}

#[test]
fn plan_image_support_follows_the_catalog_and_preserves_screenshot_output() {
    let models = selectable_models(&serde_json::json!({"models":[
        {"slug":"vision","visibility":"list","input_modalities":["text","image","audio"]},
        {"slug":"gpt-6.2-sol","visibility":"list","input_modalities":["text"]},
        {"slug":"unknown","visibility":"list"}
    ]}));
    for route in [LoginRoute::Codex, LoginRoute::Official] {
        assert!(models[0].accepts_images(route));
        assert!(!models[1].accepts_images(route));
        assert!(!models[2].accepts_images(route));
    }
    let request = serde_json::json!({"input":[
        {"type":"function_call_output","call_id":"shot","output":[
            {"type":"input_text","text":"Viewport"},
            {"type":"input_image","image_url":"data:image/jpeg;base64,/9j/2Q==","detail":"auto"}
        ]}
    ]});
    for codex in [false, true] {
        let body: Value = serde_json::from_slice(
            &prepare_request(request.to_string().as_bytes(), codex).unwrap(),
        )
        .unwrap();
        assert_eq!(body["input"], request["input"]);
    }
}

#[test]
fn keeps_the_reasoning_levels_each_model_lists() {
    let models = selectable_models(&serde_json::json!({"models":[
        {"slug":"deep","visibility":"list","supported_reasoning_levels":[
            {"effort":"low","description":"Fast"},{"effort":"medium"},{"effort":"xhigh"},
            {"effort":"ultra"},{"effort":"persistent"},{"effort":"low"},{"description":"missing"}
        ]},
        {"slug":"quick","visibility":"list","supported_reasoning_levels":[{"effort":"none"},{"effort":"minimal"}]},
        {"slug":"plain","visibility":"list"}
    ]}));
    assert_eq!(models[0].reasoning_levels, ["low", "medium", "xhigh"]);
    assert_eq!(models[1].reasoning_levels, ["none", "minimal"]);
    assert!(models[2].reasoning_levels.is_empty());
    // Accounts saved before levels were read still load; the next refresh fills them in.
    let saved: PlanModel =
        serde_json::from_value(serde_json::json!({"id":"old","name":"Old","contextWindow":32000}))
            .unwrap();
    assert!(saved.reasoning_levels.is_empty());
}

#[test]
fn verifies_identity_audience_nonce_and_expiry_after_signature_check() {
    let mut claims: IdClaims = serde_json::from_value(serde_json::json!({
        "iss":ISSUER, "aud":"oaiapp_view", "exp":1200, "nonce":"correct",
        "sub":"subject", "email":"example@example.invalid",
    }))
    .unwrap();
    assert!(claims.matches("oaiapp_view", "correct", 1000));
    assert!(!claims.matches("oaiapp_other", "correct", 1000));
    assert!(!claims.matches("oaiapp_view", "wrong", 1000));
    assert!(!claims.matches("oaiapp_view", "correct", 1200));
    claims.issuer = "https://other.invalid".into();
    assert!(!claims.matches("oaiapp_view", "correct", 1000));
}

#[test]
fn plan_request_preserves_user_history_and_omits_disallowed_fields() {
    let request = serde_json::json!({
        "model":"chosen","stream":false,"store":true,
        "max_output_tokens":500,"temperature":0.2,"previous_response_id":"obsolete",
        "input":[{"role":"system","content":"rules"},{"role":"user","content":"hello"},
                 {"type":"function_call_output","call_id":"call","output":"result"}]
    });
    let body: Value =
        serde_json::from_slice(&prepare_request(request.to_string().as_bytes(), false).unwrap())
            .unwrap();
    assert_eq!(body["stream"], true);
    assert_eq!(body["store"], false);
    for name in ["max_output_tokens", "temperature", "previous_response_id"] {
        assert!(body.get(name).is_none());
    }
    assert_eq!(body["input"][0]["role"], "developer");
    assert_eq!(body["input"][1], request["input"][1]);
    assert_eq!(body["input"][2], request["input"][2]);
}

#[tokio::test]
async fn browser_callback_completes_over_loopback() -> Result<(), Box<dyn std::error::Error>> {
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let address = listener.local_addr()?;
    let callback = tokio::spawn(wait_callback(listener, "fixture-state", None));
    let client = Client::builder().no_proxy().build()?;
    let response = client
        .get(format!(
            "http://{address}/auth/callback?code=fake&client_id=oaiapp_fixture&state=fixture-state"
        ))
        .send()
        .await?;
    assert_eq!(response.status(), StatusCode::OK);
    assert!(response.text().await?.contains("Return to Filo"));
    assert_eq!(callback.await?.unwrap().client_id, "oaiapp_fixture");
    Ok(())
}

#[tokio::test]
async fn simultaneous_requests_share_one_rotating_refresh() -> Result<(), Box<dyn std::error::Error>>
{
    use http_body_util::{BodyExt, Full};
    use hyper::{
        Request,
        body::{Bytes, Incoming},
        server::conn::http1,
        service::service_fn,
    };
    use hyper_util::rt::TokioIo;
    use std::{
        convert::Infallible,
        sync::atomic::{AtomicUsize, Ordering},
    };
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let address = listener.local_addr()?;
    let calls = Arc::new(AtomicUsize::new(0));
    let captured = Arc::clone(&calls);
    let server = tokio::spawn(async move {
        while let Ok((stream, _)) = listener.accept().await {
            let calls = Arc::clone(&captured);
            tokio::spawn(async move {
                let handler = service_fn(move |request: Request<Incoming>| {
                    let calls = Arc::clone(&calls);
                    async move {
                        let body = request.into_body().collect().await.unwrap().to_bytes();
                        let url = Url::parse(&format!(
                            "http://localhost/?{}",
                            std::str::from_utf8(&body).unwrap()
                        ))
                        .unwrap();
                        let form: HashMap<_, _> = url.query_pairs().collect();
                        assert_eq!(form.get("grant_type").unwrap(), "refresh_token");
                        assert_eq!(form.get("refresh_token").unwrap(), "synthetic-refresh");
                        assert_eq!(form.get("client_id").unwrap(), "oaiapp_fixture");
                        assert!(!form.contains_key("scope"));
                        calls.fetch_add(1, Ordering::SeqCst);
                        Ok::<_, Infallible>(hyper::Response::new(Full::new(Bytes::from(
                            serde_json::json!({
                                "access_token":"rotated-access","refresh_token":"rotated-refresh",
                                "token_type":"Bearer","expires_in":3600
                            })
                            .to_string(),
                        ))))
                    }
                });
                let _ = http1::Builder::new()
                    .serve_connection(TokioIo::new(stream), handler)
                    .await;
            });
        }
    });
    let session = PlanSession::fixture(true, Some(format!("http://{address}/token")));
    let (one, two, three) = tokio::join!(session.access(), session.access(), session.access());
    for result in [one, two, three] {
        assert_eq!(result.ok().as_deref(), Some("rotated-access"));
    }
    assert_eq!(calls.load(Ordering::SeqCst), 1);
    assert_eq!(
        session
            .state
            .lock()
            .await
            .tokens
            .as_ref()
            .and_then(|tokens| tokens.refresh.as_deref()),
        Some("rotated-refresh")
    );
    server.abort();
    Ok(())
}

#[test]
fn checks_the_signature_of_an_identity_token() {
    let fixture: Value = serde_json::from_str(include_str!("fixture.json")).unwrap();
    let keys: Jwks = serde_json::from_value(fixture["jwks"].clone()).unwrap();
    let token = fixture["idToken"].as_str().unwrap();
    assert!(verified_id(token, &keys, "oaiapp_fixture", "test-nonce", 2000).is_some());
    let (signed, signature) = token.rsplit_once('.').unwrap();
    let mut changed = signature.as_bytes().to_vec();
    changed[0] = if changed[0] == b'A' { b'B' } else { b'A' };
    let tampered = format!("{signed}.{}", String::from_utf8(changed).unwrap());
    assert!(verified_id(&tampered, &keys, "oaiapp_fixture", "test-nonce", 2000).is_none());
}

#[test]
fn sign_in_without_plan_scope_does_not_enable_inference() {
    let response = serde_json::from_value(serde_json::json!({
        "id_token":"fixture-id",
        "scope":"openid profile email"
    }))
    .unwrap();
    let tokens = Tokens::from_exchange(response, None).unwrap();
    assert!(!tokens.permits_plan());
    assert!(tokens.access.is_empty());
}

#[allow(dead_code, reason = "Used by the desktop preview integration tests")]
pub(crate) fn offline_codex_sign_in(account: &str) -> SignIn {
    let (identity, tokens) = codex::credentials(codex_fixture_response(account), None).unwrap();
    SignIn {
        identity,
        tokens,
        models: vec![],
        notice: None,
    }
}

fn codex_fixture_response(account: &str) -> TokenResponse {
    let payload = serde_json::json!({
        "https://api.openai.com/auth":{"chatgpt_account_id": account},
        "https://api.openai.com/profile":{"email":"fixture@example.invalid"},
        "sub":"fixture-user"
    });
    serde_json::from_value(serde_json::json!({
        "access_token":format!("fixture.{}.signature", URL_SAFE_NO_PAD.encode(payload.to_string())),
        "refresh_token":"fixture-rotation",
        "expires_in":864000
    }))
    .unwrap()
}

#[test]
fn codex_callback_and_account_are_bound_to_the_selected_route() {
    let url = codex::authorize_url("test-state", "challenge");
    let query: HashMap<_, _> = url.query_pairs().collect();
    assert_eq!(query["redirect_uri"], "http://localhost:1455/auth/callback");
    assert_eq!(query["code_challenge_method"], "S256");
    assert!(!query.contains_key("resource"));
    let callback = parse_callback(
        "/auth/callback?code=test&state=test-state",
        "test-state",
        Some(codex::CLIENT),
    )
    .unwrap()
    .unwrap();
    assert_eq!(callback.client_id, query["client_id"]);
    assert!(codex::credentials(codex_fixture_response(""), None).is_none());
    let (identity, tokens) = codex::credentials(codex_fixture_response("acct-1"), None).unwrap();
    assert_eq!(identity.email, "fixture@example.invalid");
    assert!(codex::credentials(codex_fixture_response("acct-2"), Some(&identity)).is_none());
    assert!(!tokens.permits_plan());
    assert!(codex::matches(&tokens.access, &identity));
    let mut other = identity.clone();
    other.codex_account = Some("acct-2".into());
    assert!(!codex::matches(&tokens.access, &other));
    let session = PlanSession::new(Client::new(), identity, String::new(), tokens);
    assert!(session.is_codex());
    assert!(session.status() == PlanAccess::Connected);
    let req = session
        .with_plan_headers(Client::new().post(codex::RESOURCE))
        .build()
        .unwrap();
    assert_eq!(req.headers()["chatgpt-account-id"], "acct-1");
    assert_eq!(req.headers()["openai-beta"], "responses=experimental");
    let official = PlanSession::fixture(false, None);
    assert!(!official.is_codex());
    let req = official
        .with_plan_headers(Client::new().post(RESOURCE))
        .build()
        .unwrap();
    assert!(!req.headers().contains_key("chatgpt-account-id"));
}

#[tokio::test]
async fn codex_loopback_exchanges_pkce_and_refreshes_without_official_resource()
-> Result<(), Box<dyn std::error::Error>> {
    use http_body_util::{BodyExt, Full};
    use hyper::{
        Request,
        body::{Bytes, Incoming},
        server::conn::http1,
        service::service_fn,
    };
    use hyper_util::rt::TokioIo;
    use std::convert::Infallible;
    let api = TcpListener::bind("127.0.0.1:0").await?;
    let endpoint = format!("http://{}/oauth/token", api.local_addr()?);
    let catalog = format!("http://{}/backend-api/codex/models", api.local_addr()?);
    let callback = TcpListener::bind("127.0.0.1:0").await?;
    let callback_address = callback.local_addr()?;
    let client = Client::builder().no_proxy().build()?;
    let (tx, rx) = tokio::sync::oneshot::channel::<Url>();
    let browser = tokio::spawn(async move {
        let url = rx.await.unwrap();
        let q: HashMap<_, _> = url.query_pairs().collect();
        assert_eq!(url.host_str(), Some("auth.openai.com"));
        let callback = format!(
            "http://{callback_address}/auth/callback?code=fixture&state={}",
            q["state"]
        );
        assert!(
            Client::builder()
                .no_proxy()
                .build()
                .unwrap()
                .get(callback)
                .send()
                .await
                .unwrap()
                .status()
                .is_success()
        );
        for step in 0..4 {
            let refresh = step == 2;
            let (stream, _) = api.accept().await.unwrap();
            let challenge = q["code_challenge"].to_string();
            let handler = service_fn(move |r: Request<Incoming>| {
                let challenge = challenge.clone();
                async move {
                    if step == 1 || step == 3 {
                        assert_eq!(r.method(), hyper::Method::GET);
                        assert_eq!(r.uri().path(), "/backend-api/codex/models");
                        assert!(r.uri().query().unwrap().contains("client_version="));
                        assert_eq!(r.headers()["chatgpt-account-id"], "account-1");
                        assert_eq!(r.headers()["originator"], "filo");
                        assert!(
                            r.headers()["authorization"]
                                .as_bytes()
                                .starts_with(b"Bearer fixture.")
                        );
                        let reply = serde_json::json!({"models":[{
                            "slug":if step==1{"fixture-login"}else{"fixture-refresh"},
                            "visibility":"list","context_window":44000,
                            "supported_reasoning_levels":[{"effort":"high"}]
                        }]});
                        return Ok::<_, Infallible>(hyper::Response::new(Full::new(Bytes::from(
                            reply.to_string(),
                        ))));
                    }
                    assert_eq!(r.uri().path(), "/oauth/token");
                    let body = r.into_body().collect().await.unwrap().to_bytes();
                    let url = Url::parse(&format!(
                        "http://localhost/?{}",
                        std::str::from_utf8(&body).unwrap()
                    ))
                    .unwrap();
                    let form: HashMap<_, _> = url.query_pairs().collect();
                    assert!(!form.contains_key("resource"));
                    assert_eq!(form["client_id"], codex::CLIENT);
                    if refresh {
                        assert_eq!(form["grant_type"], "refresh_token");
                        assert_eq!(form["refresh_token"], "fixture-rotation");
                    } else {
                        assert_eq!(form["grant_type"], "authorization_code");
                        assert_eq!(form["code"], "fixture");
                        assert_eq!(form["redirect_uri"], "http://localhost:1455/auth/callback");
                        assert_eq!(
                            challenge,
                            URL_SAFE_NO_PAD.encode(digest::digest(
                                &digest::SHA256,
                                form["code_verifier"].as_bytes()
                            ))
                        );
                    }
                    let reply = serde_json::json!({"access_token":codex_fixture_response("account-1").access_token,"refresh_token":"fixture-rotation","expires_in":if refresh{864000}else{20}});
                    Ok::<_, Infallible>(hyper::Response::new(Full::new(Bytes::from(
                        reply.to_string(),
                    ))))
                }
            });
            http1::Builder::new()
                .keep_alive(false)
                .serve_connection(TokioIo::new(stream), handler)
                .await
                .unwrap();
        }
    });
    let signed = timeout(
        Duration::from_secs(5),
        codex::login_on(
            &client,
            None,
            |url| tx.send(url).map_err(|_| "no browser".into()),
            callback,
            &endpoint,
            &catalog,
        ),
    )
    .await??;
    assert!(!signed.models.is_empty());
    assert_eq!(signed.models[0].id, "fixture-login");
    let mut session = PlanSession::new(client, signed.identity, String::new(), signed.tokens);
    assert_eq!(session.token_endpoint(), codex::TOKEN);
    assert_eq!(session.resource(), "https://chatgpt.com/backend-api/codex");
    Arc::get_mut(&mut session).unwrap().test_endpoint = Some(endpoint);
    Arc::get_mut(&mut session).unwrap().test_catalog = Some(catalog);
    assert!(session.access().await.is_ok());
    let refreshed = session.models().await.unwrap();
    assert_eq!(refreshed[0].id, "fixture-refresh");
    assert_eq!(refreshed[0].context_window, 44000);
    assert_eq!(refreshed[0].reasoning_levels, ["high"]);
    timeout(Duration::from_secs(5), browser).await??;
    assert!(session.state.lock().await.tokens.as_ref().unwrap().expires > unix_time() + 86400);
    let body:Value=serde_json::from_slice(&prepare_request(br#"{"input":[{"role":"system","content":"fixture"}],"store":true,"max_output_tokens":20,"prompt_cache_key":"test"}"#,true).unwrap())?;
    assert_eq!(body["input"][0]["role"], "developer");
    assert_eq!(body["prompt_cache_key"], "test");
    assert_eq!(body["include"][0], "reasoning.encrypted_content");
    assert_eq!(body["text"]["verbosity"], "low");
    assert_eq!(body["store"], false);
    assert!(body.get("max_output_tokens").is_none());
    Ok(())
}

#[test]
fn codex_catalog_syncs_visible_models_without_overlaying_fallbacks() {
    let payload = serde_json::json!({"models":[
        {"slug":"hidden","visibility":"hide","priority":0},
        {"slug":"later","visibility":"list","priority":5,"context_window":256000},
        {"slug":"gpt-6.3-astra","display_name":"GPT-6.3-Astra","visibility":"list","priority":1,
         "context_window":272000,"max_context_window":872000,
         "supported_reasoning_levels":[{"effort":"low"},{"effort":"max"},{"effort":"max"},{"effort":"ultra"}]},
        {"slug":"later","visibility":"list","priority":7},
        {"slug":"","visibility":"list"}
    ]});
    let models = codex::parse_models(payload).unwrap();
    assert_eq!(models.len(), 2);
    assert_eq!(models[0].id, "gpt-6.3-astra");
    assert_eq!(models[0].name, "GPT-6.3-Astra");
    assert_eq!(models[0].context_window, 272000);
    assert_eq!(models[0].reasoning_levels, ["low", "max"]);
    assert_eq!(models[1].context_window, 256000);
    for payload in [
        serde_json::json!({}),
        serde_json::json!([]),
        serde_json::json!({"models":[]}),
        serde_json::json!({"models":[{"slug":"x","visibility":"hide"}]}),
    ] {
        assert!(codex::parse_models(payload).is_err());
    }
    assert!(
        codex_fallback_models()
            .iter()
            .any(|m| m.id == "gpt-6.3-astra")
    );
}
