use std::{
    collections::BTreeSet,
    path::{Path, PathBuf},
};

use filo_agent_lib::{
    LegacyProject, clean_project_note, read_workspace_projects, workspace_project_names,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use uuid::Uuid;

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Project {
    pub(crate) id: String,
    pub(crate) name: String,
    pub(crate) cwd: PathBuf,
    #[serde(default = "default_enabled")]
    pub(crate) enabled: bool,
    #[serde(default)]
    pub(crate) archived: bool,
    // Retain notes and identity for an explicit re-registration of the same folder.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub(crate) detached: bool,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub(crate) description: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub(crate) aliases: Vec<String>,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    source: String,
    #[serde(default)]
    pub(crate) note_revision: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) workspace: Option<PathBuf>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    directory_id: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    previous_cwds: Vec<PathBuf>,
    /// When the project was registered, in milliseconds since the epoch; 0 for projects saved
    /// before this was recorded, which report their folder's creation time instead.
    #[serde(default, skip_serializing_if = "is_zero")]
    created: u64,
}

fn default_enabled() -> bool {
    true
}

fn is_zero(value: &u64) -> bool {
    *value == 0
}

fn millis(time: std::time::SystemTime) -> u64 {
    time.duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |elapsed| {
            u64::try_from(elapsed.as_millis()).unwrap_or(u64::MAX)
        })
}

impl Project {
    pub(crate) fn from_path(path: &Path) -> Result<Self, String> {
        let cwd = path.canonicalize().map_err(|_| "无法打开该项目目录。")?;
        if !cwd.is_dir() {
            return Err("请选择一个具体的项目文件夹。".into());
        }
        Self::new(cwd)
    }

    fn new(cwd: PathBuf) -> Result<Self, String> {
        let name = cwd
            .file_name()
            .ok_or("请选择一个具体的项目文件夹。")?
            .to_string_lossy()
            .into_owned();
        Ok(Self {
            id: Uuid::new_v4().to_string(),
            name,
            directory_id: directory_id(&cwd),
            previous_cwds: Vec::new(),
            cwd,
            enabled: true,
            archived: false,
            detached: false,
            description: String::new(),
            aliases: Vec::new(),
            source: String::new(),
            note_revision: 0,
            workspace: None,
            created: millis(std::time::SystemTime::now()),
        })
    }

    /// The registration time, or the folder's creation time for a project saved before it.
    pub(crate) fn created(&self) -> u64 {
        if self.created > 0 {
            return self.created;
        }
        std::fs::metadata(&self.cwd)
            .and_then(|info| info.created())
            .map_or(0, millis)
    }

    pub(crate) fn available(&self) -> bool {
        available(&self.cwd)
            && (self.workspace.is_none()
                || self
                    .directory_id
                    .as_ref()
                    .is_none_or(|old| directory_id(&self.cwd).as_ref() == Some(old)))
    }

    pub(crate) fn for_dispatch(&self) -> Value {
        json!({"id":self.id,"name":self.name,"cwd":self.cwd,"description":self.description,
            "aliases":self.aliases,"previousCwds":self.previous_cwds})
    }

    pub(crate) fn update_note(
        &mut self,
        description: Option<&str>,
        aliases: Option<&[String]>,
        source: &str,
    ) {
        (self.description, self.aliases) = clean_project_note(
            description.unwrap_or(&self.description),
            aliases.unwrap_or(&self.aliases),
        );
        self.note_revision = self.note_revision.wrapping_add(1);
        self.source = if self.description.is_empty() && self.aliases.is_empty() {
            String::new()
        } else {
            match source {
                "generated" | "hub" => source.to_owned(),
                _ => "manual".into(),
            }
        };
    }

    pub(crate) fn view(&self) -> Value {
        json!({"id":self.id,"name":self.name,"cwd":self.cwd,"enabled":self.enabled,"archived":self.archived,
            "description":self.description,"aliases":self.aliases,"source":self.source,
            "added":self.workspace.is_none(), "missing":!self.available(), "created":self.created()})
    }
}

// A directory name, package name or remote URL alone cannot transfer trust.
// Pair the local filesystem identity with birth time to reject recycled ids.
#[cfg(unix)]
fn directory_id(path: &Path) -> Option<String> {
    use std::os::unix::fs::MetadataExt;
    let info = std::fs::symlink_metadata(path).ok()?;
    if !info.is_dir() || info.ino() == 0 {
        return None;
    }
    let created = info
        .created()
        .ok()?
        .duration_since(std::time::UNIX_EPOCH)
        .ok()?
        .as_nanos();
    Some(format!("unix:{}:{}:{created}", info.dev(), info.ino()))
}

#[cfg(windows)]
fn directory_id(path: &Path) -> Option<String> {
    use std::os::windows::{fs::OpenOptionsExt, io::AsRawHandle};
    use windows_sys::Win32::Storage::FileSystem::{
        BY_HANDLE_FILE_INFORMATION, FILE_FLAG_BACKUP_SEMANTICS, GetFileInformationByHandle,
    };
    let folder = std::fs::OpenOptions::new()
        .access_mode(0)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS)
        .open(path)
        .ok()?;
    let mut info = BY_HANDLE_FILE_INFORMATION::default();
    // The directory stays open and the output buffer lives for the whole call.
    if unsafe { GetFileInformationByHandle(folder.as_raw_handle(), &mut info) } == 0 {
        return None;
    }
    let index = (u64::from(info.nFileIndexHigh) << 32) | u64::from(info.nFileIndexLow);
    let born = (u64::from(info.ftCreationTime.dwHighDateTime) << 32)
        | u64::from(info.ftCreationTime.dwLowDateTime);
    if index == 0 || born == 0 {
        return None;
    }
    Some(format!(
        "windows:{}:{index}:{born}",
        info.dwVolumeSerialNumber
    ))
}

#[cfg(not(any(unix, windows)))]
fn directory_id(_: &Path) -> Option<String> {
    None
}

fn available(path: &Path) -> bool {
    path.is_dir() && path.canonicalize().is_ok_and(|canonical| canonical == path)
}

#[derive(Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub(crate) struct Workspace {
    pub(crate) root: Option<PathBuf>,
    initialized: BTreeSet<PathBuf>,
    hidden: BTreeSet<PathBuf>,
    dismissed: Vec<PathBuf>,
}

#[derive(Clone, Serialize)]
pub(crate) struct PendingProject {
    pub(crate) cwd: PathBuf,
    name: String,
    ignored: bool,
    settling: bool,
    added: bool,
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum ProjectAction {
    Register,
    Ignore,
}

impl Workspace {
    pub(crate) fn available_root(&self) -> Option<&Path> {
        self.root.as_deref().filter(|path| available(path))
    }

    pub(crate) fn visible(&self, project: &Project) -> bool {
        !project.detached
            && !project.archived
            && (project.workspace.is_none() || project.workspace == self.root)
    }

    pub(crate) fn choose(
        &mut self,
        root: &Path,
        projects: &mut Vec<Project>,
    ) -> Result<(), String> {
        let root = root.canonicalize().map_err(|_| "无法打开该工作区。")?;
        if !root.is_dir() {
            return Err("请选择工作区文件夹。".into());
        }
        if !self.initialized.contains(&root) {
            let registered = read_workspace_projects(&root)?;
            merge_registered(projects, registered, Some(&root), &self.hidden);
        }
        self.adopt(root, projects);
        Ok(())
    }

    pub(crate) fn adopt(&mut self, root: PathBuf, projects: &mut [Project]) {
        for entry in projects
            .iter_mut()
            .filter(|entry| entry.workspace.is_none() && entry.cwd.parent() == Some(&root))
        {
            entry.workspace = Some(root.clone());
        }
        self.initialized.insert(root.clone());
        self.root = Some(root);
        self.refresh(projects);
    }

    pub(crate) fn refresh(&self, projects: &mut [Project]) -> bool {
        // Rename resolution takes priority over disappearance, even when the old name was reused.
        let mut changed = self.reconcile(projects);
        let Some(root) = self.available_root() else {
            return changed;
        };
        let mut missing = Vec::new();
        let mut registered = 0;
        for (index, entry) in projects.iter().enumerate() {
            if entry.detached
                || entry.archived
                || entry.workspace.as_deref() != Some(root)
                || entry.cwd.parent() != Some(root)
            {
                continue;
            }
            registered += 1;
            match std::fs::symlink_metadata(&entry.cwd) {
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => missing.push(index),
                // A replacement at the same path never inherits the original registration.
                Ok(meta)
                    if meta.is_dir()
                        && entry
                            .directory_id
                            .as_ref()
                            .zip(directory_id(&entry.cwd))
                            .is_some_and(|(old, current)| old != &current) =>
                {
                    missing.push(index)
                }
                _ => {}
            }
        }
        // Preserve registrations if a volume disappears during the scan or all folders go missing.
        if missing.is_empty()
            || (registered >= 2 && missing.len() == registered)
            || self.available_root().is_none()
            || std::fs::read_dir(root).is_err()
        {
            return changed;
        }
        for index in missing {
            projects[index].detached = true;
            changed = true;
        }
        changed
    }

    fn reconcile(&self, projects: &mut [Project]) -> bool {
        let Some(root) = self.available_root() else {
            return false;
        };
        let used: BTreeSet<_> = projects
            .iter()
            .filter(|p| !p.detached)
            .map(|p| p.cwd.clone())
            .collect();
        let mut candidates = None;
        let mut changed = false;
        for project in projects.iter_mut().filter(|p| {
            !p.detached && p.workspace.as_deref() == Some(root) && p.cwd.parent() == Some(root)
        }) {
            if project.directory_id.is_none() && available(&project.cwd) {
                project.directory_id = directory_id(&project.cwd);
                changed |= project.directory_id.is_some();
            }
            let Some(key) = &project.directory_id else {
                continue;
            };
            if project.available() {
                continue;
            }
            let paths = candidates.get_or_insert_with(|| {
                workspace_project_names(root)
                    .into_iter()
                    .map(|name| root.join(name))
                    .filter(|path| {
                        !used.contains(path) && !self.hidden.contains(path) && available(path)
                    })
                    .filter_map(|path| directory_id(&path).map(|id| (id, path)))
                    .collect::<Vec<_>>()
            });
            let mut matching = paths.iter().filter(|(id, _)| id == key);
            let Some((_, path)) = matching.next() else {
                continue;
            };
            if matching.next().is_some() {
                continue;
            }
            let Some(next_name) = path.file_name().and_then(|v| v.to_str()) else {
                continue;
            };
            project.previous_cwds.retain(|previous| previous != path);
            project
                .previous_cwds
                .push(std::mem::replace(&mut project.cwd, path.clone()));
            project.name = next_name.to_owned();
            project.note_revision = project.note_revision.wrapping_add(1);
            changed = true;
        }
        changed
    }

    #[cfg(test)]
    pub(crate) fn import_hidden(&mut self, paths: BTreeSet<PathBuf>) {
        self.hidden.extend(
            paths
                .into_iter()
                .filter(|path| path.is_absolute())
                .map(|path| path.canonicalize().unwrap_or(path)),
        );
    }

    pub(crate) fn hide_registered_paths(&mut self, paths: &BTreeSet<PathBuf>) {
        self.hidden.extend(paths.iter().cloned());
    }

    pub(crate) fn pending(
        &self,
        projects: &[Project],
        manual: &BTreeSet<PathBuf>,
    ) -> Vec<PendingProject> {
        let root = self.available_root();
        let now = std::time::SystemTime::now();
        let discovered = root.into_iter().flat_map(|root| {
            workspace_project_names(root)
                .into_iter()
                .map(|name| root.join(name))
                .filter(|path| !self.hidden.contains(path) && available(path))
        });
        let mut seen = BTreeSet::new();
        manual
            .iter()
            .cloned()
            .filter(|path| Some(path.as_path()) != root && available(path))
            .chain(discovered)
            .filter(|path| {
                !projects
                    .iter()
                    .any(|entry| (self.visible(entry) || entry.archived) && entry.cwd == *path)
                    && seen.insert(path.clone())
            })
            .filter_map(|cwd| {
                let name = cwd.file_name()?.to_string_lossy().into_owned();
                let picked = manual.contains(&cwd);
                let ignored = !picked && self.dismissed.contains(&cwd);
                Some(PendingProject {
                    ignored,
                    settling: !picked
                        && !ignored
                        && !filo_agent_lib::workspace_project_settled(&cwd, now),
                    added: cwd.parent() != root,
                    name,
                    cwd,
                })
            })
            .collect()
    }

    pub(crate) fn apply(
        &mut self,
        action: ProjectAction,
        paths: &[PathBuf],
        projects: &mut Vec<Project>,
        manual: &BTreeSet<PathBuf>,
    ) -> Result<(), String> {
        let pending = self
            .pending(projects, manual)
            .into_iter()
            .map(|project| project.cwd)
            .collect::<BTreeSet<_>>();
        let root = self.available_root().map(Path::to_owned);
        for path in paths {
            if !pending.contains(path) {
                return Err("待登记目录不存在或已经变化，请刷新后重试。".into());
            }
            match action {
                ProjectAction::Register => {
                    let workspace = root
                        .as_ref()
                        .filter(|root| path.parent() == Some(root.as_path()))
                        .cloned();
                    if let Some(entry) = projects.iter_mut().find(|entry| {
                        entry.cwd == *path
                            && (!entry.detached
                                || entry.directory_id.is_some() && entry.available())
                    }) {
                        entry.detached = false;
                        entry.workspace = workspace;
                    } else {
                        let mut entry = Project::from_path(path)?;
                        if entry.cwd != *path {
                            return Err("项目目录已经变化，请重新选择。".into());
                        }
                        entry.workspace = workspace;
                        projects.push(entry);
                    }
                    self.hidden.remove(path);
                    self.dismissed.retain(|item| item != path);
                }
                ProjectAction::Ignore => self.dismiss(path),
            }
        }
        Ok(())
    }

    pub(crate) fn dismiss(&mut self, path: &Path) {
        self.dismissed.retain(|item| item != path);
        self.dismissed.push(path.to_owned());
        if self.dismissed.len() > 500 {
            self.dismissed.remove(0);
        }
    }
}

pub(crate) fn merge_registered(
    projects: &mut Vec<Project>,
    candidates: Vec<LegacyProject>,
    workspace: Option<&Path>,
    hidden: &BTreeSet<PathBuf>,
) -> (usize, usize) {
    let before = projects.len();
    let count = candidates.len();
    for candidate in candidates {
        if !candidate.path.is_absolute() || hidden.contains(&candidate.path) {
            continue;
        }
        let project = Project::from_path(&candidate.path).or_else(|error| {
            if candidate.archived || (workspace.is_some() && !candidate.path.exists()) {
                Project::new(candidate.path.clone())
            } else {
                Err(error)
            }
        });
        let Ok(mut project) = project else {
            continue;
        };
        if workspace
            .is_some_and(|root| project.cwd.parent() != Some(root) || project.cwd != candidate.path)
            || projects
                .iter()
                .any(|existing| !existing.detached && existing.cwd == project.cwd)
        {
            continue;
        }
        project.enabled = candidate.enabled;
        project.archived = candidate.archived;
        project.update_note(
            Some(&candidate.description),
            Some(&candidate.aliases),
            &candidate.source,
        );
        project.workspace = workspace.map(Path::to_owned);
        projects.push(project);
    }
    let imported = projects.len() - before;
    (imported, count - imported)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn projects_report_their_registration_time_or_else_their_folder_creation() {
        let data = tempfile::tempdir().unwrap();
        let before = millis(std::time::SystemTime::now());
        let project = Project::from_path(data.path()).unwrap();
        assert!(project.created >= before);
        assert_eq!(project.view()["created"], project.created);
        let mut saved = serde_json::to_value(&project).unwrap();
        assert_eq!(saved["created"], project.created);
        saved.as_object_mut().unwrap().remove("created");
        let older: Project = serde_json::from_value(saved).unwrap();
        assert_eq!(older.created, 0);
        let folder = millis(fs::metadata(data.path()).unwrap().created().unwrap());
        assert_eq!(older.created(), folder);
        assert_eq!(older.view()["created"], folder);
        assert!(
            serde_json::to_value(&older)
                .unwrap()
                .get("created")
                .is_none()
        );
    }

    #[test]
    fn renamed_folder_follows_identity_without_adopting_a_replacement_or_a_symlink() {
        let data = tempfile::tempdir().unwrap();
        let root = data.path().canonicalize().unwrap();
        let old = root.join("old");
        let new = root.join("new");
        fs::create_dir(&old).unwrap();
        fs::write(old.join("package.json"), r#"{"name":"sample"}"#).unwrap();
        let mut workspace = Workspace::default();
        let mut projects = vec![Project::from_path(&old).unwrap()];
        projects[0].update_note(Some("note"), Some(&["alias".into()]), "manual");
        let id = projects[0].id.clone();
        workspace.adopt(root.clone(), &mut projects);
        let saved = serde_json::to_vec(&projects).unwrap();
        fs::rename(&old, &new).unwrap();
        fs::create_dir(&old).unwrap();
        fs::copy(new.join("package.json"), old.join("package.json")).unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(&new, root.join("alias")).unwrap();
        let mut restored: Vec<Project> = serde_json::from_slice(&saved).unwrap();
        assert!(!restored[0].available());
        assert!(workspace.reconcile(&mut restored));
        let project = &restored[0];
        assert_eq!(project.cwd, new);
        assert_eq!(project.id, id);
        assert_eq!(project.name, "new");
        assert_eq!(project.previous_cwds, [old.clone()]);
        assert_eq!(project.description, "note");
        assert_eq!(project.aliases, ["alias"]);
        assert!(project.available());
        assert!(!workspace.reconcile(&mut restored));
        let pending = workspace.pending(&restored, &BTreeSet::new());
        assert_eq!(pending.len(), 1);
        assert_eq!(pending[0].cwd, old);
        fs::rename(&new, root.join(".hidden")).unwrap();
        assert!(!workspace.reconcile(&mut restored));
        assert!(!restored[0].available());
        assert_eq!(restored[0].cwd, new);
    }

    #[test]
    fn workspace_selection_seeds_read_only_then_keeps_notes_and_suggestions_per_root() {
        let data = tempfile::tempdir().unwrap();
        let data = data.path().canonicalize().unwrap();
        let first = data.join("first");
        let second = data.join("second");
        let known = first.join("known");
        let new = first.join("new project");
        let external = data.join("outside");
        for path in [&first.join(".filo"), &known, &new, &external, &second] {
            fs::create_dir_all(path).unwrap();
        }
        let registry = first.join(".filo/workspace.json");
        let source = br#"{"projects":{"known":{"description":"Legacy note","aliases":["first"],"source":"generated","enabled":false}}}"#;
        fs::write(&registry, source).unwrap();
        let mut workspace = Workspace::default();
        let mut projects = vec![Project::from_path(&external).unwrap()];
        workspace.choose(&first, &mut projects).unwrap();
        let entry = projects
            .iter_mut()
            .find(|entry| entry.cwd == known)
            .unwrap();
        assert!(!entry.enabled);
        assert_eq!(entry.aliases, ["first"]);
        assert_eq!(entry.description, "Legacy note");
        assert_eq!(entry.view()["source"], "generated");
        let original_id = entry.id.clone();
        entry.update_note(Some("Edited note"), None, "manual");
        let manual = BTreeSet::new();
        let pending = workspace.pending(&projects, &manual);
        assert_eq!(pending.len(), 1);
        assert_eq!(pending[0].cwd, new);
        workspace
            .apply(
                ProjectAction::Ignore,
                std::slice::from_ref(&new),
                &mut projects,
                &manual,
            )
            .unwrap();
        assert!(workspace.pending(&projects, &manual)[0].ignored);
        workspace.choose(&second, &mut projects).unwrap();
        assert_eq!(
            projects
                .iter()
                .filter(|entry| workspace.visible(entry))
                .count(),
            1
        );
        workspace.choose(&first, &mut projects).unwrap();
        assert!(workspace.pending(&projects, &manual)[0].ignored);
        workspace
            .apply(
                ProjectAction::Register,
                std::slice::from_ref(&new),
                &mut projects,
                &manual,
            )
            .unwrap();
        assert!(workspace.pending(&projects, &manual).is_empty());
        assert_eq!(
            projects
                .iter()
                .find(|entry| entry.id == original_id)
                .unwrap()
                .description,
            "Edited note"
        );
        assert_eq!(fs::read(&registry).unwrap(), source);
    }

    #[test]
    fn manual_registration_of_the_same_folder_recovers_only_its_own_notes() {
        let data = tempfile::tempdir().unwrap();
        let base = data.path().canonicalize().unwrap();
        let root = base.join("workspace");
        let path = root.join("project");
        let spare = base.join("saved");
        fs::create_dir_all(&path).unwrap();
        let mut workspace = Workspace::default();
        let mut projects = vec![Project::from_path(&path).unwrap()];
        let id = projects[0].id.clone();
        projects[0].update_note(Some("remember this"), None, "manual");
        workspace.adopt(root, &mut projects);
        fs::rename(&path, &spare).unwrap();
        assert!(workspace.refresh(&mut projects));
        assert!(!workspace.visible(&projects[0]));
        fs::rename(&spare, &path).unwrap();
        assert!(!workspace.refresh(&mut projects));
        assert_eq!(workspace.pending(&projects, &BTreeSet::new()).len(), 1);
        workspace
            .apply(
                ProjectAction::Register,
                &[path],
                &mut projects,
                &BTreeSet::new(),
            )
            .unwrap();
        assert_eq!(projects.len(), 1);
        assert!(workspace.visible(&projects[0]));
        assert_eq!(projects[0].id, id);
        assert_eq!(projects[0].description, "remember this");
    }

    #[test]
    fn an_external_folder_requires_selection_and_remains_visible_after_workspace_switch() {
        let data = tempfile::tempdir().unwrap();
        let data = data.path().canonicalize().unwrap();
        let manual_path = data.join("external");
        let root = data.join("workspace");
        fs::create_dir(&manual_path).unwrap();
        fs::create_dir(&root).unwrap();
        let mut workspace = Workspace::default();
        let mut projects = Vec::new();
        let dirs = std::slice::from_ref(&manual_path);
        assert!(
            workspace
                .apply(
                    ProjectAction::Register,
                    dirs,
                    &mut projects,
                    &BTreeSet::new()
                )
                .is_err()
        );
        assert!(projects.is_empty());
        let confirmed = BTreeSet::from([manual_path.clone()]);
        assert!(workspace.pending(&projects, &confirmed)[0].added);
        workspace
            .apply(ProjectAction::Register, dirs, &mut projects, &confirmed)
            .unwrap();
        workspace.choose(&root, &mut projects).unwrap();
        assert_eq!(projects[0].cwd, manual_path);
        assert!(workspace.visible(&projects[0]));
    }
}
