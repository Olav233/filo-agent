//! Reuse only text actually available to the current model. Journal records stay intact.
use std::{
    collections::{HashMap, HashSet, hash_map::DefaultHasher},
    hash::{Hash, Hasher},
};

use serde_json::{Value, json};

const MIN_TOKENS: usize = 500;
const MAX_ENTRIES: usize = 64;
const MAX_BYTES: usize = 512 * 1024;

#[derive(Clone, Eq, PartialEq, Hash)]
pub(super) struct Key {
    name: String,
    args: Value,
    paths: Value,
}

struct Source {
    entry: String,
    digest: u64,
    text: String,
    last_used: u64,
}

pub(super) struct Reference {
    source: String,
    pub(super) text: String,
}

#[derive(Default)]
pub(super) struct Index {
    sources: HashMap<Key, Source>,
    bytes: usize,
    clock: u64,
}

pub(super) fn large(text: &str) -> bool {
    text.len().div_ceil(4) > MIN_TOKENS && text.len() <= 50 * 1024
}

fn digest(text: &str) -> u64 {
    let mut hash = DefaultHasher::new();
    text.hash(&mut hash);
    hash.finish()
}

// A local loop hint belongs to the model's projection, never the file.
// Other annotations and mixed results remain ineligible for reuse.
fn read_reminder(m: &Value) -> Option<&str> {
    let [_, note] = m["content"].as_array()?.as_slice() else {
        return None;
    };
    if note["filoReadReminder"] == true
        && note["type"] == "text"
        && (matches!(
            m["toolName"].as_str(),
            Some("read" | "grep" | "find" | "ls")
        ) || m["details"]["filoDedup"] == true)
    {
        return note["text"].as_str();
    }
    None
}

pub(super) fn original_text(m: &Value) -> Option<&str> {
    match &m["content"] {
        Value::String(text) => Some(text),
        Value::Array(blocks)
            if (blocks.len() == 1 || read_reminder(m).is_some()) && blocks[0]["type"] == "text" =>
        {
            blocks[0]["text"].as_str()
        }
        _ => None,
    }
}

// A complete, requested range may still advertise the next offset in a longer file.
pub(super) fn candidate<'a>(args: &Value, m: &'a Value) -> Option<(Key, &'a str)> {
    let details = &m["details"];
    let name = m["toolName"].as_str()?;
    if m["isError"] == true
        || (details["truncated"] == true
            && !(name == "read" && details["filoRangeComplete"] == true && args["limit"].is_u64()))
        || details["resultLimitReached"] == true
        || details.get("fullOutputPath").is_some()
        || !args.is_object()
    {
        return None;
    }
    let paths = match name {
        "read" | "grep" | "ls" | "find" => details["paths"].clone(),
        "bash" if details["exitCode"] == 0 => details["paths"].clone(),
        _ if (name.starts_with("mcp__") || name == "mcp_invoke")
            && details["filoReadOnly"] == true =>
        {
            details["paths"].clone()
        }
        _ => return None,
    };
    let text = original_text(m)?;
    if !large(text) || args.to_string().len() > 16 * 1024 {
        return None;
    }
    let mut args = args.clone();
    if name == "read" {
        let object = args.as_object_mut()?;
        object.remove("forceFull");
        object.entry("offset").or_insert(json!(1));
    }
    let key = Key {
        name: name.to_owned(),
        args,
        paths,
    };
    Some((key, text))
}

impl Index {
    pub(super) fn observe(&mut self, id: &str, args: &Value, m: &Value) -> Option<Reference> {
        let name = m["toolName"].as_str()?;
        if matches!(name, "write" | "edit") {
            if let Some(paths) = m["details"]["paths"].as_array() {
                self.sources.retain(|k, src| {
                    let remove = k
                        .paths
                        .as_array()
                        .is_some_and(|prior| prior.iter().any(|p| paths.contains(p)));
                    if remove {
                        self.bytes -= src.text.len();
                    }
                    !remove
                });
            }
            return None;
        }
        if m["details"]["filoDedup"] != true {
            return None;
        }
        let (key, text) = candidate(args, m)?;
        self.clock += 1;
        let hash = digest(text);
        if let Some(src) = self.sources.get_mut(&key)
            && !(name == "read" && args["forceFull"] == true)
            && src.digest == hash
            && src.text == text
        {
            src.last_used = self.clock;
            let status = if name == "bash" { " (exit 0)" } else { "" };
            let retry = if name == "read" {
                " Set forceFull=true to read in full."
            } else {
                ""
            };
            let mut text = format!(
                "[{name} completed{status}. Output identical to visible session entry {}. Reuse that output or use session_history with that entryId if available.{retry}]",
                src.entry
            );
            if let Some(note) = read_reminder(m) {
                text.push_str("\n\n");
                text.push_str(note);
            }
            return Some(Reference {
                source: src.entry.clone(),
                text,
            });
        }
        if let Some(prev) = self.sources.remove(&key) {
            self.bytes -= prev.text.len();
        }
        // At most 64 sources. Scan only on eviction, never on a hit.
        while self.sources.len() >= MAX_ENTRIES || self.bytes + text.len() > MAX_BYTES {
            let (oldest, source) = self.sources.iter().min_by_key(|(_, s)| s.last_used)?;
            self.bytes -= source.text.len();
            self.sources.remove(&oldest.clone());
        }
        self.bytes += text.len();
        self.sources.insert(
            key,
            Source {
                entry: id.into(),
                digest: hash,
                text: text.into(),
                last_used: self.clock,
            },
        );
        None
    }

    pub(super) fn rebuild<'a>(&mut self, path: &[&'a Value]) -> Vec<(Option<&'a str>, Value)> {
        *self = Self::default();
        let mut messages = filo_session::project_with_ids(path);
        let edited: HashSet<_> = path
            .iter()
            .filter(|e| e["type"] == "context_edit")
            .filter_map(|e| e["targetId"].as_str())
            .collect();
        let args = arguments(&messages);
        let mut notes = Vec::new();
        for (pos, (id, message)) in messages.iter().enumerate() {
            if let Some(id) = *id
                && !edited.contains(id)
                && let Some(args) = args.get(id)
                && let Some(note) = self.observe(id, args, message)
            {
                notes.push((pos, note));
            }
        }
        for (pos, note) in notes {
            let message = &mut messages[pos].1;
            message["content"] = json!([{"type":"text","text":note.text}]);
            message["details"]["filoReference"] = json!(note.source);
        }
        messages
    }
}

// Match within one assistant turn. A provider may reuse call IDs later in a session.
pub(super) fn arguments<'a>(messages: &'a [(Option<&str>, Value)]) -> HashMap<&'a str, &'a Value> {
    let mut results = HashMap::new();
    let mut calls = HashMap::new();
    for (id, m) in messages {
        match m["role"].as_str() {
            Some("assistant") => {
                calls.clear();
                if matches!(
                    m["stopReason"].as_str(),
                    Some("aborted" | "error" | "pending")
                ) {
                    continue;
                }
                for block in m["content"].as_array().into_iter().flatten() {
                    if block["type"] == "toolCall"
                        && let Some(call) = block["id"].as_str()
                    {
                        calls.insert(call, block);
                    }
                }
            }
            Some("toolResult") => {
                if let Some(id) = *id
                    && let Some(call) = m["toolCallId"].as_str().and_then(|id| calls.remove(id))
                    && call["name"] == m["toolName"]
                {
                    results.insert(id, &call["arguments"]);
                }
            }
            Some("system") => (),
            _ => calls.clear(),
        }
    }
    results
}

pub(super) fn project_with_ids<'a>(path: &[&'a Value]) -> Vec<(Option<&'a str>, Value)> {
    Index::default().rebuild(path)
}

pub(super) fn project(path: &[&Value]) -> Vec<Value> {
    project_with_ids(path).into_iter().map(|(_, m)| m).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn output(name: &str, text: &str) -> Value {
        json!({"role":"toolResult","toolCallId":"c","toolName":name,
            "content":[{"type":"text","text":text}],"details":{"paths":["/demo"],"filoDedup":true},
            "isError":false})
    }

    #[test]
    fn identical_large_reads_are_referenced_until_changed_or_requested_in_full() {
        let mut index = Index::default();
        let args = json!({"path":"demo"});
        let m = output("read", &"a".repeat(2400));
        assert!(index.observe("first", &args, &m).is_none());
        let stub = index.observe("second", &args, &m).unwrap().text;
        assert!(stub.contains("first") && stub.len() < 300);
        assert!(
            index
                .observe("third", &args, &m)
                .unwrap()
                .text
                .contains("first")
        );
        for i in 4..=300 {
            let note = index
                .observe(&i.to_string(), &args, &m)
                .expect("visible source");
            assert!(note.text.contains("entry first."));
        }
        assert!(
            index
                .observe("force", &json!({"path":"demo","forceFull":true}), &m)
                .is_none()
        );
        assert!(
            index
                .observe("next", &args, &m)
                .unwrap()
                .text
                .contains("force")
        );
        assert!(
            index
                .observe("range", &json!({"path":"demo","offset":2}), &m)
                .is_none()
        );
        let changed = output("read", &"b".repeat(2400));
        assert!(index.observe("edit", &args, &changed).is_none());
        assert!(index.observe("back", &args, &m).is_none());
        index.observe("w", &json!({}), &output("write", "OK"));
        assert!(index.observe("written", &args, &m).is_none());
    }

    #[test]
    fn limits_evict_only_the_least_recently_used_entries() {
        for (size, limit) in [(2400, MAX_ENTRIES), (50 * 1024, MAX_BYTES / (50 * 1024))] {
            let mut index = Index::default();
            let m = output("read", &"x".repeat(size));
            let args = |i: usize| json!({"path":format!("file-{i}")});
            for i in 0..limit {
                assert!(index.observe(&i.to_string(), &args(i), &m).is_none());
            }
            assert!(index.observe("hot", &args(0), &m).is_some());
            assert!(index.observe("new", &args(limit), &m).is_none());
            assert_eq!(index.sources.len(), limit);
            assert_eq!(index.bytes, limit * size);
            assert!(index.observe("hot-again", &args(0), &m).is_some());
            assert!(index.observe("cold", &args(1), &m).is_none());
            assert!(index.observe("warm", &args(limit), &m).is_some());
        }
    }

    #[test]
    fn excludes_small_partial_failed_image_and_unmarked_results() {
        let mut index = Index::default();
        let args = json!({"path":"demo"});
        let full = output("read", &"a".repeat(2400));
        let mut failed = full.clone();
        failed["isError"] = json!(true);
        let mut truncated = full.clone();
        truncated["details"]["truncated"] = json!(true);
        let mut old = full.clone();
        old["details"]["filoDedup"] = Value::Null;
        let mut mixed = full.clone();
        mixed["content"]
            .as_array_mut()
            .unwrap()
            .push(json!({"type":"image"}));
        for m in [
            failed,
            truncated,
            old,
            mixed,
            output("read", &"s".repeat(2000)),
            output("session_history", &"s".repeat(2200)),
            output("edit", &"s".repeat(2200)),
        ] {
            assert!(index.observe("a", &args, &m).is_none());
            assert!(index.observe("b", &args, &m).is_none());
        }
    }

    #[test]
    fn command_status_and_search_scope_survive_deduplication() {
        let mut index = Index::default();
        let body = "l".repeat(2400);
        let command = json!({"command":"test"});
        let mut result = output("bash", &body);
        result["details"]["exitCode"] = json!(0);
        assert!(index.observe("a", &command, &result).is_none());
        assert!(
            index
                .observe("b", &command, &result)
                .unwrap()
                .text
                .contains("exit 0")
        );
        result["details"]["exitCode"] = json!(1);
        assert!(index.observe("c", &command, &result).is_none());
        let search = output("grep", &body);
        for pattern in ["x", "y"] {
            let q = json!({"pattern":pattern});
            assert!(index.observe("r", &q, &search).is_none());
            assert!(index.observe("s", &q, &search).is_some());
        }
    }

    #[test]
    fn every_projection_rebuilds_from_visible_bodies_even_after_cut_or_rewind() {
        let raw = "R".repeat(2300);
        let mut entries = Vec::new();
        for id in ["a", "b", "c"] {
            entries.push(json!({"type":"message","id":format!("call{id}"),"message":{"role":"assistant","content":[
                {"type":"toolCall","name":"read","id":"c","arguments":{"path":"demo"}}]}}));
            entries.push(json!({"type":"message","id":id,"message":output("read",&raw)}));
        }
        let results = |entries: &[Value]| {
            let path = entries.iter().collect::<Vec<_>>();
            project(&path)
                .into_iter()
                .filter(|m| m["role"] == "toolResult")
                .map(|m| filo_session::index::content_text(&m["content"]))
                .collect::<Vec<_>>()
        };
        assert_eq!(results(&entries[..2]), vec![raw.clone()]);
        let initial = results(&entries);
        assert_eq!(initial[0], raw);
        assert!(initial[1].contains("entry a") && initial[2].contains("entry a"));
        for mark in [
            json!({"type":"compaction","firstKeptEntryId":"callb","summary":"earlier"}),
            json!({"type":"context_edit","targetId":"a","replacement":{"content":"removed"}}),
        ] {
            let mut path = entries.clone();
            path.push(mark);
            let result = results(&path);
            if path.last().unwrap()["type"] == "context_edit" {
                assert_eq!(result[0], "removed");
            }
            assert_eq!(result[result.len() - 2], raw);
            assert!(result.last().unwrap().contains("entry b"));
        }
        assert_eq!(results(&entries), initial);
        assert_eq!(entries[3]["message"]["content"][0]["text"], raw);
    }

    #[test]
    fn only_explicit_complete_ranges_and_read_only_remotes_can_match() {
        let mut index = Index::default();
        let mut m = output("read", &"x".repeat(2500));
        let args = json!({"path":"demo","offset":2,"limit":5});
        m["details"]["truncated"] = json!(true);
        m["details"]["nextOffset"] = json!(7);
        m["details"]["filoRangeComplete"] = json!(true);
        assert!(index.observe("a", &args, &m).is_none());
        assert!(index.observe("b", &args, &m).is_some());
        let mut m = output("mcp__fixture__list", &"x".repeat(2300));
        assert!(index.observe("a", &args, &m).is_none());
        assert!(index.observe("b", &args, &m).is_none());
        m["details"]["filoReadOnly"] = json!(true);
        assert!(index.observe("c", &args, &m).is_none());
        assert!(
            index
                .observe("d", &args, &m)
                .unwrap()
                .text
                .contains("entry c")
        );
    }
}
