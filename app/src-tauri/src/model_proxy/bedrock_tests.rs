use super::*;

// Signature from @smithy/signature-v4 with the same fixed dummy credentials,
// request body, escaped model path and signing date. No live AWS calls.
#[test]
fn signing_matches_the_aws_sdk_and_rejects_cross_origin_credentials() {
    let target=Url::parse("https://bedrock-runtime.us-east-1.amazonaws.com/model/amazon.nova-2-lite-v1%3A0/converse-stream").unwrap();
    let raw = r#"{"accessKeyId":"fixture","secretAccessKey":"synthetic","sessionToken":"example"}"#;
    for bad in [
        "https://bedrock-runtime.us-east-1.amazonaws.com.example",
        "http://bedrock-runtime.us-east-1.amazonaws.com",
        "https://other.test",
    ] {
        assert!(bedrock::Credentials::parse(&Url::parse(bad).unwrap(), raw).is_err());
    }
    let credentials = bedrock::Credentials::parse(&target, raw).unwrap();
    let headers = credentials
        .sign(&target, br#"{"messages":[]}"#, "20250506T070809Z")
        .unwrap();
    assert!(
        headers[AUTHORIZATION].is_sensitive() && headers["x-amz-security-token"].is_sensitive()
    );
    assert!(
        headers[AUTHORIZATION].to_str().unwrap().ends_with(
            "Signature=36baace4a041e800e2b97c504da61455a1152e2bbabfa26c596ce985593c3b33"
        )
    );
}

#[tokio::test]
async fn bedrock_converse_and_stream_use_the_configured_model_and_auth() -> io::Result<()> {
    let api: Api = serde_json::from_value(json!("bedrock-converse-stream")).unwrap();
    for credential in [
        "synthetic",
        r#"{"accessKeyId":"fixture","secretAccessKey":"synthetic"}"#,
    ] {
        let model = "amazon.nova-2-lite-v1:0";
        let proxy = ModelProxy::start(vec![ProviderInput::preview(
            "bed".into(),
            api,
            "https://bedrock-runtime.us-east-1.amazonaws.com".into(),
            credential.into(),
            vec![json!({"id":model})],
        )])
        .await?;
        assert!(!proxy.catalog().to_string().contains("synthetic"));
        let route = proxy.state.routes.lock().unwrap()["bed"].clone();
        for (accept, method) in [
            ("application/json", "converse"),
            ("text/event-stream", "converse-stream"),
        ] {
            let body = json!({"messages":[],"model":model});
            let request = route
                .upstream_request(&proxy.state.client, body.to_string().into(), accept)
                .unwrap()
                .build()
                .unwrap();
            assert_eq!(
                request.url().path(),
                format!("/model/amazon.nova-2-lite-v1%3A0/{method}")
            );
            assert_eq!(
                request.body().unwrap().as_bytes().unwrap(),
                br#"{"messages":[]}"#
            );
            let auth = &request.headers()[AUTHORIZATION];
            assert!(auth.is_sensitive());
            assert!(if credential.starts_with('{') {
                auth.to_str().unwrap().starts_with("AWS4-HMAC-SHA256 ")
            } else {
                auth == "Bearer synthetic"
            });
            assert!(
                route
                    .upstream_request(
                        &proxy.state.client,
                        json!({"model":"unknown"}).to_string().into(),
                        accept
                    )
                    .is_err()
            );
        }
    }
    Ok(())
}
