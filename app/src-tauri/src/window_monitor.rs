// The host owns a private Cua daemon and the agents proxy to it. The preview uses
// display_only captures so refreshes never replace an agent's action snapshot.
use crate::cua_mcp::read_pick;
use crate::{computer_use_setting, cua_driver};
use serde_json::{Value, json};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use std::time::Duration;
use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindowBuilder};

struct Runtime {
    dir: tempfile::TempDir,
    socket: String,
    child: Option<Child>,
}
static RUNTIME: Mutex<Option<Runtime>> = Mutex::new(None);

pub fn paths() -> Result<(String, PathBuf), String> {
    let mut slot = RUNTIME.lock().map_err(|e| e.to_string())?;
    if slot.is_none() {
        let mut b = tempfile::Builder::new();
        b.prefix("filo-cua-");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            b.permissions(std::fs::Permissions::from_mode(0o700));
        }
        #[cfg(target_os = "macos")]
        let dir = b.tempdir_in("/tmp");
        #[cfg(not(target_os = "macos"))]
        let dir = b.tempdir();
        let dir = dir.map_err(|e| e.to_string())?;
        #[cfg(windows)]
        let socket = format!(r"\\.\pipe\filo-cua-{}", uuid::Uuid::new_v4());
        #[cfg(not(windows))]
        let socket = dir
            .path()
            .join("driver.sock")
            .to_string_lossy()
            .into_owned();
        *slot = Some(Runtime {
            dir,
            socket,
            child: None,
        });
    }
    let rt = slot.as_ref().unwrap();
    Ok((rt.socket.clone(), rt.dir.path().join("selection.json")))
}

fn command(app: &AppHandle) -> Result<Command, String> {
    let mut cmd = Command::new(cua_driver(app)?);
    cmd.env("CUA_DRIVER_EMBEDDED", "1")
        .env("CUA_DRIVER_HOST_BUNDLE_ID", &app.config().identifier)
        .env("CUA_DRIVER_PERMISSION_MODE", "standard")
        .env("DO_NOT_TRACK", "1");
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000);
    }
    Ok(cmd)
}
fn socket_ready(socket: &str) -> bool {
    #[cfg(unix)]
    {
        std::os::unix::net::UnixStream::connect(socket).is_ok()
    }
    #[cfg(windows)]
    {
        std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .open(socket)
            .is_ok()
    }
}

pub fn start(app: &AppHandle) -> Result<(), String> {
    let (socket, selection) = paths()?;
    let mut slot = RUNTIME.lock().map_err(|e| e.to_string())?;
    let rt = slot.as_mut().ok_or("Filo 正在退出")?;
    if let Some(child) = rt.child.as_mut() {
        if child.try_wait().map_err(|e| e.to_string())?.is_none() {
            return Ok(());
        }
    }
    let _ = std::fs::remove_file(&selection);
    #[cfg(unix)]
    if std::path::Path::new(&socket).exists() {
        std::fs::remove_file(&socket).map_err(|e| e.to_string())?;
    }
    let mut child = command(app)?
        .args(["serve", "--embedded", "--socket", &socket, "--pid-file"])
        .arg(rt.dir.path().join("driver.pid"))
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| format!("Cua Driver 启动失败：{e}"))?;
    for _ in 0..100 {
        if let Some(status) = child.try_wait().map_err(|e| e.to_string())? {
            return Err(format!("Cua Driver 已退出（{status}）"));
        }
        if socket_ready(&socket) {
            let pid = child.id();
            let handle = app.clone();
            let selected = selection.clone();
            std::thread::spawn(move || {
                let mut last = None;
                loop {
                    std::thread::sleep(Duration::from_millis(250));
                    let still_running = RUNTIME.lock().ok().is_some_and(|g| {
                        g.as_ref()
                            .and_then(|r| r.child.as_ref())
                            .is_some_and(|c| c.id() == pid)
                    });
                    if !still_running {
                        break;
                    }
                    let next = read_pick(&selected);
                    if next.is_some()
                        && last != next
                        && computer_use_setting(&handle).is_ok_and(|p| p.is_file())
                    {
                        let _ = show(&handle, false);
                    }
                    last = next;
                }
            });
            rt.child = Some(child);
            return Ok(());
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    let _ = child.kill();
    let _ = child.wait();
    Err("Cua Driver 启动超时。".into())
}
pub fn stop() {
    if let Ok(mut g) = RUNTIME.lock() {
        if let Some(rt) = g.as_mut() {
            if let Some(mut c) = rt.child.take() {
                let _ = c.kill();
                let _ = c.wait();
            }
            let _ = std::fs::remove_file(rt.dir.path().join("selection.json"));
        }
    }
}
pub fn cleanup() {
    stop();
    if let Ok(mut g) = RUNTIME.lock() {
        g.take();
    }
}

fn enabled(app: &AppHandle) -> Result<(), String> {
    if !computer_use_setting(app)?.is_file() {
        return Err("请在设置中启用电脑操作。".into());
    }
    start(app)
}
fn call(app: &AppHandle, name: &str, args: &Value) -> Result<Value, String> {
    enabled(app)?;
    let (socket, _) = paths()?;
    let out = command(app)?
        .args(["call", "--socket", &socket, name])
        .arg(args.to_string())
        .stdin(Stdio::null())
        .output()
        .map_err(|e| e.to_string())?;
    if !out.status.success() {
        return Err(format!("Cua Driver 调用 {name} 失败"));
    }
    let data: Value = serde_json::from_slice(&out.stdout).map_err(|e| e.to_string())?;
    if data["isError"] == true || data["ok"] == false || !data["error"].is_null() {
        return Err(format!("Cua Driver 暂时无法读取窗口（{name}）"));
    }
    Ok(data)
}
// A borderless card pinned to the top-right of the main window, like a picture in
// picture. On macOS it is a child window: it moves with the main window and stays above it.
const CARD: (f64, f64) = (392., 272.); // includes the transparent margin for the CSS shadow
const INSET: (f64, f64) = (6., 44.); // from the main window's right edge and top
static ANCHORED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

fn corner(app: &AppHandle) -> Option<(f64, f64)> {
    let main = app
        .get_webview_window("main")
        .or_else(|| app.get_webview_window("preview"))?;
    let scale = main.scale_factor().ok()?;
    let pos = main.outer_position().ok()?.to_logical::<f64>(scale);
    let size = main.outer_size().ok()?.to_logical::<f64>(scale);
    Some((pos.x + size.width - CARD.0 - INSET.0, pos.y + INSET.1))
}
fn place(app: &AppHandle) {
    if let (Some(w), Some((x, y))) = (app.get_webview_window("cua-monitor"), corner(app)) {
        let _ = w.set_position(tauri::LogicalPosition::new(x, y));
    }
}

pub fn show(app: &AppHandle, manual: bool) -> Result<(), String> {
    if let Some(w) = app.get_webview_window("cua-monitor") {
        if manual {
            place(app);
            w.show().map_err(|e| e.to_string())?;
        }
        return Ok(());
    }
    let mut builder = WebviewWindowBuilder::new(
        app,
        "cua-monitor",
        WebviewUrl::App("index.html?view=window-monitor".into()),
    )
    .title("Filo · 窗口监视")
    .inner_size(CARD.0, CARD.1)
    .decorations(false)
    .transparent(true)
    .shadow(false)
    .resizable(false)
    .skip_taskbar(true)
    .focused(false);
    if let Some((x, y)) = corner(app) {
        builder = builder.position(x, y);
    }
    if let Some(main) = app
        .get_webview_window("main")
        .or_else(|| app.get_webview_window("preview"))
    {
        builder = builder.parent(&main).map_err(|e| e.to_string())?;
        // Keep the corner when the main window is resized; moving is handled by the parent.
        if !ANCHORED.swap(true, std::sync::atomic::Ordering::SeqCst) {
            let handle = app.clone();
            main.on_window_event(move |event| {
                if matches!(
                    event,
                    tauri::WindowEvent::Resized(_) | tauri::WindowEvent::ScaleFactorChanged { .. }
                ) {
                    place(&handle);
                }
            });
        }
    }
    builder.build().map_err(|e| e.to_string())?;
    Ok(())
}
#[tauri::command]
pub async fn open_window_monitor(app: AppHandle) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        enabled(&app)?;
        show(&app, true)
    })
    .await
    .map_err(|e| e.to_string())?
}
#[tauri::command]
pub async fn cua_monitor_frame(app: AppHandle) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move||{
        enabled(&app)?;
        let (_,path)=paths()?;
        let Some(pick)=read_pick(&path) else{return Ok(Value::Null)};
        let t=pick.target;
        let data=call(&app,"get_window_state",&json!({"pid":t.pid,"window_id":t.window_id,
            "display_only":true,"include_accessibility_tree":false,"max_image_dimension":850,"screenshot_format":"jpeg"}))?;
        if read_pick(&path).as_ref()!=Some(&pick){return Ok(Value::Null);}
        let bytes=data["screenshot_png_b64"].as_str().filter(|s|!s.is_empty()).ok_or("等待目标窗口恢复可见。")?;
        let mime=match data["screenshot_mime_type"].as_str(){Some("image/jpeg")=>"image/jpeg",_=>"image/png"};
        let cursor=std::fs::read(path.with_file_name("cursor.json")).ok().and_then(|b|serde_json::from_slice::<Value>(&b).ok())
            .filter(|c|c["enabled"]==true && c["generation"]==pick.generation && {
                let now=std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_millis() as u64;
                now.saturating_sub(c["at"].as_u64().unwrap_or(0))<15000 })
            .and_then(|c|{
                let b=&data["window_bounds"];
                let x=(c["position"]["x"].as_f64()?-b["x"].as_f64()?)/b["width"].as_f64()?;
                let y=(c["position"]["y"].as_f64()?-b["y"].as_f64()?)/b["height"].as_f64()?;
                ((0.0..=1.0).contains(&x) && (0.0..=1.0).contains(&y)).then(||json!({"x":x,"y":y}))
            });
        Ok(json!({"target":t,"name":data["app_name"],"title":data["window_title"],"cursor":cursor,
            "width":data["screenshot_width"],"height":data["screenshot_height"],"image":format!("data:{mime};base64,{bytes}")}))
    }).await.map_err(|e|e.to_string())?
}
