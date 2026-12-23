// Custom provider revisions have their own credential ids. Commit the new
// credential before publishing its metadata, then retire the old credential.
use serde_json::{Map, Value, json};
use std::{
    fs,
    io::{self, Write},
    path::{Path, PathBuf},
    thread,
    time::{Duration, Instant},
};
use uuid::Uuid;

pub const PREFIX: &str = "pi-desktop-key-";

pub fn agent_dir() -> PathBuf {
    let home = super::home();
    let dir = match std::env::var("PI_CODING_AGENT_DIR")
        .ok()
        .filter(|v| !v.is_empty())
    {
        Some(v) if v == "~" => home,
        Some(v) if v.starts_with("~/") => home.join(&v[2..]),
        Some(v) => PathBuf::from(v),
        None => home.join(".pi/agent"),
    };
    if dir.is_absolute() {
        dir
    } else {
        std::env::current_dir()
            .unwrap_or_else(|_| super::home())
            .join(dir)
    }
}

fn auth_path() -> PathBuf {
    agent_dir().join("auth.json")
}

pub fn write_private(path: &Path, bytes: &[u8]) -> Result<(), io::Error> {
    use std::fs::OpenOptions;
    let temp = path.with_extension(format!("{}.tmp", Uuid::new_v4()));
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(&temp)?;
    let result = file
        .write_all(bytes)
        .and_then(|_| file.sync_all())
        .and_then(|_| fs::rename(&temp, path));
    if result.is_err() {
        let _ = fs::remove_file(&temp);
    }
    result
}

struct AuthLock(PathBuf);
impl Drop for AuthLock {
    fn drop(&mut self) {
        let _ = fs::remove_dir(&self.0);
    }
}

// pi 1.7 uses proper-lockfile on the canonical auth.json path. Use that same
// directory lock so an OAuth token refresh cannot be lost to a desktop edit.
fn locked<T>(
    path: &Path,
    op: impl FnOnce(&mut Map<String, Value>) -> Result<(T, bool), String>,
) -> Result<T, String> {
    let parent = path.parent().ok_or("无法定位 pi 凭据目录。")?;
    let mut dirs = fs::DirBuilder::new();
    dirs.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        dirs.mode(0o700);
    }
    dirs.create(parent).map_err(|_| "无法创建 pi 凭据目录。")?;
    if !path.exists() {
        // Publish a complete empty object without overwriting a concurrent creator.
        let temp = parent.join(format!(".auth-init-{}", Uuid::new_v4()));
        write_private(&temp, b"{}").map_err(|_| "无法创建 pi 凭据文件。")?;
        let result = fs::hard_link(&temp, path);
        let _ = fs::remove_file(temp);
        if let Err(e) = result
            && e.kind() != io::ErrorKind::AlreadyExists
        {
            return Err("无法初始化 pi 凭据。".into());
        }
    }
    let target = path.canonicalize().map_err(|_| "无法定位 pi 凭据文件。")?;
    let lock = PathBuf::from({
        let mut name = target.as_os_str().to_owned();
        name.push(".lock");
        name
    });
    let start = Instant::now();
    loop {
        match fs::create_dir(&lock) {
            Ok(()) => break,
            Err(e)
                if e.kind() == io::ErrorKind::AlreadyExists
                    && start.elapsed() < Duration::from_secs(5) =>
            {
                thread::sleep(Duration::from_millis(25))
            }
            Err(_) => return Err("pi 凭据文件正在使用或无法加锁，请稍后重试。".into()),
        }
    }
    let _guard = AuthLock(lock);
    let bytes = fs::read(&target).map_err(|_| "无法读取 pi 凭据。")?;
    let mut data: Map<String, Value> =
        serde_json::from_slice(bytes.strip_prefix(&[0xef, 0xbb, 0xbf]).unwrap_or(&bytes))
            .map_err(|_| "auth.json 格式无效，请检查原文件。")?;
    let (result, changed) = op(&mut data)?;
    if changed {
        let bytes = serde_json::to_vec_pretty(&data).map_err(|_| "无法编码凭据。")?;
        write_private(&target, &bytes).map_err(|_| "无法保存 pi 凭据。")?;
    }
    Ok(result)
}

pub fn put(credential: &super::providers::Credential) -> Result<String, String> {
    let id = format!("{PREFIX}{}", Uuid::new_v4());
    // pi interprets a leading ! and dollar substitutions in stored keys.
    let mut literal = credential.key.replace('$', "$$");
    if literal.starts_with('!') {
        literal.insert(0, '$');
    }
    locked(&auth_path(), |data| {
        data.insert(id.clone(), json!({"type":"api_key", "key":literal, "owner":credential.owner, "origin":credential.origin}));
        Ok((id, true))
    })
}

pub fn get(id: &str) -> Result<super::providers::Credential, String> {
    locked(&auth_path(), |data| {
        let mut cred: super::providers::Credential =
            serde_json::from_value(data.get(id).cloned().unwrap_or(Value::Null))
                .map_err(|_| "凭据缺失，请在模型设置中重新输入 API Key。")?;
        cred.key = cred
            .key
            .strip_prefix("$!")
            .map(|tail| format!("!{tail}"))
            .unwrap_or(cred.key)
            .replace("$$", "$");
        Ok((cred, false))
    })
}

pub fn remove(id: &str) -> Result<(), String> {
    if !id.starts_with(PREFIX) {
        return Err("无效的桌面凭据引用。".into());
    }
    locked(&auth_path(), |data| {
        let changed = data.remove(id).is_some();
        Ok(((), changed))
    })
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::os::unix::fs::{PermissionsExt, symlink};

    #[test]
    fn shared_store_serializes_aliases_and_preserves_unrelated_records() {
        let dir = std::env::temp_dir().join(Uuid::new_v4().to_string());
        let path = dir.join("auth.json");
        locked(&path, |rows| {
            rows.insert(
                "untouched".into(),
                json!({"type":"api_key","env":{"REGION":"fixture"}}),
            );
            Ok(((), true))
        })
        .unwrap();
        let alias = dir.join("alias.json");
        symlink(&path, &alias).unwrap();
        thread::scope(|scope| {
            for i in 0..8 {
                let path = if i % 2 == 0 { &path } else { &alias };
                scope.spawn(move || {
                    locked(path, |rows| {
                        rows.insert(format!("fixture-{i}"), json!({"type":"api_key"}));
                        Ok(((), true))
                    })
                    .unwrap()
                });
            }
        });
        let rows: Map<String, Value> = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        assert_eq!(rows.len(), 9);
        assert_eq!(rows["untouched"]["env"]["REGION"], "fixture");
        assert_eq!(
            fs::metadata(&path).unwrap().permissions().mode() & 0o777,
            0o600
        );
        assert!(alias.is_symlink());
        fs::write(&path, b"broken fixture").unwrap();
        assert!(locked(&path, |_| Ok(((), true))).is_err());
        assert_eq!(fs::read(&path).unwrap(), b"broken fixture");
        fs::remove_dir_all(dir).unwrap();
    }
}
