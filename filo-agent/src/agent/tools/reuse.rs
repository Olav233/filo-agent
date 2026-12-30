//! Live, per-conversation state. Only completed, authorized reads can register a file.
mod updates;

use std::{
    collections::{BTreeMap, BTreeSet},
    io,
    path::{Path, PathBuf},
    sync::Mutex,
};

use filo_session::Journal;
use serde_json::{Value, json};

use super::{HistoryArgs, Output};
use updates::Snapshot;

pub(super) use updates::Stamp;

const MAX_SOURCES: usize = 64;
const MAX_PAGE: usize = 8 * 1024;

#[derive(Default)]
pub(in crate::agent) struct Reuse {
    files: Mutex<BTreeMap<PathBuf, Snapshot>>,
}

type Sources = BTreeSet<String>;

impl Reuse {
    fn status(&self, sources: &Sources) -> &'static str {
        if sources.is_empty() {
            return "snapshot";
        }
        let files = self.files.lock().unwrap();
        if sources
            .iter()
            .all(|id| files.values().any(|s| s.current(id)))
        {
            "tracked"
        } else {
            "stale"
        }
    }
}

pub(super) fn sources(details: &Value) -> Sources {
    details["filoSources"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .filter(|id| id.len() <= 64)
        .take(MAX_SOURCES + 1)
        .map(str::to_owned)
        .collect()
}

// The result view only reads visible, successful text results on the selected
// branch. It neither resolves paths on disk nor replays hidden messages.
pub(super) fn history(
    journal: &Journal,
    cwd: &Path,
    reuse: &Reuse,
    args: HistoryArgs,
) -> io::Result<Output> {
    if args.query.is_some() || (args.entry_id.is_some() && args.path.is_some()) {
        return Err(io::Error::other(
            "Choose one result ID, a read path, or the recent results list",
        ));
    }
    let listing = args.entry_id.is_none() && args.path.is_none();
    let mut recent = Vec::new();
    let mut skip = args.offset;
    for entry in journal.active_path().into_iter().rev() {
        let m = &entry["message"];
        let (Some(id), Some(tool)) = (entry["id"].as_str(), m["toolName"].as_str()) else {
            continue;
        };
        if entry["type"] != "message"
            || m["role"] != "toolResult"
            || m["isError"] == true
            || tool == "session_history"
            || args.entry_id.as_deref().is_some_and(|wanted| wanted != id)
        {
            continue;
        }
        let details = &m["details"];
        let path = details["paths"][0].as_str();
        if let Some(wanted) = &args.path
            && (tool != "read"
                || details["filoWholeFile"] != true
                || !path.is_some_and(|p| Path::new(p) == cwd.join(wanted))
                    && details["filoReadPath"] != *wanted)
        {
            continue;
        }
        let Some(text) = super::super::dedup::original_text(m) else {
            continue;
        };
        if listing && skip > 0 {
            skip -= 1;
            continue;
        }
        let deps = sources(details);
        let mut item = json!({"id":id,"tool":tool,"status":reuse.status(&deps)});
        if let Some(p) = details["filoReadPath"].as_str().filter(|p| p.len() <= 256) {
            item["path"] = json!(p);
        }
        if (tool == "read" && details["filoWholeFile"] != true)
            || details["truncated"] == true
            || details["resultLimitReached"] == true
            || details["fullOutputPath"].is_string()
        {
            item["partial"] = json!(true);
        }
        if listing {
            recent.push(item);
            if !fits(&json!(recent)) {
                recent.pop();
                break;
            }
            if recent.len() == 10 {
                break;
            }
            continue;
        }
        let start = text.ceil_char_boundary(args.offset.min(text.len()));
        let mut end = text.floor_char_boundary((start + MAX_PAGE - 512).min(text.len()));
        loop {
            item["text"] = json!(&text[start..end]);
            item["nextOffset"] = json!((end < text.len()).then_some(end));
            if fits(&item) {
                return Ok(Output::with_details(
                    item.to_string(),
                    json!({"entryId":id,"filoSources":deps}),
                ));
            }
            end = text.floor_char_boundary(start + (end - start) / 2);
            if end <= start {
                return Err(io::Error::other("Result metadata too large"));
            }
        }
    }
    if listing {
        Ok(Output::text(json!(recent).to_string()))
    } else {
        Err(io::Error::new(
            io::ErrorKind::NotFound,
            "No matching successful text result on this branch. Read the file if needed.",
        ))
    }
}

fn fits(value: &Value) -> bool {
    serde_json::to_vec(&value.to_string()).is_ok_and(|s| s.len() <= MAX_PAGE)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_read_only_supersedes_its_own_previous_version() {
        let reuse = Reuse::default();
        let tmp = tempfile::tempdir().unwrap();
        let stamp = Stamp::from(&std::fs::metadata(tmp.path()).unwrap());
        let add = |path, text| reuse.register(path, stamp.clone(), text, false).unwrap();
        let a = add("a", "one");
        let b = add("b", "two");
        assert_eq!(add("a", "one"), a);

        let versions = |ids: &[&str]| ids.iter().map(|s| s.to_string()).collect();
        assert_eq!(reuse.status(&versions(&[&a, &b])), "tracked");
        assert_ne!(add("b", "three"), b);
        assert_eq!(reuse.status(&versions(&[&a, &b])), "stale");
        assert_eq!(reuse.status(&versions(&[&a])), "tracked");
        reuse.written("a", None);
        assert_eq!(reuse.status(&versions(&[&a])), "stale");
    }
}
