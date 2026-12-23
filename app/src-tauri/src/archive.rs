// Desktop archive metadata. Projects and pi session files stay in their original locations.
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs, io,
    path::{Path, PathBuf},
};
use tauri::{AppHandle, Manager};

#[derive(Default, Deserialize, Serialize)]
pub(crate) struct Archive {
    pub projects: BTreeSet<String>,
    pub sessions: BTreeMap<PathBuf, SessionLabel>,
}

#[derive(Deserialize, Serialize)]
pub(crate) struct SessionLabel {
    cwd: String,
    name: String,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub(crate) enum Target {
    Project {
        path: String,
    },
    Session {
        path: PathBuf,
        cwd: String,
        name: String,
    },
}

pub(crate) fn path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app
        .path()
        .app_config_dir()
        .map_err(|_| "无法定位归档目录。")?
        .join("archive.json"))
}

impl Archive {
    pub fn read(path: &Path) -> Result<Self, String> {
        match fs::read(path) {
            Ok(bytes) => serde_json::from_slice(&bytes).map_err(|_| "归档索引格式无效。".into()),
            Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(Self::default()),
            Err(_) => Err("无法读取归档索引。".into()),
        }
    }
    fn update(path: &Path, target: Target, archived: bool) -> Result<Self, String> {
        let _lock = Self::lock(path)?;
        let mut index = Self::read(path)?;
        match target {
            Target::Project { path } => {
                if archived {
                    index.projects.insert(path);
                } else {
                    index.projects.remove(&path);
                }
            }
            Target::Session { path, cwd, name } => {
                if archived {
                    index.sessions.insert(path, SessionLabel { cwd, name });
                } else {
                    index.sessions.remove(&path);
                }
            }
        }
        index.save(path)?;
        Ok(index)
    }
    fn save(&self, path: &Path) -> Result<(), String> {
        let bytes = serde_json::to_vec(self).map_err(|_| "无法编码归档索引。")?;
        super::credentials::write_private(path, &bytes).map_err(|_| "无法保存归档设置。".into())
    }
    fn lock(path: &Path) -> Result<fs::File, String> {
        fs::create_dir_all(path.parent().ok_or("无法定位归档目录。")?)
            .map_err(|_| "无法创建归档目录。")?;
        let lock = fs::OpenOptions::new()
            .create(true)
            .truncate(false)
            .read(true)
            .write(true)
            .open(path.with_extension("lock"))
            .map_err(|_| "无法打开归档索引锁。")?;
        lock.lock().map_err(|_| "无法锁定归档索引。")?;
        Ok(lock)
    }
    /// Delete archived items: their session files go to the trash, then they leave
    /// the index. Only archived items qualify; a project's folder is never touched.
    fn delete(
        path: &Path,
        targets: Vec<Target>,
        project_files: impl Fn(&str) -> Vec<PathBuf>,
        trash: impl FnOnce(&[PathBuf], &[String]) -> Result<(), String>,
    ) -> Result<Self, String> {
        let _lock = Self::lock(path)?;
        let mut index = Self::read(path)?;
        let mut files = BTreeSet::new();
        let mut projects = Vec::new();
        let mut sessions = Vec::new();
        for target in targets {
            match target {
                Target::Project { path } if index.projects.contains(&path) => {
                    files.extend(project_files(&path));
                    files.extend(
                        index
                            .sessions
                            .iter()
                            .filter(|(_, s)| s.cwd == path)
                            .map(|(p, _)| p.clone()),
                    );
                    projects.push(path);
                }
                Target::Session { path, .. } if index.sessions.contains_key(&path) => {
                    files.insert(path.clone());
                    sessions.push(path);
                }
                _ => {}
            }
        }
        let files: Vec<PathBuf> = files.into_iter().filter(|f| f.is_file()).collect();
        trash(&files, &projects)?;
        for p in &projects {
            index.projects.remove(p);
            index.sessions.retain(|_, s| &s.cwd != p);
        }
        for p in &sessions {
            index.sessions.remove(p);
        }
        index.save(path)?;
        Ok(index)
    }
}

#[tauri::command]
pub(crate) fn list_archive(app: AppHandle) -> Result<Archive, String> {
    Archive::read(&path(&app)?)
}

#[tauri::command]
pub(crate) async fn set_archived(
    app: AppHandle,
    target: Target,
    archived: bool,
) -> Result<Archive, String> {
    let path = path(&app)?;
    tauri::async_runtime::spawn_blocking(move || Archive::update(&path, target, archived))
        .await
        .map_err(|_| "归档操作中断。")?
}

#[tauri::command]
pub(crate) async fn delete_archived(
    app: AppHandle,
    targets: Vec<Target>,
) -> Result<Archive, String> {
    let path = path(&app)?;
    let root = super::sessions::root();
    tauri::async_runtime::spawn_blocking(move || {
        Archive::delete(
            &path,
            targets,
            super::sessions::project_files,
            |files, projects| {
                // Only pi's own session files, never anything else a stale index might name.
                if !files.is_empty() {
                    let root = root.canonicalize().map_err(|_| "无法定位会话目录。")?;
                    let ok = files.iter().all(|f| {
                        f.extension().is_some_and(|e| e == "jsonl")
                            && f.canonicalize().is_ok_and(|c| c.starts_with(&root))
                    });
                    if !ok {
                        return Err("只能删除 pi 会话目录中的会话文件。".into());
                    }
                    super::workspace::move_to_trash(files)?;
                }
                // Keep the archive entry effective until the persistent discovery exclusion succeeds.
                super::hub::ignore_deleted_projects(&app, projects)
            },
        )
    })
    .await
    .map_err(|_| "删除操作中断。")?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn restoring_a_project_preserves_individual_archives_and_original_files() {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        fs::create_dir(&dir).unwrap();
        let path = dir.join("archive.json");
        let file = dir.join("example.jsonl");
        fs::write(&file, b"original conversation").unwrap();
        let cwd = dir.to_str().unwrap();
        let session = || Target::Session {
            path: file.clone(),
            cwd: cwd.into(),
            name: "Example".into(),
        };
        let project = || Target::Project { path: cwd.into() };
        for _ in 0..2 {
            Archive::update(&path, session(), true).unwrap();
            Archive::update(&path, project(), true).unwrap();
        }
        Archive::update(&path, project(), false).unwrap();
        let saved = Archive::read(&path).unwrap();
        assert!(!saved.projects.contains(cwd));
        assert_eq!(saved.sessions[&file].name, "Example");
        Archive::update(&path, session(), false).unwrap();
        assert!(Archive::read(&path).unwrap().sessions.is_empty());
        assert_eq!(fs::read(&file).unwrap(), b"original conversation");
        fs::write(&path, b"damaged index").unwrap();
        assert!(Archive::update(&path, project(), true).is_err());
        assert_eq!(fs::read(&path).unwrap(), b"damaged index");
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn deleting_trashes_only_archived_items() {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        fs::create_dir(&dir).unwrap();
        let path = dir.join("archive.json");
        let file = |n: &str| {
            let f = dir.join(n);
            fs::write(&f, b"x").unwrap();
            f
        };
        let (one, kept, p1, p2, other) = (
            file("one.jsonl"),
            file("kept.jsonl"),
            file("p1.jsonl"),
            file("p2.jsonl"),
            file("other.jsonl"),
        );
        let session = |f: &PathBuf, cwd: &str| Target::Session {
            path: f.clone(),
            cwd: cwd.into(),
            name: "n".into(),
        };
        Archive::update(&path, session(&one, "/a"), true).unwrap();
        Archive::update(&path, session(&kept, "/a"), true).unwrap();
        Archive::update(&path, session(&p2, "/proj"), true).unwrap();
        Archive::update(
            &path,
            Target::Project {
                path: "/proj".into(),
            },
            true,
        )
        .unwrap();
        let trashed = std::cell::RefCell::new(Vec::new());
        let index = Archive::delete(
            &path,
            vec![
                session(&one, "/a"),
                session(&other, "/a"),
                Target::Project {
                    path: "/proj".into(),
                },
                Target::Project {
                    path: "/live".into(),
                },
            ],
            |cwd| {
                if cwd == "/proj" {
                    vec![p1.clone(), p2.clone()]
                } else {
                    vec![other.clone()]
                }
            },
            |files, projects| {
                assert_eq!(projects, ["/proj"]);
                assert!(Archive::read(&path).unwrap().projects.contains("/proj"));
                trashed.borrow_mut().extend_from_slice(files);
                Ok(())
            },
        )
        .unwrap();
        let mut got = trashed.into_inner();
        got.sort();
        let mut want = vec![one.clone(), p1.clone(), p2.clone()];
        want.sort();
        assert_eq!(got, want); // not the unarchived session, nor the unarchived project's files
        assert!(index.projects.is_empty());
        assert_eq!(index.sessions.keys().collect::<Vec<_>>(), vec![&kept]);
        assert_eq!(Archive::read(&path).unwrap().sessions.len(), 1);
        // A failed trash leaves the index as it was.
        assert!(
            Archive::delete(
                &path,
                vec![session(&kept, "/a")],
                |_| vec![],
                |_, _| Err("no".into())
            )
            .is_err()
        );
        assert_eq!(Archive::read(&path).unwrap().sessions.len(), 1);
        fs::remove_dir_all(dir).unwrap();
    }
}
