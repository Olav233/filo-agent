use super::*;

#[test]
fn service_accounts_never_authorize_custom_hosts_or_untrusted_token_servers() {
    for base in [
        "https://europe-west4-aiplatform.googleapis.com.bad",
        "https://aiplatform.googleapis.com.evil.example",
        "http://aiplatform.googleapis.com",
        "https://aiplatform.googleapis.com:8443",
        "https://proxy.example",
    ] {
        assert!(!vertex::official(&Url::parse(base).unwrap()));
    }
    for base in [
        "https://europe-west4-aiplatform.googleapis.com",
        "https://aiplatform.googleapis.com",
    ] {
        assert!(vertex::official(&Url::parse(base).unwrap()));
    }
    assert!(vertex::Account::parse("{}").is_err());
    assert!(vertex::Account::parse(r#"{"type":"service_account","token_uri":"https://elsewhere.test","client_email":"test@example","private_key":"example"}"#).is_err());
}

#[cfg(unix)]
#[tokio::test]
async fn service_account_signs_and_coalesces_refresh_without_disclosing_private_key()
-> io::Result<()> {
    use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
    use std::sync::atomic::{AtomicUsize, Ordering};
    // An ephemeral test key exists only in memory.
    let pair = std::process::Command::new("openssl")
        .args([
            "genpkey",
            "-algorithm",
            "RSA",
            "-pkeyopt",
            "rsa_keygen_bits:2048",
        ])
        .output()?;
    assert!(pair.status.success());
    let input = json!({"type":"service_account","client_email":"test@sample.iam.gserviceaccount.com","private_key":String::from_utf8(pair.stdout).unwrap()});
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let address = listener.local_addr()?;
    let calls = Arc::new(AtomicUsize::new(0));
    let served = calls.clone();
    let server = tokio::spawn(async move {
        while let Ok((socket, _)) = listener.accept().await {
            let counter = served.clone();
            tokio::spawn(async move {
                let service = service_fn(move |req: Request<Incoming>| {
                    let counter = counter.clone();
                    async move {
                        let req = req.into_body().collect().await.unwrap().to_bytes();
                        let form = String::from_utf8(req.to_vec()).unwrap();
                        assert!(!form.contains("PRIVATE"));
                        let token = form.split("assertion=").nth(1).unwrap();
                        let mut pieces = token.split('.');
                        let decode = |v: &str| {
                            serde_json::from_slice::<Value>(&URL_SAFE_NO_PAD.decode(v).unwrap())
                                .unwrap()
                        };
                        assert_eq!(decode(pieces.next().unwrap())["alg"], "RS256");
                        let claims = decode(pieces.next().unwrap());
                        assert_eq!(claims["aud"], "https://oauth2.googleapis.com/token");
                        assert_eq!(claims["iss"], "test@sample.iam.gserviceaccount.com");
                        assert_eq!(
                            claims["exp"].as_i64().unwrap() - claims["iat"].as_i64().unwrap(),
                            3600
                        );
                        assert_eq!(
                            URL_SAFE_NO_PAD
                                .decode(pieces.next().unwrap())
                                .unwrap()
                                .len(),
                            256
                        );
                        let id = counter.fetch_add(1, Ordering::SeqCst);
                        let result = json!({"access_token":format!("fixture-{id}"),"expires_in":3600,"token_type":"Bearer"});
                        Ok::<_, Infallible>(Response::new(Full::new(Bytes::from(
                            result.to_string(),
                        ))))
                    }
                });
                let _ = http1::Builder::new()
                    .serve_connection(TokioIo::new(socket), service)
                    .await;
            });
        }
    });
    let mut account = vertex::Account::parse(&input.to_string()).unwrap();
    account.test_endpoint = Some(format!("http://{address}"));
    let client = Client::builder().redirect(Policy::none()).build().unwrap();
    let (a, b) = tokio::join!(account.access(&client), account.access(&client));
    let first = a.unwrap();
    assert!(first.is_sensitive() && first == b.unwrap());
    assert_eq!(calls.load(Ordering::SeqCst), 1);
    account.reject(&first).await;
    let second = account.access(&client).await.unwrap();
    assert_ne!(first, second);
    account.reject(&first).await;
    assert_eq!(second, account.access(&client).await.unwrap());
    assert_eq!(calls.load(Ordering::SeqCst), 2);
    server.abort();
    Ok(())
}
