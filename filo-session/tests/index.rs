use filo_session::{Session, index::Index};
use serde_json::json;
use tempfile::tempdir;

#[test]
fn index_tracks_append_and_can_be_rebuilt_without_changing_the_journal() {
    let data = tempdir().unwrap();
    let sessions = data.path().join("sessions");
    assert!(Index::refresh(data.path(), &sessions).unwrap().is_empty());

    let mut session = Session::create(&sessions, data.path(), Some("Fixture".into())).unwrap();
    session
        .append(vec![
            json!({"type":"message","message":{"role":"user","content":"Original entry"}}),
            json!({"type":"custom_message","content":"hidden fixture","display":false}),
        ])
        .unwrap();
    let indexed = Index::refresh(data.path(), &sessions).unwrap();
    assert_eq!(indexed[0].message_count, 1);
    assert_eq!(indexed[0].search("original"), Some("Original entry"));
    assert_eq!(indexed[0].search("hidden"), None);

    session
        .append(vec![json!({"type":"message","message":{
            "role":"assistant","provider":"fixture","model":"m","content":"Newest result",
            "usage":{"input":11,"output":3,"cacheRead":5,"totalTokens":14,"cost":{"total":0.01}}
        }})])
        .unwrap();
    let indexed = Index::refresh(data.path(), &sessions).unwrap();
    assert_eq!(indexed[0].message_count, 2);
    assert_eq!(indexed[0].search("newest"), Some("Newest result"));
    assert_eq!(indexed[0].usage[0].tokens.input, 11);
    let path = sessions.join(session.reference());
    let original = std::fs::read(&path).unwrap();

    std::fs::remove_file(data.path().join("index.sqlite")).unwrap();
    let rebuilt = Index::refresh(data.path(), &sessions).unwrap();
    assert_eq!(rebuilt, indexed);
    assert_eq!(std::fs::read(path).unwrap(), original);
}

#[test]
fn calendar_rebuilds_pre_activity_rows_and_preserves_saved_instants() {
    let data = tempdir().unwrap();
    let sessions = data.path().join("sessions");
    let mut session = Session::create(&sessions, data.path(), None).unwrap();
    session.append(vec![
        json!({"type":"message","id":"a","message":{"role":"assistant",
            "content":"visible","timestamp":1709233200000_i64,"usage":{"totalTokens":21}}}),
        json!({"type":"message","id":"b","message":{"role":"assistant",
            "content":"fallback","usage":{"input":4,"output":3,"cacheRead":1}}}),
        json!({"type":"message","id":"c","message":{"role":"assistant","usage":{"totalTokens":0}}}),
    ]).unwrap();
    let original = std::fs::read(sessions.join(session.reference())).unwrap();
    let first = Index::refresh(data.path(), &sessions).unwrap();
    assert_eq!(first[0].activity.len(), 2);
    assert_eq!(first[0].activity[0].millis, 1709233200000);
    assert_eq!(
        first[0].activity[1].millis,
        first[0].usage[1].timestamp.timestamp_millis()
    );
    assert_eq!(first[0].activity[1].tokens, 8);
    let db = rusqlite::Connection::open(data.path().join("index.sqlite")).unwrap();
    let mut old = serde_json::to_value(&first[0]).unwrap();
    old.as_object_mut().unwrap().remove("activity").unwrap();
    db.execute("UPDATE session_index SET document = ?1", [old.to_string()])
        .unwrap();
    assert_eq!(Index::refresh(data.path(), &sessions).unwrap(), first);
    assert_eq!(
        std::fs::read(sessions.join(session.reference())).unwrap(),
        original
    );
}
