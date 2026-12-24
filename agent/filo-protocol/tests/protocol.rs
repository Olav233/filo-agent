use filo_protocol::{
    Message,
    events::{NotificationBody, TurnEvent},
    requests::{
        Command, CommandResult, HostResult, RequestBody, ThreadParams, ToolPermissionResult,
    },
    rpc::{Id, Notification, Request},
};
use serde::{Serialize, de::DeserializeOwned};
use serde_json::{Value, json};

fn round_trip<T: DeserializeOwned + Serialize>(value: &Value) {
    let decoded: T = serde_json::from_value(value.clone()).unwrap();
    assert_eq!(serde_json::to_value(decoded).unwrap(), *value);
}

fn request(method: &str, params: Value) {
    let value = json!({"jsonrpc":"2.0", "id":1, "method":method, "params":params});
    round_trip::<Message>(&value);
    let Message::Request(request) = serde_json::from_value(value).unwrap() else {
        panic!("Expected a request for {method}");
    };
    assert_eq!(
        serde_json::to_value(request.body().unwrap()).unwrap(),
        json!({"method":method,"params":params})
    );
}

fn notification(method: &str, params: Value) {
    let value = json!({"jsonrpc":"2.0", "method":method, "params":params});
    round_trip::<Message>(&value);
    let Message::Notification(notification) = serde_json::from_value(value).unwrap() else {
        panic!("Expected a notification for {method}");
    };
    assert_eq!(
        serde_json::to_value(notification.body().unwrap()).unwrap(),
        json!({"method":method,"params":params})
    );
}

fn reply<T: DeserializeOwned + Serialize>(method: &str, result: Value) {
    let wire = json!({"jsonrpc":"2.0","id":1,"result":result});
    round_trip::<Message>(&wire);
    let Message::Success(response) = serde_json::from_value(wire).unwrap() else {
        panic!("Expected a success response for {method}");
    };
    assert_eq!(
        serde_json::to_value(response.body::<T>(method).unwrap()).unwrap(),
        json!({"method":method,"result":result})
    );
}

#[test]
fn documented_thread_options_and_host_tool_round_trip() {
    let host_tool = json!({
        "name": "run_worker", "label": "派给执行 agent", "description": "……",
        "parameters": {"type":"object","properties":{"task":{"type":"string"}}},
        "promptSnippet": "……", "promptGuidelines": ["……"], "readOnly": true, "sequential": false
    });
    request(
        "thread/start",
        json!({
            "threadId": "lead-r42", "cwd": "/w/backend", "persist": true, "basePrompt": "default",
            "projectContext": true, "name": "需求 · 订单导出",
            "model": {"provider":"p","id":"m"}, "thinking": "medium",
            "tools": ["read","edit","write","bash","grep","find","ls"], "hostTools": [host_tool],
            "mcpServers": {"filo_browser":{"command":"...","args":[],"env":{}}},
            "skills": ["/path/to/skill"], "permissionKinds": ["write","exec","browser","computer"],
            "repeatFailureThreshold": 3,
            "seed": {"fromThread":"lead-r42","upToItem":"a1b2c3d4","mode":"summary"},
            "platform": {"shell":"git-bash"}
        }),
    );
    request(
        "thread/resume",
        json!({"threadId":"t","sessionRef":"opaque: 1?!","tools":[]}),
    );
    request(
        "thread/start",
        json!({"threadId":"t","cwd":"C:\\project","persist":false}),
    );
}

#[test]
fn ordinary_tool_events_and_permissions_round_trip() {
    let turn = json!({"threadId":"chat", "turnId":"turn", "toolCallId":"read-1"});
    let mut started = turn.clone();
    started["tool"] = json!("read");
    started["input"] = json!({"path":"file.txt"});
    notification("tool/started", started);

    let mut progress = turn.clone();
    progress["partial"] = json!("partial output");
    notification("tool/progress", progress);

    let mut completed = turn;
    completed["tool"] = json!("read");
    completed["isError"] = json!(false);
    completed["result"] = json!({"content":[{"type":"text","text":"example"}]});
    notification("tool/completed", completed);
    request(
        "tool/permission",
        json!({"threadId":"chat", "toolCallId":"read-1",
        "tool":"read", "kind":"read", "input":{"path":"file.txt"}, "paths":["/project/file.txt"]}),
    );
}

#[test]
fn documented_context_and_input_variants_round_trip() {
    request(
        "turn/start",
        json!({
            "threadId":"lead-r42",
            "input":[{"type":"text","text":"导出订单"},{"type":"image","data":"AA==","mimeType":"image/png"},
                {"type":"file","path":"/tmp/orders.csv"}],
            "context":{"sections":{"role":"……","project-map":"……","workspace-projects":"……",
                "date":"今天是 2026-12-09。"},"hidden":"……"}
        }),
    );
    for behavior in ["steer", "followUp"] {
        request(
            "turn/start",
            json!({"threadId":"t","input":[],"context":{"sections":{}},"behavior":behavior}),
        );
    }
}

#[test]
fn targeted_steering_round_trips() {
    request(
        "turn/start",
        json!({"threadId":"lead","input":[],"context":{"sections":{}},
        "behavior":"steer","expectedTurnId":"turn-1"}),
    );
}

#[test]
fn documented_model_fallback_round_trips() {
    let primary = json!({"provider":"primary","id":"shared"});
    let backup = json!({"provider":"backup","id":"shared"});
    let mut params = json!({"threadId":"t","input":[],"context":{"sections":{}},
        "fallback":{"model":backup,"thinking":"low"}});
    request("turn/start", params.clone());
    params["fallback"]["unavailablePrimary"] = primary.clone();
    request("turn/start", params);
    notification(
        "model/fallback",
        json!({"threadId":"t","turnId":"r","model":backup,"primary":primary,"thinking":"low",
            "error":{"code":"insufficient_quota","message":"Provider quota exhausted","retryable":false}}),
    );
}

#[test]
fn documented_host_requests_and_results_round_trip() {
    request(
        "tool/permission",
        json!({
            "threadId":"lead-r42","toolCallId":"c7","tool":"edit","kind":"write",
            "input":{"path":"src/a.js","...":"..."},"paths":["/w/backend/src/a.js"]
        }),
    );
    for result in [
        json!({"decision":"allow"}),
        json!({"decision":"deny","reason":"用户拒绝了在本项目以外修改。"}),
        json!({"decision":"allow","annotate":"注意：这个文件正被需求 r41「首页」修改……"}),
    ] {
        reply::<HostResult>("tool/permission", result);
    }
    request(
        "hostTool/call",
        json!({"threadId":"lead-r42","toolCallId":"c9","name":"run_worker",
        "args":{"task":"...","kind":"readonly"}}),
    );
    reply::<HostResult>(
        "hostTool/call",
        json!({"content":[{"type":"text","text":"执行 agent 的汇报……"}],"isError":false}),
    );
    for kind in ["select", "confirm", "input", "editor"] {
        request(
            "user/input",
            json!({"threadId":"...","kind":kind,"title":"...","message":"...","options":[],"placeholder":""}),
        );
    }
    reply::<HostResult>("user/input", json!({"value":false}));
    reply::<HostResult>("user/input", json!({"cancelled":true}));
}

#[test]
fn documented_command_table_has_typed_requests_and_results() {
    let model = json!({"provider":"p","id":"m"});
    let thread = json!({"threadId":"t"});
    let reference = json!({"sessionRef":"opaque"});
    let opened = json!({"threadId":"t","sessionRef":"opaque","model":model,"thinking":"off"});
    let cases = [
        (
            "initialize",
            json!({"protocolVersion":"example","client":{"name":"test"},"dataDir":"/tmp/data","sessionsDir":"/tmp/sessions"}),
            json!({"agent":"filo-agent","version":"example","capabilities":[]}),
        ),
        (
            "providers/set",
            json!({"providers":[{"id":"p","api":"openai-completions","baseUrl":"http://127.0.0.1:8080/v1","token":"fixture","headers":{},"models":[{"id":"m","name":"Local","contextWindow":8192,"contextWindowOverride":4096,"maxTokens":256,"input":["text"],"cost":{},"thinkingLevelMap":{"low":null}},{"id":"second","api":"anthropic-messages","name":"Alternate","contextWindow":8192,"maxTokens":256,"input":["text"],"cost":{},"thinkingLevelMap":{}}]}]}),
            Value::Null,
        ),
        (
            "model/list",
            json!({}),
            json!([{"provider":"p","id":"m","name":"Local","contextWindow":8192,"maxTokens":256,"input":["text"],"thinkingLevels":["off"]}]),
        ),
        (
            "model/complete",
            json!({"model":{"provider":"p","id":"m"},"system":"Name this","input":"Test a project","maxTokens":256}),
            json!("Project test"),
        ),
        (
            "skill/list",
            json!({"cwd":"/w"}),
            json!([{"name":"example","path":"/w/SKILL.md","source":"project"}]),
        ),
        (
            "thread/start",
            json!({"threadId":"t","cwd":"/w"}),
            opened.clone(),
        ),
        (
            "thread/resume",
            json!({"threadId":"t","sessionRef":"opaque"}),
            opened,
        ),
        ("thread/close", thread.clone(), Value::Null),
        (
            "thread/list",
            json!({"cwd":"/w","cwds":["/w"],"sources":["filo","claude-code","codex"]}),
            json!([{"sessionRef":"opaque","source":"filo","cwd":"/w","name":"Design","preview":"…","created":"2026-12-10","modified":"2026-12-10","messageCount":2}]),
        ),
        (
            "thread/read",
            json!({"sessionRef":"opaque","includeItems":true}),
            json!({"name":"Design","items":[{"id":"i","kind":"assistant","text":"OK","stopReason":"stop","usage":{"tokens":2}}]}),
        ),
        (
            "thread/search",
            json!({"query":"hi","cwds":["/w"],"sources":["filo"]}),
            json!([{"sessionRef":"opaque","source":"filo","matchedText":"hi"}]),
        ),
        (
            "thread/usage",
            json!({"since":"2026-12-10"}),
            json!({"2026-12-10":{"p/m":1}}),
        ),
        (
            "thread/rename",
            json!({"threadId":"t","name":"Title"}),
            Value::Null,
        ),
        ("thread/delete", reference, Value::Null),
        (
            "thread/forkPoints",
            thread.clone(),
            json!([{"id":"i","kind":"user","text":"Hi"}]),
        ),
        (
            "thread/fork",
            json!({"threadId":"t","itemId":"i","newThreadId":"t2"}),
            json!({"threadId":"t2"}),
        ),
        (
            "thread/compact",
            json!({"threadId":"t","instructions":"Keep decisions"}),
            Value::Null,
        ),
        (
            "thread/export",
            json!({"threadId":"t","format":"markdown"}),
            json!("# report"),
        ),
        (
            "thread/export",
            json!({"sessionRef":"history.jsonl","format":"html"}),
            json!("<!doctype html>"),
        ),
        ("thread/stats", thread.clone(), json!({"tokens":12})),
        (
            "thread/configure",
            json!({"threadId":"t","model":model,"thinking":"off","contextWindow":8192,"autoCompaction":true,"tools":[],"permissionKinds":["read"]}),
            Value::Null,
        ),
        (
            "thread/mcp/configure",
            json!({"threadId":"t","mcpServers":{"docs":{"command":"docs-fixture","exposure":"deferred",
                "toolExposure":[{"pattern":"change_*","exposure":"hidden"}]}}}),
            json!([{"name":"docs","connection":"idle","toolCount":0}]),
        ),
        (
            "thread/mcp/reconnect",
            json!({"threadId":"t","server":"docs"}),
            json!({"name":"docs","connection":"connected","toolCount":2}),
        ),
        (
            "turn/start",
            json!({"threadId":"t","input":[],"context":{"sections":{}}}),
            json!({"turnId":"r"}),
        ),
        ("turn/abort", thread.clone(), Value::Null),
        (
            "queue/clear",
            thread.clone(),
            json!({"steering":[],"followUp":[]}),
        ),
        (
            "shell/run",
            json!({"threadId":"t","command":"printf hi","excludeFromContext":true}),
            json!({"id":"s1","kind":"shell","command":"printf hi","output":"hi","exitCode":0,
                "cancelled":false,"truncated":false,"excludeFromContext":true}),
        ),
        ("shell/abort", thread, Value::Null),
    ];
    for (method, params, result) in cases {
        request(method, params);
        reply::<CommandResult>(method, result);
    }
    request(
        "thread/rename",
        json!({"sessionRef":"opaque","name":"Title"}),
    );
}

#[test]
fn documented_event_table_has_typed_notifications() {
    let cases = [
        ("turn/started", json!({"turnId":"r"})),
        (
            "item/started",
            json!({"turnId":"r","item":{"id":"i","kind":"toolCall","name":"edit"}}),
        ),
        (
            "item/delta",
            json!({"turnId":"r","itemId":"i","text":"hel","reasoning":"check","toolArgs":"{\"path\":"}),
        ),
        (
            "item/completed",
            json!({"turnId":"r","item":{"id":"i","kind":"assistant","text":"done","stopReason":"stop","usage":{}}}),
        ),
        (
            "tool/started",
            json!({"turnId":"r","toolCallId":"c","tool":"edit","input":{"path":"a"}}),
        ),
        (
            "tool/progress",
            json!({"turnId":"r","toolCallId":"c","partial":{"content":[]}}),
        ),
        (
            "tool/completed",
            json!({"turnId":"r","toolCallId":"c","tool":"edit","result":{"content":[],"details":null},"isError":false,"fileChange":{"path":"a","add":1,"del":0}}),
        ),
        ("turn/settled", json!({"turnId":"r","status":"done"})),
        ("queue/updated", json!({"steering":[],"followUp":[]})),
        (
            "thread/updated",
            json!({"name":"Design","model":{"provider":"p","id":"m"},"thinking":"off"}),
        ),
        (
            "compaction/started",
            json!({"reason":"manual","mode":"blocking"}),
        ),
        (
            "compaction/completed",
            json!({"turnId":"r","reason":"overflow","mode":"blocking","error":"failed"}),
        ),
        (
            "retry/started",
            json!({"turnId":"r","attempt":1,"delayMs":250,"error":"busy"}),
        ),
        (
            "retry/ended",
            json!({"turnId":"r","attempt":1,"delayMs":250,"error":"busy"}),
        ),
        (
            "model/fallback",
            json!({"turnId":"r","model":{"provider":"p","id":"m"}}),
        ),
        ("shell/output", json!({"chunk":"hi"})),
        ("thread/error", json!({"message":"disk error"})),
        ("thread/exited", json!({"reason":"panic"})),
    ];
    for (method, mut params) in cases {
        params["threadId"] = json!("t");
        notification(method, params);
    }
    notification("$/cancelRequest", json!({"id":"host-3"}));
}

#[test]
fn rpc_message_shapes_preserve_unknown_methods_and_null_results() {
    for value in [
        json!({"jsonrpc":"2.0","id":"x","method":"future/method","params":[1,2]}),
        json!({"jsonrpc":"2.0","method":"future/event"}),
        json!({"jsonrpc":"2.0","id":null,"method":"future/method"}),
        json!({"jsonrpc":"2.0","id":0,"result":null}),
        json!({"jsonrpc":"2.0","id":null,"error":{"code":-32600,"message":"Invalid request","data":null}}),
    ] {
        round_trip::<Message>(&value);
    }
    let Message::Request(request) =
        serde_json::from_value(json!({"jsonrpc":"2.0","id":null,"method":"future/method"}))
            .unwrap()
    else {
        panic!("A null id was confused with an absent id");
    };
    assert!(request.body().is_err());
}

#[test]
fn invalid_rpc_envelopes_are_rejected() {
    for value in [
        json!({"jsonrpc":"1.0","id":1,"result":null}),
        json!({"id":1,"result":null}),
        json!({"jsonrpc":"2.0","id":true,"method":"thread/start","params":{}}),
        json!({"jsonrpc":"2.0","method":"turn/started","params":null}),
        json!({"jsonrpc":"2.0","method":"turn/started","params":"invalid"}),
        json!({"jsonrpc":"2.0","id":1,"result":null,"error":{"code":-32600,"message":"failure"}}),
        json!({"jsonrpc":"2.0","id":1,"method":"turn/started","result":null}),
        json!({"jsonrpc":"2.0","id":1}),
        json!({"jsonrpc":"2.0","error":{"code":-32600,"message":"failure"}}),
        json!([{"jsonrpc":"2.0","id":1,"result":null}]),
        json!(["2.0", 1, null]),
    ] {
        assert!(
            serde_json::from_value::<Message>(value.clone()).is_err(),
            "Accepted {value}"
        );
    }
}

#[test]
fn malformed_known_payloads_are_rejected() {
    for (method, params) in [
        ("thread/start", json!({"threadId":"t"})),
        ("thread/close", json!(["t"])),
        (
            "thread/rename",
            json!({"threadId":"t","sessionRef":"s","name":"x"}),
        ),
        (
            "turn/start",
            json!({"threadId":"t","input":[{"type":"image","data":"AA=="}],"context":{"sections":{}}}),
        ),
        (
            "tool/permission",
            json!({"threadId":"t","toolCallId":"c","tool":"edit","kind":"wrong","input":{},"paths":[]}),
        ),
    ] {
        let value = json!({"jsonrpc":"2.0","id":1,"method":method,"params":params});
        let Message::Request(request) = serde_json::from_value(value).unwrap() else {
            panic!("Expected a request");
        };
        assert!(
            request.body().is_err(),
            "Accepted invalid parameters for {method}"
        );
    }
    let value =
        json!({"jsonrpc":"2.0","method":"turn/settled","params":{"threadId":"t","status":"done"}});
    let Message::Notification(notification) = serde_json::from_value(value).unwrap() else {
        panic!("Expected a notification");
    };
    assert!(notification.body().is_err());
}

#[test]
fn typed_outgoing_messages_have_json_rpc_envelopes() {
    let request = Request::new(
        Id::Number(1.into()),
        &RequestBody::Command(Command::ThreadClose(ThreadParams {
            thread_id: "t".into(),
        })),
    )
    .unwrap();
    assert_eq!(
        serde_json::to_value(Message::Request(request)).unwrap(),
        json!({"jsonrpc":"2.0", "id":1, "method":"thread/close", "params":{"threadId":"t"}})
    );

    let notification = Notification::new(&NotificationBody::TurnStarted(TurnEvent {
        thread_id: "t".into(),
        turn_id: "r".into(),
    }))
    .unwrap();
    assert_eq!(
        serde_json::to_value(Message::Notification(notification)).unwrap(),
        json!({"jsonrpc":"2.0", "method":"turn/started", "params":{"threadId":"t", "turnId":"r"}})
    );
}

#[test]
fn exported_schema_matches_current_protocol_types() {
    let checked_in: Value = serde_json::from_str(include_str!("../schema.json")).unwrap();
    assert_eq!(
        serde_json::to_value(filo_protocol::message_schema()).unwrap(),
        checked_in
    );
}

#[test]
fn edit_approval_fixture_round_trips_in_both_directions() {
    let mut pending = std::collections::BTreeMap::new();
    let mut approved = false;
    let mut settled = false;

    for line in include_str!("fixtures/edit-approval.jsonl").lines() {
        assert!(!settled, "A message followed turn/settled");
        let record: Value = serde_json::from_str(line).unwrap();
        let peer = record["from"].as_str().unwrap();
        let wire = &record["message"];
        round_trip::<Message>(wire);

        match serde_json::from_value::<Message>(wire.clone()).unwrap() {
            Message::Request(request) => {
                let expected_peer = match request.body().unwrap() {
                    RequestBody::Command(_) => "core",
                    RequestBody::HostRequest(_) => "agent",
                };
                let Id::String(id) = request.id else {
                    panic!("Expected a fixture request id");
                };
                assert_eq!(peer, expected_peer);
                assert!(
                    pending
                        .insert(id, (expected_peer, request.method))
                        .is_none()
                );
            }
            Message::Success(response) => {
                let Id::String(ref id) = response.id else {
                    panic!("Expected a fixture response id");
                };
                let (sender, method) = pending.remove(id).unwrap();
                assert_ne!(peer, sender);
                if method == "tool/permission" {
                    approved = matches!(
                        response.body::<HostResult>(&method).unwrap(),
                        HostResult::ToolPermission(ToolPermissionResult::Allow { .. })
                    );
                } else {
                    assert!(response.body::<CommandResult>(&method).is_ok());
                }
            }
            Message::Notification(notification) => {
                assert_eq!(peer, "agent");
                match notification.body().unwrap() {
                    NotificationBody::ToolStarted(_) => assert!(approved),
                    NotificationBody::TurnSettled(_) => settled = true,
                    _ => {}
                }
            }
            Message::Error(_) => panic!("Unexpected error response in the approval fixture"),
        }
    }
    assert!(pending.is_empty() && approved && settled);
}

#[test]
fn compaction_options_are_typed_and_round_trip() {
    use filo_protocol::types::CompactionMode;
    assert_eq!(CompactionMode::default(), CompactionMode::Blocking);
    request(
        "thread/configure",
        json!({"threadId":"session","compaction":{"mode":"background"}}),
    );
    request(
        "thread/start",
        json!({
            "threadId":"session", "cwd":"/fixture", "compaction":{"mode":"background"}
        }),
    );
    request(
        "thread/resume",
        json!({
            "threadId":"session", "sessionRef":"session.jsonl", "compaction":{"mode":"blocking"}
        }),
    );
    request(
        "thread/configure",
        json!({
            "threadId":"session", "autoCompaction":false, "compaction":{"mode":"blocking"}
        }),
    );
    assert!(
        serde_json::from_value::<Command>(json!({
            "method":"thread/start",
            "params":{"threadId":"session","cwd":"/fixture","compaction":{"mode":"unexpected"}}
        }))
        .is_err()
    );
}

#[test]
fn thread_schema_has_no_program_execution_switch() {
    let schema = serde_json::to_value(filo_protocol::message_schema()).unwrap();
    assert!(!schema.to_string().contains("\"ptc\""));
}

#[test]
fn model_scoped_host_tool_round_trips() {
    let tool = json!({"name":"web_search","label":"Search","description":"Search",
        "parameters":{"type":"object"},"promptSnippet":"Search","promptGuidelines":[],
        "readOnly":true,"sequential":false,"models":[{"provider":"ds","id":"deepseek-flash"}]});
    let parsed: filo_protocol::types::HostTool = serde_json::from_value(tool.clone()).unwrap();
    assert_eq!(serde_json::to_value(parsed).unwrap(), tool);
}
