use std::{collections::HashSet, sync::Mutex};

use serde_json::Value;
use tauri::{AppHandle, Manager};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};

use crate::Preview;

// Keep only IDs of live dispatches. A second ui/subscribe would clear the UI's open views.
#[derive(Default)]
pub(crate) struct ExitState {
    active: HashSet<String>,
    asking: bool,
    confirmed: bool,
    english: bool,
}

#[derive(Debug, PartialEq)]
enum ExitAction {
    Exit,
    Ask,
    Wait,
}

impl ExitState {
    fn observe(&mut self, message: &Value) {
        let params = &message["params"];
        match message["method"].as_str() {
            Some("ui/core/status") if params["state"] == "restarting" => self.active.clear(),
            Some("ui/requirement/updated") => {
                if let (Some(id), Some(status)) = (params["id"].as_str(), params["status"].as_str())
                {
                    if matches!(status, "starting" | "running") {
                        self.active.insert(id.to_owned());
                    } else {
                        self.active.remove(id);
                    }
                }
            }
            _ => {}
        }
    }

    fn request(&mut self) -> ExitAction {
        if self.asking {
            return ExitAction::Wait;
        }
        // AppHandle::exit emits another ExitRequested. Allow that one request.
        if std::mem::take(&mut self.confirmed) || self.active.is_empty() {
            return ExitAction::Exit;
        }
        self.asking = true;
        ExitAction::Ask
    }

    fn answer(&mut self, confirmed: bool) {
        self.asking = false;
        self.confirmed = confirmed;
    }
}

pub(crate) fn observe(state: &Mutex<ExitState>, message: &Value) {
    if matches!(
        message["method"].as_str(),
        Some("ui/requirement/updated" | "ui/core/status")
    ) {
        state.lock().unwrap().observe(message);
    }
}

pub(crate) fn restore(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("preview") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

fn labels(english: bool) -> (&'static str, &'static str, &'static str, &'static str) {
    if english {
        (
            "Show Filo",
            "Quit Filo",
            "Cancel",
            "Quitting will stop the tasks still running. Quit Filo?",
        )
    } else {
        (
            "打开 Filo",
            "退出 Filo",
            "取消",
            "退出将中断正在进行的需求。确定退出 Filo 吗？",
        )
    }
}

pub(crate) fn on_exit_requested(app: &AppHandle, api: tauri::ExitRequestApi) {
    let Some(runtime) = app.try_state::<Preview>() else {
        return;
    };
    let (action, english) = {
        let mut state = runtime.exit.lock().unwrap();
        (state.request(), state.english)
    };
    if action == ExitAction::Exit {
        return;
    }
    api.prevent_exit();
    if action == ExitAction::Wait {
        return;
    }
    restore(app);
    let (_, quit, cancel, message) = labels(english);
    let handle = app.clone();
    let mut dialog = app
        .dialog()
        .message(message)
        .title("Filo")
        .kind(MessageDialogKind::Warning)
        .buttons(MessageDialogButtons::OkCancelCustom(
            quit.into(),
            cancel.into(),
        ));
    if let Some(window) = app.get_webview_window("preview") {
        dialog = dialog.parent(&window);
    }
    dialog.show(move |confirmed| {
        handle
            .state::<Preview>()
            .exit
            .lock()
            .unwrap()
            .answer(confirmed);
        if confirmed {
            handle.exit(0);
        }
    });
}

#[tauri::command]
pub(crate) fn preview_set_language(
    app: AppHandle,
    language: String,
    notifications: bool,
) -> Result<(), String> {
    let english = match language.as_str() {
        "en" => true,
        "zh-CN" => false,
        _ => return Err("Unknown interface language".into()),
    };
    app.state::<Preview>().exit.lock().unwrap().english = english;
    crate::preview_notifications::configure(&app, english, notifications);
    #[cfg(target_os = "macos")]
    app.state::<QuitItem>()
        .0
        .set_text(labels(english).1)
        .map_err(|e| e.to_string())?;
    #[cfg(windows)]
    {
        let menu = app.state::<TrayItems>();
        let (show, quit, _, _) = labels(english);
        menu.show.set_text(show).map_err(|e| e.to_string())?;
        menu.quit.set_text(quit).map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[cfg(target_os = "macos")]
struct QuitItem(tauri::menu::MenuItem<tauri::Wry>);

#[cfg(target_os = "macos")]
pub(crate) fn install_quit_menu(app: &AppHandle) -> Result<(), Box<dyn std::error::Error>> {
    use tauri::menu::MenuItem;

    // Tauri 2.13 ends the first (application) submenu with an AppKit Quit item.
    // That item sends terminate: directly and skips RunEvent::ExitRequested.
    // Keep all other native menus and route both the item and Cmd+Q through exit().
    let menu = app.menu().ok_or("Missing application menu")?;
    let entries = menu.items()?;
    let application = entries
        .first()
        .and_then(|entry| entry.as_submenu())
        .ok_or("Missing application submenu")?;
    let items = application.items()?;
    let native_quit = items
        .last()
        .and_then(|item| item.as_predefined_menuitem())
        .ok_or("Missing default Quit item")?;
    let quit = MenuItem::with_id(app, "filo_quit", labels(false).1, true, Some("Cmd+Q"))?;
    application.remove(native_quit)?;
    application.append(&quit)?;
    app.on_menu_event(|app, event| {
        if event.id().as_ref() == "filo_quit" {
            app.exit(0);
        }
    });
    app.manage(QuitItem(quit));
    Ok(())
}

#[cfg(windows)]
struct TrayItems {
    show: tauri::menu::MenuItem<tauri::Wry>,
    quit: tauri::menu::MenuItem<tauri::Wry>,
}

#[cfg(windows)]
pub(crate) fn install_tray(app: &AppHandle) -> tauri::Result<()> {
    use tauri::{
        menu::{Menu, MenuItem},
        tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    };
    let (show, quit, _, _) = labels(false);
    let show = MenuItem::with_id(app, "filo_show", show, true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "filo_quit", quit, true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&show, &quit])?;
    TrayIconBuilder::with_id("filo")
        .icon(tauri::include_image!("icons/caption.png"))
        .tooltip("Filo")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id.as_ref() {
            "filo_show" => restore(app),
            "filo_quit" => app.exit(0),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if matches!(
                event,
                TrayIconEvent::Click {
                    button: MouseButton::Left,
                    button_state: MouseButtonState::Up,
                    ..
                }
            ) {
                restore(tray.app_handle());
            }
        })
        .build(app)?;
    app.manage(TrayItems { show, quit });
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn tray_and_quit_dialog_use_the_same_interface_language() {
        for (english, expected) in [
            (false, ("打开 Filo", "退出 Filo", "取消", "中断")),
            (true, ("Show Filo", "Quit Filo", "Cancel", "stop")),
        ] {
            let (show, quit, cancel, question) = labels(english);
            assert_eq!((show, quit, cancel), (expected.0, expected.1, expected.2));
            assert!(question.contains(expected.3));
        }
    }

    fn update(state: &mut ExitState, id: &str, status: &str) {
        state.observe(&json!({
            "method":"ui/requirement/updated", "params":{"id":id, "status":status}
        }));
    }

    #[test]
    fn a_single_confirmation_covers_concurrent_work_and_cancel_keeps_it_running() {
        let mut state = ExitState::default();
        assert_eq!(state.request(), ExitAction::Exit);
        update(&mut state, "one", "starting");
        update(&mut state, "one", "running");
        update(&mut state, "two", "running");
        assert_eq!(state.request(), ExitAction::Ask);
        assert_eq!(state.request(), ExitAction::Wait);
        update(&mut state, "two", "completed");
        state.answer(false);
        assert_eq!(state.request(), ExitAction::Ask);
        state.answer(true);
        assert_eq!(state.request(), ExitAction::Exit);
        assert_eq!(state.request(), ExitAction::Ask);
        update(&mut state, "one", "stopped");
        assert_eq!(state.request(), ExitAction::Wait);
        state.answer(false);
        assert_eq!(state.request(), ExitAction::Exit);
    }

    #[test]
    fn completed_failed_and_interrupted_work_do_not_block_exit() {
        let mut state = ExitState::default();
        for status in ["completed", "failed", "stopped", "interrupted"] {
            update(&mut state, "one", "running");
            update(&mut state, "one", status);
            assert_eq!(state.request(), ExitAction::Exit);
        }
        update(&mut state, "one", "starting");
        state.observe(&json!({"method":"turn/settled","params":{"id":"one"}}));
        assert_eq!(state.request(), ExitAction::Ask);
        state.answer(false);
        state.observe(&json!({"method":"ui/core/status","params":{"state":"restarting"}}));
        assert_eq!(state.request(), ExitAction::Exit);
    }
}
