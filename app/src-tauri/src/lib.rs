// Bridge between the webview and `pi --mode rpc` child processes.
//
// The frontend owns the protocol: it sends raw JSONL command lines and
// receives raw stdout lines. Rust only spawns the processes, frames stdout on
// LF (never on U+2028/U+2029, see pi docs/rpc.md), and forwards lines as
// events tagged with the process id and a generation number, so lines from a
// replaced process are ignored by the UI. Several processes can run at once
// (the main session plus dispatcher agents); "main" is the default id.

mod accounts;
mod archive;
pub mod browser;
mod credentials;
pub mod cua_mcp;
pub mod cua_permissions;
#[cfg(windows)]
mod provider_pipe;
mod providers;
mod sessions;
mod usage;
pub mod window_monitor;
mod workspace;
#[cfg(feature = "desktop-preview")]
pub use workspace::{
    ATTACHMENT_IMAGE_LIMIT, image_matches_mime, inspect_file_references, project_file_references,
    read_file_reference, read_selected_attachment,
};
mod hub;
#[cfg(feature = "desktop-preview")]
pub use hub::{ProjectBrief, read_project_brief, workspace_project_settled};
#[cfg(feature = "desktop-preview")]
mod legacy_workspace;
#[cfg(feature = "desktop-preview")]
pub use legacy_workspace::{
    LegacyProject, LegacyWorkspace, clean_project_note, legacy_archived_refs,
    read_legacy_archived_projects, read_legacy_projects, read_legacy_workspace,
    read_workspace_projects, validate_project_name, workspace_project_names,
};
mod capabilities;
#[cfg(feature = "desktop-preview")]
pub use capabilities::{McpExposure, McpPreference, McpPreferences, PreviewCapabilities};
#[cfg(any(debug_assertions, test))]
#[allow(
    dead_code,
    reason = "The desktop preview binary installs ChatGPT account commands"
)]
mod chatgpt_auth;
#[cfg(debug_assertions)]
mod core_preview;
#[cfg(any(debug_assertions, test))]
mod core_process;
#[cfg(all(any(debug_assertions, test), any(target_os = "macos", windows)))]
#[allow(dead_code, reason = "The desktop binary configures the store")]
mod local_credentials;
#[cfg(any(debug_assertions, test))]
mod model_proxy;
mod project_map;

const WEB_SEARCH_OFF: &str = "- You cannot search or browse the web in this conversation. When a question needs current information, say what you know and that it may be out of date.";

use serde::Serialize;
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::Mutex;
#[cfg(not(windows))]
use std::sync::OnceLock;
use std::thread;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter, Manager, RunEvent, State};

struct PiProc {
    _browser: Option<browser::channel::Lease>,
    epoch: u64,
    child: Child,
    stdin: ChildStdin,
}

#[derive(Default)]
struct PiState(Mutex<HashMap<String, PiProc>>);

/// Upper bound on concurrently running pi processes, so a runaway dispatch
/// cannot exhaust the machine.
const MAX_PROCS: usize = 8;
const MAIN: &str = "main";

#[derive(Clone, Serialize)]
struct LinePayload {
    id: String,
    epoch: u64,
    line: String,
}

#[derive(Clone, Serialize)]
struct ExitPayload {
    id: String,
    epoch: u64,
    code: Option<i32>,
}

/// Process ids come from the frontend; keep them short and printable.
fn proc_id(id: Option<String>) -> Result<String, String> {
    let id = id.filter(|s| !s.is_empty()).unwrap_or_else(|| MAIN.into());
    let ok = id.len() <= 80
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-_./:".contains(&b));
    if ok {
        Ok(id)
    } else {
        Err(format!("无效的进程 id：{id}"))
    }
}

fn home() -> PathBuf {
    #[cfg(windows)]
    {
        std::env::home_dir().expect("无法定位 Windows 用户目录")
    }
    #[cfg(not(windows))]
    std::env::var_os("HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("/"))
}

/// Preserve the user's tool PATH for agent commands launched from Finder.
#[cfg(windows)]
fn tool_path() -> std::ffi::OsString {
    std::env::var_os("PATH").unwrap_or_default()
}

#[cfg(not(windows))]
fn tool_path() -> &'static str {
    static PATH: OnceLock<String> = OnceLock::new();
    PATH.get_or_init(|| {
        let shell = std::env::var_os("SHELL").unwrap_or_else(|| "/bin/zsh".into());
        Command::new(shell)
            .args(["-lc", r#"printf '%s\n' "$PATH""#])
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .output()
            .ok()
            .filter(|output| output.status.success())
            .and_then(|output| String::from_utf8(output.stdout).ok())
            .and_then(|s| {
                s.lines()
                    .last()
                    .filter(|path| !path.is_empty())
                    .map(str::to_owned)
            })
            .unwrap_or_else(|| std::env::var("PATH").unwrap_or_default())
    })
}

fn background_command(program: impl AsRef<std::ffi::OsStr>) -> Command {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let mut cmd = Command::new(program);
        cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW
        cmd
    }
    #[cfg(not(windows))]
    {
        Command::new(program)
    }
}

fn pi_executable(dir: &Path) -> PathBuf {
    dir.join(if cfg!(windows) { "pi.exe" } else { "pi" })
}

fn bundled_pi_dir(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .resource_dir()
        .map(|dir| dir.join("pi-runtime").join(std::env::consts::ARCH))
        .map_err(|e| format!("无法定位内置 pi 资源：{e}"))
}

pub fn cua_driver(app: &AppHandle) -> Result<PathBuf, String> {
    #[cfg(target_os = "macos")]
    {
        static SUPPORTED: OnceLock<bool> = OnceLock::new();
        if !SUPPORTED.get_or_init(|| {
            Command::new("/usr/bin/sw_vers")
                .arg("-productVersion")
                .output()
                .ok()
                .and_then(|r| String::from_utf8(r.stdout).ok())
                .and_then(|s| s.trim().split('.').next()?.parse::<u32>().ok())
                .is_some_and(|v| v >= 14)
        }) {
            return Err("电脑操作需要 macOS 14 或更高版本。".into());
        }
    }
    let target = if cfg!(target_os = "macos") {
        "darwin-universal"
    } else if cfg!(windows) {
        if cfg!(target_arch = "aarch64") {
            "windows-arm64"
        } else {
            "windows-x86_64"
        }
    } else {
        return Err("此平台尚未打包 Cua Driver。".into());
    };
    let name = if cfg!(windows) {
        "cua-driver.exe"
    } else {
        "cua-driver"
    };
    let path = app
        .path()
        .resource_dir()
        .map_err(|e| e.to_string())?
        .join("cua-runtime")
        .join(target)
        .join(name);
    if !path.is_file() {
        return Err("此安装包缺少 Cua Driver。".into());
    }
    Ok(path)
}

/// Chat mode runs pi in this private, empty folder, so chat sessions are kept
/// apart from project sessions and no project instructions are loaded.
pub(crate) fn chat_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("无法定位对话目录：{e}"))?
        .join("chat");
    std::fs::create_dir_all(&dir).map_err(|e| format!("无法创建对话目录：{e}"))?;
    Ok(dir)
}

/// A bundled system prompt with today's date (the frontend's local date) filled in.
fn system_prompt(app: &AppHandle, file: &str, today: Option<&str>) -> Result<String, String> {
    let path = app
        .path()
        .resource_dir()
        .map_err(|e| e.to_string())?
        .join("desktop")
        .join(file);
    let text =
        std::fs::read_to_string(&path).map_err(|e| format!("无法读取系统提示词 {file}：{e}"))?;
    let date = today
        .filter(|d| d.len() == 10 && d.bytes().all(|b| b.is_ascii_digit() || b == b'-'))
        .unwrap_or("unknown");
    Ok(text.replace("{{date}}", date))
}

fn desktop_extension(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .resource_dir()
        .map_err(|e| e.to_string())?
        .join("desktop/desktop-actions.js")
        .canonicalize()
        .map_err(|e| format!("无法定位桌面扩展：{e}"))
}

/// Close stdin (pi's orderly shutdown signal) and kill it if it lingers.
fn retire(proc: PiProc) {
    let PiProc {
        mut child, stdin, ..
    } = proc;
    drop(stdin);
    thread::spawn(move || {
        for _ in 0..30 {
            if let Ok(Some(_)) = child.try_wait() {
                return;
            }
            thread::sleep(Duration::from_millis(100));
        }
        let _ = child.kill();
        let _ = child.wait();
    });
}

/// Start (or replace) the pi process with this id. `session` opens an
/// existing session file; `session_id` opens or creates the cwd's session with
/// that id, so the app can name sessions it links together.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
fn pi_start(
    app: AppHandle,
    state: State<'_, PiState>,
    id: Option<String>,
    epoch: u64,
    cwd: String,
    session: Option<String>,
    session_id: Option<String>,
    mode: Option<String>,
    role: Option<String>,
    today: Option<String>,
    quota_seen: Option<String>,
) -> Result<(), String> {
    let id = proc_id(id)?;
    {
        let mut procs = state.0.lock().unwrap();
        if let Some(old) = procs.remove(&id) {
            retire(old);
        }
        if procs.len() >= MAX_PROCS {
            return Err(format!("同时运行的 pi 进程已达上限（{MAX_PROCS} 个）。"));
        }
    }
    if !Path::new(&cwd).is_dir() {
        return Err(format!("工作目录不存在：{cwd}"));
    }
    let runtime = bundled_pi_dir(&app)?;
    let pi = pi_executable(&runtime);
    let mut cmd = background_command(&pi);
    for key in [
        "FILO_BROWSER_SETTING",
        "FILO_BROWSER_SOCKET",
        "FILO_BROWSER_TOKEN",
        "FILO_BROWSER_OWNER",
        "FILO_BROWSER_HOST",
        "FILO_CUA_DRIVER",
        "FILO_CUA_SETTING",
        "FILO_CUA_HOST",
        "FILO_CUA_SOCKET",
        "FILO_CUA_SELECTION",
        "PI_DESKTOP_WEB_SEARCH",
        "EXA_API_KEY",
        "PI_DESKTOP_QUOTA_SEEN",
    ] {
        cmd.env_remove(key);
    }
    // When the app last heard each model's quota (desktop/quota.js skips a query while that is recent).
    if let Some(seen) = quota_seen.filter(|s| s.len() <= 16 * 1024) {
        cmd.env("PI_DESKTOP_QUOTA_SEEN", seen);
    }
    if mode.as_deref() == Some("code") && matches!(role.as_deref(), None | Some("lead")) {
        if let Ok(driver) = cua_driver(&app) {
            let (socket, pick) = window_monitor::paths()?;
            let flag = computer_use_setting(&app)?;
            // A desktop failure must not prevent ordinary coding sessions from starting.
            // The monitor and settings surface the driver error and can retry.
            if flag.is_file() {
                let _ = window_monitor::start(&app);
            }
            cmd.env("FILO_CUA_DRIVER", driver)
                .env("FILO_CUA_SETTING", flag)
                .env("FILO_CUA_SOCKET", socket)
                .env("FILO_CUA_SELECTION", pick)
                .env(
                    "FILO_CUA_HOST",
                    std::env::current_exe().map_err(|e| e.to_string())?,
                );
        }
    }
    let browser_lease = if mode.as_deref() == Some("code") && !cwd.starts_with("ssh://") {
        Some(browser::channel::attach(&app, &id, &mut cmd)?)
    } else {
        None
    };
    cmd.args(["--mode", "rpc"]);
    cmd.arg("--extension").arg(desktop_extension(&app)?);
    match mode.as_deref() {
        Some("chat") => {
            // Plain conversation: no tools, no project context, a chat system prompt.
            // PI_DESKTOP_MODE tells the desktop extension to refuse any tool call.
            cmd.env("PI_DESKTOP_MODE", "chat");
            cmd.args([
                "--no-tools",
                "--no-mcp",
                "--no-context-files",
                "--no-skills",
                "--no-prompt-templates",
            ]);
            cmd.arg("--system-prompt").arg(system_prompt(
                &app,
                "chat-system-prompt.md",
                today.as_deref(),
            )?);
            cmd.arg("--append-system-prompt").arg(WEB_SEARCH_OFF);
        }
        Some("note") => {
            // A one-off background question (e.g. a project description for the hub):
            // no tools, no project context, and no session file is written.
            cmd.env("PI_DESKTOP_MODE", "chat");
            cmd.args([
                "--no-tools",
                "--no-mcp",
                "--no-context-files",
                "--no-skills",
                "--no-prompt-templates",
                "--no-session",
            ]);
            cmd.arg("--system-prompt").arg(system_prompt(
                &app,
                "note-system-prompt.md",
                today.as_deref(),
            )?);
        }
        Some("hub") => {
            // The hub: no built-in tools (it never reads or writes files), only the
            // desktop extension's proposal tools; the project index comes from a file.
            cmd.env("PI_DESKTOP_MODE", "hub");
            cmd.env("PI_DESKTOP_HUB_INDEX", hub::index_path(&app)?);
            cmd.args([
                "--no-builtin-tools",
                "--no-mcp",
                "--no-context-files",
                "--no-skills",
                "--no-prompt-templates",
            ]);
            cmd.arg("--system-prompt").arg(system_prompt(
                &app,
                "hub-system-prompt.md",
                today.as_deref(),
            )?);
        }
        _ => {
            // Project folders known to the app, for the approval rules on changes
            // outside the project and on project folders (desktop/scope.js).
            cmd.env("PI_DESKTOP_WORKSPACE_INDEX", hub::index_path(&app)?);
            // Skills from Codex and Claude Code, linked once each (capabilities.rs).
            match capabilities::linked_skills(&app) {
                Ok(dir) => {
                    cmd.arg("--skill").arg(dir);
                }
                Err(e) => eprintln!("技能链接失败：{e}"),
            }
            // Dispatcher agents in a project: the project lead and its workers get
            // their role instructions appended to pi's coding prompt.
            if let Some(role) = role.as_deref().filter(|r| !r.is_empty()) {
                if !["lead", "worker"].contains(&role) {
                    return Err(format!("未知的 agent 角色：{role}"));
                }
                cmd.env("PI_DESKTOP_ROLE", role);
                cmd.arg("--append-system-prompt").arg(system_prompt(
                    &app,
                    &format!("{role}-system-prompt.md"),
                    today.as_deref(),
                )?);
            }
        }
    }
    if let Some(s) = session.filter(|s| !s.is_empty()) {
        cmd.args(["--session", &s]);
    } else if let Some(s) = session_id.filter(|s| !s.is_empty()) {
        // pi accepts letters, digits, '.', '_' and '-', starting and ending alphanumeric.
        let valid = s.len() <= 120
            && s.bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
            && s.as_bytes().first().is_some_and(u8::is_ascii_alphanumeric)
            && s.as_bytes().last().is_some_and(u8::is_ascii_alphanumeric);
        if !valid {
            return Err(format!("无效的会话 id：{s}"));
        }
        cmd.args(["--session-id", &s]);
    }
    #[cfg(target_os = "macos")]
    let provider_socket = providers::connect_engine(&mut cmd, app.clone())?;
    #[cfg(windows)]
    let provider_pipe =
        provider_pipe::prepare(&mut cmd).map_err(|e| format!("无法建立供应商通道：{e}"))?;
    let mut child = cmd
        .current_dir(&cwd)
        .env("PATH", tool_path())
        .env("PI_CODING_AGENT_DIR", crate::credentials::agent_dir())
        .env("PI_PACKAGE_DIR", &runtime)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("无法启动内置 pi（{}）：{e}", pi.display()))?;

    #[cfg(target_os = "macos")]
    drop(provider_socket);
    #[cfg(windows)]
    {
        use std::os::windows::io::AsHandle;
        let process = child.as_handle().try_clone_to_owned().map_err(|e| {
            let _ = child.kill();
            let _ = child.wait();
            format!("无法验证供应商通道的子进程：{e}")
        })?;
        let app = app.clone();
        let pid = child.id();
        thread::spawn(move || {
            if provider_pipe::accept(&provider_pipe, pid, process) {
                providers::serve_catalog(provider_pipe, &app);
            }
        });
    }
    let stdin = child.stdin.take().ok_or("no stdin")?;
    let mut stdout = child.stdout.take().ok_or("no stdout")?;
    let stderr = child.stderr.take().ok_or("no stderr")?;

    let app_err = app.clone();
    let err_id = id.clone();
    thread::spawn(move || {
        for line in BufReader::new(stderr).lines().map_while(Result::ok) {
            let _ = app_err.emit(
                "pi-stderr",
                LinePayload {
                    id: err_id.clone(),
                    epoch,
                    line,
                },
            );
        }
    });

    let app_out = app.clone();
    let out_id = id.clone();
    thread::spawn(move || {
        let mut buf = vec![0u8; 64 * 1024];
        let mut pending: Vec<u8> = Vec::new();
        loop {
            match stdout.read(&mut buf) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    pending.extend_from_slice(&buf[..n]);
                    let mut start = 0;
                    while let Some(pos) = pending[start..].iter().position(|&b| b == b'\n') {
                        let mut end = start + pos;
                        if end > start && pending[end - 1] == b'\r' {
                            end -= 1;
                        }
                        if end > start {
                            let line = String::from_utf8_lossy(&pending[start..end]).into_owned();
                            let _ = app_out.emit(
                                "pi-line",
                                LinePayload {
                                    id: out_id.clone(),
                                    epoch,
                                    line,
                                },
                            );
                        }
                        start += pos + 1;
                    }
                    pending.drain(..start);
                }
            }
        }
        // stdout closed: the process is exiting. Reap it if it is still ours.
        let state = app_out.state::<PiState>();
        let taken = {
            let mut procs = state.0.lock().unwrap();
            if procs.get(&out_id).map(|p| p.epoch) == Some(epoch) {
                procs.remove(&out_id)
            } else {
                None
            }
        };
        let code = taken
            .and_then(|mut p| p.child.wait().ok())
            .and_then(|s| s.code());
        let _ = app_out.emit(
            "pi-exit",
            ExitPayload {
                id: out_id,
                epoch,
                code,
            },
        );
    });

    // Another start for this id may have raced in while we were spawning; keep the newest.
    if let Some(old) = state.0.lock().unwrap().insert(
        id,
        PiProc {
            epoch,
            child,
            stdin,
            _browser: browser_lease,
        },
    ) {
        retire(old);
    }
    Ok(())
}

#[tauri::command]
fn pi_send(state: State<'_, PiState>, id: Option<String>, line: String) -> Result<(), String> {
    let id = proc_id(id)?;
    let mut procs = state.0.lock().unwrap();
    let proc = procs.get_mut(&id).ok_or("pi 未运行")?;
    proc.stdin
        .write_all(line.as_bytes())
        .and_then(|_| proc.stdin.write_all(b"\n"))
        .and_then(|_| proc.stdin.flush())
        .map_err(|e| format!("写入 pi 失败：{e}"))
}

#[tauri::command]
fn pi_stop(state: State<'_, PiState>, id: Option<String>) -> Result<(), String> {
    let id = proc_id(id)?;
    if let Some(old) = state.0.lock().unwrap().remove(&id) {
        retire(old);
    }
    Ok(())
}

/// Ids of the pi processes that are currently running.
#[tauri::command]
fn pi_list(state: State<'_, PiState>) -> Vec<String> {
    let mut ids: Vec<String> = state.0.lock().unwrap().keys().cloned().collect();
    ids.sort();
    ids
}

pub fn computer_use_setting(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(browser::config(app)?.join("computer-use.enabled"))
}

/// Ad-hoc code is known to macOS only by its hash: each rebuild loses its grants.
fn adhoc_signed(path: &Path) -> bool {
    #[cfg(target_os = "macos")]
    {
        Command::new("/usr/bin/codesign")
            .arg("-dv")
            .arg(path)
            .stdin(Stdio::null())
            .output()
            .is_ok_and(|o| String::from_utf8_lossy(&o.stderr).contains("Signature=adhoc"))
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = path;
        false
    }
}

fn disable_computer_use(path: &Path) -> Result<(), String> {
    match std::fs::remove_file(path) {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e.to_string()),
        _ => Ok(()),
    }
}

fn update_computer_use_setting(
    path: &Path,
    enabled: bool,
    check: impl FnOnce() -> Result<Vec<&'static str>, String>,
) -> Result<Vec<&'static str>, String> {
    if !enabled {
        disable_computer_use(path)?;
        return Ok(Vec::new());
    }
    let missing = check()?;
    if missing.is_empty() {
        std::fs::create_dir_all(path.parent().ok_or("无法定位配置目录。")?)
            .map_err(|e| e.to_string())?;
        std::fs::write(path, b"").map_err(|e| e.to_string())?;
    } else {
        disable_computer_use(path)?;
    }
    Ok(missing)
}

#[tauri::command]
async fn set_computer_use_enabled(
    app: AppHandle,
    enabled: bool,
) -> Result<Vec<&'static str>, String> {
    configure_computer_use(app, enabled).await
}

pub async fn configure_computer_use(
    app: AppHandle,
    enabled: bool,
) -> Result<Vec<&'static str>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let result = update_computer_use_setting(&computer_use_setting(&app)?, enabled, || {
            cua_driver(&app)?;
            let missing = cua_permissions::missing();
            if missing.is_empty() {
                window_monitor::start(&app)?;
            }
            Ok(missing)
        })?;
        if !enabled || !result.is_empty() {
            window_monitor::stop();
            if let Some(w) = app.get_webview_window("cua-monitor") {
                let _ = w.close();
            }
        }
        Ok(result)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn token_activity() -> Result<std::collections::BTreeMap<String, u64>, String> {
    usage::activity_at(sessions::root()).await
}

#[tauri::command]
async fn app_info(app: AppHandle) -> Result<serde_json::Value, String> {
    desktop_status(app).await
}

pub async fn desktop_status(app: AppHandle) -> Result<serde_json::Value, String> {
    tauri::async_runtime::spawn_blocking(move || read_app_info(app))
        .await
        .map_err(|e| e.to_string())?
}

pub fn read_app_info(app: AppHandle) -> Result<serde_json::Value, String> {
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    let mut driver = cua_driver(&app);
    let exe = std::env::current_exe().ok();
    let owner = exe.as_deref().and_then(|p| {
        p.ancestors()
            .find(|p| p.extension().is_some_and(|ext| ext == "app"))
    });
    let adhoc = owner.is_some_and(adhoc_signed);
    let setting = computer_use_setting(&app)?;
    if setting.is_file() {
        if driver.is_err() || !cua_permissions::missing().is_empty() {
            disable_computer_use(&setting)?;
            window_monitor::stop();
        } else if let Err(reason) = window_monitor::start(&app) {
            driver = Err(reason);
        }
    }
    Ok(serde_json::json!({
        "computerUseEnabled": setting.is_file(),
        "computerUseError": driver.err(),
        "computerUseProvider": owner.or(exe.as_deref()),
        "computerUseScreenOwner": owner.or(exe.as_deref()),
        "computerUseAdhoc": adhoc,
        "home": home().to_string_lossy(),
        "pi": bundled_pi_dir(&app).ok().map(|dir| pi_executable(&dir)),
        "desktopExtension": desktop_extension(&app).ok(),
        "chatDir": chat_dir(&app).ok(),
        "hubDir": hub::hub_dir(&app).ok(),
        "now": now,
    }))
}

#[cfg(windows)]
pub mod windows_chrome;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let context = tauri::generate_context!();
    #[cfg(windows)]
    let context = {
        let mut context = context;
        context.set_default_window_icon(Some(tauri::include_image!("icons/caption.png")));
        context
    };
    let builder = tauri::Builder::default();
    #[cfg(debug_assertions)]
    let builder = builder.manage(core_preview::PreviewCore::default());
    builder
        .setup(|_app| {
            #[cfg(debug_assertions)]
            core_preview::start(_app.handle())?;
            #[cfg(windows)]
            if let Some(main) = _app.get_webview_window("main") {
                windows_chrome::configure_windows_chrome(&main)?;
            }
            Ok(())
        })
        .manage(PiState::default())
        .manage(accounts::Accounts::default())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        .invoke_handler(tauri::generate_handler![
            #[cfg(windows)]
            windows_chrome::set_caption_colors,
            #[cfg(debug_assertions)]
            core_preview::core_preview_request,
            #[cfg(target_os = "macos")]
            browser::fetch::browser_download_status,
            #[cfg(target_os = "macos")]
            browser::fetch::browser_cancel_download,
            #[cfg(target_os = "macos")]
            browser::fetch::browser_download,
            #[cfg(target_os = "macos")]
            browser::fetch::browser_delete_download,
            browser::settings::browser_settings,
            browser::settings::browser_enable,
            browser::settings::browser_choose,
            browser::settings::browser_open,
            browser::settings::browser_clear,
            window_monitor::open_window_monitor,
            window_monitor::cua_monitor_frame,
            cua_permissions::request_computer_use_accessibility,
            cua_permissions::request_computer_use_screen,
            set_computer_use_enabled,
            pi_start,
            pi_send,
            pi_stop,
            pi_list,
            archive::list_archive,
            archive::set_archived,
            archive::delete_archived,
            sessions::list_sessions,
            sessions::list_projects,
            sessions::search_sessions,
            token_activity,
            providers::list_providers,
            providers::save_provider,
            providers::delete_provider,
            accounts::account_start,
            accounts::account_reply,
            accounts::account_cancel,
            app_info,
            workspace::read_session_view,
            workspace::rename_session,
            workspace::trash_session,
            workspace::list_project_files,
            workspace::read_image,
            workspace::export_markdown,
            workspace::copy_file,
            workspace::inspect_paths,
            workspace::read_text_files,
            hub::workspace_config,
            hub::workspace_index,
            hub::hub_index,
            capabilities::linked_skill_sources,
            capabilities::set_linked_skill_source,
            hub::save_workspace_config,
            hub::create_project,
            hub::save_project_note,
            hub::set_project_enabled,
            hub::forget_project,
            hub::register_project,
            hub::project_brief,
            project_map::record_project_task,
            project_map::read_project_context,
            project_map::save_project_context
        ])
        .build(context)
        .expect("error while building tauri application")
        .run(|app, event| {
            if let RunEvent::Exit = event {
                #[cfg(debug_assertions)]
                core_preview::stop(app);
                tauri::async_runtime::block_on(browser::stop());
                browser::channel::cleanup();
                window_monitor::cleanup();
                app.state::<accounts::Accounts>().stop(None);
                let procs: Vec<PiProc> = app
                    .state::<PiState>()
                    .0
                    .lock()
                    .unwrap()
                    .drain()
                    .map(|(_, p)| p)
                    .collect();
                // Close every stdin first, then give them all one shared moment
                // to flush their session files before we exit.
                let mut children: Vec<Child> = procs
                    .into_iter()
                    .map(|p| {
                        drop(p.stdin);
                        p.child
                    })
                    .collect();
                for _ in 0..20 {
                    children.retain_mut(|c| !matches!(c.try_wait(), Ok(Some(_))));
                    if children.is_empty() {
                        return;
                    }
                    thread::sleep(Duration::from_millis(100));
                }
                for mut c in children {
                    let _ = c.kill();
                }
            }
        });
}

#[cfg(test)]
mod tests {
    use super::proc_id;

    #[test]
    fn proc_ids_default_to_main_and_reject_odd_characters() {
        assert_eq!(proc_id(None).unwrap(), "main");
        assert_eq!(proc_id(Some(String::new())).unwrap(), "main");
        assert_eq!(
            proc_id(Some("lead:req-1/worker.2_a".into())).unwrap(),
            "lead:req-1/worker.2_a"
        );
        assert!(proc_id(Some("a b".into())).is_err());
        assert!(proc_id(Some("中控".into())).is_err());
        assert!(proc_id(Some("x".repeat(81))).is_err());
    }
}

#[cfg(all(test, target_os = "macos"))]
mod computer_use_tests {
    use super::*;

    #[test]
    fn enabling_requires_all_grants_and_disabling_never_probes() {
        let dir = tempfile::tempdir().unwrap();
        let flag = dir.path().join("enabled");
        for missing in [
            vec!["accessibility"],
            vec!["screenRecording"],
            vec!["accessibility", "screenRecording"],
        ] {
            assert_eq!(
                update_computer_use_setting(&flag, true, || Ok(missing.clone())).unwrap(),
                missing
            );
            assert!(!flag.exists());
        }
        assert!(update_computer_use_setting(&flag, true, || Err("probe failed".into())).is_err());
        assert!(!flag.exists());
        assert!(
            update_computer_use_setting(&flag, true, || Ok(Vec::new()))
                .unwrap()
                .is_empty()
        );
        assert!(flag.exists());
        update_computer_use_setting(&flag, false, || panic!("no probe on disable")).unwrap();
        assert!(!flag.exists());
    }
}
