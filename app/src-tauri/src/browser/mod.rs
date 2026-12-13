pub mod channel;
pub mod detect;
mod diagnostics;
#[cfg(target_os = "macos")]
pub mod fetch;
pub mod mcp;
mod profile;
pub mod settings;
mod tools;
mod tree;
use chromiumoxide::{Browser, BrowserConfig};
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
async fn connect(paths: &Paths) -> Res<Session> {
    let data = &paths.data;
    let selected = std::fs::read_to_string(paths.config.join("browser.choice")).ok();
    let chosen = detect::choose(
        &detect::installations(&data),
        selected.as_deref().map(Path::new),
    )
    .ok_or("没有可用的浏览器，请在 设置 → 联网与电脑操作 → 浏览器操控 中下载")?;
    connect_profile(paths.profile_path()?, chosen.path, false).await
}
async fn connect_profile(profile: PathBuf, executable: PathBuf, headless: bool) -> Res<Session> {
    std::fs::create_dir_all(&profile).map_err(err)?;
    let mut existing = None;
    if let Some(ws) = endpoint(&profile) {
        existing = timeout(Duration::from_secs(3), Browser::connect(ws))
            .await
            .ok()
            .and_then(Result::ok);
    }
    let (browser, mut handler) = if let Some(pair) = existing {
        pair
    } else {
        if profile_locked(&profile) {
            return Err("浏览器配置目录被占用，请关闭残留的浏览器进程".into());
        }
        let config = BrowserConfig::builder()
            .disable_default_args()
            .args(["no-first-run", "no-default-browser-check"])
            .chrome_executable(executable)
            .user_data_dir(profile)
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
    Ok(Session {
        observed: HashSet::new(),
        monitors: HashMap::new(),
        snapshots: HashMap::new(),
        next_ref: 0,
        browser,
        disconnected,
        owners: Owners::default(),
    })
}
async fn ensure<'a>(slot: &'a mut Option<Session>, paths: &Paths) -> Res<&'a mut Session> {
    let restarted = if let Some(s) = slot.as_mut() {
        s.disconnected.load(Ordering::Acquire)
            || s.browser.try_wait().map_err(err)?.is_some()
            || match timeout(
                Duration::from_secs(3),
                s.browser.execute(
                    chromiumoxide::cdp::browser_protocol::target::GetTargetsParams::default(),
                ),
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
        *slot = Some(connect(paths).await?);
    }
    if restarted {
        return Err("浏览器已重新启动，之前的标签页已关闭".into());
    }
    Ok(slot.as_mut().unwrap())
}
pub async fn start(app: &AppHandle) -> Res<()> {
    ensure(&mut *SESSION.lock().await, &Paths::new(app)?)
        .await
        .map(|_| ())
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
            session.browser.wait().await.ok();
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
