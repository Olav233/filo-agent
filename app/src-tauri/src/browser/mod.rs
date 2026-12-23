pub mod channel;
pub mod detect;
mod diagnostics;
#[cfg(target_os = "macos")]
pub mod fetch;
#[cfg(target_os = "macos")]
mod focus;
pub mod mcp;
mod profile;
pub mod settings;
mod tools;
mod tree;
use chromiumoxide::{
    Browser, BrowserConfig,
    cdp::browser_protocol::target::{
        ActivateTargetParams, CreateTargetParams, GetTargetsParams, TargetId,
    },
};
use futures_util::StreamExt;
use std::{
    collections::{HashMap, HashSet},
    path::{Path, PathBuf},
    sync::{
        Arc, LazyLock,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};
use tauri::{AppHandle, Manager};
use tokio::{
    sync::{Mutex, watch},
    time::timeout,
};

pub type Res<T> = Result<T, String>;
pub struct AutomationPaths {
    pub data: PathBuf,
    pub config: PathBuf,
    pub legacy_profile: Option<PathBuf>,
}

pub fn data(app: &AppHandle) -> Res<PathBuf> {
    if let Some(paths) = app.try_state::<AutomationPaths>() {
        return Ok(paths.data.join("browser"));
    }
    Ok(app.path().app_data_dir().map_err(err)?.join("browser"))
}
pub fn config(app: &AppHandle) -> Res<PathBuf> {
    if let Some(paths) = app.try_state::<AutomationPaths>() {
        return Ok(paths.config.clone());
    }
    app.path().app_config_dir().map_err(err)
}
pub fn flag(app: &AppHandle) -> Res<PathBuf> {
    Ok(config(app)?.join("browser.enabled"))
}
#[derive(Clone)]
struct Paths {
    data: PathBuf,
    config: PathBuf,
    legacy_profile: Option<PathBuf>,
}
impl Paths {
    fn new(app: &AppHandle) -> Res<Self> {
        Ok(Self {
            data: data(app)?,
            config: config(app)?,
            legacy_profile: app
                .try_state::<AutomationPaths>()
                .and_then(|p| p.legacy_profile.clone()),
        })
    }
    fn flag(&self) -> PathBuf {
        self.config.join("browser.enabled")
    }
}
fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}
pub const NOT_OWNED: &str = "这个标签页不属于你，或已关闭。先用 tabs 查看";
#[derive(Default)]
struct Owners(HashMap<String, String>);
impl Owners {
    fn check(&self, tab: &str, owner: &str) -> Res<()> {
        if self.0.get(tab).is_some_and(|s| s == owner) {
            Ok(())
        } else {
            Err(NOT_OWNED.into())
        }
    }
    fn release(&mut self, owner: &str) {
        self.0.retain(|_, v| v != owner);
    }
}
struct Session {
    observed: HashSet<String>,
    monitors: HashMap<String, diagnostics::Monitor>,
    snapshots: HashMap<String, tree::Snapshot>,
    next_ref: u64,
    browser: Browser,
    profile: PathBuf,
    headless: bool,
    last_tab: Option<TargetId>,
    disconnected: Arc<AtomicBool>,
    owners: Owners,
}
static SESSION: Mutex<Option<Session>> = Mutex::const_new(None);
static CANCEL: LazyLock<watch::Sender<u64>> = LazyLock::new(|| watch::channel(0).0);
fn endpoint(profile: &Path) -> Option<String> {
    let file = std::fs::read_to_string(profile.join("DevToolsActivePort")).ok()?;
    let mut lines = file.lines();
    let port = lines.next()?.parse::<u16>().ok()?;
    let path = lines.next()?;
    uuid::Uuid::parse_str(path.strip_prefix("/devtools/browser/")?).ok()?;
    Some(format!("ws://127.0.0.1:{port}{path}"))
}
fn profile_locked(profile: &Path) -> bool {
    #[cfg(target_os = "macos")]
    if let Ok(target) = std::fs::read_link(profile.join("SingletonLock")) {
        let Some(name) = target.to_str() else {
            return true;
        };
        let Some((host, pid)) = name.rsplit_once('-') else {
            return true;
        };
        let mut buf = [0i8; 256];
        if unsafe { libc::gethostname(buf.as_mut_ptr(), buf.len() - 1) } != 0 {
            return true;
        }
        if unsafe { std::ffi::CStr::from_ptr(buf.as_ptr()) }.to_bytes() != host.as_bytes() {
            return true;
        }
        let Ok(pid) = pid.parse::<i32>() else {
            return true;
        };
        return pid <= 0
            || unsafe { libc::kill(pid, 0) } == 0
            || std::io::Error::last_os_error().raw_os_error() != Some(libc::ESRCH);
    }
    profile.join("SingletonLock").symlink_metadata().is_ok()
}
#[derive(Clone, Copy, PartialEq, Eq)]
enum Launch {
    Background,
    Manual,
    Headless,
}

fn new_tab(headless: bool) -> CreateTargetParams {
    let mut target = CreateTargetParams::new("about:blank");
    // Headless Shell has no tab strip and does not support this parameter.
    target.background = (!headless).then_some(true);
    target
}

#[cfg(target_os = "macos")]
fn background_window() -> CreateTargetParams {
    let mut target = new_tab(false);
    target.new_window = Some(true);
    target.window_state =
        Some(chromiumoxide::cdp::browser_protocol::target::WindowState::Minimized);
    target
}

#[cfg(target_os = "macos")]
async fn create_background_window(browser: &Browser) -> Res<()> {
    use chromiumoxide::cdp::browser_protocol::browser::{
        Bounds, GetWindowForTargetParams, SetWindowBoundsParams, WindowState,
    };
    let target = browser
        .execute(background_window())
        .await
        .map_err(err)?
        .result;
    let query = GetWindowForTargetParams {
        target_id: Some(target.target_id),
    };
    // macOS can acknowledge creation before minimization. Opening the work
    // tab during that transition can leave the new window in its normal state.
    for attempt in 0..10 {
        let window = browser.execute(query.clone()).await.map_err(err)?.result;
        if window.bounds.window_state == Some(WindowState::Minimized) {
            return Ok(());
        }
        if attempt == 1 {
            let bounds = Bounds {
                window_state: Some(WindowState::Minimized),
                ..Default::default()
            };
            browser
                .execute(SetWindowBoundsParams::new(window.window_id, bounds))
                .await
                .map_err(err)?;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    Err("浏览器窗口未最小化".into())
}

#[cfg(target_os = "macos")]
fn background_command(executable: &Path, profile: &Path) -> Res<tokio::process::Command> {
    let bundle = executable
        .ancestors()
        .nth(3)
        .filter(|path| path.extension().is_some_and(|ext| ext == "app"))
        .ok_or("找不到浏览器应用包")?;
    let mut data = std::ffi::OsString::from("--user-data-dir=");
    data.push(profile);
    let mut command = tokio::process::Command::new("/usr/bin/open");
    command
        .args(["-n", "-g", "-j", "-a"])
        .arg(bundle)
        .arg("--args")
        .args([
            "--no-startup-window",
            "--no-first-run",
            "--no-default-browser-check",
            "--disable-extensions",
            "--remote-debugging-port=0",
        ])
        .arg(data);
    #[cfg(test)]
    command.args([
        "--use-mock-keychain",
        "--disable-background-networking",
        "--disable-sync",
    ]);
    Ok(command)
}

#[cfg(target_os = "macos")]
async fn launch_background(
    executable: &Path,
    profile: &Path,
) -> Res<(Browser, chromiumoxide::Handler)> {
    let previous = endpoint(profile);
    let status = background_command(executable, profile)?
        .kill_on_drop(true)
        .status()
        .await
        .map_err(err)?;
    if !status.success() {
        return Err("无法在后台启动浏览器，请检查所选浏览器".into());
    }
    // LaunchServices returns before the browser has published its endpoint.
    loop {
        if let Some(ws) = endpoint(profile)
            && Some(&ws) != previous.as_ref()
            && let Ok(pair) = Browser::connect(ws).await
        {
            return Ok(pair);
        }
        tokio::time::sleep(Duration::from_millis(75)).await;
    }
}

async fn connect(paths: &Paths, launch: Launch) -> Res<Session> {
    let data = &paths.data;
    let selected = std::fs::read_to_string(paths.config.join("browser.choice")).ok();
    let chosen = detect::choose(
        &detect::installations(&data),
        selected.as_deref().map(Path::new),
    )
    .ok_or("没有可用的浏览器，请在 设置 → 联网与电脑操作 → 浏览器操控 中下载")?;
    connect_profile(paths.profile_path()?, chosen.path, launch).await
}
async fn connect_profile(profile: PathBuf, executable: PathBuf, launch: Launch) -> Res<Session> {
    std::fs::create_dir_all(&profile).map_err(err)?;
    let mut existing = None;
    if let Some(ws) = endpoint(&profile) {
        existing = timeout(Duration::from_secs(3), Browser::connect(ws))
            .await
            .ok()
            .and_then(Result::ok);
    }
    let headless = launch == Launch::Headless;
    #[cfg(target_os = "macos")]
    let cold_background = existing.is_none() && launch == Launch::Background;
    if existing.is_none() {
        if profile_locked(&profile) {
            return Err("浏览器配置目录被占用，请关闭残留的浏览器进程".into());
        }
        #[cfg(target_os = "macos")]
        if launch == Launch::Background {
            existing = Some(
                timeout(
                    Duration::from_secs(30),
                    launch_background(&executable, &profile),
                )
                .await
                .map_err(|_| "后台启动浏览器超时")??,
            );
        }
    }
    let (browser, mut handler) = if let Some(pair) = existing {
        pair
    } else {
        let config = BrowserConfig::builder()
            .viewport(None)
            .disable_default_args()
            .args(["no-first-run", "no-default-browser-check"])
            .chrome_executable(executable)
            .user_data_dir(&profile)
            .port(0);
        let conf = if headless {
            // Only run_standalone uses this with a disposable profile. Never change
            // password storage for a user's persistent or upgraded browser.
            #[cfg(target_os = "macos")]
            let config = config.args([
                "use-mock-keychain",
                "disable-background-networking",
                "disable-sync",
            ]);
            config.new_headless_mode()
        } else {
            config.with_head()
        }
        .build()?;
        timeout(Duration::from_secs(30), Browser::launch(conf))
            .await
            .map_err(|_| "启动浏览器超时")?
            .map_err(|e| format!("无法启动浏览器，请关闭残留的浏览器进程后重试：{e}"))?
    };
    let disconnected = Arc::new(AtomicBool::new(false));
    let ended = disconnected.clone();
    tauri::async_runtime::spawn(async move {
        while let Some(Ok(_)) = handler.next().await {}
        ended.store(true, Ordering::Release);
    });
    // LaunchServices can leave a visible Chrome window without activating the app.
    // Create the first window ourselves, before any tool opens its own background tab.
    // Never change the window state of a browser we reconnected to.
    #[cfg(target_os = "macos")]
    if cold_background {
        let created = timeout(Duration::from_secs(10), create_background_window(&browser))
            .await
            .map_err(|_| "创建后台浏览器窗口超时".to_owned())
            .and_then(|result| result.map_err(|e| format!("无法创建后台浏览器窗口：{e}")));
        if let Err(error) = created {
            let mut browser = browser;
            let _ = timeout(Duration::from_secs(3), browser.close()).await;
            return Err(error);
        }
    }
    Ok(Session {
        observed: HashSet::new(),
        monitors: HashMap::new(),
        snapshots: HashMap::new(),
        next_ref: 0,
        browser,
        profile,
        headless,
        last_tab: None,
        disconnected,
        owners: Owners::default(),
    })
}
async fn ensure<'a>(
    slot: &'a mut Option<Session>,
    paths: &Paths,
    launch: Launch,
) -> Res<&'a mut Session> {
    let restarted = if let Some(s) = slot.as_mut() {
        s.disconnected.load(Ordering::Acquire)
            || s.browser.try_wait().map_err(err)?.is_some()
            || match timeout(
                Duration::from_secs(3),
                s.browser.execute(GetTargetsParams::default()),
            )
            .await
            {
                Ok(Ok(targets)) => !targets
                    .result
                    .target_infos
                    .iter()
                    .any(|t| t.r#type == "page"),
                _ => true,
            }
    } else {
        false
    };
    if restarted || slot.is_none() {
        close_session(slot).await;
        *slot = Some(connect(paths, launch).await?);
    }
    if restarted && launch != Launch::Manual {
        return Err("浏览器已重新启动，之前的标签页已关闭".into());
    }
    Ok(slot.as_mut().unwrap())
}
pub async fn start(app: &AppHandle) -> Res<()> {
    let mut slot = SESSION.lock().await;
    #[cfg(target_os = "macos")]
    focus::manual_takeover();
    let session = ensure(&mut slot, &Paths::new(app)?, Launch::Manual).await?;
    timeout(Duration::from_secs(5), show_page(session))
        .await
        .map_err(|_| "等待浏览器显示超时")?
}

async fn show_page(session: &Session) -> Res<()> {
    // A freshly launched browser can publish its endpoint before the first tab.
    loop {
        let pages = session
            .browser
            .execute(GetTargetsParams::default())
            .await
            .map_err(err)?
            .result
            .target_infos;
        if let Some(target) = pages
            .into_iter()
            .filter(|t| t.r#type == "page")
            .min_by_key(|t| Some(&t.target_id) != session.last_tab.as_ref())
        {
            session
                .browser
                .execute(ActivateTargetParams::new(target.target_id))
                .await
                .map_err(err)?;
            return Ok(());
        }
        tokio::time::sleep(Duration::from_millis(75)).await;
    }
}
pub async fn stop() {
    CANCEL.send_modify(|n| *n = n.wrapping_add(1));
    let mut slot = SESSION.lock().await;
    close_session(&mut slot).await;
}
async fn close_session(slot: &mut Option<Session>) {
    if let Some(mut session) = slot.take() {
        if session.browser.try_wait().ok().flatten().is_some() {
            return;
        }
        let _ = timeout(Duration::from_secs(5), async {
            session.browser.close().await.ok();
            if matches!(session.browser.wait().await, Ok(None)) {
                // LaunchServices owns the child. Wait for Chrome to release the profile.
                while profile_locked(&session.profile) {
                    tokio::time::sleep(Duration::from_millis(75)).await;
                }
            }
        })
        .await;
    }
}

impl Owners {
    fn claim(&mut self, id: &str, owner: &str) -> Res<()> {
        if self.0.contains_key(id) {
            return Err(NOT_OWNED.into());
        }
        self.0.insert(id.into(), owner.into());
        Ok(())
    }
    fn popup(&mut self, id: &str, parent: &str) {
        if let Some(owner) = self.0.get(parent).cloned() {
            self.0.entry(id.into()).or_insert(owner);
        }
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_desktop_automation_requests_background_tabs() {
        assert_eq!(new_tab(false).background, Some(true));
        assert_eq!(new_tab(true).background, None);
        assert_eq!(new_tab(false).url, "about:blank");
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn launch_keeps_the_selected_bundle_and_profile_in_the_background() {
        let exe = Path::new("/Applications/Browser Test.app/Contents/MacOS/Browser Test");
        let profile = Path::new("/tmp/Filo profile");
        let command = background_command(exe, profile).unwrap();
        assert_eq!(command.as_std().get_program(), "/usr/bin/open");
        let args: Vec<_> = command.as_std().get_args().collect();
        assert_eq!(
            &args[..6],
            &[
                "-n",
                "-g",
                "-j",
                "-a",
                "/Applications/Browser Test.app",
                "--args"
            ]
        );
        assert!(
            args.iter()
                .any(|a| *a == "--user-data-dir=/tmp/Filo profile")
        );
        assert!(args.iter().any(|a| *a == "--remote-debugging-port=0"));
        assert!(args.iter().any(|a| *a == "--no-startup-window"));
        assert!(background_command(Path::new("/tmp/not-an-app"), profile).is_err());
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn only_the_initial_automation_window_is_minimized() {
        use chromiumoxide::cdp::browser_protocol::target::WindowState;
        let first = background_window();
        assert_eq!(first.background, Some(true));
        assert_eq!(first.new_window, Some(true));
        assert_eq!(first.window_state, Some(WindowState::Minimized));
        assert_eq!(first.url, "about:blank");
        for tab in [new_tab(true), new_tab(false)] {
            assert_eq!(tab.new_window, None);
            assert_eq!(tab.window_state, None);
        }
    }

    #[cfg(target_os = "macos")]
    #[test]
    #[ignore = "requires Chrome for Testing; briefly shows the test window for manual takeover"]
    fn macos_background_window_and_takeover() {
        use chromiumoxide::cdp::browser_protocol::browser::{
            GetWindowForTargetParams, WindowState,
        };
        use serde_json::json;
        use std::io::{Read, Write};
        let exe = PathBuf::from(std::env::var_os("FILO_TEST_BROWSER").unwrap());
        assert_eq!(exe.file_name().unwrap(), "Google Chrome for Testing");
        let server = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/", server.local_addr().unwrap());
        std::thread::spawn(move || {
            let (mut socket, _) = server.accept().unwrap();
            let mut buf = [0; 4096];
            if socket.read(&mut buf).unwrap() > 0 {
                socket
                    .write_all(
                        b"HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nConnection: close\r\n\r\n\
                    <!doctype html><title>Filo test</title><button>Check</button>\
                    <label><input id='box' type='checkbox'>Default checkbox</label>\
                    <output>Waiting</output><script>let count=0;\
                    document.querySelector('input').addEventListener('click',e=>{\
                    document.querySelector('output').textContent=\
                    (e.isTrusted && e.pointerType==='mouse'?'Mouse ':'Other ')+(++count)\
                    })</script>",
                    )
                    .unwrap();
            }
        });
        tauri::async_runtime::block_on(async {
            let profile = tempfile::tempdir().unwrap();
            let mut session = connect_profile(profile.path().to_owned(), exe, Launch::Background)
                .await
                .unwrap();
            let run = async {
                focus::during(
                    profile.path(),
                    session.call("one", "open", &json!({"url":url})),
                )
                .await?;
                let tab = session.last_tab.clone().ok_or("missing work tab")?;
                let query = GetWindowForTargetParams {
                    target_id: Some(tab.clone()),
                };
                let args = json!({"tab_id":tab.inner()});
                let tree = session.call("one", "snapshot", &args).await?;
                // A screenshot would paint the hidden tab and mask a dropped first click.
                let checkbox = session.snapshots[tab.inner()]
                    .refs
                    .iter()
                    .find(|(_, item)| item.label == "checkbox \"Default checkbox\"")
                    .map(|(id, _)| *id)
                    .ok_or("missing checkbox")?;
                let click = json!({
                    "tab_id":tab.inner(), "ref":checkbox, "element":"checkbox Default checkbox"
                });
                session.call("one", "click", &click).await?;
                let check = |snapshot: &serde_json::Value, state: &str, events: &str| {
                    let text = snapshot[0]["text"].as_str().unwrap_or_default();
                    if !text.contains(state) || !text.contains(events) {
                        return Err(format!("expected {state} and {events}, got {text}"));
                    }
                    Ok(())
                };
                check(
                    &session.call("one", "snapshot", &args).await?,
                    "checked=\"true\"",
                    "Mouse 1",
                )?;
                session
                    .call(
                        "one",
                        "locator",
                        &json!({
                            "tab_id":tab.inner(),"role":"checkbox","name":"Default checkbox",
                            "action":"click","origin":url.trim_end_matches('/')
                        }),
                    )
                    .await?;
                check(
                    &session.call("one", "snapshot", &args).await?,
                    "checked=\"false\"",
                    "Mouse 2",
                )?;
                let shot = session.call("one", "screenshot", &args).await?;
                let state = session
                    .browser
                    .execute(query.clone())
                    .await
                    .map_err(err)?
                    .result
                    .bounds
                    .window_state;
                if state != Some(WindowState::Minimized) {
                    return Err(format!(
                        "expected minimized automation window, got {state:?}"
                    ));
                }
                if !tree.to_string().contains("Check") || shot[1]["type"] != "image" {
                    return Err("missing snapshot or screenshot".to_owned());
                }
                println!(
                    "Background navigation, snapshot and screenshot passed. Requesting takeover."
                );
                focus::manual_takeover();
                show_page(&session).await?;
                let state = session
                    .browser
                    .execute(query)
                    .await
                    .map_err(err)?
                    .result
                    .bounds
                    .window_state;
                if state == Some(WindowState::Minimized) {
                    return Err("manual takeover did not restore the window".to_owned());
                }
                Ok(())
            }
            .await;
            close_session(&mut Some(session)).await;
            run.unwrap();
        });
    }

    #[test]
    fn ownership_and_release() {
        let mut owners = Owners::default();
        assert!(owners.check("a", "lead").is_err());
        owners.claim("a", "lead").unwrap();
        owners.popup("b", "a");
        owners.check("b", "lead").unwrap();
        assert!(owners.claim("a", "worker").is_err());
        assert!(owners.check("b", "worker").is_err());
        owners.release("lead");
        owners.claim("b", "worker").unwrap();
    }
}
