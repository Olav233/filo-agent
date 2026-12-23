//! Detect degenerate model output before any tool in the reply can run.
use std::collections::HashMap;

use filo_llm::{StreamEvent, ToolCall};
use miniz_oxide::deflate::compress_to_vec_zlib;
use sha2::{Digest, Sha256};

pub(super) const MAX_RESENDS: u64 = 2;
const WINDOW: usize = 4000;
const STRIDE: usize = 256;
pub(super) type Fingerprint = [u8; 32];

pub(super) fn call_key(call: &ToolCall) -> Fingerprint {
    // The call id changes on every attempt. Object key order is immaterial.
    let mut args = serde_json::Value::Object(call.arguments.clone());
    args.sort_all_objects();
    let mut hash = Sha256::new();
    hash.update(call.name.as_bytes());
    hash.update([0]);
    hash.update(args.to_string());
    hash.finalize().into()
}

#[derive(Default)]
struct Window {
    units: Vec<u16>,
}

impl Window {
    fn push(&mut self, delta: &str) -> bool {
        // Match the reference's UTF-16 window and UTF-8 compressed byte count.
        for unit in delta.encode_utf16() {
            self.units.push(unit);
            if self.units.len() == WINDOW {
                let text = String::from_utf16_lossy(&self.units);
                self.units.drain(..STRIDE);
                if compress_to_vec_zlib(text.as_bytes(), 6).len() * 100 < text.len() * 8 {
                    return true;
                }
            }
        }
        false
    }
}

#[derive(Default)]
pub(super) struct StreamGuard {
    text: Window,
    reasoning: Window,
    args: HashMap<u32, Window>,
    calls: HashMap<Fingerprint, u8>,
}

impl StreamGuard {
    pub(super) fn observe(&mut self, event: &StreamEvent) -> bool {
        match event {
            StreamEvent::TextDelta(text) => self.text.push(text),
            StreamEvent::ReasoningDelta(text) => self.reasoning.push(text),
            StreamEvent::ToolCallDelta {
                index, arguments, ..
            } => self.args.entry(*index).or_default().push(arguments),
            StreamEvent::ToolCallReady { index, call } => {
                self.args.remove(index);
                let count = self.calls.entry(call_key(call)).or_default();
                *count += 1;
                *count >= 5
            }
            _ => false,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn call(id: usize, args: serde_json::Value) -> StreamEvent {
        StreamEvent::ToolCallReady {
            index: id as u32,
            call: ToolCall {
                name: "read".into(),
                id: id.to_string(),
                arguments: args.as_object().unwrap().clone(),
            },
        }
    }

    #[test]
    fn five_identical_calls_in_one_reply_ignore_ids_and_argument_order() {
        let mut guard = StreamGuard::default();
        for i in 0..4 {
            assert!(!guard.observe(&call(i, json!({"path":"a","limit":5}))));
            assert!(!guard.observe(&call(5 + i, json!({"path":i}))));
        }
        assert!(guard.observe(&call(10, json!({"limit":5,"path":"a"}))));
        assert!(!StreamGuard::default().observe(&call(11, json!({"path":"a","limit":5}))));
    }

    #[test]
    fn each_stream_has_an_independent_bounded_sliding_window() {
        let mut guard = StreamGuard::default();
        let args = |index, text: String| StreamEvent::ToolCallDelta {
            index,
            id: None,
            name: None,
            arguments: text,
        };
        assert!(!guard.observe(&StreamEvent::TextDelta("a".repeat(3999))));
        assert!(!guard.observe(&StreamEvent::ReasoningDelta("🤔".repeat(1999))));
        assert!(!guard.observe(&args(1, "测".repeat(3999))));
        assert!(!guard.observe(&args(2, "试".repeat(3999))));
        assert!(guard.observe(&args(2, "试".into())));
        assert!(guard.observe(&StreamEvent::TextDelta("a".into())));
        assert!(guard.observe(&StreamEvent::ReasoningDelta("🤔".into())));
        let mut window = Window::default();
        let noise = (0..2000)
            .map(|n| format!("{:x}", n * 7993))
            .collect::<String>();
        assert!(!window.push(&noise));
        assert!(window.push(&".".repeat(4500)));
        assert!(window.units.len() <= 4000);
    }
}
