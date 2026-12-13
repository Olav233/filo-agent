use super::*;
use http_body_util::{BodyExt, Full};
use hyper::header::AUTHORIZATION;
use hyper::{
    Request, Response,
    body::{Bytes, Incoming},
    service::service_fn,
};
use hyper_util::rt::TokioIo;
use std::{
    convert::Infallible,
    sync::{Arc, Mutex as StdMutex},
};
use tokio::net::TcpListener;

#[test]
fn only_compiled_ids_and_exact_official_routes_offer_login() {
    assert!(registration(None).is_none());
    for bad in ["", "   ", "copy me", "invalid\nvalue", "https://not-an-app"] {
        assert!(registration(Some(bad)).is_none());
    }
    for (service, api, base) in ROUTES {
        assert!(service.matches(base, *api));
        assert!(!service.matches(&format!("{base}.example.org"), *api));
        assert!(!service.matches(&format!("{base}?redirect=elsewhere"), *api));
        assert!(!service.matches(&base.replace("https:", "http:"), *api));
        assert!(!service.matches(base, Api::GoogleVertex));
        assert_eq!(
            for_route(base, *api).is_some(),
            registration(service.client_id()).is_some()
        );
    }
    assert_eq!(
        published().len(),
        ROUTES
            .iter()
            .filter(|(s, _, _)| registration(s.client_id()).is_some())
            .count()
    );
    for item in published() {
        assert_eq!(item.as_object().unwrap().len(), 2);
        assert!(item["baseUrl"].is_string() && item["api"].is_string());
    }
}

#[test]
fn only_user_code_and_verified_site_leave_the_device_exchange() {
    let mut challenge = json!({"device_code":"server-secret","user_code":"F1L0-42",
        "verification_uri":"https://github.com/login/device","expires_in":900});
    let parsed = Challenge::parse(Service::GitHub, &challenge).unwrap();
    assert_eq!(parsed.interval, 5);
    assert!(!parsed.notice().to_string().contains("server-secret"));
    assert_eq!(parsed.notice()["userCode"], "F1L0-42");
    assert_eq!(parsed.notice()["host"], "github.com");
    for link in [
        "javascript:x",
        "https://github.com.invalid/login/device",
        "http://github.com/login/device",
        "https://github.com@evil.invalid/",
        "https://custom@github.com/login/device",
        "https://github.com:8443/login/device",
        "https://github.com/settings",
    ] {
        challenge["verification_uri"] = json!(link);
        assert!(Challenge::parse(Service::GitHub, &challenge).is_err());
    }
    challenge["verification_uri"] = json!("https://github.com/login/device");
    for bad in [json!(""), json!("too\nlong"), json!(null)] {
        challenge["user_code"] = bad;
        assert!(Challenge::parse(Service::GitHub, &challenge).is_err());
    }
}

#[test]
fn slow_down_is_cumulative_and_server_errors_do_not_echo_credentials() {
    assert_eq!(
        poll_delay(&json!({"error":"authorization_pending"}), 3),
        Ok(3)
    );
    assert_eq!(poll_delay(&json!({"error":"slow_down"}), 3), Ok(8));
    assert_eq!(
        poll_delay(&json!({"error":"slow_down","interval":15}), 8),
        Ok(15)
    );
    for error in ["access_denied", "expired_token", "denied", "internal_error"] {
        let reason = poll_delay(
            &json!({"error":error,"error_description":"server-secret"}),
            5,
        )
        .unwrap_err();
        assert!(!reason.contains("server-secret"));
    }
}

async fn server(
    n: usize,
    handler: impl Fn(&str, &hyper::HeaderMap, &str) -> Value + Send + Sync + 'static,
) -> (String, tokio::task::JoinHandle<()>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let handler = Arc::new(handler);
    let task = tokio::spawn(async move {
        for _ in 0..n {
            let (s, _) = tokio::time::timeout(Duration::from_secs(8), listener.accept())
                .await
                .unwrap()
                .unwrap();
            let handler = handler.clone();
            let service = service_fn(move |r: Request<Incoming>| {
                let handler = handler.clone();
                async move {
                    let (req, body) = r.into_parts();
                    let bytes = body.collect().await.unwrap().to_bytes();
                    let result = handler(
                        req.uri.path(),
                        &req.headers,
                        std::str::from_utf8(&bytes).unwrap(),
                    );
                    Ok::<_, Infallible>(
                        Response::builder()
                            .header("connection", "close")
                            .body(Full::new(Bytes::from(result.to_string())))
                            .unwrap(),
                    )
                }
            });
            hyper::server::conn::http1::Builder::new()
                .serve_connection(TokioIo::new(s), service)
                .await
                .unwrap();
        }
    });
    (url, task)
}

#[tokio::test]
async fn login_refresh_and_late_unauthorized_share_one_renewal() {
    let (url, task) = server(3, |path, _, body| {
        assert!(body.contains("client_id=filo-test"));
        match path {
            "/device" => json!({"device_code":"secret-device","user_code":"F1L0-42",
              "verification_uri":"https://www.kimi.com/code/verify","expires_in":5,"interval":1}),
            "/token" if body.contains("device_code=secret-device") => {
                json!({"access_token":"old","refresh_token":"renewable","expires_in":3600})
            }
            "/token" if body.contains("refresh_token=renewable") => {
                json!({"access_token":"new","expires_in":7200,"refresh_token":"rotated"})
            }
            _ => panic!("unknown test request"),
        }
    })
    .await;
    let mut profile = Profile::new(Service::Kimi, "filo-test");
    profile.device = format!("{url}/device");
    profile.token = format!("{url}/token");
    let grant = profile
        .login(|url, notice| {
            assert_eq!(url.host_str(), Some("www.kimi.com"));
            assert_eq!(notice["userCode"], "F1L0-42");
            Ok(())
        })
        .await
        .unwrap();
    let stored = Arc::new(StdMutex::new(vec![]));
    let saved = stored.clone();
    let session = Session::restore(
        profile.clone(),
        "fixture",
        &grant.encode().unwrap(),
        move |_, _, key| {
            saved.lock().unwrap().push(key.to_owned());
            Ok(())
        },
    )
    .unwrap();
    let client = client().unwrap();
    let old = session.access(&client).await.unwrap();
    assert!(old == "Bearer old");
    session.reject(&old).await;
    let (a, b) = tokio::join!(session.access(&client), session.access(&client));
    assert!(a.unwrap() == "Bearer new" && b.unwrap() == "Bearer new");
    session.reject(&old).await;
    assert!(session.access(&client).await.unwrap() == "Bearer new");
    task.await.unwrap();
    let saved = stored.lock().unwrap();
    assert_eq!(saved.len(), 1);
    assert!(saved[0].contains("rotated"));
    assert!(
        Session::restore(
            Profile::new(Service::Kimi, "another-app"),
            "fixture",
            &saved[0],
            |_, _, _| Ok(())
        )
        .is_err()
    );
    assert!(
        Session::restore(
            Profile::new(Service::Meta, "filo-test"),
            "fixture",
            &saved[0],
            |_, _, _| Ok(())
        )
        .is_err()
    );
}

#[tokio::test]
async fn identity_exchanges_do_not_send_the_identity_to_the_model() {
    let (url, task) = server(2, |path, headers, _| {
        assert!(headers[AUTHORIZATION] == "Bearer identity");
        match path {
            "/meta" => json!({"api_key":"meta-access"}),
            "/copilot" => json!({"token":"copilot-access","expires_at":now()+1800}),
            _ => panic!("unexpected endpoint"),
        }
    })
    .await;
    for (service, endpoint) in [(Service::Meta, "meta"), (Service::GitHub, "copilot")] {
        let mut profile = Profile::new(service, "filo-test");
        profile.mint = Some(format!("{url}/{endpoint}"));
        let grant = profile
            .complete(
                &client().unwrap(),
                &json!({"access_token":"identity"}),
                None,
            )
            .await
            .unwrap();
        assert_eq!(grant.access, format!("{endpoint}-access"));
        assert_eq!(grant.identity.as_deref(), Some("identity"));
    }
    task.await.unwrap();
}
