// Provider metadata belongs to this app. Secrets are stored in pi’s auth.json;
// the bundled engine obtains the enabled catalog over a private socketpair.
use serde::{Deserialize, Serialize};
use std::{
    collections::HashSet,
    fs, io,
    path::{Path, PathBuf},
};
use tauri::{AppHandle, Manager, Url};
use uuid::Uuid;

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Model {
    id: String,
    name: String,
    context_window: u64,
    max_tokens: u64,
    vision: bool,
    reasoning: bool,
    enabled: bool,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Provider {
    id: String,
    revision: u64,
    name: String,
    base_url: String,
    api: String,
    enabled: bool,
    models: Vec<Model>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Record {
    #[serde(flatten)]
    provider: Provider,
    key_ref: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct View {
    #[serde(flatten)]
    provider: Provider,
    has_key: bool,
}

#[derive(Serialize, Deserialize)]
pub(super) struct Credential {
    pub owner: String,
    pub origin: String,
    pub key: String,
}

fn clean_url(value: &str) -> Result<Url, String> {
    let url = Url::parse(value.trim()).map_err(|_| "请输入完整的 Base URL。")?;
    if !matches!(url.scheme(), "https" | "http")
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err("Base URL 须为 HTTP 或 HTTPS 地址，且不能包含凭据、查询参数或片段。".into());
    }
    Ok(url)
}

fn validate(p: &mut Provider) -> Result<(), String> {
    Uuid::parse_str(&p.id).map_err(|_| "供应商标识无效。")?;
    p.name = p.name.trim().to_string();
    if p.name.is_empty() {
        return Err("请输入供应商名称。".into());
    }
    p.base_url = clean_url(&p.base_url)?
        .as_str()
        .trim_end_matches('/')
        .to_string();
    if !matches!(
        p.api.as_str(),
        "anthropic-messages" | "openai-completions" | "openai-responses"
    ) {
        return Err("不支持此 API 格式。".into());
    }
    if p.models.is_empty() {
        return Err("请至少添加一个模型。".into());
    }
    let mut ids = HashSet::new();
    for model in &mut p.models {
        model.id = model.id.trim().to_string();
        model.name = model.name.trim().to_string();
        if model.id.is_empty() || !ids.insert(model.id.clone()) {
            return Err("模型 ID 不能为空或重复。".into());
        }
        if model.max_tokens == 0
            || model.context_window > 9_007_199_254_740_991
            || model.max_tokens > model.context_window
        {
            return Err("最大输出须为正整数，且不能超过上下文窗口。".into());
        }
    }
    Ok(())
}

fn config_path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app
        .path()
        .app_config_dir()
        .map_err(|_| "无法定位应用配置。")?
        .join("providers.json"))
}
fn records(path: &Path) -> Result<Vec<Record>, String> {
    match fs::read(path) {
        Ok(bytes) => {
            serde_json::from_slice(&bytes).map_err(|_| "第三方供应商配置格式无效。".into())
        }
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(Vec::new()),
        Err(_) => Err("无法读取第三方供应商配置。".into()),
    }
}
fn views(rows: Vec<Record>) -> Vec<View> {
    rows.into_iter()
        .map(|r| View {
            provider: r.provider,
            has_key: r.key_ref.is_some(),
        })
        .collect()
}
fn save_rows(path: &Path, rows: &[Record]) -> Result<(), String> {
    let data = serde_json::to_vec_pretty(rows).map_err(|_| "无法编码供应商配置。")?;
    super::credentials::write_private(path, &data).map_err(|_| "无法保存供应商配置。".into())
}
fn lock_config(path: &Path) -> Result<fs::File, String> {
    fs::create_dir_all(path.parent().ok_or("无法定位供应商目录。")?)
        .map_err(|_| "无法创建供应商目录。")?;
    let file = fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(path.with_extension("lock"))
        .map_err(|_| "无法打开供应商配置锁。")?;
    file.lock().map_err(|_| "无法锁定供应商配置。")?;
    Ok(file)
}
fn retire_key(account: &str) -> Result<(), String> {
    if account.starts_with(super::credentials::PREFIX) {
        super::credentials::remove(account)
    } else {
        Ok(())
    } // Leave old system entries untouched.
}

fn load_key(account: &str, provider: &Provider) -> Result<Credential, String> {
    if !account.starts_with(super::credentials::PREFIX) {
        return Err("请重新填写旧版供应商的 API Key。".into());
    }
    let credential = super::credentials::get(account)?;
    if credential.owner != provider.id
        || credential.origin
            != clean_url(&provider.base_url)?
                .origin()
                .ascii_serialization()
    {
        return Err("凭据与供应商地址不匹配。".into());
    }
    Ok(credential)
}

#[tauri::command]
pub fn list_providers(app: AppHandle) -> Result<Vec<View>, String> {
    Ok(views(records(&config_path(&app)?)?))
}

#[derive(Serialize)]
pub struct Change {
    providers: Vec<View>,
    warning: Option<String>,
}
fn finish(rows: Vec<Record>, retired: Option<String>) -> Change {
    let warning = retired.and_then(|key| retire_key(&key).err());
    Change {
        providers: views(rows),
        warning,
    }
}

#[tauri::command]
pub async fn save_provider(
    app: AppHandle,
    mut provider: Provider,
    api_key: Option<String>,
) -> Result<Change, String> {
    tauri::async_runtime::spawn_blocking(move || {
        validate(&mut provider)?;
        let path = config_path(&app)?;
        let _guard = lock_config(&path)?;
        let mut rows = records(&path)?;
        let old = rows.iter().position(|r| r.provider.id == provider.id);
        if old.map(|i| rows[i].provider.revision).unwrap_or(0) != provider.revision {
            return Err("配置已在其他窗口更新，请刷新后再编辑。".into());
        }
        let original_key = old.and_then(|i| rows[i].key_ref.clone());
        let origin = clean_url(&provider.base_url)?
            .origin()
            .ascii_serialization();
        let new_key = api_key
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        if new_key
            .as_ref()
            .is_some_and(|s| s.chars().any(char::is_control))
        {
            return Err("API Key 不能包含换行或控制字符。".into());
        }
        if let Some(i) = old {
            if original_key.is_some()
                && new_key.is_none()
                && clean_url(&rows[i].provider.base_url)?
                    .origin()
                    .ascii_serialization()
                    != origin
            {
                return Err("地址已切换到另一个服务，请为新地址重新输入 API Key。".into());
            }
        }
        let new_ref = if let Some(key) = new_key {
            let credential = Credential {
                owner: provider.id.clone(),
                origin,
                key,
            };
            Some(super::credentials::put(&credential)?)
        } else if original_key
            .as_ref()
            .is_some_and(|id| !id.starts_with(super::credentials::PREFIX))
            && provider.enabled
        {
            return Err("请重新填写旧版供应商的 API Key。".into());
        } else {
            None
        };
        provider.revision += 1;
        let row = Record {
            provider,
            key_ref: new_ref.clone().or_else(|| original_key.clone()),
        };
        if let Some(i) = old {
            rows[i] = row;
        } else {
            rows.push(row);
        }
        if let Err(e) = save_rows(&path, &rows) {
            if let Some(account) = &new_ref {
                let _ = retire_key(account);
            }
            return Err(e);
        }
        Ok(finish(rows, new_ref.and(original_key)))
    })
    .await
    .map_err(|_| "保存任务中断。")?
}

#[tauri::command]
pub async fn delete_provider(app: AppHandle, id: String, revision: u64) -> Result<Change, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let path = config_path(&app)?;
        let _guard = lock_config(&path)?;
        let mut rows = records(&path)?;
        let i = rows
            .iter()
            .position(|r| r.provider.id == id && r.provider.revision == revision)
            .ok_or("配置已改变，请刷新后重试。")?;
        let old = rows.remove(i);
        save_rows(&path, &rows)?;
        Ok(finish(rows, old.key_ref))
    })
    .await
    .map_err(|_| "移除任务中断。")?
}

#[cfg(target_os = "macos")]
pub fn connect_engine(
    cmd: &mut std::process::Command,
    app: AppHandle,
) -> Result<std::os::unix::net::UnixStream, String> {
    use std::os::{
        fd::AsRawFd,
        unix::{net::UnixStream, process::CommandExt},
    };
    let (host, engine) = UnixStream::pair().map_err(|_| "无法建立供应商通道。")?;
    let fd = engine.as_raw_fd();
    cmd.env("PI_DESKTOP_PROVIDER_FD", fd.to_string());
    // Set inheritance in the pi child only; no other child of the desktop app gets this socket.
    unsafe {
        cmd.pre_exec(move || {
            if libc::fcntl(fd, libc::F_SETFD, 0) < 0 {
                return Err(io::Error::last_os_error());
            }
            Ok(())
        });
    }
    std::thread::spawn(move || serve_catalog(host, &app));
    Ok(engine)
}

#[cfg(any(windows, target_os = "macos"))]
pub(crate) fn serve_catalog(mut host: impl std::io::Read + std::io::Write, app: &AppHandle) {
    while host.read_exact(&mut [0u8; 1]).is_ok() {
        let payload = match engine_catalog(app) {
            Ok((providers, warnings)) => {
                serde_json::json!({ "providers":providers, "warnings":warnings })
            }
            Err(reason) => serde_json::json!({ "error":reason }),
        };
        let Ok(bytes) = serde_json::to_vec(&payload) else {
            break;
        };
        let Ok(size) = u32::try_from(bytes.len()) else {
            break;
        };
        if host
            .write_all(&size.to_be_bytes())
            .and_then(|_| host.write_all(&bytes))
            .is_err()
        {
            break;
        }
    }
}

#[cfg(any(windows, target_os = "macos"))]
fn engine_catalog(app: &AppHandle) -> Result<(Vec<serde_json::Value>, Vec<String>), String> {
    let path = config_path(app)?;
    if !path.exists() {
        return Ok((Vec::new(), Vec::new()));
    }
    let _guard = lock_config(&path)?;
    let mut out = Vec::new();
    let mut warnings = Vec::new();
    for row in records(&path)? {
        let mut p = row.provider;
        if !p.enabled || !p.models.iter().any(|m| m.enabled) {
            continue;
        }
        validate(&mut p)?;
        p.models.retain(|m| m.enabled);
        let key = if let Some(account) = row.key_ref {
            let credential = match load_key(&account, &p) {
                Ok(credential) => credential,
                Err(e) => {
                    warnings.push(format!("{}：{e}", p.name));
                    continue;
                }
            };
            credential.key
        } else {
            "pi-no-key".to_string()
        };
        out.push(serde_json::json!({ "provider":p, "key":key }));
    }
    Ok((out, warnings))
}
