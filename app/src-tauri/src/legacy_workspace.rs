use serde::Deserialize;
use std::{
    collections::{BTreeMap, BTreeSet},
    fs, io,
    path::{Component, Path, PathBuf},
};

use crate::hub;

/// What an earlier Filo recorded as archived. Projects and session files stay where they are.
#[derive(Default, Deserialize)]
struct Archive {
    projects: BTreeSet<String>,
    sessions: BTreeMap<PathBuf, serde::de::IgnoredAny>,
}

impl Archive {
    fn read(path: &Path) -> Result<Self, String> {
        match fs::read(path) {
            Ok(bytes) => serde_json::from_slice(&bytes).map_err(|_| "归档索引格式无效。".into()),
            Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(Self::default()),
            Err(_) => Err("无法读取归档索引。".into()),
        }
    }
}

pub struct LegacyProject {
    pub path: PathBuf,
    pub description: String,
    pub aliases: Vec<String>,
    pub source: String,
    pub enabled: bool,
    pub archived: bool,
}

pub struct LegacyWorkspace {
    pub root: Option<PathBuf>,
    pub hidden: BTreeSet<PathBuf>,
    pub projects: Vec<LegacyProject>,
}

pub fn read_legacy_projects(file: &Path) -> Result<Vec<LegacyProject>, String> {
    Ok(read_legacy_workspace(file)?.projects)
}

pub fn read_legacy_workspace(file: &Path) -> Result<LegacyWorkspace, String> {
    let path = file.canonicalize().map_err(|_| "无法打开旧版项目配置。")?;
    if path.file_name().and_then(|name| name.to_str()) != Some("workspace.json") || !path.is_file()
    {
        return Err("请选择旧版 Filo 的 workspace.json。".into());
    }
    let parent = path.parent().ok_or("无法定位旧版项目配置目录。")?;
    if parent.file_name().and_then(|name| name.to_str()) == Some(".filo") {
        let root = parent.parent().ok_or("无法定位旧版工作区。")?;
        return Ok(LegacyWorkspace {
            root: Some(root.to_owned()),
            hidden: BTreeSet::new(),
            projects: workspace_projects(root, &BTreeSet::new())?,
        });
    }

    let personal = hub::read_config(&path)?;
    let archive = Archive::read(&parent.join("archive.json"))?;
    let hidden: BTreeSet<_> = personal.ignored.into_iter().collect();
    let root = personal
        .root
        .as_deref()
        .map(Path::new)
        .filter(|root| root.is_absolute());
    let mut projects = match root {
        Some(root) => workspace_projects(root, &hidden)?,
        None => Vec::new(),
    };
    let excluded: BTreeSet<_> = personal.excluded.iter().collect();
    for project in &mut projects {
        if personal
            .excluded
            .iter()
            .any(|path| project.path == Path::new(path))
        {
            project.enabled = false;
        }
    }
    for path in &personal.added {
        if hidden.contains(path)
            || projects
                .iter()
                .any(|project| project.path == Path::new(path))
        {
            continue;
        }
        let note = personal.notes.get(path).cloned().unwrap_or_default();
        projects.push(LegacyProject {
            path: PathBuf::from(path),
            description: note.description,
            aliases: note.aliases,
            source: note.source,
            enabled: !excluded.contains(path),
            archived: false,
        });
    }
    let excluded_paths: BTreeSet<_> = hidden.iter().cloned().map(archive_path).collect();
    for archived in archive.projects.into_iter().map(archive_path) {
        if !archived.is_absolute() || excluded_paths.contains(&archived) {
            continue;
        }
        if let Some(project) = projects.iter_mut().find(|project| {
            project
                .path
                .canonicalize()
                .as_deref()
                .unwrap_or(&project.path)
                == archived
        }) {
            project.archived = true;
        } else {
            projects.push(archived_project(archived));
        }
    }
    Ok(LegacyWorkspace {
        root: root.map(Path::to_owned),
        hidden: hidden.into_iter().map(PathBuf::from).collect(),
        projects,
    })
}

pub fn read_workspace_projects(root: &Path) -> Result<Vec<LegacyProject>, String> {
    workspace_projects(root, &BTreeSet::new())
}

pub fn workspace_project_names(root: &Path) -> Vec<String> {
    hub::project_dirs(root)
}

pub fn clean_project_note(description: &str, aliases: &[String]) -> (String, Vec<String>) {
    hub::clean_note(description, aliases)
}

pub fn validate_project_name(name: &str) -> Result<(), String> {
    hub::valid_name(name)
}

fn workspace_projects(
    root: &Path,
    hidden: &BTreeSet<String>,
) -> Result<Vec<LegacyProject>, String> {
    let registry = hub::file_path(root);
    if registry.exists() {
        let resolved = registry
            .canonicalize()
            .map_err(|_| "无法打开旧版工作区配置。")?;
        let root = root.canonicalize().map_err(|_| "无法打开旧版工作区。")?;
        if resolved != root.join(".filo").join("workspace.json") {
            return Err("旧版工作区配置必须是工作区内的文件。".into());
        }
    }
    let file = hub::read_file(root)?;
    Ok(file
        .projects
        .into_iter()
        .filter_map(|(name, entry)| {
            let relative = Path::new(&name);
            let mut components = relative.components();
            if !matches!(components.next(), Some(Component::Normal(_)))
                || components.next().is_some()
            {
                return None;
            }
            let path = root.join(relative);
            if hidden.contains(path.to_string_lossy().as_ref()) {
                return None;
            }
            Some(LegacyProject {
                path,
                description: entry.description,
                aliases: entry.aliases,
                source: entry.source,
                enabled: entry.enabled,
                archived: false,
            })
        })
        .collect())
}

fn archive_path(path: String) -> PathBuf {
    let path = PathBuf::from(path);
    if !path.is_absolute() {
        return path;
    }
    path.canonicalize().unwrap_or(path)
}

fn archived_project(path: PathBuf) -> LegacyProject {
    LegacyProject {
        path,
        description: String::new(),
        aliases: Vec::new(),
        source: String::new(),
        enabled: true,
        archived: true,
    }
}

pub fn read_legacy_archived_projects(data: &Path) -> Result<LegacyWorkspace, String> {
    let registry = data.join("workspace.json");
    let projects = if let Ok(projects) = read_legacy_projects(&registry) {
        projects
            .into_iter()
            .filter(|project| project.archived)
            .collect()
    } else {
        Archive::read(&data.join("archive.json"))?
            .projects
            .into_iter()
            .map(archive_path)
            .filter(|path| path.is_absolute())
            .map(archived_project)
            .collect()
    };
    Ok(LegacyWorkspace {
        root: None,
        projects,
        hidden: BTreeSet::new(),
    })
}

pub fn legacy_archived_refs(data: &Path, sessions: &Path) -> Result<Vec<String>, String> {
    let archive = Archive::read(&data.join("archive.json"))?;
    Ok(archive
        .sessions
        .into_keys()
        .filter_map(|path| {
            let path = path.canonicalize().unwrap_or(path);
            path.strip_prefix(sessions).ok().map(|relative| {
                relative
                    .components()
                    .map(|part| part.as_os_str().to_string_lossy())
                    .collect::<Vec<_>>()
                    .join("/")
            })
        })
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn reads_shared_registry_personal_notes_and_restorable_archives() {
        let root = tempfile::tempdir().unwrap();
        let workspace = root.path().join("projects");
        let extra = root.path().join("extra");
        let data = root.path().join("old-data");
        for folder in [workspace.join(".filo"), extra.clone(), data.clone()] {
            fs::create_dir_all(folder).unwrap();
        }
        let registry = json!({"projects":{
            "active":{"description":"Owned notes","aliases":["team"]},
            "hidden":{}, "archived":{}, "../outside":{}
        }});
        fs::write(hub::file_path(&workspace), registry.to_string()).unwrap();
        let personal = data.join("workspace.json");
        fs::write(
            &personal,
            json!({
                "root":workspace,"added":[extra],"excluded":[extra],
                "ignored":[workspace.join("hidden")],
                "notes":{(extra.to_string_lossy().to_string()):{"description":"Local notes"}}
            })
            .to_string(),
        )
        .unwrap();
        let session_folder = data.join("sessions");
        fs::create_dir(&session_folder).unwrap();
        fs::write(
            data.join("archive.json"),
            json!({
                "projects":[workspace.join("archived")],
                "sessions":{(session_folder.join("keep.jsonl").to_string_lossy().to_string()):{
                    "cwd":workspace,"name":"Saved history"
                }}
            })
            .to_string(),
        )
        .unwrap();

        let projects = read_legacy_projects(&personal).unwrap();
        assert_eq!(projects.len(), 3);
        assert_eq!(projects[0].description, "Owned notes");
        assert_eq!(projects[0].aliases, ["team"]);
        assert!(projects[0].enabled);
        let external = projects
            .iter()
            .find(|project| project.path == extra)
            .unwrap();
        assert_eq!(external.description, "Local notes");
        assert!(!external.enabled);
        let archived = read_legacy_archived_projects(&data).unwrap().projects;
        assert_eq!(archived.len(), 1);
        assert_eq!(archived[0].path, workspace.join("archived"));
        assert!(archived[0].archived);
        assert_eq!(
            legacy_archived_refs(&data, &session_folder).unwrap(),
            ["keep.jsonl"]
        );
    }
}
