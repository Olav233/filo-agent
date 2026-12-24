// The workspace an earlier Filo registered: which folder holds the projects and the notes used to
// pick one. Filo reads it to bring those projects in; it never writes here.
//
// Projects inside the workspace folder are listed in <root>/.filo/workspace.json, keyed by folder
// name. Personal settings (the root path, and projects added from outside the root with their
// notes) are in the app config, <app config>/workspace.json.
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::collections::BTreeMap;
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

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
pub fn read_project_brief(dir: &Path) -> Result<ProjectBrief, String> {
    if dir.canonicalize().as_deref().ok() != Some(dir) || !dir.is_dir() {
        return Err("项目目录已变更或不可用。".into());
    }
    brief(dir, SystemTime::now())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tempdir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("filo-hub-test-{tag}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn leaves_a_broken_file_alone() {
        let root = tempdir("broken");
        fs::create_dir_all(root.join(".filo")).unwrap();
        fs::write(file_path(&root), "{ not json").unwrap();
        assert!(read_file(&root).is_err());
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
    fn cleans_notes_and_validates_names() {
        assert_eq!(
            clean_note("  x ", &[" y ".into(), "y".into(), "".into()]),
            ("x".into(), vec!["y".into()])
        );
        assert!(valid_name("order-export").is_ok());
        assert!(valid_name("订单导出").is_ok());
        for bad in ["", ".git", "a/b", "..", " a", "a:b"] {
            assert!(valid_name(bad).is_err(), "{bad}");
        }
    }
}
