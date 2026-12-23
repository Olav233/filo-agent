// The skills and MCP servers a project lead can use, so the user can name them in the hub (中控).
//
// The hub itself runs pi without skills or MCP. When the user picks one in the hub's composer,
// the card carries the name and the project lead, a normal pi in the project, loads it. This
// listing follows pi's own discovery (docs/skills.md, docs/mcp.md) closely enough to offer and
// check names; the lead's `get_commands` at startup is the final word on which skills loaded.
//
// - Skills: ~/.pi/agent/skills and ~/.agents/skills (user); <project>/.pi/skills and
//   .agents/skills in the project and its ancestors up to the repository root (project).
//   A folder with SKILL.md is one skill; otherwise subfolders are searched, and top-level .md
//   files with a description count too. A skill needs a description; its name comes from the
//   frontmatter or the folder.
// - MCP: ~/.pi/agent/mcp.json, then <project>/.pi/mcp.json, whose entries replace user ones of
//   the same name (an entry without command, url or type only overrides `enabled`).
// Project skills and servers load only in a trusted project.
//
// Skills from Codex (~/.codex/skills) and Claude Code (~/.claude/skills) are linked into a folder
// of Filo's own (sync_linked_skills), which project processes load with `pi --skill <dir>`. A
// skill is linked once: names pi already loads from the user folders, and folders already linked
// under another name (the same skill symlinked into several tools), are left out; Codex wins over
// Claude Code on a name clash. Only symlinks in that folder are ever removed. Which tools to take
// skills from is a setting (<app config>/linked-skills.json); both are on until the user turns one off.
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use tauri::{AppHandle, Manager};

#[cfg(feature = "desktop-preview")]
mod preview;
#[cfg(feature = "desktop-preview")]
pub use preview::{McpExposure, McpPreference, McpPreferences, PreviewCapabilities};

/// Several processes start at once (a lead and its workers): link one at a time.
static SYNC: Mutex<()> = Mutex::new(());

/// Which tools' skills to link: tool id ("codex", "claude") → on. Missing ids are on.
#[derive(Clone, Serialize, Deserialize, Debug, Default)]
struct SourceSettings(BTreeMap<String, bool>);

impl SourceSettings {
    fn enabled(&self) -> Vec<&'static str> {
        SOURCES
            .iter()
            .map(|(id, _, _)| *id)
            .filter(|id| self.0.get(*id).copied().unwrap_or(true))
            .collect()
    }
}

fn settings_path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app
        .path()
        .app_config_dir()
        .map_err(|e| format!("无法定位配置目录：{e}"))?
        .join("linked-skills.json"))
}

fn read_settings(app: &AppHandle) -> SourceSettings {
    settings_path(app)
        .ok()
        .and_then(|p| fs::read(p).ok())
        .and_then(|b| serde_json::from_slice(&b).ok())
        .unwrap_or_default()
}

fn linked_dir(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app
        .path()
        .app_data_dir()
        .map_err(|e| format!("无法定位技能链接目录：{e}"))?
        .join("linked-skills"))
}

fn sync_app(app: &AppHandle) -> Result<(PathBuf, BTreeMap<&'static str, usize>), String> {
    let dir = linked_dir(app)?;
    let _guard = SYNC.lock().unwrap_or_else(|e| e.into_inner());
    let counts = sync_linked_skills(
        &dir,
        &crate::credentials::agent_dir(),
        &crate::home(),
        &read_settings(app).enabled(),
    )?;
    Ok((dir, counts))
}

/// Filo's folder of linked skills, refreshed: every project process loads it with `--skill`.
pub(crate) fn linked_skills(app: &AppHandle) -> Result<PathBuf, String> {
    sync_app(app).map(|(dir, _)| dir)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LinkedSource {
    id: &'static str,
    name: &'static str,
    dir: String,
    exists: bool,
    enabled: bool,
    /// Skills linked from it now.
    linked: usize,
}

fn source_list(app: &AppHandle) -> Result<Vec<LinkedSource>, String> {
    let (_, counts) = sync_app(app)?;
    let enabled = read_settings(app).enabled();
    let home = crate::home();
    Ok(SOURCES
        .iter()
        .map(|(id, name, rel)| {
            let dir = home.join(rel);
            LinkedSource {
                id,
                name,
                exists: dir.is_dir(),
                dir: dir.to_string_lossy().into_owned(),
                enabled: enabled.contains(id),
                linked: counts.get(id).copied().unwrap_or(0),
            }
        })
        .collect())
}

/// The tools Filo can take skills from, whether each is on and how many skills it adds.
#[tauri::command]
pub(crate) async fn linked_skill_sources(app: AppHandle) -> Result<Vec<LinkedSource>, String> {
    tauri::async_runtime::spawn_blocking(move || source_list(&app))
        .await
        .map_err(|e| e.to_string())?
}

/// Turn one tool's skills on or off; the links change at once, sessions load them when they start.
#[tauri::command]
pub(crate) async fn set_linked_skill_source(
    app: AppHandle,
    id: String,
    enabled: bool,
) -> Result<Vec<LinkedSource>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        if !SOURCES.iter().any(|(s, _, _)| *s == id) {
            return Err(format!("未知的技能来源：{id}"));
        }
        let mut settings = read_settings(&app);
        settings.0.insert(id, enabled);
        let path = settings_path(&app)?;
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        fs::write(
            &path,
            serde_json::to_vec_pretty(&settings).map_err(|e| e.to_string())?,
        )
        .map_err(|e| format!("无法保存技能来源设置：{e}"))?;
        source_list(&app)
    })
    .await
    .map_err(|e| e.to_string())?
}

const MAX_DEPTH: usize = 6;
const DESCRIPTION_CHARS: usize = 200;

#[derive(Clone, Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Skill {
    pub name: String,
    pub description: String,
    pub path: String,
    /// "user" or "project".
    pub scope: &'static str,
    /// Where a linked skill comes from: "codex" or "claude"; empty for pi's own folders.
    #[serde(skip_serializing_if = "str::is_empty")]
    pub origin: &'static str,
}

#[derive(Clone, Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct McpServer {
    pub name: String,
    pub description: String,
    pub enabled: bool,
    /// "user" or "project" (a project entry or override).
    pub scope: &'static str,
}

#[derive(Clone, Serialize, Debug, Default, PartialEq)]
pub(crate) struct Capabilities {
    pub skills: Vec<Skill>,
    pub mcp: Vec<McpServer>,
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

fn unquote(s: &str) -> String {
    let s = s.trim();
    let quoted = s.len() >= 2
        && ((s.starts_with('"') && s.ends_with('"')) || (s.starts_with('\'') && s.ends_with('\'')));
    if quoted {
        s[1..s.len() - 1].to_string()
    } else {
        s.to_string()
    }
}

/// `name` and `description` from a YAML frontmatter block: plain, quoted, folded (>) or literal (|),
/// with indented continuation lines.
pub(crate) fn frontmatter(text: &str) -> Option<BTreeMap<String, String>> {
    frontmatter_body(text).map(|(fields, _)| fields)
}

fn frontmatter_body(text: &str) -> Option<(BTreeMap<String, String>, &str)> {
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    let mut lines = text.split_inclusive('\n');
    let first = lines.next()?;
    if first.trim_end() != "---" {
        return None;
    }
    let mut offset = first.len();
    let mut out = BTreeMap::new();
    let mut current: Option<(String, Vec<String>, bool)> = None; // key, parts, block scalar
    let finish = |c: Option<(String, Vec<String>, bool)>, out: &mut BTreeMap<String, String>| {
        if let Some((key, parts, _)) = c {
            let value = parts
                .iter()
                .map(|p| p.trim())
                .filter(|p| !p.is_empty())
                .collect::<Vec<_>>()
                .join(" ");
            out.insert(key, unquote(&value));
        }
    };
    for line in lines {
        offset += line.len();
        let line = line.trim_end_matches(['\r', '\n']);
        if line.trim_end() == "---" {
            finish(current.take(), &mut out);
            return Some((out, &text[offset..]));
        }
        let indented = line.starts_with(' ') || line.starts_with('\t');
        if indented || line.trim().is_empty() {
            if let Some((_, parts, _)) = current.as_mut() {
                parts.push(line.to_string());
            }
            continue;
        }
        finish(current.take(), &mut out);
        if let Some((key, value)) = line.split_once(':') {
            let value = value.trim();
            let block = value.starts_with('>') || value.starts_with('|');
            current = Some((
                key.trim().to_string(),
                if block {
                    Vec::new()
                } else {
                    vec![value.to_string()]
                },
                block,
            ));
        }
    }
    None
}

fn load_skill(file: &Path, scope: &'static str) -> Option<Skill> {
    let fm = frontmatter(&read_head(file, 16 * 1024)?)?;
    let description = fm
        .get("description")
        .map(|d| d.trim().to_string())
        .filter(|d| !d.is_empty())?;
    let dir_name = file.parent()?.file_name()?.to_string_lossy().into_owned();
    let name = fm
        .get("name")
        .map(|n| n.trim().to_string())
        .filter(|n| !n.is_empty())
        .unwrap_or(dir_name);
    let description = if description.chars().count() > DESCRIPTION_CHARS {
        description
            .chars()
            .take(DESCRIPTION_CHARS)
            .collect::<String>()
            + "…"
    } else {
        description
    };
    Some(Skill {
        name,
        description,
        path: file.to_string_lossy().into_owned(),
        scope,
        origin: "",
    })
}

fn scan_skills(
    dir: &Path,
    root_files: bool,
    scope: &'static str,
    depth: usize,
    out: &mut Vec<Skill>,
) {
    if depth > MAX_DEPTH || !dir.is_dir() {
        return;
    }
    let declared = dir.join("SKILL.md");
    if declared.is_file() {
        if let Some(s) = load_skill(&declared, scope) {
            out.push(s);
        }
        return;
    }
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    let mut entries: Vec<PathBuf> = entries.filter_map(|e| e.ok()).map(|e| e.path()).collect();
    entries.sort();
    for path in entries {
        let name = path
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_default();
        if name.starts_with('.') || name == "node_modules" {
            continue;
        }
        // metadata() follows symlinks, as pi does.
        let Ok(meta) = fs::metadata(&path) else {
            continue;
        };
        if meta.is_dir() {
            scan_skills(&path, false, scope, depth + 1, out);
        } else if root_files && meta.is_file() && name.ends_with(".md") {
            if let Some(s) = load_skill(&path, scope) {
                out.push(s);
            }
        }
    }
}

fn add_skills(dir: &Path, scope: &'static str, out: &mut Vec<Skill>) {
    let mut found = Vec::new();
    scan_skills(dir, true, scope, 0, &mut found);
    for s in found {
        // The first skill of a name wins; pi reports the others as collisions.
        if !out.iter().any(|o| o.name == s.name) {
            out.push(s);
        }
    }
}

/// `.agents/skills` folders pi finds for a project: the project and its ancestors, up to the
/// repository root when there is one. The home folder's is a user folder, not a project one.
fn agents_skill_dirs(project: &Path, home: &Path) -> Vec<PathBuf> {
    let mut out = Vec::new();
    let mut dir = Some(project);
    while let Some(d) = dir {
        if d != home {
            out.push(d.join(".agents/skills"));
        }
        if d.join(".git").exists() {
            break;
        }
        dir = d.parent();
    }
    out
}

fn read_mcp(file: &Path, scope: &'static str, servers: &mut Vec<McpServer>) {
    let Some(map) = fs::read(file)
        .ok()
        .and_then(|b| serde_json::from_slice::<Value>(&b).ok())
        .and_then(|v| v.get("mcpServers").and_then(Value::as_object).cloned())
    else {
        return;
    };
    for (name, entry) in map {
        let enabled = entry.get("enabled").and_then(Value::as_bool);
        let description = entry
            .get("description")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_string();
        let defines = ["command", "url", "type"]
            .iter()
            .any(|k| entry.get(k).is_some());
        if let Some(existing) = servers.iter_mut().find(|s| s.name == name) {
            if !defines {
                // An override: keeps the user server, changes whether it is on.
                if let Some(e) = enabled {
                    existing.enabled = e;
                }
                existing.scope = scope;
                continue;
            }
            *existing = McpServer {
                name,
                description,
                enabled: enabled.unwrap_or(true),
                scope,
            };
        } else if defines {
            servers.push(McpServer {
                name,
                description,
                enabled: enabled.unwrap_or(true),
                scope,
            });
        }
    }
}

/// The tools Filo can take skills from, in order of preference: id, name, folder under home.
const SOURCES: [(&str, &str, &str); 2] = [
    ("codex", "Codex", ".codex/skills"),
    ("claude", "Claude Code", ".claude/skills"),
];

fn origin_of(target: &Path, home: &Path) -> &'static str {
    SOURCES
        .iter()
        .find(|(_, _, rel)| target.starts_with(home.join(rel)))
        .map(|(id, _, _)| *id)
        .unwrap_or("")
}

#[cfg(windows)]
use junction::create as link_skill;
#[cfg(unix)]
use std::os::unix::fs::symlink as link_skill;

fn skill_target(path: &Path) -> std::io::Result<PathBuf> {
    #[cfg(windows)]
    if let Ok(target) = junction::get_target(path) {
        return Ok(target);
    }
    fs::read_link(path)
}

/// Link the skills of the `enabled` tools into `linked` (one symlink per skill, named after it) and
/// drop links that are no longer wanted. Returns how many skills each tool adds.
pub(crate) fn sync_linked_skills(
    linked: &Path,
    agent_dir: &Path,
    home: &Path,
    enabled: &[&str],
) -> Result<BTreeMap<&'static str, usize>, String> {
    let mut taken = Vec::new();
    add_skills(&agent_dir.join("skills"), "user", &mut taken);
    add_skills(&home.join(".agents/skills"), "user", &mut taken);
    let (chosen, counts) = linked_candidates(&taken, home, enabled);
    let wanted: Vec<_> = chosen
        .into_iter()
        .filter_map(|s| {
            let target = Path::new(&s.path).parent()?.to_owned();
            Some((s.name, target))
        })
        .collect();
    fs::create_dir_all(linked).map_err(|e| format!("无法创建技能链接目录：{e}"))?;
    for entry in fs::read_dir(linked).map_err(|e| e.to_string())?.flatten() {
        let path = entry.path();
        let Ok(target) = skill_target(&path) else {
            continue;
        }; // not a symlink: leave it alone
        let name = entry.file_name().to_string_lossy().into_owned();
        if !wanted.iter().any(|(n, t)| *n == name && *t == target) {
            #[cfg(windows)]
            fs::remove_dir(&path).map_err(|e| format!("无法移除技能链接 {name}：{e}"))?;
            #[cfg(not(windows))]
            fs::remove_file(&path).ok();
        }
    }
    for (name, target) in &wanted {
        let link = linked.join(name);
        if fs::symlink_metadata(&link).is_ok() {
            continue;
        }
        link_skill(target, &link).map_err(|e| format!("无法链接技能 {name}：{e}"))?;
    }
    Ok(counts)
}

fn linked_candidates(
    taken: &[Skill],
    home: &Path,
    enabled: &[&str],
) -> (Vec<Skill>, BTreeMap<&'static str, usize>) {
    let mut names: Vec<String> = taken.iter().map(|s| s.name.clone()).collect();
    let mut real: Vec<PathBuf> = taken
        .iter()
        .filter_map(|s| Path::new(&s.path).parent()?.canonicalize().ok())
        .collect();
    let mut wanted = Vec::new();
    let mut counts = BTreeMap::new();
    for (id, _, rel) in SOURCES.iter().filter(|(id, _, _)| enabled.contains(id)) {
        let mut found = Vec::new();
        scan_skills(&home.join(rel), false, "user", 0, &mut found);
        for mut s in found {
            let Some(skill_dir) = Path::new(&s.path).parent().map(Path::to_path_buf) else {
                continue;
            };
            let Ok(r) = skill_dir.canonicalize() else {
                continue;
            };
            // A name pi uses as a folder name must be one path segment.
            let valid =
                !s.name.is_empty() && !s.name.starts_with('.') && !s.name.contains(['/', '\\']);
            if !valid || names.contains(&s.name) || real.contains(&r) {
                continue;
            }
            names.push(s.name.clone());
            real.push(r);
            s.origin = id;
            wanted.push(s);
            *counts.entry(*id).or_insert(0) += 1;
        }
    }
    (wanted, counts)
}

/// Skills and servers every project gets from the user's own folders, and the linked ones.
pub(crate) fn user_capabilities(
    agent_dir: &Path,
    home: &Path,
    linked: Option<&Path>,
) -> Capabilities {
    let mut skills = Vec::new();
    add_skills(&agent_dir.join("skills"), "user", &mut skills);
    add_skills(&home.join(".agents/skills"), "user", &mut skills);
    if let Some(linked) = linked {
        let before = skills.len();
        add_skills(linked, "user", &mut skills);
        for s in &mut skills[before..] {
            let link = Path::new(&s.path)
                .parent()
                .and_then(|d| skill_target(d).ok());
            s.origin = link.map(|t| origin_of(&t, home)).unwrap_or("");
        }
    }
    let mut mcp = Vec::new();
    read_mcp(&agent_dir.join("mcp.json"), "user", &mut mcp);
    Capabilities { skills, mcp }
}

/// What a project adds: its own skills (names the user level already has are left out) and
/// the MCP servers it ends up with, user ones included.
pub(crate) fn project_capabilities(
    project: &Path,
    user: &Capabilities,
    home: &Path,
) -> Capabilities {
    let mut all = user.skills.clone();
    add_skills(&project.join(".pi/skills"), "project", &mut all);
    for dir in agents_skill_dirs(project, home) {
        add_skills(&dir, "project", &mut all);
    }
    let skills = all.into_iter().filter(|s| s.scope == "project").collect();
    let mut mcp = user.mcp.clone();
    read_mcp(&project.join(".pi/mcp.json"), "project", &mut mcp);
    Capabilities { skills, mcp }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tempdir(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("filo-caps-{tag}-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&d).unwrap();
        d
    }
    fn write(path: &Path, text: &str) {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, text).unwrap();
    }

    #[test]
    fn reads_plain_quoted_and_folded_frontmatter() {
        let fm = frontmatter("---\nname: \"pdf-tools\"\ndescription: >\n  Read and\n  fill PDFs.\nother: x\n---\nbody").unwrap();
        assert_eq!(fm["name"], "pdf-tools");
        assert_eq!(fm["description"], "Read and fill PDFs.");
        assert!(frontmatter("no frontmatter").is_none());
    }

    #[test]
    fn finds_user_and_project_skills_and_servers() {
        let home = tempdir("home");
        let agent = home.join(".pi/agent");
        write(
            &agent.join("skills/pdf/SKILL.md"),
            "---\ndescription: PDFs\n---\n",
        );
        write(
            &agent.join("skills/pdf/nested/SKILL.md"),
            "---\nname: hidden\ndescription: inside a skill\n---\n",
        );
        write(
            &home.join(".agents/skills/group/docx/SKILL.md"),
            "---\nname: docx\ndescription: Word\n---\n",
        );
        write(
            &home.join(".agents/skills/nodesc/SKILL.md"),
            "---\nname: nodesc\n---\n",
        );
        write(
            &agent.join("mcp.json"),
            r#"{"mcpServers":{"docs":{"url":"https://x","description":"Docs"},"jira":{"command":"jira-mcp"}}}"#,
        );

        let user = user_capabilities(&agent, &home, None);
        let names: Vec<&str> = user.skills.iter().map(|s| s.name.as_str()).collect();
        assert_eq!(names, ["pdf", "docx"]);
        assert_eq!(user.mcp.len(), 2);

        let project = home.join("work/app");
        fs::create_dir_all(project.join(".git")).unwrap();
        write(
            &project.join(".pi/skills/deploy/SKILL.md"),
            "---\ndescription: Ship it\n---\n",
        );
        write(
            &project.join(".agents/skills/pdf/SKILL.md"),
            "---\ndescription: shadowed\n---\n",
        );
        write(
            &home.join("work/.agents/skills/outside/SKILL.md"),
            "---\ndescription: above the repo\n---\n",
        );
        write(
            &project.join(".pi/mcp.json"),
            r#"{"mcpServers":{"jira":{"enabled":false},"db":{"command":"db-mcp"}}}"#,
        );

        let caps = project_capabilities(&project, &user, &home);
        let names: Vec<&str> = caps.skills.iter().map(|s| s.name.as_str()).collect();
        assert_eq!(names, ["deploy"]);
        let jira = caps.mcp.iter().find(|s| s.name == "jira").unwrap();
        assert!(!jira.enabled);
        assert!(
            caps.mcp
                .iter()
                .any(|s| s.name == "db" && s.scope == "project")
        );
        assert!(
            caps.mcp
                .iter()
                .any(|s| s.name == "docs" && s.description == "Docs")
        );
        fs::remove_dir_all(&home).ok();
    }

    #[test]
    fn links_codex_and_claude_skills_once() {
        let home = tempdir("link");
        let agent = home.join(".pi/agent");
        write(
            &home.join(".agents/skills/docx/SKILL.md"),
            "---\ndescription: Word\n---\n",
        );
        write(
            &home.join("shared/pdf/SKILL.md"),
            "---\ndescription: PDFs\n---\n",
        );
        write(
            &home.join(".codex/skills/vue/SKILL.md"),
            "---\ndescription: Vue\n---\n",
        );
        write(
            &home.join(".codex/skills/docx/SKILL.md"),
            "---\ndescription: another Word\n---\n",
        );
        write(
            &home.join(".codex/skills/.system/hidden/SKILL.md"),
            "---\ndescription: system\n---\n",
        );
        write(
            &home.join(".claude/skills/vue/SKILL.md"),
            "---\ndescription: Claude's Vue\n---\n",
        );
        write(
            &home.join(".claude/skills/api/SKILL.md"),
            "---\ndescription: API\n---\n",
        );
        fs::create_dir_all(home.join(".codex/skills")).unwrap();
        link_skill(home.join("shared/pdf"), home.join(".codex/skills/pdf")).unwrap();
        link_skill(
            home.join("shared/pdf"),
            home.join(".claude/skills/pdf-copy"),
        )
        .unwrap();

        let linked = home.join("linked");
        fs::create_dir_all(&linked).unwrap();
        fs::create_dir_all(home.join("gone")).unwrap();
        link_skill(home.join("gone"), linked.join("stale")).unwrap();
        fs::remove_dir(home.join("gone")).unwrap();
        write(
            &linked.join("mine/SKILL.md"),
            "---\ndescription: kept\n---\n",
        );

        let both = ["codex", "claude"];
        let counts = sync_linked_skills(&linked, &agent, &home, &both).unwrap();
        assert_eq!((counts["codex"], counts["claude"]), (2, 1));
        let mut names: Vec<String> = fs::read_dir(&linked)
            .unwrap()
            .flatten()
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect();
        names.sort();
        assert_eq!(names, ["api", "mine", "pdf", "vue"]);
        assert_eq!(
            skill_target(&linked.join("vue")).unwrap(),
            home.join(".codex/skills/vue")
        );

        let user = user_capabilities(&agent, &home, Some(&linked));
        let vue = user.skills.iter().find(|s| s.name == "vue").unwrap();
        assert_eq!((vue.origin, vue.description.as_str()), ("codex", "Vue"));
        assert_eq!(
            user.skills.iter().find(|s| s.name == "api").unwrap().origin,
            "claude"
        );
        // Running again changes nothing.
        assert_eq!(
            sync_linked_skills(&linked, &agent, &home, &both).unwrap(),
            counts
        );
        // With Codex off its links go, and Claude Code's own copies take their place.
        let counts = sync_linked_skills(&linked, &agent, &home, &["claude"]).unwrap();
        assert_eq!((counts.get("codex"), counts["claude"]), (None, 3));
        assert_eq!(
            skill_target(&linked.join("vue")).unwrap(),
            home.join(".claude/skills/vue")
        );
        assert_eq!(
            skill_target(&linked.join("pdf-copy")).unwrap(),
            home.join(".claude/skills/pdf-copy")
        );
        assert!(fs::symlink_metadata(linked.join("pdf")).is_err());
        // Both off: only the user's own folder is left.
        assert!(
            sync_linked_skills(&linked, &agent, &home, &[])
                .unwrap()
                .is_empty()
        );
        let left: Vec<String> = fs::read_dir(&linked)
            .unwrap()
            .flatten()
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(left, ["mine"]);
        fs::remove_dir_all(&home).ok();
    }
}
