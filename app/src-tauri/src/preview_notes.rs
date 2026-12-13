// One worker owns automatic generation. Requests made during a pass get a
// follow-up scan so a just-registered project cannot miss the next hub turn.
use crate::{core_process::CoreProcess, preview_settings::PreviewSettings};
use serde_json::{Value, json};
use std::{
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::sync::watch;

pub(crate) struct NoteQueue {
    requested: watch::Sender<u64>,
    completed: watch::Sender<u64>,
    progress: Mutex<Value>,
}

impl Default for NoteQueue {
    fn default() -> Self {
        Self {
            requested: watch::channel(0).0,
            completed: watch::channel(0).0,
            progress: Mutex::new(json!({"revision":0, "pending":[]})),
        }
    }
}

impl NoteQueue {
    pub(crate) async fn run(
        &self,
        settings: &PreviewSettings,
        core: &Arc<CoreProcess>,
        mut emit: impl FnMut(Value),
    ) {
        let mut interval = tokio::time::interval(Duration::from_secs(8));
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        let mut requests = self.subscribe();
        loop {
            tokio::select! {
                _ = interval.tick() => {},
                _ = requests.changed() => {},
            }
            let ticket = *requests.borrow_and_update();
            settings
                .refresh_project_notes(Arc::clone(core), |pending, saved| {
                    emit(self.update(pending, saved));
                })
                .await;
            self.finish(ticket);
        }
    }

    fn subscribe(&self) -> watch::Receiver<u64> {
        self.requested.subscribe()
    }

    pub(crate) fn request(&self) -> u64 {
        let mut ticket = 0;
        self.requested.send_modify(|current| {
            *current += 1;
            ticket = *current;
        });
        ticket
    }

    pub(crate) async fn wait(&self, ticket: u64, limit: Duration) -> bool {
        let mut completed = self.completed.subscribe();
        tokio::time::timeout(limit, completed.wait_for(|value| *value >= ticket))
            .await
            .is_ok_and(|result| result.is_ok())
    }

    fn finish(&self, ticket: u64) {
        self.completed.send_replace(ticket);
    }

    fn update(&self, pending: &[&str], saved: &[&str]) -> Value {
        let mut state = self.progress.lock().unwrap();
        let revision = state["revision"].as_u64().unwrap_or(0) + 1;
        *state = json!({"revision":revision, "pending":pending});
        let mut event = state.clone();
        event["saved"] = json!(saved);
        event
    }

    pub(crate) fn snapshot(&self) -> Value {
        self.progress.lock().unwrap().clone()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn registration_and_concurrent_sends_share_a_pass_without_losing_late_arrivals() {
        let notes = NoteQueue::default();
        let mut wake = notes.subscribe();
        notes.request();
        let first = notes.request();
        let second = notes.request();
        wake.changed().await.unwrap();
        let ticket = *wake.borrow_and_update();
        assert_eq!(ticket, second);
        let late = notes.request();
        notes.finish(ticket);
        assert!(notes.wait(first, Duration::from_millis(50)).await);
        assert!(notes.wait(second, Duration::from_millis(50)).await);
        assert!(!notes.wait(late, Duration::from_millis(10)).await);
        wake.changed().await.unwrap();
        assert_eq!(*wake.borrow_and_update(), late);
        // Timing out a send must never cancel the background pass.
        notes.finish(late);
        assert!(notes.wait(late, Duration::from_millis(50)).await);
    }

    #[test]
    fn project_note_progress_survives_reload_without_replaying_notifications() {
        let notes = NoteQueue::default();
        let event = notes.update(&["a", "b"], &[]);
        assert_eq!(event["pending"], json!(["a", "b"]));
        let next = notes.update(&["b"], &[]);
        assert_eq!(notes.snapshot()["pending"], json!(["b"]));
        let done = notes.update(&[], &["a", "b"]);
        assert!(next["revision"].as_u64() < done["revision"].as_u64());
        assert_eq!(done["saved"], json!(["a", "b"]));
        assert_eq!(notes.snapshot()["pending"], json!([]));
        assert!(notes.snapshot()["saved"].is_null());
    }
}
