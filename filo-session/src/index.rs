//! Rebuildable query data derived from the session journals.

use std::{
    collections::HashSet,
    fs, io,
    path::{Path, PathBuf},
    time::Duration,
};

use chrono::{DateTime, Utc};
use rusqlite::{Connection, TransactionBehavior, params};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::{Journal, relative_ref};

pub struct Index;

impl Index {
    pub fn refresh(data: &Path, sessions: &Path) -> io::Result<Vec<IndexedSession>> {
        let root = match sessions.canonicalize() {
            Ok(root) => root,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
            Err(error) => return Err(error),
        };
        fs::create_dir_all(data)?;
        let db_path = data.join("index.sqlite");
        let mut create = fs::OpenOptions::new();
        create.read(true).write(true).create(true).truncate(false);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            create.mode(0o600);
        }
        create.open(&db_path)?;
        let mut db = Connection::open(db_path).map_err(io::Error::other)?;

        db.busy_timeout(Duration::from_secs(5))
            .map_err(io::Error::other)?;
        db.execute_batch(
            "CREATE TABLE IF NOT EXISTS session_index (
            root TEXT NOT NULL, reference TEXT NOT NULL,
            size INTEGER NOT NULL, modified TEXT NOT NULL, document TEXT NOT NULL,
            PRIMARY KEY (root, reference)
        )",
        )
        .map_err(io::Error::other)?;
        let tx = db
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(io::Error::other)?;
        let root_id = root.to_string_lossy();
        let mut stored = tx
            .prepare("SELECT reference FROM session_index WHERE root = ?1")
            .map_err(io::Error::other)?;
        let mut removed = stored
            .query_map([&root_id], |row| row.get::<_, String>(0))
            .map_err(io::Error::other)?
            .collect::<Result<HashSet<_>, _>>()
            .map_err(io::Error::other)?;
        drop(stored);
        let mut output = Vec::new();
        let mut directories = vec![root.clone()];
        while let Some(directory) = directories.pop() {
            let entries = match fs::read_dir(&directory) {
                Ok(entries) => entries,
                Err(error) if error.kind() == io::ErrorKind::NotFound => continue,
                Err(error) => return Err(error),
            };
            for entry in entries {
                let entry = entry?;
                let kind = entry.file_type()?;
                let path = entry.path();
                if kind.is_dir() {
                    directories.push(path);
                } else if kind.is_file() && path.extension().is_some_and(|ext| ext == "jsonl") {
                    let reference = relative_ref(&root, &path)?;
                    if let Some(row) = load(&tx, &root_id, &root, &path, &reference)? {
                        removed.remove(&reference);
                        output.push(row);
                    }
                }
            }
        }
        for reference in removed {
            tx.execute(
                "DELETE FROM session_index WHERE root = ?1 AND reference = ?2",
                params![root_id, reference],
            )
            .map_err(io::Error::other)?;
        }
        tx.commit().map_err(io::Error::other)?;
        output.sort_by(|left, right| {
            right
                .modified
                .cmp(&left.modified)
                .then(left.reference.cmp(&right.reference))
        });
        Ok(output)
    }
}

fn load(
    db: &Connection,
    root_id: &str,
    root: &Path,
    path: &Path,
    reference: &str,
) -> io::Result<Option<IndexedSession>> {
    let metadata = match path.metadata() {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error),
    };
    let modified: DateTime<Utc> = metadata.modified()?.into();
    let size = i64::try_from(metadata.len()).map_err(io::Error::other)?;
    let fingerprint = modified.to_rfc3339_opts(chrono::SecondsFormat::Nanos, true);
    let mut query = db.prepare_cached(
        "SELECT document FROM session_index WHERE root=?1 AND reference=?2 AND size=?3 AND modified=?4",
    ).map_err(io::Error::other)?;
    if let Some(value) = query
        .query(params![root_id, reference, size, fingerprint])
        .map_err(io::Error::other)?
        .next()
        .map_err(io::Error::other)?
        .and_then(|row| row.get::<_, String>(0).ok())
        .and_then(|value| serde_json::from_str(&value).ok())
    {
        return Ok(Some(value));
    }
    let journal = match Journal::read(root, reference) {
        Ok(journal) => journal,
        Err(error)
            if matches!(
                error.kind(),
                io::ErrorKind::InvalidData | io::ErrorKind::NotFound
            ) =>
        {
            return Ok(None);
        }
        Err(error) => return Err(error),
    };
    let record = IndexedSession::new(&journal, reference, &fingerprint);
    db.execute(
        "INSERT OR REPLACE INTO session_index VALUES (?1, ?2, ?3, ?4, ?5)",
        params![
            root_id,
            reference,
            size,
            fingerprint,
            serde_json::to_string(&record)?
        ],
    )
    .map_err(io::Error::other)?;
    Ok(Some(record))
}

#[derive(Debug, Serialize, Deserialize, PartialEq)]
pub struct IndexedSession {
    pub reference: String,
    pub cwd: PathBuf,
    pub name: Option<String>,
    pub preview: String,
    pub created: Value,
    pub modified: String,
    pub message_count: u64,
    text: Vec<String>,
    pub usage: Vec<UsageEntry>,
    // Required so rows built before calendar support are recomputed from the journal.
    pub activity: Vec<ReplyActivity>,
}

impl IndexedSession {
    fn new(journal: &Journal, reference: &str, modified: &str) -> Self {
        let visible: Vec<_> = journal
            .active_path()
            .into_iter()
            .map(|entry| &entry["message"])
            .filter(|message| matches!(message["role"].as_str(), Some("user" | "assistant")))
            .collect();
        let preview = visible
            .iter()
            .find(|message| message["role"] == "user")
            .map(|message| {
                content_text(&message["content"])
                    .chars()
                    .take(160)
                    .collect()
            })
            .unwrap_or_default();
        let text = visible
            .iter()
            .map(|message| content_text(&message["content"]))
            .filter(|text| !text.is_empty())
            .collect();
        Self {
            reference: reference.into(),
            cwd: journal.cwd().to_owned(),
            name: journal.name().map(str::to_owned),
            preview,
            created: journal.header()["timestamp"].clone(),
            modified: modified.into(),
            message_count: visible.len() as u64,
            text,
            usage: usage(journal),
            activity: journal
                .entries()
                .iter()
                .filter_map(ReplyActivity::from_entry)
                .collect(),
        }
    }

    pub fn search(&self, query: &str) -> Option<&str> {
        let query = query.trim().to_lowercase();
        if query.is_empty() {
            return None;
        }
        self.name
            .iter()
            .chain(&self.text)
            .find(|text| text.to_lowercase().contains(&query))
            .map(String::as_str)
    }
}

pub fn content_text(content: &Value) -> String {
    if let Some(text) = content.as_str() {
        return text.into();
    }
    content
        .as_array()
        .into_iter()
        .flatten()
        .filter(|block| block["type"] == "text")
        .filter_map(|block| block["text"].as_str())
        .collect::<Vec<_>>()
        .join("\n")
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct UsageEntry {
    pub timestamp: DateTime<Utc>,
    pub provider: String,
    pub model: String,
    pub tokens: TokenTotals,
}

#[derive(Clone, Copy, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TokenTotals {
    pub input: u64,
    pub output: u64,
    pub cache_read: u64,
    pub cache_write: u64,
    pub total_tokens: u64,
    pub cost: f64,
}

impl TokenTotals {
    pub fn add(&mut self, other: Self) {
        self.input = self.input.saturating_add(other.input);
        self.output = self.output.saturating_add(other.output);
        self.cache_read = self.cache_read.saturating_add(other.cache_read);
        self.cache_write = self.cache_write.saturating_add(other.cache_write);
        self.total_tokens = self.total_tokens.saturating_add(other.total_tokens);
        self.cost += other.cost;
    }
}

fn token_totals(record: &Value) -> Option<TokenTotals> {
    let value = record.get("usage")?.as_object()?;
    let number = |key| value.get(key).and_then(Value::as_u64).unwrap_or_default();
    let input = number("input");
    let output = number("output");
    let cache_read = number("cacheRead");
    let cache_write = number("cacheWrite");
    let total = number("totalTokens");
    Some(TokenTotals {
        input,
        output,
        cache_read,
        cache_write,
        total_tokens: if total == 0 {
            input
                .saturating_add(output)
                .saturating_add(cache_read)
                .saturating_add(cache_write)
        } else {
            total
        },
        cost: value
            .get("cost")
            .and_then(|cost| cost.as_f64().or_else(|| cost["total"].as_f64()))
            .unwrap_or_default(),
    })
}

/// Calendar entries describe saved assistant replies, including copies in forks.
/// Keep the instant, not a local day that would be stale after a time zone change.
#[derive(Debug, Serialize, Deserialize, PartialEq)]
pub struct ReplyActivity {
    pub id: String,
    pub millis: i64,
    pub tokens: u64,
}

impl ReplyActivity {
    fn from_entry(entry: &Value) -> Option<Self> {
        let message = &entry["message"];
        if entry["type"] != "message" || message["role"] != "assistant" {
            return None;
        }
        let tokens = token_totals(message)?.total_tokens;
        if tokens == 0 {
            return None;
        }
        let millis = message["timestamp"].as_i64().or_else(|| {
            DateTime::parse_from_rfc3339(entry["timestamp"].as_str()?)
                .ok()
                .map(|t| t.timestamp_millis())
        })?;
        Some(Self {
            id: entry["id"].as_str()?.to_owned(),
            millis,
            tokens,
        })
    }
}

pub fn usage(journal: &Journal) -> Vec<UsageEntry> {
    journal
        .entries()
        .iter()
        .skip(
            journal.header()["filo.inheritedCount"]
                .as_u64()
                .unwrap_or(0) as usize,
        )
        .filter_map(|entry| {
            let record = match entry["type"].as_str() {
                Some("message") if entry["message"]["role"] == "assistant" => &entry["message"],
                Some("usage") => entry,
                _ => return None,
            };
            let timestamp = serde_json::from_value(entry["timestamp"].clone()).ok()?;
            let provider = record["provider"].as_str().unwrap_or_default().into();
            let model = record["model"].as_str().unwrap_or_default().into();
            let tokens = token_totals(record)?;
            Some(UsageEntry {
                timestamp,
                provider,
                model,
                tokens,
            })
        })
        .collect()
}

/// Daily counts are sufficient for a rolling, time-decayed ranking.
pub fn record_skill_read(data: &Path, path: &Path) -> io::Result<()> {
    let db = open_skill_index(data)?;
    let day = crate::timestamp().timestamp().div_euclid(86_400);
    db.execute(
        "INSERT INTO skill_reads VALUES (?1,?2,1)
                ON CONFLICT(path,day) DO UPDATE SET count=count+1",
        params![path.to_string_lossy(), day],
    )
    .map_err(io::Error::other)?;
    db.execute("DELETE FROM skill_reads WHERE day < ?1", [day - 29])
        .map_err(io::Error::other)?;
    Ok(())
}

pub fn skill_scores(data: &Path) -> io::Result<std::collections::BTreeMap<PathBuf, f64>> {
    let db = open_skill_index(data)?;
    let day = crate::timestamp().timestamp().div_euclid(86_400);
    let mut select = db
        .prepare("SELECT path,day,count FROM skill_reads WHERE day BETWEEN ?1 AND ?2")
        .map_err(io::Error::other)?;
    let days = select
        .query_map([day - 29, day], |row| {
            Ok((
                PathBuf::from(row.get::<_, String>(0)?),
                row.get::<_, i64>(1)?,
                row.get::<_, i64>(2)?,
            ))
        })
        .map_err(io::Error::other)?;
    let mut scores = std::collections::BTreeMap::new();
    for row in days {
        let (path, used, count) = row.map_err(io::Error::other)?;
        *scores.entry(path).or_insert(0.0) +=
            count as f64 * 0.5_f64.powf((day - used) as f64 / 14.0);
    }
    Ok(scores)
}

fn open_skill_index(data: &Path) -> io::Result<Connection> {
    fs::create_dir_all(data)?;
    let path = data.join("index.sqlite");
    let mut options = fs::OpenOptions::new();
    options.read(true).write(true).create(true).truncate(false);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options.open(&path)?;
    let db = Connection::open(path).map_err(io::Error::other)?;
    db.busy_timeout(Duration::from_secs(5))
        .map_err(io::Error::other)?;
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS skill_reads (
        path TEXT NOT NULL, day INTEGER NOT NULL, count INTEGER NOT NULL, PRIMARY KEY(path,day)
    )",
    )
    .map_err(io::Error::other)?;
    Ok(db)
}
