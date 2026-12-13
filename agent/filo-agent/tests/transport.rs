use std::io::{BufRead, BufReader, Write};
use std::process::{Command as Process, Stdio};
use std::sync::mpsc;
use std::time::Duration;

use serde_json::{Value, json};
use tokio::{
    io::{
        AsyncBufRead, AsyncBufReadExt, AsyncWrite, AsyncWriteExt, BufReader as AsyncReader, Lines,
        duplex, split,
    },
    time::timeout,
};

async fn send(output: &mut (impl AsyncWrite + Unpin), value: Value) {
    output
        .write_all(format!("{value}\n").as_bytes())
        .await
        .unwrap();
}

async fn receive(input: &mut Lines<impl AsyncBufRead + Unpin>) -> Value {
    let line = timeout(Duration::from_secs(5), input.next_line())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    serde_json::from_str(&line).unwrap()
}

#[test]
fn binary_recovers_from_invalid_records_and_initializes_without_version_check() {
    let mut child = Process::new(env!("CARGO_BIN_EXE_filo-agent"))
        .env_remove("FILO_RPC_TRACE")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let mut input = child.stdin.take().unwrap();
    let output = BufReader::new(child.stdout.take().unwrap());
    let (sender, receiver) = mpsc::channel();
    let reader = std::thread::spawn(move || {
        for line in output.lines() {
            if sender.send(line).is_err() {
                break;
            }
        }
    });

    let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let mut exchange = |line: &str| -> Value {
            writeln!(input, "{line}").unwrap();
            input.flush().unwrap();
            serde_json::from_str(
                &receiver
                    .recv_timeout(Duration::from_secs(5))
                    .unwrap()
                    .unwrap(),
            )
            .unwrap()
        };
        let invalid = exchange("{broken");
        assert_eq!(invalid["error"]["code"], -32700);
        assert!(invalid["id"].is_null());
        let before_init =
            exchange(r#"{"jsonrpc":"2.0","id":"early","method":"model/list","params":{}}"#);
        assert_eq!(before_init["id"], "early");
        assert_eq!(before_init["error"]["code"], -32600);
        let ready = exchange(
            r#"{"jsonrpc":"2.0","id":"hello","method":"initialize","params":{"protocolVersion":"a-future-value","client":{"name":"test"},"dataDir":"/tmp/filo-test/data","sessionsDir":"/tmp/filo-test/sessions"}}"#,
        );
        assert_eq!(ready["id"], "hello");
        assert_eq!(ready["result"]["agent"], "filo-agent");
        let unknown =
            exchange(r#"{"jsonrpc":"2.0","id":8,"method":"example/unknown","params":{}}"#);
        assert_eq!(unknown["id"], 8);
        assert_eq!(unknown["error"]["code"], -32601);
        let invalid_params =
            exchange(r#"{"jsonrpc":"2.0","id":9,"method":"turn/start","params":{}}"#);
        assert_eq!(invalid_params["id"], 9);
        assert_eq!(invalid_params["error"]["code"], -32602);
    }));
    drop(input);
    if result.is_err() {
        let _ = child.kill();
    }
    assert!(child.wait().unwrap().success() || result.is_err());
    reader.join().unwrap();
    if let Err(panic) = result {
        std::panic::resume_unwind(panic);
    }
}

#[tokio::test]
async fn cancellation_releases_waiter_and_late_reply_does_not_complete_another_call() {
    use filo_agent::rpc::{CallError, serve};
    use filo_protocol::requests::{Command, HostRequest, ToolPermissionParams};
    use filo_protocol::types::ToolKind;
    let (server, core) = duplex(8192);
    let (server_input, server_output) = split(server);
    let (input, mut output) = split(core);
    let mut lines = AsyncReader::new(input).lines();
    let task = tokio::spawn(serve(
        server_input,
        server_output,
        None,
        |command, connection| async move {
            match command {
                Command::ThreadCompact(_) => {
                    let body = || {
                        HostRequest::ToolPermission(ToolPermissionParams {
                            thread_id: "t".into(),
                            tool_call_id: "example".into(),
                            parent_tool_call_id: None,
                            tool: "edit".into(),
                            kind: ToolKind::Write,
                            input: Default::default(),
                            paths: vec!["/example/README.md".into()],
                        })
                    };
                    let first = connection.request(body()).await.unwrap();
                    let second = connection.request(body()).await.unwrap();
                    assert!(connection.cancel(first.id()).await.unwrap());
                    assert!(matches!(first.wait().await, Err(CallError::Cancelled)));
                    Ok(second.wait().await.unwrap().result)
                }
                _ => Ok(Value::Null),
            }
        },
    ));

    send(&mut output, json!({"jsonrpc":"2.0","id":"setup","method":"initialize","params":{"protocolVersion":99,"client":{},"dataDir":"/tmp/filo-test/data","sessionsDir":"/tmp/filo-test/sessions"}})).await;
    assert_eq!(receive(&mut lines).await["id"], "setup");
    send(
        &mut output,
        json!({"jsonrpc":"2.0","id":"work","method":"thread/compact","params":{"threadId":"t"}}),
    )
    .await;
    let first = receive(&mut lines).await;
    let second = receive(&mut lines).await;
    assert_eq!(first["method"], "tool/permission");
    assert_eq!(second["method"], "tool/permission");
    assert_ne!(first["id"], second["id"]);
    let cancellation = receive(&mut lines).await;
    assert_eq!(cancellation["method"], "$/cancelRequest");
    assert_eq!(cancellation["params"]["id"], first["id"]);
    send(
        &mut output,
        json!({"jsonrpc":"2.0","id":first["id"],"result":{"decision":"deny","reason":"late"}}),
    )
    .await;
    send(
        &mut output,
        json!({"jsonrpc":"2.0","id":"parallel","method":"model/list","params":{}}),
    )
    .await;
    assert_eq!(receive(&mut lines).await["id"], "parallel");
    send(
        &mut output,
        json!({"jsonrpc":"2.0","id":second["id"],"result":{"decision":"allow"}}),
    )
    .await;
    assert_eq!(
        receive(&mut lines).await,
        json!({"jsonrpc":"2.0","id":"work","result":{"decision":"allow"}})
    );
    output.shutdown().await.unwrap();
    timeout(Duration::from_secs(5), task)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
}

#[tokio::test]
async fn saturated_command_handlers_return_an_error_for_the_next_request() {
    let (server, core) = duplex(8192);
    let (server_input, server_output) = split(server);
    let (input, mut output) = split(core);
    let mut lines = AsyncReader::new(input).lines();
    let task = tokio::spawn(filo_agent::rpc::serve(
        server_input,
        server_output,
        None,
        |_, _| std::future::pending::<Result<Value, filo_protocol::rpc::RpcError>>(),
    ));
    send(&mut output, json!({"jsonrpc":"2.0","id":"init","method":"initialize","params":{
        "protocolVersion":1,"client":{},"dataDir":"/tmp/filo-test/data","sessionsDir":"/tmp/filo-test/sessions"
    }})).await;
    assert_eq!(receive(&mut lines).await["id"], "init");
    for id in 0..=64 {
        send(
            &mut output,
            json!({"jsonrpc":"2.0","id":id,"method":"model/list","params":{}}),
        )
        .await;
    }
    let busy = receive(&mut lines).await;
    assert_eq!(busy["id"], 64);
    assert_eq!(busy["error"]["code"], -32000);
    output.shutdown().await.unwrap();
    timeout(Duration::from_secs(5), task)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
}
