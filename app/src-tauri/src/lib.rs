// Desktop features the app's binary builds on: browser and computer use, the files a user attaches,
// skills and MCP servers, and the projects an earlier Filo registered.
pub mod browser;
mod capabilities;
pub mod cua_mcp;
pub mod cua_permissions;
mod hub;
mod legacy_workspace;
pub mod window_monitor;
#[cfg(windows)]
pub mod windows_chrome;
mod workspace;

pub use capabilities::{McpExposure, McpPreference, McpPreferences, PreviewCapabilities};
pub use hub::{ProjectBrief, read_project_brief, workspace_project_settled};
pub use legacy_workspace::{
    LegacyProject, LegacyWorkspace, clean_project_note, legacy_archived_refs,
    read_legacy_archived_projects, read_legacy_projects, read_legacy_workspace,
    read_workspace_projects, validate_project_name, workspace_project_names,
};
pub use workspace::{
    ATTACHMENT_IMAGE_LIMIT, image_matches_mime, inspect_file_references, project_file_references,
    read_file_preview, read_file_reference, read_inline_image, read_pdf_preview,
    read_selected_attachment,
};

use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
#[cfg(target_os = "macos")]
use std::sync::OnceLock;
use tauri::{AppHandle, Manager};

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

pub async fn desktop_status(app: AppHandle) -> Result<serde_json::Value, String> {
    tauri::async_runtime::spawn_blocking(move || read_app_info(app))
        .await
        .map_err(|e| e.to_string())?
}

pub fn read_app_info(app: AppHandle) -> Result<serde_json::Value, String> {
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
    }))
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
