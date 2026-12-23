// Workspace configuration for the hub (中控): which folder holds the projects,
// the notes the hub uses to pick a project, and the project index the hub's pi reads.
//
// Projects inside the workspace folder are registered in a file that lives with
// them, <root>/.filo/workspace.json, keyed by folder name. Every non-hidden
// folder directly under the root is a project. The file is brought in line with
// the folders (align) whenever the app reads the workspace: an entry whose folder
// was deleted is removed, and a renamed folder (same git origin or package name)
// keeps its entry. A new folder stays unregistered ("pending") until the
// user agrees to register it: the app asks, has the hub's model write a
// description (lib/projectNotes.js), and saving it registers the folder. Writing
// a note or switching dispatching off in settings registers one too.
//
// Personal settings stay in the app config (<app config>/workspace.json): the
// root path, and projects added from outside the root with their notes.
//
// The index is computed here and written to <hub dir>/index.json; the hub
// extension (desktop/hub.js) reads that file before every turn.
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::collections::BTreeMap;
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard};
use std::time::{Duration, SystemTime};
use tauri::{AppHandle, Manager};

use crate::capabilities;
use crate::workspace::iso_now;

const MARKERS: [&str; 6] = [
    ".git",
    "package.json",
    "pyproject.toml",
    "Cargo.toml",
    "go.mod",
    "AGENTS.md",
];
const SOURCES: [&str; 3] = ["generated", "manual", "hub"];
/// A folder counts as settled (done being copied in) once nothing in it changed for this long.
const SETTLE: Duration = Duration::from_secs(10);

#[derive(Default, Clone, Serialize, Deserialize, PartialEq, Debug)]
#[serde(rename_all = "camelCase", default)]
pub(crate) struct ProjectNote {
    pub description: String,
    pub aliases: Vec<String>,
    /// Who wrote it: "generated", "manual" or "hub".
    #[serde(skip_serializing_if = "String::is_empty")]
    pub source: String,
}

/// The app's own config: personal settings and projects outside the root.
#[derive(Default, Clone, Serialize, Deserialize, PartialEq, Debug)]
#[serde(rename_all = "camelCase", default)]
pub(crate) struct WorkspaceConfig {
    /// Folder whose direct subfolders are the projects.
    pub root: Option<String>,
    /// Project folders added by hand from outside the root.
    pub added: Vec<String>,
    /// Added projects the user keeps out of dispatching.
    pub excluded: Vec<String>,
    /// Notes for added projects, keyed by path.
    pub notes: BTreeMap<String, ProjectNote>,
    /// Projects deleted from 已归档: kept out of discovery (settings, sidebar, hub index) even
    /// though their folder is still there, until the user adds or opens them by hand again.
    pub ignored: Vec<String>,
}

/// One project in <root>/.filo/workspace.json.
#[derive(Clone, Serialize, Deserialize, PartialEq, Debug)]
#[serde(rename_all = "camelCase", default)]
pub(crate) struct Entry {
    pub description: String,
    pub aliases: Vec<String>,
    /// Whether the hub may hand requirements to this project.
    pub enabled: bool,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub source: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub registered_at: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub described_at: String,
    /// Set while the folder is gone.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub missing_since: Option<String>,
    /// git origin or package name, used to follow a renamed folder.
    #[serde(skip_serializing_if = "String::is_empty")]
    pub identity: String,
    /// Fields written by a newer version are kept as they are.
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

impl Default for Entry {
    fn default() -> Self {
        Entry {
            description: String::new(),
            aliases: Vec::new(),
            enabled: true,
            source: String::new(),
            registered_at: String::new(),
            described_at: String::new(),
            missing_since: None,
            identity: String::new(),
            extra: Map::new(),
        }
    }
}

#[derive(Clone, Serialize, Deserialize, PartialEq, Debug)]
#[serde(default)]
pub(crate) struct WorkspaceFile {
    pub version: u32,
    pub projects: BTreeMap<String, Entry>,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

impl Default for WorkspaceFile {
    fn default() -> Self {
        WorkspaceFile {
            version: 1,
            projects: BTreeMap::new(),
            extra: Map::new(),
        }
    }
}

#[derive(Clone, Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ProjectInfo {
    pub name: String,
    pub path: String,
    pub description: String,
    pub aliases: Vec<String>,
    /// Who wrote the description ("generated", "manual", "hub"), empty when there is none.
    pub source: String,
    /// First lines of README.md or package.json's description.
    pub summary: String,
    pub markers: Vec<String>,
    /// Added by hand from outside the root.
    pub added: bool,
    /// Kept out of dispatching; listed for the settings page only, never in the hub index.
    pub excluded: bool,
    /// Registered, but the folder is gone; settings only.
    pub missing: bool,
    /// In the workspace file (always true for projects added from outside the root).
    /// A new folder is unregistered until it has a description.
    pub registered: bool,
}

/// The hub runs pi in this private, empty folder; its sessions are the hub conversations.
pub(crate) fn hub_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("无法定位中控目录：{e}"))?
        .join("hub");
    fs::create_dir_all(&dir).map_err(|e| format!("无法创建中控目录：{e}"))?;
    Ok(dir)
}

pub(crate) fn index_path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(hub_dir(app)?.join("index.json"))
}

fn config_path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app
        .path()
        .app_config_dir()
        .map_err(|_| "无法定位配置目录。")?
        .join("workspace.json"))
}

pub(crate) fn file_path(root: &Path) -> PathBuf {
    root.join(".filo").join("workspace.json")
}

pub(crate) fn read_config(path: &Path) -> Result<WorkspaceConfig, String> {
    match fs::read(path) {
        Ok(bytes) => serde_json::from_slice(&bytes).map_err(|_| "workspace 配置格式无效。".into()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(WorkspaceConfig::default()),
        Err(_) => Err("无法读取 workspace 配置。".into()),
    }
}

pub(crate) fn read_file(root: &Path) -> Result<WorkspaceFile, String> {
    let path = file_path(root);
    match fs::read(&path) {
        Ok(bytes) => serde_json::from_slice(&bytes)
            .map_err(|e| format!("{} 格式无效，没有改动它：{e}", path.display())),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(WorkspaceFile::default()),
        Err(e) => Err(format!("无法读取 {}：{e}", path.display())),
    }
}

/// Write through a temporary file so a crash never leaves half a config.
fn write_atomic(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let dir = path.parent().ok_or("无效的配置路径。")?;
    fs::create_dir_all(dir).map_err(|e| format!("无法创建目录：{e}"))?;
    let tmp = path.with_extension("tmp");
    fs::write(&tmp, bytes)
        .and_then(|_| fs::rename(&tmp, path))
        .map_err(|e| format!("无法保存：{e}"))
}

fn write_json<T: Serialize>(path: &Path, value: &T) -> Result<(), String> {
    let mut bytes = serde_json::to_vec_pretty(value).map_err(|e| e.to_string())?;
    bytes.push(b'\n');
    write_atomic(path, &bytes)
}

/// One writer at a time: the commands read, align and write in one go.
static LOCK: Mutex<()> = Mutex::new(());
fn lock() -> MutexGuard<'static, ()> {
    LOCK.lock().unwrap_or_else(|e| e.into_inner())
}

fn clean_path(p: &str) -> String {
    let t = p.trim();
    #[cfg(windows)]
    {
        Path::new(t)
            .components()
            .collect::<PathBuf>()
            .to_string_lossy()
            .into_owned()
    }
    #[cfg(not(windows))]
    if t.len() > 1 {
        t.trim_end_matches('/').to_string()
    } else {
        t.to_string()
    }
}

/// Trim a description and its aliases the way they are stored.
pub(crate) fn clean_note(description: &str, aliases: &[String]) -> (String, Vec<String>) {
    let description = description.trim().chars().take(500).collect::<String>();
    let mut out: Vec<String> = Vec::new();
    for a in aliases
        .iter()
        .map(|a| a.trim().to_string())
        .filter(|a| !a.is_empty())
    {
        if !out.contains(&a) && out.len() < 20 {
            out.push(a);
        }
    }
    (description, out)
}

/// Trim and deduplicate user input so the stored config stays tidy.
fn normalize(mut c: WorkspaceConfig) -> Result<WorkspaceConfig, String> {
    c.root = c.root.map(|r| clean_path(&r)).filter(|r| !r.is_empty());
    if let Some(root) = &c.root {
        if !Path::new(root).is_absolute() || !Path::new(root).is_dir() {
            return Err(format!("workspace 目录不存在：{root}"));
        }
    }
    let list = |v: Vec<String>| {
        let mut out: Vec<String> = Vec::new();
        for p in v
            .iter()
            .map(|p| clean_path(p))
            .filter(|p| Path::new(p).is_absolute())
        {
            if !out.contains(&p) {
                out.push(p);
            }
        }
        out
    };
    c.added = list(c.added);
    c.excluded = list(c.excluded);
    c.notes = c
        .notes
        .into_iter()
        .filter_map(|(path, note)| {
            let (description, aliases) = clean_note(&note.description, &note.aliases);
            (!description.is_empty() || !aliases.is_empty()).then(|| {
                (
                    clean_path(&path),
                    ProjectNote {
                        description,
                        aliases,
                        source: note.source,
                    },
                )
            })
        })
        .collect();
    Ok(c)
}

/// The entry name for `path` when it is a project folder directly under `root`.
fn key_in(root: &str, path: &str) -> Option<String> {
    let p = Path::new(path);
    if p.parent()? != Path::new(root) {
        return None;
    }
    let name = p.file_name()?.to_string_lossy().into_owned();
    (!name.starts_with('.')).then_some(name)
}

fn read_head(path: &Path, limit: usize) -> Option<String> {
    let mut buf = Vec::new();
    fs::File::open(path)
        .ok()?
        .take(limit as u64)
        .read_to_end(&mut buf)
        .ok()?;
    Some(String::from_utf8_lossy(&buf).into_owned())
}

/// package.json's description, else the first prose lines of the README.
fn summary(dir: &Path) -> String {
    if let Some(text) = read_head(&dir.join("package.json"), 64 * 1024) {
        if let Ok(v) = serde_json::from_str::<Value>(&text) {
            if let Some(d) = v
                .get("description")
                .and_then(|d| d.as_str())
                .filter(|d| !d.trim().is_empty())
            {
                return d.trim().chars().take(240).collect();
            }
        }
    }
    for name in ["README.md", "readme.md", "README.MD", "README"] {
        let Some(text) = read_head(&dir.join(name), 16 * 1024) else {
            continue;
        };
        let mut out = String::new();
        let mut fence = false;
        for line in text.lines().map(str::trim) {
            if line.starts_with("```") {
                fence = !fence;
                continue;
            }
            if fence
                || line.is_empty()
                || line.starts_with('#')
                || line.starts_with("<")
                || line.starts_with("![")
                || line.starts_with("[!")
                || line.starts_with('|')
            {
                continue;
            }
            if !out.is_empty() {
                out.push(' ');
            }
            out.push_str(line);
            if out.chars().count() >= 240 {
                break;
            }
        }
        return out.chars().take(240).collect();
    }
    String::new()
}

fn markers(dir: &Path) -> Vec<String> {
    MARKERS
        .iter()
        .filter(|m| dir.join(m).exists())
        .map(|m| m.to_string())
        .collect()
}

/// What stays the same when a project folder is renamed: its git origin, else its package name.
fn identity(dir: &Path) -> String {
    if let Some(text) = read_head(&dir.join(".git").join("config"), 64 * 1024) {
        let mut origin = false;
        for line in text.lines().map(str::trim) {
            if line.starts_with('[') {
                origin = line == r#"[remote "origin"]"#;
                continue;
            }
            if !origin {
                continue;
            }
            if let Some(url) = line
                .strip_prefix("url")
                .map(str::trim_start)
                .and_then(|r| r.strip_prefix('='))
            {
                if !url.trim().is_empty() {
                    return format!("git:{}", url.trim());
                }
            }
        }
    }
    if let Some(text) = read_head(&dir.join("package.json"), 64 * 1024) {
        if let Some(name) = serde_json::from_str::<Value>(&text)
            .ok()
            .and_then(|v| v["name"].as_str().map(str::to_owned))
        {
            if !name.trim().is_empty() {
                return format!("npm:{}", name.trim());
            }
        }
    }
    String::new()
}

pub(crate) fn project_dirs(root: &Path) -> Vec<String> {
    let mut names: Vec<String> = fs::read_dir(root)
        .into_iter()
        .flatten()
        .filter_map(Result::ok)
        .filter(|e| e.path().is_dir())
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .filter(|n| !n.starts_with('.'))
        .collect();
    names.sort();
    names
}

/// A new entry for the folder `name` under `root`.
fn new_entry(root: &Path, name: &str) -> Entry {
    Entry {
        registered_at: iso_now(),
        identity: identity(&root.join(name)),
        ..Default::default()
    }
}

/// Register the folder `name` (if it is not yet) and return its entry.
fn register<'a>(file: &'a mut WorkspaceFile, root: &Path, name: &str) -> &'a mut Entry {
    file.projects
        .entry(name.to_string())
        .or_insert_with(|| new_entry(root, name))
}

/// Bring the workspace file in line with the folders under `root`, and move the
/// notes the app config still holds for those folders into it (older versions
/// kept everything in the app config). Returns the file, whether it changed, and
/// the folders not registered yet; `legacy` is edited in place.
pub(crate) fn align(
    root: &Path,
    legacy: &mut WorkspaceConfig,
    archived: &[String],
) -> Result<(WorkspaceFile, bool, Vec<String>), String> {
    let mut file = read_file(root)?;
    let before = file.clone();
    let now = iso_now();
    let dirs = project_dirs(root);
    let hidden: Vec<_> = archived
        .iter()
        .chain(&legacy.ignored)
        .filter_map(|p| key_in(&root.to_string_lossy(), p))
        .collect();

    // New folders: a renamed project keeps its entry; anything else waits for a description.
    for name in dirs
        .iter()
        .filter(|n| !hidden.contains(n) && !before.projects.contains_key(*n))
    {
        let id = identity(&root.join(name));
        let moved: Vec<String> = file
            .projects
            .iter()
            .filter(|(k, e)| {
                !hidden.contains(k) && !id.is_empty() && e.identity == id && !dirs.contains(k)
            })
            .map(|(k, _)| k.clone())
            .collect();
        if let [old] = moved.as_slice() {
            let entry = file.projects.remove(old).unwrap();
            file.projects.insert(name.clone(), entry);
        }
    }
    // A deleted folder takes its registration with it. Only when every registered
    // folder vanished at once (a sync or a disk acting up, more likely than you
    // deleting them all) are they kept and marked missing, for settings to show.
    let gone: Vec<String> = file
        .projects
        .keys()
        .filter(|k| !dirs.contains(k))
        .cloned()
        .collect();
    let all_gone = gone.len() >= 2 && gone.len() == file.projects.len();
    for name in &gone {
        if all_gone {
            let e = file.projects.get_mut(name).unwrap();
            if e.missing_since.is_none() {
                e.missing_since = Some(now.clone());
            }
        } else {
            file.projects.remove(name);
        }
    }
    for (name, entry) in file
        .projects
        .iter_mut()
        .filter(|(k, _)| dirs.contains(k) && !hidden.contains(k))
    {
        entry.missing_since = None;
        let id = identity(&root.join(name));
        if !id.is_empty() && id != entry.identity {
            entry.identity = id;
        }
    }

    // One-time move from the app config: notes and switches for folders under the root.
    let root_s = root.to_string_lossy().into_owned();
    let owned = |p: &str, file: &WorkspaceFile| {
        key_in(&root_s, p)
            .filter(|k| !hidden.contains(k) && (file.projects.contains_key(k) || dirs.contains(k)))
    };
    let notes = std::mem::take(&mut legacy.notes);
    for (path, note) in notes {
        match owned(&path, &file) {
            Some(k) => {
                let e = register(&mut file, root, &k);
                if e.description.is_empty() && e.aliases.is_empty() {
                    e.description = note.description;
                    e.aliases = note.aliases;
                    e.source = if note.source.is_empty() {
                        "manual".into()
                    } else {
                        note.source
                    };
                    e.described_at = now.clone();
                }
            }
            None => {
                legacy.notes.insert(path, note);
            }
        }
    }
    let excluded = std::mem::take(&mut legacy.excluded);
    for path in excluded {
        match owned(&path, &file) {
            Some(k) => register(&mut file, root, &k).enabled = false,
            None => legacy.excluded.push(path),
        }
    }
    legacy.added.retain(|p| owned(p, &file).is_none());

    let pending = dirs
        .into_iter()
        .filter(|n| !hidden.contains(n) && !file.projects.contains_key(n))
        .collect();
    let changed = file != before;
    Ok((file, changed, pending))
}

/// The app config and the aligned workspace file, written back where they changed.
struct Loaded {
    cfg_path: PathBuf,
    legacy: WorkspaceConfig,
    /// Root and its file, when a root is set and exists.
    file: Option<(PathBuf, WorkspaceFile)>,
    /// Folders under the root not registered yet.
    pending: Vec<String>,
}

fn load(app: &AppHandle) -> Result<Loaded, String> {
    let cfg_path = config_path(app)?;
    let mut legacy = read_config(&cfg_path)?;
    let original = legacy.clone();
    let (file, pending) = match legacy
        .root
        .clone()
        .map(PathBuf::from)
        .filter(|r| r.is_dir())
    {
        Some(root) => {
            let (file, changed, pending) = align(&root, &mut legacy, &archived(app))?;
            if changed {
                write_json(&file_path(&root), &file)?;
            }
            (Some((root, file)), pending)
        }
        None => (None, Vec::new()),
    };
    if legacy != original {
        write_json(&cfg_path, &legacy)?;
    }
    Ok(Loaded {
        cfg_path,
        legacy,
        file,
        pending,
    })
}

/// The entry name for `path` when it is a folder under the root that is registered or can be.
fn entry_key(l: &Loaded, path: &str) -> Option<String> {
    let (root, file) = l.file.as_ref()?;
    let k = key_in(&root.to_string_lossy(), path)?;
    (file.projects.contains_key(&k) || root.join(&k).is_dir()).then_some(k)
}

fn info(
    path: &Path,
    note: ProjectNote,
    added: bool,
    excluded: bool,
    missing: bool,
    registered: bool,
) -> ProjectInfo {
    let key = path.to_string_lossy().into_owned();
    ProjectInfo {
        name: path
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_else(|| key.clone()),
        path: key,
        description: note.description,
        aliases: note.aliases,
        source: note.source,
        summary: if missing {
            String::new()
        } else {
            summary(path)
        },
        markers: if missing { Vec::new() } else { markers(path) },
        added,
        excluded,
        missing,
        registered,
    }
}

/// Every project the settings page shows: folders under the root (registered or
/// not, by name), then added ones.
pub(crate) fn scan(
    legacy: &WorkspaceConfig,
    file: Option<(&Path, &WorkspaceFile)>,
    pending: &[String],
    archived: &[String],
) -> Vec<ProjectInfo> {
    let mut out: Vec<ProjectInfo> = Vec::new();
    if let Some((root, file)) = file {
        for (name, e) in &file.projects {
            let path = root.join(name);
            if archived.iter().any(|p| Path::new(p) == path) {
                continue;
            }
            let note = ProjectNote {
                description: e.description.clone(),
                aliases: e.aliases.clone(),
                source: e.source.clone(),
            };
            out.push(info(
                &path,
                note,
                false,
                !e.enabled,
                e.missing_since.is_some(),
                true,
            ));
        }
        for name in pending {
            let path = root.join(name);
            if archived.iter().any(|p| Path::new(p) == path) {
                continue;
            }
            out.push(info(
                &path,
                ProjectNote::default(),
                false,
                false,
                false,
                false,
            ));
        }
        out.sort_by(|a, b| a.name.cmp(&b.name));
    }
    for p in &legacy.added {
        if archived.contains(p) || out.iter().any(|i| &i.path == p) {
            continue;
        }
        let path = Path::new(p);
        let note = legacy.notes.get(p).cloned().unwrap_or_default();
        out.push(info(
            path,
            note,
            true,
            legacy.excluded.contains(p),
            !path.is_dir(),
            true,
        ));
    }
    out
}

fn archived(app: &AppHandle) -> Vec<String> {
    crate::archive::path(app)
        .and_then(|p| crate::archive::Archive::read(&p))
        .map(|a| a.projects.into_iter().collect())
        .unwrap_or_default()
}

/// Scan, then write the index the hub extension reads: registered projects that
/// take part in dispatching. Unregistered folders are listed apart (`pending`), so
/// the approval rules still protect them (desktop/scope.js).
/// Each project also lists the skills and MCP servers its lead can use (capabilities.rs); the
/// user-level ones, shared by every project, are listed once under `user`.
fn refresh(app: &AppHandle, l: &Loaded) -> Result<(Vec<ProjectInfo>, Value), String> {
    let mut hidden = archived(app);
    hidden.extend(l.legacy.ignored.iter().cloned());
    let all = scan(
        &l.legacy,
        l.file.as_ref().map(|(r, f)| (r.as_path(), f)),
        &l.pending,
        &hidden,
    );
    let home = crate::home();
    // A failed link refresh leaves the earlier links; the index still lists what is there.
    let linked = capabilities::linked_skills(app).ok();
    let user =
        capabilities::user_capabilities(&crate::credentials::agent_dir(), &home, linked.as_deref());
    let projects: Vec<Value> = all
        .iter()
        .filter(|p| p.registered && !p.excluded && !p.missing)
        .map(|p| {
            let caps = capabilities::project_capabilities(Path::new(&p.path), &user, &home);
            let mut v = serde_json::to_value(p).unwrap_or(Value::Null);
            if let Some(o) = v.as_object_mut() {
                o.insert(
                    "skills".into(),
                    serde_json::to_value(&caps.skills).unwrap_or_default(),
                );
                o.insert(
                    "mcp".into(),
                    serde_json::to_value(&caps.mcp).unwrap_or_default(),
                );
            }
            v
        })
        .collect();
    // Hidden folders stay protected by the approval rules, like unregistered ones.
    let pending: Vec<&str> = all
        .iter()
        .filter(|p| !p.registered)
        .map(|p| p.path.as_str())
        .chain(
            hidden
                .iter()
                .filter(|p| Path::new(p).is_dir())
                .map(String::as_str),
        )
        .collect();
    let root = l.legacy.root.as_ref().filter(|_| l.file.is_some());
    // The app checks often while it is in front: write only when something changed.
    let index =
        serde_json::json!({ "root": root, "projects": projects, "pending": pending, "user": user });
    let path = index_path(app)?;
    if fs::read(&path)
        .ok()
        .and_then(|b| serde_json::from_slice::<Value>(&b).ok())
        .as_ref()
        != Some(&index)
    {
        write_json(&path, &index)?;
    }
    Ok((all, index))
}

/// The settings view: the app config with the workspace file's notes and switches merged in.
fn view(l: &Loaded) -> WorkspaceConfig {
    let mut c = l.legacy.clone();
    if let Some((root, file)) = &l.file {
        for (name, e) in &file.projects {
            let key = root.join(name).to_string_lossy().into_owned();
            if !e.description.is_empty() || !e.aliases.is_empty() {
                c.notes.insert(
                    key.clone(),
                    ProjectNote {
                        description: e.description.clone(),
                        aliases: e.aliases.clone(),
                        source: e.source.clone(),
                    },
                );
            }
            if !e.enabled {
                c.excluded.push(key);
            }
        }
    }
    c
}

fn blocking<T: Send + 'static>(
    f: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> impl std::future::Future<Output = Result<T, String>> {
    async move {
        tauri::async_runtime::spawn_blocking(move || {
            let _guard = lock();
            f()
        })
        .await
        .map_err(|e| e.to_string())?
    }
}

/// The workspace settings, with the workspace file aligned first.
#[tauri::command]
pub(crate) async fn workspace_config(app: AppHandle) -> Result<WorkspaceConfig, String> {
    blocking(move || Ok(view(&load(&app)?))).await
}

/// Align the workspace file and refresh the hub's index.
#[tauri::command]
pub(crate) async fn workspace_index(app: AppHandle) -> Result<Vec<ProjectInfo>, String> {
    blocking(move || refresh(&app, &load(&app)?).map(|(all, _)| all)).await
}

/// The index the hub reads, with each project's skills and MCP servers, for the hub's composer.
#[tauri::command]
pub(crate) async fn hub_index(app: AppHandle) -> Result<Value, String> {
    blocking(move || refresh(&app, &load(&app)?).map(|(_, index)| index)).await
}

/// Save the workspace folder and the projects added from outside it. Notes and
/// switches have their own commands, so a stale settings page cannot undo them.
#[tauri::command]
pub(crate) async fn save_workspace_config(
    app: AppHandle,
    config: WorkspaceConfig,
) -> Result<Vec<ProjectInfo>, String> {
    blocking(move || {
        let next = normalize(config)?;
        let cfg_path = config_path(&app)?;
        let mut legacy = read_config(&cfg_path)?;
        let dropped: Vec<String> = legacy
            .added
            .iter()
            .filter(|p| !next.added.contains(p))
            .cloned()
            .collect();
        legacy.notes.retain(|p, _| !dropped.contains(p));
        legacy.excluded.retain(|p| !dropped.contains(p));
        legacy.root = next.root;
        legacy.added = next.added;
        write_json(&cfg_path, &legacy)?;
        refresh(&app, &load(&app)?).map(|(all, _)| all)
    })
    .await
}

/// Write a project's description and aliases, registering a new folder under the
/// root. Unless `force`, an existing description is kept (the app's own notes
/// never replace one). Returns whether it saved.
#[tauri::command]
pub(crate) async fn save_project_note(
    app: AppHandle,
    path: String,
    description: String,
    aliases: Vec<String>,
    source: String,
    force: bool,
) -> Result<bool, String> {
    blocking(move || {
        if !SOURCES.contains(&source.as_str()) {
            return Err(format!("未知的说明来源：{source}"));
        }
        let path = clean_path(&path);
        let (description, aliases) = clean_note(&description, &aliases);
        let source = if description.is_empty() && aliases.is_empty() {
            String::new()
        } else {
            source
        };
        let mut l = load(&app)?;
        if l.legacy.ignored.contains(&path) || archived(&app).contains(&path) {
            return Ok(false);
        }
        if let (Some(k), Some((root, file))) = (entry_key(&l, &path), l.file.as_mut()) {
            if source == "generated" && !file.projects.contains_key(&k) {
                return Ok(false);
            }
            if file
                .projects
                .get(&k)
                .is_some_and(|e| !force && !e.description.is_empty())
            {
                return Ok(false);
            }
            if description.is_empty() && aliases.is_empty() && !file.projects.contains_key(&k) {
                return Ok(true);
            }
            let e = register(file, root, &k);
            if e.description == description && e.aliases == aliases && !e.described_at.is_empty() {
                return Ok(true);
            }
            e.description = description;
            e.aliases = aliases;
            e.source = source;
            e.described_at = iso_now();
            write_json(&file_path(root), file)?;
            l.pending.retain(|n| n != &k);
        } else {
            if source == "generated" && !l.legacy.added.contains(&path) {
                return Ok(false);
            }
            if !Path::new(&path).is_absolute() || !Path::new(&path).is_dir() {
                return Err(format!("项目目录不存在：{path}"));
            }
            if !force
                && l.legacy
                    .notes
                    .get(&path)
                    .is_some_and(|n| !n.description.is_empty())
            {
                return Ok(false);
            }
            if !l.legacy.added.contains(&path) {
                l.legacy.added.push(path.clone());
            }
            if description.is_empty() && aliases.is_empty() {
                l.legacy.notes.remove(&path);
            } else {
                l.legacy.notes.insert(
                    path,
                    ProjectNote {
                        description,
                        aliases,
                        source,
                    },
                );
            }
            write_json(&l.cfg_path, &l.legacy)?;
        }
        refresh(&app, &l)?;
        Ok(true)
    })
    .await
}

/// Let the hub hand requirements to a project, or keep it out.
#[tauri::command]
pub(crate) async fn set_project_enabled(
    app: AppHandle,
    path: String,
    enabled: bool,
) -> Result<Vec<ProjectInfo>, String> {
    blocking(move || {
        let path = clean_path(&path);
        let mut l = load(&app)?;
        if l.legacy.ignored.contains(&path) || archived(&app).contains(&path) {
            return Err("请先恢复或重新注册此项目。".into());
        }
        if let (Some(k), Some((root, file))) = (entry_key(&l, &path), l.file.as_mut()) {
            // Switching a new folder off registers it: the choice has to be kept somewhere.
            if file.projects.contains_key(&k) || !enabled {
                register(file, root, &k).enabled = enabled;
                write_json(&file_path(root), file)?;
                l.pending.retain(|n| n != &k);
            }
        } else if l.legacy.added.contains(&path) {
            l.legacy.excluded.retain(|p| p != &path);
            if !enabled {
                l.legacy.excluded.push(path);
            }
            write_json(&l.cfg_path, &l.legacy)?;
        } else {
            return Err(format!("不是 workspace 里的项目：{path}"));
        }
        refresh(&app, &l).map(|(all, _)| all)
    })
    .await
}

/// Register a folder after confirmation. A folder under the root
/// joins the workspace file; one outside it, such as a folder opened from the
/// sidebar, becomes an added project like 设置 → 添加项目 makes.
#[tauri::command]
pub(crate) async fn register_project(
    app: AppHandle,
    path: String,
) -> Result<Vec<ProjectInfo>, String> {
    blocking(move || {
        let path = clean_path(&path);
        if archived(&app).contains(&path) {
            return Err("请先在「已归档」中恢复此项目。".into());
        }
        if !Path::new(&path).is_absolute() || !Path::new(&path).is_dir() {
            return Err(format!("项目目录不存在：{path}"));
        }
        let mut l = load(&app)?;
        let mut config_changed = l.legacy.ignored.contains(&path);
        if let (Some(k), Some((root, file))) = (entry_key(&l, &path), l.file.as_mut()) {
            if !file.projects.contains_key(&k) {
                register(file, root, &k);
                write_json(&file_path(root), file)?;
            }
            l.pending.retain(|n| n != &k);
        } else if !l.legacy.added.contains(&path) {
            l.legacy.added.push(path.clone());
            config_changed = true;
        }
        if config_changed {
            l.legacy.ignored.retain(|p| p != &path);
            write_json(&l.cfg_path, &l.legacy)?;
        }
        refresh(&app, &l).map(|(all, _)| all)
    })
    .await
}

/// Record deleted folders before removing their archive entries.
pub(crate) fn ignore_deleted_projects(app: &AppHandle, projects: &[String]) -> Result<(), String> {
    if projects.is_empty() {
        return Ok(());
    }
    let _guard = lock();
    let path = config_path(app)?;
    let mut config = read_config(&path)?;
    for project in projects {
        let project = clean_path(project);
        if !config.ignored.contains(&project) {
            config.ignored.push(project);
        }
    }
    write_json(&path, &config)
}

/// Drop the registration of a project whose folder is gone.
#[tauri::command]
pub(crate) async fn forget_project(
    app: AppHandle,
    path: String,
) -> Result<Vec<ProjectInfo>, String> {
    blocking(move || {
        let path = clean_path(&path);
        if Path::new(&path).exists() {
            return Err(format!("项目目录还在：{path}"));
        }
        let mut l = load(&app)?;
        let in_file = l.file.as_ref().and_then(|(r, f)| {
            key_in(&r.to_string_lossy(), &path).filter(|k| f.projects.contains_key(k))
        });
        if let (Some(k), Some((root, file))) = (in_file, l.file.as_mut()) {
            file.projects.remove(&k);
            write_json(&file_path(root), file)?;
        } else {
            l.legacy.added.retain(|p| p != &path);
            l.legacy.excluded.retain(|p| p != &path);
            l.legacy.notes.remove(&path);
            write_json(&l.cfg_path, &l.legacy)?;
        }
        refresh(&app, &l).map(|(all, _)| all)
    })
    .await
}

pub(crate) fn valid_name(name: &str) -> Result<(), String> {
    let ok = !name.is_empty()
        && name.chars().count() <= 64
        && !name.starts_with('.')
        && !name.contains(['/', '\\', ':', '\0'])
        && name.trim() == name;
    if ok {
        Ok(())
    } else {
        Err(format!("项目名称无效：{name}"))
    }
}

/// Create an empty project folder in the workspace (never overwriting) and register it.
#[tauri::command]
pub(crate) async fn create_project(
    app: AppHandle,
    name: String,
    description: String,
) -> Result<String, String> {
    blocking(move || {
        valid_name(&name)?;
        let root = read_config(&config_path(&app)?)?
            .root
            .ok_or("还没有设置 workspace 目录，请先在设置中指定。")?;
        let dir = Path::new(&root).join(&name);
        fs::create_dir(&dir).map_err(|e| {
            if e.kind() == std::io::ErrorKind::AlreadyExists {
                format!("已存在同名目录：{}", dir.display())
            } else {
                format!("无法创建项目目录：{e}")
            }
        })?;
        let mut l = load(&app)?;
        // The hub proposed it and you confirmed: registered right away, with the card's description.
        let (description, _) = clean_note(&description, &[]);
        if let Some((root, file)) = l.file.as_mut() {
            let e = register(file, root, &name);
            if !description.is_empty() {
                e.description = description;
                e.source = "hub".into();
                e.described_at = iso_now();
            }
            write_json(&file_path(root), file)?;
            l.pending.retain(|n| n != &name);
        }
        refresh(&app, &l)?;
        Ok(dir.to_string_lossy().into_owned())
    })
    .await
}

/// What the app shows the model to describe a project from its files.
#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ProjectBrief {
    pub name: String,
    pub readme: String,
    /// package.json, pyproject.toml, Cargo.toml or go.mod, clipped.
    pub manifest: String,
    /// First-level entries, folders ending in "/".
    pub entries: Vec<String>,
    /// No files at all (an empty folder or only hidden ones).
    pub empty: bool,
    /// Nothing at the top level changed recently: the folder is not still being copied in.
    pub stable: bool,
}

fn changed_at(meta: &fs::Metadata) -> SystemTime {
    let modified = meta.modified().unwrap_or(SystemTime::UNIX_EPOCH);
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let ctime = SystemTime::UNIX_EPOCH + Duration::from_secs(meta.ctime().max(0) as u64);
        return modified.max(ctime);
    }
    #[allow(unreachable_code)]
    modified
}

// Automatic discovery needs timestamps only. Do not open files in unregistered folders.
#[cfg(feature = "desktop-preview")]
pub fn workspace_project_settled(dir: &Path, now: SystemTime) -> bool {
    let quiet = |meta: fs::Metadata| {
        now.duration_since(changed_at(&meta))
            .is_ok_and(|age| age >= SETTLE)
    };
    if !fs::symlink_metadata(dir).is_ok_and(|meta| meta.is_dir() && quiet(meta)) {
        return false;
    }
    fs::read_dir(dir).is_ok_and(|mut entries| {
        entries.all(|entry| entry.and_then(|item| item.metadata()).is_ok_and(quiet))
    })
}

fn read_brief_head(path: &Path, limit: usize) -> Option<String> {
    if !fs::symlink_metadata(path).ok()?.is_file() {
        return None;
    }
    let mut options = fs::OpenOptions::new();
    options.read(true);
    #[cfg(target_os = "macos")]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::FILE_FLAG_OPEN_REPARSE_POINT;
        options.custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
    }
    let file = options.open(path).ok()?;
    if !file.metadata().ok()?.is_file() {
        return None;
    }
    let mut bytes = Vec::new();
    file.take(limit as u64).read_to_end(&mut bytes).ok()?;
    Some(String::from_utf8_lossy(&bytes).into_owned())
}

pub(crate) fn brief(dir: &Path, now: SystemTime) -> Result<ProjectBrief, String> {
    let read = fs::read_dir(dir).map_err(|e| format!("无法读取项目目录：{e}"))?;
    let mut newest = fs::metadata(dir)
        .map(|m| changed_at(&m))
        .unwrap_or(SystemTime::UNIX_EPOCH);
    let mut entries: Vec<String> = Vec::new();
    let mut count = 0;
    for e in read.filter_map(Result::ok) {
        if let Ok(meta) = e.metadata() {
            newest = newest.max(changed_at(&meta));
        }
        let name = e.file_name().to_string_lossy().into_owned();
        if name.starts_with('.') {
            continue;
        }
        count += 1;
        entries.push(if e.file_type().is_ok_and(|kind| kind.is_dir()) {
            format!("{name}/")
        } else {
            name
        });
    }
    entries.sort();
    entries.truncate(80);
    let clip = |s: String, n: usize| {
        if s.chars().count() > n {
            s.chars().take(n).collect::<String>() + "…"
        } else {
            s
        }
    };
    let readme = [
        "README.md",
        "readme.md",
        "README.MD",
        "README",
        "README.txt",
    ]
    .iter()
    .find_map(|n| read_brief_head(&dir.join(n), 32 * 1024))
    .map(|t| clip(t, 3000))
    .unwrap_or_default();
    let manifest = ["package.json", "pyproject.toml", "Cargo.toml", "go.mod"]
        .iter()
        .find_map(|n| {
            read_brief_head(&dir.join(n), 16 * 1024).map(|t| format!("{n}:\n{}", clip(t, 1500)))
        })
        .unwrap_or_default();
    Ok(ProjectBrief {
        name: dir
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_default(),
        readme,
        manifest,
        entries,
        empty: count == 0,
        stable: now
            .duration_since(newest)
            .map(|d| d >= SETTLE)
            .unwrap_or(false),
    })
}

#[cfg(feature = "desktop-preview")]
pub fn read_project_brief(dir: &Path) -> Result<ProjectBrief, String> {
    if dir.canonicalize().as_deref().ok() != Some(dir) || !dir.is_dir() {
        return Err("项目目录已变更或不可用。".into());
    }
    brief(dir, SystemTime::now())
}

#[tauri::command]
pub(crate) async fn project_brief(app: AppHandle, path: String) -> Result<ProjectBrief, String> {
    blocking(move || {
        let path = clean_path(&path);
        if archived(&app).contains(&path)
            || read_config(&config_path(&app)?)?.ignored.contains(&path)
        {
            return Err("项目已从工作区发现中排除。".into());
        }
        brief(Path::new(&path), SystemTime::now())
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tempdir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("pi-hub-test-{tag}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn s(p: &Path) -> String {
        p.to_string_lossy().into_owned()
    }

    #[test]
    fn registers_described_folders_and_moves_old_notes() {
        let root = tempdir("align");
        fs::create_dir_all(root.join("backend/.git")).unwrap();
        fs::write(root.join("backend/.git/config"), "[core]\n\tbare = false\n[remote \"origin\"]\n\turl = git@example.com:team/backend.git\n").unwrap();
        fs::write(
            root.join("backend/README.md"),
            "# Backend\n\n订单与用户接口。\n\n```sh\nnpm i\n```\n",
        )
        .unwrap();
        fs::create_dir_all(root.join("admin")).unwrap();
        fs::write(
            root.join("admin/package.json"),
            r#"{"name":"admin","description":"管理后台"}"#,
        )
        .unwrap();
        fs::create_dir_all(root.join("notes")).unwrap(); // no marker and no note: a project, not registered yet
        fs::create_dir_all(root.join(".hidden/.git")).unwrap();
        let outside = tempdir("align-outside");
        let mut legacy = WorkspaceConfig {
            root: Some(s(&root)),
            added: vec![s(&root.join("notes")), s(&outside)],
            excluded: vec![s(&root.join("admin"))],
            notes: BTreeMap::from([
                (
                    s(&root.join("backend")),
                    ProjectNote {
                        description: "后端".into(),
                        aliases: vec!["后台".into()],
                        source: String::new(),
                    },
                ),
                (
                    s(&outside),
                    ProjectNote {
                        description: "外部".into(),
                        ..Default::default()
                    },
                ),
            ]),
            ..Default::default()
        };

        let (file, changed, pending) = align(&root, &mut legacy, &[]).unwrap();
        assert!(changed);
        assert_eq!(
            file.projects.keys().collect::<Vec<_>>(),
            ["admin", "backend"]
        );
        assert_eq!(pending, ["notes"]);
        let b = &file.projects["backend"];
        assert_eq!(
            (b.description.as_str(), b.source.as_str()),
            ("后端", "manual")
        );
        assert_eq!(b.identity, "git:git@example.com:team/backend.git");
        assert!(!file.projects["admin"].enabled);
        assert_eq!(file.projects["admin"].identity, "npm:admin");
        // Only what belongs outside the root stays in the app config.
        assert_eq!(legacy.added, [s(&outside)]);
        assert!(legacy.excluded.is_empty());
        assert_eq!(legacy.notes.keys().collect::<Vec<_>>(), [&s(&outside)]);

        write_json(&file_path(&root), &file).unwrap();
        let (again, changed, pending) = align(&root, &mut legacy, &[]).unwrap();
        assert!(!changed, "nothing to write when nothing moved");
        assert_eq!(again, file);

        let found = scan(&legacy, Some((&root, &again)), &pending, &[]);
        let names: Vec<_> = found.iter().map(|p| p.name.as_str()).collect();
        assert_eq!(
            names,
            [
                "admin",
                "backend",
                "notes",
                &*outside.file_name().unwrap().to_string_lossy()
            ]
        );
        let b = found.iter().find(|p| p.name == "backend").unwrap();
        assert_eq!(b.summary, "订单与用户接口。");
        assert_eq!(b.aliases, ["后台"]);
        assert!(found.iter().find(|p| p.name == "admin").unwrap().excluded);
        assert!(!found.iter().find(|p| p.name == "notes").unwrap().registered);
        assert!(
            found
                .iter()
                .filter(|p| p.name != "notes")
                .all(|p| p.registered)
        );
        assert!(found.last().unwrap().added);
        assert!(
            scan(
                &legacy,
                Some((&root, &again)),
                &pending,
                &[s(&root.join("backend"))]
            )
            .iter()
            .all(|p| p.name != "backend")
        );
        fs::remove_dir_all(root).unwrap();
        fs::remove_dir_all(outside).unwrap();
    }

    #[test]
    fn follows_renames_and_drops_deleted_folders() {
        let root = tempdir("rename");
        fs::create_dir_all(root.join("shop/.git")).unwrap();
        fs::write(
            root.join("shop/.git/config"),
            "[remote \"origin\"]\n\turl = https://example.com/shop.git\n",
        )
        .unwrap();
        for d in ["docs", "admin"] {
            fs::create_dir_all(root.join(d)).unwrap();
        }
        let mut legacy = WorkspaceConfig {
            root: Some(s(&root)),
            ..Default::default()
        };
        let (mut file, changed, pending) = align(&root, &mut legacy, &[]).unwrap();
        assert!(
            !changed && file.projects.is_empty(),
            "new folders wait for the user"
        );
        assert_eq!(pending, ["admin", "docs", "shop"]);
        for d in ["shop", "docs", "admin"] {
            register(&mut file, &root, d).description = format!("{d} 说明");
        }
        file.projects
            .get_mut("shop")
            .unwrap()
            .extra
            .insert("color".into(), "red".into());
        write_json(&file_path(&root), &file).unwrap();

        fs::rename(root.join("shop"), root.join("shop-web")).unwrap();
        fs::remove_dir_all(root.join("docs")).unwrap();
        let (file, changed, pending) = align(&root, &mut legacy, &[]).unwrap();
        assert!(changed);
        assert!(
            pending.is_empty(),
            "a renamed folder keeps its registration"
        );
        assert_eq!(
            file.projects.keys().collect::<Vec<_>>(),
            ["admin", "shop-web"],
            "the deleted folder's entry is gone"
        );
        let shop = &file.projects["shop-web"];
        assert_eq!(shop.description, "shop 说明");
        assert_eq!(shop.extra["color"], "red");
        write_json(&file_path(&root), &file).unwrap();
        let text = fs::read_to_string(file_path(&root)).unwrap();
        assert!(
            text.contains("\"color\": \"red\""),
            "unknown fields survive a rewrite"
        );

        // Every folder vanishing at once looks like a sync problem: keep them, marked.
        fs::remove_dir_all(root.join("admin")).unwrap();
        fs::remove_dir_all(root.join("shop-web")).unwrap();
        let (file, _, pending) = align(&root, &mut legacy, &[]).unwrap();
        assert_eq!(file.projects.len(), 2);
        assert!(file.projects.values().all(|e| e.missing_since.is_some()));
        assert!(
            scan(&legacy, Some((&root, &file)), &pending, &[])
                .iter()
                .all(|p| p.missing)
        );
        write_json(&file_path(&root), &file).unwrap();
        fs::create_dir_all(root.join("admin")).unwrap();
        let (file, _, _) = align(&root, &mut legacy, &[]).unwrap();
        assert!(
            file.projects["admin"].missing_since.is_none(),
            "back again: the mark goes away"
        );
        assert!(
            !file.projects.contains_key("shop-web"),
            "and the one still gone is dropped"
        );
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn leaves_a_broken_file_alone() {
        let root = tempdir("broken");
        fs::create_dir_all(root.join(".filo")).unwrap();
        fs::write(file_path(&root), "{ not json").unwrap();
        assert!(align(&root, &mut WorkspaceConfig::default(), &[]).is_err());
        assert_eq!(fs::read_to_string(file_path(&root)).unwrap(), "{ not json");
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn briefs_a_project_from_its_files() {
        let root = tempdir("brief");
        let dir = root.join("api");
        fs::create_dir_all(dir.join("src")).unwrap();
        fs::write(dir.join("README.md"), "# API\n订单接口").unwrap();
        fs::write(dir.join("package.json"), r#"{"name":"api"}"#).unwrap();
        fs::write(dir.join(".env"), "SECRET=1").unwrap();
        let b = brief(&dir, SystemTime::now()).unwrap();
        assert_eq!(b.entries, ["README.md", "package.json", "src/"]);
        assert!(b.readme.contains("订单接口"));
        assert!(b.manifest.starts_with("package.json:"));
        assert!(!b.empty);
        assert!(!b.stable, "just written");
        #[cfg(feature = "desktop-preview")]
        {
            let now = SystemTime::now();
            assert!(!workspace_project_settled(&dir, now));
            assert!(workspace_project_settled(&dir, now + SETTLE));
        }
        assert!(
            brief(&dir, SystemTime::now() + Duration::from_secs(60))
                .unwrap()
                .stable
        );
        fs::create_dir_all(root.join("blank")).unwrap();
        assert!(brief(&root.join("blank"), SystemTime::now()).unwrap().empty);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn hidden_projects_leave_the_scan_but_keep_their_registration() {
        let root = tempdir("ignored");
        for name in ["kept", "dropped"] {
            fs::create_dir_all(root.join(name)).unwrap();
        }
        let mut legacy = WorkspaceConfig {
            root: Some(s(&root)),
            ..Default::default()
        };
        let (mut file, _, _) = align(&root, &mut legacy, &[]).unwrap();
        for name in ["kept", "dropped"] {
            register(&mut file, &root, name);
        }
        let dropped = s(&root.join("dropped"));
        let names = |hidden: &[String]| {
            scan(&legacy, Some((&root, &file)), &[], hidden)
                .into_iter()
                .map(|p| p.name)
                .collect::<Vec<_>>()
        };
        assert_eq!(names(&[]), ["dropped", "kept"]);
        // Deleted from 已归档: out of every list, while its entry (and note) stays for a manual re-add.
        assert_eq!(names(std::slice::from_ref(&dropped)), ["kept"]);
        assert!(file.projects.contains_key("dropped"));
        write_json(&file_path(&root), &file).unwrap();
        for name in ["removed-new", "archived-new"] {
            fs::create_dir_all(root.join(name)).unwrap();
            legacy.notes.insert(
                s(&root.join(name)),
                ProjectNote {
                    description: "old note".into(),
                    ..Default::default()
                },
            );
        }
        legacy.ignored.push(s(&root.join("removed-new")));
        let (aligned, _, pending) = align(
            &root,
            &mut legacy,
            &[dropped, s(&root.join("archived-new"))],
        )
        .unwrap();
        assert!(!aligned.projects.contains_key("removed-new"));
        assert!(!aligned.projects.contains_key("archived-new"));
        assert!(aligned.projects.contains_key("dropped"));
        assert!(pending.is_empty());
    }

    #[test]
    fn normalizes_config_and_validates_names() {
        let root = tempdir("norm");
        let a = s(&root.join("a"));
        let b = s(&root.join("b"));
        let config = normalize(WorkspaceConfig {
            root: Some(format!("{}/", root.display())),
            added: vec![format!("{a}/"), a.clone(), "relative".into()],
            notes: BTreeMap::from([
                (
                    format!("{a}/"),
                    ProjectNote {
                        description: "  x ".into(),
                        aliases: vec![" y ".into(), "y".into(), "".into()],
                        source: String::new(),
                    },
                ),
                (b, ProjectNote::default()),
            ]),
            ..Default::default()
        })
        .unwrap();
        assert_eq!(
            config.root.as_deref(),
            Some(root.to_string_lossy().as_ref())
        );
        assert_eq!(config.added, [a.as_str()]);
        #[cfg(windows)]
        assert_eq!(clean_path("C:/"), r"C:\");
        assert_eq!(config.notes.len(), 1);
        assert_eq!(
            config.notes[&a],
            ProjectNote {
                description: "x".into(),
                aliases: vec!["y".into()],
                source: String::new()
            }
        );
        assert!(
            normalize(WorkspaceConfig {
                root: Some("/definitely/not/here".into()),
                ..Default::default()
            })
            .is_err()
        );
        assert_eq!(key_in("/w", "/w/api").as_deref(), Some("api"));
        assert_eq!(key_in("/w", "/w/.cache"), None);
        assert_eq!(key_in("/w", "/w/api/sub"), None);
        assert!(valid_name("order-export").is_ok());
        assert!(valid_name("订单导出").is_ok());
        for bad in ["", ".git", "a/b", "..", " a", "a:b"] {
            assert!(valid_name(bad).is_err(), "{bad}");
        }
        fs::remove_dir_all(root).unwrap();
    }
}
