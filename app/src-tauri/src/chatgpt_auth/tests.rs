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
        serde_json::from_slice(&plan_request(request.to_string().as_bytes()).unwrap()).unwrap();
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
