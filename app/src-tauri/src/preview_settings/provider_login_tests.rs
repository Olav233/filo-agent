use super::*;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};

#[test]
fn login_is_only_offered_for_a_supported_original_endpoint() {
    for base in [
        "https://openrouter.ai/api/v1/",
        "https://openrouter.ai/api/v1",
    ] {
        assert!(eligible(base, Api::OpenaiCompletions));
        assert!(eligible(base, Api::AnthropicMessages));
        assert!(!eligible(base, Api::GoogleVertex));
    }
    for base in [
        "https://openrouter.ai.bad/api/v1",
        "http://openrouter.ai/api/v1",
        "https://openrouter.ai/api/v1?q=x",
        "https://user@openrouter.ai/api/v1",
        "https://openrouter.ai:9443/api/v1",
    ] {
        assert!(!eligible(base, Api::OpenaiCompletions));
    }
    assert!(
        callback("/other?code=fixture", "/requested")
            .unwrap()
            .is_none()
    );
    assert!(callback("/requested?code=a&code=b", "/requested").is_err());
    assert!(callback("/requested?error=denied&code=fixture", "/requested").is_err());
    assert!(callback("/requested?code=", "/requested").is_err());
}

#[tokio::test]
async fn pkce_exchange_uses_only_the_verifier_for_the_opened_callback() {
    use http_body_util::{BodyExt, Full};
    use hyper::{
        Request, Response,
        body::{Bytes, Incoming},
        service::service_fn,
    };
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/test", listener.local_addr().unwrap());
    let seen = Arc::new(AtomicUsize::new(0));
    let requests = Arc::clone(&seen);
    let (tx, rx) = tokio::sync::oneshot::channel::<String>();
    let server = tokio::spawn(async move {
        let expected = rx.await.unwrap();
        let (socket, _) = listener.accept().await.unwrap();
        let handler = service_fn(move |req: Request<Incoming>| {
            let expected = expected.clone();
            let requests = Arc::clone(&requests);
            async move {
                assert!(req.headers().get("authorization").is_none());
                let bytes = req.into_body().collect().await.unwrap().to_bytes();
                let value: Value = serde_json::from_slice(&bytes).unwrap();
                assert_eq!(value["code"], "fixture");
                assert_eq!(value["code_challenge_method"], "S256");
                assert_eq!(
                    challenge(value["code_verifier"].as_str().unwrap()),
                    expected
                );
                requests.fetch_add(1, Ordering::SeqCst);
                Ok::<_, std::convert::Infallible>(Response::new(Full::new(Bytes::from_static(
                    br#"{"key":"synthetic-key"}"#,
                ))))
            }
        });
        let _ = hyper::server::conn::http1::Builder::new()
            .keep_alive(false)
            .serve_connection(hyper_util::rt::TokioIo::new(socket), handler)
            .await;
    });
    let key = login(
        |target| {
            assert_eq!(
                target.origin().ascii_serialization(),
                "https://openrouter.ai"
            );
            let args: std::collections::HashMap<_, _> = target.query_pairs().into_owned().collect();
            assert!(!args.contains_key("code_verifier"));
            assert_eq!(args["code_challenge_method"], "S256");
            tx.send(args["code_challenge"].clone()).unwrap();
            let mut cb = Url::parse(&args["callback_url"]).unwrap();
            assert_eq!(cb.host_str(), Some("127.0.0.1"));
            tokio::spawn(async move {
                let client = reqwest::Client::builder().no_proxy().build().unwrap();
                let wrong = cb.join("/other?code=wrong").unwrap();
                assert_eq!(client.get(wrong).send().await.unwrap().status(), 404);
                cb.set_query(Some("code=fixture"));
                let reply = client.get(cb).send().await.unwrap();
                assert_eq!(reply.status(), 200);
                assert!(!reply.text().await.unwrap().contains("fixture"));
            });
            Ok(())
        },
        &url,
    )
    .await
    .unwrap();
    server.await.unwrap();
    assert!(key == "synthetic-key");
    assert_eq!(seen.load(Ordering::SeqCst), 1);
}
