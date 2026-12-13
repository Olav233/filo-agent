// Web search for chat and hub (中控) conversations (desktop/web-search.js), through Exa. The switch
// and the user's Exa API key live in <app config>/web-search.json, written owner-only like pi's
// auth.json. The key never goes back to the webview (it sees only whether one is saved and its last
// characters); it reaches only chat and hub processes, as EXA_API_KEY, while search is on.
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::PathBuf;
use tauri::{AppHandle, Manager};

#[derive(Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
struct Stored {
    enabled: bool,
    #[serde(skip_serializing_if = "String::is_empty")]
    api_key: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WebSearchView {
    enabled: bool,
    has_key: bool,
    /// The key's last four characters, to tell keys apart.
    key_hint: String,
}

fn path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app.path().app_config_dir().map_err(|e| format!("无法定位配置目录：{e}"))?.join("web-search.json"))
}

fn read(app: &AppHandle) -> Stored {
    path(app).ok().and_then(|p| fs::read(p).ok()).and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
}

fn view(s: &Stored) -> WebSearchView {
    let chars: Vec<char> = s.api_key.chars().collect();
    let hint = if chars.len() > 8 { chars[chars.len() - 4..].iter().collect() } else { String::new() };
    WebSearchView { enabled: s.enabled && !s.api_key.is_empty(), has_key: !s.api_key.is_empty(), key_hint: hint }
}

/// The key a chat or hub process gets, when search is on and a key is saved.
pub(crate) fn enabled_key(app: &AppHandle) -> Option<String> {
    let s = read(app);
    (s.enabled && !s.api_key.is_empty()).then_some(s.api_key)
}

#[tauri::command]
pub(crate) fn web_search_settings(app: AppHandle) -> WebSearchView {
    view(&read(&app))
}

/// Change the switch and/or the key; an empty key removes the saved one (and turns search off).
#[tauri::command]
pub(crate) fn save_web_search(app: AppHandle, enabled: Option<bool>, api_key: Option<String>) -> Result<WebSearchView, String> {
    let mut s = read(&app);
    if let Some(key) = api_key {
        let key = key.trim().to_string();
        if key.chars().any(char::is_whitespace) || key.len() > 200 { return Err("API key 格式不对。".into()); }
        s.api_key = key;
    }
    if let Some(on) = enabled { s.enabled = on; }
    if s.api_key.is_empty() { s.enabled = false; }
    let p = path(&app)?;
    if let Some(dir) = p.parent() { fs::create_dir_all(dir).map_err(|e| e.to_string())?; }
    let bytes = serde_json::to_vec_pretty(&s).map_err(|e| e.to_string())?;
    crate::credentials::write_private(&p, &bytes).map_err(|e| format!("无法保存联网搜索设置：{e}"))?;
    Ok(view(&s))
}
