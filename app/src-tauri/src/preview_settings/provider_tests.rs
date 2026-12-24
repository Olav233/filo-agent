use std::convert::Infallible;

use http_body_util::{BodyExt, Full};
use hyper::{
    Request, Response,
    body::{Bytes, Incoming},
    server::conn::http1,
    service::service_fn,
};
use hyper_util::rt::TokioIo;
use tokio::{
    net::TcpListener,
    time::{sleep, timeout},
};

use super::*;
use crate::{core_process::CorePaths, directory, project_rpc};

async fn wait_for(
    core: &Arc<CoreProcess>,
    method: &'static str,
    params: Value,
    done: impl Fn(&Value) -> bool,
) -> Value {
    timeout(Duration::from_secs(8), async {
        loop {
            let view = project_rpc(Arc::clone(core), method, params.clone())
                .await
                .unwrap();
            if done(&view) {
                return view;
            }
            sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap_or_else(|_| panic!("Timed out waiting for {method}"))
}

async fn send_turn(core: &Arc<CoreProcess>, thread: &str, text: &str) {
    project_rpc(
        Arc::clone(core),
        "ui/turn/start",
        json!({
            "threadId":thread,"input":[{"type":"text","text":text}],"context":{"sections":{}},
        }),
    )
    .await
    .unwrap();
}

async fn reply(core: &Arc<CoreProcess>, thread: &str) -> String {
    let view = wait_for(core, "ui/thread/open", json!({"threadId":thread}), |view| {
        matches!(view["status"].as_str(), Some("done" | "failed" | "aborted"))
    })
    .await;
    assert_eq!(view["status"], "done");
    view["items"].as_array().unwrap().last().unwrap()["text"]
        .as_str()
        .unwrap()
        .to_owned()
}

fn draft(base: &str, name: &str, path: &str, enabled: bool) -> Value {
    json!({
        "baseUrl":format!("{base}/{path}"),"api":"openai-completions",
        "hubModel":"shared","leadModel":"shared","workerModel":"shared",
        "contextWindow":16000,"maxTokens":1024,
        "catalog":{"name":name,"enabled":enabled,"models":[{
            "id":"shared","name":"Shared model","enabled":true,"contextWindow":16000,
            "maxTokens":1024,"vision":false,"reasoning":false,
        }]},
    })
}

#[tokio::test(flavor = "multi_thread", worker_threads = 3)]
async fn selected_context_window_survives_a_restart() -> io::Result<()> {
    let (Some(core_binary), Some(agent_binary)) = (
        std::env::var_os("FILO_TEST_CORE"),
        std::env::var_os("FILO_TEST_AGENT"),
    ) else {
        return Ok(());
    };
    let fixture = tempfile::tempdir()?;
    let root = fixture.path().canonicalize()?;
    let hub = directory(&root.join("hub"))?;
    let endpoint = TcpListener::bind("127.0.0.1:0").await?;
    let base = format!("http://{}", endpoint.local_addr()?);
    let mut provider = draft(&base, "Fixture", "fixture", true);
    provider["id"] = json!("window-provider");
    provider["contextWindow"] = json!(500_000);
    provider["catalog"]["models"][0]["contextWindow"] = json!(500_000);
    fs::write(
        root.join("preview-settings.json"),
        json!({"provider":provider}).to_string(),
    )?;
    let model = SelectedModel {
        provider: "window-provider".into(),
        id: "shared".into(),
    };
    let settings = PreviewSettings::open(&root, hub.clone()).await?;
    let paths = CorePaths {
        core: core_binary.into(),
        agent: agent_binary.into(),
        core_data: root.join("core"),
        sessions: root.join("sessions"),
        providers: None,
        runtime: settings.bootstrap(),
        tools: None,
    };
    let core = CoreProcess::start(paths.clone(), Arc::new(|_| {}))?;
    assert!(
        settings
            .save_context_window(model.clone(), Some(1_000_000), Arc::clone(&core))
            .await
            .is_err()
    );
    let view = settings
        .save_context_window(model.clone(), Some(300_000), Arc::clone(&core))
        .await
        .unwrap();
    assert_eq!(view["contextWindows"]["window-provider"]["shared"], 300_000);
    core.stop();
    drop(settings);

    let settings = PreviewSettings::open(&root, hub).await?;
    let core = CoreProcess::start(
        CorePaths {
            runtime: settings.bootstrap(),
            ..paths
        },
        Arc::new(|_| {}),
    )?;
    let rpc = |method, params| project_rpc(Arc::clone(&core), method, params);
    assert_eq!(
        settings.view().await["contextWindows"]["window-provider"]["shared"],
        300_000
    );
    assert_eq!(
        rpc("ui/model/list", json!({"wait":false})).await.unwrap()[0]["contextWindow"],
        500_000
    );
    rpc(
        "ui/thread/start",
        json!({"threadId":"chat","role":"chat","cwd":root}),
    )
    .await
    .unwrap();
    let usage = || rpc("ui/thread/usage", json!({"threadId":"chat"}));
    assert_eq!(
        usage().await.unwrap()["contextUsage"]["contextWindow"],
        300_000
    );
    let view = settings
        .save_context_window(model, None, Arc::clone(&core))
        .await
        .unwrap();
    assert_eq!(view["contextWindows"], json!({}));
    assert_eq!(
        usage().await.unwrap()["contextUsage"]["contextWindow"],
        500_000
    );
    core.stop();
    Ok(())
}

async fn fixture_model(request: Request<Incoming>) -> Result<Response<Full<Bytes>>, Infallible> {
    let path = request.uri().path().to_owned();
    let body = request.collect().await.unwrap().to_bytes();
    let body: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(body["model"], "shared");
    if body["stream"] == false {
        assert_eq!(path, "/second/chat/completions");
        return Ok(Response::new(Full::new(Bytes::from_static(
            br#"{"choices":[{"message":{"content":"OK"}}]}"#,
        ))));
    }
    let past_tool = body["messages"]
        .as_array()
        .unwrap()
        .iter()
        .any(|message| message["role"] == "tool");
    let (delta, reason) = match path.as_str() {
        "/before/chat/completions" if !past_tool => {
            let args = json!({"path":"approved.txt","content":"approved once\n"}).to_string();
            (
                json!({"tool_calls":[{"index":0,"id":"fixture-write","type":"function",
                "function":{"name":"write","arguments":args}}]}),
                "tool_calls",
            )
        }
        "/before/chat/completions" => (
            json!({"content":"Old endpoint completed the turn."}),
            "stop",
        ),
        "/after/chat/completions" => (json!({"content":"Updated endpoint."}), "stop"),
        "/second/chat/completions" => (json!({"content":"Second provider."}), "stop"),
        _ => panic!("Unexpected fixture request path: {path}"),
    };
    Ok(stream(delta, reason))
}

fn stream(delta: Value, reason: &str) -> Response<Full<Bytes>> {
    let start = json!({"choices":[{"index":0,"delta":delta,"finish_reason":null}]});
    let finish = json!({"choices":[{"index":0,"delta":{},"finish_reason":reason}]});
    let payload = format!("data: {start}\n\ndata: {finish}\n\ndata: [DONE]\n\n");
    Response::builder()
        .header("Content-Type", "text/event-stream")
        .body(Full::new(Bytes::from(payload)))
        .unwrap()
}

fn tool_stream(name: &str, arguments: Value) -> Response<Full<Bytes>> {
    stream(
        json!({"tool_calls":[{"index":0,"id":format!("call-{}", Uuid::new_v4()),"type":"function",
        "function":{"name":name,"arguments":arguments.to_string()}}]}),
        "tool_calls",
    )
}

async fn role_model_fixture(
    request: Request<Incoming>,
) -> Result<Response<Full<Bytes>>, Infallible> {
    let path = request.uri().path().to_owned();
    let provider = path.split('/').nth(1).unwrap();
    let body: Value = serde_json::from_slice(&request.collect().await.unwrap().to_bytes()).unwrap();
    assert_eq!(body["model"], "shared");
    let thinking = body["reasoning_effort"].as_str().unwrap_or("off");
    let tools = body["tools"].as_array();
    let has = |name| {
        tools
            .into_iter()
            .flatten()
            .any(|tool| tool["function"]["name"] == name)
    };
    let last = body["messages"].as_array().unwrap().last().unwrap();
    let content = &last["content"];
    let text = content.as_str().map(str::to_owned).unwrap_or_else(|| {
        content
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|part| part["text"].as_str())
            .collect::<Vec<_>>()
            .join("\n")
    });
    let role = if has("propose_requirement") {
        "hub"
    } else if has("run_worker") {
        "lead"
    } else if text.contains("Collect fixture evidence") {
        "worker"
    } else {
        "chat"
    };
    let answer = format!("{role} via {provider} {thinking}");
    if last["role"] == "tool" {
        let text = if role == "lead" {
            format!("{answer}\n{text}")
        } else {
            answer
        };
        return Ok(stream(json!({"content":text}), "stop"));
    }
    if role == "hub" {
        if text.starts_with("Hold the hub") {
            return Ok(tool_stream(
                "ask_user",
                json!({"question":"Continue now?","options":[{"label":"Yes"},{"label":"Later"}]}),
            ));
        }
        if text.starts_with("Dispatch ") {
            let project = if text.starts_with("Dispatch beta") {
                "beta"
            } else {
                "alpha"
            };
            let (_, reference) = text
                .split_once("filo-user:")
                .expect("user message reference");
            let reference: String = reference.chars().take(24).collect();
            return Ok(tool_stream(
                "propose_requirement",
                json!({"project":project,"title":"Inspect fixtures",
                "requirement":"Check the fixture.","userMessageIds":[format!("filo-user:{reference}")]}),
            ));
        }
    }
    if role == "lead" {
        return Ok(tool_stream(
            "run_worker",
            json!({"kind":"readonly","task":"Collect fixture evidence."}),
        ));
    }
    Ok(stream(json!({"content":answer}), "stop"))
}

fn provider_failure(status: u16, delay: u64, code: &str) -> Response<Full<Bytes>> {
    Response::builder()
        .status(status)
        .header("Content-Type", "application/json")
        .header("Retry-After", delay.to_string())
        .body(Full::new(Bytes::from(
            json!({"error":{"code":code}}).to_string(),
        )))
        .unwrap()
}

async fn fallback_model_fixture(
    request: Request<Incoming>,
) -> Result<Response<Full<Bytes>>, Infallible> {
    let primary = request.uri().path().starts_with("/primary/");
    let body: Value = serde_json::from_slice(&request.collect().await.unwrap().to_bytes()).unwrap();
    assert_eq!(body["model"], "shared");
    let messages = body["messages"].as_array().unwrap();
    let last = messages.last().unwrap();
    let content = last["content"].to_string();
    let has_tool = |name| {
        body["tools"]
            .as_array()
            .into_iter()
            .flatten()
            .any(|tool| tool["function"]["name"] == name)
    };
    if has_tool("propose_requirement")
        && last["role"] == "user"
        && content.contains("Dispatch fallback fixture")
    {
        let (_, reference) = content.split_once("filo-user:").unwrap();
        let reference: String = reference.chars().take(24).collect();
        return Ok(tool_stream(
            "propose_requirement",
            json!({"project":"alpha","title":"Fallback fixture",
            "requirement":"Write a marker and verify it.","userMessageIds":[format!("filo-user:{reference}")]}),
        ));
    }
    if has_tool("run_worker") {
        if primary {
            return Ok(if last["role"] == "tool" {
                provider_failure(429, 0, "insufficient_quota")
            } else {
                let args = json!({"path":"approved.txt","content":"written once\n"}).to_string();
                stream(
                    json!({"tool_calls":[{"index":0,"id":"fixture-write","type":"function",
                    "function":{"name":"write","arguments":args}}]}),
                    "tool_calls",
                )
            });
        }
        assert_eq!(
            messages
                .iter()
                .filter(|message| message["role"] == "user")
                .count(),
            1
        );
        assert_eq!(last["role"], "tool");
        assert!(body["reasoning_effort"].is_null());
        if last["tool_call_id"] == "fixture-write" {
            return Ok(tool_stream(
                "run_worker",
                json!({"kind":"readonly","task":"Inspect the approved artifact."}),
            ));
        }
        assert!(content.contains("Worker recovered."));
        return Ok(stream(
            json!({"content":"Recovered with the original write result."}),
            "stop",
        ));
    }
    if content.contains("Inspect the approved artifact.") {
        return Ok(if primary {
            provider_failure(401, 0, "fixture_denied")
        } else {
            stream(json!({"content":"Worker recovered."}), "stop")
        });
    }
    if content.contains("Exhaust model retries.") {
        return Ok(if primary {
            provider_failure(429, 0, "rate_limit_exceeded")
        } else {
            provider_failure(403, 0, "fixture_denied")
        });
    }
    if content.contains("Cancel during retry.") {
        assert!(primary);
        return Ok(provider_failure(429, 5, "rate_limit_exceeded"));
    }
    if content.contains("Check the primary alone.") {
        return Ok(if primary {
            provider_failure(401, 0, "fixture_denied")
        } else {
            stream(json!({"content":"Unexpected fallback."}), "stop")
        });
    }
    if content.contains("项目文件夹：") {
        return Ok(if primary {
            provider_failure(401, 0, "fixture_denied")
        } else {
            stream(
                json!({"content":json!({"description":"The approved artifact.","aliases":["Fixture"]}).to_string()}),
                "stop",
            )
        });
    }
    Ok(stream(
        json!({"content":if primary {"Primary response."} else {"Fallback response."}}),
        "stop",
    ))
}

async fn pending_request(core: &Arc<CoreProcess>, name: &str) -> Value {
    let matches = |request: &Value| request["method"] == name || request["params"]["name"] == name;
    let state = wait_for(core, "ui/subscribe", json!({}), |state| {
        state["requests"].as_array().unwrap().iter().any(matches)
    })
    .await;
    state["requests"]
        .as_array()
        .unwrap()
        .iter()
        .find(|request| matches(request))
        .unwrap()
        .clone()
}

async fn set_role(
    settings: &PreviewSettings,
    core: &Arc<CoreProcess>,
    role: ModelRole,
    project: Option<&str>,
    provider: Option<&str>,
    thinking: Option<Thinking>,
) {
    settings
        .save_role_model(
            role,
            project,
            RoleModel {
                model: provider.map(|provider| SelectedModel {
                    provider: provider.into(),
                    id: "shared".into(),
                }),
                thinking,
            },
            Arc::clone(core),
        )
        .await
        .unwrap();
}

// Delivered reports are appended to the hub without starting another model turn.
async fn assert_hub_report(core: &Arc<CoreProcess>, requirement: &Value) {
    let view = project_rpc(
        Arc::clone(core),
        "ui/thread/open",
        json!({"threadId":"hub"}),
    )
    .await
    .unwrap();
    assert_eq!(view["status"], "done");
    let item = view["items"].as_array().unwrap().last().unwrap();
    assert_eq!(item["kind"], "user");
    let text = item["input"][0]["text"].as_str().unwrap();
    let id = requirement["id"].as_str().unwrap();
    assert!(text.starts_with(&format!("项目回报 {id}\n")));
    assert!(text.contains(requirement["summary"].as_str().unwrap()));
}

async fn dispatch_project(core: &Arc<CoreProcess>, project: &str) -> Value {
    send_turn(core, "hub", &format!("Dispatch {project}.")).await;
    let state = wait_for(core, "ui/subscribe", json!({}), |state| {
        state["requests"]
            .as_array()
            .unwrap()
            .iter()
            .any(|request| request["params"]["name"] == "propose_requirement")
    })
    .await;
    let proposal = state["requests"]
        .as_array()
        .unwrap()
        .iter()
        .find(|request| request["params"]["name"] == "propose_requirement")
        .unwrap();
    let row = project_rpc(
        Arc::clone(core),
        "ui/requirement/start",
        json!({"requestId":proposal["id"]}),
    )
    .await
    .unwrap();
    let state = wait_for(core, "ui/subscribe", json!({}), |state| {
        state["requirements"]
            .as_array()
            .unwrap()
            .iter()
            .any(|item| item["id"] == row["id"] && item["delivery"] == "submitted")
    })
    .await;
    let result = state["requirements"]
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["id"] == row["id"])
        .unwrap();
    assert_eq!(result["status"], "done");
    assert_hub_report(core, result).await;
    result.clone()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 3)]
async fn role_models_route_hub_lead_and_workers_with_project_overrides() -> io::Result<()> {
    let (Some(core_binary), Some(agent_binary)) = (
        std::env::var_os("FILO_TEST_CORE"),
        std::env::var_os("FILO_TEST_AGENT"),
    ) else {
        return Ok(());
    };
    let fixture = tempfile::tempdir()?;
    let root = fixture.path().canonicalize()?;
    let hub_dir = directory(&root.join("hub"))?;
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let base = format!("http://{}", listener.local_addr()?);
    let server = tokio::spawn(async move {
        while let Ok((socket, _)) = listener.accept().await {
            tokio::spawn(async move {
                let _ = http1::Builder::new()
                    .serve_connection(TokioIo::new(socket), service_fn(role_model_fixture))
                    .await;
            });
        }
    });
    let providers: Vec<_> = ["primary", "secondary", "limited"]
        .into_iter()
        .map(|name| {
            let mut config = draft(&base, name, name, true);
            config["id"] = json!(name);
            config["catalog"]["models"][0]["reasoning"] = json!(name != "limited");
            config
        })
        .collect();
    let settings_file = root.join("preview-settings.json");
    fs::write(
        &settings_file,
        json!({"providers":providers,"activeProvider":"primary","projects":[
            {"id":"alpha","name":"Alpha","cwd":directory(&root.join("alpha"))?},
            {"id":"beta","name":"Beta","cwd":directory(&root.join("beta"))?},
        ]})
        .to_string(),
    )?;
    let settings = PreviewSettings::open(&root, hub_dir.clone()).await?;
    let paths = CorePaths {
        core: core_binary.into(),
        agent: agent_binary.into(),
        core_data: root.join("core"),
        sessions: root.join("sessions"),
        providers: None,
        runtime: settings.bootstrap(),
        tools: None,
    };
    let core = CoreProcess::start(paths.clone(), Arc::new(|_| {}))?;
    let rpc = |method, params| project_rpc(Arc::clone(&core), method, params);
    set_role(
        &settings,
        &core,
        ModelRole::Hub,
        None,
        Some("primary"),
        Some(Thinking::Medium),
    )
    .await;
    set_role(
        &settings,
        &core,
        ModelRole::Lead,
        None,
        Some("secondary"),
        Some(Thinking::High),
    )
    .await;
    set_role(
        &settings,
        &core,
        ModelRole::Worker,
        None,
        Some("secondary"),
        Some(Thinking::High),
    )
    .await;
    set_role(
        &settings,
        &core,
        ModelRole::Lead,
        Some("alpha"),
        Some("primary"),
        None,
    )
    .await;
    set_role(
        &settings,
        &core,
        ModelRole::Worker,
        Some("alpha"),
        Some("limited"),
        None,
    )
    .await;
    for thread in ["hub", "idle"] {
        rpc("ui/thread/start", json!({"threadId":thread,"role":"hub"}))
            .await
            .unwrap();
    }
    send_turn(&core, "hub", "Hold the hub for a question.").await;
    let question = wait_for(&core, "ui/subscribe", json!({}), |state| {
        state["requests"]
            .as_array()
            .unwrap()
            .iter()
            .any(|request| request["params"]["name"] == "ask_user")
    })
    .await;
    let request = question["requests"]
        .as_array()
        .unwrap()
        .iter()
        .find(|request| request["params"]["name"] == "ask_user")
        .unwrap();
    set_role(
        &settings,
        &core,
        ModelRole::Hub,
        None,
        Some("secondary"),
        Some(Thinking::Low),
    )
    .await;
    let idle = rpc("ui/thread/open", json!({"threadId":"idle"}))
        .await
        .unwrap();
    assert_eq!(
        (&idle["model"]["provider"], &idle["thinking"]),
        (&json!("secondary"), &json!("low"))
    );
    let held = rpc("ui/thread/open", json!({"threadId":"hub"}))
        .await
        .unwrap();
    assert_eq!(
        (&held["model"]["provider"], &held["thinking"]),
        (&json!("primary"), &json!("medium"))
    );
    rpc(
        "ui/request/answer",
        json!({"id":request["id"],"result":{"action":"answer","choice":"Yes"}}),
    )
    .await
    .unwrap();
    assert_eq!(reply(&core, "hub").await, "hub via primary medium");
    wait_for(&core, "ui/thread/open", json!({"threadId":"hub"}), |view| {
        view["thinking"] == "low"
    })
    .await;

    let alpha = dispatch_project(&core, "alpha").await;
    assert!(
        alpha["summary"]
            .as_str()
            .unwrap()
            .starts_with("lead via primary high")
    );
    assert_eq!(alpha["workers"][0]["summary"], "worker via limited off");
    let beta = dispatch_project(&core, "beta").await;
    assert!(
        beta["summary"]
            .as_str()
            .unwrap()
            .starts_with("lead via secondary high")
    );
    assert_eq!(beta["workers"][0]["summary"], "worker via secondary high");
    set_role(
        &settings,
        &core,
        ModelRole::Worker,
        Some("alpha"),
        None,
        None,
    )
    .await;
    set_role(&settings, &core, ModelRole::Worker, None, None, None).await;
    // The default worker is the first on the list, so following the session takes an empty one.
    settings
        .save_worker_models(vec![], Arc::clone(&core))
        .await
        .unwrap();
    let inherited = dispatch_project(&core, "alpha").await;
    assert_eq!(
        inherited["workers"][0]["summary"],
        "worker via secondary low"
    );
    set_role(&settings, &core, ModelRole::Hub, None, None, None).await;
    let hub = rpc("ui/thread/open", json!({"threadId":"hub"}))
        .await
        .unwrap();
    assert_eq!(
        (&hub["model"]["provider"], &hub["thinking"]),
        (&json!("secondary"), &json!("low"))
    );

    let checkpoint = root.join("saved-settings.json");
    fs::rename(&settings_file, &checkpoint)?;
    fs::create_dir(&settings_file)?;
    assert!(
        settings
            .save_role_model(
                ModelRole::Hub,
                None,
                RoleModel {
                    model: Some(SelectedModel {
                        provider: "primary".into(),
                        id: "shared".into()
                    }),
                    thinking: Some(Thinking::High),
                },
                Arc::clone(&core)
            )
            .await
            .is_err()
    );
    fs::remove_dir(&settings_file)?;
    fs::rename(checkpoint, &settings_file)?;
    send_turn(&core, "hub", "Continue after saving failed.").await;
    assert_eq!(reply(&core, "hub").await, "hub via secondary low");

    set_role(
        &settings,
        &core,
        ModelRole::Hub,
        None,
        Some("secondary"),
        Some(Thinking::Low),
    )
    .await;
    let mut unavailable = draft(&base, "secondary", "secondary", false);
    unavailable["expectedId"] = json!("secondary");
    unavailable["expectedRevision"] = json!(0);
    unavailable["catalog"]["models"][0]["reasoning"] = json!(true);
    settings
        .save_provider(
            serde_json::from_value(unavailable.clone())?,
            Arc::clone(&core),
        )
        .await
        .unwrap();
    let blocked = rpc("ui/turn/start", json!({
        "threadId":"hub","input":[{"type":"text","text":"Use the configured provider."}],"context":{"sections":{}},
    })).await.unwrap_err();
    assert!(blocked.contains("所选模型 shared 当前不可用"));
    unavailable["expectedRevision"] = json!(1);
    unavailable["catalog"]["enabled"] = json!(true);
    settings
        .save_provider(serde_json::from_value(unavailable)?, Arc::clone(&core))
        .await
        .unwrap();
    set_role(&settings, &core, ModelRole::Hub, None, None, None).await;
    // The running core accepts the list the host saves.
    let listed = |id: &str| -> Vec<WorkerModel> {
        serde_json::from_value(json!([{"model":{"provider":"primary","id":id},
            "thinking":"high","tags":["testing"],"note":"改论文正文"}]))
        .unwrap()
    };
    settings
        .save_worker_models(listed("shared"), Arc::clone(&core))
        .await
        .unwrap();
    assert!(
        settings
            .save_worker_models(listed("not-offered"), Arc::clone(&core))
            .await
            .is_err()
    );
    core.stop();
    drop(settings);

    let reopened = PreviewSettings::open(&root, hub_dir).await?;
    let view = reopened.view().await;
    assert_eq!(
        view["modelPreferences"]["projects"]["alpha"]["lead"]["provider"],
        "primary"
    );
    assert!(view["modelPreferences"]["projects"]["alpha"]["worker"].is_null());
    assert_eq!(view["modelPreferences"]["lead"]["thinking"], "high");
    let workers = &view["modelPreferences"]["workers"];
    assert_eq!(workers[0]["thinking"], "high");
    assert_eq!(workers[0]["note"], "改论文正文");
    assert!(view["modelPreferences"]["hub"]["model"].is_null());
    let core = CoreProcess::start(
        CorePaths {
            runtime: reopened.bootstrap(),
            ..paths
        },
        Arc::new(|_| {}),
    )?;
    project_rpc(
        Arc::clone(&core),
        "ui/thread/resume",
        json!({"threadId":"hub"}),
    )
    .await
    .unwrap();
    send_turn(&core, "hub", "Continue after reopening.").await;
    assert_eq!(reply(&core, "hub").await, "hub via secondary low");
    core.stop();
    server.abort();
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 3)]
async fn model_fallback_keeps_tool_results_and_finishes_the_original_turn() -> io::Result<()> {
    let (Some(core_binary), Some(agent_binary)) = (
        std::env::var_os("FILO_TEST_CORE"),
        std::env::var_os("FILO_TEST_AGENT"),
    ) else {
        return Ok(());
    };
    let fixture = tempfile::tempdir()?;
    let root = fixture.path().canonicalize()?;
    let hub_dir = directory(&root.join("hub"))?;
    let project_dir = directory(&root.join("alpha"))?;
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let base = format!("http://{}", listener.local_addr()?);
    let server = tokio::spawn(async move {
        while let Ok((socket, _)) = listener.accept().await {
            tokio::spawn(async move {
                let _ = http1::Builder::new()
                    .serve_connection(TokioIo::new(socket), service_fn(fallback_model_fixture))
                    .await;
            });
        }
    });
    let mut primary = draft(&base, "Primary", "primary", true);
    primary["id"] = json!("primary");
    primary["catalog"]["models"][0]["reasoning"] = json!(true);
    let mut backup = draft(&base, "Fallback", "fallback", true);
    backup["id"] = json!("fallback");
    fs::write(
        root.join("preview-settings.json"),
        json!({"providers":[primary,backup],"activeProvider":"primary",
        "projects":[{"id":"alpha","name":"Alpha","cwd":project_dir}]})
        .to_string(),
    )?;
    let settings = PreviewSettings::open(&root, hub_dir.clone()).await?;
    let paths = CorePaths {
        core: core_binary.into(),
        agent: agent_binary.into(),
        core_data: root.join("core"),
        sessions: root.join("sessions"),
        providers: None,
        runtime: settings.bootstrap(),
        tools: None,
    };
    let events = Arc::new(std::sync::Mutex::new(Vec::<Value>::new()));
    let received = Arc::clone(&events);
    let core = CoreProcess::start(
        paths.clone(),
        Arc::new(move |event| received.lock().unwrap().push(event)),
    )?;
    let rpc = |method, params| project_rpc(Arc::clone(&core), method, params);
    let selection = |provider: &str| {
        Some(SelectedModel {
            provider: provider.into(),
            id: "shared".into(),
        })
    };
    assert!(
        settings
            .save_fallback_model(selection("missing"), Arc::clone(&core))
            .await
            .is_err()
    );
    let view = settings
        .save_fallback_model(selection("fallback"), Arc::clone(&core))
        .await
        .unwrap();
    assert_eq!(view["modelPreferences"]["fallback"]["provider"], "fallback");
    set_role(
        &settings,
        &core,
        ModelRole::Hub,
        None,
        Some("primary"),
        Some(Thinking::Medium),
    )
    .await;
    set_role(
        &settings,
        &core,
        ModelRole::Lead,
        None,
        Some("primary"),
        Some(Thinking::High),
    )
    .await;
    rpc("ui/thread/start", json!({"threadId":"hub","role":"hub"}))
        .await
        .unwrap();
    send_turn(&core, "hub", "Dispatch fallback fixture to alpha.").await;
    let proposal = pending_request(&core, "propose_requirement").await;
    let row = rpc("ui/requirement/start", json!({"requestId":proposal["id"]}))
        .await
        .unwrap();
    let approval = pending_request(&core, "tool/permission").await;
    assert_eq!(approval["params"]["kind"], "write");
    let lead = row["leadThreadId"].as_str().unwrap();
    assert!(!project_dir.join("approved.txt").exists());
    rpc("ui/thread/open", json!({"threadId":lead}))
        .await
        .unwrap();
    rpc(
        "ui/request/answer",
        json!({"id":approval["id"],"result":{"decision":"allow"}}),
    )
    .await
    .unwrap();
    let finished = wait_for(&core, "ui/thread/open", json!({"threadId":lead}), |view| {
        view["status"] == "done"
    })
    .await;
    let event = &finished["modelFallback"];
    assert_eq!(event["error"]["code"], "insufficient_quota");
    assert_eq!(event["thinking"], "off");
    assert_eq!(finished["model"]["provider"], "fallback");
    assert_eq!(
        fs::read_to_string(project_dir.join("approved.txt"))?,
        "written once\n"
    );
    let items = finished["items"].as_array().unwrap();
    assert_eq!(
        items.iter().filter(|item| item["kind"] == "user").count(),
        1
    );
    assert_eq!(
        items
            .iter()
            .filter(|item| item["tool"] == "write" && !item["result"].is_null())
            .count(),
        1
    );
    let state = wait_for(&core, "ui/subscribe", json!({}), |view| {
        view["requirements"][0]["delivery"] == "submitted"
    })
    .await;
    let completed = &state["requirements"][0];
    assert_eq!(
        completed["summary"],
        "Recovered with the original write result."
    );
    assert_eq!(completed["workers"][0]["summary"], "Worker recovered.");
    let worker = rpc(
        "ui/thread/open",
        json!({"threadId":completed["workers"][0]["threadId"]}),
    )
    .await
    .unwrap();
    assert_eq!(worker["model"]["provider"], "fallback");
    let lead_events = events
        .lock()
        .unwrap()
        .iter()
        .filter(|packet| packet["params"]["turnId"] == event["turnId"])
        .filter_map(|packet| packet["method"].as_str().map(str::to_owned))
        .collect::<Vec<_>>();
    assert_eq!(
        lead_events
            .iter()
            .filter(|method| *method == "model/fallback")
            .count(),
        1
    );
    assert_eq!(
        lead_events
            .iter()
            .filter(|method| *method == "turn/settled")
            .count(),
        1
    );
    assert!(!lead_events.iter().any(|method| method == "retry/started"));
    assert_hub_report(&core, completed).await;

    send_turn(&core, "hub", "Exhaust model retries.").await;
    let failed = wait_for(&core, "ui/thread/open", json!({"threadId":"hub"}), |view| {
        view["status"] == "failed"
    })
    .await;
    let turn = &failed["modelFallback"]["turnId"];
    {
        let events = events.lock().unwrap();
        let retry_count = events
            .iter()
            .filter(|packet| {
                packet["method"] == "retry/started" && packet["params"]["turnId"] == *turn
            })
            .count();
        assert_eq!(retry_count, 3);
        let error = &events
            .iter()
            .find(|packet| {
                packet["method"] == "turn/settled" && packet["params"]["turnId"] == *turn
            })
            .unwrap()["params"]["modelError"];
        assert!(
            error["message"]
                .as_str()
                .unwrap()
                .contains("Fallback model failed (Model endpoint returned HTTP 403")
        );
        assert_eq!(error["primaryFailure"]["model"]["provider"], "primary");
    }

    send_turn(&core, "hub", "Cancel during retry.").await;
    wait_for(&core, "ui/thread/open", json!({"threadId":"hub"}), |_| {
        events.lock().unwrap().iter().any(|packet| {
            packet["method"] == "retry/started" && packet["params"]["delayMs"] == 5000
        })
    })
    .await;
    rpc("ui/turn/abort", json!({"threadId":"hub"}))
        .await
        .unwrap();
    let stopped = wait_for(&core, "ui/thread/open", json!({"threadId":"hub"}), |view| {
        view["status"] == "aborted"
    })
    .await;
    assert!(stopped["modelFallback"].is_null());
    assert_eq!(stopped["model"]["provider"], "primary");

    let note = rpc(
        "host/project/note/generate",
        json!({"id":"alpha","cwd":project_dir,"force":true,
        "brief":{"name":"Alpha","entries":["approved.txt"]}}),
    )
    .await
    .unwrap();
    assert_eq!(note["note"]["description"], "The approved artifact.");
    rpc(
        "ui/thread/start",
        json!({"threadId":"chat","role":"chat","cwd":root}),
    )
    .await
    .unwrap();
    send_turn(&core, "chat", "Check the primary alone.").await;
    let chat = wait_for(
        &core,
        "ui/thread/open",
        json!({"threadId":"chat"}),
        |view| view["status"] == "failed",
    )
    .await;
    assert!(chat["modelFallback"].is_null());

    settings
        .save_fallback_model(selection("primary"), Arc::clone(&core))
        .await
        .unwrap();
    send_turn(&core, "hub", "Check the primary alone.").await;
    let same = wait_for(&core, "ui/thread/open", json!({"threadId":"hub"}), |view| {
        view["status"] == "failed"
    })
    .await;
    assert!(same["modelFallback"].is_null());
    settings
        .save_fallback_model(selection("fallback"), Arc::clone(&core))
        .await
        .unwrap();

    let mut disabled = draft(&base, "Primary", "primary", false);
    disabled["expectedId"] = json!("primary");
    disabled["expectedRevision"] = json!(0);
    settings
        .save_provider(serde_json::from_value(disabled)?, Arc::clone(&core))
        .await
        .unwrap();
    send_turn(&core, "hub", "Use the configured fallback.").await;
    assert_eq!(reply(&core, "hub").await, "Fallback response.");
    let hub = rpc("ui/thread/open", json!({"threadId":"hub"}))
        .await
        .unwrap();
    assert_eq!(hub["modelFallback"]["error"]["code"], "model_unavailable");
    core.stop();
    drop(settings);

    let settings = PreviewSettings::open(&root, hub_dir).await?;
    assert_eq!(
        settings.view().await["modelPreferences"]["fallback"]["provider"],
        "fallback"
    );
    let core = CoreProcess::start(
        CorePaths {
            runtime: settings.bootstrap(),
            ..paths
        },
        Arc::new(|_| {}),
    )?;
    project_rpc(
        Arc::clone(&core),
        "ui/thread/resume",
        json!({"threadId":"hub"}),
    )
    .await
    .unwrap();
    send_turn(&core, "hub", "Use the saved fallback.").await;
    assert_eq!(reply(&core, "hub").await, "Fallback response.");
    let cleared = settings
        .save_fallback_model(None, Arc::clone(&core))
        .await
        .unwrap();
    assert!(cleared["modelPreferences"]["fallback"].is_null());
    let error = project_rpc(Arc::clone(&core), "ui/turn/start", json!({"threadId":"hub","input":[{"type":"text","text":"Check removal."}],"context":{"sections":{}}})).await.unwrap_err();
    assert!(error.contains("所选模型 shared 当前不可用"));
    core.stop();
    server.abort();
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 3)]
async fn multiple_providers_survive_restart_and_keep_the_running_turn_on_its_route()
-> io::Result<()> {
    let (Some(core_binary), Some(agent_binary)) = (
        std::env::var_os("FILO_TEST_CORE"),
        std::env::var_os("FILO_TEST_AGENT"),
    ) else {
        return Ok(());
    };
    let fixture = tempfile::tempdir()?;
    let root = fixture.path().canonicalize()?;
    let hub = directory(&root.join("hub"))?;
    let project = directory(&root.join("project"))?;
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let base = format!("http://{}", listener.local_addr()?);
    let server = tokio::spawn(async move {
        while let Ok((socket, _)) = listener.accept().await {
            tokio::spawn(async move {
                let _ = http1::Builder::new()
                    .serve_connection(TokioIo::new(socket), service_fn(fixture_model))
                    .await;
            });
        }
    });
    let legacy = root.join("preview-settings.json");
    let mut old = draft(&base, "First", "before", true);
    old["id"] = json!("legacy-first");
    let baseline =
        json!({"provider":old,"projects":[{"id":"project","name":"Test project","cwd":project}]})
            .to_string();
    fs::write(&legacy, &baseline)?;
    let settings = PreviewSettings::open(&root, hub.clone()).await?;
    let view = settings.view().await;
    assert_eq!(view["providers"][0]["id"], "legacy-first");
    assert_eq!(view["activeProviderId"], "legacy-first");
    assert_eq!(fs::read_to_string(&legacy)?, baseline);
    let compatibility_id = view["provider"]["id"].as_str().unwrap().to_owned();
    let runtime = settings.bootstrap().unwrap();
    let old_route = runtime["providers"][0].clone();
    let paths = CorePaths {
        core: core_binary.into(),
        agent: agent_binary.into(),
        core_data: root.join("core"),
        sessions: root.join("sessions"),
        providers: None,
        runtime: Some(runtime),
        tools: None,
    };
    let core = CoreProcess::start(paths.clone(), Arc::new(|_| {}))?;
    let rpc = |method, params| project_rpc(Arc::clone(&core), method, params);
    assert_eq!(
        rpc("ui/model/list", json!({"wait":false}))
            .await
            .unwrap()
            .as_array()
            .unwrap()
            .len(),
        1
    );

    let mut second = draft(&base, "Second", "second", true);
    second["create"] = json!(true);
    second["catalog"]["models"][0]["reasoning"] = json!(true);
    let second = settings
        .save_provider(serde_json::from_value(second)?, Arc::clone(&core))
        .await
        .unwrap();
    let second_id = second["savedProviderId"].as_str().unwrap().to_owned();
    assert_eq!(second["providers"].as_array().unwrap().len(), 2);
    assert_eq!(second["activeProviderId"], "legacy-first");
    let models = rpc("ui/model/list", json!({"wait":false})).await.unwrap();
    let providers: BTreeSet<_> = models
        .as_array()
        .unwrap()
        .iter()
        .map(|model| model["provider"].as_str().unwrap())
        .collect();
    assert_eq!(
        providers,
        BTreeSet::from(["legacy-first", second_id.as_str()])
    );
    settings
        .test_provider_model(&second_id, "shared")
        .await
        .unwrap();

    rpc(
        "ui/thread/start",
        json!({"threadId":"act","role":"act","projectId":"project"}),
    )
    .await
    .unwrap();
    send_turn(&core, "act", "Write the fixture file.").await;
    let approval = wait_for(&core, "ui/subscribe", json!({}), |view| {
        view["requests"]
            .as_array()
            .is_some_and(|rows| !rows.is_empty())
    })
    .await;
    let request = &approval["requests"][0];
    assert_eq!(request["params"]["kind"], "write");
    assert!(!project.join("approved.txt").exists());

    // The levels of the online list reach the agent while the turn waits. Nothing else changes, not
    // even the revision, so an open form can still be saved.
    let levels = |models: Value| serde_json::from_value::<Vec<ModelLevels>>(models);
    let before = settings.view().await;
    let after = settings
        .save_levels(
            &second_id,
            levels(json!([
                {"id":"shared","levels":["high","low","turbo"],"always":true},
                {"id":"gone","levels":["low"],"always":false}]))?,
            Arc::clone(&core),
        )
        .await
        .unwrap();
    let mut expected = before.clone();
    expected["providers"][1]["catalog"]["models"][0]["reasoningLevels"] = json!(["low", "high"]);
    expected["providers"][1]["catalog"]["models"][0]["reasoningAlways"] = json!(true);
    assert_eq!(after["providers"], expected["providers"]);
    let listed = rpc("ui/model/list", json!({"wait":false})).await.unwrap();
    let offered = listed.as_array().unwrap().iter();
    let offered = offered.map(|model| (&model["provider"], &model["thinkingLevels"]));
    assert!(
        offered
            .clone()
            .any(|(id, levels)| *id == second_id && *levels == json!(["low", "high"])),
        "{listed}"
    );
    assert!(
        settings
            .save_levels("unknown", Vec::new(), Arc::clone(&core))
            .await
            .is_err()
    );

    let mut edit = draft(&base, "First updated", "after", true);
    edit["expectedId"] = json!(compatibility_id);
    let updated = settings
        .save_provider(serde_json::from_value(edit.clone())?, Arc::clone(&core))
        .await
        .unwrap();
    assert_eq!(updated["providers"][0]["id"], "legacy-first");
    assert_eq!(updated["providers"][0]["revision"], 1);
    assert_ne!(updated["provider"]["id"], compatibility_id);
    assert!(
        settings
            .save_provider(serde_json::from_value(edit)?, Arc::clone(&core))
            .await
            .is_err()
    );
    assert_eq!(
        rpc("ui/model/list", json!({"wait":false}))
            .await
            .unwrap()
            .as_array()
            .unwrap()
            .len(),
        2
    );

    settings
        .select_provider(&second_id, Arc::clone(&core))
        .await
        .unwrap();
    rpc(
        "ui/thread/start",
        json!({"threadId":"chat","role":"chat","cwd":root}),
    )
    .await
    .unwrap();
    send_turn(&core, "chat", "Reply from the second provider.").await;
    assert_eq!(reply(&core, "chat").await, "Second provider.");

    rpc(
        "ui/request/answer",
        json!({"id":request["id"],"result":{"decision":"allow"}}),
    )
    .await
    .unwrap();
    assert_eq!(
        reply(&core, "act").await,
        "Old endpoint completed the turn."
    );
    assert_eq!(
        fs::read_to_string(project.join("approved.txt"))?,
        "approved once\n"
    );

    settings
        .select_provider("legacy-first", Arc::clone(&core))
        .await
        .unwrap();
    send_turn(&core, "act", "Use the updated connection.").await;
    assert_eq!(reply(&core, "act").await, "Updated endpoint.");

    let mut disable = draft(&base, "First updated", "after", false);
    disable["expectedId"] = json!("legacy-first");
    disable["expectedRevision"] = json!(1);
    let checkpoint = root.join("checkpoint.json");
    fs::rename(&legacy, &checkpoint)?;
    fs::create_dir(&legacy)?;
    assert!(
        settings
            .save_provider(serde_json::from_value(disable.clone())?, Arc::clone(&core))
            .await
            .is_err()
    );
    fs::remove_dir(&legacy)?;
    fs::rename(checkpoint, &legacy)?;
    assert_eq!(
        rpc("ui/model/list", json!({"wait":false}))
            .await
            .unwrap()
            .as_array()
            .unwrap()
            .len(),
        2
    );
    assert_eq!(settings.view().await["providers"][0]["revision"], 1);
    send_turn(&core, "act", "Use the restored connection.").await;
    assert_eq!(reply(&core, "act").await, "Updated endpoint.");

    let disabled = settings
        .save_provider(serde_json::from_value(disable)?, Arc::clone(&core))
        .await
        .unwrap();
    assert_eq!(disabled["activeProviderId"], second_id);
    assert_eq!(
        rpc("ui/model/list", json!({"wait":false})).await.unwrap()[0]["provider"],
        second_id
    );
    let client = reqwest::Client::builder()
        .no_proxy()
        .build()
        .map_err(io::Error::other)?;
    let url = format!(
        "{}/chat/completions",
        old_route["baseUrl"].as_str().unwrap()
    );
    let status = client
        .post(url)
        .bearer_auth(old_route["token"].as_str().unwrap())
        .send()
        .await
        .map_err(io::Error::other)?
        .status();
    assert_eq!(status, reqwest::StatusCode::NOT_FOUND);
    assert!(
        settings
            .remove_provider("legacy-first", Some(1), Arc::clone(&core))
            .await
            .is_err()
    );
    let removed = settings
        .remove_provider("legacy-first", Some(2), Arc::clone(&core))
        .await
        .unwrap();
    assert_eq!(removed["providers"].as_array().unwrap().len(), 1);
    assert_eq!(removed["providers"][0]["id"], second_id);
    assert!(
        settings
            .test_provider_model(&second_id, "shared")
            .await
            .is_ok()
    );
    core.stop();
    drop(settings);

    let reopened = PreviewSettings::open(&root, hub).await?;
    let view = reopened.view().await;
    assert_eq!(view["providers"][0]["id"], second_id);
    assert_eq!(view["activeProviderId"], second_id);
    let core = CoreProcess::start(
        CorePaths {
            runtime: reopened.bootstrap(),
            ..paths
        },
        Arc::new(|_| {}),
    )?;
    let rpc = |method, params| project_rpc(Arc::clone(&core), method, params);
    rpc(
        "ui/thread/start",
        json!({"threadId":"reopened","role":"chat","cwd":root}),
    )
    .await
    .unwrap();
    send_turn(&core, "reopened", "Reply after reopening.").await;
    assert_eq!(reply(&core, "reopened").await, "Second provider.");
    core.stop();
    server.abort();
    Ok(())
}

#[cfg(any(target_os = "macos", windows))]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn signing_out_one_provider_keeps_its_catalog_and_revokes_its_routes() -> io::Result<()> {
    let (Some(core_binary), Some(agent_binary)) = (
        std::env::var_os("FILO_TEST_CORE"),
        std::env::var_os("FILO_TEST_AGENT"),
    ) else {
        return Ok(());
    };
    // The credential directory is process-wide. Never point other tests at this fixture.
    const CHILD: &str = "FILO_TEST_SIGN_OUT_FIXTURE";
    if std::env::var_os(CHILD).is_none() {
        let output = std::process::Command::new(std::env::current_exe()?)
            .arg("--exact")
            .arg(std::thread::current().name().unwrap())
            .env(CHILD, "1")
            .output()?;
        let result = String::from_utf8_lossy(&output.stdout);
        assert!(
            output.status.success() && result.contains("1 passed"),
            "{result}"
        );
        return Ok(());
    }
    let fixture = tempfile::tempdir()?;
    let root = fixture.path().canonicalize()?;
    crate::local_credentials::initialize(&root)?;
    let hub = directory(&root.join("hub"))?;
    let settings = PreviewSettings::open(&root, hub.clone()).await?;
    let paths = CorePaths {
        core: core_binary.into(),
        agent: agent_binary.into(),
        core_data: root.join("core"),
        sessions: root.join("sessions"),
        providers: None,
        runtime: settings.bootstrap(),
        tools: None,
    };
    let core = CoreProcess::start(paths.clone(), Arc::new(|_| {}))?;
    let mut first = draft("https://example.invalid", "Primary", "v1", true);
    first["create"] = json!(true);
    first["apiKey"] = json!("synthetic-first");
    let mut hidden = first["catalog"]["models"][0].clone();
    hidden["id"] = json!("hidden");
    hidden["enabled"] = json!(false);
    first["catalog"]["models"]
        .as_array_mut()
        .unwrap()
        .push(hidden);
    let original = settings
        .save_provider(serde_json::from_value(first.clone())?, core.clone())
        .await
        .unwrap();
    let id = original["savedProviderId"].as_str().unwrap();
    let entry = fs::read_dir(root.join("credentials"))?
        .next()
        .expect("The first test credential was saved")?
        .path();
    let mut second = draft("https://example.invalid", "Backup", "other", true);
    second["create"] = json!(true);
    second["apiKey"] = json!("synthetic-second");
    let pair = settings
        .save_provider(serde_json::from_value(second)?, core.clone())
        .await
        .unwrap();
    let backup_id = &pair["savedProviderId"];
    let key = settings.active.lock().await.settings.providers[0]
        .key_ref
        .clone()
        .unwrap();
    assert!(
        settings
            .sign_out_provider(id, 0, core.clone())
            .await
            .is_err()
    );
    assert!(!Purpose::Model.missing(&key));

    // A non-file in the slot must fail safely, without losing the original
    // configuration or presenting a signed-out account.
    let held = root.join("held");
    fs::rename(&entry, &held)?;
    fs::create_dir(&entry)?;
    let failed = settings.sign_out_provider(id, 1, core.clone()).await;
    fs::remove_dir(&entry)?;
    fs::rename(&held, &entry)?;
    assert!(failed.unwrap_err().contains("已保留原配置"));
    let unchanged = settings.view().await;
    assert_eq!(unchanged["providers"], pair["providers"]);
    assert_eq!(unchanged["activeProviderId"], id);

    let result = settings
        .sign_out_provider(id, 1, core.clone())
        .await
        .unwrap();
    let disconnected = &result["providers"][0];
    assert_eq!(disconnected["id"], id);
    assert_eq!(disconnected["revision"], 2);
    assert_eq!(disconnected["hasKey"], false);
    assert_eq!(disconnected["needsKey"], true);
    assert_eq!(disconnected["catalog"]["enabled"], false);
    assert_eq!(
        disconnected["catalog"]["models"],
        first["catalog"]["models"]
    );
    assert_eq!(result["activeProviderId"], *backup_id);
    assert_eq!(result["providers"][1]["hasKey"], true);
    assert!(!result.to_string().contains("synthetic-"));
    assert!(Purpose::Model.missing(&key));
    assert!(replace_device_key(&key, "synthetic-first", "synthetic-late").is_err());
    assert!(Purpose::Model.missing(&key));
    assert!(settings.proxy.take_custom_routes(id).is_empty());
    let models = project_rpc(core.clone(), "ui/model/list", json!({"wait":false}))
        .await
        .unwrap();
    assert_eq!(models.as_array().unwrap().len(), 1);
    assert_eq!(models[0]["provider"], *backup_id);
    assert!(
        settings
            .sign_out_provider(id, 2, core.clone())
            .await
            .is_err()
    );
    core.stop();
    drop(settings);

    let settings = PreviewSettings::open(&root, hub).await?;
    assert_eq!(settings.view().await["providers"][0], *disconnected);
    let core = CoreProcess::start(
        CorePaths {
            runtime: settings.bootstrap(),
            ..paths
        },
        Arc::new(|_| {}),
    )?;
    first.as_object_mut().unwrap().remove("create");
    first["expectedId"] = json!(id);
    first["expectedRevision"] = json!(2);
    first["apiKey"] = json!("");
    assert!(
        settings
            .save_provider(serde_json::from_value(first.clone())?, core.clone())
            .await
            .is_err()
    );
    first["apiKey"] = json!("synthetic-restored");
    let restored = settings
        .save_provider(serde_json::from_value(first)?, core.clone())
        .await
        .unwrap();
    assert_eq!(restored["savedProviderId"], id);
    assert_eq!(restored["providers"].as_array().unwrap().len(), 2);
    assert_eq!(
        restored["providers"][0]["catalog"],
        original["providers"][0]["catalog"]
    );
    assert_eq!(restored["providers"][0]["needsKey"], false);
    assert_eq!(restored["providers"][0]["revision"], 3);
    assert_eq!(restored["activeProviderId"], id);
    assert!(
        settings
            .sign_out_provider(id, 1, core.clone())
            .await
            .is_err()
    );
    core.stop();
    // A failed core update must restore the route and leave the saved key alone.
    assert!(settings.sign_out_provider(id, 3, core).await.is_err());
    assert_eq!(settings.view().await["providers"][0]["hasKey"], true);
    assert_eq!(settings.proxy.take_custom_routes(id).len(), 1);
    Ok(())
}

#[cfg(any(target_os = "macos", windows))]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn chatgpt_logout_removes_only_the_selected_profile_and_survives_restart() -> io::Result<()> {
    let (Some(core_binary), Some(agent_binary)) = (
        std::env::var_os("FILO_TEST_CORE"),
        std::env::var_os("FILO_TEST_AGENT"),
    ) else {
        return Ok(());
    };
    // Run with a dedicated, process-local credential directory.
    const CHILD: &str = "FILO_TEST_PLAN_LOGOUT";
    if std::env::var_os(CHILD).is_none() {
        let output = std::process::Command::new(std::env::current_exe()?)
            .arg("--exact")
            .arg(std::thread::current().name().unwrap())
            .env(CHILD, "1")
            .output()?;
        let result = String::from_utf8_lossy(&output.stdout);
        assert!(
            output.status.success() && result.contains("1 passed"),
            "{result}"
        );
        return Ok(());
    }
    let fixture = tempfile::tempdir()?;
    let root = fixture.path().canonicalize()?;
    crate::local_credentials::initialize(&root)?;
    let hub = directory(&root.join("hub"))?;
    let settings = PreviewSettings::open(&root, hub.clone()).await?;
    let core = CoreProcess::start(
        CorePaths {
            core: core_binary.into(),
            agent: agent_binary.into(),
            core_data: root.join("core"),
            sessions: root.join("sessions"),
            providers: None,
            runtime: None,
            tools: None,
        },
        Arc::new(|_| {}),
    )?;
    let sign_in = |name: &str| SignIn {
        identity: Identity {
            codex_account: None,
            client_id: format!("fixture-{name}"),
            subject: name.into(),
            email: format!("{name}@example.invalid"),
        },
        // No refresh token, so logout cannot make a revocation request.
        tokens: serde_json::from_value(json!({
            "access": "synthetic",
            "scope": "chatgpt.tokens.use.direct",
            "expires": 4102444800u64
        }))
        .unwrap(),
        models: vec![PlanModel {
            vision: None,
            id: "fixture".into(),
            name: "Fixture".into(),
            context_window: 32000,
            reasoning_levels: Vec::new(),
        }],
        notice: None,
    };
    let first = settings
        .save_chatgpt(sign_in("first"), core.clone())
        .await
        .unwrap();
    let first_id = first["signedInAccountId"].as_str().unwrap();
    let second = settings
        .save_chatgpt(sign_in("second"), core.clone())
        .await
        .unwrap();
    let second_id = second["signedInAccountId"].as_str().unwrap();
    assert_eq!(second["chatGpt"]["accounts"].as_array().unwrap().len(), 2);
    let file = root.join("preview-settings.json");
    let backup = root.join("settings-original");
    fs::rename(&file, &backup)?;
    fs::create_dir(&file)?;
    assert!(
        settings
            .sign_out_chatgpt(first_id, core.clone())
            .await
            .is_err()
    );
    assert_eq!(settings.view().await["chatGpt"], second["chatGpt"]);
    fs::remove_dir(&file)?;
    fs::rename(backup, &file)?;
    let remaining = settings
        .sign_out_chatgpt(first_id, core.clone())
        .await
        .unwrap();
    let accounts = &remaining["chatGpt"]["accounts"];
    assert_eq!(accounts.as_array().unwrap().len(), 1);
    assert_eq!(accounts[0]["id"], second_id);
    assert_eq!(accounts[0]["status"], "connected");
    assert_eq!(remaining["chatGpt"]["activeId"], second_id);
    assert!(!fs::read_to_string(&file)?.contains("first@example.invalid"));
    assert_eq!(fs::read_dir(root.join("credentials"))?.count(), 1);
    let reopened = PreviewSettings::open(&root, hub.clone()).await?;
    assert_eq!(reopened.view().await["chatGpt"], remaining["chatGpt"]);
    let empty = reopened
        .sign_out_chatgpt(second_id, core.clone())
        .await
        .unwrap();
    assert_eq!(empty["chatGpt"]["accounts"], json!([]));
    assert!(empty["chatGpt"]["activeId"].is_null());
    assert_eq!(fs::read_dir(root.join("credentials"))?.count(), 0);
    assert_eq!(
        PreviewSettings::open(&root, hub).await?.view().await["chatGpt"]["accounts"],
        json!([])
    );
    core.stop();
    Ok(())
}

#[tokio::test]
async fn chatgpt_logout_upgrade_only_prunes_signed_out_profiles_and_their_preferences()
-> io::Result<()> {
    let data = tempfile::tempdir()?;
    let root = data.path().canonicalize()?;
    let profile = |id: &str, credential_ref: Option<String>| PlanProfile {
        catalog_source: CatalogSource::Online,
        route: LoginRoute::Official,
        id: id.into(),
        identity: Identity {
            codex_account: None,
            client_id: format!("fixture-{id}"),
            subject: id.into(),
            email: format!("{id}@example.invalid"),
        },
        credential_ref,
        roles: PlanRoles::default(),
        models: vec![],
    };
    let removed = "chatgpt-old";
    let keep = "chatgpt-relogin";
    let a = json!({"provider":removed,"id":"same"});
    let b = json!({"provider":keep,"id":"same"});
    let saved = Settings {
        chatgpt_accounts: vec![
            profile(removed, None),
            profile(keep, Some(Uuid::new_v4().to_string())),
        ],
        active_chatgpt: Some(removed.into()),
        model_preferences: serde_json::from_value(json!({
            "hub":{"model":a,"thinking":"high"},"worker":{"model":b},"fallback":a,
            "work":{"backend":{"model":a,"thinking":null},"testing":{"model":b,"thinking":null}},
            "projects":{"project":{"lead":a,"worker":b},"assigned":{"work":{"backend":{"model":a,"thinking":null}}}}
        }))?,
        context_windows: BTreeMap::from([(
            removed.into(),
            BTreeMap::from([("same".into(), 300000)]),
        )]),
        ..Default::default()
    };
    let file = root.join("preview-settings.json");
    fs::write(&file, serde_json::to_vec(&saved)?)?;
    let app = PreviewSettings::open(&root, directory(&root.join("hub"))?).await?;
    let view = app.view().await;
    let accounts = &view["chatGpt"]["accounts"];
    assert_eq!(accounts.as_array().unwrap().len(), 1);
    assert_eq!(accounts[0]["id"], keep);
    assert_eq!(accounts[0]["status"], "needs-login");
    assert!(view["chatGpt"]["activeId"].is_null());
    let persisted = fs::read_to_string(&file)?;
    assert!(!persisted.contains(removed));
    let prefs = &view["modelPreferences"];
    // Saved by the version that assigned types: read as the list, without the removed account.
    assert_eq!(
        prefs["workers"],
        json!([{"model":b,"thinking":null,"tags":["testing"],"note":""}])
    );
    assert!(prefs["projects"]["assigned"].is_null());
    assert_eq!(prefs["hub"]["thinking"], "high");
    assert!(prefs["worker"].is_null());
    assert_eq!(prefs["projects"]["project"]["worker"], b);
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn codex_catalog_falls_back_persists_and_refreshes_the_running_core() -> io::Result<()> {
    let (Some(core_binary), Some(agent_binary)) = (
        std::env::var_os("FILO_TEST_CORE"),
        std::env::var_os("FILO_TEST_AGENT"),
    ) else {
        return Ok(());
    };
    // Run with a dedicated, process-local credential directory.
    const CHILD: &str = "FILO_TEST_CODEX_CATALOG";
    if std::env::var_os(CHILD).is_none() {
        let output = std::process::Command::new(std::env::current_exe()?)
            .arg("--exact")
            .arg(std::thread::current().name().unwrap())
            .env(CHILD, "1")
            .output()?;
        let result = String::from_utf8_lossy(&output.stdout);
        assert!(
            output.status.success() && result.contains("1 passed"),
            "{result}"
        );
        return Ok(());
    }
    let fixture = tempfile::tempdir()?;
    let root = fixture.path().canonicalize()?;
    crate::local_credentials::initialize(&root)?;
    let hub = directory(&root.join("hub"))?;
    let settings = PreviewSettings::open(&root, hub.clone()).await?;
    let core = CoreProcess::start(
        CorePaths {
            core: core_binary.into(),
            agent: agent_binary.into(),
            core_data: root.join("core"),
            sessions: root.join("sessions"),
            providers: None,
            runtime: None,
            tools: None,
        },
        Arc::new(|_| {}),
    )?;
    use crate::chatgpt_auth::tests::offline_codex_sign_in;
    let initial = settings
        .save_chatgpt(offline_codex_sign_in("one"), core.clone())
        .await
        .unwrap();
    let id = initial["signedInAccountId"].as_str().unwrap();
    let first = &initial["chatGpt"]["accounts"][0];
    assert_eq!(first["catalogSource"], "builtin");
    assert!(
        first["models"]
            .as_array()
            .unwrap()
            .iter()
            .any(|row| row["id"] == "gpt-6.3-astra")
    );
    let mock = TcpListener::bind("127.0.0.1:0").await?;
    let url = format!("http://{}/models", mock.local_addr()?);
    let server = tokio::spawn(async move {
        for body in [
            json!({"models":[{"slug":"catalog-only","visibility":"list","context_window":321000,
                "input_modalities":["text","image"],
                "supported_reasoning_levels":[{"effort":"low"},{"effort":"xhigh"}]}]}),
            json!({"models":[]}),
        ] {
            let (stream, _) = mock.accept().await.unwrap();
            let handler = service_fn(move |r: Request<Incoming>| {
                assert_eq!(r.headers()["chatgpt-account-id"], "one");
                let reply = body.to_string();
                async move { Ok::<_, Infallible>(Response::new(Full::new(Bytes::from(reply)))) }
            });
            http1::Builder::new()
                .keep_alive(false)
                .serve_connection(TokioIo::new(stream), handler)
                .await
                .unwrap();
        }
    });
    {
        let mut active = settings.active.lock().await;
        let profile = &active.settings.chatgpt_accounts[0];
        let mut session = PlanSession::load(
            settings.chatgpt_auth.client.clone(),
            profile.identity.clone(),
            profile.credential_ref.clone().unwrap(),
        )
        .unwrap();
        Arc::get_mut(&mut session).unwrap().test_catalog = Some(url);
        active.plan_sessions.insert(id.to_owned(), session);
    }
    let mut notified = false;
    settings
        .refresh_saved_chatgpt(core.clone(), || notified = true)
        .await;
    assert!(notified);
    let online = settings.view().await;
    let account = &online["chatGpt"]["accounts"][0];
    assert_eq!(account["catalogSource"], "online");
    assert_eq!(account["models"].as_array().unwrap().len(), 1);
    assert_eq!(account["hubModel"], "catalog-only");
    assert_eq!(account["models"][0]["vision"], true);
    let catalog = project_rpc(core.clone(), "ui/model/list", json!({"wait":false}))
        .await
        .unwrap();
    assert_eq!(catalog[0]["id"], "catalog-only");
    assert_eq!(catalog[0]["contextWindow"], 321000);
    assert!(
        catalog[0]["thinkingLevels"]
            .as_array()
            .unwrap()
            .iter()
            .any(|level| level == "xhigh")
    );
    assert!(settings.refresh_chatgpt(id, core.clone()).await.is_err());
    assert_eq!(
        settings.view().await["chatGpt"]["accounts"][0]["catalogSource"],
        "cached"
    );
    assert_eq!(
        catalog,
        project_rpc(core.clone(), "ui/model/list", json!({"wait":false}))
            .await
            .unwrap()
    );
    server.await.unwrap();
    let reopened = PreviewSettings::open(&root, hub.clone()).await?;
    let restored = reopened.view().await;
    assert_eq!(
        restored["chatGpt"]["accounts"][0]["catalogSource"],
        "cached"
    );
    assert_eq!(
        restored["chatGpt"]["accounts"][0]["models"],
        account["models"]
    );
    let reauthed = reopened
        .save_chatgpt(offline_codex_sign_in("one"), core.clone())
        .await
        .unwrap();
    assert_eq!(reauthed["signedInAccountId"], id);
    assert_eq!(
        reauthed["chatGpt"]["accounts"][0]["models"],
        account["models"]
    );
    let other = reopened
        .save_chatgpt(offline_codex_sign_in("two"), core.clone())
        .await
        .unwrap();
    assert_ne!(other["signedInAccountId"], id);
    assert_eq!(other["chatGpt"]["accounts"][1]["catalogSource"], "builtin");
    assert_eq!(other["chatGpt"]["accounts"][1]["models"], first["models"]);
    core.stop();
    Ok(())
}

#[test]
fn codex_legacy_static_catalog_upgrades_without_forcing_a_model_switch() {
    let identity = crate::chatgpt_auth::tests::offline_codex_sign_in("legacy").identity;
    let mut profile: PlanProfile = serde_json::from_value(json!({
        "id":"chatgpt-upgrade","identity":identity,"route":"codex",
        "roles":{"hubModel":"gpt-6.2-astra","leadModel":"gpt-6.2-sol","workerModel":"gpt-6.2-sol"},
        "models":[{"id":"gpt-6.2-astra","name":"GPT-6.2 Astra","contextWindow":272000}]
    }))
    .unwrap();
    profile.restore_catalog();
    assert_eq!(profile.catalog_source, CatalogSource::Builtin);
    assert_eq!(
        profile.roles.values(),
        ["gpt-6.2-astra", "gpt-6.2-sol", "gpt-6.2-sol"]
    );
    let astra = profile
        .models
        .iter()
        .find(|m| m.id == "gpt-6.3-astra")
        .unwrap();
    assert_eq!(astra.context_window, 272000);
    assert_eq!(
        astra.reasoning_levels,
        ["low", "medium", "high", "xhigh", "max"]
    );
}
