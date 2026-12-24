use std::{
    fs::{self, File},
    io,
    path::{Path, PathBuf},
};

use serde_json::Value;
use tauri::{AppHandle, State};
use tauri_plugin_dialog::DialogExt;
use tempfile::NamedTempFile;

use crate::Preview;

#[tauri::command]
pub(crate) async fn preview_inspect_paths(paths: Vec<String>) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || filo_agent_lib::inspect_file_references(paths))
        .await
        .map_err(|_| "无法查询文件。".into())
}

#[tauri::command]
pub(crate) async fn preview_read_file_reference(path: PathBuf) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || filo_agent_lib::read_file_reference(&path))
        .await
        .map_err(|_| "无法读取文件。")?
}

#[tauri::command]
pub(crate) async fn preview_read_file(path: PathBuf) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || filo_agent_lib::read_file_preview(&path))
        .await
        .map_err(|_| "无法读取文件。")?
}

/// Bytes rather than JSON: a PDF can be large, and pdf.js takes them as they are.
#[tauri::command]
pub(crate) async fn preview_read_pdf(path: PathBuf) -> Result<tauri::ipc::Response, String> {
    tauri::async_runtime::spawn_blocking(move || filo_agent_lib::read_pdf_preview(&path))
        .await
        .map_err(|_| "无法读取文件。")?
        .map(tauri::ipc::Response::new)
}

#[tauri::command]
pub(crate) async fn preview_inline_image(
    path: PathBuf,
    runtime: State<'_, Preview>,
) -> Result<Value, String> {
    let roots = runtime.settings.preview_roots().await;
    tauri::async_runtime::spawn_blocking(move || filo_agent_lib::read_inline_image(&path, &roots))
        .await
        .map_err(|_| "无法读取图片。")?
}

#[tauri::command]
pub(crate) async fn preview_save_file_reference(
    path: PathBuf,
    app: AppHandle,
) -> Result<bool, String> {
    let source = tauri::async_runtime::spawn_blocking(move || {
        if !path.is_absolute() || !path.is_file() {
            return Err("只能另存本机文件。");
        }
        fs::canonicalize(path).map_err(|_| "无法读取要另存的文件。")
    })
    .await
    .map_err(|_| "无法读取要另存的文件。")??;
    let name = source.file_name().ok_or("找不到文件名。")?;
    let (send, receive) = tokio::sync::oneshot::channel();
    app.dialog()
        .file()
        .set_title("另存为")
        .set_file_name(name.to_string_lossy())
        .save_file(move |path| {
            let _ = send.send(path);
        });
    let Some(path) = receive.await.map_err(|_| "文件选择器已关闭。")? else {
        return Ok(false);
    };
    let destination = path.into_path().map_err(|_| "请选择本机文件。")?;
    tauri::async_runtime::spawn_blocking(move || copy_reference(&source, &destination))
        .await
        .map_err(|_| "无法保存文件。")?
        .map_err(|error| format!("无法保存文件：{error}"))?;
    Ok(true)
}

fn copy_reference(source: &Path, destination: &Path) -> io::Result<()> {
    if fs::canonicalize(destination).ok().as_deref() == Some(source) {
        return Ok(());
    }
    let mut source = File::open(source)?;
    let metadata = source.metadata()?;
    if !metadata.is_file() {
        return Err(io::Error::other("Expected a regular file"));
    }
    let parent = destination
        .parent()
        .ok_or_else(|| io::Error::other("Expected a destination directory"))?;
    let mut pending = NamedTempFile::new_in(parent)?;
    io::copy(&mut source, &mut pending)?;
    pending.as_file().set_permissions(metadata.permissions())?;
    pending.as_file().sync_all()?;
    pending.persist(destination)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn reference_metadata_and_explicit_file_actions_use_local_files() -> io::Result<()> {
        let dir = tempfile::tempdir()?;
        let source = dir.path().join("项目 输出.txt");
        fs::write(&source, b"sample\n")?;
        let source = fs::canonicalize(source)?;
        let folder = source.parent().unwrap();
        let missing = folder.join("missing.txt");
        let rows = filo_agent_lib::inspect_file_references(vec![
            source.to_string_lossy().into_owned(),
            folder.to_string_lossy().into_owned(),
            missing.to_string_lossy().into_owned(),
            "relative.txt".to_owned(),
        ]);
        assert_eq!(
            rows[0],
            json!({"path":source,"dir":false,"size":7,"exists":true})
        );
        assert_eq!(rows[1]["dir"], true);
        assert_eq!(rows[2]["exists"], false);
        assert_eq!(rows[3]["exists"], false);
        assert_eq!(
            filo_agent_lib::read_file_reference(&source).unwrap(),
            "sample\n"
        );
        assert!(filo_agent_lib::read_file_reference(Path::new("relative.txt")).is_err());
        assert!(filo_agent_lib::read_file_reference(folder).is_err());
        copy_reference(&source, &source)?;
        let saved = folder.join("另存.txt");
        copy_reference(&source, &saved)?;
        assert_eq!(fs::read(saved)?, b"sample\n");
        assert_eq!(fs::read(source)?, b"sample\n");
        Ok(())
    }
}
