use super::*;
use serde_json::{Value, json};
use std::{
    fs,
    io::{ErrorKind, Write},
};
pub(super) fn write(path: &Path, bytes: &[u8]) -> Res<()> {
    let dir = path.parent().ok_or("配置路径无效")?;
    fs::create_dir_all(dir).map_err(err)?;
    let mut file = tempfile::NamedTempFile::new_in(dir).map_err(err)?;
    file.write_all(bytes).map_err(err)?;
    file.persist(path).map_err(err)?;
    Ok(())
}
fn remove(path: &Path) -> Res<()> {
    match fs::remove_file(path) {
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(()),
        r => r.map_err(err),
    }
}
#[tauri::command]
pub fn browser_settings(app: AppHandle) -> Res<Value> {
    let paths = Paths::new(&app)?;
    let profile_choice = paths.profile_choice()?;
    let profile = profile_choice != "pending" && paths.profile_path()?.is_dir();
    let data = paths.data;
    let list = detect::installations(&data);
    let choice = fs::read_to_string(config(&app)?.join("browser.choice")).ok();
    let selected = detect::choose(&list, choice.as_deref().map(Path::new)).map(|b| b.path);
    Ok(
        json!({"enabled":flag(&app)?.exists(),"browsers":list,"selected":selected,"profile":profile,"profileChoice":profile_choice}),
    )
}
fn enable(paths: &Paths, choice: Option<&str>) -> Res<()> {
    paths.select_profile(choice)?;
    write(&paths.flag(), b"")
}

#[tauri::command]
pub async fn browser_enable(app: AppHandle, enabled: bool, profile: Option<String>) -> Res<()> {
    if enabled {
        enable(&Paths::new(&app)?, profile.as_deref())
    } else {
        remove(&flag(&app)?)?;
        stop().await;
        Ok(())
    }
}
#[tauri::command]
pub async fn browser_choose(app: AppHandle, path: PathBuf) -> Res<()> {
    if !detect::installations(&data(&app)?)
        .iter()
        .any(|b| b.path == path)
    {
        return Err("所选浏览器不可用".into());
    }
    write(
        &config(&app)?.join("browser.choice"),
        path.to_string_lossy().as_bytes(),
    )?;
    stop().await;
    Ok(())
}
#[tauri::command]
pub async fn browser_open(app: AppHandle) -> Res<()> {
    start(&app).await
}
#[tauri::command]
pub async fn browser_clear(app: AppHandle) -> Res<()> {
    stop().await;
    let slot = SESSION.lock().await;
    let profile = Paths::new(&app)?.profile_path()?;
    if slot.is_some() || profile_locked(&profile) {
        return Err("请先关闭使用此配置的浏览器".into());
    }
    if profile.exists() {
        fs::remove_dir_all(profile).map_err(err)?;
    }
    Ok(())
}

#[cfg(test)]
mod upgrade_tests {
    use super::*;

    fn paths(root: &Path) -> Paths {
        Paths {
            data: root.join("automation/browser"),
            config: root.join("automation/config"),
            legacy_profile: Some(root.join("browser/profile")),
        }
    }

    #[test]
    fn first_enable_requires_a_decision_and_never_reassigns_a_profile() {
        let root = tempfile::tempdir().unwrap();
        let paths = paths(root.path());
        let legacy = paths.legacy_profile.clone().unwrap();
        fs::create_dir_all(&legacy).unwrap();
        fs::write(legacy.join("marker"), b"retained").unwrap();
        assert_eq!(paths.profile_choice().unwrap(), "pending");
        assert!(paths.profile_path().is_err());
        for invalid in [None, Some("/tmp/other"), Some("unknown")] {
            assert!(enable(&paths, invalid).is_err());
            assert!(!paths.flag().exists());
        }
        enable(&paths, Some("fresh")).unwrap();
        assert!(paths.flag().exists());
        assert_eq!(paths.profile_path().unwrap(), paths.data.join("profile"));
        assert!(enable(&paths, Some("legacy")).is_err());
        remove(&paths.flag()).unwrap();
        enable(&paths, None).unwrap();
        assert_eq!(paths.profile_choice().unwrap(), "fresh");
        assert_eq!(fs::read(legacy.join("marker")).unwrap(), b"retained");
    }

    #[test]
    fn explicit_reuse_persists_and_previews_cannot_use_the_old_profile() {
        let root = tempfile::tempdir().unwrap();
        let target = paths(root.path());
        let legacy = target.legacy_profile.clone().unwrap();
        fs::create_dir_all(&legacy).unwrap();
        enable(&target, Some("legacy")).unwrap();
        let reopened = paths(root.path());
        assert_eq!(reopened.profile_path().unwrap(), legacy);
        assert!(!target.data.join("profile").exists());
        let preview = Paths {
            legacy_profile: None,
            ..reopened
        };
        assert_eq!(
            preview.profile_path().unwrap(),
            preview.data.join("profile")
        );
        assert!(enable(&preview, Some("legacy")).is_err());
    }

    #[test]
    fn fresh_installs_need_no_prompt_and_new_profiles_are_kept() {
        let root = tempfile::tempdir().unwrap();
        let target = paths(root.path());
        assert_eq!(target.profile_choice().unwrap(), "fresh");
        enable(&target, None).unwrap();
        remove(&target.flag()).unwrap();
        fs::create_dir_all(target.legacy_profile.as_ref().unwrap()).unwrap();
        assert_eq!(target.profile_choice().unwrap(), "fresh");
    }

    #[cfg(unix)]
    #[test]
    fn symlinked_profiles_never_receive_access() {
        let root = tempfile::tempdir().unwrap();
        let target = paths(root.path());
        let external = tempfile::tempdir().unwrap();
        std::os::unix::fs::symlink(external.path(), root.path().join("browser")).unwrap();
        assert!(enable(&target, Some("legacy")).is_err());
        assert!(!target.flag().exists());
        enable(&target, Some("fresh")).unwrap();
        assert_eq!(target.profile_path().unwrap(), target.data.join("profile"));
    }
}
