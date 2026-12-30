use std::{fs, io::Write, path::Path};

use filo_session::{Journal, Session, project};
use serde_json::{Value, json};

const HEADER: &str = r#"{"type":"session","version":3,"id":"fixture","timestamp":"2026-12-10T00:00:00.000Z","cwd":"/fixture"}"#;

fn put(fixture: &Path, lines: &[Value]) {
    let mut data = format!("{HEADER}\n");
    for entry in lines {
        data.push_str(&entry.to_string());
        data.push('\n');
    }
    fs::write(fixture, data).unwrap();
}

fn user(id: &str, parent: Option<&str>, content: &str) -> Value {
    json!({"type":"message","id":id,"parentId":parent,"timestamp":"2026-12-10T00:00:00Z",
           "message":{"role":"user","content":content,"timestamp":0}})
}

#[cfg(windows)]
#[test]
fn writes_and_resumes_a_session_with_a_canonical_windows_cwd() {
    let dir = tempfile::tempdir().unwrap();
    let cwd = dir.path().canonicalize().unwrap();
    let mut session = Session::create(dir.path(), &cwd, None).unwrap();
    session.append(vec![user("a", None, "hello")]).unwrap();
    let reference = session.reference().to_owned();
    assert!(!reference.contains('?'));
    drop(session);

    let resumed = Session::resume(dir.path(), &reference).unwrap();
    assert_eq!(resumed.journal().cwd(), cwd);
    assert_eq!(
        resumed.journal().active_path()[0]["message"]["content"],
        "hello"
    );
}

#[cfg(windows)]
#[test]
fn a_live_writer_allows_history_reads_but_excludes_a_second_writer() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("busy.jsonl");
    put(&path, &[user("a", None, "saved")]);
    let session = Session::resume(dir.path(), "busy.jsonl").unwrap();
    assert!(fs::read_to_string(&path).unwrap().contains("saved"));
    assert!(Session::resume(dir.path(), "busy.jsonl").is_err());
    drop(session);
    Session::resume(dir.path(), "busy.jsonl").unwrap();
}

#[test]
fn resumes_one_branch_and_keeps_unrecognized_entries_verbatim() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("branches.jsonl");
    let unknown =
        json!({"type":"future-type","id":"meta","parentId":"c","nested":{"value":[1,2,3]}});
    put(
        &path,
        &[
            user("a", None, "root"),
            user("b", Some("a"), "old branch"),
            user("c", Some("a"), "new branch"),
            unknown.clone(),
        ],
    );
    let original = fs::read(&path).unwrap();
    let mut session = Session::resume(dir.path(), "branches.jsonl").unwrap();
    let journal = session.journal();
    assert_eq!(journal.path(Some("b")).unwrap().len(), 2);
    assert_eq!(journal.active_path().len(), 3);
    assert_eq!(journal.active_path()[2], &unknown);
    assert_eq!(
        project(&journal.active_path())
            .iter()
            .map(|m| &m["content"])
            .collect::<Vec<_>>(),
        vec![&json!("root"), &json!("new branch")]
    );
    assert!(Session::resume(dir.path(), "branches.jsonl").is_err());
    session
        .append(vec![json!({"type":"session_info","name":"Resumed"})])
        .unwrap();
    let saved = fs::read(&path).unwrap();
    assert!(saved.starts_with(&original));
    session
        .append_at(
            "a",
            vec![json!({
                "type":"message","message":{"role":"user","content":"new sibling","timestamp":0},
            })],
        )
        .unwrap();
    let reopened = Journal::read(dir.path(), "branches.jsonl").unwrap();
    assert!(fs::read(&path).unwrap().starts_with(&saved));
    assert_eq!(reopened.active_path().len(), 2);
    assert_eq!(reopened.active_path()[1]["parentId"], "a");
    assert_eq!(reopened.path(Some("meta")).unwrap().len(), 3);
}

#[test]
fn repairs_a_torn_tail_by_separating_the_next_record() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("closed.jsonl");
    put(&path, &[user("a", None, "root")]);
    let mut file = fs::OpenOptions::new().append(true).open(&path).unwrap();
    file.write_all(b"{\"type\": \"messa").unwrap();
    let original = fs::read(&path).unwrap();
    let mut session = Session::resume(dir.path(), "closed.jsonl").unwrap();
    session
        .append(vec![
            json!({"type":"message","message":{"role":"user","content":"new","timestamp":0}}),
        ])
        .unwrap();
    assert!(fs::read(&path).unwrap().starts_with(&original));
    let logged = Journal::read(dir.path(), "closed.jsonl").unwrap();
    assert_eq!(
        project(&logged.active_path())
            .iter()
            .map(|m| &m["content"])
            .collect::<Vec<_>>(),
        vec![&json!("root"), &json!("new")]
    );
}

#[test]
fn reads_legacy_linear_sessions_without_modifying_the_source() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("legacy.jsonl");
    fs::write(&path, concat!(
        "{\"type\":\"session\",\"id\":\"legacy\",\"timestamp\":\"2026-12-10T00:00:00.000Z\",\"cwd\":\"/fixture\"}\n",
        "{\"type\":\"message\",\"message\":{\"role\":\"user\",\"content\":\"hello\"}}\n",
        "{\"type\":\"message\",\"message\":{\"role\":\"hookMessage\",\"content\":\"legacy context\"}}\n",
    )).unwrap();
    let original = fs::read(&path).unwrap();
    let journal = Journal::read(dir.path(), "legacy.jsonl").unwrap();
    let messages = project(&journal.active_path());
    assert_eq!(messages[1]["role"], "custom");
    let session = Session::resume(dir.path(), "legacy.jsonl").unwrap();
    assert_ne!(session.reference(), "legacy.jsonl");
    assert_eq!(
        session.journal().header()["parentSession"],
        json!(path.canonicalize().unwrap())
    );
    assert_eq!(project(&session.journal().active_path()), messages);
    assert_eq!(fs::read(&path).unwrap(), original);
}

#[test]
fn reads_a_compacted_branch_and_keeps_raw_messages_for_display() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("compacted.jsonl");
    put(
        &path,
        &[
            user("a", None, "old text"),
            user("b", Some("a"), "keep"),
            json!({"type":"compaction","id":"compact","parentId":"b","summary":"earlier notes","firstKeptEntryId":"b"}),
            json!({"type":"context_edit","id":"edit","parentId":"compact","targetId":"b","replacement":{"content":"replacement"}}),
        ],
    );
    let journal = Journal::read(dir.path(), "compacted.jsonl").unwrap();
    let raw = journal.active_path();
    assert_eq!(raw[1]["message"]["content"], "keep");
    let projected = project(&raw);
    assert_eq!(projected[0]["role"], "compactionSummary");
    assert_eq!(projected[1]["content"], "replacement");
}

#[test]
fn a_new_session_is_created_on_first_message_and_detects_external_writes() {
    let dir = tempfile::tempdir().unwrap();
    let mut session = Session::create(dir.path(), dir.path(), None).unwrap();
    let path = dir.path().join(session.reference());
    assert!(!path.exists());
    session
        .append(vec![
            json!({"type":"message","message":{"role":"user","content":"one","timestamp":0}}),
        ])
        .unwrap();
    assert!(path.is_file());
    let mut external = fs::OpenOptions::new().append(true).open(&path).unwrap();
    external.write_all(b"\n").unwrap();
    let edited = fs::read(&path).unwrap();
    assert!(
        session
            .append(vec![
                json!({"type":"message","message":{"role":"user","content":"two","timestamp":1}})
            ])
            .is_err()
    );
    assert_eq!(fs::read(&path).unwrap(), edited);
}

#[test]
fn opening_v2_leaves_source_intact_and_writes_a_v3_copy_on_append() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("v2.jsonl");
    let header = HEADER.replace("\"version\":3", "\"version\":2");
    let user = user("a", None, "legacy");
    fs::write(&path, format!("{header}\n{user}\n")).unwrap();
    let original = fs::read(&path).unwrap();
    let mut session = Session::resume(dir.path(), "v2.jsonl").unwrap();
    let copied = session.reference().to_string();
    session
        .append(vec![
            json!({"type":"message","message":{"role":"user","content":"new","timestamp":0}}),
        ])
        .unwrap();
    let journal = Journal::read(dir.path(), &copied).unwrap();
    assert_eq!(journal.header()["version"], 3);
    assert_eq!(journal.active_path()[1]["parentId"], "a");
    assert_eq!(fs::read(&path).unwrap(), original);
}
