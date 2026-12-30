//! The bidirectional JSON-RPC connection over one record per line.

mod outbox;
mod pending;
mod trace;

use std::{
    collections::HashMap,
    future::Future,
    io,
    panic::{AssertUnwindSafe, catch_unwind},
    sync::Arc,
};

use filo_protocol::{
    Message,
    requests::{Command, InitializeResult, RequestBody},
    rpc::{ErrorResponse, Id, Request, RpcError, RpcVersion, SuccessResponse},
};
use serde_json::{Value, json};
use tokio::{
    io::{AsyncBufReadExt, AsyncRead, AsyncWrite, AsyncWriteExt, BufReader},
    sync::oneshot,
    task::JoinSet,
};

use outbox::Outbox;
use pending::Pending;
use trace::Recording;

pub use pending::{CallError, Connection, PendingRequest};
pub use trace::Recorder;

const OUTPUT_CAPACITY: usize = 128;
const MAX_ACTIVE_COMMANDS: usize = 64;

pub fn error(code: i64, message: &str) -> RpcError {
    RpcError {
        code,
        message: message.into(),
        data: None,
    }
}

fn reply(id: Id, result: Result<Value, RpcError>) -> Message {
    match result {
        Ok(result) => Message::Success(SuccessResponse {
            jsonrpc: RpcVersion::V2,
            id,
            result,
        }),
        Err(error) => Message::Error(ErrorResponse {
            jsonrpc: RpcVersion::V2,
            id,
            error,
        }),
    }
}

pub struct CommandReply {
    result: Result<Value, RpcError>,
    enqueued: Option<oneshot::Sender<()>>,
}

impl From<Result<Value, RpcError>> for CommandReply {
    fn from(result: Result<Value, RpcError>) -> Self {
        Self {
            result,
            enqueued: None,
        }
    }
}

impl CommandReply {
    pub(crate) fn with_receipt(result: Value, enqueued: oneshot::Sender<()>) -> Self {
        Self {
            result: Ok(result),
            enqueued: Some(enqueued),
        }
    }
}

pub fn run_stdio<F, Fut, R>(handler: F) -> io::Result<()>
where
    F: Fn(Command, Connection) -> Fut + Send + Sync + 'static,
    Fut: Future<Output = R> + Send + 'static,
    R: Into<CommandReply> + Send + 'static,
{
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()?;
    let recording = Recording::from_env();
    let recorder = recording.as_ref().map(Recording::recorder);
    let result = runtime.block_on(serve(
        tokio::io::stdin(),
        tokio::io::stdout(),
        recorder,
        handler,
    ));
    // A pending OS stdin read cannot be interrupted when stdout breaks.
    runtime.shutdown_background();
    if let Some(recording) = recording {
        recording.finish();
    }
    result
}

pub async fn serve<R, W, F, Fut, Reply>(
    input: R,
    output: W,
    recorder: Option<Recorder>,
    handler: F,
) -> io::Result<()>
where
    R: AsyncRead + Unpin,
    W: AsyncWrite + Unpin + Send + 'static,
    F: Fn(Command, Connection) -> Fut + Send + Sync + 'static,
    Fut: Future<Output = Reply> + Send + 'static,
    Reply: Into<CommandReply> + Send + 'static,
{
    let transport = Transport {
        outbox: Arc::new(Outbox::new(OUTPUT_CAPACITY)),
        pending: Arc::new(Pending::default()),
    };
    let writer = write_records(output, transport.outbox.clone(), recorder.clone());
    let reader = read_records(
        input,
        transport.outbox.clone(),
        transport.pending.clone(),
        recorder,
        Arc::new(handler),
    );
    tokio::pin!(writer);
    tokio::select! {
        result = reader => {
            transport.close();
            result.and(writer.await)
        }
        result = &mut writer => result,
    }
}

struct Transport {
    outbox: Arc<Outbox>,
    pending: Arc<Pending>,
}

impl Transport {
    fn close(&self) {
        self.pending.disconnect();
        self.outbox.close();
    }
}

impl Drop for Transport {
    fn drop(&mut self) {
        self.close();
    }
}

async fn write_records<W: AsyncWrite + Unpin>(
    mut output: W,
    outbox: Arc<Outbox>,
    recorder: Option<Recorder>,
) -> io::Result<()> {
    let result = async {
        while let Some(message) = outbox.receive().await {
            let mut bytes = serde_json::to_vec(&message)?;
            bytes.push(b'\n');
            if let Some(recorder) = &recorder {
                recorder.message("send", &message);
            }
            output.write_all(&bytes).await?;
            output.flush().await?;
        }
        Ok(())
    }
    .await;
    outbox.close();
    result
}

struct Incoming<F> {
    connection: Option<Connection>,
    handler: Arc<F>,
    commands: JoinSet<CommandReply>,
    active: HashMap<tokio::task::Id, Id>,
}

impl<F, Fut, R> Incoming<F>
where
    F: Fn(Command, Connection) -> Fut + Send + Sync + 'static,
    Fut: Future<Output = R> + Send + 'static,
    R: Into<CommandReply> + Send + 'static,
{
    fn command(
        &mut self,
        request: Request,
        outbox: &Arc<Outbox>,
        pending: &Arc<Pending>,
    ) -> Option<Message> {
        let id = request.id.clone();
        if self.connection.is_none() && request.method != "initialize" {
            return Some(reply(
                id,
                Err(error(-32600, "initialize must be the first request")),
            ));
        }
        if !Command::METHODS.contains(&request.method.as_str()) {
            return Some(reply(id, Err(error(-32601, "Method not found"))));
        }
        let Ok(RequestBody::Command(command)) = request.body() else {
            return Some(reply(id, Err(error(-32602, "Invalid params"))));
        };

        if let Command::Initialize(params) = command {
            if self.connection.is_some() {
                return Some(reply(id, Err(error(-32600, "Already initialized"))));
            }
            self.connection = Some(Connection::new(outbox.clone(), pending.clone(), params));
            let result = InitializeResult {
                agent: json!("filo-agent"),
                version: json!(env!("CARGO_PKG_VERSION")),
                capabilities: json!([]),
            };
            return Some(reply(
                id,
                serde_json::to_value(result).map_err(|_| error(-32603, "Internal error")),
            ));
        }

        if self.active.values().any(|active| *active == id) {
            return Some(reply(
                Id::Null,
                Err(error(-32600, "Duplicate active request id")),
            ));
        }
        if self.commands.len() == MAX_ACTIVE_COMMANDS {
            return Some(reply(id, Err(error(-32000, "Agent is busy"))));
        }
        let connection = self
            .connection
            .as_ref()
            .expect("handshake completed")
            .clone();
        // Submit synchronously while reading the wire so an actor sees commands
        // in arrival order. Await the result independently of the read loop.
        let Ok(work) = catch_unwind(AssertUnwindSafe(|| (self.handler)(command, connection)))
        else {
            return Some(reply(id, Err(error(-32603, "Internal error"))));
        };
        let task = self.commands.spawn(async move { work.await.into() });
        self.active.insert(task.id(), id);
        None
    }
}

async fn read_records<R, F, Fut, Reply>(
    input: R,
    outbox: Arc<Outbox>,
    pending: Arc<Pending>,
    recorder: Option<Recorder>,
    handler: Arc<F>,
) -> io::Result<()>
where
    R: AsyncRead + Unpin,
    F: Fn(Command, Connection) -> Fut + Send + Sync + 'static,
    Fut: Future<Output = Reply> + Send + 'static,
    Reply: Into<CommandReply> + Send + 'static,
{
    let mut input = BufReader::new(input);
    let mut frame = Vec::new();
    let mut incoming = Incoming {
        connection: None,
        handler,
        commands: JoinSet::new(),
        active: HashMap::new(),
    };

    loop {
        let mut receipt = None;
        let response = tokio::select! {
            length = input.read_until(b'\n', &mut frame) => {
                if length? == 0 && frame.is_empty() {
                    return Ok(());
                }
                let message = parse_frame(&frame, recorder.as_ref(), &pending);
                frame.clear();
                match message {
                    Ok(Message::Request(request)) => incoming.command(request, &outbox, &pending),
                    Ok(Message::Success(response)) => {
                        pending.resolve(&response.id.clone(), Ok(response));
                        None
                    }
                    Ok(Message::Error(response)) => {
                        pending.resolve(&response.id, Err(CallError::Remote(response.error)));
                        None
                    }
                    Ok(Message::Notification(_)) => None,
                    Err(response) => response,
                }
            }
            Some(completion) = incoming.commands.join_next_with_id(), if !incoming.commands.is_empty() => {
                let (task_id, result) = match completion {
                    Ok(completion) => completion,
                    Err(failure) => (failure.id(), Err(error(-32603, "Internal error")).into()),
                };
                receipt = result.enqueued;
                incoming.active.remove(&task_id).map(|id| reply(id, result.result))
            }
        };
        if let Some(response) = response {
            outbox.send(response).await?;
            if let Some(receipt) = receipt {
                let _ = receipt.send(());
            }
        }
    }
}

fn parse_frame(
    frame: &[u8],
    recorder: Option<&Recorder>,
    pending: &Pending,
) -> Result<Message, Option<Message>> {
    let raw: Value = serde_json::from_slice(frame).map_err(|_| {
        if let Some(recorder) = recorder {
            recorder.invalid();
        }
        Some(reply(Id::Null, Err(error(-32700, "Parse error"))))
    })?;
    let id = raw
        .get("id")
        .and_then(|id| serde_json::from_value(id.clone()).ok());
    let response_like =
        raw.get("method").is_none() && (raw.get("result").is_some() || raw.get("error").is_some());
    let notification_like =
        raw.get("method").is_some_and(Value::is_string) && raw.get("id").is_none();
    match serde_json::from_value(raw) {
        Ok(message) => {
            if let Some(recorder) = recorder {
                recorder.message("receive", &message);
            }
            Ok(message)
        }
        Err(_) => {
            if let Some(recorder) = recorder {
                recorder.invalid();
            }
            if response_like {
                if let Some(id) = id {
                    pending.resolve(&id, Err(CallError::InvalidReply));
                }
                return Err(None);
            }
            if notification_like {
                return Err(None);
            }
            Err(Some(reply(
                id.unwrap_or(Id::Null),
                Err(error(-32600, "Invalid Request")),
            )))
        }
    }
}
