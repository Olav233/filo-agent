use std::{
    env,
    fs::OpenOptions,
    hash::{BuildHasher, RandomState},
    io::{self, BufWriter, Write},
    path::Path,
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
        mpsc::{self, SyncSender, TrySendError},
    },
    thread::{self, JoinHandle},
    time::{SystemTime, UNIX_EPOCH},
};

use filo_protocol::{
    Message,
    events::NotificationBody,
    requests::{Command, HostRequest},
    rpc::{Id, Parameters},
};
use serde::Serialize;
use serde_json::{Value, json};

const TRACE_CAPACITY: usize = 1024;

pub(super) struct Recording {
    recorder: Recorder,
    writer: JoinHandle<io::Result<()>>,
}

#[derive(Clone)]
pub struct Recorder {
    sender: SyncSender<Record>,
    dropped: Arc<AtomicUsize>,
    ids: Arc<RandomState>,
}

#[derive(Serialize)]
struct Record {
    time_ms: u64,
    direction: &'static str,
    kind: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    method: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    request: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    thread: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    turn: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    tool_call: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    parent_tool_call: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    code: Option<i64>,
}

impl Recording {
    pub(super) fn from_env() -> Option<Self> {
        if !cfg!(debug_assertions) {
            return None;
        }
        let path = env::var_os("FILO_RPC_TRACE")?;
        match Self::open(Path::new(&path)) {
            Ok(recording) => Some(recording),
            Err(error) => {
                eprintln!("Could not open the RPC trace ({:?})", error.kind());
                None
            }
        }
    }

    fn open(path: &Path) -> io::Result<Self> {
        let mut options = OpenOptions::new();
        options.create_new(true).write(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let file = options.open(path)?;
        let (sender, receiver) = mpsc::sync_channel(TRACE_CAPACITY);
        let dropped = Arc::new(AtomicUsize::new(0));
        let lost = dropped.clone();
        let writer = thread::Builder::new()
            .name("filo-rpc-trace".into())
            .spawn(move || {
                let mut file = BufWriter::new(file);
                for record in receiver {
                    serde_json::to_writer(&mut file, &record)?;
                    file.write_all(b"\n")?;
                }
                let count = lost.load(Ordering::Relaxed);
                if count > 0 {
                    serde_json::to_writer(
                        &mut file,
                        &json!({"kind":"trace_overflow","count":count}),
                    )?;
                    file.write_all(b"\n")?;
                }
                file.flush()
            })?;
        Ok(Self {
            recorder: Recorder {
                sender,
                dropped,
                ids: Arc::new(RandomState::new()),
            },
            writer,
        })
    }

    pub(super) fn recorder(&self) -> Recorder {
        self.recorder.clone()
    }

    pub(super) fn finish(self) {
        drop(self.recorder);
        if !matches!(self.writer.join(), Ok(Ok(()))) {
            eprintln!("RPC trace stopped before it could be saved");
        }
    }
}

impl Recorder {
    pub(super) fn message(&self, direction: &'static str, message: &Message) {
        // Record only allowlisted metadata. Values such as tokens, paths,
        // user text, tool inputs, and results never reach the trace file.
        let params = match message {
            Message::Request(request) => request.params.as_ref(),
            Message::Notification(notification) => notification.params.as_ref(),
            _ => None,
        };
        let (kind, method, id, code) = match message {
            Message::Request(request) => {
                let name = request.method.as_str();
                let known =
                    Command::METHODS.contains(&name) || HostRequest::METHODS.contains(&name);
                ("request", known.then_some(name), Some(&request.id), None)
            }
            Message::Notification(notification) => match notification.body() {
                Ok(NotificationBody::CancelRequest(cancel)) => {
                    self.record(
                        direction,
                        "notification",
                        Some("$/cancelRequest"),
                        Some(&cancel.id),
                        None,
                        params,
                    );
                    return;
                }
                Ok(_) => (
                    "notification",
                    Some(notification.method.as_str()),
                    None,
                    None,
                ),
                Err(_) => ("notification", None, None, None),
            },
            Message::Success(reply) => ("success", None, Some(&reply.id), None),
            Message::Error(reply) => ("error", None, Some(&reply.id), Some(reply.error.code)),
        };
        self.record(direction, kind, method, id, code, params);
    }

    pub(super) fn invalid(&self) {
        self.record("receive", "invalid", None, None, None, None);
    }

    fn record(
        &self,
        direction: &'static str,
        kind: &'static str,
        method: Option<&str>,
        id: Option<&Id>,
        code: Option<i64>,
        params: Option<&Parameters>,
    ) {
        let time_ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis();
        let label = |key| match params {
            Some(Parameters::Named(fields)) => fields
                .get(key)
                .and_then(Value::as_str)
                .map(|value| format!("{:016x}", self.ids.hash_one(value))),
            _ => None,
        };
        let record = Record {
            time_ms: u64::try_from(time_ms).unwrap_or(u64::MAX),
            direction,
            kind,
            method: method.map(str::to_owned),
            request: id.map(|id| format!("{:016x}", self.ids.hash_one(id))),
            thread: label("threadId"),
            turn: label("turnId"),
            tool_call: label("toolCallId"),
            parent_tool_call: label("parentToolCallId"),
            code,
        };
        if matches!(self.sender.try_send(record), Err(TrySendError::Full(_))) {
            self.dropped.fetch_add(1, Ordering::Relaxed);
        }
    }
}
