use std::{collections::VecDeque, io, sync::Mutex};

use filo_protocol::{Message, rpc::Parameters};
use serde_json::Value;
use tokio::sync::{Mutex as AsyncMutex, Notify};

const MERGED_TEXT_LIMIT: usize = 64 * 1024;

pub(super) struct Outbox {
    capacity: usize,
    state: Mutex<State>,
    producers: AsyncMutex<()>,
    ready: Notify,
    space: Notify,
}

#[derive(Default)]
struct State {
    messages: VecDeque<Message>,
    closed: bool,
}

impl Outbox {
    pub(super) fn new(capacity: usize) -> Self {
        assert!(capacity > 0);
        Self {
            capacity,
            state: Mutex::new(State::default()),
            producers: AsyncMutex::new(()),
            ready: Notify::new(),
            space: Notify::new(),
        }
    }

    pub(super) async fn send(&self, message: Message) -> io::Result<()> {
        self.enqueue(message, true, || true).await.map(|_| ())
    }

    // Commit a state change and its wire message together when space is available.
    pub(super) async fn send_committed(
        &self,
        message: Message,
        commit: impl FnOnce() -> bool,
    ) -> io::Result<bool> {
        self.enqueue(message, false, commit).await
    }

    async fn enqueue(
        &self,
        message: Message,
        merge: bool,
        commit: impl FnOnce() -> bool,
    ) -> io::Result<bool> {
        // Only the producer at the front can merge or wait for space. A later
        // delta cannot merge across a completion waiting to enter the queue.
        let _producer = self.producers.lock().await;
        loop {
            {
                let mut state = self.state.lock().unwrap();
                if state.closed {
                    return Err(io::Error::new(
                        io::ErrorKind::BrokenPipe,
                        "RPC output closed",
                    ));
                }
                if state.messages.len() < self.capacity {
                    let committed = commit();
                    if committed {
                        state.messages.push_back(message);
                        self.ready.notify_one();
                    }
                    return Ok(committed);
                }
                if merge
                    && let Some(tail) = state.messages.back_mut()
                    && merge_text(tail, &message)
                {
                    // Only ordinary notifications can reach this branch.
                    return Ok(true);
                }
            }
            self.space.notified().await;
        }
    }

    pub(super) async fn receive(&self) -> Option<Message> {
        loop {
            {
                let mut state = self.state.lock().unwrap();
                if let Some(message) = state.messages.pop_front() {
                    self.space.notify_one();
                    return Some(message);
                }
                if state.closed {
                    return None;
                }
            }
            self.ready.notified().await;
        }
    }

    pub(super) fn close(&self) {
        self.state.lock().unwrap().closed = true;
        self.space.notify_one();
        self.ready.notify_one();
    }
}

fn merge_text(older: &mut Message, newer: &Message) -> bool {
    let (Message::Notification(older), Message::Notification(newer)) = (older, newer) else {
        return false;
    };
    if older.method != "item/delta" || newer.method != "item/delta" {
        return false;
    }
    let (Some(Parameters::Named(older)), Some(Parameters::Named(newer))) =
        (&mut older.params, &newer.params)
    else {
        return false;
    };
    if older.len() != 4
        || newer.len() != 4
        || !["threadId", "turnId", "itemId"].iter().all(|&key| {
            older
                .get(key)
                .and_then(Value::as_str)
                .is_some_and(|id| Some(id) == newer.get(key).and_then(Value::as_str))
        })
    {
        return false;
    }
    let (Some(Value::String(older)), Some(Value::String(newer))) =
        (older.get_mut("text"), newer.get("text"))
    else {
        return false;
    };
    if older.len().saturating_add(newer.len()) > MERGED_TEXT_LIMIT {
        return false;
    }
    older.push_str(newer);
    true
}

#[cfg(test)]
mod tests {
    use std::{
        future::{Future, poll_fn},
        task::Poll,
        time::Duration,
    };

    use serde_json::json;
    use tokio::{pin, time::timeout};

    use super::*;

    fn delta(thread: &str, text: &str) -> Message {
        serde_json::from_value(json!({"jsonrpc":"2.0","method":"item/delta","params":{
            "threadId":thread,"turnId":"r","itemId":"a","text":text
        }}))
        .unwrap()
    }

    async fn next(outbox: &Outbox) -> Value {
        serde_json::to_value(outbox.receive().await.unwrap()).unwrap()
    }

    #[tokio::test]
    async fn pressure_combines_adjacent_text_without_crossing_a_waiting_completion() {
        timeout(Duration::from_secs(5), async {
            let outbox = Outbox::new(1);
            outbox.send(delta("t", "he")).await.unwrap();
            outbox.send(delta("t", "llo")).await.unwrap();
            let completion = serde_json::from_value(json!({
                "jsonrpc":"2.0","method":"item/completed","params":{
                    "threadId":"t","turnId":"r","item":{"id":"a","kind":"reasoning"}
                }
            }))
            .unwrap();
            let barrier = outbox.send(completion);
            pin!(barrier);
            poll_fn(|cx| {
                assert!(barrier.as_mut().poll(cx).is_pending());
                Poll::Ready(())
            })
            .await;
            let later_delta = outbox.send(delta("t", "later"));
            pin!(later_delta);
            poll_fn(|cx| {
                assert!(later_delta.as_mut().poll(cx).is_pending());
                Poll::Ready(())
            })
            .await;
            assert_eq!(next(&outbox).await["params"]["text"], "hello");
            barrier.await.unwrap();
            assert_eq!(next(&outbox).await["method"], "item/completed");
            later_delta.await.unwrap();
            assert_eq!(next(&outbox).await["params"]["text"], "later");
        })
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn closure_drains_existing_output_and_wakes_blocked_producer() {
        timeout(Duration::from_secs(5), async {
            let outbox = Outbox::new(1);
            outbox.send(delta("first", "queued")).await.unwrap();
            let other_thread = outbox.send(delta("second", "blocked"));
            pin!(other_thread);
            poll_fn(|cx| {
                assert!(other_thread.as_mut().poll(cx).is_pending());
                Poll::Ready(())
            })
            .await;
            outbox.close();
            assert_eq!(
                other_thread.await.unwrap_err().kind(),
                io::ErrorKind::BrokenPipe
            );
            assert_eq!(next(&outbox).await["params"]["text"], "queued");
            assert!(outbox.receive().await.is_none());
        })
        .await
        .unwrap();
    }
}
