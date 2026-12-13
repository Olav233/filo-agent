// Native notifications stay alive while the webview is hidden or reloading.
// The core decides which transitions need attention. This layer only handles
// presentation, focus and the window's most recently confirmed preferences.
use std::sync::Mutex;

use serde::Deserialize;
use serde_json::Value;
use tauri::{AppHandle, Manager};
use tauri_plugin_notification::NotificationExt;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
enum Kind {
    Input,
    Answer,
    Approval,
    TaskCard,
    NewProject,
    Completed,
    Failed,
    Reported,
    ProjectFailed,
    Stopped,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Alert {
    kind: Kind,
    subject: String,
    body: String,
}

struct Presentation {
    title: String,
    body: String,
    count: u32,
}

#[derive(Default)]
pub(crate) struct Notifications {
    enabled: bool,
    english: bool,
    unseen: u32,
}

impl Notifications {
    fn clear(&mut self) -> bool {
        std::mem::take(&mut self.unseen) != 0
    }

    fn configure(&mut self, english: bool, enabled: bool) -> bool {
        self.english = english;
        self.enabled = enabled;
        !enabled && self.clear()
    }

    fn receive(&mut self, alert: Alert, focused: bool) -> Option<Presentation> {
        if !self.enabled || focused {
            return None;
        }
        let local = |zh: &'static str, en: &'static str| if self.english { en } else { zh };
        let clean = |text: &str, limit| {
            text.chars()
                .filter(|c| !c.is_control())
                .take(limit)
                .collect::<String>()
        };
        let name = clean(&alert.subject, 100);
        let subject = if !name.trim().is_empty() {
            name.trim()
        } else if matches!(alert.kind, Kind::TaskCard) {
            local("待选择项目", "Choose a project")
        } else {
            local("新对话", "New conversation")
        };
        let task = |zh, en| format!("{} · {subject}", local(zh, en));
        let project = |zh, en| format!("{subject} {}", local(zh, en));
        let title = match alert.kind {
            Kind::Input => task("需要你的输入", "Needs your input"),
            Kind::Answer => task("需要回答", "Answer needed"),
            Kind::Approval => task("需要批准", "Approval needed"),
            Kind::TaskCard => task("需求卡", "Task card"),
            Kind::NewProject => task("新建项目", "New project"),
            Kind::Completed => task("任务完成", "Task completed"),
            Kind::Failed => task("任务出错", "Task failed"),
            Kind::Reported => project("已回报", "Reported"),
            Kind::ProjectFailed => project("失败", "Failed"),
            Kind::Stopped => project("已停止", "Stopped"),
        };
        let body = if matches!(alert.kind, Kind::Failed) {
            local("请求失败", "Request failed").to_owned()
        } else {
            clean(&alert.body, 180)
        };
        self.unseen = self.unseen.saturating_add(1);
        Some(Presentation {
            title,
            body,
            count: self.unseen,
        })
    }
}

fn badge(app: &AppHandle, count: u32) {
    #[cfg(not(windows))]
    if let Some(window) = app.get_webview_window("preview") {
        let _ = window.set_badge_count((count > 0).then_some(i64::from(count)));
    }
    #[cfg(windows)]
    if let Some(tray) = app.tray_by_id("filo") {
        let label = if count == 0 {
            "Filo".into()
        } else {
            format!("Filo ({count})")
        };
        let _ = tray.set_tooltip(Some(label));
    }
}

pub(crate) fn configure(app: &AppHandle, english: bool, enabled: bool) {
    let state = app.state::<Mutex<Notifications>>();
    let clear = state.lock().unwrap().configure(english, enabled);
    if clear {
        badge(app, 0);
    }
}

pub(crate) fn focused(app: &AppHandle) {
    let state = app.state::<Mutex<Notifications>>();
    let clear = state.lock().unwrap().clear();
    if clear {
        badge(app, 0);
    }
}

pub(crate) fn dispatch(app: &AppHandle, params: Value) {
    let Ok(alert) = serde_json::from_value::<Alert>(params) else {
        return;
    };
    // Never wait for a window operation on the core's reader thread. Check
    // actual focus at delivery time so a foreground transition wins the race.
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        let Some(window) = handle.get_webview_window("preview") else {
            return;
        };
        let foreground = window.is_visible().unwrap_or(true)
            && !window.is_minimized().unwrap_or(false)
            && window.is_focused().unwrap_or(true);
        let state = handle.state::<Mutex<Notifications>>();
        let presentation = state.lock().unwrap().receive(alert, foreground);
        if let Some(shown) = presentation {
            badge(&handle, shown.count);
            let mut builder = handle.notification().builder().title(shown.title);
            if !shown.body.is_empty() {
                builder = builder.body(shown.body);
            }
            let _ = builder.show();
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn alert(kind: &str) -> Alert {
        serde_json::from_value(json!({"kind":kind, "subject":"Example", "body":"Sample"})).unwrap()
    }

    #[test]
    fn count_survives_a_reload_and_resets_on_focus_or_disabled_notifications() {
        let mut state = Notifications::default();
        assert!(state.receive(alert("approval"), false).is_none());
        assert!(!state.configure(false, true));
        assert!(state.receive(alert("approval"), true).is_none());
        let first = state.receive(alert("approval"), false).unwrap();
        assert_eq!(
            (first.title.as_str(), first.body.as_str(), first.count),
            ("需要批准 · Example", "Sample", 1)
        );
        assert!(!state.configure(true, true));
        let second = state.receive(alert("reported"), false).unwrap();
        assert_eq!(
            (second.title.as_str(), second.count),
            ("Example Reported", 2)
        );
        assert!(state.clear());
        assert!(!state.clear());
        assert_eq!(state.receive(alert("input"), false).unwrap().count, 1);
        assert!(state.configure(true, false));
        assert!(state.receive(alert("failed"), false).is_none());
        assert!(!state.configure(false, true));
        assert_eq!(state.receive(alert("completed"), false).unwrap().count, 1);
    }

    #[test]
    fn only_known_native_alerts_are_rendered_and_previews_are_bounded() {
        for kind in ["unknown", "tool/permission", "file-lock"] {
            assert!(
                serde_json::from_value::<Alert>(json!({"kind":kind,"subject":"T","body":"B"}))
                    .is_err()
            );
        }
        assert!(
            serde_json::from_value::<Alert>(
                json!({"kind":"approval","subject":"T","body":"B","args":"private"})
            )
            .is_err()
        );
        let mut state = Notifications::default();
        state.configure(true, true);
        let mut notice = alert("taskCard");
        notice.subject.clear();
        notice.body = "🍊".repeat(200);
        let shown = state.receive(notice, false).unwrap();
        assert_eq!(shown.title, "Task card · Choose a project");
        assert_eq!(shown.body.chars().count(), 180);
        let mut failed = alert("failed");
        failed.subject.clear();
        let shown = state.receive(failed, false).unwrap();
        assert_eq!(shown.title, "Task failed · New conversation");
        assert_eq!(shown.body, "Request failed");
        state.configure(false, true);
        for (kind, title) in [
            ("newProject", "新建项目 · Example"),
            ("answer", "需要回答 · Example"),
            ("input", "需要你的输入 · Example"),
            ("projectFailed", "Example 失败"),
            ("stopped", "Example 已停止"),
            ("completed", "任务完成 · Example"),
        ] {
            assert_eq!(state.receive(alert(kind), false).unwrap().title, title);
        }
    }
}
