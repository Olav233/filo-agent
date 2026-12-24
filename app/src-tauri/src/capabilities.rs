// Skills and MCP servers the user already has, offered in Filo without copying them.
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
// Skills from Codex (~/.codex/skills) and Claude Code (~/.claude/skills) come after those: a name
// or folder already found is left out, and Codex wins over Claude Code on a name clash.
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};

mod preview;
pub use preview::{McpExposure, McpPreference, McpPreferences, PreviewCapabilities};

/// Where pi keeps the user's skills, prompts, packages and MCP servers, which Filo also offers.
fn agent_dir() -> PathBuf {
    let home = crate::home();
    let dir = match std::env::var("PI_CODING_AGENT_DIR")
        .ok()
        .filter(|v| !v.is_empty())
    {
        Some(v) if v == "~" => home,
        Some(v) if v.starts_with("~/") => home.join(&v[2..]),
        Some(v) => PathBuf::from(v),
        None => home.join(".pi/agent"),
    };
    if dir.is_absolute() {
        dir
    } else {
        std::env::current_dir()
            .unwrap_or_else(|_| crate::home())
            .join(dir)
    }
}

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
        // metadata() follows symlinks.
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

/// `.agents/skills` folders of a project: the project and its ancestors, up to the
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

/// The tools Filo can take skills from, in order of preference: id, name, folder under home.
const SOURCES: [(&str, &str, &str); 2] = [
    ("codex", "Codex", ".codex/skills"),
    ("claude", "Claude Code", ".claude/skills"),
];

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
            // The name must be one path segment.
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
    fn takes_codex_and_claude_skills_once() {
        #[cfg(windows)]
        use junction::create as link;
        #[cfg(unix)]
        use std::os::unix::fs::symlink as link;
        let home = tempdir("link");
        for (path, description) in [
            ("shared/pdf", "PDFs"),
            (".agents/skills/docx", "Word"),
            (".codex/skills/vue", "Vue"),
            (".codex/skills/docx", "another Word"),
            (".codex/skills/.system/hidden", "system"),
            (".claude/skills/vue", "Claude's Vue"),
            (".claude/skills/api", "API"),
        ] {
            write(
                &home.join(path).join("SKILL.md"),
                &format!("---\ndescription: {description}\n---\n"),
            );
        }
        link(home.join("shared/pdf"), home.join(".codex/skills/pdf")).unwrap();
        link(
            home.join("shared/pdf"),
            home.join(".claude/skills/pdf-copy"),
        )
        .unwrap();

        let mut own = Vec::new();
        scan_skills(&home.join(".agents/skills"), true, "user", 0, &mut own);
        assert_eq!(own.len(), 1);
        let take = |enabled: &[&str]| {
            let (skills, counts) = linked_candidates(&own, &home, enabled);
            let rows: Vec<_> = skills
                .into_iter()
                .map(|s| (s.name, s.origin, s.description))
                .collect();
            (rows, counts)
        };
        let row = |name: &str, origin, description: &str| {
            (name.to_string(), origin, description.to_string())
        };

        let (rows, counts) = take(&["codex", "claude"]);
        assert_eq!(
            rows,
            [
                row("pdf", "codex", "PDFs"),
                row("vue", "codex", "Vue"),
                row("api", "claude", "API"),
            ]
        );
        assert_eq!((counts["codex"], counts["claude"]), (2, 1));
        // With Codex off, Claude Code's own copies take their place.
        let (rows, counts) = take(&["claude"]);
        assert_eq!(
            rows,
            [
                row("api", "claude", "API"),
                row("pdf-copy", "claude", "PDFs"),
                row("vue", "claude", "Claude's Vue"),
            ]
        );
        assert_eq!((counts.get("codex"), counts["claude"]), (None, 3));
        assert!(take(&[]).0.is_empty());
        fs::remove_dir_all(&home).ok();
    }
}
