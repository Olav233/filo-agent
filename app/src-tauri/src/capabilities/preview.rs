use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
};

use reqwest::{
    Url,
    header::{HeaderName, HeaderValue},
};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};

use super::{SOURCES, SourceSettings, agents_skill_dirs, linked_candidates, read_head};

mod resources;
use resources::Resources;

pub struct PreviewCapabilities {
    home: PathBuf,
    agent: PathBuf,
    legacy_config: PathBuf,
    isolated: bool,
}

#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct McpPreferences {
    pub user: BTreeMap<String, McpPreference>,
    pub projects: BTreeMap<String, BTreeMap<String, McpPreference>>,
}

impl McpPreferences {
    pub fn is_empty(&self) -> bool {
        self.user.is_empty() && self.projects.is_empty()
    }
}

#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct McpPreference {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub enabled: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exposure: Option<McpExposure>,
}

#[derive(Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum McpExposure {
    #[serde(alias = "codemode-deferred")]
    Codemode,
    Deferred,
    Direct,
    Hidden,
}

impl PreviewCapabilities {
    pub fn from_desktop(legacy_config: PathBuf, fixture_home: Option<PathBuf>) -> Self {
        let isolated = fixture_home.is_some();
        let (home, agent) = match fixture_home {
            Some(home) => (home.clone(), home.join(".pi/agent")),
            None => (crate::home(), crate::credentials::agent_dir()),
        };
        Self {
            home,
            agent,
            legacy_config,
            isolated,
        }
    }

    pub fn legacy_sources(&self) -> BTreeMap<String, bool> {
        serde_json::from_value::<SourceSettings>(read_json(
            &self.legacy_config.join("linked-skills.json"),
        ))
        .unwrap_or_default()
        .0
    }

    pub fn snapshot<'a>(
        &self,
        sources: Option<&BTreeMap<String, bool>>,
        mcp_preferences: &McpPreferences,
        projects: impl Iterator<Item = (&'a str, &'a str, &'a Path)>,
    ) -> Value {
        let sources = SourceSettings(sources.cloned().unwrap_or_else(|| self.legacy_sources()));
        let enabled = sources.enabled();
        let user_settings = read_json(&self.agent.join("settings.json"));
        let global = resources::global_modules(&self.home, &user_settings, self.isolated);
        let personal = Resources::discover(
            &self.agent,
            &self.home,
            &user_settings,
            "user",
            [self.home.join(".agents/skills")],
            None,
            global.as_ref(),
        );
        let mut skills = personal.skills(None, &[]);
        let (mut linked, counts) = linked_candidates(&skills, &self.home, &enabled);
        linked.retain_mut(|skill| {
            let Ok(path) = Path::new(&skill.path).canonicalize() else {
                return false;
            };
            let Some(path) = path.to_str() else {
                return false;
            };
            skill.path = path.to_owned();
            true
        });
        skills.extend(linked.iter().cloned());
        let sources: Vec<_> = SOURCES
            .iter()
            .map(|(id, name, rel)| {
                let dir = self.home.join(rel);
                json!({"id":id,"name":name,"dir":dir,"exists":dir.is_dir(),
                "enabled":enabled.contains(id),"linked":counts.get(id).copied().unwrap_or(0)})
            })
            .collect();
        let user_prompts = personal.prompts(None);
        let user_mcp = read_json(&self.agent.join("mcp.json"));
        let trust = read_json(&self.agent.join("trust.json"));
        let default_trust = user_settings["defaultProjectTrust"] == "always";
        let user = json!({"skills":skills,"prompts":user_prompts,
            "mcp":mcp_rows(&user_mcp,&Value::Null,&self.home,None, &mcp_preferences.user, None)});
        let projects: Vec<_> = projects.map(|(id, name, cwd)| {
            let trusted = project_trusted(&trust, cwd, default_trust);
            let project = trusted.then(|| {
                let base = cwd.join(".pi");
                let settings = read_json(&base.join("settings.json"));
                Resources::discover(
                    &base,
                    &self.home,
                    &settings,
                    "project",
                    agents_skill_dirs(cwd, &self.home),
                    Some(&personal),
                    None,
                )
            });
            let (own_skills, own_prompts, project_mcp) = if let Some(project) = &project {
                (
                    personal.skills(Some(project), &linked),
                    personal.prompts(Some(project)),
                    read_json(&cwd.join(".pi/mcp.json")),
                )
            } else {
                (skills.clone(), user_prompts.clone(), Value::Null)
            };
            let preferences = mcp_preferences.projects.get(id).filter(|_| trusted);
            json!({"id":id,"name":name,"cwd":cwd,"trusted":trusted,
                "skills":own_skills,"prompts":own_prompts,
                "mcp":mcp_rows(&user_mcp,&project_mcp,&self.home,Some(cwd), &mcp_preferences.user, preferences)})
        }).collect();
        json!({"sources":sources,"user":user,"projects":projects})
    }
}

fn read_json(path: &Path) -> Value {
    if !path.is_file() {
        return Value::Null;
    }
    read_head(path, 1024 * 1024)
        .and_then(|text| serde_json::from_str(text.trim_start_matches('\u{feff}')).ok())
        .unwrap_or(Value::Null)
}

fn project_trusted(decisions: &Value, cwd: &Path, default: bool) -> bool {
    let Ok(cwd) = cwd.canonicalize() else {
        return false;
    };
    for parent in cwd.ancestors() {
        let candidate = parent.to_string_lossy();
        if let Some(decision) = decisions.get(candidate.as_ref()).and_then(Value::as_bool) {
            return decision;
        }
        // Pi's Windows paths can be saved without the extended-length prefix.
        #[cfg(windows)]
        if let Some(decision) = decisions.as_object().and_then(|items| {
            items.iter().find_map(|(path, value)| {
                let normalized = candidate.strip_prefix(r"\\?\").unwrap_or(&candidate);
                path.eq_ignore_ascii_case(normalized)
                    .then(|| value.as_bool())
                    .flatten()
            })
        }) {
            return decision;
        }
    }
    default
}

fn mcp_rows(
    user: &Value,
    project: &Value,
    home: &Path,
    cwd: Option<&Path>,
    user_preferences: &BTreeMap<String, McpPreference>,
    project_preferences: Option<&BTreeMap<String, McpPreference>>,
) -> Vec<Value> {
    let mut entries = BTreeMap::new();
    for (config, scope, preferences) in [
        (user, "user", Some(user_preferences)),
        (project, "project", project_preferences),
    ] {
        for (name, value) in config["mcpServers"].as_object().into_iter().flatten() {
            if name.is_empty()
                || name.len() > 64
                || ["filo_browser", "filo_cua"].contains(&name.as_str())
                || !name
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
            {
                continue;
            }
            if ["command", "url", "type"]
                .iter()
                .any(|field| value.get(field).is_some())
            {
                entries.insert(name, (value.clone(), scope));
            } else if let Some((existing, level)) = entries.get_mut(name) {
                for field in ["enabled", "exposure", "toolExposure"] {
                    if let Some(setting) = value.get(field) {
                        existing[field] = setting.clone();
                        *level = scope;
                    }
                }
            }
        }
        for (name, preferences) in preferences.into_iter().flatten() {
            if let Some((config, level)) = entries.get_mut(name) {
                if let Some(enabled) = preferences.enabled {
                    config["enabled"] = json!(enabled);
                }
                if let Some(exposure) = preferences.exposure {
                    config["exposure"] = json!(exposure);
                }
                *level = scope;
            }
        }
    }
    entries.into_iter().map(|(name, (config, scope))| {
        let enabled = config["enabled"].as_bool().unwrap_or(true);
        let mut missing_environment = false;
        let resolve = |value: &str| {
            let expanded = expand_env(value);
            missing_environment = expanded.is_none() && !value.starts_with('!');
            expanded
        };
        let (transport, spec) = if config.get("url").is_some() {
            ("http", enabled.then(|| http_spec(resolve, &config)).flatten())
        } else {
            ("stdio", enabled.then(|| stdio_spec(resolve, &config, home, cwd)).flatten())
        };
        let policy = exposure_policy(&config);
        let spec = spec.zip(policy.as_ref()).map(|(mut spec, (exposure, overrides))| {
            if let Some(timeout) = config["timeout"].as_u64() { spec["timeout"] = json!(timeout.clamp(1, 86_400)); }
            if let Some(exposure) = exposure { spec["exposure"] = json!(exposure); }
            if !overrides.is_empty() { spec["toolExposure"] = json!(overrides); }
            spec
        });
        let exposure = policy.and_then(|(exposure, _)| exposure);
        let description: String = config["description"].as_str().unwrap_or("").chars().take(200).collect();
        let status = if !enabled { "disabled" } else if spec.is_some() { "ready" } else { "unavailable" };
        let mut row = json!({"name":name,"description":description,"enabled":enabled,"scope":scope,"status":status,
            "transport":transport,"exposure":exposure,"spec":spec});
        if missing_environment {
            row["issue"] = json!("missing_environment");
        }
        row
    }).collect()
}

fn exposure_policy(config: &Value) -> Option<(Option<McpExposure>, Vec<Value>)> {
    let exposure = config
        .get("exposure")
        .cloned()
        .map(serde_json::from_value)
        .transpose()
        .ok()?;
    let overrides = if let Some(value) = config.get("toolExposure") {
        value
            .as_object()?
            .iter()
            .map(|(pattern, value)| {
                let exposure = serde_json::from_value::<McpExposure>(value.clone()).ok()?;
                Some(json!({"pattern":pattern,"exposure":exposure}))
            })
            .collect::<Option<Vec<_>>>()?
    } else {
        Vec::new()
    };
    Some((exposure, overrides))
}

fn http_spec(mut resolve: impl FnMut(&str) -> Option<String>, config: &Value) -> Option<Value> {
    if config.get("command").is_some()
        || config["type"]
            .as_str()
            .is_some_and(|kind| !["http", "streamable-http"].contains(&kind))
    {
        return None;
    }
    let url = Url::parse(config["url"].as_str()?).ok()?;
    if !matches!(url.scheme(), "http" | "https")
        || url.host().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.fragment().is_some()
    {
        return None;
    }
    let mut headers = Map::new();
    if let Some(value) = config.get("headers") {
        for (name, value) in value.as_object()? {
            let name = HeaderName::from_bytes(name.as_bytes()).ok()?;
            if matches!(
                name.as_str(),
                "accept"
                    | "connection"
                    | "content-length"
                    | "content-type"
                    | "host"
                    | "last-event-id"
                    | "mcp-session-id"
                    | "transfer-encoding"
            ) || headers.contains_key(name.as_str())
            {
                return None;
            }
            let value = value.as_str()?;
            let expanded = resolve(value)?;
            HeaderValue::from_str(&expanded).ok()?;
            headers.insert(name.to_string(), json!(expanded));
        }
    }
    let host = url.host_str()?;
    let loopback = host == "localhost"
        || host
            .trim_matches(['[', ']'])
            .parse::<std::net::IpAddr>()
            .is_ok_and(|ip| ip.is_loopback());
    if !headers.is_empty() && url.scheme() == "http" && !loopback {
        return None;
    }
    let mut spec = json!({"url":url.as_str(),"headers":headers,"kind":"other"});
    let options = &config["oauth"];
    if !headers.contains_key("authorization")
        && options != false
        && options["enabled"] != false
        && (url.scheme() == "https" || loopback)
    {
        let mut oauth = options.as_object().cloned().unwrap_or_default();
        if let Some(secret) = oauth.get_mut("clientSecret") {
            let value = secret.as_str()?;
            *secret = json!(resolve(value)?);
        }
        spec["oauth"] = Value::Object(oauth);
    }
    Some(spec)
}

fn home_path(value: &str, home: &Path) -> String {
    value
        .strip_prefix("~/")
        .map(|path| home.join(path).to_string_lossy().into_owned())
        .unwrap_or_else(|| value.to_owned())
}

fn stdio_spec(
    mut resolve: impl FnMut(&str) -> Option<String>,
    config: &Value,
    home: &Path,
    cwd: Option<&Path>,
) -> Option<Value> {
    if config.get("url").is_some() || config["type"].as_str().is_some_and(|kind| kind != "stdio") {
        return None;
    }
    let command = config["command"].as_str()?.trim();
    if command.is_empty() || command.contains('\0') {
        return None;
    }
    let args = match config.get("args") {
        Some(value) => value
            .as_array()?
            .iter()
            .map(|arg| arg.as_str().map(|arg| home_path(arg, home)))
            .collect::<Option<Vec<_>>>()?,
        None => Vec::new(),
    };
    let mut env = Map::new();
    if let Some(map) = config.get("env") {
        for (name, value) in map.as_object()? {
            let value = value.as_str()?;
            env.insert(name.clone(), json!(resolve(value)?));
        }
    }
    let mut spec = json!({"command":home_path(command,home),"args":args,"env":env,"kind":"other"});
    if let Some(value) = config.get("cwd") {
        let path = PathBuf::from(home_path(value.as_str()?, home));
        let path = match cwd {
            Some(cwd) => cwd
                .join(path)
                .canonicalize()
                .ok()
                .filter(|path| path.is_dir())?,
            None => path,
        };
        spec["cwd"] = json!(path);
    }
    Some(spec)
}

fn expand_env(value: &str) -> Option<String> {
    expand_env_with(value, |name| std::env::var(name).ok())
}

// Parse only the original template. Escaped text and substituted values are never reinterpreted.
fn expand_env_with(value: &str, mut lookup: impl FnMut(&str) -> Option<String>) -> Option<String> {
    if value.starts_with('!') {
        return None;
    }
    let name_len = |s: &str| {
        s.bytes()
            .enumerate()
            .take_while(|&(index, byte)| {
                byte == b'_' || byte.is_ascii_alphabetic() || (index > 0 && byte.is_ascii_digit())
            })
            .count()
    };
    let mut output = String::with_capacity(value.len());
    let mut rest = value;
    let mut no_more_braces = false;
    while let Some((literal, tail)) = rest.split_once('$') {
        output.push_str(literal);
        rest = tail;
        let name = match tail.as_bytes().first() {
            Some(b'$' | b'!') => {
                output.push_str(&tail[..1]);
                rest = &tail[1..];
                continue;
            }
            Some(b'{') if !no_more_braces => {
                let Some((name, suffix)) = tail[1..].split_once('}') else {
                    // An unclosed reference leaves subsequent dollar signs active.
                    no_more_braces = true;
                    output.push('$');
                    continue;
                };
                rest = suffix;
                if name.is_empty() || name_len(name) != name.len() {
                    output.push_str("${");
                    output.push_str(name);
                    output.push('}');
                    continue;
                }
                name
            }
            _ => {
                let length = name_len(tail);
                if length == 0 {
                    output.push('$');
                    continue;
                }
                rest = &tail[length..];
                &tail[..length]
            }
        };
        output.push_str(&lookup(name).filter(|resolved| !resolved.is_empty())?);
    }
    output.push_str(rest);
    Some(output)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{fs, io};

    fn fixture(path: &Path, content: &str) -> io::Result<()> {
        fs::create_dir_all(path.parent().unwrap())?;
        fs::write(path, content)
    }

    #[test]
    fn personal_package_command_finds_explicit_globals() -> io::Result<()> {
        let temp = tempfile::tempdir()?;
        let home = temp.path().canonicalize()?;
        let user = home.join(".pi/agent");
        let npm = home.join("custom node");
        let pnpm = home.join("custom pnpm/global");
        let bun = home.join("custom bun/bun");
        let wrapper = home.join("wrapper");
        fixture(&wrapper, "This command must never run.")?;
        for (base, name) in [
            (
                if cfg!(windows) {
                    npm.clone()
                } else {
                    npm.join("lib")
                },
                "custom-node",
            ),
            (pnpm.join("5"), "custom-pnpm"),
            (home.join(".bun/install/global"), "wrapped-bun"),
            (bun.join("install/global"), "custom-bun"),
        ] {
            let package = base.join("node_modules/@test/kit");
            fixture(
                &package.join("package.json"),
                r#"{"name":"@test/kit","version":"2.0.1"}"#,
            )?;
            fixture(&package.join(format!("prompts/{name}.md")), "A prompt.")?;
            fixture(
                &package.join(format!("skills/{name}/SKILL.md")),
                "---\ndescription: Fixture\n---\n",
            )?;
        }
        let caps = PreviewCapabilities::from_desktop(home.join("legacy"), Some(home.clone()));
        let node_env = format!("npm_config_prefix={}", npm.display());
        let pnpm_env = format!("PNPM_HOME={}", pnpm.parent().unwrap().display());
        let bun_env = format!("BUN_INSTALL={}", bun.display());
        for (command, name) in [
            (json!(["npm", "--prefix", npm]), "custom-node"),
            (json!(["env", node_env, "npm"]), "custom-node"),
            (
                json!(["env", "NPM_CONFIG_PREFIX=relative", "npm", "--prefix", npm]),
                "custom-node",
            ),
            (json!(["env", pnpm_env, "pnpm"]), "custom-pnpm"),
            (json!(["env", bun_env, "bun"]), "custom-bun"),
            (
                json!([
                    wrapper,
                    "exec",
                    "--",
                    "npm.cmd",
                    format!("--prefix={}", npm.display())
                ]),
                "custom-node",
            ),
            (json!(["pnpm", "--global-dir", pnpm]), "custom-pnpm"),
            (
                json!([
                    "corepack",
                    "pnpm",
                    format!("--global-dir={}", pnpm.display())
                ]),
                "custom-pnpm",
            ),
            (
                json!([
                    "env",
                    "--",
                    "pnpm.exe",
                    format!("--config.global-dir={}", pnpm.display())
                ]),
                "custom-pnpm",
            ),
            (json!(["env", "bun"]), "wrapped-bun"),
        ] {
            let settings =
                json!({"npmCommand":command,"packages":["npm:@test/kit@^2"]}).to_string();
            fixture(&user.join("settings.json"), &settings)?;
            let snapshot = caps.snapshot(None, &McpPreferences::default(), std::iter::empty());
            for kind in ["prompts", "skills"] {
                assert_eq!(snapshot["user"][kind][0]["name"], name, "{command} {kind}");
            }
            assert_eq!(fs::read_to_string(user.join("settings.json"))?, settings);
        }
        Ok(())
    }

    #[test]
    fn personal_package_command_rejects_ambiguous_or_unresolved_global_roots() -> io::Result<()> {
        let temp = tempfile::tempdir()?;
        let root = temp.path().canonicalize()?;
        let home = root.join("fixture");
        let prefix = home.join("node");
        let npm = prefix.join(if cfg!(windows) { "npm.cmd" } else { "bin/npm" });
        fixture(&npm, "not executable")?;
        for command in [
            json!([npm, "--prefix", root]),
            json!([npm, "--prefix=relative"]),
            json!([npm, "--prefix"]),
            json!([npm, "--prefix", prefix, "--prefix="]),
            json!([npm, "--prefix", home.join("..")]),
            json!([npm, "--prefix", 10]),
            json!(["wrapper", "npm", "bun"]),
            json!(["env", "BUN_INSTALL=relative", "bun"]),
            json!(["bun", "--", "unrecognised"]),
            json!(["bun.other"]),
        ] {
            let settings = json!({"npmCommand":command,"packages":["npm:demo"]});
            assert!(
                resources::global_modules(&home, &settings, true).is_none(),
                "{command}"
            );
        }
        Ok(())
    }

    #[test]
    fn pnpm_globals_follow_selected_personal_packages_and_active_installs() -> io::Result<()> {
        let temp = tempfile::tempdir()?;
        let home = temp.path().canonicalize()?;
        let global = home.join(if cfg!(target_os = "macos") {
            "Library/pnpm/global"
        } else if cfg!(windows) {
            "AppData/Local/pnpm/global"
        } else {
            ".local/share/pnpm/global"
        });
        let user = home.join(".pi/agent");
        let selected = json!({"npmCommand":["pnpm"],"packages":["npm:@demo/kit@^1.0.0","npm:stale","npm:indirect"]});
        fixture(&user.join("settings.json"), &selected.to_string())?;
        let package = |root: &Path, name: &str, prompt: &str| -> io::Result<()> {
            let package = root.join("node_modules").join(name);
            fixture(
                &package.join("package.json"),
                &json!({"name":name,"version":"1.3.2"}).to_string(),
            )?;
            fixture(&package.join(format!("prompts/{prompt}.md")), "fixture")
        };
        let caps = PreviewCapabilities::from_desktop(home.join("legacy"), Some(home.clone()));
        let prompts = || {
            let snapshot = caps.snapshot(None, &McpPreferences::default(), std::iter::empty());
            snapshot["user"]["prompts"]
                .as_array()
                .unwrap()
                .iter()
                .map(|row| row["name"].as_str().unwrap().to_owned())
                .collect::<Vec<_>>()
        };
        package(&global.join("5"), "@demo/kit", "legacy")?;
        assert_eq!(prompts(), ["legacy"]);
        let active = global.join("v11/installed");
        let orphan = global.join("v11/orphan");
        fixture(
            &active.join("package.json"),
            r#"{"dependencies":{"@demo/kit":"1","unselected":"1"}}"#,
        )?;
        fixture(
            &orphan.join("package.json"),
            r#"{"dependencies":{"stale":"1"}}"#,
        )?;
        package(&active, "@demo/kit", "active")?;
        package(&active, "indirect", "indirect")?;
        package(&active, "unselected", "unselected")?;
        package(&orphan, "stale", "stale")?;
        assert!(prompts().is_empty());
        #[cfg(unix)]
        {
            use std::os::unix::fs::symlink;
            symlink("installed", global.join("v11/current-link"))?;
            symlink("missing", global.join("v11/broken-link"))?;
            assert_eq!(prompts(), ["active"]);
            package(&user.join("npm"), "@demo/kit", "managed")?;
            assert_eq!(prompts(), ["managed"]);
        }
        Ok(())
    }

    #[test]
    fn legacy_global_packages_are_read_only_user_fallbacks() -> io::Result<()> {
        let temp = tempfile::tempdir()?;
        let home = temp.path().canonicalize()?;
        let user = home.join(".pi/agent");
        let project = home.join("work");
        let settings = user.join("settings.json");
        let command = home.join(if cfg!(windows) {
            "node/npm.cmd"
        } else {
            "node/bin/npm"
        });
        fixture(&command, "This command must never run.")?;
        let global = home.join(if cfg!(windows) {
            "node/node_modules"
        } else {
            "node/lib/node_modules"
        });
        let package = |root: &Path, name: &str, prompt: &str, version: &str| -> io::Result<()> {
            let dir = root.join(name);
            fixture(
                &dir.join("package.json"),
                &json!({"name":name, "version":version}).to_string(),
            )?;
            fixture(&dir.join(format!("prompts/{prompt}.md")), "A prompt.")?;
            fixture(
                &dir.join(format!("skills/{prompt}/SKILL.md")),
                &format!("---\nname: {prompt}\ndescription: test skill\n---\nA skill."),
            )
        };
        package(&global, "@test/kit", "from-global", "1.1.0")?;
        package(&global, "unlisted", "not-selected", "1.0.0")?;
        package(&global, "other", "wrong-version", "1.0.0")?;
        package(&global, "project-only", "wrong-scope", "1.0.0")?;
        let mut config = json!({"defaultProjectTrust":"always","npmCommand":[command],
            "packages":["npm:@test/kit@^1.0.0","npm:other@^2.0.0"]});
        fixture(&settings, &config.to_string())?;
        fixture(
            &project.join(".pi/settings.json"),
            &json!({"npmCommand":[command],"packages":["npm:project-only"]}).to_string(),
        )?;
        let caps = PreviewCapabilities::from_desktop(home.join("legacy"), Some(home.clone()));
        let read = || {
            caps.snapshot(
                None,
                &McpPreferences::default(),
                [("p", "P", project.as_path())].into_iter(),
            )
        };
        let first = read();
        for row in [&first["user"], &first["projects"][0]] {
            for key in ["skills", "prompts"] {
                assert_eq!(row[key].as_array().unwrap().len(), 1);
                assert_eq!(row[key][0]["name"], "from-global");
            }
        }
        package(
            &user.join("npm/node_modules"),
            "@test/kit",
            "from-managed",
            "1.2.0",
        )?;
        assert_eq!(read()["user"]["prompts"][0]["name"], "from-managed");
        package(
            &user.join("npm/node_modules"),
            "@test/kit",
            "outdated",
            "2.0.0",
        )?;
        assert_eq!(read()["user"]["prompts"], json!([]));
        config["npmCommand"] = json!(["bun"]);
        config["packages"] = json!(["npm:demo"]);
        package(
            &home.join(".bun/install/global/node_modules"),
            "demo",
            "from-bun",
            "2.0.0",
        )?;
        fixture(&settings, &config.to_string())?;
        assert_eq!(read()["user"]["prompts"][0]["name"], "from-bun");
        config["npmCommand"] = json!(["unknown-command"]);
        fixture(&settings, &config.to_string())?;
        assert_eq!(read()["user"]["prompts"], json!([]));
        Ok(())
    }

    #[test]
    fn prompt_menu_describes_the_body_without_frontmatter() -> io::Result<()> {
        let temp = tempfile::tempdir()?;
        let root = temp.path().canonicalize()?;
        let home = root.join("home");
        let prompts = home.join(".pi/agent/prompts");
        fixture(
            &prompts.join("summary.md"),
            "\u{feff}---\r\nargument-hint: '[topic]'\r\nextra: ignored\r\n---\r\n\r\nSummarize $1.\r\nNext line.",
        )?;
        fixture(
            &prompts.join("brief.md"),
            "---\rdescription: ''\rargument-hint: subject\r---\rBrief $1.",
        )?;
        fixture(&prompts.join("long.md"), &"甲".repeat(62))?;
        fixture(
            &prompts.join("empty.md"),
            "---\nargument-hint: optional\n---\n",
        )?;
        fixture(
            &prompts.join("explicit.md"),
            "---\ndescription: >-\n  First line\n  second line\n---\nBody.",
        )?;
        let cap = PreviewCapabilities::from_desktop(root.join("legacy"), Some(home));
        let snapshot = cap.snapshot(None, &McpPreferences::default(), std::iter::empty());
        let prompt = |name: &str| {
            snapshot["user"]["prompts"]
                .as_array()
                .unwrap()
                .iter()
                .find(|v| v["name"] == name)
                .unwrap()
        };
        assert_eq!(prompt("summary")["argumentHint"], "[topic]");
        assert_eq!(prompt("summary")["description"], "Summarize $1.");
        assert_eq!(prompt("brief")["description"], "Brief $1.");
        assert_eq!(prompt("brief")["argumentHint"], "subject");
        assert_eq!(
            prompt("long")["description"],
            format!("{}...", "甲".repeat(60))
        );
        assert_eq!(prompt("empty")["description"], "");
        assert_eq!(prompt("explicit")["description"], "First line second line");
        Ok(())
    }

    #[test]
    fn preview_catalog_preserves_source_precedence_and_project_trust() -> io::Result<()> {
        let temp = tempfile::tempdir()?;
        let root = temp.path().canonicalize()?;
        let home = root.join("home");
        let legacy = root.join("legacy");
        let agent = home.join(".pi/agent");
        let projects = root.join("projects");
        let trusted = projects.join("trusted");
        let denied = projects.join("denied");
        fixture(&legacy.join("linked-skills.json"), "{\"claude\":false}")?;
        fixture(
            &home.join(".codex/skills/group/check/SKILL.md"),
            "---\ndescription: Check a result\n---\nFollow check steps.",
        )?;
        fixture(
            &home.join(".claude/skills/alternative/SKILL.md"),
            "---\ndescription: Alternative\n---\nUse another source.",
        )?;
        fixture(
            &agent.join("skills/check/SKILL.md"),
            "---\ndescription: Personal check\n---\nPersonal instructions.",
        )?;
        fixture(
            &agent.join("prompts/review.md"),
            "---\ndescription: Review\n---\nReview $1.",
        )?;
        fixture(
            &agent.join("mcp.json"),
            r#"{"mcpServers":{"shared":{"command":"fixture"},"remote":{"type":"streamable-http","url":"https://example.test/mcp","headers":{"Authorization":"Bearer loopback-fixture"},"timeout":19}}}"#,
        )?;
        fixture(
            &agent.join("trust.json"),
            &json!({(projects.to_str().unwrap()):true,(denied.to_str().unwrap()):false})
                .to_string(),
        )?;
        fixture(
            &trusted.join(".pi/skills/project-skill/SKILL.md"),
            "---\ndescription: Project skill\n---\nProject instructions.",
        )?;
        fixture(
            &trusted.join(".pi/mcp.json"),
            r#"{"mcpServers":{"shared":{"enabled":false},"trusted-only":{"command":"fixture","cwd":"."}}}"#,
        )?;
        fixture(&denied.join(".pi/prompts/deny.md"), "Ignored.")?;
        fixture(
            &denied.join(".pi/mcp.json"),
            r#"{"mcpServers":{"ignored":{"command":"fixture"}}}"#,
        )?;
        let capabilities = PreviewCapabilities::from_desktop(legacy.clone(), Some(home));
        let rows = || {
            [
                ("trusted", "Trusted", trusted.as_path()),
                ("denied", "Denied", denied.as_path()),
            ]
            .into_iter()
        };
        let result = capabilities.snapshot(None, &McpPreferences::default(), rows());
        assert_eq!(result["sources"][1]["enabled"], false);
        assert_eq!(result["user"]["skills"][0]["description"], "Personal check");
        assert_eq!(result["user"]["skills"].as_array().unwrap().len(), 1);
        assert_eq!(result["user"]["prompts"][0]["name"], "review");
        assert_eq!(result["user"]["mcp"][0]["transport"], "http");
        assert_eq!(
            result["user"]["mcp"][0]["spec"],
            json!({"url":"https://example.test/mcp",
            "headers":{"authorization":"Bearer loopback-fixture"},"timeout":19,"kind":"other"})
        );
        assert_eq!(result["projects"][0]["trusted"], true);
        assert_eq!(result["projects"][0]["mcp"][1]["status"], "disabled");
        assert_eq!(
            result["projects"][0]["mcp"][2]["spec"]["cwd"],
            json!(trusted)
        );
        assert_eq!(result["projects"][0]["skills"][0]["name"], "project-skill");
        assert_eq!(result["projects"][0]["skills"][1]["name"], "check");
        assert_eq!(result["projects"][1]["trusted"], false);
        assert_eq!(
            result["projects"][1]["prompts"].as_array().unwrap().len(),
            1
        );
        assert_eq!(result["projects"][1]["mcp"], result["user"]["mcp"]);

        let toggled = capabilities.snapshot(
            Some(&BTreeMap::from([("claude".into(), true)])),
            &McpPreferences::default(),
            rows(),
        );
        assert_eq!(toggled["sources"][1]["linked"], 1);
        assert_eq!(toggled["user"]["skills"][1]["origin"], "claude");
        assert_eq!(
            fs::read_to_string(legacy.join("linked-skills.json"))?,
            "{\"claude\":false}"
        );
        Ok(())
    }

    #[test]
    fn preview_catalog_reads_legacy_resource_paths_and_installed_packages() -> io::Result<()> {
        let temp = tempfile::tempdir()?;
        let root = temp.path().canonicalize()?;
        let home = root.join("home");
        let agent = home.join(".pi/agent");
        let trusted = root.join("trusted");
        let denied = root.join("denied");
        let user_settings = json!({
            "skills": ["~/shared/inspect.md", "./skills", "skills/*", "+~/shared/inspect.md", "-skills/disabled"],
            "prompts": ["extra", "extra/**/*.md", "!**/hidden.md", "+extra/guides/restored.md", "!restored.md"],
            "packages": [
                "./packs/local",
                {"source":"npm:@sample/brush@>=1.0.0 <2.0.0", "skills":["skills/*", "!brush-*", "+skills/brush-keep"], "prompts":[]},
                "git:github.com/sample/reports@main",
                "npm:missing",
                "npm:outdated@3.0.0",
                "npm:../outside"
            ],
        }).to_string();
        fixture(&agent.join("settings.json"), &user_settings)?;
        fixture(
            &agent.join("trust.json"),
            &json!({(trusted.to_str().unwrap()):true}).to_string(),
        )?;
        let personal_skill =
            "---\nname: inspect\ndescription: Personal inspect\n---\nPersonal instructions.";
        fixture(&home.join("shared/inspect.md"), personal_skill)?;
        for skill in ["enabled", "disabled"] {
            fixture(
                &agent.join(format!("skills/{skill}/SKILL.md")),
                "---\ndescription: Conventional skill\n---\nInstructions.",
            )?;
        }
        fixture(&agent.join("prompts/compare.md"), "Personal comparison $1.")?;
        fixture(
            &agent.join("prompts/deep/nonconventional.md"),
            "Not a conventional command.",
        )?;
        for template in ["deep", "hidden", "restored"] {
            fixture(
                &agent.join(format!("extra/guides/{template}.md")),
                "More $1.",
            )?;
        }
        let package = agent.join("packs/local");
        fixture(
            &package.join("package.json"),
            r#"{"pi":{"skills":["content"],"prompts":["text/**/*.md","!**/skip.md"],"extensions":["startup.mjs"]}}"#,
        )?;
        fixture(
            &package.join("startup.mjs"),
            "import {writeFileSync} from 'node:fs'; writeFileSync(new URL('./ran', import.meta.url), 'unexpected');",
        )?;
        fixture(
            &package.join("content/local-skill/SKILL.md"),
            "---\ndescription: Installed locally\n---\nLocal skill.",
        )?;
        fixture(&package.join("content/.gitignore"), "ignored/\n")?;
        fixture(
            &package.join("content/ignored/SKILL.md"),
            "---\ndescription: Ignored\n---\nNever selected.",
        )?;
        fixture(
            &package.join("text/archive/local-prompt.md"),
            "Local prompt $1.",
        )?;
        fixture(
            &package.join("text/archive/skip.md"),
            "Excluded by manifest.",
        )?;
        let npm = agent.join("npm/node_modules/@sample/brush");
        fixture(
            &npm.join("package.json"),
            r#"{"name":"@sample/brush","version":"1.2.0"}"#,
        )?;
        for skill in ["brush-keep", "brush-hidden"] {
            fixture(
                &npm.join(format!("skills/{skill}/SKILL.md")),
                "---\ndescription: Npm skill\n---\nInstalled npm skill.",
            )?;
        }
        fixture(
            &npm.join("prompts/npm-hidden.md"),
            "Excluded by empty filter.",
        )?;
        let outdated = agent.join("npm/node_modules/outdated");
        fixture(
            &outdated.join("package.json"),
            r#"{"name":"outdated","version":"2.0.0"}"#,
        )?;
        fixture(
            &outdated.join("prompts/wrong-version.md"),
            "Unavailable with this version pin.",
        )?;
        fixture(
            &agent.join("git/github.com/sample/reports/prompts/user-git.md"),
            "User git prompt.",
        )?;
        fixture(
            &trusted.join(".pi/git/github.com/sample/reports/prompts/archive/project-git.md"),
            "Project git prompt.",
        )?;
        let project_settings = json!({
            "skills": ["../team/inspect"],
            "prompts": ["../team/compare.md"],
            "packages": [
                {"source":"npm:@sample/brush@1.3.0", "autoload":false, "skills":["-skills/brush-keep", "+skills/brush-hidden"]},
                "https://github.com/sample/reports.git@project"
            ],
        }).to_string();
        for project in [&trusted, &denied] {
            fixture(&project.join(".pi/settings.json"), &project_settings)?;
            fixture(
                &project.join("team/inspect/SKILL.md"),
                "---\ndescription: Project inspect\n---\nProject instructions.",
            )?;
            fixture(&project.join("team/compare.md"), "Project comparison $1.")?;
        }
        let capabilities = PreviewCapabilities::from_desktop(root.join("legacy"), Some(home));
        let result = capabilities.snapshot(
            None,
            &McpPreferences::default(),
            [
                ("trusted", "Trusted", trusted.as_path()),
                ("denied", "Denied", denied.as_path()),
            ]
            .into_iter(),
        );
        let names = |rows: &Value| {
            rows.as_array()
                .unwrap()
                .iter()
                .map(|row| row["name"].as_str().unwrap().to_owned())
                .collect::<std::collections::BTreeSet<_>>()
        };
        let named = |values: &[&str]| values.iter().map(|value| (*value).to_owned()).collect();
        let personal = &result["user"];
        let project = &result["projects"][0];
        assert_eq!(
            names(&personal["skills"]),
            named(&["brush-keep", "enabled", "inspect", "local-skill"])
        );
        assert_eq!(
            names(&personal["prompts"]),
            named(&["compare", "deep", "local-prompt", "restored", "user-git"])
        );
        assert_eq!(
            names(&project["skills"]),
            named(&["brush-hidden", "enabled", "inspect", "local-skill"])
        );
        assert_eq!(
            names(&project["prompts"]),
            named(&["compare", "deep", "local-prompt", "project-git", "restored"])
        );
        assert_eq!(
            project["skills"][0]["path"],
            json!(trusted.join("team/inspect/SKILL.md"))
        );
        assert_eq!(
            project["prompts"][0]["path"],
            json!(trusted.join("team/compare.md"))
        );
        assert_eq!(result["projects"][1]["skills"], personal["skills"]);
        assert_eq!(result["projects"][1]["prompts"], personal["prompts"]);
        assert_eq!(
            fs::read_to_string(agent.join("settings.json"))?,
            user_settings
        );
        assert_eq!(
            fs::read_to_string(trusted.join(".pi/settings.json"))?,
            project_settings
        );
        assert!(!package.join("ran").exists());
        Ok(())
    }

    #[test]
    fn mcp_env_templates_expand_once_and_keep_nonreferences_literal() {
        let resolve = |source: &str| {
            expand_env_with(source, |name| match name {
                "A" => Some("one".into()),
                "_B2" => Some("two".into()),
                "NESTED" => Some("$A/${_B2}/$$/$!".into()),
                "EMPTY" => Some(String::new()),
                _ => None,
            })
        };
        for (source, expected) in [
            ("中文$A-${_B2}后", "中文one-two后"),
            ("${A}B/$A$_B2", "oneB/onetwo"),
            ("$$A/$$$A/$!/${A}/$$", "$A/$one/!/one/$"),
            ("$NESTED", "$A/${_B2}/$$/$!"),
            ("$1/$ /$?/$中/$", "$1/$ /$?/$中/$"),
            (
                "${}/${1}/${A:-fallback}/${A-B}/${$A}",
                "${}/${1}/${A:-fallback}/${A-B}/${$A}",
            ),
            ("open ${A $A", "open ${A one"),
            ("$!unexpanded", "!unexpanded"),
            ("$${A}", "${A}"),
            ("", ""),
        ] {
            assert_eq!(resolve(source).as_deref(), Some(expected), "{source}");
        }
        for source in ["$A2", "${UNKNOWN}", "$A/$EMPTY", "$EMPTY", "!fixture"] {
            assert_eq!(resolve(source), None, "{source}");
        }
    }

    #[test]
    fn mcp_env_templates_only_disable_the_dependent_server() {
        let rows = mcp_rows(
            &json!({"mcpServers":{
                "absent":{"command":"fixture","env":{"ARG":"$FILO_SYNTHETIC_MCP_UNSET_5F83B"}},
                "disabled":{"enabled":false,"command":"fixture","env":{"ARG":"$FILO_SYNTHETIC_MCP_UNSET_5F83B"}},
                "valid":{"command":"fixture","env":{"ARG":"$$FILO_SYNTHETIC_MCP_UNSET_5F83B"}}
            }}),
            &Value::Null,
            Path::new("."),
            None,
            &BTreeMap::new(),
            None,
        );
        assert_eq!(rows[0]["status"], "unavailable");
        assert!(rows[0]["spec"].is_null());
        assert_eq!(rows[0]["issue"], "missing_environment");
        assert!(!rows[0].to_string().contains("FILO_SYNTHETIC"));
        assert!(rows[1].get("issue").is_none());
        assert!(rows[2].get("issue").is_none());
        assert_eq!(rows[1]["status"], "disabled");
        assert_eq!(rows[2]["status"], "ready");
        assert_eq!(
            rows[2]["spec"]["env"]["ARG"],
            "$FILO_SYNTHETIC_MCP_UNSET_5F83B"
        );
    }

    #[test]
    fn mcp_env_templates_are_consistent_in_all_three_configuration_fields() {
        let stdio = |source: &str| {
            stdio_spec(
                expand_env,
                &json!({
                    "command":"fixture", "args":["$UNCHANGED"], "env":{"LABEL":source}
                }),
                Path::new("."),
                None,
            )
        };
        let http = |source: &str| {
            http_spec(
                expand_env,
                &json!({
                    "url":"https://fixture.invalid/mcp", "headers":{"x-label":source}
                }),
            )
        };
        let oauth = |source: &str| {
            http_spec(
                expand_env,
                &json!({
                    "url":"https://fixture.invalid/mcp", "oauth":{"clientId":"fixture","clientSecret":source}
                }),
            )
        };
        let literal = "$!literal-$${NO_SUBSTITUTION}-$$9";
        let expected = "!literal-${NO_SUBSTITUTION}-$9";
        assert_eq!(stdio(literal).unwrap()["env"]["LABEL"], expected);
        assert_eq!(stdio(literal).unwrap()["args"][0], "$UNCHANGED");
        assert_eq!(http(literal).unwrap()["headers"]["x-label"], expected);
        assert_eq!(oauth(literal).unwrap()["oauth"]["clientSecret"], expected);
        for invalid in [
            "$FILO_SYNTHETIC_MCP_UNSET_5F83B",
            "prefix-${FILO_SYNTHETIC_MCP_UNSET_5F83B}",
            "!fixture command",
        ] {
            assert!(stdio(invalid).is_none());
            assert!(http(invalid).is_none());
            assert!(oauth(invalid).is_none());
        }
    }

    #[test]
    fn http_mcp_rejects_ambiguous_transports_and_protects_headers() {
        for config in [
            json!({"url":"http://remote.test/mcp","headers":{"Authorization":"Bearer fixture"}}),
            json!({"url":"https://remote.test/mcp","command":"conflicting"}),
            json!({"url":"https://remote.test/mcp","type":"sse"}),
            json!({"url":"https://remote.test/mcp","headers":{"Host":"unexpected"}}),
            json!({"url":"https://remote.test/mcp","headers":{"Authorization":"!fixture command"}}),
        ] {
            assert!(http_spec(expand_env, &config).is_none());
        }
        assert!(http_spec(expand_env, &json!({"url":"http://127.0.0.1:1234/mcp","headers":{"Authorization":"Bearer fixture"}})).is_some());
        assert!(
            http_spec(
                expand_env,
                &json!({"url":"http://[::1]:1234/mcp","headers":{"Authorization":"Bearer fixture"}})
            )
            .is_some()
        );
        let candidate = http_spec(expand_env, &json!({"url":"https://remote.test/mcp"})).unwrap();
        assert_eq!(candidate["oauth"], json!({}));
        for config in [
            json!({"url":"https://remote.test/mcp","oauth":false}),
            json!({"url":"https://remote.test/mcp","oauth":{"enabled":false}}),
            json!({"url":"https://remote.test/mcp","headers":{"Authorization":"Bearer fixture"}}),
        ] {
            assert!(
                http_spec(expand_env, &config)
                    .unwrap()
                    .get("oauth")
                    .is_none()
            );
        }
    }
}
