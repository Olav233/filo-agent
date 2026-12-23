// Desktop helpers that work on files directly: read-only session previews,
// session rename/trash, project file listing for @ mentions, dropped images
// and Markdown export.
use serde::Serialize;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::fs::{self, File, OpenOptions};
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::{SystemTime, UNIX_EPOCH};

async fn in_background<T: Send + 'static>(
    f: impl FnOnce() -> T + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(f)
        .await
        .map_err(|e| e.to_string())
}

/// Only session files inside pi's session directory may be renamed, trashed or previewed.
fn session_file(path: &str) -> Result<PathBuf, String> {
    let file = Path::new(path)
        .canonicalize()
        .map_err(|_| "会话文件不存在。")?;
    let root = super::sessions::root()
        .canonicalize()
        .map_err(|_| "无法定位会话目录。")?;
    if !file.starts_with(&root) || file.extension().is_none_or(|e| e != "jsonl") {
        return Err("只能操作 pi 会话目录中的会话文件。".into());
    }
    Ok(file)
}

fn entries(path: &Path) -> Result<Vec<Value>, String> {
    let file = File::open(path).map_err(|_| "无法读取会话文件。")?;
    Ok(BufReader::new(file)
        .lines()
        .map_while(Result::ok)
        .filter_map(|line| serde_json::from_str::<Value>(&line).ok())
        .filter(|e| e["type"] != "session")
        .collect())
}

/// Messages on the active branch (pi treats the last appended entry as the leaf).
/// Unlike get_messages this keeps compacted history, with a divider where compaction happened.
fn session_view(file: &Path) -> Result<Vec<Value>, String> {
    let all = entries(file)?;
    let by_id: HashMap<&str, &Value> = all
        .iter()
        .filter_map(|e| e["id"].as_str().map(|id| (id, e)))
        .collect();
    let mut chain = Vec::new();
    let mut cursor = all.iter().rev().find(|e| e["id"].is_string());
    while let Some(entry) = cursor {
        chain.push(entry);
        if chain.len() > all.len() {
            break;
        }
        cursor = entry["parentId"]
            .as_str()
            .and_then(|id| by_id.get(id).copied());
    }
    chain.reverse();
    let mut out = Vec::new();
    for entry in chain {
        match entry["type"].as_str() {
            Some("message") if entry["message"]["role"] != "system" => out.push(entry["message"].clone()),
            Some("compaction") => out.push(json!({ "role": "compactionSummary", "summary": entry["summary"] })),
            Some("branch_summary") => out.push(json!({ "role": "branchSummary", "summary": entry["summary"] })),
            Some("custom_message") => out.push(json!({ "role": "custom", "display": entry["display"], "content": entry["content"] })),
            _ => {}
        }
    }
    Ok(out)
}

/// Messages on the active branch (pi treats the last appended entry as the leaf).
/// Unlike get_messages this keeps compacted history, with a divider where compaction happened.
#[tauri::command]
pub(crate) async fn read_session_view(path: String) -> Result<Vec<Value>, String> {
    let file = session_file(&path)?;
    in_background(move || session_view(&file)).await?
}

fn append_name(file: &Path, name: &str) -> Result<(), String> {
    let parent = entries(file)?
        .iter()
        .rev()
        .find_map(|e| e["id"].as_str().map(str::to_owned));
    let id = uuid::Uuid::new_v4().simple().to_string()[..8].to_owned();
    let entry = json!({ "type": "session_info", "id": id, "parentId": parent, "timestamp": iso_now(), "name": name });
    let mut out = OpenOptions::new()
        .append(true)
        .open(file)
        .map_err(|_| "无法写入会话文件。")?;
    writeln!(out, "{entry}").map_err(|_| "无法写入会话文件。".to_owned())
}

pub(crate) fn iso_now() -> String {
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default();
    let (secs, ms) = (now.as_secs() as i64, now.subsec_millis());
    let (days, rem) = (secs.div_euclid(86_400), secs.rem_euclid(86_400));
    // Civil date from days since 1970-01-01 (Howard Hinnant's algorithm).
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}.{ms:03}Z",
        rem / 3600,
        rem % 3600 / 60,
        rem % 60
    )
}

/// Rename a session that is not loaded in the running pi process by appending a
/// `session_info` entry, the same record pi writes for `/name`.
#[tauri::command]
pub(crate) async fn rename_session(path: String, name: String) -> Result<(), String> {
    let file = session_file(&path)?;
    let name = name.trim().to_owned();
    if name.is_empty() {
        return Err("名称不能为空。".into());
    }
    in_background(move || append_name(&file, &name)).await?
}

/// Move a session file to the macOS Trash so it can still be recovered.
#[tauri::command]
pub(crate) async fn trash_session(path: String) -> Result<(), String> {
    let file = session_file(&path)?;
    in_background(move || move_to_trash(&[file])).await?
}

/// Move files to the system trash (recoverable), all in one go.
pub(crate) fn move_to_trash(files: &[PathBuf]) -> Result<(), String> {
    if files.is_empty() {
        return Ok(());
    }
    let ctx = trash::TrashContext::default();
    #[cfg(target_os = "macos")]
    let ctx = {
        let mut ctx = ctx;
        use trash::macos::{DeleteMethod, TrashContextExtMacos};
        ctx.set_delete_method(DeleteMethod::NsFileManager);
        ctx
    };
    ctx.delete_all(files).map_err(|e| {
        format!(
            "无法移到{}：{e}",
            if cfg!(windows) {
                "回收站"
            } else {
                "废纸篓"
            }
        )
    })
}

const SKIP_DIRS: &[&str] = &[
    "node_modules",
    "target",
    "dist",
    "build",
    "out",
    "coverage",
    "__pycache__",
    "venv",
    ".venv",
    "vendor",
    "Pods",
    "DerivedData",
];
const FILE_LIMIT: usize = 20_000;

fn walk(root: &Path, dir: &Path, out: &mut Vec<String>) {
    let Ok(read) = fs::read_dir(dir) else { return };
    for entry in read.filter_map(Result::ok) {
        if out.len() >= FILE_LIMIT {
            return;
        }
        let name = entry.file_name();
        let name = name.to_string_lossy();
        if name.starts_with('.') {
            continue;
        }
        let Ok(kind) = entry.file_type() else {
            continue;
        };
        let path = entry.path();
        if kind.is_dir() {
            if !SKIP_DIRS.contains(&name.as_ref()) {
                walk(root, &path, out);
            }
        } else if kind.is_file() {
            if let Ok(rel) = path.strip_prefix(root) {
                out.push(rel.to_string_lossy().into_owned());
            }
        }
    }
}

/// Project-relative file paths for @ mentions. Git projects honor .gitignore.
#[tauri::command]
pub(crate) async fn list_project_files(cwd: String) -> Result<Vec<String>, String> {
    let root = PathBuf::from(&cwd);
    if !root.is_dir() {
        return Err(format!("项目目录不存在：{cwd}"));
    }
    in_background(move || list_file_paths(&root)).await
}

fn list_file_paths(root: &Path) -> Vec<String> {
    let git = crate::background_command("git")
        .args([
            "-c",
            "core.fsmonitor=false",
            "--no-optional-locks",
            "ls-files",
            "-z",
            "--cached",
            "--others",
            "--exclude-standard",
        ])
        .current_dir(root)
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
        .ok()
        .filter(|output| output.status.success());
    if let Some(output) = git {
        return String::from_utf8_lossy(&output.stdout)
            .split('\0')
            .filter(|path| !path.is_empty())
            .take(FILE_LIMIT)
            .map(str::to_owned)
            .collect();
    }
    let mut files = Vec::new();
    walk(root, root, &mut files);
    files
}

#[cfg(feature = "desktop-preview")]
pub fn project_file_references(root: &Path) -> Result<Vec<String>, String> {
    use std::path::Component;

    if root.canonicalize().as_deref().ok() != Some(root) || !root.is_dir() {
        return Err("项目目录已变更或不可用。".into());
    }
    let mut files: Vec<_> = list_file_paths(root)
        .into_iter()
        .filter_map(|file| {
            let path = Path::new(&file);
            let components = path
                .components()
                .map(|component| match component {
                    Component::Normal(name) => name.to_str(),
                    _ => None,
                })
                .collect::<Option<Vec<_>>>()?;
            let resolved = root.join(path).canonicalize().ok()?;
            (resolved.starts_with(root) && resolved.is_file()).then(|| components.join("/"))
        })
        .collect();
    files.sort_unstable();
    files.dedup();
    Ok(files)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ImageData {
    data: String,
    mime_type: String,
}

pub const ATTACHMENT_IMAGE_LIMIT: usize = 20 * 1024 * 1024;

fn image_mime(path: &Path) -> Option<&'static str> {
    match path.extension()?.to_str()?.to_ascii_lowercase().as_str() {
        "png" => Some("image/png"),
        "jpg" | "jpeg" => Some("image/jpeg"),
        "webp" => Some("image/webp"),
        "gif" => Some("image/gif"),
        _ => None,
    }
}

pub fn image_matches_mime(mime: &str, bytes: &[u8]) -> bool {
    match mime {
        "image/png" => bytes.starts_with(b"\x89PNG\r\n\x1a\n"),
        "image/jpeg" => bytes.starts_with(b"\xff\xd8\xff"),
        "image/webp" => bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP"),
        "image/gif" => bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a"),
        _ => false,
    }
}

const BASE64: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
fn base64(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let n = (u32::from(chunk[0]) << 16)
            | (u32::from(*chunk.get(1).unwrap_or(&0)) << 8)
            | u32::from(*chunk.get(2).unwrap_or(&0));
        for i in 0..4 {
            out.push(if i <= chunk.len() {
                BASE64[(n >> (18 - 6 * i)) as usize & 63] as char
            } else {
                '='
            });
        }
    }
    out
}

/// Read an image dropped onto the window. Other file types are referenced by path instead.
#[tauri::command]
pub(crate) async fn read_image(path: String) -> Result<ImageData, String> {
    in_background(move || {
        let path = PathBuf::from(path);
        let mime = image_mime(&path).ok_or("仅支持 PNG、JPEG、WebP 和 GIF 图片。")?;
        read_image_data(&path, mime)
    })
    .await?
}

fn read_image_data(path: &Path, mime: &str) -> Result<ImageData, String> {
    let bytes = read_bounded_file(
        path,
        ATTACHMENT_IMAGE_LIMIT,
        "无法读取图片。",
        "图片超过 20 MB。",
    )?;
    if !image_matches_mime(mime, &bytes) {
        return Err("图片内容与文件格式不符。".into());
    }
    Ok(ImageData {
        data: base64(&bytes),
        mime_type: mime.into(),
    })
}

#[derive(Serialize)]
pub(crate) struct PathInfo {
    path: String,
    dir: bool,
    size: u64,
    exists: bool,
}

fn path_info(path: String, metadata: Option<fs::Metadata>) -> PathInfo {
    PathInfo {
        dir: metadata.as_ref().is_some_and(|meta| meta.is_dir()),
        size: metadata.as_ref().map_or(0, |meta| meta.len()),
        exists: metadata.is_some(),
        path,
    }
}

/// Kind and size of dropped or picked paths, for attachment tiles.
#[tauri::command]
pub(crate) async fn inspect_paths(paths: Vec<String>) -> Result<Vec<PathInfo>, String> {
    in_background(move || {
        paths
            .into_iter()
            .map(|path| {
                let metadata = fs::metadata(&path).ok();
                path_info(path, metadata)
            })
            .collect()
    })
    .await
}

#[cfg(feature = "desktop-preview")]
pub fn inspect_file_references(paths: Vec<String>) -> Value {
    let info: Vec<_> = paths
        .into_iter()
        .map(|path| {
            let local = Path::new(&path);
            let metadata = local
                .is_absolute()
                .then(|| fs::metadata(local).ok())
                .flatten()
                .filter(|meta| meta.is_file() || meta.is_dir());
            path_info(path, metadata)
        })
        .collect();
    json!(info)
}

#[derive(Serialize)]
pub(crate) struct TextFile {
    path: String,
    text: Option<String>,
    error: Option<String>,
}

const TEXT_LIMIT: usize = 200 * 1024;

fn read_bounded_file(
    path: &Path,
    limit: usize,
    unreadable: &str,
    too_large: &str,
) -> Result<Vec<u8>, String> {
    let metadata = fs::metadata(path).map_err(|_| unreadable)?;
    if !metadata.is_file() {
        return Err(unreadable.into());
    }
    if metadata.len() > limit as u64 {
        return Err(too_large.into());
    }

    let file = File::open(path).map_err(|_| unreadable)?;
    let mut bytes = Vec::new();
    file.take(limit as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| unreadable)?;
    if bytes.len() > limit {
        return Err(too_large.into());
    }
    Ok(bytes)
}

fn read_text(path: &Path) -> Result<String, String> {
    if path.is_dir() {
        return Err("对话模式不能附加文件夹".into());
    }
    let bytes = read_bounded_file(path, TEXT_LIMIT, "无法读取文件", "文件超过 200 KB")?;
    if bytes.contains(&0) {
        return Err("不是文本文件".into());
    }
    String::from_utf8(bytes).map_err(|_| "不是 UTF-8 文本文件".into())
}

#[cfg(feature = "desktop-preview")]
pub fn read_file_reference(path: &Path) -> Result<String, String> {
    if !path.is_absolute() {
        return Err("请选择有效的本机文件。".into());
    }
    read_text(path)
}

/// Text of files attached in chat mode, where pi has no tools to read them itself.
#[tauri::command]
pub(crate) async fn read_text_files(paths: Vec<String>) -> Result<Vec<TextFile>, String> {
    in_background(move || {
        paths
            .into_iter()
            .map(|path| match read_text(Path::new(&path)) {
                Ok(text) => TextFile {
                    path,
                    text: Some(text),
                    error: None,
                },
                Err(error) => TextFile {
                    path,
                    text: None,
                    error: Some(error),
                },
            })
            .collect()
    })
    .await
}

#[cfg(feature = "desktop-preview")]
pub fn read_selected_attachment(path: &Path, inline_text: bool) -> Result<Value, String> {
    if !path.is_absolute() || path.to_str().is_none() {
        return Err("无法读取附件路径。".into());
    }
    let meta = fs::metadata(path).map_err(|_| "无法读取附件。")?;
    if meta.is_file()
        && let Some(mime) = image_mime(path)
    {
        match read_image_data(path, mime) {
            Ok(image) => {
                return Ok(json!({
                    "kind": "image", "path": path, "data": image.data, "mimeType": image.mime_type,
                }));
            }
            Err(error) if inline_text => return Err(error),
            Err(_) => {}
        }
    }
    if !meta.is_file() && !meta.is_dir() {
        return Err("只能添加普通文件或文件夹。".into());
    }
    let mut attachment =
        json!({"kind":"file", "path":path, "dir":meta.is_dir(), "size":meta.len()});
    if inline_text {
        attachment["text"] = json!(read_text(path)?);
    }
    Ok(attachment)
}

/// 另存为 on a file reference: copy the file to where the user chose in the save dialog.
#[tauri::command]
pub(crate) async fn copy_file(from: String, to: String) -> Result<(), String> {
    in_background(move || {
        let src = PathBuf::from(&from);
        if !src.is_file() {
            return Err("只能另存文件。".to_string());
        }
        if Path::new(&to) == src.as_path() {
            return Ok(());
        }
        fs::copy(&src, &to)
            .map(|_| ())
            .map_err(|e| format!("无法保存文件：{e}"))
    })
    .await?
}

/// Write an exported Markdown transcript to the path the user chose in the save dialog.
#[tauri::command]
pub(crate) async fn export_markdown(path: String, content: String) -> Result<(), String> {
    let path = PathBuf::from(path);
    if path.extension().is_none_or(|e| e != "md") {
        return Err("请保存为 .md 文件。".into());
    }
    in_background(move || fs::write(&path, content).map_err(|e| format!("无法保存文件：{e}")))
        .await?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(feature = "desktop-preview")]
    #[test]
    fn project_file_references_are_relative_and_stay_inside_the_selected_folder() {
        let fixture = tempfile::tempdir().unwrap();
        let temp = fixture.path().canonicalize().unwrap();
        let root = temp.join("project");
        for directory in [root.join("src"), root.join("node_modules")] {
            fs::create_dir_all(directory).unwrap();
        }
        fs::write(root.join("src").join("配置 表.txt"), "sample").unwrap();
        fs::write(root.join("node_modules").join("generated.txt"), "").unwrap();
        fs::write(root.join("ignored.txt"), "").unwrap();
        fs::write(root.join(".gitignore"), "ignored.txt\nnode_modules/\n").unwrap();
        fs::write(temp.join("outside.txt"), "outside fixture").unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(temp.join("outside.txt"), root.join("shortcut.txt")).unwrap();
        let plain = project_file_references(&root).unwrap();
        assert_eq!(plain, ["ignored.txt", "src/配置 表.txt"]);

        let git = crate::background_command("git")
            .args(["init", "-q"])
            .current_dir(&root)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
        if git.is_ok_and(|status| status.success()) {
            let files = project_file_references(&root).unwrap();
            assert_eq!(files, [".gitignore", "src/配置 表.txt"]);
        }
    }

    #[test]
    fn encodes_base64() {
        assert_eq!(base64(b""), "");
        assert_eq!(base64(b"f"), "Zg==");
        assert_eq!(base64(b"fo"), "Zm8=");
        assert_eq!(base64(b"foo"), "Zm9v");
        assert_eq!(base64(b"foobar"), "Zm9vYmFy");
    }
    #[test]
    fn previews_active_branch_and_renames() {
        let dir = std::env::temp_dir().join(format!("pi-view-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let file = dir.join("s.jsonl");
        let lines = [
            r#"{"type":"session","version":3,"id":"x","cwd":"/p"}"#,
            r#"{"type":"message","id":"s","parentId":null,"message":{"role":"system","content":""}}"#,
            r#"{"type":"message","id":"a","parentId":"s","message":{"role":"user","content":"one"}}"#,
            r#"{"type":"message","id":"b","parentId":"a","message":{"role":"assistant","content":[{"type":"text","text":"r1"}]}}"#,
            r#"{"type":"message","id":"c","parentId":"b","message":{"role":"user","content":"abandoned"}}"#,
            r#"{"type":"compaction","id":"k","parentId":"b","summary":"sum","firstKeptEntryId":"b"}"#,
            r#"{"type":"message","id":"e","parentId":"k","message":{"role":"user","content":"two"}}"#,
            "not json",
        ];
        fs::write(&file, lines.join("\n")).unwrap();
        let view = session_view(&file).unwrap();
        let roles: Vec<_> = view
            .iter()
            .map(|m| m["role"].as_str().unwrap().to_owned())
            .collect();
        assert_eq!(roles, ["user", "assistant", "compactionSummary", "user"]);
        assert_eq!(view[3]["content"], "two");
        fs::write(&file, lines[..7].join("\n") + "\n").unwrap();
        append_name(&file, "新名字").unwrap();
        let last = entries(&file).unwrap().pop().unwrap();
        assert_eq!(last["type"], "session_info");
        assert_eq!(last["parentId"], "e");
        assert_eq!(last["name"], "新名字");
        assert_eq!(
            session_view(&file).unwrap().len(),
            4,
            "rename keeps the branch"
        );
        fs::remove_dir_all(dir).unwrap();
    }
    #[test]
    fn reads_only_small_text_files() {
        let dir = std::env::temp_dir().join(format!("pi-text-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("a.md"), "你好\n").unwrap();
        fs::write(dir.join("b.bin"), [0u8, 1, 2]).unwrap();
        fs::write(dir.join("c.txt"), vec![b'x'; TEXT_LIMIT as usize + 1]).unwrap();
        assert_eq!(read_text(&dir.join("a.md")).unwrap(), "你好\n");
        assert!(read_text(&dir.join("b.bin")).is_err());
        assert!(read_text(&dir.join("c.txt")).is_err());
        assert!(read_text(&dir).is_err());
        fs::remove_dir_all(dir).unwrap();
    }
    #[test]
    fn formats_iso_time() {
        let t = iso_now();
        assert_eq!(t.len(), 24);
        assert!(t.ends_with('Z') && t.as_bytes()[10] == b'T');
    }
}
