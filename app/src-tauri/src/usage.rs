// Read usage metadata only. The message body is skipped by serde.
use chrono::{DateTime, Local};
use serde::Deserialize;
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    fs,
    io::{self, BufRead, BufReader},
    path::{Path, PathBuf},
    sync::{Mutex, OnceLock},
    time::SystemTime,
};

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
struct Usage {
    total_tokens: u64,
    input: u64,
    output: u64,
    cache_read: u64,
    cache_write: u64,
}

#[derive(Deserialize)]
struct Message {
    role: String,
    timestamp: Option<i64>,
    usage: Option<Usage>,
}

#[derive(Deserialize)]
struct Entry {
    #[serde(rename = "type")]
    kind: String,
    id: Option<String>,
    timestamp: Option<String>,
    message: Option<Message>,
}

struct Record {
    id: String,
    millis: i64,
    tokens: u64,
}
struct Cached {
    modified: SystemTime,
    size: u64,
    records: Vec<Record>,
}
type Cache = HashMap<PathBuf, Cached>;
static CACHE: OnceLock<Mutex<Cache>> = OnceLock::new();

fn read_records(path: &Path) -> io::Result<Vec<Record>> {
    let mut records = Vec::new();
    let mut reader = BufReader::new(fs::File::open(path)?);
    let mut line = String::new();
    while reader.read_line(&mut line)? != 0 {
        let entry = serde_json::from_str::<Entry>(&line);
        line.clear();
        let Ok(entry) = entry else { continue };
        if entry.kind != "message" {
            continue;
        }
        let Some(msg) = entry.message else { continue };
        if msg.role != "assistant" {
            continue;
        }
        let Some(usage) = msg.usage else { continue };
        let tokens = if usage.total_tokens > 0 {
            usage.total_tokens
        } else {
            usage.input + usage.output + usage.cache_read + usage.cache_write
        };
        let millis = msg.timestamp.or_else(|| {
            DateTime::parse_from_rfc3339(entry.timestamp.as_deref()?)
                .ok()
                .map(|t| t.timestamp_millis())
        });
        if let (Some(millis), true) = (millis, tokens > 0) {
            let id = entry
                .id
                .unwrap_or_else(|| format!("{}:{}", path.display(), records.len()));
            records.push(Record { id, millis, tokens });
        }
    }
    Ok(records)
}

fn aggregate(root: &Path, cache: &mut Cache) -> io::Result<BTreeMap<String, u64>> {
    let mut days = BTreeMap::new();
    let mut seen = HashSet::new();
    let mut present = HashSet::new();
    let dirs = match fs::read_dir(root) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => {
            cache.clear();
            return Ok(days);
        }
        result => result?,
    };
    for dir in dirs {
        let dir = dir?;
        if !dir.file_type()?.is_dir() {
            continue;
        }
        for item in fs::read_dir(dir.path())? {
            let item = item?;
            let path = item.path();
            if path.extension().is_none_or(|ext| ext != "jsonl") || !item.file_type()?.is_file() {
                continue;
            }
            let meta = item.metadata()?;
            let modified = meta.modified()?;
            if cache
                .get(&path)
                .is_none_or(|c| c.modified != modified || c.size != meta.len())
            {
                let records = read_records(&path)?;
                cache.insert(
                    path.clone(),
                    Cached {
                        modified,
                        size: meta.len(),
                        records,
                    },
                );
            }
            // Forks can copy complete message entries into another session file.
            for rec in &cache[&path].records {
                if !seen.insert((rec.millis, rec.id.clone())) {
                    continue;
                }
                if let Some(t) = DateTime::from_timestamp_millis(rec.millis) {
                    let day = t.with_timezone(&Local).format("%Y-%m-%d").to_string();
                    *days.entry(day).or_default() += rec.tokens;
                }
            }
            present.insert(path);
        }
    }
    cache.retain(|path, _| present.contains(path));
    Ok(days)
}

pub(crate) async fn activity_at(root: PathBuf) -> Result<BTreeMap<String, u64>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let mut cache = CACHE
            .get_or_init(Mutex::default)
            .lock()
            .map_err(|_| "Usage cache unavailable".to_owned())?;
        aggregate(&root, &mut cache).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn counts_forks_once_and_refreshes_changed_files() {
        let temp = tempfile::tempdir().unwrap();
        let dir = temp.path().join("project");
        fs::create_dir(&dir).unwrap();
        let row = r#"{"type":"message","id":"a","message":{"role":"assistant","timestamp":1765000000000,"usage":{"totalTokens":8,"input":6,"output":2}}}"#;
        fs::write(dir.join("a.jsonl"), row).unwrap();
        let fork = dir.join("fork.jsonl");
        fs::write(&fork, row).unwrap();
        let mut cache = Cache::new();
        let total =
            |cache: &mut Cache| aggregate(temp.path(), cache).unwrap().values().sum::<u64>();
        assert_eq!(total(&mut cache), 8);
        fs::write(
            &fork,
            format!(
                "{row}\n{}\n{{",
                row.replace("\"a\"", "\"b\"")
                    .replace("\"totalTokens\":8,", "")
            ),
        )
        .unwrap();
        assert_eq!(total(&mut cache), 16);
        fs::remove_file(fork).unwrap();
        assert_eq!(total(&mut cache), 8);
    }
}
