use std::collections::HashMap;

use serde_json::{Value, json};

/// Build model-visible messages from the active branch while keeping the journal intact.
pub fn project(path: &[&Value]) -> Vec<Value> {
    project_with_ids(path)
        .into_iter()
        .map(|(_, message)| message)
        .collect()
}

pub fn project_with_ids<'a>(path: &[&'a Value]) -> Vec<(Option<&'a str>, Value)> {
    let mut selected = Vec::new();
    if let Some(index) = path.iter().rposition(|entry| entry["type"] == "compaction") {
        let checkpoint = path[index];
        selected.push(checkpoint);
        if let Some(start) = path[..index]
            .iter()
            .position(|entry| entry["id"] == checkpoint["firstKeptEntryId"])
        {
            selected.extend(path[start..index].iter().copied().filter(|entry| {
                entry["type"] != "compaction" && entry["message"]["role"] != "system"
            }));
        }
        selected.extend_from_slice(&path[index + 1..]);
    } else {
        selected.extend_from_slice(path);
    }

    let edits: HashMap<_, _> = selected
        .iter()
        .filter(|entry| entry["type"] == "context_edit")
        .filter_map(|entry| Some((entry["targetId"].as_str()?, entry.get("replacement")?)))
        .collect();
    let provider_state: HashMap<_, _> = selected
        .iter()
        .filter(|entry| entry["type"] == "custom" && entry["customType"] == "filo.provider-output")
        .filter_map(|entry| {
            Some((
                entry["data"]["assistantId"].as_str()?,
                entry["data"].get("state")?,
            ))
        })
        .collect();
    let mut messages = Vec::new();
    for entry in selected {
        match entry["type"].as_str() {
            Some("message") => {
                let mut message = entry["message"].clone();
                if let Some(replacement) = entry["id"].as_str().and_then(|id| edits.get(id)) {
                    if replacement.is_null() {
                        continue;
                    }
                    if let Some(content) = replacement.get("content") {
                        message["content"] = content.clone();
                    }
                } else if let Some(state) = entry["id"].as_str().and_then(|id| provider_state.get(id))
                    && message["role"] == "assistant"
                {
                    message["filo.provider-output"] = (*state).clone();
                }
                messages.push((entry["id"].as_str(), message));
            }
            Some("compaction") => {
                if let Some(system) = entry.get("systemMessage").filter(|message| message.is_object()) {
                    messages.push((None, system.clone()));
                }
                messages.push((None, json!({"role":"compactionSummary", "summary": entry["summary"]})));
            }
            Some("branch_summary") => messages.push((None, json!({"role":"branchSummary", "summary": entry["summary"]}))),
            Some("custom_message") => messages.push((None, json!({
                "role":"custom", "customType":entry["customType"], "content":entry["content"], "display":entry["display"],
            }))),
            _ => (),
        }
    }
    messages
}
