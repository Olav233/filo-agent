use serde::Serialize;
use serde_json::Value;
use std::collections::HashMap;
use std::fs::{self, File};
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SessionInfo {
    path: PathBuf,
    /// pi's session id; the app sets it for dispatched agents (`lead-<id>`, `lead-<id>-w<n>`).
    id: Option<String>,
    cwd: String,
    name: Option<String>,
    preview: Option<String>,
    matched_text: Option<String>,
    modified: u64,
}

pub(crate) fn root() -> PathBuf {
    super::credentials::agent_dir().join("sessions")
}

fn session_dir(cwd: &str) -> PathBuf {
    let slug = cwd
        .trim_start_matches(['/', '\\'])
        .replace(['/', '\\', ':'], "-");
    root().join(format!("--{slug}--"))
}

fn files(dir: &Path) -> impl Iterator<Item = PathBuf> {
    fs::read_dir(dir)
        .into_iter()
        .flatten()
        .filter_map(Result::ok)
        .map(|entry| entry.path())
        .filter(|p| p.extension().is_some_and(|s| s == "jsonl"))
}

fn modified(path: &Path) -> u64 {
    fs::metadata(path)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map_or(0, |t| t.as_millis() as u64)
}

/// The session header: (cwd, id).
fn header(reader: &mut impl BufRead) -> Option<(String, Option<String>)> {
    let mut line = String::new();
    reader.read_line(&mut line).ok()?;
    let data: Value = serde_json::from_str(&line).ok()?;
    if data["type"] != "session" {
        return None;
    }
    let cwd = data["cwd"].as_str()?.to_owned();
    Some((cwd, data["id"].as_str().map(str::to_owned)))
}

/// Every pi session file recorded for the project `cwd`.
pub(crate) fn project_files(cwd: &str) -> Vec<PathBuf> {
    files(&session_dir(cwd))
        .filter(|p| {
            File::open(p)
                .ok()
                .and_then(|f| header(&mut BufReader::new(f)))
                .is_some_and(|(c, _)| c == cwd)
        })
        .collect()
}

fn read_session(path: PathBuf, query: &str) -> Option<SessionInfo> {
    let mut reader = BufReader::new(File::open(&path).ok()?);
    let (cwd, id) = header(&mut reader)?;
    let mut name = None;
    let mut preview = None;
    let mut matched_text = None;
    for line in reader.lines().map_while(Result::ok) {
        // Once a message match is known we only need subsequent session renames.
        if preview.is_some()
            && (query.is_empty() || matched_text.is_some())
            && !line.contains("\"session_info\"")
        {
            continue;
        }
        let Ok(entry) = serde_json::from_str::<Value>(&line) else {
            continue;
        };
        if entry["type"] == "session_info" {
            name = entry["name"].as_str().map(str::to_owned);
            continue;
        }
        let msg = &entry["message"];
        let user = msg["role"] == "user";
        if entry["type"] != "message" || (!user && msg["role"] != "assistant") {
            continue;
        }
        let content = &msg["content"];
        let parts = content.as_str().into_iter().chain(
            content
                .as_array()
                .into_iter()
                .flatten()
                .filter(|b| b["type"] == "text")
                .filter_map(|b| b["text"].as_str()),
        );
        for part in parts {
            let text = part.trim();
            if text.is_empty() {
                continue;
            }
            if user && preview.is_none() {
                preview = Some(text.chars().take(80).collect::<String>());
            }
            if !query.is_empty() && matched_text.is_none() {
                for line in text.lines() {
                    let folded = line.to_lowercase();
                    if let Some(pos) = folded.find(query) {
                        // Case folding can change byte lengths. Use a character offset for display.
                        let chars_before = folded[..pos].chars().count();
                        matched_text = Some(
                            line.chars()
                                .skip(chars_before.saturating_sub(16))
                                .take(100)
                                .collect(),
                        );
                        break;
                    }
                }
            }
        }
    }
    if name.is_none() && preview.is_none() && matched_text.is_none() {
        return None;
    }
    if !query.is_empty()
        && matched_text.is_none()
        && !name
            .as_deref()
            .unwrap_or_default()
            .to_lowercase()
            .contains(query)
    {
        return None;
    }
    Some(SessionInfo {
        id,
        cwd,
        modified: modified(&path),
        path,
        name,
        preview,
        matched_text,
    })
}

async fn in_background<T: Send + 'static>(
    f: impl FnOnce() -> T + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(f)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub(crate) async fn list_projects(app: tauri::AppHandle) -> Result<Vec<String>, String> {
    let chat = super::chat_dir(&app)
        .ok()
        .map(|p| p.to_string_lossy().into_owned());
    let hub = super::hub::hub_dir(&app)
        .ok()
        .map(|p| p.to_string_lossy().into_owned());
    in_background(move || {
        let mut found = HashMap::new();
        for dir in fs::read_dir(root())
            .into_iter()
            .flatten()
            .filter_map(Result::ok)
        {
            for path in files(&dir.path()) {
                let Ok(file) = File::open(&path) else {
                    continue;
                };
                if let Some((cwd, _)) = header(&mut BufReader::new(file)) {
                    let time = found.entry(cwd).or_insert(0);
                    *time = (*time).max(modified(&path));
                }
            }
        }
        // Chat and hub sessions live in the app's own folders and are not projects.
        for own in [&chat, &hub].into_iter().flatten() {
            found.remove(own);
        }
        let mut dirs: Vec<_> = found.into_iter().collect();
        dirs.sort_by_key(|(_, t)| std::cmp::Reverse(*t));
        dirs.into_iter().map(|(cwd, _)| cwd).collect()
    })
    .await
}

#[tauri::command]
pub(crate) async fn list_sessions(
    app: tauri::AppHandle,
    cwd: String,
) -> Result<Vec<SessionInfo>, String> {
    if !Path::new(&cwd).is_dir() {
        return Err(format!("项目目录不存在：{cwd}"));
    }
    let archive = super::archive::Archive::read(&super::archive::path(&app)?)?;
    in_background(move || {
        if archive.projects.contains(&cwd) {
            return Vec::new();
        }
        let mut out: Vec<_> = files(&session_dir(&cwd))
            .filter(|p| !archive.sessions.contains_key(p))
            .filter_map(|p| read_session(p, ""))
            .filter(|s| s.cwd == cwd)
            .collect();
        out.sort_by_key(|s| std::cmp::Reverse(s.modified));
        out.truncate(200);
        out
    })
    .await
}

#[tauri::command]
pub(crate) async fn search_sessions(
    app: tauri::AppHandle,
    projects: Vec<String>,
    query: String,
) -> Result<Vec<SessionInfo>, String> {
    let archive = super::archive::Archive::read(&super::archive::path(&app)?)?;
    in_background(move || {
        let query = query.trim().to_lowercase();
        let mut out = Vec::new();
        if query.is_empty() {
            return out;
        }
        for cwd in projects
            .into_iter()
            .filter(|p| !archive.projects.contains(p))
        {
            out.extend(
                files(&session_dir(&cwd))
                    .filter(|p| !archive.sessions.contains_key(p))
                    .filter_map(|p| read_session(p, &query))
                    .filter(|s| s.cwd == cwd),
            );
        }
        out.sort_by_key(|s| std::cmp::Reverse(s.modified));
        out
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_session_id_from_header() {
        let dir = std::env::temp_dir().join(format!("pi-sessions-test-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let file = dir.join("2026-12-04T00-00-00-000Z_lead-abc-w2.jsonl");
        fs::write(
            &file,
            concat!(
                r#"{"type":"session","version":3,"id":"lead-abc-w2","cwd":"/ws/backend"}"#,
                "\n",
                r#"{"type":"message","message":{"role":"user","content":"调研"}}"#,
                "\n",
                r#"{"type":"session_info","name":"执行 · 调研"}"#,
                "\n",
            ),
        )
        .unwrap();
        let info = read_session(file.clone(), "").unwrap();
        fs::remove_file(&file).unwrap();
        fs::remove_dir(&dir).unwrap();
        assert_eq!(info.id.as_deref(), Some("lead-abc-w2"));
        assert_eq!(info.cwd, "/ws/backend");
        assert_eq!(info.name.as_deref(), Some("执行 · 调研"));
    }
}
