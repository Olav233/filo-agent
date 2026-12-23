use std::{
    path::{Path, PathBuf},
    sync::Mutex,
};

use base64::{Engine, engine::general_purpose::STANDARD};
use filo_agent_lib::{ATTACHMENT_IMAGE_LIMIT, image_matches_mime, read_selected_attachment};
use serde::Deserialize;
use serde_json::{Value, json};
use tauri::{AppHandle, DragDropEvent, Manager, State, Webview, WebviewEvent};
use tauri_plugin_dialog::DialogExt;

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum AttachmentMode {
    Chat,
    #[serde(alias = "lead")]
    Act,
    Hub,
}

#[derive(Default)]
pub(crate) struct DroppedAttachments(Mutex<Vec<PathBuf>>);

impl DroppedAttachments {
    // Wry routes drops on the main webview through the containing window.
    pub(crate) fn window_event(&self, event: &tauri::WindowEvent) {
        if let tauri::WindowEvent::DragDrop(DragDropEvent::Drop { paths, .. }) = event {
            self.record(paths);
        }
    }

    fn record(&self, paths: &[PathBuf]) {
        if let Ok(mut pending) = self.0.lock() {
            *pending = paths.to_vec();
        }
    }

    fn take(&self, paths: &[PathBuf]) -> Result<Vec<PathBuf>, String> {
        let invalid = || "请将文件重新拖到这个窗口。".to_owned();
        let mut pending = self.0.lock().map_err(|_| invalid())?;
        if paths.is_empty() || *pending != paths {
            return Err(invalid());
        }
        Ok(std::mem::take(&mut *pending))
    }
}

pub(crate) fn on_webview_event(webview: &Webview, event: &WebviewEvent) {
    if webview.label() == "preview"
        && let WebviewEvent::DragDrop(DragDropEvent::Drop { paths, .. }) = event
    {
        webview.state::<DroppedAttachments>().record(paths);
    }
}

#[tauri::command]
pub(crate) async fn preview_pick_attachments(
    app: AppHandle,
    mode: AttachmentMode,
    cwd: Option<PathBuf>,
) -> Result<Vec<Value>, String> {
    let mut picker = app.dialog().file();
    if matches!(mode, AttachmentMode::Act)
        && let Some(cwd) = cwd.filter(|path| path.is_absolute())
    {
        picker = picker.set_directory(cwd);
    }
    let (send, receive) = tokio::sync::oneshot::channel();
    picker.pick_files(move |paths| {
        let _ = send.send(paths);
    });
    let Some(paths) = receive.await.map_err(|_| "附件选择器已关闭。")? else {
        return Ok(Vec::new());
    };
    let paths = paths
        .into_iter()
        .filter_map(|path| path.into_path().ok())
        .collect();
    load(paths, mode).await
}

#[tauri::command]
pub(crate) async fn preview_read_dropped_attachments(
    dropped: State<'_, DroppedAttachments>,
    mode: AttachmentMode,
    paths: Vec<PathBuf>,
) -> Result<Vec<Value>, String> {
    load(dropped.take(&paths)?, mode).await
}

async fn load(paths: Vec<PathBuf>, mode: AttachmentMode) -> Result<Vec<Value>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        paths.into_iter().map(|path| {
            read_selected_attachment(&path, matches!(mode, AttachmentMode::Chat)).unwrap_or_else(|error| {
                json!({"kind":"error", "path":path.to_string_lossy(), "error":error})
            })
        }).collect()
    }).await.map_err(|_| "无法读取附件。".into())
}

pub(crate) fn turn_params(params: &Value) -> Result<Value, Value> {
    let parts = params["input"].as_array().ok_or_else(invalid_input)?;
    if parts.is_empty() {
        return Err(invalid_input());
    }
    let mut input = Vec::with_capacity(parts.len());
    for part in parts {
        input.push(match part["type"].as_str() {
            Some("text") => {
                let text = part["text"]
                    .as_str()
                    .filter(|text| !text.trim().is_empty())
                    .ok_or_else(invalid_input)?;
                json!({"type":"text", "text":text})
            }
            Some("image") => image_part(part)?,
            _ => return Err(invalid_input()),
        });
    }
    let mut result = json!({
        "threadId": params["threadId"],
        "input": input,
        "context": {"sections": {}},
    });
    if let Some(mode) = params.get("behavior") {
        if !matches!(mode.as_str(), Some("steer" | "followUp")) {
            return Err(invalid_input());
        }
        result["behavior"] = mode.clone();
    }
    if let Some(round) = params.get("managed") {
        let id = round.as_str().ok_or_else(invalid_input)?;
        uuid::Uuid::parse_str(id).map_err(|_| invalid_input())?;
        result["managed"] = round.clone();
    }
    Ok(result)
}

/// A reply names the report it answers, and core reads the target from it. A round that is still
/// running has no report yet, so words added to it name the requirement.
pub(crate) fn reply_params(params: &Value) -> Result<Value, Value> {
    if let (None, Some(requirement)) = (params.get("itemId"), params["requirementId"].as_str()) {
        if params.get("suggestion").is_some() {
            return Err(invalid_input());
        }
        let mut result = json!({"threadId":params["threadId"], "requirementId":requirement});
        result["input"] = turn_params(params)?["input"].take();
        return Ok(result);
    }
    let item = params["itemId"].as_str().ok_or_else(invalid_input)?;
    let mut result = json!({"threadId":params["threadId"], "itemId":item});
    if let Some(index) = params.get("suggestion") {
        result["suggestion"] = json!(index.as_u64().ok_or_else(invalid_input)?);
    } else {
        result["input"] = turn_params(params)?["input"].take();
    }
    Ok(result)
}

fn image_part(part: &Value) -> Result<Value, Value> {
    let invalid =
        || json!({"code":-32602,"message":"请使用 20 MB 以内的 PNG、JPEG、WebP 或 GIF 图片。"});
    let mime = part["mimeType"].as_str().ok_or_else(invalid)?;
    let data = part["data"]
        .as_str()
        .filter(|data| data.len() <= ATTACHMENT_IMAGE_LIMIT.div_ceil(3) * 4)
        .ok_or_else(invalid)?;
    let bytes = STANDARD.decode(data).map_err(|_| invalid())?;
    if bytes.len() > ATTACHMENT_IMAGE_LIMIT || !image_matches_mime(mime, &bytes) {
        return Err(invalid());
    }
    let mut image = json!({"type":"image", "data":data, "mimeType":mime});
    if let Some(name) = part["name"].as_str().filter(|name| !name.is_empty()) {
        image["name"] = json!(name);
    }
    if let Some(path) = part["sourcePath"]
        .as_str()
        .filter(|path| Path::new(path).is_absolute() && !path.contains('\0'))
    {
        image["sourcePath"] = json!(path);
    }
    Ok(image)
}

fn invalid_input() -> Value {
    json!({"code":-32602,"message":"请输入消息或添加附件。"})
}

#[cfg(test)]
mod tests {
    use super::*;

    const PNG: &str = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+k8xEAAAAASUVORK5CYII=";

    #[test]
    fn forwards_only_the_managed_round_and_never_a_raw_agent_turn() {
        let mut request = json!({"threadId":"lead-1","behavior":"steer","expectedTurnId":"injected",
            "input":[{"type":"text","text":"adjust"}],"managed":"ad8ca2c1-032e-413f-b46d-876334ee94fa"});
        let clean = turn_params(&request).unwrap();
        assert_eq!(clean["managed"], request["managed"]);
        assert!(clean.get("expectedTurnId").is_none());
        request["managed"] = json!(true);
        assert!(turn_params(&request).is_err());
    }

    #[test]
    fn preserves_only_supported_turn_queue_modes() {
        let mut draft = json!({"threadId":"sample","input":[{"type":"text","text":"continue"}]});
        assert!(turn_params(&draft).unwrap().get("behavior").is_none());
        for mode in ["steer", "followUp"] {
            draft["behavior"] = json!(mode);
            assert_eq!(turn_params(&draft).unwrap()["behavior"], mode);
        }
        draft["behavior"] = json!("now");
        assert!(turn_params(&draft).is_err());
    }

    #[test]
    fn accepts_image_only_and_mixed_turns_with_controlled_context() {
        let image = json!({"type":"image", "mimeType":"image/png", "data":PNG});
        let text =
            json!({"type":"text","text":"Inspect this image.\n\n@\"notes with spaces.txt\""});
        for input in [vec![image.clone()], vec![text, image]] {
            let request = json!({
                "threadId":"sample", "input":input,
                "context":{"sections":{"role":"untrusted"},"hidden":"untrusted"},
            });
            let forwarded = turn_params(&request).unwrap();
            assert_eq!(forwarded["input"], request["input"]);
            assert_eq!(forwarded["context"], json!({"sections":{}}));
        }
    }

    #[test]
    fn forwards_image_origin_without_accepting_a_display_policy_from_the_ui() {
        let path = std::env::temp_dir().join("selected.png");
        let requested = json!({"input":[{
            "type":"image","mimeType":"image/png","data":PNG,
            "name":"selected.png","sourcePath":path,"displayOnly":true,
        }]});
        let forwarded = turn_params(&requested).unwrap();
        assert_eq!(forwarded["input"][0]["sourcePath"], json!(path));
        assert_eq!(forwarded["input"][0]["name"], "selected.png");
        assert!(forwarded["input"][0].get("displayOnly").is_none());
    }

    #[test]
    fn a_reply_carries_its_report_and_either_words_or_one_suggestion() {
        let mut reply = json!({"threadId":"hub","itemId":"append-1","requirementId":"injected",
            "input":[{"type":"text","text":"wider"}]});
        assert_eq!(
            reply_params(&reply).unwrap(),
            json!({"threadId":"hub","itemId":"append-1","input":[{"type":"text","text":"wider"}]})
        );
        reply["suggestion"] = json!(1);
        assert_eq!(
            reply_params(&reply).unwrap(),
            json!({"threadId":"hub","itemId":"append-1","suggestion":1})
        );
        reply["suggestion"] = json!("1");
        assert!(reply_params(&reply).is_err());
        assert!(reply_params(&json!({"threadId":"hub","itemId":"append-1","input":[]})).is_err());
        assert!(reply_params(&json!({"threadId":"hub","suggestion":0})).is_err());
        let text = json!([{"type":"text","text":"Keep the title"}]);
        assert_eq!(
            reply_params(&json!({"threadId":"hub","requirementId":"r1","input":text,"extra":1}))
                .unwrap(),
            json!({"threadId":"hub","requirementId":"r1","input":text})
        );
        for extra in [
            json!({"suggestion":0}),
            json!({"input":[]}),
            json!({"requirementId":1,"input":text}),
        ] {
            let mut both = json!({"threadId":"hub","requirementId":"r1"});
            both.as_object_mut()
                .unwrap()
                .extend(extra.as_object().unwrap().clone());
            assert!(reply_params(&both).is_err());
        }
    }

    #[test]
    fn rejects_empty_turns_unexpected_parts_and_invalid_images() {
        for input in [
            json!([]),
            json!([{"type":"text","text":"  "}]),
            json!([{"type":"file","path":"/example.txt"}]),
            json!([{"type":"image","mimeType":"image/svg+xml","data":PNG}]),
            json!([{"type":"image","mimeType":"image/png","data":"aGVsbG8="}]),
        ] {
            assert_eq!(
                turn_params(&json!({"input":input})).unwrap_err()["code"],
                -32602
            );
        }
    }

    #[test]
    fn native_drop_only_authorizes_that_batch_once() {
        let paths = [PathBuf::from("/picked.txt"), PathBuf::from("/another.png")];
        let drop = DroppedAttachments::default();
        assert!(drop.take(&paths).is_err());
        drop.record(&paths);
        assert!(drop.take(&[PathBuf::from("/unrelated.txt")]).is_err());
        assert_eq!(drop.take(&paths).unwrap(), paths);
        assert!(drop.take(&paths).is_err());
    }

    #[tokio::test]
    async fn preview_window_drop_authorizes_the_selected_files() {
        let dir = tempfile::tempdir().unwrap();
        let text = dir.path().join("project notes.txt");
        let image = dir.path().join("示例图.png");
        std::fs::write(&text, "attachment").unwrap();
        std::fs::write(&image, STANDARD.decode(PNG).unwrap()).unwrap();
        let paths = vec![text, image];
        let dropped = DroppedAttachments::default();
        dropped.window_event(&tauri::WindowEvent::DragDrop(DragDropEvent::Enter {
            paths: paths.clone(),
            position: Default::default(),
        }));
        assert!(dropped.take(&paths).is_err());
        dropped.window_event(&tauri::WindowEvent::DragDrop(DragDropEvent::Drop {
            paths: paths.clone(),
            position: Default::default(),
        }));
        assert!(dropped.take(&paths[..1]).is_err());
        let items = load(dropped.take(&paths).unwrap(), AttachmentMode::Hub)
            .await
            .unwrap();
        assert_eq!(items[0]["kind"], "file");
        assert_eq!(items[1]["kind"], "image");
        assert!(dropped.take(&paths).is_err());
    }

    #[test]
    fn lead_attachments_use_project_file_references() {
        let mode: AttachmentMode = serde_json::from_value(json!("lead")).unwrap();
        assert!(matches!(mode, AttachmentMode::Act));
    }

    #[test]
    fn selected_content_follows_the_conversation_mode() {
        let dir = tempfile::tempdir().unwrap();
        let text = dir.path().join("备注.txt");
        std::fs::write(&text, "附件测试").unwrap();
        let binary = dir.path().join("data.bin");
        std::fs::write(&binary, [0, 128, 0]).unwrap();
        let image = dir.path().join("sample.png");
        std::fs::write(&image, STANDARD.decode(PNG).unwrap()).unwrap();

        assert_eq!(
            read_selected_attachment(&text, true).unwrap()["text"],
            "附件测试"
        );
        assert!(
            read_selected_attachment(&text, false)
                .unwrap()
                .get("text")
                .is_none()
        );
        assert!(read_selected_attachment(&binary, true).is_err());
        assert_eq!(
            read_selected_attachment(&binary, false).unwrap()["kind"],
            "file"
        );
        assert!(read_selected_attachment(dir.path(), true).is_err());
        assert_eq!(
            read_selected_attachment(dir.path(), false).unwrap()["dir"],
            true
        );
        for inline in [true, false] {
            let result = read_selected_attachment(&image, inline).unwrap();
            assert_eq!(result["mimeType"], "image/png");
            assert_eq!(result["data"], PNG);
        }
    }
}
