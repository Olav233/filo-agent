//! Keeps the AI's browser from taking the user's focus on macOS.
//!
//! The browser is launched hidden and its tabs open in the background, yet Chrome can still bring
//! itself forward (a new window, a page asking for focus, its own startup). Whatever the cause,
//! when the automation browser becomes the front app during an AI action and was not before it,
//! the app that was in front gets focus back. The user's own use of that browser is left alone:
//! a browser already in front, or one the user opened from settings, is never touched.
use objc2_app_kit::{NSApplicationActivationOptions, NSRunningApplication, NSWorkspace};
use std::{path::Path, sync::LazyLock, time::Duration};
use tokio::sync::watch;

// A manual takeover cancels even the delayed checks from earlier tool calls.
static TAKEOVER: LazyLock<watch::Sender<()>> = LazyLock::new(|| watch::channel(()).0);

pub fn manual_takeover() {
    TAKEOVER.send_replace(());
}

/// The process ID of the front app, if any.
fn frontmost() -> Option<i32> {
    NSWorkspace::sharedWorkspace()
        .frontmostApplication()
        .map(|app| app.processIdentifier())
}

/// The automation browser's process, as Chrome records it in its profile lock ("host-pid").
fn browser_pid(profile: &Path) -> Option<i32> {
    let target = std::fs::read_link(profile.join("SingletonLock")).ok()?;
    let pid = target.to_str()?.rsplit_once('-')?.1.parse::<i32>().ok()?;
    (pid > 0).then_some(pid)
}

/// Check while a call is in flight and briefly after it finishes. The profile
/// lock can appear after the launch, so a missing PID is not a reason to stop.
pub async fn during<F: std::future::Future>(profile: &Path, action: F) -> F::Output {
    let mut takeover = TAKEOVER.subscribe();
    let Some(before) = frontmost() else {
        return action.await;
    };
    tokio::pin!(action);
    let output = tokio::select! {
        biased;
        _ = takeover.changed() => return action.await,
        output = &mut action => output,
        _ = async {
            loop {
                tokio::time::sleep(Duration::from_millis(200)).await;
                check(profile, before).await;
            }
        } => unreachable!(),
    };
    let profile = profile.to_owned();
    tauri::async_runtime::spawn(async move {
        let start = tokio::time::Instant::now();
        tokio::select! {
            biased;
            _ = takeover.changed() => {},
            _ = async {
                for wait in [0, 250, 700, 1500] {
                    tokio::time::sleep_until(start + Duration::from_millis(wait)).await;
                    check(&profile, before).await;
                }
            } => {}
        }
    });
    output
}

async fn check(profile: &Path, before: i32) {
    if let Some(browser) = browser_pid(profile)
        && before != browser
        && frontmost() == Some(browser)
    {
        give_back(browser, before).await;
    }
}

async fn give_back(browser: i32, before: i32) {
    if let Some(previous) = NSRunningApplication::runningApplicationWithProcessIdentifier(before) {
        previous.activateWithOptions(NSApplicationActivationOptions::ActivateAllWindows);
    }
    tokio::time::sleep(Duration::from_millis(120)).await;
    // Since macOS 14 a background app may not be allowed to activate another one. Hiding the
    // browser always works, and the system then returns focus to the app behind it.
    if frontmost() == Some(browser)
        && let Some(app) = NSRunningApplication::runningApplicationWithProcessIdentifier(browser)
    {
        app.hide();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_the_browser_process_from_its_profile_lock() {
        let dir = std::env::temp_dir().join(format!("filo-focus-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        assert_eq!(browser_pid(&dir), None);
        std::os::unix::fs::symlink("some-host.local-4242", dir.join("SingletonLock")).unwrap();
        assert_eq!(browser_pid(&dir), Some(4242));
        std::fs::remove_file(dir.join("SingletonLock")).unwrap();
        std::os::unix::fs::symlink("broken", dir.join("SingletonLock")).unwrap();
        assert_eq!(browser_pid(&dir), None);
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
