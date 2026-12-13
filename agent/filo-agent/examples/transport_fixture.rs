//! A fake agent for exercising host request cancellation with a fake core.

use std::sync::Arc;

use filo_agent::rpc::{CallError, error, run_stdio};
use filo_protocol::{
    requests::{Command, HostRequest, ToolPermissionParams},
    types::ToolKind,
};
use serde_json::{Value, json};
use tokio::sync::Mutex;

fn main() -> std::io::Result<()> {
    let active: Arc<Mutex<Option<u64>>> = Arc::default();
    run_stdio(move |command, connection| {
        let active = active.clone();
        async move {
            match command {
                Command::ThreadCompact(params) => {
                    // This command is a test driver for an outstanding host call.
                    let mut current = active.lock().await;
                    if current.is_some() {
                        return Err(error(-32000, "Fixture already has a pending call"));
                    }
                    let request = HostRequest::ToolPermission(ToolPermissionParams {
                        thread_id: params.thread_id,
                        tool_call_id: "fixture-call".into(),
                        parent_tool_call_id: None,
                        tool: "edit".into(),
                        kind: ToolKind::Write,
                        input: Default::default(),
                        paths: vec!["/fixture/README.md".into()],
                    });
                    let pending = connection
                        .request(request)
                        .await
                        .map_err(|_| error(-32603, "Could not send the fixture call"))?;
                    *current = Some(pending.id());
                    drop(current);
                    let outcome = pending.wait().await;
                    *active.lock().await = None;
                    match outcome {
                        Ok(reply) => Ok(reply.result),
                        Err(CallError::Cancelled) => Ok(json!({"cancelled":true})),
                        Err(_) => Err(error(-32603, "Fixture call failed")),
                    }
                }
                Command::TurnAbort(_) => {
                    let id = *active.lock().await;
                    if let Some(id) = id {
                        connection
                            .cancel(id)
                            .await
                            .map_err(|_| error(-32603, "Could not send the cancellation"))?;
                    }
                    Ok(Value::Null)
                }
                Command::ModelList(_) => Ok(json!([])),
                _ => Err(error(-32601, "Method not found")),
            }
        }
    })
}
