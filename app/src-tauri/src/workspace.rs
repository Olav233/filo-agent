// The files a user names with @ or attaches: listing, previewing and reading them.
use serde::Serialize;
use serde_json::{Value, json};
use std::fs::{self, File};
use std::io::Read;
use std::path::Path;
use std::process::Stdio;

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
pub fn read_file_reference(path: &Path) -> Result<String, String> {
    if !path.is_absolute() {
        return Err("请选择有效的本机文件。".into());
    }
    read_text(path)
}

const PREVIEW_TEXT_LIMIT: usize = 1024 * 1024;
const PREVIEW_PDF_LIMIT: usize = 50 * 1024 * 1024;

/// The images a preview can show. More kinds than a model takes as an attachment.
fn preview_image(path: &Path) -> Option<Result<Value, String>> {
    let extension = path.extension()?.to_str()?.to_ascii_lowercase();
    let mime = match extension.as_str() {
        "svg" => "image/svg+xml",
        "bmp" => "image/bmp",
        "ico" => "image/x-icon",
        _ => image_mime(path)?,
    };
    Some(
        read_bounded_file(
            path,
            ATTACHMENT_IMAGE_LIMIT,
            "无法读取图片。",
            "图片超过 20 MB。",
        )
        .and_then(|bytes| {
            let matches = match extension.as_str() {
                "svg" => std::str::from_utf8(&bytes).is_ok_and(|text| text.contains("<svg")),
                "bmp" => bytes.starts_with(b"BM"),
                "ico" => bytes.starts_with(&[0, 0, 1, 0]),
                _ => image_matches_mime(mime, &bytes),
            };
            if !matches {
                return Err("图片内容与文件格式不符。".into());
            }
            Ok(json!({"kind":"image","mimeType":mime,"data":base64(&bytes)}))
        }),
    )
}

/// What the preview card shows of a file: an image, or the text, cut at one megabyte.
pub fn read_file_preview(path: &Path) -> Result<Value, String> {
    if !path.is_absolute() {
        return Err("请选择有效的本机文件。".into());
    }
    if let Some(image) = preview_image(path) {
        return image;
    }
    let meta = fs::metadata(path).map_err(|_| "文件不存在或无法读取。")?;
    if !meta.is_file() {
        return Err("只能预览文件。".into());
    }
    let file = File::open(path).map_err(|_| "文件不存在或无法读取。")?;
    let mut bytes = Vec::new();
    file.take(PREVIEW_TEXT_LIMIT as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| "文件不存在或无法读取。")?;
    let truncated = bytes.len() > PREVIEW_TEXT_LIMIT;
    bytes.truncate(PREVIEW_TEXT_LIMIT);
    if bytes.contains(&0) {
        return Err("这种文件无法预览。".into());
    }
    let text = match String::from_utf8(bytes) {
        Ok(text) => text,
        // The cut can fall inside the last character.
        Err(error) if truncated && error.utf8_error().error_len().is_none() => {
            let end = error.utf8_error().valid_up_to();
            let mut bytes = error.into_bytes();
            bytes.truncate(end);
            String::from_utf8(bytes).expect("checked above")
        }
        Err(_) => return Err("不是 UTF-8 文本文件。".into()),
    };
    Ok(json!({"kind":"text","text":text,"truncated":truncated}))
}

/// An image a message shows by itself, which only files of the user's projects may be.
pub fn read_inline_image(path: &Path, roots: &[std::path::PathBuf]) -> Result<Value, String> {
    let resolved = fs::canonicalize(path).map_err(|_| "无法读取图片。")?;
    let inside = roots
        .iter()
        .filter_map(|root| fs::canonicalize(root).ok())
        .any(|root| resolved.starts_with(root));
    if !path.is_absolute() || !inside {
        return Err("只显示项目和工作区内的图片。".into());
    }
    preview_image(&resolved).unwrap_or_else(|| Err("不支持的图片格式。".into()))
}

pub fn read_pdf_preview(path: &Path) -> Result<Vec<u8>, String> {
    if !path.is_absolute() {
        return Err("请选择有效的本机文件。".into());
    }
    let bytes = read_bounded_file(
        path,
        PREVIEW_PDF_LIMIT,
        "文件不存在或无法读取。",
        "PDF 超过 50 MB。",
    )?;
    if !bytes.starts_with(b"%PDF-") {
        return Err("文件内容不是 PDF。".into());
    }
    Ok(bytes)
}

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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn previews_read_text_and_images_and_inline_images_stay_in_the_projects() {
        let fixture = tempfile::tempdir().unwrap();
        let root = fixture.path().canonicalize().unwrap();
        let project = root.join("project");
        fs::create_dir(&project).unwrap();
        let png = b"\x89PNG\r\n\x1a\nrest";
        for path in [project.join("in.png"), root.join("out.png")] {
            fs::write(path, png).unwrap();
        }
        fs::write(project.join("fake.png"), "text").unwrap();
        fs::write(project.join("icon.svg"), "<svg xmlns='x'/>").unwrap();
        fs::write(project.join("a.txt"), "一行\n").unwrap();
        fs::write(
            project.join("long.txt"),
            "字".repeat(PREVIEW_TEXT_LIMIT / 2),
        )
        .unwrap();
        fs::write(project.join("data.bin"), [1, 0, 2]).unwrap();
        fs::write(project.join("a.pdf"), "%PDF-1.7").unwrap();

        let read = |name: &str| read_file_preview(&project.join(name));
        assert_eq!(
            read("a.txt").unwrap(),
            json!({"kind":"text","text":"一行\n","truncated":false})
        );
        let long = read("long.txt").unwrap();
        assert_eq!(long["truncated"], true);
        assert!(long["text"].as_str().unwrap().chars().all(|c| c == '字'));
        assert_eq!(read("in.png").unwrap()["mimeType"], "image/png");
        assert_eq!(read("icon.svg").unwrap()["mimeType"], "image/svg+xml");
        for name in ["fake.png", "data.bin", "missing.txt", "."] {
            assert!(read(name).is_err(), "{name}");
        }
        assert!(read_file_preview(Path::new("a.txt")).is_err());

        let roots = [project.clone()];
        assert!(read_inline_image(&project.join("in.png"), &roots).is_ok());
        assert!(read_inline_image(&root.join("out.png"), &roots).is_err());
        assert!(read_inline_image(&project.join("../out.png"), &roots).is_err());
        assert!(read_inline_image(&project.join("a.txt"), &roots).is_err());
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(root.join("out.png"), project.join("link.png")).unwrap();
            assert!(read_inline_image(&project.join("link.png"), &roots).is_err());
        }
        assert!(read_pdf_preview(&project.join("a.pdf")).is_ok());
        assert!(read_pdf_preview(&project.join("a.txt")).is_err());
    }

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
    fn reads_only_small_text_files() {
        let dir = std::env::temp_dir().join(format!("filo-text-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("a.md"), "你好\n").unwrap();
        fs::write(dir.join("b.bin"), [0u8, 1, 2]).unwrap();
        fs::write(dir.join("c.txt"), vec![b'x'; TEXT_LIMIT + 1]).unwrap();
        assert_eq!(read_text(&dir.join("a.md")).unwrap(), "你好\n");
        assert!(read_text(&dir.join("b.bin")).is_err());
        assert!(read_text(&dir.join("c.txt")).is_err());
        assert!(read_text(&dir).is_err());
        fs::remove_dir_all(dir).unwrap();
    }
}
