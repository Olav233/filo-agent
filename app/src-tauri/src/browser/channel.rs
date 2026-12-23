use super::*;
use serde_json::{Value, json};
use std::{io, process::Command, sync::Mutex as StdMutex};
use subtle::ConstantTimeEq;
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader};

const LIMIT: u64 = 1024 * 1024;
struct Listener {
    address: String,
    _dir: Option<tempfile::TempDir>,
}
static LISTENER: StdMutex<Option<Listener>> = StdMutex::new(None);
static CORE_TOKEN: StdMutex<Option<String>> = StdMutex::new(None);
struct Client {
    owner: String,
    token: String,
    generation: String,
    cancel: watch::Sender<()>,
}
static CLIENTS: LazyLock<StdMutex<Vec<Client>>> = LazyLock::new(|| StdMutex::new(Vec::new()));
pub struct Lease(String);
impl Drop for Lease {
    fn drop(&mut self) {
        let id = self.0.clone();
        CLIENTS.lock().unwrap().retain(|c| c.generation != id);
        tauri::async_runtime::spawn(async move {
            if let Some(s) = SESSION.lock().await.as_mut() {
                s.owners.release(&id)
            }
        });
    }
}
pub fn attach(app: &AppHandle, id: &str, cmd: &mut Command) -> Res<Lease> {
    attach_at(Paths::new(app)?, id, cmd)
}
pub fn core_endpoint(app: &AppHandle) -> Res<(String, String)> {
    let paths = Paths::new(app)?;
    let mut listener = LISTENER.lock().map_err(err)?;
    let mut credential = CORE_TOKEN.lock().map_err(err)?;
    if listener.is_none() {
        *listener = Some(listen(paths)?);
    }
    if credential.is_none() {
        let mut bytes = [0; 32];
        getrandom::fill(&mut bytes).map_err(err)?;
        *credential = Some(bytes.iter().map(|b| format!("{b:02x}")).collect());
    }
    Ok((
        listener.as_ref().unwrap().address.clone(),
        credential.as_ref().unwrap().clone(),
    ))
}
fn attach_at(paths: Paths, id: &str, cmd: &mut Command) -> Res<Lease> {
    let mut slot = LISTENER.lock().map_err(err)?;
    if slot.is_none() {
        *slot = Some(listen(paths.clone())?);
    }
    let setting = paths.flag();
    let mut bytes = [0; 32];
    getrandom::fill(&mut bytes).map_err(err)?;
    let token: String = bytes.iter().map(|b| format!("{b:02x}")).collect();
    let generation = uuid::Uuid::new_v4().to_string();
    cmd.env("FILO_BROWSER_SETTING", setting)
        .env("FILO_BROWSER_HOST", std::env::current_exe().map_err(err)?)
        .env("FILO_BROWSER_OWNER", id)
        .env("FILO_BROWSER_SOCKET", &slot.as_ref().unwrap().address)
        .env("FILO_BROWSER_TOKEN", &token);
    CLIENTS.lock().unwrap().push(Client {
        owner: id.into(),
        token,
        generation: generation.clone(),
        cancel: watch::channel(()).0,
    });
    Ok(Lease(generation))
}
#[cfg(unix)]
fn listen(paths: Paths) -> Res<Listener> {
    use std::os::unix::fs::PermissionsExt;
    let dir = tempfile::Builder::new()
        .prefix("filo-browser-")
        .permissions(std::fs::Permissions::from_mode(0o700))
        .tempdir_in("/tmp")
        .map_err(err)?;
    let path = dir.path().join("browser.sock");
    let socket = std::os::unix::net::UnixListener::bind(&path).map_err(err)?;
    socket.set_nonblocking(true).map_err(err)?;
    tauri::async_runtime::spawn(async move {
        let Ok(listener) = tokio::net::UnixListener::from_std(socket) else {
            return;
        };
        while let Ok((s, _)) = listener.accept().await {
            tauri::async_runtime::spawn(serve(s, paths.clone()));
        }
    });
    Ok(Listener {
        address: path.to_string_lossy().into_owned(),
        _dir: Some(dir),
    })
}
#[cfg(windows)]
fn listen(paths: Paths) -> Res<Listener> {
    use tokio::net::windows::named_pipe::ServerOptions;
    let address = format!(r"\\.\pipe\filo-browser-{}", uuid::Uuid::new_v4());
    let path = address.clone();
    let mut pipe = {
        let handle = tauri::async_runtime::handle();
        let _guard = handle.inner().enter();
        ServerOptions::new()
            .first_pipe_instance(true)
            .reject_remote_clients(true)
            .create(&path)
    }
    .map_err(err)?;
    tauri::async_runtime::spawn(async move {
        loop {
            if pipe.connect().await.is_err() {
                break;
            }
            let Ok(next) = ServerOptions::new()
                .reject_remote_clients(true)
                .create(&path)
            else {
                break;
            };
            tauri::async_runtime::spawn(serve(pipe, paths.clone()));
            pipe = next;
        }
    });
    Ok(Listener {
        address,
        _dir: None,
    })
}
async fn request(stream: &mut (impl tokio::io::AsyncBufRead + Unpin)) -> Option<Value> {
    let mut buf = Vec::new();
    stream
        .take(LIMIT + 1)
        .read_until(b'\n', &mut buf)
        .await
        .ok()?;
    if buf.len() as u64 > LIMIT || buf.last() != Some(&b'\n') {
        return None;
    }
    serde_json::from_slice(&buf).ok()
}
async fn serve<S: AsyncRead + AsyncWrite + Unpin>(socket: S, paths: Paths) -> io::Result<()> {
    let mut socket = BufReader::new(socket);
    let Ok(Some(req)) = timeout(Duration::from_secs(5), request(&mut socket)).await else {
        return Ok(());
    };
    let Some(token) = req["token"].as_str() else {
        return Ok(());
    };
    if req["connect"] == "core" {
        let authorized = CORE_TOKEN
            .lock()
            .unwrap()
            .as_ref()
            .is_some_and(|expected| bool::from(expected.as_bytes().ct_eq(token.as_bytes())));
        if authorized {
            return serve_core(socket, paths).await;
        }
        return Ok(());
    }
    let Some((owner, mut retired)) = CLIENTS
        .lock()
        .unwrap()
        .iter()
        .find(|c| bool::from(c.token.as_bytes().ct_eq(token.as_bytes())) && req["owner"] == c.owner)
        .map(|c| (c.generation.clone(), c.cancel.subscribe()))
    else {
        return Ok(());
    };
    let mut cancel = CANCEL.subscribe();
    let result = tokio::select! {
        biased;
        _=retired.changed()=>Err("会话已结束".into()),
        _=cancel.changed()=>Err("浏览器操控已关闭".into()),
        r=async{
            let mut slot=SESSION.lock().await;
            if !paths.flag().exists(){return Err("浏览器操控已关闭".into());}
            if !CLIENTS.lock().unwrap().iter().any(|c|c.generation==owner){return Err("会话已结束".into())}
            let session=ensure(&mut slot,&paths,Launch::Background).await?;
            session.call(&owner,req["tool"].as_str().unwrap_or(""),&req["args"]).await
        }.quiet(&paths)=>r
    };
    write_response(&mut socket, result).await
}

async fn serve_core<S: AsyncRead + AsyncWrite + Unpin>(
    mut socket: BufReader<S>,
    paths: Paths,
) -> io::Result<()> {
    let owner = uuid::Uuid::new_v4().to_string();
    let result = async {
        socket.write_all(b"{\"ok\":true}\n").await?;
        while let Some(message) = request(&mut socket).await {
            let mut cancel = CANCEL.subscribe();
            let result = tokio::select! {
                biased;
                _ = cancel.changed() => Err("浏览器操控已关闭".into()),
                result = async {
                    let mut slot = SESSION.lock().await;
                    if !paths.flag().exists() { return Err("浏览器操控已关闭".into()); }
                    let session = ensure(&mut slot, &paths, Launch::Background).await?;
                    session.call(&owner, message["tool"].as_str().unwrap_or(""), &message["args"]).await
                }.quiet(&paths) => result,
            };
            write_response(&mut socket, result).await?;
        }
        Ok(())
    }.await;
    if let Some(session) = SESSION.lock().await.as_mut() {
        session.owners.release(&owner);
    }
    result
}

async fn write_response(
    socket: &mut (impl AsyncWrite + Unpin),
    result: Res<Value>,
) -> io::Result<()> {
    let response = match result {
        Ok(content) => json!({"ok":true,"content":content}),
        Err(e) => json!({"ok":false,"error":e}),
    };
    socket.write_all(format!("{response}\n").as_bytes()).await
}

pub fn cleanup() {
    LISTENER.lock().unwrap().take();
    CORE_TOKEN.lock().unwrap().take();
}

#[cfg(test)]
mod tests {
    use super::*;
    fn test_paths(tmp: &Path) -> Paths {
        Paths {
            data: tmp.join("data"),
            config: tmp.join("config"),
            legacy_profile: None,
        }
    }
    #[test]
    fn rejects_unauthenticated_and_oversize_without_a_response() {
        tauri::async_runtime::block_on(async {
            for payload in [
                br#"{"token":"wrong","owner":"other","tool":"tabs"}"#.to_vec(),
                vec![b'x'; LIMIT as usize + 1],
            ] {
                let (mut tx, rx) = tokio::io::duplex(16384);
                let tmp = tempfile::tempdir().unwrap();
                let server = tauri::async_runtime::spawn(serve(rx, test_paths(tmp.path())));
                tx.write_all(&payload).await.unwrap();
                if payload.len() <= LIMIT as usize {
                    tx.write_all(b"\n").await.unwrap();
                }
                let mut buf = Vec::new();
                tx.read_to_end(&mut buf).await.unwrap();
                server.await.unwrap().unwrap();
                assert!(buf.is_empty());
            }
        })
    }

    #[test]
    fn core_channel_checks_the_setting_on_each_call() {
        tauri::async_runtime::block_on(async {
            let tmp = tempfile::tempdir().unwrap();
            let (mut client, server) = tokio::io::duplex(4096);
            *CORE_TOKEN.lock().unwrap() = Some("test-only".into());
            let task = tauri::async_runtime::spawn(serve(server, test_paths(tmp.path())));
            client
                .write_all(b"{\"connect\":\"core\",\"token\":\"test-only\"}\n")
                .await
                .unwrap();
            let mut client = BufReader::new(client);
            assert_eq!(request(&mut client).await.unwrap()["ok"], true);
            for _ in 0..2 {
                client
                    .write_all(b"{\"tool\":\"tabs\",\"args\":{}}\n")
                    .await
                    .unwrap();
                let result = request(&mut client).await.unwrap();
                assert_eq!(result["error"], "浏览器操控已关闭");
            }
            drop(client);
            task.await.unwrap().unwrap();
            CORE_TOKEN.lock().unwrap().take();
        });
    }

    // Each call is a real stdio MCP subprocess using its pi process credentials.
    fn rpc(cmd: &mut Command, method: &str, params: Value) -> Value {
        use std::io::Write;
        use std::process::Stdio;
        let mut child = cmd
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        writeln!(
            child.stdin.take().unwrap(),
            "{}",
            json!({"id":1,"jsonrpc":"2.0","method":method,"params":params})
        )
        .unwrap();
        let output = child.wait_with_output().unwrap();
        assert!(output.status.success());
        serde_json::from_slice::<Value>(&output.stdout).unwrap()["result"].clone()
    }
    fn call(cmd: &mut Command, name: &str, args: Value) -> Value {
        rpc(cmd, "tools/call", json!({"name":name,"arguments":args}))
    }
    #[test]
    #[ignore = "requires built Filo executable, local fixture server and visible browser"]
    fn mcp_sessions_and_restart() {
        let tmp = tempfile::tempdir().unwrap();
        let paths = test_paths(tmp.path());
        let exe = std::env::var_os("FILO_TEST_HOST").unwrap();
        let url = std::env::var("FILO_TEST_URL").unwrap();
        let agent = |id| {
            let mut c = Command::new(&exe);
            c.arg("--filo-browser-mcp");
            let lease = attach_at(paths.clone(), id, &mut c).unwrap();
            (c, lease)
        };
        let (mut one, lease) = agent("lead");
        let (mut two, worker) = agent("worker");
        assert_eq!(
            rpc(&mut one, "tools/list", json!({}))["tools"]
                .as_array()
                .unwrap()
                .len(),
            15
        );
        assert_eq!(call(&mut one, "tabs", json!({}))["isError"], true);
        settings::write(&paths.flag(), b"").unwrap();
        let opened = call(&mut one, "open", json!({"url":url}));
        assert_ne!(opened["isError"], true, "{opened}");
        let id = opened["content"][0]["text"]
            .as_str()
            .unwrap()
            .split_whitespace()
            .nth(1)
            .unwrap()
            .to_owned();
        assert!(!call(&mut two, "tabs", json!({})).to_string().contains(&id));
        assert_eq!(
            call(&mut two, "snapshot", json!({"tab_id":id}))["isError"],
            true
        );
        drop(lease);
        for _ in 0..20 {
            if call(&mut two, "tabs", json!({})).to_string().contains(&id) {
                break;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        assert_ne!(
            call(&mut two, "claim", json!({"tab_id":id}))["isError"],
            true
        );
        tauri::async_runtime::block_on(async {
            let mut slot = SESSION.lock().await;
            let s = slot.as_mut().unwrap();
            let p = s
                .browser
                .get_page(chromiumoxide::cdp::browser_protocol::target::TargetId::new(
                    &id,
                ))
                .await
                .unwrap();
            p.evaluate_expression("document.cookie='filo_probe=1; Max-Age=3600; SameSite=Strict'")
                .await
                .unwrap();
            s.browser.close().await.unwrap();
            s.browser.wait().await.unwrap();
        });
        let restarted = call(&mut two, "tabs", json!({}));
        assert!(
            restarted.to_string().contains("浏览器已重新启动"),
            "{restarted}"
        );
        assert!(!call(&mut two, "tabs", json!({})).to_string().contains(&id));
        let reopened = call(&mut two, "open", json!({"url":url}));
        let new_id = reopened["content"][0]["text"]
            .as_str()
            .unwrap()
            .split_whitespace()
            .nth(1)
            .unwrap();
        tauri::async_runtime::block_on(async {
            let slot = SESSION.lock().await;
            let p = slot
                .as_ref()
                .unwrap()
                .browser
                .get_page(chromiumoxide::cdp::browser_protocol::target::TargetId::new(
                    new_id,
                ))
                .await
                .unwrap();
            assert!(
                p.evaluate_expression("document.cookie")
                    .await
                    .unwrap()
                    .into_value::<String>()
                    .unwrap()
                    .contains("filo_probe=1")
            );
        });
        let wait_id = new_id.to_owned();
        let waiter = std::thread::spawn(move || {
            call(
                &mut two,
                "wait",
                json!({"tab_id":wait_id,"text":"fixture text that never appears"}),
            )
        });
        std::thread::sleep(Duration::from_millis(500));
        std::fs::remove_file(paths.flag()).unwrap();
        tauri::async_runtime::block_on(stop());
        assert!(
            waiter
                .join()
                .unwrap()
                .to_string()
                .contains("浏览器操控已关闭")
        );
        drop(worker);
        cleanup();
    }
}

/// AI browser actions, launch included, run without taking the user's focus (macOS).
trait Quiet: std::future::Future + Sized {
    async fn quiet(self, paths: &Paths) -> Self::Output {
        #[cfg(target_os = "macos")]
        {
            if let Ok(profile) = paths.profile_path() {
                return super::focus::during(&profile, self).await;
            }
            self.await
        }
        #[cfg(not(target_os = "macos"))]
        {
            let _ = paths;
            self.await
        }
    }
}
impl<F: std::future::Future> Quiet for F {}
