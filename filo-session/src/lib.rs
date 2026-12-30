//! Pi JSONL sessions, with append-only storage and branch projection.

pub mod index;
mod projection;

use std::{
    collections::{HashMap, HashSet},
    fs::{self, File, OpenOptions},
    io::{self, BufRead, BufReader, Seek, Write},
    path::{Path, PathBuf},
    time::SystemTime,
};

use chrono::{DateTime, SecondsFormat, Utc};
use serde_json::{Value, json};
use uuid::Uuid;

pub use projection::{project, project_with_ids};

const VERSION: u64 = 3;

pub fn entry_id() -> String {
    Uuid::new_v4().to_string()
}

pub fn timestamp() -> DateTime<Utc> {
    SystemTime::now().into()
}

fn iso(now: DateTime<Utc>) -> String {
    now.to_rfc3339_opts(SecondsFormat::Millis, true)
}

#[derive(Clone, Default)]
pub struct Journal {
    header: Value,
    entries: Vec<Value>,
    by_id: HashMap<String, usize>,
    leaf: Option<usize>,
    needs_newline: bool,
}

impl Journal {
    pub fn read(root: &Path, reference: &str) -> io::Result<Self> {
        let mut file = File::open(locate(root, reference)?)?;
        Self::load(&mut file)
    }

    fn load(file: &mut File) -> io::Result<Self> {
        let mut journal = Self::default();
        let mut reader = BufReader::new(file);
        let mut line = Vec::new();
        while reader.read_until(b'\n', &mut line)? != 0 {
            journal.needs_newline = !line.ends_with(b"\n");
            // Pi ignores malformed lines. Keep them on disk, including a torn final record.
            if let Ok(entry) = serde_json::from_slice::<Value>(&line) {
                if journal.header.is_null() {
                    if entry["type"] != "session"
                        || entry["id"].as_str().is_none_or(str::is_empty)
                        || entry["cwd"].as_str().is_none_or(str::is_empty)
                    {
                        return Err(invalid("Invalid Pi session header"));
                    }
                    journal.header = entry;
                } else {
                    journal.entries.push(entry);
                }
            }
            line.clear();
        }
        if journal.header.is_null() {
            return Err(invalid("Missing Pi session header"));
        }
        journal.migrate_for_reading();
        let entries = std::mem::take(&mut journal.entries);
        for entry in entries {
            let id = entry["id"]
                .as_str()
                .filter(|id| !id.is_empty())
                .ok_or_else(|| invalid("Session entry is missing its ID"))?;
            if journal.by_id.contains_key(id) {
                return Err(invalid("Session contains duplicate entry IDs"));
            }
            if !entry["parentId"].is_null()
                && entry["parentId"]
                    .as_str()
                    .is_none_or(|parent| !journal.by_id.contains_key(parent))
            {
                return Err(invalid(
                    "Session entry refers to an unknown or later parent",
                ));
            }
            journal.add(entry);
        }
        Ok(journal)
    }

    fn migrate_for_reading(&mut self) {
        let version = self.version();
        if version < 2 {
            let ids: Vec<_> = self
                .entries
                .iter()
                .enumerate()
                .map(|(index, _)| format!("legacy-{}", index + 1))
                .collect();
            for (index, entry) in self.entries.iter_mut().enumerate() {
                if !entry.is_object() {
                    continue;
                }
                entry["id"] = json!(ids[index]);
                entry["parentId"] = json!(index.checked_sub(1).map(|parent| &ids[parent]));
                if entry["type"] == "compaction"
                    && let Some(target) = entry["firstKeptEntryIndex"].as_u64()
                    && let Some(id) = target
                        .checked_sub(1)
                        .and_then(|target| ids.get(target as usize))
                {
                    entry["firstKeptEntryId"] = json!(id);
                    entry.as_object_mut().unwrap().remove("firstKeptEntryIndex");
                }
            }
        }
        if version < 3 {
            for entry in &mut self.entries {
                if entry["type"] == "message" && entry["message"]["role"] == "hookMessage" {
                    entry["message"]["role"] = json!("custom");
                }
            }
        }
    }

    pub fn header(&self) -> &Value {
        &self.header
    }

    pub fn cwd(&self) -> &Path {
        Path::new(self.header["cwd"].as_str().expect("checked session cwd"))
    }

    pub fn name(&self) -> Option<&str> {
        self.entries
            .iter()
            .rev()
            .find(|entry| entry["type"] == "session_info")
            .and_then(|entry| entry["name"].as_str())
    }

    fn version(&self) -> u64 {
        self.header["version"].as_u64().unwrap_or(1)
    }

    fn add(&mut self, entry: Value) {
        let index = self.entries.len();
        let id = entry["id"].as_str().expect("checked session entry ID");
        self.by_id.insert(id.into(), index);
        self.entries.push(entry);
        self.leaf = Some(index);
    }

    pub fn entries(&self) -> &[Value] {
        &self.entries
    }

    pub fn active_path(&self) -> Vec<&Value> {
        self.walk_from(self.leaf)
    }

    pub fn path(&self, leaf: Option<&str>) -> io::Result<Vec<&Value>> {
        let position = leaf
            .map(|id| {
                self.by_id
                    .get(id)
                    .copied()
                    .ok_or_else(|| invalid("Unknown session entry"))
            })
            .transpose()?;
        Ok(self.walk_from(position))
    }

    fn walk_from(&self, mut index: Option<usize>) -> Vec<&Value> {
        let mut path = Vec::new();
        while let Some(next) = index {
            let entry = &self.entries[next];
            path.push(entry);
            index = entry["parentId"]
                .as_str()
                .and_then(|id| self.by_id.get(id))
                .copied();
        }
        path.reverse();
        path
    }
}

/// A journal opened with its exclusive lock.
struct Locked(File);

// Windows enforces byte-range locks on readers too. Reserve a single byte
// beyond the journal data for coordinating writers and filesystem operations.
#[cfg(windows)]
const LOCK_OFFSET_HIGH: u32 = 0x7fff_ffff;

impl Locked {
    fn new(file: File) -> io::Result<Self> {
        #[cfg(windows)]
        {
            use std::os::windows::io::AsRawHandle;
            use windows_sys::Win32::Storage::FileSystem::LockFile;

            // SAFETY: file owns the live handle for this synchronous call.
            if unsafe { LockFile(file.as_raw_handle(), 0, LOCK_OFFSET_HIGH, 1, 0) } == 0 {
                return Err(io::Error::last_os_error());
            }
        }
        #[cfg(not(windows))]
        file.try_lock()?;
        Ok(Self(file))
    }
}

impl Drop for Locked {
    // The lock belongs to the open file, which a child process shares from its fork until its
    // exec. Closing only our descriptor would leave the journal locked for that long.
    fn drop(&mut self) {
        #[cfg(windows)]
        {
            use std::os::windows::io::AsRawHandle;
            use windows_sys::Win32::Storage::FileSystem::UnlockFile;

            // SAFETY: the handle is still open and the range matches Locked::new.
            unsafe { UnlockFile(self.0.as_raw_handle(), 0, LOCK_OFFSET_HIGH, 1, 0) };
        }
        #[cfg(not(windows))]
        let _ = self.0.unlock();
    }
}

struct Writer {
    file: Locked,
    len: u64,
    modified: SystemTime,
}

impl Writer {
    fn new(file: Locked) -> io::Result<Self> {
        let snapshot = file.0.metadata()?;
        Ok(Self {
            file,
            len: snapshot.len(),
            modified: snapshot.modified()?,
        })
    }

    fn append(&mut self, bytes: &[u8]) -> io::Result<()> {
        let current = self.file.0.metadata()?;
        if current.len() != self.len || current.modified()? != self.modified {
            return Err(io::Error::other(
                "Session changed on disk; close and reopen it before writing",
            ));
        }
        self.file.0.write_all(bytes)?;
        flush(&self.file.0)?;
        let current = self.file.0.metadata()?;
        self.len += bytes.len() as u64;
        self.modified = current.modified()?;
        Ok(())
    }
}

// The standard library maps sync_data to F_FULLFSYNC on macOS, which also empties
// the drive cache and costs several milliseconds per append. A barrier only orders
// the writes. Records survive a process crash. A power loss may drop the newest
// ones, but never an earlier one, whose absence would break the parent chain.
#[cfg(target_os = "macos")]
fn flush(file: &File) -> io::Result<()> {
    use std::os::fd::AsRawFd;
    loop {
        // SAFETY: the descriptor stays open for the borrow, and this command takes no argument.
        if unsafe { libc::fcntl(file.as_raw_fd(), libc::F_BARRIERFSYNC) } != -1 {
            return Ok(());
        }
        let error = io::Error::last_os_error();
        match error.raw_os_error() {
            Some(libc::EINTR) => (),
            // Some external and network volumes have no barrier.
            Some(libc::ENOTSUP | libc::ENOTTY | libc::EINVAL) => return file.sync_data(),
            _ => return Err(error),
        }
    }
}

#[cfg(not(target_os = "macos"))]
fn flush(file: &File) -> io::Result<()> {
    file.sync_data()
}

pub struct Session {
    root: PathBuf,
    persistent: bool,
    reference: String,
    journal: Journal,
    writer: Option<Writer>,
}

impl Session {
    pub fn create(root: &Path, cwd: &Path, name: Option<String>) -> io::Result<Self> {
        if root.as_os_str().is_empty() {
            return Err(invalid("Session directory is empty"));
        }
        let mut session = Self::new_file(root, cwd, None)?;
        if let Some(name) = name {
            let entry = session.decorate(json!({"type":"session_info","name":name}), None)?;
            session.journal.add(entry);
        }
        Ok(session)
    }

    pub fn ephemeral(
        root: &Path,
        cwd: &Path,
        name: Option<String>,
        snapshot: Option<Journal>,
    ) -> io::Result<Self> {
        let mut session = Self::create(root, cwd, name)?;
        session.persistent = false;
        if let Some(snapshot) = snapshot {
            session.journal = snapshot;
        }
        Ok(session)
    }

    pub fn is_persistent(&self) -> bool {
        self.persistent
    }

    pub fn snapshot(&self) -> SessionSnapshot {
        SessionSnapshot {
            root: self.root.clone(),
            parent: self.persistent.then(|| self.root.join(&self.reference)),
            journal: self.journal.clone(),
        }
    }

    pub fn fork(&self, leaf: &str, persistent: bool, cwd: &Path) -> io::Result<Self> {
        self.fork_prefix(Some(leaf), persistent, cwd)
    }

    pub fn fork_prefix(
        &self,
        leaf: Option<&str>,
        persistent: bool,
        cwd: &Path,
    ) -> io::Result<Self> {
        fork(
            &self.root,
            self.persistent
                .then(|| self.root.join(&self.reference))
                .as_deref(),
            &self.journal,
            leaf,
            persistent,
            cwd,
        )
    }

    pub fn resume(root: &Path, reference: &str) -> io::Result<Self> {
        let root = root.canonicalize()?;
        let path = locate(&root, reference)?;
        let file = OpenOptions::new().read(true).append(true).open(&path)?;
        let mut writer = Writer::new(Locked::new(file)?)?;
        let mut journal = Journal::load(&mut writer.file.0)?;
        if journal.version() > VERSION {
            return Err(invalid("A newer Pi session format requires a newer agent"));
        }
        if journal.version() < VERSION {
            // Convert legacy records into a new v3 file, preserving the source.
            let mut migrated = Self::new_file(&root, journal.cwd(), Some(&path))?;
            journal
                .header
                .as_object_mut()
                .expect("validated header")
                .extend(
                    migrated
                        .journal
                        .header
                        .as_object()
                        .expect("generated header")
                        .clone(),
                );
            journal.needs_newline = false;
            journal.header["filo.inheritedCount"] = json!(journal.entries.len());
            migrated.journal = journal;
            return Ok(migrated);
        }
        let reference = relative_ref(&root, &path)?;
        Ok(Self {
            root,
            persistent: true,
            reference,
            journal,
            writer: Some(writer),
        })
    }

    fn new_file(root: &Path, cwd: &Path, parent: Option<&Path>) -> io::Result<Self> {
        let now = iso(timestamp());
        let id = Uuid::now_v7().to_string();
        let cwd_text = cwd
            .to_str()
            .ok_or_else(|| invalid("Session cwd must be UTF-8"))?;
        // Windows canonicalization adds a verbatim prefix whose '?' is illegal
        // inside a directory name. Keep the original path in the journal header.
        #[cfg(windows)]
        let slug_source = cwd_text.strip_prefix(r"\\?\").unwrap_or(cwd_text);
        #[cfg(not(windows))]
        let slug_source = cwd_text;
        let cwd_slug = slug_source
            .strip_prefix(['/', '\\'])
            .unwrap_or(slug_source)
            .replace(['/', '\\', ':'], "-");
        let file_timestamp = now.replace([':', '.'], "-");
        let reference = format!("--{cwd_slug}--/{file_timestamp}_{id}.jsonl");
        let mut header =
            json!({"type":"session","version":VERSION,"id":id,"timestamp":now,"cwd":cwd_text});
        if let Some(parent) = parent {
            header["parentSession"] = json!(parent);
        }
        Ok(Self {
            root: root.to_owned(),
            persistent: true,
            reference,
            journal: Journal {
                header,
                ..Journal::default()
            },
            writer: None,
        })
    }

    pub fn reference(&self) -> &str {
        &self.reference
    }

    pub fn journal(&self) -> &Journal {
        &self.journal
    }

    pub fn append(&mut self, records: Vec<Value>) -> io::Result<()> {
        self.append_from(self.journal.leaf, records)
    }

    pub fn append_at(&mut self, parent: &str, records: Vec<Value>) -> io::Result<()> {
        let parent = self
            .journal
            .by_id
            .get(parent)
            .copied()
            .ok_or_else(|| invalid("Unknown session entry"))?;
        self.append_from(Some(parent), records)
    }

    fn append_from(&mut self, position: Option<usize>, records: Vec<Value>) -> io::Result<()> {
        if records.is_empty() && self.writer.is_some() {
            return Ok(());
        }
        let mut bytes = Vec::new();
        if self.persistent && self.writer.is_none() {
            line(&mut bytes, &self.journal.header)?;
            for entry in &self.journal.entries {
                line(&mut bytes, entry)?;
            }
        } else if self.journal.needs_newline {
            bytes.push(b'\n');
        }
        let mut parent = position.and_then(|index| self.journal.entries[index]["id"].as_str());
        let mut entries = Vec::new();
        let mut ids = HashSet::new();
        for record in records {
            let entry = self.decorate(record, parent)?;
            if !ids.insert(entry["id"].as_str().unwrap_or_default().to_owned()) {
                return Err(invalid("Duplicate ID in the append batch"));
            }
            if self.persistent {
                line(&mut bytes, &entry)?;
            }
            entries.push(entry);
            parent = entries.last().and_then(|entry| entry["id"].as_str());
        }

        if self.persistent {
            if self.writer.is_none() {
                self.writer = Some(self.open_new()?);
            }
            self.writer
                .as_mut()
                .expect("session writer opened")
                .append(&bytes)?;
        }
        self.journal.needs_newline = false;
        for entry in entries {
            self.journal.add(entry);
        }
        Ok(())
    }

    fn decorate(&self, entry: Value, parent: Option<&str>) -> io::Result<Value> {
        let Value::Object(mut fields) = entry else {
            return Err(invalid("Session record must be an object"));
        };
        let id = fields
            .get("id")
            .and_then(Value::as_str)
            .map(str::to_owned)
            .unwrap_or_else(entry_id);
        if id.is_empty() || self.journal.by_id.contains_key(&id) {
            return Err(invalid("Duplicate or missing session entry ID"));
        }
        fields.insert("id".into(), json!(id));
        fields.insert("parentId".into(), json!(parent));
        fields.insert("timestamp".into(), json!(iso(timestamp())));
        Ok(Value::Object(fields))
    }

    fn open_new(&self) -> io::Result<Writer> {
        fs::create_dir_all(&self.root)?;
        let root = self.root.canonicalize()?;
        let path = root.join(&self.reference);
        let folder = path.parent().expect("session path has a parent");
        fs::create_dir_all(folder)?;
        if !folder.canonicalize()?.starts_with(&root) {
            return Err(invalid(
                "Session path must stay within the configured directory",
            ));
        }
        let mut options = OpenOptions::new();
        options.create_new(true).append(true).read(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = Locked::new(options.open(path)?)?;
        file.0.rewind()?;
        Writer::new(file)
    }
}

pub struct SessionSnapshot {
    root: PathBuf,
    parent: Option<PathBuf>,
    pub journal: Journal,
}

impl SessionSnapshot {
    pub fn fork(&self, leaf: &str, persistent: bool, cwd: &Path) -> io::Result<Session> {
        self.fork_prefix(Some(leaf), persistent, cwd)
    }

    pub fn fork_prefix(
        &self,
        leaf: Option<&str>,
        persistent: bool,
        cwd: &Path,
    ) -> io::Result<Session> {
        fork(
            &self.root,
            self.parent.as_deref(),
            &self.journal,
            leaf,
            persistent,
            cwd,
        )
    }
}

fn fork(
    root: &Path,
    parent: Option<&Path>,
    journal: &Journal,
    leaf: Option<&str>,
    persistent: bool,
    cwd: &Path,
) -> io::Result<Session> {
    let mut branch = Session::new_file(root, cwd, parent)?;
    branch.persistent = persistent;
    for entry in journal.path(leaf)? {
        branch.journal.add(entry.clone());
    }
    branch.journal.header["filo.inheritedCount"] = json!(branch.journal.entries.len());
    Ok(branch)
}

fn line(data: &mut Vec<u8>, entry: &Value) -> io::Result<()> {
    serde_json::to_writer(&mut *data, entry)?;
    data.push(b'\n');
    Ok(())
}

fn invalid(message: &'static str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, message)
}

/// Run a filesystem operation only while no session writer owns the journal.
pub fn with_locked_path<T>(
    root: &Path,
    reference: &str,
    operation: impl FnOnce(&Path) -> io::Result<T>,
) -> io::Result<T> {
    with_locked_paths(root, [reference], |paths| operation(&paths[0]))
}

/// Validate and hold every session lock before beginning a group operation.
pub fn with_locked_paths<'a, T>(
    root: &Path,
    references: impl IntoIterator<Item = &'a str>,
    operation: impl FnOnce(&[PathBuf]) -> io::Result<T>,
) -> io::Result<T> {
    let mut visited = HashSet::new();
    let mut paths = Vec::new();
    let mut locks = Vec::new();
    for reference in references {
        let path = locate(root, reference)?;
        if !visited.insert(path.clone()) {
            continue;
        }
        let file = OpenOptions::new().read(true).write(true).open(&path)?;
        let mut file = Locked::new(file)?;
        Journal::load(&mut file.0)?;
        locks.push(file);
        paths.push(path);
    }
    let result = operation(&paths);
    drop(locks);
    result
}

fn locate(root: &Path, reference: &str) -> io::Result<PathBuf> {
    let root = root.canonicalize()?;
    let path = root.join(reference).canonicalize()?;
    if !path.starts_with(&root)
        || !path.is_file()
        || path
            .extension()
            .is_none_or(|extension| extension != "jsonl")
    {
        return Err(invalid(
            "Session reference must identify a JSONL file in the configured directory",
        ));
    }
    Ok(path)
}

fn relative_ref(root: &Path, path: &Path) -> io::Result<String> {
    let path = path.strip_prefix(root).map_err(io::Error::other)?;
    Ok(path
        .to_str()
        .ok_or_else(|| invalid("Session path must be UTF-8"))?
        .replace(std::path::MAIN_SEPARATOR, "/"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn closing_a_session_unlocks_it_while_a_child_process_still_holds_the_file() {
        let root = std::env::temp_dir().join(format!("filo-session-lock-{}", Uuid::now_v7()));
        fs::create_dir_all(&root).unwrap();
        let mut session = Session::new_file(&root.canonicalize().unwrap(), &root, None).unwrap();
        session
            .append(vec![json!({"type":"session_info","name":"Lock"})])
            .unwrap();
        let reference = session.reference().to_owned();
        // A duplicate shares the open file and its lock, as a forked child does before its exec.
        let inherited = session.writer.as_ref().unwrap().file.0.try_clone().unwrap();
        assert!(Session::resume(&root, &reference).is_err());
        drop(session);

        let session = Session::resume(&root, &reference).unwrap();
        // Letting go of the old copy must not release the new owner's lock.
        drop(inherited);
        assert!(with_locked_path(&root, &reference, |_| Ok(())).is_err());
        drop(session);
        with_locked_path(&root, &reference, |_| Ok(())).unwrap();
        fs::remove_dir_all(root).unwrap();
    }
}
