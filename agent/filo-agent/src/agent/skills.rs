use std::{
    collections::{BTreeMap, HashSet},
    fs,
    io::{self, Read},
    path::{Path, PathBuf},
};

use filo_protocol::requests::SkillEntry;
use serde::Deserialize;

#[derive(Clone, Default)]
pub(super) struct Skills {
    conforming: BTreeMap<String, Skill>,
    data_dir: PathBuf,
    frozen: Option<String>,
    roots: Vec<String>,
}

#[derive(Clone)]
struct Skill {
    path: PathBuf,
    description: String,
    model_visible: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "kebab-case")]
struct Metadata {
    #[serde(default)]
    name: String,
    description: String,
    #[serde(default)]
    disable_model_invocation: bool,
}

impl Skills {
    pub(super) fn load(directories: Vec<String>, data_dir: &Path) -> Self {
        let mut files = Vec::new();
        for name in &directories {
            collect(Path::new(name), &mut files);
        }
        let conforming = files
            .into_iter()
            .filter_map(|path| {
                read_metadata(&path).ok().map(|metadata| {
                    (
                        metadata.name,
                        Skill {
                            path,
                            description: metadata.description,
                            model_visible: !metadata.disable_model_invocation,
                        },
                    )
                })
            })
            .collect();
        Self {
            conforming,
            data_dir: data_dir.into(),
            frozen: None,
            roots: directories,
        }
    }

    pub(super) fn paths(&self) -> Vec<PathBuf> {
        self.conforming
            .values()
            .map(|skill| skill.path.clone())
            .collect()
    }

    pub(super) fn prompt(&mut self, window: u64, replan: bool) -> Option<&str> {
        if replan && !self.roots.is_empty() {
            *self = Self::load(self.roots.clone(), &self.data_dir);
        }
        if self.conforming.is_empty() {
            return None;
        }
        if self.frozen.is_none() || replan {
            let budget = (window / 50).min(5000) as usize * 4;
            let mut text = String::from("Skill files can be read on demand:\n");
            let mut descriptions = Vec::new();
            let scores = filo_session::index::skill_scores(&self.data_dir).unwrap_or_default();
            for (name, skill) in self
                .conforming
                .iter()
                .filter(|(_, skill)| skill.model_visible)
            {
                text.push_str(&format!("{name}: {}\n", skill.path.display()));
                descriptions.push((
                    scores.get(&skill.path).copied().unwrap_or_default(),
                    name,
                    skill,
                ));
            }
            if !descriptions.is_empty() {
                descriptions.sort_by(|a, b| b.0.total_cmp(&a.0).then(a.1.cmp(b.1)));
                for (_, name, skill) in descriptions {
                    let line = format!("{name} — {}\n", skill.description);
                    if text.len() + line.len() <= budget {
                        text.push_str(&line);
                    }
                }
                self.frozen = Some(text);
            }
        }
        self.frozen.as_deref()
    }

    pub(super) fn record_read(&self, path: &Path) {
        if self.conforming.values().any(|skill| skill.path == path) {
            let _ = filo_session::index::record_skill_read(&self.data_dir, path);
        }
    }
}

pub(super) fn list(cwd: &Path) -> io::Result<Vec<SkillEntry>> {
    let cwd = cwd.canonicalize()?;
    let mut entries = Vec::new();
    let mut known = HashSet::new();
    for (subdir, source) in [(".agents/skills", "agents"), (".pi/skills", "pi")] {
        let mut files = Vec::new();
        collect(&cwd.join(subdir), &mut files);
        for path in files {
            if let Ok(metadata) = read_metadata(&path)
                && known.insert(metadata.name.clone())
            {
                entries.push(SkillEntry {
                    name: metadata.name,
                    path: path.to_string_lossy().into_owned(),
                    source: source.into(),
                });
            }
        }
    }
    entries.sort_by(|left, right| left.name.cmp(&right.name));
    Ok(entries)
}

fn collect(directory: &Path, files: &mut Vec<PathBuf>) {
    let Ok(root) = directory.canonicalize() else {
        return;
    };
    if root.extension().is_some_and(|name| name == "md") && root.is_file() {
        files.push(root);
        return;
    }
    let main = root.join("SKILL.md");
    if main.is_file() {
        if let Ok(path) = main.canonicalize() {
            files.push(path);
        }
        return;
    }
    let Ok(children) = fs::read_dir(root) else {
        return;
    };
    let mut found: Vec<_> = children
        .flatten()
        .filter_map(|entry| {
            let path = entry.path().join("SKILL.md").canonicalize().ok()?;
            path.is_file().then_some(path)
        })
        .collect();
    found.sort();
    files.extend(found);
}

fn read_metadata(path: &Path) -> io::Result<Metadata> {
    let mut contents = Vec::new();
    fs::File::open(path)?
        .take(64 * 1024)
        .read_to_end(&mut contents)?;
    let text = String::from_utf8_lossy(&contents);
    let mut lines = text.trim_start_matches('﻿').lines();
    if lines.next().map(str::trim) != Some("---") {
        return Err(io::Error::other("Missing skill metadata"));
    }
    let mut yaml = String::new();
    loop {
        let line = lines
            .next()
            .ok_or_else(|| io::Error::other("Unterminated skill metadata"))?;
        if line == "---" {
            break;
        }
        yaml.push_str(line);
        yaml.push('\n');
    }
    let mut metadata: Metadata = yaml_serde::from_str(&yaml).map_err(io::Error::other)?;
    if metadata.name.trim().is_empty() {
        metadata.name = path
            .parent()
            .and_then(Path::file_name)
            .and_then(|name| name.to_str())
            .unwrap_or("")
            .to_owned();
    }
    if metadata.name.is_empty()
        || metadata.description.trim().is_empty()
        || metadata.name.len() > 128
        || metadata.name.contains(|character: char| {
            character.is_whitespace() || character.is_control() || matches!(character, '/' | '\\')
        })
    {
        return Err(io::Error::other("Invalid skill metadata"));
    }
    Ok(metadata)
}
