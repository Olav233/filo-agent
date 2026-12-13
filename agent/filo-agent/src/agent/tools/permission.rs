use std::io;

use filo_llm::ToolCall;
use filo_protocol::{
    requests::{HostRequest, HostResult, ToolPermissionParams, ToolPermissionResult},
    types::ToolKind,
};

use super::{ToolRun, abort};
use crate::rpc::Connection;
use tokio::sync::watch;

pub(super) async fn ask(
    run: &ToolRun<'_>,
    call: &ToolCall,
    kind: ToolKind,
    paths: &[String],
) -> io::Result<Option<String>> {
    let request = HostRequest::ToolPermission(ToolPermissionParams {
        thread_id: run.turn.thread_id.clone(),
        tool_call_id: call.id.clone(),
        parent_tool_call_id: run.parent_tool_call_id.map(str::to_owned),
        tool: call.name.clone(),
        kind,
        input: call.arguments.clone(),
        paths: paths.to_vec(),
    });
    let HostResult::ToolPermission(decision) = call_host(
        run.connection,
        run.cancel.clone(),
        request,
        "tool/permission",
    )
    .await?
    else {
        return Err(io::Error::other(
            "Invalid tool permission reply from the core",
        ));
    };
    match decision {
        ToolPermissionResult::Allow { annotate } => Ok(annotate),
        ToolPermissionResult::Deny { reason } => {
            Err(io::Error::new(io::ErrorKind::PermissionDenied, reason))
        }
    }
}

pub(super) async fn call_host(
    connection: &Connection,
    mut signal: watch::Receiver<bool>,
    request: HostRequest,
    method: &str,
) -> io::Result<HostResult> {
    let mut pending = tokio::select! {
        biased;
        _ = abort::requested(&mut signal) => return Err(cancelled()),
        pending = connection.request(request) => pending?,
    };
    let response = tokio::select! {
        biased;
        _ = abort::requested(&mut signal) => {
            connection.cancel(pending.id()).await?;
            return Err(cancelled());
        },
        response = pending.response() => response,
    };
    let response =
        response.map_err(|_| io::Error::other("The core did not answer the host request"))?;
    response
        .body::<HostResult>(method)
        .map_err(|_| io::Error::other("Invalid host reply from the core"))
}

fn cancelled() -> io::Error {
    io::Error::new(io::ErrorKind::Interrupted, "Host request was cancelled")
}
