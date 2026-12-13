use std::{
    collections::{HashMap, HashSet},
    path::{Component, Path, PathBuf},
};

use globset::{GlobBuilder, GlobMatcher};
use ignore::WalkBuilder;
use reqwest::Url;
use serde_json::{Value, json};

use super::read_json;
use crate::capabilities::{Skill, frontmatter_body, load_skill, read_head};

#[derive(Clone, Copy, PartialEq)]
enum Kind {
    Skills,
    Prompts,
}

const KINDS: [Kind; 2] = [Kind::Skills, Kind::Prompts];

impl Kind {
    fn directory(self) -> &'static str {
        match self {
            Self::Skills => "skills",
            Self::Prompts => "prompts",
        }
    }
}

pub(super) struct Resources {
    scope: &'static str,
    local: [Vec<PathBuf>; 2],
    packages: Vec<Package>,
}

impl Resources {
    pub(super) fn discover(
        base: &Path,
        home: &Path,
        settings: &Value,
        scope: &'static str,
        agents_dirs: impl IntoIterator<Item = PathBuf>,
        personal: Option<&Self>,
        global: Option<&GlobalModules>,
    ) -> Self {
        let base = resolve_path(base, home, "");
        let agents_dirs: Vec<_> = agents_dirs.into_iter().collect();
        let local = KINDS.map(|kind| {
            let entries: Vec<_> = strings(&settings[kind.directory()]).collect();
            let patterns = || {
                entries
                    .iter()
                    .copied()
                    .filter(|entry| is_override(entry) || is_glob(entry))
            };
            let filters = Filters::new(patterns(), &base, home);
            let explicit: Vec<_> = entries
                .iter()
                .filter(|entry| !is_override(entry) && !is_glob(entry))
                .flat_map(|entry| {
                    discover_files(
                        &resolve_path(&base, home, entry),
                        kind,
                        Discovery::Recursive,
                    )
                })
                .collect();
            let configured: HashSet<_> = explicit.iter().collect();
            let mut paths: Vec<_> = explicit
                .iter()
                .filter(|path| filters.allows(path, &base, true))
                .cloned()
                .collect();
            paths.extend(
                discover_files(&base.join(kind.directory()), kind, Discovery::Conventional)
                    .into_iter()
                    .filter(|path| {
                        !configured.contains(path) && filters.allows(path, &base, false)
                    }),
            );
            if kind == Kind::Skills {
                for dir in &agents_dirs {
                    let parent = dir.parent().unwrap_or(dir);
                    let filters = Filters::new(patterns(), parent, home);
                    paths.extend(
                        discover_files(dir, kind, Discovery::Agents)
                            .into_iter()
                            .filter(|path| {
                                !configured.contains(path) && filters.allows(path, parent, false)
                            }),
                    );
                }
            }
            paths
        });
        let mut packages: Vec<Package> = Vec::new();
        for entry in settings["packages"].as_array().into_iter().flatten() {
            let Some(source) = package_source(entry) else {
                continue;
            };
            let Some((id, root)) = package_location(source, &base, home, global) else {
                continue;
            };
            let existing = packages.iter().position(|package| package.id == id);
            if existing.is_some() && personal.is_none() {
                continue;
            }
            let delta = entry["autoload"] == false;
            let inherited = personal
                .filter(|_| delta)
                .and_then(|personal| personal.packages.iter().find(|package| package.id == id));
            let package = Package::discover(id, root, home, entry, inherited);
            if let Some(index) = existing {
                packages[index] = package;
            } else {
                packages.push(package);
            }
        }
        Self {
            scope,
            local,
            packages,
        }
    }

    fn files<'a>(&'a self, project: Option<&'a Self>, kind: Kind) -> Vec<(&'a Path, &'static str)> {
        let index = kind as usize;
        let mut files = Vec::new();
        let mut visited = HashSet::new();
        for resources in project.into_iter().chain([self]) {
            files.extend(resources.local[index].iter().filter_map(|path| {
                visited
                    .insert(path.as_path())
                    .then_some((path.as_path(), resources.scope))
            }));
        }
        for resources in project.into_iter().chain([self]) {
            for package in &resources.packages {
                if resources.scope == "user"
                    && project.is_some_and(|project| {
                        project
                            .packages
                            .iter()
                            .any(|candidate| candidate.id == package.id && !candidate.delta)
                    })
                {
                    continue;
                }
                files.extend(
                    package.selected[index]
                        .iter()
                        .filter_map(|(path, enabled)| {
                            (visited.insert(path.as_path()) && *enabled)
                                .then_some((path.as_path(), resources.scope))
                        }),
                );
            }
        }
        files
    }

    pub(super) fn skills(&self, project: Option<&Self>, linked: &[Skill]) -> Vec<Skill> {
        let mut names = HashSet::new();
        let mut paths = HashSet::new();
        self.files(project, Kind::Skills)
            .into_iter()
            .filter_map(|(path, scope)| {
                let mut skill = load_skill(path, scope)?;
                skill.path = path.canonicalize().ok()?.to_str()?.to_owned();
                Some(skill)
            })
            .chain(linked.iter().cloned())
            .filter(|skill| paths.insert(skill.path.clone()) && names.insert(skill.name.clone()))
            .collect()
    }

    pub(super) fn prompts(&self, project: Option<&Self>) -> Vec<Value> {
        let mut names = HashSet::new();
        let mut paths = HashSet::new();
        self.files(project, Kind::Prompts)
            .into_iter()
            .filter_map(|(path, scope)| {
                let name = path.file_stem()?.to_str()?;
                if name.contains(char::is_whitespace) || names.contains(name) {
                    return None;
                }
                let file = path.canonicalize().ok()?;
                if !paths.insert(file.clone()) {
                    return None;
                }
                let text = read_head(&file, 16 * 1024)?;
                let text = text
                    .trim_start_matches('\u{feff}')
                    .replace("\r\n", "\n")
                    .replace('\r', "\n");
                let (meta, body) =
                    frontmatter_body(&text).unwrap_or_else(|| (Default::default(), &text));
                let description = match meta.get("description").filter(|s| !s.is_empty()) {
                    Some(description) => description.chars().take(200).collect(),
                    None => {
                        let line = body
                            .lines()
                            .find(|line| !line.trim().is_empty())
                            .unwrap_or("");
                        let mut chars = line.chars();
                        let mut preview: String = chars.by_ref().take(60).collect();
                        if chars.next().is_some() {
                            preview.push_str("...");
                        }
                        preview
                    }
                };
                names.insert(name.to_owned());
                Some(json!({"name":name,"path":file,"scope":scope,
                    "description":description,
                    "argumentHint":meta.get("argument-hint")}))
            })
            .collect()
    }
}

#[derive(PartialEq)]
enum PackageId {
    Local(PathBuf),
    Npm(PathBuf),
    Git(PathBuf),
}

struct Package {
    id: PackageId,
    root: PathBuf,
    delta: bool,
    available: [Vec<PathBuf>; 2],
    selected: [Vec<(PathBuf, bool)>; 2],
}

impl Package {
    fn discover(
        id: PackageId,
        root: PathBuf,
        home: &Path,
        entry: &Value,
        inherited: Option<&Self>,
    ) -> Self {
        let delta = entry["autoload"] == false;
        let root = inherited.map_or(root, |base| base.root.clone());
        let manifest = if inherited.is_none() {
            read_json(&root.join("package.json"))
        } else {
            Value::Null
        };
        let pi = &manifest["pi"];
        let declared = ["extensions", "skills", "prompts", "themes"]
            .iter()
            .any(|key| pi[*key].is_array());
        let available = inherited.map_or_else(
            || {
                if matches!(id, PackageId::Npm(_)) && !npm_version_matches(entry, &manifest) {
                    return Default::default();
                }
                KINDS.map(|kind| package_files(&root, home, kind, &pi[kind.directory()]))
            },
            |base| base.available.clone(),
        );
        let selected = KINDS.map(|kind| {
            let key = kind.directory();
            let configured = entry[key].as_array();
            let declaration = pi[key].as_array();
            if !delta
                && configured.is_none()
                && (declaration.is_some_and(Vec::is_empty)
                    || declared && entry.is_string() && declaration.is_none())
            {
                return Vec::new();
            }
            let filters = Filters::new(strings(&entry[key]), &root, home);
            available[kind as usize]
                .iter()
                .filter_map(|path| {
                    let enabled = if delta {
                        filters.delta(path, &root)?
                    } else {
                        !configured.is_some_and(Vec::is_empty) && filters.allows(path, &root, true)
                    };
                    Some((path.clone(), enabled))
                })
                .collect()
        });
        Self {
            id,
            root,
            delta,
            available,
            selected,
        }
    }
}

fn package_files(root: &Path, home: &Path, kind: Kind, manifest: &Value) -> Vec<PathBuf> {
    let entries: Vec<_> = strings(manifest).collect();
    if entries.is_empty() {
        return discover_files(&root.join(kind.directory()), kind, Discovery::Recursive);
    }
    let filters = Filters::new(
        entries.iter().copied().filter(|entry| is_override(entry)),
        root,
        home,
    );
    let mut seen = HashSet::new();
    entries
        .into_iter()
        .filter(|entry| !is_override(entry))
        .flat_map(|entry| manifest_paths(root, entry))
        .flat_map(|path| discover_files(&path, kind, Discovery::Recursive))
        .filter(|path| filters.allows(path, root, false) && seen.insert(path.clone()))
        .collect()
}

pub(super) enum GlobalModules {
    Shared(PathBuf),
    Isolated(HashMap<String, PathBuf>),
}

impl GlobalModules {
    fn pnpm(global: &Path) -> Option<Self> {
        // pnpm 11 keeps isolated installs. Only direct dependencies reached through
        // the active links are global packages. An old install directory can linger.
        let root = global.join("v11");
        if !root.try_exists().ok()? {
            return Some(Self::Shared(global.join("5/node_modules")));
        }
        let root = root.canonicalize().ok()?;
        let mut links: Vec<_> = root
            .read_dir()
            .ok()?
            .flatten()
            .filter(|entry| entry.file_type().is_ok_and(|kind| kind.is_symlink()))
            .map(|entry| entry.path())
            .collect();
        links.sort();
        let mut index = HashMap::new();
        for link in links {
            let Ok(install) = link.canonicalize() else {
                continue;
            };
            if install.parent() != Some(root.as_path()) {
                continue;
            }
            let manifest = read_json(&install.join("package.json"));
            if let Some(deps) = manifest["dependencies"].as_object() {
                for name in deps.keys() {
                    index
                        .entry(name.clone())
                        .or_insert_with(|| install.join("node_modules"));
                }
            }
        }
        Some(Self::Isolated(index))
    }

    fn package(&self, name: &str) -> Option<PathBuf> {
        let modules = match self {
            Self::Shared(path) => path,
            Self::Isolated(index) => index.get(name)?,
        };
        Some(modules.join(name))
    }
}

// Follow Pi's npmCommand selection without executing wrappers or expanding shell input.
fn package_manager_index(words: &[Value]) -> Option<usize> {
    if words.first()?.as_str()?.is_empty() || words.iter().any(|word| !word.is_string()) {
        return None;
    }
    let supported = |word: &Value| {
        let text = word.as_str().unwrap_or_default();
        if text.starts_with('-') || text.contains('=') {
            return false;
        }
        let path = Path::new(text);
        let suffix = path.extension().and_then(|ext| ext.to_str());
        suffix.is_none_or(|ext| ext.eq_ignore_ascii_case("cmd") || ext.eq_ignore_ascii_case("exe"))
            && matches!(
                path.file_stem().and_then(|name| name.to_str()),
                Some("npm" | "pnpm" | "bun")
            )
    };
    let index = if let Some(separator) = words[1..].iter().rposition(|word| word == "--") {
        separator + 2
    } else if supported(&words[0]) {
        0
    } else {
        let mut candidates = words.iter().enumerate().filter(|(_, word)| supported(word));
        let (first, _) = candidates.next()?;
        if candidates.next().is_some() {
            return None;
        }
        first
    };
    words
        .get(index)
        .filter(|word| supported(word))
        .map(|_| index)
}

// An explicit CLI directory takes precedence over an env assignment and the process
// environment. Keep an invalid override distinct from an absent override.
fn package_command(command: &Value) -> Option<(&Path, Option<PathBuf>)> {
    if command.is_null() || command.as_array().is_some_and(Vec::is_empty) {
        return Some((Path::new("npm"), None));
    }
    let words = command.as_array()?;
    let index = package_manager_index(words)?;
    let executable = Path::new(words[index].as_str()?);
    let name = executable.file_stem()?.to_str()?;
    let mut directory = None;
    if index > 0 && Path::new(words[0].as_str()?).file_stem()? == "env" {
        for word in &words[1..index] {
            let Some((key, value)) = word.as_str()?.split_once('=') else {
                continue;
            };
            match (name, key) {
                ("npm", "npm_config_prefix" | "NPM_CONFIG_PREFIX") | ("bun", "BUN_INSTALL") => {
                    directory = Some(PathBuf::from(value))
                }
                ("pnpm", "PNPM_HOME") => directory = Some(Path::new(value).join("global")),
                _ => {}
            }
        }
    }
    let args = &words[index + 1..];
    for (index, arg) in args.iter().enumerate() {
        let mut parts = arg.as_str()?.splitn(2, '=');
        if matches!(
            (name, parts.next()?),
            ("npm", "--prefix") | ("pnpm", "--global-dir" | "--config.global-dir")
        ) {
            let value = parts.next().or_else(|| args.get(index + 1)?.as_str())?;
            directory = Some(PathBuf::from(value));
        }
    }
    Some((executable, directory))
}

// Global packages are a last resort for an explicitly selected personal source.
// Read only explicit directory arguments, never registry configuration or credentials.
pub(super) fn global_modules(
    home: &Path,
    settings: &Value,
    isolated: bool,
) -> Option<GlobalModules> {
    if !settings["packages"]
        .as_array()?
        .iter()
        .filter_map(package_source)
        .any(|s| npm_spec(s).is_some())
    {
        return None;
    }
    let (executable, directory) = package_command(&settings["npmCommand"])?;
    let name = executable.file_stem()?.to_str()?;
    let environment = |key| {
        (!isolated)
            .then(|| std::env::var_os(key))
            .flatten()
            .map(PathBuf::from)
            .filter(|p| p.is_absolute())
    };
    if executable.is_absolute() && isolated && !executable.starts_with(home) {
        return None;
    }
    if let Some(path) = &directory {
        if !path.is_absolute() {
            return None;
        }
        if isolated
            && !path
                .canonicalize()
                .ok()?
                .starts_with(home.canonicalize().ok()?)
        {
            return None;
        }
    }
    if name == "bun" {
        let base = directory
            .or_else(|| environment("BUN_INSTALL"))
            .unwrap_or_else(|| home.join(".bun"));
        return Some(GlobalModules::Shared(
            base.join("install/global/node_modules"),
        ));
    }
    if name == "pnpm" {
        if let Some(global) = directory.as_deref() {
            return GlobalModules::pnpm(global);
        }
        let base = environment("PNPM_HOME")
            .or_else(|| environment("XDG_DATA_HOME").map(|path| path.join("pnpm")))
            .unwrap_or_else(|| {
                if cfg!(target_os = "macos") {
                    home.join("Library/pnpm")
                } else if cfg!(windows) {
                    environment("LOCALAPPDATA")
                        .unwrap_or_else(|| home.join("AppData/Local"))
                        .join("pnpm")
                } else {
                    home.join(".local/share/pnpm")
                }
            });
        return GlobalModules::pnpm(&base.join("global"));
    }
    let modules = |prefix: &Path| {
        GlobalModules::Shared(prefix.join(if cfg!(windows) {
            "node_modules"
        } else {
            "lib/node_modules"
        }))
    };
    if let Some(prefix) = directory.as_deref() {
        return Some(modules(prefix));
    }
    if let Some(prefix) =
        environment("npm_config_prefix").or_else(|| environment("NPM_CONFIG_PREFIX"))
    {
        return Some(modules(&prefix));
    }
    let from_bin = |bin: &Path| {
        if cfg!(windows) {
            Some(modules(bin))
        } else if bin.file_name()? == "bin" {
            Some(modules(bin.parent()?))
        } else {
            None
        }
    };
    if executable.is_absolute() {
        return from_bin(executable.parent()?);
    }
    if isolated {
        return None;
    }
    if cfg!(windows) {
        return environment("APPDATA")
            .map(|base| GlobalModules::Shared(base.join("npm/node_modules")));
    }
    if let Some(path) = std::env::var_os("PATH")
        && let Some(root) = std::env::split_paths(&path)
            .filter(|bin| bin.is_absolute() && bin.join("npm").is_file())
            .find_map(|bin| from_bin(&bin))
    {
        return Some(root);
    }
    // A macOS GUI launch need not inherit the shell's Node version manager.
    let fnm = environment("FNM_DIR").unwrap_or_else(|| home.join(".local/share/fnm"));
    [
        fnm.join("aliases/default"),
        PathBuf::from("/opt/homebrew"),
        PathBuf::from("/usr/local"),
    ]
    .into_iter()
    .find(|p| p.join("bin/npm").is_file())
    .map(|p| modules(&p))
}

fn package_location(
    source: &str,
    base: &Path,
    home: &Path,
    global: Option<&GlobalModules>,
) -> Option<(PackageId, PathBuf)> {
    let source = source.trim();
    if let Some((name, _)) = npm_spec(source) {
        let parts: Vec<_> = name.split('/').collect();
        let safe_name = |part: &str| {
            valid_segment(part)
                && part
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || b"._-".contains(&byte))
        };
        match parts.as_slice() {
            [name] if safe_name(name) => (),
            [scope, name] if scope.strip_prefix('@').is_some_and(safe_name) && safe_name(name) => {
                ()
            }
            _ => return None,
        }
        let managed = base.join("npm/node_modules").join(name);
        let root = match global {
            Some(modules) if managed.try_exists().ok() == Some(false) => {
                let candidate = modules.package(name)?;
                if read_json(&candidate.join("package.json"))["name"].as_str() != Some(name) {
                    return None;
                }
                candidate
            }
            _ => managed,
        };
        return Some((PackageId::Npm(name.into()), root));
    }
    if source.starts_with("git:")
        || ["https://", "http://", "ssh://"]
            .iter()
            .any(|prefix| source.starts_with(prefix))
    {
        let repository = git_install_path(source)?;
        let root = base.join("git").join(&repository);
        return Some((PackageId::Git(repository), root));
    }
    if source.is_empty() {
        return None;
    }
    let root = resolve_path(base, home, source);
    let id = root.canonicalize().unwrap_or_else(|_| root.clone());
    Some((PackageId::Local(id), root))
}

fn package_source(entry: &Value) -> Option<&str> {
    entry.as_str().or_else(|| entry["source"].as_str())
}

fn npm_spec(source: &str) -> Option<(&str, Option<&str>)> {
    let spec = source.trim().strip_prefix("npm:")?.trim();
    let version = spec.char_indices().skip(1).find(|(_, ch)| *ch == '@');
    Some(version.map_or((spec, None), |(index, _)| {
        (&spec[..index], Some(&spec[index + 1..]))
    }))
}

fn npm_version_matches(entry: &Value, manifest: &Value) -> bool {
    let Some(version) = manifest["version"]
        .as_str()
        .filter(|version| !version.is_empty())
    else {
        return false;
    };
    let range = package_source(entry)
        .and_then(npm_spec)
        .and_then(|(_, range)| range)
        .and_then(|range| range.parse::<js_semver::Range>().ok());
    // A registry tag has no version range. Legacy offline Pi accepts the installed version.
    range.is_none_or(|range| {
        version
            .parse()
            .is_ok_and(|version| range.satisfies(&version))
    })
}

fn git_install_path(source: &str) -> Option<PathBuf> {
    let mut source = source
        .strip_prefix("git:")
        .filter(|url| !url.starts_with("//"))
        .unwrap_or(source)
        .trim();
    let alias = [
        ("github:", "github.com"),
        ("gitlab:", "gitlab.com"),
        ("bitbucket:", "bitbucket.org"),
        ("gist:", "gist.github.com"),
        ("sourcehut:", "sr.ht"),
    ];
    let url;
    let (host, path) = if let Some((host, path)) = source
        .strip_prefix("git@")
        .and_then(|source| source.split_once(':'))
    {
        (host, path)
    } else if source.contains("://") {
        url = Url::parse(source).ok()?;
        (url.host_str()?, url.path().trim_start_matches('/'))
    } else if let Some((host, path)) = alias
        .iter()
        .find_map(|(prefix, host)| source.strip_prefix(prefix).map(|path| (*host, path)))
    {
        (host, path)
    } else {
        source = source.trim_end_matches('/');
        source.split_once('/')?
    };
    let path = path.split(['@', '#', '?']).next()?.trim_end_matches('/');
    let path = path.strip_suffix(".git").unwrap_or(path);
    if !valid_segment(host) || !path.contains('/') || !path.split('/').all(valid_segment) {
        return None;
    }
    Some(PathBuf::from(host.to_ascii_lowercase()).join(path))
}

fn valid_segment(segment: &str) -> bool {
    !segment.is_empty()
        && !matches!(segment, "." | "..")
        && !segment.contains(['\\', '/', ':'])
        && !segment.chars().any(char::is_control)
}

fn resolve_path(base: &Path, home: &Path, value: &str) -> PathBuf {
    let value = value.trim();
    let path = match value {
        "~" => home.to_path_buf(),
        _ => value
            .strip_prefix("~/")
            .or_else(|| value.strip_prefix("~\\"))
            .map_or_else(|| base.join(value), |relative| home.join(relative)),
    };
    normalize_path(&path)
}

fn normalize_path(path: &Path) -> PathBuf {
    let mut normalized = PathBuf::new();
    for part in path.components() {
        match part {
            Component::CurDir => (),
            Component::ParentDir if normalized.has_root() => {
                normalized.pop();
            }
            part => normalized.push(part),
        }
    }
    normalized
}

fn strings(value: &Value) -> impl Iterator<Item = &str> {
    value
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
}

fn is_override(pattern: &str) -> bool {
    pattern.starts_with(['!', '+', '-'])
}

fn is_glob(path: &str) -> bool {
    path.contains(['*', '?'])
}

fn manifest_paths(base: &Path, entry: &str) -> Vec<PathBuf> {
    let path = normalize_path(&base.join(entry));
    if !is_glob(entry) {
        return vec![path];
    }
    let path_pattern = path.to_string_lossy();
    let Some(matcher) = glob(&path_pattern) else {
        return Vec::new();
    };
    let start: PathBuf = path
        .components()
        .take_while(|part| {
            !part
                .as_os_str()
                .to_string_lossy()
                .contains(['*', '?', '[', '{'])
        })
        .collect();
    let mut walk = WalkBuilder::new(start);
    walk.standard_filters(false)
        .hidden(true)
        .filter_entry(|entry| entry.depth() == 0 || entry.file_name() != "node_modules")
        .sort_by_file_name(|left, right| left.cmp(right));
    walk.build()
        .filter_map(Result::ok)
        .filter(|entry| matcher.is_match(entry.path()))
        .map(|entry| entry.into_path())
        .collect()
}

#[derive(Clone, Copy, PartialEq)]
enum Discovery {
    Conventional,
    Agents,
    Recursive,
}

fn discover_files(path: &Path, kind: Kind, discovery: Discovery) -> Vec<PathBuf> {
    if path.is_file() {
        return if markdown(path) {
            vec![path.to_path_buf()]
        } else {
            Vec::new()
        };
    }
    if !path.is_dir() {
        return Vec::new();
    }
    let mut walk = WalkBuilder::new(path);
    walk.parents(false)
        .git_global(false)
        .git_exclude(false)
        .require_git(false)
        .add_custom_ignore_filename(".fdignore")
        .follow_links(true)
        .filter_entry(|entry| entry.depth() == 0 || entry.file_name() != "node_modules")
        .sort_by_file_name(|left, right| left.cmp(right));
    if kind == Kind::Prompts && discovery == Discovery::Conventional {
        walk.max_depth(Some(1));
    }
    let mut files: Vec<_> = walk
        .build()
        .filter_map(Result::ok)
        .filter(|entry| {
            entry.file_type().is_some_and(|file| file.is_file()) && markdown(entry.path())
        })
        .map(|entry| entry.into_path())
        .collect();
    if kind == Kind::Skills {
        let declared: HashSet<_> = files
            .iter()
            .filter(|file| is_skill_file(file))
            .filter_map(|file| file.parent().map(Path::to_path_buf))
            .collect();
        files.retain(|file| {
            let parent = file.parent().unwrap_or(path);
            let is_declared = is_skill_file(file);
            let ancestors = parent.ancestors().skip(usize::from(is_declared));
            let plain_markdown = match discovery {
                Discovery::Agents => parent != path,
                Discovery::Conventional | Discovery::Recursive => parent == path,
            };
            (is_declared || plain_markdown)
                && ancestors
                    .take_while(|parent| parent.starts_with(path))
                    .all(|parent| !declared.contains(parent))
        });
    }
    files
}

fn markdown(path: &Path) -> bool {
    path.extension().is_some_and(|ext| ext == "md")
}

fn is_skill_file(path: &Path) -> bool {
    path.file_name().is_some_and(|name| name == "SKILL.md")
}

fn glob(pattern: &str) -> Option<GlobMatcher> {
    let pattern = if cfg!(windows) {
        pattern.replace('\\', "/")
    } else {
        pattern.to_owned()
    };
    GlobBuilder::new(pattern.strip_prefix("./").unwrap_or(&pattern))
        .literal_separator(true)
        .build()
        .ok()
        .map(|glob| glob.compile_matcher())
}

struct Filters {
    has_inclusions: bool,
    rules: Vec<Rule>,
}

enum Rule {
    Include(GlobMatcher),
    Exclude(GlobMatcher),
    ForceInclude(PathBuf),
    ForceExclude(PathBuf),
}

impl Filters {
    fn new<'a>(entries: impl Iterator<Item = &'a str>, base: &Path, home: &Path) -> Self {
        let mut has_inclusions = false;
        let rules = entries
            .filter_map(|entry| {
                if let Some(path) = entry.strip_prefix('+') {
                    Some(Rule::ForceInclude(resolve_path(base, home, path)))
                } else if let Some(path) = entry.strip_prefix('-') {
                    Some(Rule::ForceExclude(resolve_path(base, home, path)))
                } else if let Some(pattern) = entry.strip_prefix('!') {
                    glob(pattern).map(Rule::Exclude)
                } else {
                    has_inclusions = true;
                    glob(entry).map(Rule::Include)
                }
            })
            .collect();
        Self {
            has_inclusions,
            rules,
        }
    }

    fn allows(&self, path: &Path, base: &Path, select: bool) -> bool {
        let parent = is_skill_file(path).then(|| path.parent()).flatten();
        let matches = |pattern: &GlobMatcher| {
            matches_glob(pattern, base, path)
                || parent.is_some_and(|parent| matches_glob(pattern, base, parent))
        };
        let mut included = !select || !self.has_inclusions;
        let mut excluded = false;
        let mut forced = false;
        for rule in &self.rules {
            match rule {
                Rule::Include(pattern) if select && matches(pattern) => included = true,
                Rule::Exclude(pattern) if matches(pattern) => excluded = true,
                Rule::ForceInclude(target)
                    if target == path || Some(target.as_path()) == parent =>
                {
                    forced = true
                }
                Rule::ForceExclude(target)
                    if target == path || Some(target.as_path()) == parent =>
                {
                    return false;
                }
                _ => (),
            }
        }
        forced || (included && !excluded)
    }

    fn delta(&self, path: &Path, base: &Path) -> Option<bool> {
        let parent = is_skill_file(path).then(|| path.parent()).flatten();
        let matches = |pattern: &GlobMatcher| {
            matches_glob(pattern, base, path)
                || parent.is_some_and(|parent| matches_glob(pattern, base, parent))
        };
        self.rules.iter().rev().find_map(|rule| match rule {
            Rule::Include(pattern) if matches(pattern) => Some(true),
            Rule::Exclude(pattern) if matches(pattern) => Some(false),
            Rule::ForceInclude(target) if target == path || Some(target.as_path()) == parent => {
                Some(true)
            }
            Rule::ForceExclude(target) if target == path || Some(target.as_path()) == parent => {
                Some(false)
            }
            _ => None,
        })
    }
}

fn matches_glob(pattern: &GlobMatcher, base: &Path, path: &Path) -> bool {
    if pattern.is_match(path) || path.file_name().is_some_and(|name| pattern.is_match(name)) {
        return true;
    }
    for (up, common) in base.ancestors().enumerate() {
        if let Ok(suffix) = path.strip_prefix(common) {
            let relative: PathBuf = std::iter::repeat_n("..", up).collect();
            return pattern.is_match(relative.join(suffix));
        }
    }
    false
}
