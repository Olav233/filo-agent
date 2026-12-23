use super::*;

#[test]
fn quota_uses_only_recognized_origins_and_paths() {
    for url in [
        "http://api.deepseek.com/v1",
        "https://api.deepseek.com.evil.test/v1",
        "https://api.deepseek.com:9001/v1",
        "https://api.deepseek.com/v1/extra",
        "https://api.deepseek.com/v1?x=y",
        "https://user@api.deepseek.com/v1",
    ] {
        assert!(endpoint(&Url::parse(url).unwrap(), false).is_none());
    }
    for (url, kind) in [
        ("https://opencode.ai/zen/go/anthropic/v1", "opencode-go"),
        ("https://api.deepseek.com/beta", "deepseek"),
        ("https://api.minimax.cn/anthropic", "minimax"),
        ("https://api.kimi.com/coding/v1", "kimi"),
        ("https://openrouter.ai/api/v1", "openrouter"),
    ] {
        assert_eq!(endpoint(&Url::parse(url).unwrap(), false).unwrap().0, kind);
    }
    assert_eq!(
        endpoint(&Url::parse("https://api.minimax.io/v1").unwrap(), true)
            .unwrap()
            .0,
        "minimax-balance"
    );
}

#[test]
fn quota_keeps_exact_balances_and_redacts_other_fields() {
    let mut s = Sample::default();
    s.read("deepseek", &json!({"balance_infos":[{"currency":"CNY","total_balance":"-0.0006","granted_balance":"0.000","unrelated":"omit"},{"currency":"USD","total_balance":"1e6"}]}),"m");
    assert_eq!(
        s.balances,
        vec![json!({"currency":"CNY","total":"-0.0006","granted":"0.000","toppedUp":null})]
    );
    s.read(
        "novita",
        &json!({"availableBalance":"-6","cashBalance":"21000"}),
        "m",
    );
    assert_eq!(s.balances[1]["total"], "-0.0006");
    assert_eq!(s.balances[1]["toppedUp"], "2.1000");
    assert!(!s.view().to_string().contains("omit"));
}

#[test]
fn quota_windows_do_not_mix_models_or_calendar_and_fixed_periods() {
    let mut s = Sample::default();
    s.read("minimax",&json!({"base_resp":{"status_code":0},"model_remains":[{"model_name":"general","current_weekly_remaining_percent":66},{"model_name":"Mini*","current_weekly_remaining_percent":20},{"model_name":"mini2","current_weekly_remaining_percent":0}]}),"Mini2");
    assert_eq!(s.windows.len(), 1);
    assert_eq!(s.windows[0]["percent"], 0.);
    s.read("opencode-go",&json!({"usage":{"rolling":{"percent":27},"weekly":{"percent":120},"monthly":{"percent":100}}}),"m");
    assert_eq!(s.windows.len(), 3);
    assert_eq!(s.windows[1]["percent"], 73.);
    assert_eq!(s.windows[2]["period"], "month");
    assert_eq!(s.windows[2]["percent"], 0.);
    s.read("openrouter",&json!({"data":{"effective_budget":{"reset_interval":"daily","remaining_usd":4,"limit_usd":10},"limit_reset":"monthly","limit_remaining":0,"limit":10}}),"m");
    assert_eq!(s.windows.len(), 5);
    assert_eq!(s.windows[3]["percent"], 40.);
    assert_eq!(s.windows[4]["period"], "month");
}

#[test]
fn quota_headers_only_report_supported_counters() {
    let mut headers = hyper::HeaderMap::new();
    headers.insert(
        "x-codex-primary-window-minutes",
        HeaderValue::from_static("300"),
    );
    headers.insert(
        "x-codex-primary-used-percent",
        HeaderValue::from_static("8"),
    );
    headers.insert(
        "x-ratelimit-limit-requests",
        HeaderValue::from_static("1000"),
    );
    headers.insert(
        "x-ratelimit-remaining-requests",
        HeaderValue::from_static("200"),
    );
    headers.insert(
        "x-quota-snapshot-chat",
        HeaderValue::from_static("ent=1500&rem=0&rst=2027-01-01T00:00:00Z"),
    );
    let check = |host| from_headers(host, &headers);
    assert_eq!(check("https://other.test").len(), 1);
    assert_eq!(check("https://other.test")[0]["percent"], 92.);
    assert_eq!(check("https://api.groq.com").len(), 2);
    assert_eq!(check("https://api.githubcopilot.com")[0]["period"], "month");
    assert_eq!(
        check("https://api.githubcopilot.com")[0]["resetAt"],
        1798761600000_i64
    );
}

#[test]
fn device_quota_is_limited_to_the_kimi_account_route() {
    let kimi = Url::parse("https://api.kimi.com/coding/v1").unwrap();
    assert_eq!(
        account_endpoint(&kimi, "", true),
        Some(("kimi", "/coding/v1/usages"))
    );
    assert!(account_endpoint(&kimi, "", false).is_none());
    for base in [
        "https://api.kimi.com/v1",
        "https://api.kimi.com.evil.test/coding/v1",
        "https://api.x.ai/v1",
        "https://api.deepseek.com/v1",
        "https://openrouter.ai/api/v1",
    ] {
        assert!(account_endpoint(&Url::parse(base).unwrap(), "", true).is_none());
    }
}

#[tokio::test]
async fn quota_follows_the_model_across_copilot_protocols() -> io::Result<()> {
    let proxy = ModelProxy::start(vec![ProviderInput::preview(
        "copilot".into(),
        Api::OpenaiCompletions,
        "https://api.individual.githubcopilot.com".into(),
        "synthetic".into(),
        vec![
            json!({"id":"primary"}),
            json!({"id":"other","api":"anthropic-messages"}),
            json!({"id":"third","api":"openai-responses"}),
        ],
    )])
    .await?;
    let root = proxy.state.routes.lock().unwrap()["copilot"].clone();
    for (model, remaining) in [("primary", 18), ("other", 32), ("third", 70)] {
        let wire = root.for_model(model);
        let mut headers = HeaderMap::new();
        headers.insert(
            "x-quota-snapshot-chat",
            HeaderValue::from_str(&format!("ent=1500&rem={remaining}")).unwrap(),
        );
        wire.quota.observe(
            wire,
            &serde_json::to_vec(&json!({"model":model}))?,
            &headers,
            StatusCode::OK,
            &proxy.state.quota_changed,
        );
    }
    for (model, expected) in [("primary", 18.), ("other", 32.), ("third", 70.)] {
        let view = proxy.quota("copilot", model, false).await;
        assert_eq!(view["windows"][0]["percent"], expected, "{model}");
        assert_eq!(view["windows"][0]["period"], "month");
    }
    assert!(proxy.quota("copilot", "missing", false).await.is_null());
    Ok(())
}

#[tokio::test]
async fn read_only_quota_shares_only_fresh_balances_within_one_account() -> io::Result<()> {
    let proxy = ModelProxy::start(
        ["one", "two"]
            .map(|id| {
                ProviderInput::preview(
                    id.into(),
                    Api::OpenaiCompletions,
                    "https://api.deepseek.com".into(),
                    "synthetic".into(),
                    vec![json!({"id":"primary"}), json!({"id":"other"})],
                )
            })
            .into(),
    )
    .await?;
    let now = Utc::now().timestamp_millis();
    let route = proxy.state.routes.lock().unwrap()["one"].clone();
    route.quota.samples.lock().unwrap().insert(
        "primary".into(),
        Sample {
            updated: now,
            windows: vec![json!({"percent":45,"minutes":300,"updatedAt":now})],
            balances: vec![json!({"currency":"CNY","total":"9","updatedAt":now})],
            ..Default::default()
        },
    );
    assert_eq!(
        proxy.cached_quota("one", "primary")["windows"][0]["percent"],
        45
    );
    let other = proxy.cached_quota("one", "other");
    assert_eq!(other["windows"], json!([]));
    assert_eq!(other["balances"][0]["total"], "9");
    assert!(proxy.cached_quota("two", "other").is_null());
    assert!(proxy.cached_quota("one", "unregistered").is_null());
    route
        .quota
        .samples
        .lock()
        .unwrap()
        .get_mut("primary")
        .unwrap()
        .balances[0]["updatedAt"] = json!(now - 31 * MINUTE);
    assert!(proxy.cached_quota("one", "other").is_null());
    Ok(())
}

#[tokio::test]
async fn quota_stream_updates_only_the_request_model_without_changing_bytes() -> io::Result<()> {
    const DATA: &str = concat!(
        "data: {\"type\":\"response.output_text.delta\",\"delta\":\"omit\"}\n\n",
        "data: {\"type\":\"codex.rate_limits\",\"rate_limits\":{",
        "\"primary\":{\"window_minutes\":300,\"used_percent\":28,\"reset_at\":1900000000},",
        "\"secondary\":{\"window_minutes\":10080,\"used_percent\":50}}}\n\n",
        "data: [DONE]\n\n"
    );
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let address = listener.local_addr()?;
    let server = tokio::spawn(async move {
        let (socket, _) = listener.accept().await.unwrap();
        let service = service_fn(|_| async {
            Ok::<_, Infallible>(
                Response::builder()
                    .header(CONTENT_TYPE, "text/event-stream; charset=utf-8")
                    .header("x-codex-primary-window-minutes", "1440")
                    .header("x-codex-primary-used-percent", "4")
                    .body(Full::new(Bytes::from_static(DATA.as_bytes())))
                    .unwrap(),
            )
        });
        let _ = http1::Builder::new()
            .serve_connection(TokioIo::new(socket), service)
            .await;
    });
    let proxy = ModelProxy::start(
        ["one", "two"]
            .map(|id| {
                ProviderInput::preview(
                    id.into(),
                    Api::OpenaiResponses,
                    format!("http://{address}/v1"),
                    "synthetic".into(),
                    vec![json!({"id":"primary"}), json!({"id":"other"})],
                )
            })
            .into(),
    )
    .await?;
    let response = Client::builder()
        .no_proxy()
        .build()
        .map_err(io::Error::other)?
        .post(format!("http://{}/providers/one/responses", proxy.endpoint))
        .bearer_auth(&proxy.token)
        .body(r#"{"model":"primary","stream":true}"#)
        .send()
        .await
        .map_err(io::Error::other)?;
    assert_eq!(
        response.bytes().await.map_err(io::Error::other)?,
        DATA.as_bytes()
    );
    server.abort();
    let view = proxy.cached_quota("one", "primary");
    assert_eq!(view["windows"].as_array().map(Vec::len), Some(3), "{view}");
    assert_eq!(view["windows"][0]["percent"], 96.);
    assert_eq!(view["windows"][1]["percent"], 72.);
    assert_eq!(view["windows"][1]["resetAt"], 1900000000000_i64);
    assert_eq!(view["windows"][2]["percent"], 50.);
    assert!(!view.to_string().contains("omit"));
    assert!(proxy.cached_quota("one", "other").is_null());
    assert!(proxy.cached_quota("two", "primary").is_null());
    Ok(())
}

#[tokio::test]
async fn quota_stream_handles_fragmentation_and_skips_invalid_events() -> io::Result<()> {
    let proxy = ModelProxy::start(vec![ProviderInput::preview(
        "one".into(),
        Api::OpenaiCompletions,
        "http://127.0.0.1:1/v1".into(),
        "synthetic".into(),
        vec![json!({"id":"m"})],
    )])
    .await?;
    let route = proxy.state.routes.lock().unwrap()["one"].clone();
    let changes = proxy.quota_changes();
    let start = |mime, model, status| {
        let mut h = HeaderMap::new();
        h.insert(CONTENT_TYPE, HeaderValue::from_static(mime));
        route.quota.observe(
            &route,
            &serde_json::to_vec(&json!({"model":model})).unwrap(),
            &h,
            status,
            &proxy.state.quota_changed,
        )
    };
    let mime = "text/event-stream";
    assert!(start("application/json", "m", StatusCode::OK).is_none());
    assert!(start(mime, "missing", StatusCode::OK).is_none());
    assert!(start(mime, "m", StatusCode::BAD_REQUEST).is_none());
    let mut stream = start(mime, "m", StatusCode::OK).unwrap();
    let valid = r#"{"type":"codex.rate_limits","rate_limits":{"primary":{"window_minutes":300,"used_percent":21}}}"#;
    stream.push(format!("data: {}\ndata: {valid}\n\n", " ".repeat(MAX_EVENT)).as_bytes());
    stream.push(format!("data: {{\"nested\":{valid}}}\n\ndata: broken\n\n").as_bytes());
    stream.push(b"data: {\"type\":\"codex.rate_limits\",\"rate_limits\":{\"primary\":{\"window_minutes\":-1,\"used_percent\":1},\"secondary\":{\"window_minutes\":300,\"used_percent\":-1}}}\n\n");
    assert!(!changes.has_changed().unwrap());
    assert!(proxy.cached_quota("one", "m").is_null());
    let event = format!(
        ": comment\r\nevent: message\r\ndata:{}\r\n",
        valid.replace(",\"rate_limits\"", ",\r\ndata: \"rate_limits\"")
    );
    for byte in event.as_bytes() {
        stream.push(std::slice::from_ref(byte));
    }
    assert!(!changes.has_changed().unwrap());
    stream.push(b"\r");
    assert!(changes.has_changed().unwrap());
    assert_eq!(proxy.cached_quota("one", "m")["windows"][0]["percent"], 79.);
    stream.push(format!("\ndata: {}\r\r", valid.replace(":21", ":32")).as_bytes());
    let view = proxy.cached_quota("one", "m");
    assert_eq!(view["windows"].as_array().unwrap().len(), 1);
    assert_eq!(view["windows"][0]["percent"], 68.);
    Ok(())
}

#[test]
fn codex_windows_are_remaining_percent_and_require_a_plan_session() {
    let mut sample = Sample::default();
    sample.read(
        "codex",
        &json!({"rate_limit":{
            "primary_window":{"limit_window_seconds":18000,"used_percent":23,"reset_at":2000000000},
            "secondary_window":{"limit_window_seconds":604800,"used_percent":42}
        }}),
        "fixture",
    );
    assert_eq!(sample.windows[0]["minutes"], 300);
    assert_eq!(sample.windows[0]["percent"], 77.0);
    assert_eq!(sample.windows[1]["minutes"], 10080);
    assert_eq!(sample.windows[1]["percent"], 58.0);
    assert!(
        account_endpoint(
            &Url::parse("https://chatgpt.com/backend-api/codex").unwrap(),
            "fake",
            false
        )
        .is_none()
    );
}
