use std::{path::Path, time::Duration};

use filo_agent::{agent::Agent, rpc::serve};
use serde_json::{Value, json};
use tokio::{
    io::{
        AsyncBufReadExt, AsyncWriteExt, BufReader, DuplexStream, Lines, ReadHalf, WriteHalf,
        duplex, split,
    },
    task::JoinHandle,
    time::timeout,
};

struct Peer {
    input: Lines<BufReader<ReadHalf<DuplexStream>>>,
    output: WriteHalf<DuplexStream>,
    task: JoinHandle<std::io::Result<()>>,
}

impl Peer {
    async fn new(fault: Option<&str>) -> Self {
        Self::with_sessions(fault, Path::new("/tmp/filo-actors/sessions")).await
    }

    async fn with_sessions(fault: Option<&str>, sessions_dir: &Path) -> Self {
        let (agent_io, core_io) = duplex(16 * 1024);
        let (agent_input, agent_output) = split(agent_io);
        let (input, output) = split(core_io);
        let agent = Agent::new(fault.map(str::to_owned));
        let task = tokio::spawn(serve(
            agent_input,
            agent_output,
            None,
            move |command, connection| agent.dispatch(command, connection),
        ));
        let mut peer = Self {
            input: BufReader::new(input).lines(),
            output,
            task,
        };
        peer.send("initialize", "init", json!({"protocolVersion":"diagnostic","client":{},"dataDir":sessions_dir.with_extension("data"),"sessionsDir":sessions_dir})).await;
        assert_eq!(peer.receive().await["id"], "init");
        peer
    }

    async fn send(&mut self, method: &str, id: &str, params: Value) {
        let request = json!({"jsonrpc":"2.0","id":id,"method":method,"params":params});
        timeout(
            Duration::from_secs(5),
            self.output.write_all(format!("{request}\n").as_bytes()),
        )
        .await
        .unwrap()
        .unwrap();
    }

    async fn receive(&mut self) -> Value {
        let line = timeout(Duration::from_secs(5), self.input.next_line())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        serde_json::from_str(&line).unwrap()
    }

    async fn until(&mut self, done: impl Fn(&Value) -> bool) -> Vec<Value> {
        timeout(Duration::from_secs(5), async {
            let mut records = Vec::new();
            loop {
                let record = self.receive().await;
                let complete = done(&record);
                records.push(record);
                if complete {
                    return records;
                }
            }
        })
        .await
        .unwrap()
    }

    async fn open(&mut self, thread: &str, cwd: &str) {
        self.send(
            "thread/start",
            thread,
            json!({"threadId":thread,"cwd":cwd,"persist":false}),
        )
        .await;
        let records = self.until(|record| record["id"] == thread).await;
        let result = &records.last().unwrap()["result"];
        assert_eq!(result["threadId"], thread);
        assert!(result["sessionRef"].is_null());
        assert_eq!(result["model"]["id"], "echo");
    }

    async fn finish(mut self) {
        self.output.shutdown().await.unwrap();
        timeout(Duration::from_secs(5), &mut self.task)
            .await
            .unwrap()
            .unwrap()
            .unwrap();
    }
}

impl Drop for Peer {
    fn drop(&mut self) {
        self.task.abort();
    }
}

fn turn(thread: &str, input: Value) -> Value {
    json!({"threadId":thread,"input":input,"context":{"sections":{}}})
}

fn position(records: &[Value], predicate: impl Fn(&Value) -> bool) -> usize {
    records.iter().position(predicate).unwrap()
}

#[tokio::test]
async fn two_threads_stream_separately_and_resolve_relative_paths_in_their_own_directories() {
    let mut peer = Peer::new(None).await;
    peer.open("a", "/tmp/filo-actors/a").await;
    peer.open("b", "/tmp/filo-actors/b").await;
    let file = json!({"type":"file","path":"notes.md"});
    for (id, text) in [("a", "项目 A 回声"), ("b", "项目 B 回声")] {
        peer.send(
            "turn/start",
            &format!("run-{id}"),
            turn(id, json!([{"type":"text","text":text},file])),
        )
        .await;
    }
    let mut records = peer
        .until(|record| record["method"] == "turn/settled")
        .await;
    records.extend(
        peer.until(|record| record["method"] == "turn/settled")
            .await,
    );
    let first_end = position(&records, |record| record["method"] == "turn/settled");
    for (id, expected) in [("a", "项目 A 回声"), ("b", "项目 B 回声")] {
        let ack = position(&records, |record| record["id"] == format!("run-{id}"));
        let turn_id = &records[ack]["result"]["turnId"];
        assert!(turn_id.is_string());
        let started = position(&records, |record| {
            record["method"] == "turn/started" && record["params"]["threadId"] == id
        });
        assert!(ack < started && started < first_end);
        let events = records
            .iter()
            .filter(|record| record["params"]["threadId"] == id)
            .collect::<Vec<_>>();
        assert!(
            events
                .iter()
                .all(|record| record["params"]["turnId"] == *turn_id)
        );
        let echoed: String = events
            .iter()
            .filter(|record| record["method"] == "item/delta")
            .map(|record| record["params"]["text"].as_str().unwrap())
            .collect();
        assert!(echoed.starts_with(expected));
        let expected_path = Path::new(&format!("/tmp/filo-actors/{id}")).join("notes.md");
        assert!(echoed.contains(&format!("[file: {}]", expected_path.display())));
        assert_eq!(events.last().unwrap()["params"]["status"], "done");
    }
    peer.finish().await;
}

#[tokio::test]
async fn abort_and_close_wait_until_the_turn_has_settled_and_allow_reopening() {
    let mut peer = Peer::new(None).await;
    peer.open("t", "/tmp/filo-actors/t").await;
    let input = json!([{"type":"text","text":"long echo ".repeat(80)}]);
    peer.send("turn/start", "run", turn("t", input.clone()))
        .await;
    peer.send("turn/abort", "abort", json!({"threadId":"t"}))
        .await;
    let records = peer.until(|record| record["id"] == "abort").await;
    let started = position(&records, |record| record["method"] == "turn/started");
    let settled = position(&records, |record| record["method"] == "turn/settled");
    assert!(position(&records, |record| record["id"] == "run") < started);
    assert!(started < settled && settled + 1 == records.len() - 1);
    assert_eq!(records[settled]["params"]["status"], "aborted");
    assert!(records.last().unwrap().get("result").is_some());

    peer.send("turn/start", "second", turn("t", input)).await;
    peer.send("thread/close", "close", json!({"threadId":"t"}))
        .await;
    let records = peer.until(|record| record["id"] == "close").await;
    let settled = position(&records, |record| record["method"] == "turn/settled");
    assert_eq!(records[settled]["params"]["status"], "aborted");
    assert!(records.last().unwrap().get("result").is_some());
    peer.open("t", "/tmp/filo-actors/t").await;
    peer.finish().await;
}

#[tokio::test]
async fn stats_answer_from_a_live_snapshot_while_a_turn_runs() {
    let mut peer = Peer::new(None).await;
    peer.open("live", "/tmp/filo-actors/live").await;
    peer.send("thread/stats", "idle", json!({"threadId":"live"}))
        .await;
    let idle = peer.until(|record| record["id"] == "idle").await;
    let idle_tokens = idle.last().unwrap()["result"]["context"]["estimatedInputTokens"]
        .as_u64()
        .unwrap();

    let input = json!([{"type":"text","text":"long echo ".repeat(80)}]);
    peer.send("turn/start", "run", turn("live", input)).await;
    peer.until(|record| record["method"] == "item/delta").await;
    peer.send("thread/stats", "running", json!({"threadId":"live"}))
        .await;
    let records = peer.until(|record| record["id"] == "running").await;
    assert!(
        !records
            .iter()
            .any(|record| record["method"] == "turn/settled"),
        "the turn must still be running"
    );
    let running = &records.last().unwrap()["result"];
    let running_tokens = running["context"]["estimatedInputTokens"].as_u64().unwrap();
    // The snapshot already counts this turn's user message.
    assert!(running_tokens > idle_tokens + 100);
    assert!(running["context"]["composition"].is_object());

    peer.until(|record| record["method"] == "turn/settled")
        .await;
    peer.send("thread/stats", "after", json!({"threadId":"live"}))
        .await;
    let after = peer.until(|record| record["id"] == "after").await;
    let after_tokens = after.last().unwrap()["result"]["context"]["estimatedInputTokens"]
        .as_u64()
        .unwrap();
    assert!(after_tokens >= running_tokens);
    peer.finish().await;
}

#[tokio::test]
async fn append_records_a_user_message_without_running_the_model() {
    let mut peer = Peer::new(None).await;
    peer.open("note", "/tmp/filo-actors/note").await;
    peer.send(
        "thread/append",
        "append",
        json!({"threadId":"note","input":[{"type":"text","text":"项目回报 r1\nDone."}]}),
    )
    .await;
    let records = peer.until(|record| record["id"] == "append").await;
    assert!(!records.iter().any(|record| {
        ["turn/started", "item/delta", "turn/settled"]
            .contains(&record["method"].as_str().unwrap_or(""))
    }));
    let id = records.last().unwrap()["result"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let completed = records
        .iter()
        .find(|record| record["method"] == "item/completed")
        .unwrap();
    assert_eq!(completed["params"]["item"]["kind"], "user");
    assert_eq!(completed["params"]["item"]["id"], id);
    assert_eq!(
        completed["params"]["item"]["input"][0]["text"],
        "项目回报 r1\nDone."
    );

    peer.send("thread/forkPoints", "points", json!({"threadId":"note"}))
        .await;
    let points = peer.until(|record| record["id"] == "points").await;
    let points = points.last().unwrap()["result"].as_array().unwrap().clone();
    assert_eq!(points.len(), 1);
    assert_eq!(points[0]["id"], id);

    peer.send(
        "turn/start",
        "run",
        turn("note", json!([{"type":"text","text":"next"}])),
    )
    .await;
    peer.until(|record| record["method"] == "turn/settled")
        .await;
    peer.send("thread/forkPoints", "after", json!({"threadId":"note"}))
        .await;
    let after = peer.until(|record| record["id"] == "after").await;
    assert_eq!(after.last().unwrap()["result"].as_array().unwrap().len(), 2);
    peer.finish().await;
}

#[tokio::test]
async fn append_keeps_a_display_only_image_out_of_the_message_text() {
    let mut peer = Peer::new(None).await;
    peer.open("note", "/tmp/filo-actors/note").await;
    let image = json!({"type":"image","mimeType":"image/png","data":"dGVzdA==","displayOnly":true});
    peer.send(
        "thread/append",
        "append",
        json!({"threadId":"note","input":[{"type":"text","text":"回复需求 r1"}, image]}),
    )
    .await;
    let records = peer.until(|record| record["id"] == "append").await;
    let id = records.last().unwrap()["result"]["id"].clone();
    assert!(id.is_string());
    let completed = records
        .iter()
        .find(|record| record["method"] == "item/completed")
        .unwrap();
    assert_eq!(completed["params"]["item"]["input"][1], image);

    peer.send("thread/forkPoints", "points", json!({"threadId":"note"}))
        .await;
    let points = peer.until(|record| record["id"] == "points").await;
    let points = points.last().unwrap()["result"].as_array().unwrap();
    assert_eq!(points.len(), 1);
    assert_eq!(points[0]["id"], id);
    peer.finish().await;
}

#[tokio::test]
async fn one_actor_panic_reports_its_exit_while_another_actor_finishes() {
    let mut peer = Peer::new(Some("fault")).await;
    peer.open("fault", "/tmp/filo-actors/fault").await;
    peer.open("survivor", "/tmp/filo-actors/survivor").await;
    for thread in ["fault", "survivor"] {
        peer.send(
            "turn/start",
            &format!("run-{thread}"),
            turn(thread, json!([{"type":"text","text":"echo"}])),
        )
        .await;
    }
    let mut fault_seen = false;
    let mut survivor_done = false;
    timeout(Duration::from_secs(5), async {
        while !(fault_seen && survivor_done) {
            let record = peer.receive().await;
            if record["method"] == "thread/exited" {
                assert_eq!(record["params"]["threadId"], "fault");
                fault_seen = true;
            }
            if record["method"] == "turn/settled" {
                assert_eq!(record["params"]["threadId"], "survivor");
                assert_eq!(record["params"]["status"], "done");
                survivor_done = true;
            }
        }
    })
    .await
    .unwrap();
    peer.send("turn/start", "lost", turn("fault", json!([])))
        .await;
    assert!(
        peer.until(|record| record["id"] == "lost")
            .await
            .last()
            .unwrap()
            .get("error")
            .is_some()
    );
    peer.open("fault", "/tmp/filo-actors/fault").await;
    peer.finish().await;
}

#[tokio::test]
async fn storage_failure_reports_a_failed_turn_and_releases_the_thread() {
    let dir = tempfile::tempdir().unwrap();
    let blocked = dir.path().join("not-a-directory");
    std::fs::write(&blocked, "keep").unwrap();
    let mut peer = Peer::with_sessions(None, &blocked).await;
    peer.send(
        "thread/start",
        "open",
        json!({
            "threadId":"stored", "cwd":dir.path(), "persist":true,
        }),
    )
    .await;
    assert!(peer.receive().await["result"]["sessionRef"].is_string());
    peer.send(
        "turn/start",
        "run",
        turn("stored", json!([{"type":"text","text":"write test"}])),
    )
    .await;
    let events = peer
        .until(|record| record["method"] == "thread/exited")
        .await;
    let settled = events
        .iter()
        .find(|record| record["method"] == "turn/settled")
        .unwrap();
    assert_eq!(settled["params"]["status"], "failed");
    assert!(
        settled["params"]["error"]["message"]
            .as_str()
            .unwrap()
            .contains("Could not save")
    );
    assert_eq!(std::fs::read_to_string(blocked).unwrap(), "keep");
    peer.open("stored", "/tmp/filo-actors/t").await;
    peer.finish().await;
}

#[tokio::test]
async fn manages_sessions_through_the_core_protocol() {
    let state = tempfile::tempdir().unwrap();
    let sessions = state.path().join("sessions");
    let mut peer = Peer::with_sessions(None, &sessions).await;

    peer.send(
        "thread/start",
        "source",
        json!({"threadId":"source","cwd":state.path()}),
    )
    .await;
    let reference = peer.receive().await["result"]["sessionRef"].clone();
    peer.send(
        "turn/start",
        "message",
        turn(
            "source",
            json!([{"type":"text","text":"Find <original> text"}]),
        ),
    )
    .await;
    peer.until(|record| record["method"] == "turn/settled")
        .await;

    for (method, params, expected) in [
        (
            "thread/rename",
            json!({"threadId":"source","name":"Named session"}),
            "Named session",
        ),
        ("thread/list", json!({"cwd":state.path()}), "Named session"),
        (
            "thread/search",
            json!({"query":"<ORIGINAL>"}),
            "Find <original> text",
        ),
        #[cfg(filo_desktop_viewer)]
        (
            "thread/export",
            json!({"threadId":"source","format":"html"}),
            "Find &lt;original&gt; text",
        ),
        (
            "thread/export",
            json!({"sessionRef":reference,"format":"markdown"}),
            "Find <original> text",
        ),
        ("thread/usage", json!({"since":null}), "byDay"),
        (
            "thread/stats",
            json!({"threadId":"source"}),
            "estimatedInputTokens",
        ),
    ] {
        peer.send(method, method, params).await;
        let records = peer.until(|record| record["id"] == method).await;
        let reply = records.last().unwrap();
        assert!(reply.get("result").is_some(), "{reply}");
        assert!(reply["result"].to_string().contains(expected), "{reply}");
    }

    #[cfg(not(filo_desktop_viewer))]
    for target in [
        json!({"threadId":"source","format":"html"}),
        json!({"sessionRef":reference,"format":"html"}),
    ] {
        peer.send("thread/export", "html", target).await;
        let response = peer.until(|record| record["id"] == "html").await;
        assert!(
            response.last().unwrap()["error"]["message"]
                .as_str()
                .unwrap()
                .contains("HTML")
        );
    }

    peer.send("thread/delete", "locked", json!({"sessionRef":reference}))
        .await;
    assert!(peer.receive().await.get("error").is_some());

    peer.send("thread/forkPoints", "points", json!({"threadId":"source"}))
        .await;
    let item = peer.receive().await["result"][0]["id"].clone();
    peer.send(
        "thread/fork",
        "fork",
        json!({"threadId":"source","itemId":item,"newThreadId":"fork"}),
    )
    .await;
    let branch = peer.receive().await["result"]["sessionRef"].clone();
    assert!(branch.is_string());
    assert_ne!(branch, reference);
    peer.send(
        "thread/read",
        "read",
        json!({"sessionRef":branch,"includeItems":true}),
    )
    .await;
    let read = peer.receive().await;
    assert_eq!(read["result"]["items"].as_array().unwrap().len(), 1);
    assert_eq!(read["result"]["items"][0]["id"], item);

    peer.send(
        "thread/start",
        "seed",
        json!({
            "threadId":"seed","cwd":state.path(),"persist":false,
            "seed":{"fromThread":"source","upToItem":item,"mode":"full"}
        }),
    )
    .await;
    assert_eq!(peer.receive().await["result"]["threadId"], "seed");
    peer.send(
        "thread/export",
        "seed-export",
        json!({"threadId":"seed","format":"markdown"}),
    )
    .await;
    assert!(
        peer.receive().await["result"]
            .as_str()
            .unwrap()
            .contains("Find <original> text")
    );
    peer.finish().await;
}

#[tokio::test]
async fn desktop_branch_positions_keep_completed_tool_pairs_and_exclude_the_edited_message() {
    let data = tempfile::tempdir().unwrap();
    let sessions = data.path().join("sessions");
    let mut source = filo_session::Session::create(&sessions, data.path(), None).unwrap();
    source.append(vec![
        json!({"type":"message","id":"first","message":{"role":"user","content":"Same question"}}),
        json!({"type":"message","id":"reply","message":{"role":"assistant","stopReason":"toolUse",
            "content":[{"type":"text","text":"I will check both files."},
            {"type":"toolCall","id":"a","name":"read","arguments":{"path":"first.txt"}},
            {"type":"toolCall","id":"b","name":"read","arguments":{"path":"second.txt"}}]}}),
        json!({"type":"message","id":"first-result","message":{"role":"toolResult","toolCallId":"a","toolName":"read","content":[{"type":"text","text":"first data"}]}}),
        json!({"type":"message","id":"second-result","message":{"role":"toolResult","toolCallId":"b","toolName":"read","content":[{"type":"text","text":"second data"}]}}),
        json!({"type":"message","id":"second","message":{"role":"user","content":"Same question"}}),
        json!({"type":"message","id":"unfinished","message":{"role":"assistant","stopReason":"toolUse",
            "content":[{"type":"toolCall","id":"missing","name":"read","arguments":{"path":"third.txt"}}]}}),
    ]).unwrap();
    let reference = source.reference().to_owned();
    drop(source);

    let mut peer = Peer::with_sessions(None, &sessions).await;
    peer.send(
        "thread/read",
        "view",
        json!({"sessionRef":reference,"includeItems":true}),
    )
    .await;
    let snapshot = peer.receive().await;
    let results = &snapshot["result"]["items"];
    assert_eq!(results[2]["input"], json!({"path":"first.txt"}));
    assert_eq!(results[3]["input"], json!({"path":"second.txt"}));
    assert_eq!(results[2]["result"]["content"][0]["text"], "first data");
    peer.send(
        "thread/resume",
        "resume",
        json!({"threadId":"source","sessionRef":reference}),
    )
    .await;
    assert!(peer.receive().await.get("result").is_some());
    let expected = json!(["first", "reply", "first-result", "second-result"]);
    for (branch, position, item, ids) in [
        ("answer-branch", "at", "reply", expected.clone()),
        ("edit-second", "before", "second", expected),
        ("edit-first", "before", "first", json!([])),
    ] {
        peer.send(
            "thread/start",
            branch,
            json!({
                "threadId":branch,"cwd":data.path(),"name":branch,
                "seed":{"mode":"full","fromThread":"source","upToItem":item,"position":position},
            }),
        )
        .await;
        let opened = peer.receive().await;
        let branch_ref = opened["result"]["sessionRef"]
            .as_str()
            .expect("saved branch");
        assert_ne!(branch_ref, reference);
        let branch = filo_session::Journal::read(&sessions, branch_ref).unwrap();
        let copied = branch
            .active_path()
            .into_iter()
            .filter(|entry| entry["type"] == "message")
            .map(|entry| entry["id"].clone())
            .collect::<Vec<_>>();
        assert_eq!(json!(copied), ids);
        assert!(branch.header()["parentSession"].is_string());
    }
    peer.send(
        "thread/fork",
        "incomplete",
        json!({
            "threadId":"source","itemId":"unfinished","newThreadId":"incomplete","position":"at",
        }),
    )
    .await;
    assert!(
        peer.receive().await["error"]["message"]
            .as_str()
            .unwrap()
            .contains("工具结果")
    );
    let original = filo_session::Journal::read(&sessions, &reference).unwrap();
    assert_eq!(original.active_path().last().unwrap()["id"], "unfinished");
    peer.finish().await;
}

#[tokio::test]
async fn bulk_session_trash_validates_every_file_before_moving_any() {
    let data = tempfile::tempdir().unwrap();
    let root = data.path().join("sessions");
    let mut ready =
        filo_session::Session::create(&root, data.path(), Some("Ready".into())).unwrap();
    let mut busy = filo_session::Session::create(&root, data.path(), Some("Busy".into())).unwrap();
    ready.append(Vec::new()).unwrap();
    busy.append(Vec::new()).unwrap();
    let reference = ready.reference().to_owned();
    let ready_path = root.join(&reference);
    let original = std::fs::read(&ready_path).unwrap();
    drop(ready);

    let mut peer = Peer::with_sessions(None, &root).await;
    for other in [busy.reference(), "missing.jsonl"] {
        peer.send(
            "thread/delete",
            "batch",
            json!({"sessionRefs":[reference, other]}),
        )
        .await;
        let rejected = peer.receive().await;
        assert_eq!(rejected["error"]["code"], -32000);
        assert_eq!(std::fs::read(&ready_path).unwrap(), original);
    }
    assert!(root.join(busy.reference()).is_file());
    peer.finish().await;
}

#[cfg(unix)]
#[tokio::test]
async fn manual_shell_streams_survives_reopen_and_can_be_aborted() {
    let data = tempfile::tempdir().unwrap();
    let mut peer = Peer::with_sessions(None, &data.path().join("sessions")).await;
    peer.send(
        "thread/start",
        "source",
        json!({"threadId":"source","cwd":data.path()}),
    )
    .await;
    let reference = peer.receive().await["result"]["sessionRef"].clone();
    peer.send(
        "shell/run",
        "first",
        json!({
            "threadId":"source","command":"printf 'manual-line\\n'; exit 7",
        }),
    )
    .await;
    let events = peer.until(|record| record["id"] == "first").await;
    assert!(events.iter().any(|record| {
        record["method"] == "shell/output"
            && record["params"]["chunk"]
                .as_str()
                .unwrap()
                .contains("manual-line")
    }));
    assert_eq!(events.last().unwrap()["result"]["exitCode"], 7);

    peer.send("shell/run", "slow", json!({
        "threadId":"source","command":"printf 'local-only\\n'; sleep 30","excludeFromContext":true,
    })).await;
    peer.until(|record| record["method"] == "shell/output" || record["id"] == "slow")
        .await;
    peer.send("shell/abort", "cancel", json!({"threadId":"source"}))
        .await;
    let cancelled = peer
        .until(|record| record["id"] == "slow" || record["id"] == "cancel")
        .await;
    let mut result = cancelled.last().unwrap().clone();
    if result["id"] == "cancel" {
        result = peer
            .until(|record| record["id"] == "slow")
            .await
            .pop()
            .unwrap();
    } else {
        peer.until(|record| record["id"] == "cancel").await;
    }
    assert_eq!(result["result"]["cancelled"], true);
    assert_eq!(result["result"]["excludeFromContext"], true);
    peer.send("thread/close", "close", json!({"threadId":"source"}))
        .await;
    peer.receive().await;
    peer.send(
        "thread/read",
        "read",
        json!({"sessionRef":reference,"includeItems":true}),
    )
    .await;
    let read = peer.receive().await;
    let items = read["result"]["items"].as_array().unwrap();
    assert_eq!(items.len(), 2);
    assert_eq!(items[0]["kind"], "shell");
    assert_eq!(items[1]["cancelled"], true);
    assert!(items[1]["output"].as_str().unwrap().contains("local-only"));
    peer.send(
        "thread/export",
        "export",
        json!({"sessionRef":reference,"format":"markdown"}),
    )
    .await;
    let exported = peer.receive().await;
    assert!(
        exported["result"]
            .as_str()
            .unwrap()
            .contains("```console\n$ printf")
    );
    peer.finish().await;
}

#[cfg(unix)]
#[tokio::test]
async fn a_background_process_neither_holds_the_command_nor_dies_with_it() {
    let data = tempfile::tempdir().unwrap();
    let mut peer = Peer::with_sessions(None, &data.path().join("sessions")).await;
    peer.send(
        "thread/start",
        "source",
        json!({"threadId":"source","cwd":data.path()}),
    )
    .await;
    peer.receive().await;
    let mut run = async |id: &str, command: &str| {
        peer.send(
            "shell/run",
            id,
            json!({"threadId":"source","command":command}),
        )
        .await;
        peer.until(|record| record["id"] == id).await.pop().unwrap()["result"].clone()
    };

    // The process writes to the inherited pipe after the call returned, then leaves a file.
    let started = std::time::Instant::now();
    let result = run(
        "background",
        "(sleep 1.5; echo overdue; echo survived > marker) & echo started; exit 3",
    )
    .await;
    assert!(started.elapsed() < Duration::from_millis(1400));
    assert_eq!(result["exitCode"], 3);
    let output = result["output"].as_str().unwrap();
    assert!(output.starts_with("started\n"));
    assert!(output.contains("background process is still running"));
    assert!(!output.contains("overdue"));
    timeout(Duration::from_secs(5), async {
        while !data.path().join("marker").exists() {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap();

    // One that never stops printing cannot hold the call either.
    let result = run("chatty", "yes & echo $! > pid").await;
    let pid = std::fs::read_to_string(data.path().join("pid")).unwrap();
    assert_eq!(result["exitCode"], 0);
    run("cleanup", &format!("kill {pid}")).await;

    // Output still in the pipe when the shell exits is kept, and nothing is reported as running.
    let result = run("complete", "head -c 40000 /dev/zero | tr '\\0' x").await;
    assert_eq!(result["output"].as_str().unwrap().len(), 40000);
    peer.finish().await;
}

#[tokio::test]
async fn context_breakdown_uses_projected_messages_and_current_definitions() {
    let data = tempfile::tempdir().unwrap();
    let sessions = data.path().join("sessions");
    let mut session = filo_session::Session::create(&sessions, data.path(), None).unwrap();
    session.append(vec![
        json!({"type":"message","id":"setup","message":{"role":"system","content":"base",
            "sections":{"skills":"previous skills","project_context":"obsolete","role":"gone"},
            "toolsAdded":[{"name":"old"}]}}),
        json!({"type":"message","id":"update","message":{"role":"system","content":"",
            "sections":{"skills":null,"project_context":null,"role":null,
              "filo.context.skills":"five!","filo.context.project-map":"area"},
            "toolsRemoved":["old"],"toolsAdded":[{"name":"read"}]}}),
        json!({"type":"message","id":"u","message":{"role":"user","content":"😀ab"}}),
        json!({"type":"message","id":"a","message":{"role":"assistant","content":[
            {"type":"thinking","thinking":"plan"},{"type":"toolCall","id":"c","name":"read","arguments":{}}]}}),
        json!({"type":"message","id":"t","message":{"role":"toolResult","toolCallId":"c","toolName":"read",
            "content":[{"type":"text","text":"original result that should be dropped"}],"details":{"patch":"not context"}}}),
        json!({"type":"context_edit","id":"e","targetId":"t","replacement":{"content":[
            {"type":"text","text":"abcd"},{"type":"image","mimeType":"image/png","data":"eA=="}]}}),
        json!({"type":"message","id":"manual","message":{"role":"bashExecution","command":"ls","output":"ok"}}),
        json!({"type":"message","id":"excluded","message":{"role":"bashExecution","command":"ignored","output":"ignored","excludeFromContext":true}}),
    ]).unwrap();
    let reference = session.reference().to_owned();
    drop(session);
    let mut peer = Peer::with_sessions(None, &sessions).await;
    peer.send(
        "thread/read",
        "saved",
        json!({"sessionRef":reference,"includeItems":true}),
    )
    .await;
    let view = peer.receive().await;
    let stats = &view["result"]["stats"];
    assert_eq!(
        stats["context"]["composition"],
        json!({
          "messages":4,"results":1202,"tools":5,"system":1,"project":1,"skills":2
        })
    );
    assert!(!stats.to_string().contains("five!"));
    assert!(
        view["result"]["items"]
            .to_string()
            .contains("original result")
    );
    peer.send(
        "thread/read",
        "summary",
        json!({"sessionRef":reference,"includeItems":false}),
    )
    .await;
    assert!(peer.receive().await["result"].get("stats").is_none());
    peer.send(
        "thread/resume",
        "open",
        json!({"threadId":"ctx","sessionRef":reference}),
    )
    .await;
    assert!(peer.receive().await.get("result").is_some());
    peer.send("thread/stats", "active", json!({"threadId":"ctx"}))
        .await;
    let live = peer.receive().await;
    assert_eq!(
        stats["context"]["composition"],
        live["result"]["context"]["composition"]
    );
    assert_eq!(
        stats["context"]["estimatedInputTokens"],
        live["result"]["context"]["estimatedInputTokens"]
    );
    peer.finish().await;
}

#[tokio::test]
async fn session_exports_distinguish_shareable_transcript_from_offline_history() {
    let data = tempfile::tempdir().unwrap();
    let sessions = data.path().join("sessions");
    let mut session = filo_session::Session::create(&sessions, data.path(), None).unwrap();
    session
        .append(vec![
            json!({"type":"session_info","name":"Notes <demo>"}),
            json!({"type":"message","id":"start","message":{"role":"user","content":"  Hello  "}}),
            json!({"type":"message","message":{"role":"assistant","content":"alternate response"}}),
        ])
        .unwrap();
    session.append_at("start",vec![
        json!({"type":"custom_message","customType":"filo.hidden-input","display":false,"content":"private setup"}),
        json!({"type":"message","message":{"role":"assistant","content":[
            {"type":"thinking","thinking":"consider options","thinkingSignature":"private signature"},
            {"type":"text","text":"  Checking  "},
            {"type":"toolCall","name":"read","arguments":{"path":"notes.md\nignored line","unrelated":"private argument"}},
            {"type":"toolCall","name":"grep","arguments":{"pattern":"界".repeat(161)}}
        ]}}),
        json!({"type":"message","message":{"role":"toolResult","toolName":"read","content":[{"type":"text","text":"</pre><script>bad()</script> raw result"}],"details":{"headers":"private header"}}}),
        json!({"type":"message","message":{"role":"bashExecution","command":"echo demo","output":"```\n","excludeFromContext":true}}),
        json!({"type":"compaction","summary":"internal summary","firstKeptEntryId":"start"}),
        json!({"type":"message","message":{"role":"user","content":[{"type":"image","mimeType":"image/png","data":"YWJj"}]}}),
        json!({"type":"message","message":{"role":"assistant","content":[],"stopReason":"error","errorMessage":"offline"}}),
        json!({"type":"custom","customType":"filo.attachments","data":{"userId":"hub-user","parts":[
            {"index":1,"part":{"type":"image","displayOnly":true,"sourcePath":"private-source","mimeType":"image/jpeg","data":"aHVi"}},
            {"index":2,"part":{"type":"image","mimeType":"image/png","data":"private"}},
            {"index":3,"part":{"type":"text","displayOnly":true,"text":"private metadata"}}
        ]}}),
        json!({"type":"message","id":"hub-user","message":{"role":"user","content":[{"type":"text","text":"Before image"},{"type":"text","text":"After image"}]}}),
        json!({"type":"custom","customType":"filo.attachments","data":{"userId":"no-match","parts":[
            {"index":0,"part":{"type":"image","displayOnly":true,"mimeType":"image/png","data":"private"}}
        ]}}),
        json!({"type":"custom","customType":"filo.attachments","display":false,"data":{"userId":"visible","parts":[
            {"index":0,"part":{"type":"image","displayOnly":true,"mimeType":"image/png","data":"private"}}
        ]}}),
        json!({"type":"message","id":"visible","message":{"role":"user","content":"No attachment"}}),
        json!({"type":"label","targetId":"start","label":"Pinned <example>"})
    ]).unwrap();
    let reference = session.reference().to_owned();
    drop(session);
    let mut peer = Peer::with_sessions(None, &sessions).await;
    peer.send(
        "thread/export",
        "md",
        json!({"sessionRef":reference,"format":"markdown"}),
    )
    .await;
    let saved = peer.receive().await;
    let md = saved["result"].as_str().unwrap();
    for omitted in [
        "raw result",
        "private",
        "consider options",
        "ignored line",
        "internal summary",
        "alternate response",
        "YWJj",
    ] {
        assert!(!md.contains(omitted), "unexpected {omitted}");
    }
    assert!(
        md.contains("## User\n\nHello\n\n## Filo Agent\n\nChecking\n\n> Tool `read` · `notes.md`")
    );
    assert!(md.contains(&format!("> Tool `grep` · `{}`", "界".repeat(160))));
    assert!(md.contains("````console\n$ echo demo\n```\n````"));
    assert!(md.contains("---\n\n*Context compacted*\n\n## User\n\n(image)"));
    assert!(md.contains("> Request failed: offline"));
    peer.send(
        "thread/resume",
        "resume",
        json!({"threadId":"opened","sessionRef":reference}),
    )
    .await;
    assert!(peer.receive().await.get("result").is_some());
    peer.send(
        "thread/export",
        "zh",
        json!({"threadId":"opened","format":"markdown","locale":"zh-CN"}),
    )
    .await;
    let zh = peer.receive().await;
    let localized = zh["result"].as_str().unwrap();
    for expected in [
        "## 用户",
        "> 工具 `read`",
        "*上下文已压缩*",
        "（图片）",
        "> 请求失败：offline",
    ] {
        assert!(localized.contains(expected));
    }
    #[cfg(filo_desktop_viewer)]
    {
        peer.send(
            "thread/export",
            "html",
            json!({"threadId":"opened","format":"html","locale":"zh-CN"}),
        )
        .await;
        let page = peer.receive().await;
        let html = page["result"].as_str().unwrap();
        for expected in [
            "Notes &lt;demo&gt;",
            "&lt;script&gt;bad()&lt;/script&gt; raw result",
            "data:image/png;base64,YWJj",
            "consider options",
            "Pinned &lt;example&gt;",
            "alternate response",
            "会话树",
            "type=\"search\"",
        ] {
            assert!(html.contains(expected), "missing {expected}");
        }
        let picture = "data:image/jpeg;base64,aHVi";
        assert_eq!(html.matches(picture).count(), 1);
        let position = html.find(picture).unwrap();
        assert!(html.find("Before image").unwrap() < position);
        assert!(html.find("After image").unwrap() > position);
        assert!(!md.contains("aHVi"));
        for forbidden in ["<script>bad()", "private", "ignored line"] {
            assert!(!html.contains(forbidden));
        }
    }
    peer.finish().await;
}

#[tokio::test]
async fn offline_viewer_exports_display_metrics_and_only_visible_tool_fields() {
    let data = tempfile::tempdir().unwrap();
    let sessions = data.path().join("sessions");
    let mut session = filo_session::Session::create(&sessions, data.path(), None).unwrap();
    session.append(vec![
        json!({"type":"message","message":{"role":"user","content":"Preview changes"}}),
        json!({"type":"message","message":{"role":"assistant","provider":"local","model":"a\" <b>",
            "usage":{"input":200,"output":12,"cacheRead":150,"cacheWrite":4,"internal":"private usage",
                "cost":{"input":0.5,"output":0.25,"total":0.0,"billing":"private billing"}},
            "content":[{"type":"toolCall","id":"private identifier","name":"write",
                "arguments":{"path":"test.js","content":"const a = '<test>';","env":"private vars"}},
                {"type":"toolCall","name":"read","arguments":{"path":"file.rs","offset":3,"limit":5}}]}}),
        json!({"type":"message","message":{"role":"toolResult","toolName":"edit","details":
            {"patch":"@@ -1 +1 @@\n-before\n+after <tag>","transport":"private headers"},"content":[]}}),
        json!({"type":"message","message":{"role":"assistant","usage":{"cost":{"input":0.25,"output":0.5,"cacheRead":0.25,"cacheWrite":0.125}},"content":"done"}}),
        json!({"type":"message","message":{"role":"toolResult","toolName":"other","details":{"patch":"private unrelated patch"},"content":[]}}),
    ]).unwrap();
    let reference = session.reference().to_owned();
    drop(session);
    let mut peer = Peer::with_sessions(None, &sessions).await;
    for format in [
        #[cfg(filo_desktop_viewer)]
        "html",
        "markdown",
    ] {
        peer.send(
            "thread/export",
            format,
            json!({"sessionRef":reference,"format":format}),
        )
        .await;
        let response = peer.receive().await;
        let rendered = response["result"].as_str().unwrap();
        assert!(!rendered.contains("private"));
        if format == "html" {
            for expected in [
                r#"data-model="local/a&quot; &lt;b&gt;""#,
                r#"data-input="200""#,
                r#"data-read="150""#,
                r#"data-write="4""#,
                r#"data-output="12""#,
                r#"data-cost="0""#,
                r#"data-cost="1.125""#,
                "const a = '&lt;test&gt;';",
                "file.rs:3-7",
                "+after &lt;tag&gt;",
                "id=\"stats\"",
            ] {
                assert!(rendered.contains(expected), "missing {expected}");
            }
        } else {
            for omitted in ["const a", "before", "local/a", "file.rs:3-7"] {
                assert!(!rendered.contains(omitted));
            }
        }
    }
    peer.finish().await;
}

#[tokio::test]
async fn activity_tracks_distinct_saved_replies_even_when_the_original_moves_away() {
    let data = tempfile::tempdir().unwrap();
    let root = data.path().join("sessions");
    let mut session = filo_session::Session::create(&root, data.path(), None).unwrap();
    session.append(vec![
        json!({"type":"message","id":"user","message":{"role":"user","content":"first","usage":{"totalTokens":1000}}}),
        json!({"type":"message","id":"first","message":{"role":"assistant","timestamp":1709233200000_i64,"content":"old","usage":{"totalTokens":42,"input":7,"output":2}}}),
    ]).unwrap();
    let parent = root.join(session.reference());
    let mut peer = Peer::with_sessions(None, &root).await;
    let params = json!({"since":null,"includeActivity":true});
    peer.send("thread/usage", "original", params.clone()).await;
    let first = peer.receive().await;
    let days = first["result"]["localActivity"]
        .as_object()
        .expect("missing local calendar");
    assert_eq!(days.values().collect::<Vec<_>>(), vec![&json!(42)]);
    let mut fork = session.fork("first", true, data.path()).unwrap();
    fork.append(vec![
        json!({"type":"message","id":"second","message":{"role":"assistant","timestamp":1709233200000_i64,"usage":{"input":6,"output":3,"cacheRead":2,"cacheWrite":1}}}),
        json!({"type":"usage","usage":{"totalTokens":3}}),
    ]).unwrap();
    peer.send("thread/usage", "fork", params.clone()).await;
    let both = peer.receive().await;
    let day = days.keys().next().unwrap();
    assert_eq!(both["result"]["localActivity"][day], 54);
    assert_eq!(both["result"]["total"]["totalTokens"], 57);
    drop(session);
    std::fs::rename(parent, data.path().join("outside.jsonl")).unwrap();
    peer.send("thread/usage", "moved", params.clone()).await;
    let moved = peer.receive().await;
    assert_eq!(moved["result"]["localActivity"][day], 54);
    assert_eq!(moved["result"]["total"]["totalTokens"], 15);
    peer.send(
        "thread/usage",
        "since",
        json!({"since":1709233200001_i64,"includeActivity":true}),
    )
    .await;
    assert_eq!(peer.receive().await["result"]["localActivity"], json!({}));
    peer.send("thread/usage", "default", json!({"since":null}))
        .await;
    assert!(
        peer.receive().await["result"]
            .get("localActivity")
            .is_none()
    );
    drop(fork);
    peer.finish().await;
}
