use super::*;
use hyper::header::{CONTENT_TYPE, LOCATION, WWW_AUTHENTICATE};
use reqwest::Url;
use ring::digest::{SHA256, digest};
use std::sync::atomic::{AtomicUsize, Ordering};
use tokio::{
    sync::oneshot,
    time::{sleep, timeout},
};

const TOKEN_ONE: &str = "fixture-access-before-refresh";
const TOKEN_TWO: &str = "fixture-access-after-refresh";

#[derive(Default)]
struct Counters {
    registrations: AtomicUsize,
    exchanges: AtomicUsize,
    refreshes: AtomicUsize,
    authorized: AtomicUsize,
    verifier_hash: Mutex<Option<String>>,
}

struct Fixture {
    issuer: String,
    task: JoinHandle<()>,
    counts: Arc<Counters>,
}

impl Drop for Fixture {
    fn drop(&mut self) {
        self.task.abort();
    }
}

impl Fixture {
    async fn start() -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let issuer = format!("http://{}", listener.local_addr().unwrap());
        let service_issuer = issuer.clone();
        let counts = Arc::new(Counters::default());
        let service_counts = Arc::clone(&counts);
        let task = tokio::spawn(async move {
            let mut requests = JoinSet::new();
            loop {
                tokio::select! {
                    Some(result) = requests.join_next(), if !requests.is_empty() => { result.unwrap(); },
                    accepted = listener.accept() => {
                        let (socket, _) = accepted.unwrap();
                        let issuer = service_issuer.clone();
                        let counts = Arc::clone(&service_counts);
                        requests.spawn(async move {
                            let _ = http1::Builder::new().serve_connection(TokioIo::new(socket), service_fn(move |request| {
                                let issuer = issuer.clone();
                                let counts = Arc::clone(&counts);
                                async move { Ok::<_, io::Error>(handle(issuer, counts, request).await) }
                            })).await;
                        });
                    }
                }
            }
        });
        Self {
            issuer,
            task,
            counts,
        }
    }
}

fn json_response(value: Value) -> Response<Full<Bytes>> {
    Response::builder()
        .header(CONTENT_TYPE, "application/json")
        .body(Full::new(Bytes::from(value.to_string())))
        .unwrap()
}

async fn handle(
    issuer: String,
    counts: Arc<Counters>,
    request: Request<Incoming>,
) -> Response<Full<Bytes>> {
    let resource = format!("{issuer}/mcp");
    let (parts, body) = request.into_parts();
    match parts.uri.path() {
        "/.well-known/oauth-protected-resource" | "/.well-known/oauth-protected-resource/mcp" => {
            json_response(json!({
                "resource":resource,"authorization_servers":[issuer],"scopes_supported":["read","offline_access"],
            }))
        }
        "/.well-known/oauth-authorization-server" => json_response(json!({
            "issuer":issuer,"authorization_endpoint":format!("{issuer}/authorize"),
            "token_endpoint":format!("{issuer}/token"),"registration_endpoint":format!("{issuer}/register"),
            "scopes_supported":["read","offline_access"],"response_types_supported":["code"],
            "code_challenge_methods_supported":["S256"],"authorization_response_iss_parameter_supported":true,
            "token_endpoint_auth_methods_supported":["client_secret_post"],
        })),
        "/register" => {
            assert_eq!(parts.method, Method::POST);
            counts.registrations.fetch_add(1, Ordering::SeqCst);
            let request: Value =
                serde_json::from_slice(&body.collect().await.unwrap().to_bytes()).unwrap();
            json_response(
                json!({"client_id":"fixture-client","client_secret":"fixture-client-secret","redirect_uris":request["redirect_uris"]}),
            )
        }
        "/authorize" => {
            let url = Url::parse(&format!("{issuer}{}", parts.uri)).unwrap();
            let form: HashMap<_, _> = url.query_pairs().collect();
            assert_eq!(form["client_id"], "fixture-client");
            assert_eq!(form["code_challenge_method"], "S256");
            assert_eq!(form["resource"], resource);
            assert!(form["scope"].split_whitespace().any(|part| part == "read"));
            *counts.verifier_hash.lock().unwrap() = Some(form["code_challenge"].to_string());
            let mut callback = Url::parse(&form["redirect_uri"]).unwrap();
            callback.query_pairs_mut().extend_pairs([
                ("state", form["state"].as_ref()),
                ("iss", issuer.as_str()),
                ("code", "fixture-code"),
            ]);
            Response::builder()
                .status(StatusCode::FOUND)
                .header(LOCATION, callback.as_str())
                .body(Full::new(Bytes::new()))
                .unwrap()
        }
        "/token" => {
            assert_eq!(parts.method, Method::POST);
            let bytes = body.collect().await.unwrap().to_bytes();
            let query = Url::parse(&format!(
                "http://127.0.0.1/?{}",
                std::str::from_utf8(&bytes).unwrap()
            ))
            .unwrap();
            let form: HashMap<_, _> = query.query_pairs().collect();
            assert_eq!(form["client_id"], "fixture-client");
            assert_eq!(form["client_secret"], "fixture-client-secret");
            assert_eq!(form["resource"], resource);
            if form["grant_type"] == "authorization_code" {
                counts.exchanges.fetch_add(1, Ordering::SeqCst);
                assert_eq!(form["code"], "fixture-code");
                let challenge = base64::Engine::encode(
                    &base64::engine::general_purpose::URL_SAFE_NO_PAD,
                    digest(&SHA256, form["code_verifier"].as_bytes()).as_ref(),
                );
                assert_eq!(
                    counts.verifier_hash.lock().unwrap().as_deref(),
                    Some(challenge.as_str())
                );
                json_response(
                    json!({"access_token":TOKEN_ONE,"refresh_token":"fixture-refresh-one","token_type":"Bearer","expires_in":2}),
                )
            } else {
                assert_eq!(form["grant_type"], "refresh_token");
                assert_eq!(form["refresh_token"], "fixture-refresh-one");
                counts.refreshes.fetch_add(1, Ordering::SeqCst);
                json_response(
                    json!({"access_token":TOKEN_TWO,"refresh_token":"fixture-refresh-two","token_type":"Bearer","expires_in":600}),
                )
            }
        }
        "/mcp" => {
            let auth = parts
                .headers
                .get(header::AUTHORIZATION)
                .and_then(|value| value.to_str().ok());
            if auth.is_some_and(|value| {
                value == format!("Bearer {TOKEN_ONE}") || value == format!("Bearer {TOKEN_TWO}")
            }) {
                counts.authorized.fetch_add(1, Ordering::SeqCst);
                assert_eq!(parts.headers["x-fixture-route"], "trusted-config");
                json_response(json!({"status":"connected"}))
            } else {
                Response::builder().status(StatusCode::UNAUTHORIZED).header(WWW_AUTHENTICATE,
                    format!("Bearer resource_metadata=\"{issuer}/.well-known/oauth-protected-resource/mcp\", scope=\"read\""))
                    .body(Full::new(Bytes::from_static(b"fixture private auth diagnostics"))).unwrap()
            }
        }
        _ => Response::builder()
            .status(StatusCode::NOT_FOUND)
            .body(Full::new(Bytes::new()))
            .unwrap(),
    }
}

fn bind(broker: &McpOAuth, fixture: &Fixture, name: &str) -> (Arc<Account>, String, String) {
    let mut catalog = json!({"user":{"mcp":[{"name":name,"spec":{
        "url":format!("{}/mcp", fixture.issuer),"headers":{"x-fixture-route":"trusted-config"},"oauth":{},"kind":"other",
    }}]},"projects":[]});
    broker.bind_catalog(&mut catalog);
    let result = &catalog["user"]["mcp"][0];
    assert_eq!(result["oauthAvailable"], true);
    let spec = &result["spec"];
    assert!(spec.get("oauth").is_none());
    let url = spec["url"].as_str().unwrap().to_owned();
    (
        broker.account(&url).unwrap(),
        url,
        spec["headers"]["authorization"]
            .as_str()
            .unwrap()
            .to_owned(),
    )
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn loopback_oauth_checks_callback_renews_once_after_restart_and_signs_out() {
    let fixture = Fixture::start().await;
    let vault = Arc::new(Vault::Fixture(Mutex::new(HashMap::new())));
    let broker = McpOAuth::listen(Arc::clone(&vault)).await.unwrap();
    let client = Client::builder()
        .no_proxy()
        .http1_only()
        .timeout(Duration::from_secs(8))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .unwrap();
    let (account, url, proof) = bind(&broker, &fixture, "docs");
    assert_eq!(account.status().await.unwrap(), "signed_out");
    let call = |url: &str, proof: &str| {
        client
            .post(url)
            .header(header::AUTHORIZATION, proof)
            .body("{}")
            .send()
    };
    assert_eq!(
        client
            .post(&url)
            .body("{}")
            .send()
            .await
            .expect("relay checks proof")
            .status(),
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        client
            .post(&url)
            .header(header::ORIGIN, "https://example.invalid")
            .header(header::AUTHORIZATION, &proof)
            .body("{}")
            .send()
            .await
            .expect("relay checks origin")
            .status(),
        StatusCode::FORBIDDEN
    );
    let signed_out = call(&url, &proof)
        .await
        .expect("relay requests the resource unauthenticated");
    assert_eq!(signed_out.status(), StatusCode::UNAUTHORIZED);
    assert_eq!(signed_out.headers()[WWW_AUTHENTICATE], "Bearer");
    assert!(signed_out.text().await.unwrap().is_empty());

    let id = uuid::Uuid::new_v4().to_string();
    let (browser_url, open_url) = oneshot::channel();
    let cancelled = tokio::spawn({
        let account = Arc::clone(&account);
        let id = id.clone();
        async move {
            account
                .login(id, |url| {
                    browser_url
                        .send(url)
                        .map_err(|_| "fixture opener closed".into())
                })
                .await
        }
    });
    let _ = timeout(Duration::from_secs(12), open_url)
        .await
        .expect("login produces a browser URL")
        .unwrap();
    assert_eq!(account.status().await.unwrap(), "authorizing");
    assert!(broker.cancel(&id));
    assert_eq!(cancelled.await.unwrap().unwrap_err(), "MCP 授权已取消。");
    assert_eq!(account.status().await.unwrap(), "signed_out");
    assert_eq!(fixture.counts.exchanges.load(Ordering::SeqCst), 0);

    let browser_client = client.clone();
    timeout(
        Duration::from_secs(15),
        account.login(uuid::Uuid::new_v4().to_string(), move |authorize| {
            tokio::spawn(async move {
                let response = browser_client.get(authorize).send().await.unwrap();
                let callback = Url::parse(response.headers()[LOCATION].to_str().unwrap()).unwrap();
                let mut incorrect = callback.clone();
                incorrect.query_pairs_mut().append_pair("state", "wrong");
                assert_eq!(
                    browser_client.get(incorrect).send().await.unwrap().status(),
                    StatusCode::BAD_REQUEST
                );
                let mut wrong_issuer = callback.clone();
                let values: Vec<_> = callback
                    .query_pairs()
                    .into_owned()
                    .filter(|(name, _)| name != "iss")
                    .collect();
                wrong_issuer
                    .query_pairs_mut()
                    .clear()
                    .extend_pairs(values)
                    .append_pair("iss", "http://127.0.0.1:2");
                assert_eq!(
                    browser_client
                        .get(wrong_issuer)
                        .send()
                        .await
                        .unwrap()
                        .status(),
                    StatusCode::BAD_REQUEST
                );
                assert_eq!(
                    browser_client.get(callback).send().await.unwrap().status(),
                    StatusCode::OK
                );
            });
            Ok(())
        }),
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(account.status().await.unwrap(), "authorized");
    assert_eq!(fixture.counts.exchanges.load(Ordering::SeqCst), 1);
    assert_eq!(call(&url, &proof).await.unwrap().status(), StatusCode::OK);
    assert_eq!(fixture.counts.authorized.load(Ordering::SeqCst), 1);
    assert_eq!(fixture.counts.refreshes.load(Ordering::SeqCst), 0);

    drop(broker);
    let reopened = McpOAuth::listen(Arc::clone(&vault)).await.unwrap();
    let (restored, url, proof) = bind(&reopened, &fixture, "docs");
    assert_eq!(restored.status().await.unwrap(), "authorized");
    let (other, other_url, other_proof) = bind(&reopened, &fixture, "separate-account");
    assert_eq!(other.status().await.unwrap(), "signed_out");
    assert_eq!(
        call(&other_url, &other_proof).await.unwrap().status(),
        StatusCode::UNAUTHORIZED
    );
    sleep(Duration::from_millis(2200)).await;
    let (first, second) = tokio::join!(call(&url, &proof), call(&url, &proof));
    assert_eq!(first.unwrap().status(), StatusCode::OK);
    assert_eq!(second.unwrap().status(), StatusCode::OK);
    assert_eq!(fixture.counts.refreshes.load(Ordering::SeqCst), 1);
    assert_eq!(fixture.counts.authorized.load(Ordering::SeqCst), 3);

    restored.logout().await.unwrap();
    assert_eq!(restored.status().await.unwrap(), "signed_out");
    assert_eq!(
        call(&url, &proof).await.unwrap().status(),
        StatusCode::UNAUTHORIZED
    );
    drop(reopened);
    let after_logout = McpOAuth::listen(vault).await.unwrap();
    let (_, url, proof) = bind(&after_logout, &fixture, "docs");
    assert_eq!(
        call(&url, &proof).await.unwrap().status(),
        StatusCode::UNAUTHORIZED
    );
}
