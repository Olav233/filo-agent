// The account process only loads our bundled adapter. Project extensions, chat
// history, and the main engine's stderr/event stream do not receive login data.
use serde_json::{Value, json};
use std::{
    io::{BufRead, BufReader, Write},
    process::{Child, ChildStdin, Stdio},
    sync::Mutex,
    thread,
};
use tauri::{AppHandle, Manager, State, ipc::Channel};

struct Job {
    id: String,
    child: Child,
    input: ChildStdin,
}

#[derive(Default)]
pub struct Accounts(Mutex<Option<Job>>);

impl Accounts {
    pub fn stop(&self, id: Option<&str>) {
        let mut state = self.0.lock().unwrap();
        if state
            .as_ref()
            .is_some_and(|j| id.is_none() || id == Some(&j.id))
            && let Some(mut job) = state.take()
        {
            // EOF aborts the SDK flow, closes its callback server, and gives
            // an in-flight auth.json update a chance to release pi's file lock.
            drop(job.input);
            for _ in 0..50 {
                if let Ok(Some(_)) = job.child.try_wait() {
                    return;
                }
                thread::sleep(std::time::Duration::from_millis(20));
            }
            let _ = job.child.kill();
            let _ = job.child.wait();
        }
    }
}

#[tauri::command]
pub fn account_start(
    app: AppHandle,
    state: State<'_, Accounts>,
    id: String,
    action: String,
    provider: String,
    method: String,
    events: Channel<Value>,
) -> Result<(), String> {
    uuid::Uuid::parse_str(&id).map_err(|_| "认证请求标识无效。")?;
    if !matches!(action.as_str(), "list" | "login" | "logout")
        || (action == "login" && !matches!(method.as_str(), "oauth" | "api_key"))
        || !provider
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_')
    {
        return Err("认证请求无效。".into());
    }
    let runtime = super::bundled_pi_dir(&app)?;
    let extension = app
        .path()
        .resource_dir()
        .map_err(|_| "无法定位认证组件。")?
        .join("desktop/account.js")
        .canonicalize()
        .map_err(|_| "认证组件缺失，请重新安装 Filo Agent。")?;
    let mut active = state.0.lock().unwrap();
    if active.is_some() {
        return Err("另一项认证操作正在进行。".into());
    }
    let mut child = super::background_command(super::pi_executable(&runtime))
        .args([
            "--mode",
            "rpc",
            "--no-session",
            "-ne",
            "-ns",
            "-np",
            "-nc",
            "--no-mcp",
            "--no-themes",
            "--extension",
        ])
        .arg(&extension)
        .current_dir(&runtime)
        .env("PI_CODING_AGENT_DIR", crate::credentials::agent_dir())
        .env("PI_PACKAGE_DIR", &runtime)
        .env("PATH", super::tool_path())
        .env("PI_DESKTOP_ACCOUNT_ACTION", action)
        .env("PI_DESKTOP_ACCOUNT_METHOD", method)
        .env("PI_DESKTOP_ACCOUNT_PROVIDER", provider)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|_| "无法启动内置 pi 认证组件。")?;
    let reader = BufReader::new(child.stdout.take().unwrap());
    let input = child.stdin.take().unwrap();
    *active = Some(Job {
        id: id.clone(),
        child,
        input,
    });
    drop(active);
    thread::spawn(move || {
        let mut result = json!({"type":"error", "message":"认证进程已关闭，请重试。"});
        for line in reader.lines().map_while(Result::ok) {
            let Ok(mut envelope) = serde_json::from_str::<Value>(&line) else {
                continue;
            };
            let event = envelope["accountEvent"].take();
            match event["type"].as_str() {
                Some("providers" | "done" | "error") => {
                    result = event;
                    break;
                }
                Some("notice" | "prompt" | "dismiss") => {
                    if events.send(event).is_err() {
                        break;
                    }
                }
                _ => {}
            }
        }
        app.state::<Accounts>().stop(Some(&id));
        let _ = events.send(result);
    });
    Ok(())
}

#[tauri::command]
pub fn account_reply(
    state: State<'_, Accounts>,
    id: String,
    prompt_id: u64,
    value: String,
) -> Result<(), String> {
    let mut active = state.0.lock().unwrap();
    let job = active
        .as_mut()
        .filter(|j| j.id == id)
        .ok_or("认证操作已结束。")?;
    let reply = json!({"id":prompt_id, "value":value});
    writeln!(job.input, "{reply}")
        .and_then(|_| job.input.flush())
        .map_err(|_| "无法提交认证信息。".into())
}

#[tauri::command]
pub fn account_cancel(state: State<'_, Accounts>, id: String) {
    state.stop(Some(&id));
}
