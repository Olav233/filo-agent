//! A transport-only supervisor for the desktop core.

use std::{
    collections::HashMap,
    io::{self, BufRead, BufReader, Write},
    path::PathBuf,
    process::{Child, ChildStdin, Command, Stdio},
    sync::{
        Arc, Mutex,
        atomic::{AtomicU64, Ordering},
        mpsc::{self, Receiver, Sender},
    },
    thread::{self, JoinHandle},
    time::{Duration, Instant},
};

use serde_json::{Value, json};

const REQUEST_TIMEOUT: Duration = Duration::from_secs(15);
const STEP: Duration = Duration::from_millis(30);
type Reply = Result<Value, Value>;
type Emit = Arc<dyn Fn(Value) + Send + Sync>;

#[derive(Clone)]
pub(crate) struct CorePaths {
    pub core: PathBuf,
    pub agent: PathBuf,
    pub core_data: PathBuf,
    pub sessions: PathBuf,
    pub providers: Option<Value>,
    pub runtime: Option<Value>,
    pub tools: Option<Value>,
}

pub(crate) struct CoreProcess {
    send: Sender<Message>,
    next_id: AtomicU64,
    worker: Mutex<Option<JoinHandle<()>>>,
}

enum Message {
    Request(u64, String, Value, Sender<Reply>),
    Abandon(u64),
    Wire(u64, Value),
    Stop,
    #[cfg(test)]
    Kill,
}

struct Running {
    child: Child,
    input: Option<ChildStdin>,
    generation: u64,
}

impl CoreProcess {
    pub(crate) fn start(paths: CorePaths, emit: Emit) -> io::Result<Arc<Self>> {
        for path in [&paths.core, &paths.agent, &paths.core_data, &paths.sessions] {
            if !path.is_absolute() {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidInput,
                    "Expected absolute core paths",
                ));
            }
        }
        let (send, receive) = mpsc::channel();
        let relay = send.clone();
        let worker = thread::Builder::new()
            .name("filo-core-supervisor".into())
            .spawn(move || supervise(paths, emit, receive, relay))?;
        Ok(Arc::new(Self {
            send,
            next_id: AtomicU64::new(1),
            worker: Mutex::new(Some(worker)),
        }))
    }

    pub(crate) fn request(&self, method: String, params: Value) -> Reply {
        self.request_with_timeout(method, params, REQUEST_TIMEOUT)
    }

    pub(crate) fn request_with_timeout(
        &self,
        method: String,
        params: Value,
        timeout: Duration,
    ) -> Reply {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let (send, receive) = mpsc::channel();
        self.send
            .send(Message::Request(id, method, params, send))
            .map_err(|_| unavailable())?;
        match receive.recv_timeout(timeout) {
            Ok(value) => value,
            Err(_) => {
                let _ = self.send.send(Message::Abandon(id));
                Err(unavailable())
            }
        }
    }

    pub(crate) fn stop(&self) {
        let _ = self.send.send(Message::Stop);
        if let Some(worker) = self.worker.lock().unwrap().take() {
            let _ = worker.join();
        }
    }
}

impl Drop for CoreProcess {
    fn drop(&mut self) {
        self.stop();
    }
}

impl Running {
    fn write(&mut self, value: &Value) -> io::Result<()> {
        let input = self
            .input
            .as_mut()
            .ok_or_else(|| io::Error::other("Core input closed"))?;
        serde_json::to_writer(&mut *input, value)?;
        input.write_all(b"\n")?;
        input.flush()
    }

    fn stop(mut self) {
        self.input.take();
        let deadline = Instant::now() + Duration::from_secs(4);
        while Instant::now() < deadline {
            match self.child.try_wait() {
                Ok(Some(_)) => return,
                Ok(None) => thread::sleep(STEP),
                Err(_) => break,
            }
        }
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

fn launch(paths: &CorePaths, generation: u64, relay: &Sender<Message>) -> io::Result<Running> {
    let core = paths.core.canonicalize()?;
    let agent = paths.agent.canonicalize()?;
    let mut command = Command::new(core);
    command
        .args([
            agent.as_os_str(),
            paths.core_data.as_os_str(),
            paths.sessions.as_os_str(),
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000); // CREATE_NO_WINDOW
    }
    let mut child = command.spawn()?;
    let output = child.stdout.take().expect("core stdout pipe");
    let input = child.stdin.take();
    let relay = relay.clone();
    let reader = thread::Builder::new()
        .name("filo-core-output".into())
        .spawn(move || {
            for line in BufReader::new(output).lines().map_while(Result::ok) {
                if let Ok(value) = serde_json::from_str(&line)
                    && relay.send(Message::Wire(generation, value)).is_err()
                {
                    break;
                }
            }
        });
    if let Err(error) = reader {
        let _ = child.kill();
        let _ = child.wait();
        return Err(error);
    }
    let mut running = Running {
        child,
        input,
        generation,
    };
    if let Some(tools) = &paths.tools && let Err(error) = running.write(&json!({
        "jsonrpc":"2.0","id":"initial-desktop-tools","method":"host/tools/configure","params":tools,
    })) {
        running.stop();
        return Err(error);
    }
    if let Some(providers) = &paths.providers
        && let Err(error) = running.write(&json!({
            "jsonrpc":"2.0","id":"initial-provider-catalog","method":"host/providers/set","params":providers,
        }))
    {
        running.stop();
        return Err(error);
    }
    if let Some(runtime) = &paths.runtime && let Err(error) = running.write(&json!({
        "jsonrpc":"2.0","id":"initial-runtime","method":"host/runtime/configure","params":runtime,
    })) {
        running.stop();
        return Err(error);
    }
    Ok(running)
}

fn unavailable() -> Value {
    json!({"code":-32001,"message":"Filo core is unavailable"})
}

fn supervise(mut paths: CorePaths, emit: Emit, receive: Receiver<Message>, relay: Sender<Message>) {
    let mut running = None::<Running>;
    let mut generation = 0;
    let mut retry = Instant::now();
    let mut backoff = Duration::from_millis(100);
    let mut pending = HashMap::<u64, (Sender<Reply>, Option<Value>)>::new();
    loop {
        if running
            .as_mut()
            .is_some_and(|active| !matches!(active.child.try_wait(), Ok(None)))
        {
            if let Some(active) = running.take() {
                active.stop();
            }
            for (_, (reply, _)) in pending.drain() {
                let _ = reply.send(Err(unavailable()));
            }
            emit(
                json!({"jsonrpc":"2.0","method":"ui/core/status","params":{"state":"restarting"}}),
            );
            retry = Instant::now() + backoff;
        }
        if running.is_none() && Instant::now() >= retry {
            generation += 1;
            match launch(&paths, generation, &relay) {
                Ok(active) => {
                    emit(
                        json!({"jsonrpc":"2.0","method":"ui/core/status","params":{"state":"started","pid":active.child.id()}}),
                    );
                    running = Some(active);
                    backoff = Duration::from_millis(100);
                }
                Err(_) => {
                    retry = Instant::now() + backoff;
                    backoff = (backoff * 2).min(Duration::from_secs(2));
                }
            }
        }
        match receive.recv_timeout(STEP) {
            Ok(Message::Request(id, method, params, reply)) => {
                let runtime = (method == "host/runtime/configure").then(|| params.clone());
                let frame = json!({"jsonrpc":"2.0","id":id,"method":method,"params":params});
                if running
                    .as_mut()
                    .is_some_and(|active| active.write(&frame).is_ok())
                {
                    pending.insert(id, (reply, runtime));
                } else {
                    let _ = reply.send(Err(unavailable()));
                }
            }
            Ok(Message::Wire(source, value)) => {
                if !running
                    .as_ref()
                    .is_some_and(|active| active.generation == source)
                    || value["jsonrpc"] != "2.0"
                {
                    continue;
                }
                if value.get("method").is_some() {
                    emit(value);
                } else if let Some(id) = value["id"].as_u64()
                    && let Some((reply, runtime)) = pending.remove(&id)
                {
                    let value = value
                        .get("result")
                        .cloned()
                        .ok_or_else(|| value["error"].clone());
                    if value.is_ok()
                        && let Some(runtime) = runtime
                    {
                        paths.runtime = Some(runtime);
                    }
                    let _ = reply.send(value);
                }
            }
            Ok(Message::Abandon(id)) => {
                pending.remove(&id);
            }
            Ok(Message::Stop) | Err(mpsc::RecvTimeoutError::Disconnected) => break,
            Err(mpsc::RecvTimeoutError::Timeout) => (),
            #[cfg(test)]
            Ok(Message::Kill) => {
                if let Some(active) = &mut running {
                    let _ = active.child.kill();
                }
            }
        }
    }
    if let Some(active) = running {
        active.stop();
    }
    for (_, (reply, _)) in pending {
        let _ = reply.send(Err(unavailable()));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn core_process_restarts_and_serves_requests() -> io::Result<()> {
        let (Some(core), Some(agent)) = (
            std::env::var_os("FILO_TEST_CORE"),
            std::env::var_os("FILO_TEST_AGENT"),
        ) else {
            return Ok(());
        };
        let dir = tempfile::tempdir()?;
        let (send, receive) = mpsc::channel();
        let bridge = CoreProcess::start(
            CorePaths {
                core: core.into(),
                agent: agent.into(),
                core_data: dir.path().join("core"),
                sessions: dir.path().join("sessions"),
                providers: None,
                runtime: None,
                tools: None,
            },
            Arc::new(move |event| {
                let _ = send.send(event);
            }),
        )?;
        let status = || loop {
            let event = receive
                .recv_timeout(Duration::from_secs(6))
                .expect("core status");
            if event["method"] == "ui/core/status" && event["params"]["state"] == "started" {
                break event["params"]["pid"].as_u64().unwrap();
            }
        };
        let first = status();
        let call = |method: &str, params| bridge.request(method.into(), params).unwrap();
        let model = json!({"provider":"fixture","id":"sample"});
        let project = dir.path().canonicalize()?;
        call(
            "host/runtime/configure",
            json!({
                "providers":[{"id":"fixture","api":"openai-completions","baseUrl":"http://127.0.0.1:1",
                    "token":"fixture","headers":{},"models":[{"id":"sample","name":"Sample","contextWindow":16000,
                        "maxTokens":1024,"input":["text"],"cost":{},"thinkingLevelMap":{}}]}],
                "dispatch":{"hub":{"cwd":project,"model":model},"leadModel":model,"workerModel":model,
                    "projects":[{"id":"sample","name":"Sample","cwd":project}]}
            }),
        );
        let opened = call(
            "ui/thread/start",
            json!({
                "threadId":"survivor","cwd":dir.path().canonicalize()?
            }),
        );
        call("ui/thread/open", json!({"threadId":"survivor"}));
        call(
            "ui/turn/start",
            json!({
                "threadId":"survivor","input":[{"type":"text","text":"Unfinished reply. ".repeat(128)}],
                "context":{"sections":{}}
            }),
        );
        loop {
            let event = receive
                .recv_timeout(Duration::from_secs(6))
                .expect("saved input");
            if event["method"] == "item/completed" && event["params"]["item"]["kind"] == "user" {
                break;
            }
        }
        let running = call("ui/subscribe", json!({}));
        assert_eq!(running["threads"][0]["status"], "running");
        bridge.send.send(Message::Kill).unwrap();
        let second = status();
        assert_ne!(first, second);
        assert_eq!(
            call("ui/model/list", json!({"wait":false}))[0]["id"],
            "sample"
        );
        assert_eq!(
            call(
                "ui/thread/start",
                json!({"threadId":"hub-after-restart","role":"hub"})
            )["model"],
            model
        );
        let recovered = call("ui/subscribe", json!({}));
        assert_eq!(recovered["threads"][0]["status"], "interrupted");
        assert_eq!(recovered["threads"][0]["sessionRef"], opened["sessionRef"]);
        let saved = call(
            "ui/session/read",
            json!({
                "sessionRef":opened["sessionRef"],"includeItems":true
            }),
        );
        assert!(
            saved["items"]
                .as_array()
                .unwrap()
                .iter()
                .any(|item| item["kind"] == "user")
        );
        bridge.stop();
        Ok(())
    }
}
