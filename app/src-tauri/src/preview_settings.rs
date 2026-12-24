mod provider_login;
mod saved_models;

use std::{
    collections::{BTreeMap, BTreeSet, HashMap, HashSet},
    fs, io,
    io::Write,
    path::{Path, PathBuf},
    sync::{Arc, LazyLock},
    time::Duration,
};

use filo_agent_lib::{McpPreference, McpPreferences, read_project_brief, validate_project_name};
use reqwest::Url;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tempfile::NamedTempFile;
use tokio::sync::Mutex;
use uuid::Uuid;

use crate::{
    chatgpt_auth::{
        self, ChatGptAuth, Identity, LoginRoute, PlanAccess, PlanModel, PlanSession, SignIn,
    },
    core_process::CoreProcess,
    mcp_oauth::{Account, McpOAuth},
    model_proxy::{Api, ModelProxy, ProviderInput, default_request_limit, device},
    preview_workspace::{Project, ProjectAction, Workspace},
};

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Models {
    base_url: String,
    api: Api,
    hub_model: String,
    lead_model: String,
    worker_model: String,
    context_window: u64,
    max_tokens: u64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ProviderDraft {
    #[serde(flatten)]
    models: Models,
    api_key: Option<String>,
    catalog: Option<CustomCatalog>,
    expected_id: Option<String>,
    expected_revision: Option<u64>,
    #[serde(default)]
    create: bool,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Provider {
    id: String,
    #[serde(default)]
    revision: u64,
    #[serde(skip, default = "new_model_route")]
    route: String,
    #[serde(flatten)]
    models: Models,
    key_ref: Option<String>,
    #[serde(default)]
    needs_key: bool,
    #[serde(default)]
    aws_iam: bool,
    #[serde(default)]
    device_login: bool,
    #[serde(default)]
    catalog: Option<CustomCatalog>,
}

fn new_model_route() -> String {
    format!("route-{}", Uuid::new_v4())
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct CustomCatalog {
    name: String,
    enabled: bool,
    models: Vec<CustomModel>,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct CustomModel {
    id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    api: Option<Api>,
    name: String,
    enabled: bool,
    context_window: u64,
    max_tokens: u64,
    vision: bool,
    reasoning: bool,
    /// The efforts the online list names for this model. Empty when it names none.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    reasoning_levels: Vec<String>,
    /// The online list names no way to turn thinking off.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    reasoning_always: bool,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    deployment: String,
}

/// What the online list says about the thinking of one saved model.
#[derive(Deserialize)]
pub(crate) struct ModelLevels {
    id: String,
    levels: Vec<String>,
    always: bool,
}

const EFFORTS: [&str; 7] = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];

/// Each listed effort becomes the Filo level of the same name (`none` is "off"). As in pi, a null
/// "off" says that the model always thinks.
fn level_map(efforts: &[impl AsRef<str>], always: bool) -> Value {
    let level = |effort: &str| if effort == "none" { "off" } else { effort }.to_owned();
    efforts
        .iter()
        .map(|effort| (level(effort.as_ref()), json!(effort.as_ref())))
        .chain(always.then(|| ("off".into(), Value::Null)))
        .collect::<serde_json::Map<_, _>>()
        .into()
}

impl CustomModel {
    fn for_agent(&self) -> Value {
        let label = if self.name.is_empty() {
            &self.id
        } else {
            &self.name
        };
        json!({
            "id":self.id,"name":label,"contextWindow":self.context_window,"maxTokens":self.max_tokens,
            "input":if self.vision { json!(["text","image"]) } else { json!(["text"]) },
            "cost":{}, "thinkingLevelMap":match (self.reasoning, &self.reasoning_levels[..]) {
                (false, _) => json!({}),
                (true, []) => level_map(&["low", "medium", "high"], self.reasoning_always),
                (true, efforts) => level_map(efforts, self.reasoning_always),
            },
        })
    }
}

impl CustomCatalog {
    fn legacy(roles: &Models) -> Self {
        let name = Url::parse(&roles.base_url)
            .ok()
            .and_then(|url| url.host_str().map(str::to_owned))
            .unwrap_or_else(|| "自定义 API".into());
        let mut seen = HashSet::new();
        let models = [&roles.hub_model, &roles.lead_model, &roles.worker_model]
            .into_iter()
            .filter(|id| seen.insert(*id))
            .map(|id| CustomModel {
                id: id.clone(),
                api: None,
                name: String::new(),
                enabled: true,
                context_window: roles.context_window,
                max_tokens: roles.max_tokens,
                vision: false,
                reasoning: false,
                reasoning_levels: Vec::new(),
                reasoning_always: false,
                deployment: String::new(),
            })
            .collect();
        Self {
            name,
            enabled: true,
            models,
        }
    }

    fn validate(&mut self) -> Result<(), String> {
        self.name = self.name.trim().to_owned();
        if self.name.is_empty() || self.name.len() > 256 || self.name.chars().any(char::is_control)
        {
            return Err("请输入有效的供应商名称。".into());
        }
        if !(1..=512).contains(&self.models.len()) {
            return Err("请为供应商填写 1 至 512 个模型。".into());
        }
        let mut ids = HashSet::new();
        for model in &mut self.models {
            model.id = model.id.trim().to_owned();
            model.name = model.name.trim().to_owned();
            model.deployment = model.deployment.trim().to_owned();
            // In order and without repeats. What this version does not know cannot be offered.
            model.reasoning_levels = EFFORTS
                .into_iter()
                .filter(|effort| model.reasoning_levels.iter().any(|own| own == effort))
                .map(str::to_owned)
                .collect();
            if model.deployment.len() > 256 || model.deployment.chars().any(char::is_control) {
                return Err("请输入有效的部署名称。".into());
            }
            if model.id.is_empty()
                || model.id.len() > 256
                || model.id.chars().any(char::is_control)
                || !ids.insert(model.id.as_str())
            {
                return Err("模型 ID 不能为空、重复或超过 256 字节。".into());
            }
            if model.name.len() > 256 || model.name.chars().any(char::is_control) {
                return Err("请输入有效的模型显示名称。".into());
            }
            if !valid_window(model.context_window, model.max_tokens) {
                return Err("最大输出必须小于上下文窗口，且两项均须为有效的 token 数。".into());
            }
        }
        Ok(())
    }

    fn apply_roles(&self, roles: &mut Models) {
        let Some(default) = self
            .models
            .iter()
            .find(|model| model.enabled)
            .or(self.models.first())
        else {
            return;
        };
        let has_enabled = self.models.iter().any(|model| model.enabled);
        for slot in [
            &mut roles.hub_model,
            &mut roles.lead_model,
            &mut roles.worker_model,
        ] {
            if !self
                .models
                .iter()
                .any(|model| model.id == *slot && (model.enabled || !has_enabled))
            {
                *slot = default.id.clone();
            }
        }
        if let Some(hub) = self.models.iter().find(|model| model.id == roles.hub_model) {
            roles.context_window = hub.context_window;
            roles.max_tokens = hub.max_tokens;
        }
    }

    // Older preview clients can still set role IDs directly. Keep the saved catalog and
    // metadata when those clients update the flattened role fields.
    fn merge_legacy_roles(&mut self, previous: &Models, update: &Models) {
        let resized = previous.context_window != update.context_window
            || previous.max_tokens != update.max_tokens;
        for model in Self::legacy(update).models {
            if let Some(existing) = self.models.iter_mut().find(|entry| entry.id == model.id) {
                if resized {
                    existing.context_window = model.context_window;
                    existing.max_tokens = model.max_tokens;
                }
            } else {
                self.models.push(model);
            }
        }
    }
}

fn valid_window(context: u64, output: u64) -> bool {
    (1000..=10_000_000).contains(&context) && (1..=1_000_000).contains(&output) && output < context
}

#[derive(Clone, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PlanRoles {
    hub_model: String,
    lead_model: String,
    worker_model: String,
}

impl PlanRoles {
    fn values(&self) -> [&str; 3] {
        [&self.hub_model, &self.lead_model, &self.worker_model]
    }

    fn normalize(&mut self, models: &[PlanModel]) {
        let Some(first) = models.first() else {
            *self = Self::default();
            return;
        };
        for chosen in [
            &mut self.hub_model,
            &mut self.lead_model,
            &mut self.worker_model,
        ] {
            if !models.iter().any(|model| model.id == *chosen) {
                *chosen = first.id.clone();
            }
        }
    }
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
enum CatalogSource {
    #[default]
    Builtin,
    Cached,
    Online,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct PlanProfile {
    #[serde(default)]
    catalog_source: CatalogSource,
    #[serde(default)]
    route: LoginRoute,
    id: String,
    identity: Identity,
    credential_ref: Option<String>,
    roles: PlanRoles,
    models: Vec<PlanModel>,
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum ModelRole {
    Hub,
    Lead,
    Worker,
}

#[derive(Clone, Deserialize, PartialEq, Serialize)]
pub(crate) struct SelectedModel {
    provider: String,
    id: String,
}

impl SelectedModel {
    fn entry<'a>(&self, runtime: &'a Value) -> Option<&'a Value> {
        runtime["providers"]
            .as_array()
            .into_iter()
            .flatten()
            .find(|provider| provider["id"] == self.provider)
            .and_then(|provider| provider["models"].as_array())
            .and_then(|models| models.iter().find(|entry| entry["id"] == self.id))
    }

    fn validate(&self, runtime: &Value) -> Result<(), String> {
        self.entry(runtime)
            .map(|_| ())
            .ok_or_else(|| "请从当前启用的供应商中选择模型。".into())
    }
}

fn context_window_allowed(tokens: u64, limit: &Value) -> bool {
    matches!(tokens, 300_000 | 400_000 | 500_000 | 1_000_000)
        && limit.as_u64().is_some_and(|limit| tokens <= limit)
}

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
enum Thinking {
    Off,
    Minimal,
    Low,
    Medium,
    High,
    Xhigh,
    Max,
}

#[derive(Clone, Default, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct RoleModel {
    model: Option<SelectedModel>,
    thinking: Option<Thinking>,
}

/// What a model can be marked as good for. The core tells the project lead what each one means and
/// the settings page shows the names, so all three read one list.
#[derive(Deserialize)]
struct WorkerTag {
    id: String,
    name: String,
    when: String,
}

static WORKER_TAGS: LazyLock<Vec<WorkerTag>> = LazyLock::new(|| {
    serde_json::from_str(include_str!("../../../core/worker-tags.json")).expect("valid worker tags")
});

/// A model that may run worker agents. The project lead picks one by its tags and note.
#[derive(Clone, Deserialize, Serialize)]
pub(crate) struct WorkerModel {
    model: SelectedModel,
    #[serde(default)]
    thinking: Option<Thinking>,
    #[serde(default)]
    tags: Vec<String>,
    #[serde(default)]
    note: String,
}

const MAX_WORKER_MODELS: usize = 8;
const MAX_WORKER_TAGS: usize = 16;

/// The built-in tags by id and in their order, then the ones the user added, each its own name.
fn worker_tags(chosen: &[String]) -> Result<Vec<String>, String> {
    let mut own: Vec<String> = Vec::new();
    let mut known = HashSet::new();
    for tag in chosen {
        let name = tag.split_whitespace().collect::<Vec<_>>().join(" ");
        if let Some(tag) = WORKER_TAGS
            .iter()
            .find(|tag| tag.id == name || tag.name == name)
        {
            known.insert(tag.id.as_str());
        } else if name.is_empty() || name.chars().count() > 20 || name.chars().any(char::is_control)
        {
            return Err("标签名称为 1 至 20 个字。".into());
        } else if !own.contains(&name) {
            own.push(name);
        }
    }
    if known.len() + own.len() > MAX_WORKER_TAGS {
        return Err(format!("每个模型最多 {MAX_WORKER_TAGS} 个标签。"));
    }
    let built_in = WORKER_TAGS
        .iter()
        .filter(|tag| known.contains(tag.id.as_str()));
    Ok(built_in.map(|tag| tag.id.clone()).chain(own).collect())
}
/// The other coding agents on this computer. The core gives their models these provider ids.
#[derive(Deserialize)]
struct ExternalAgent {
    id: String,
}

static EXTERNAL_AGENTS: LazyLock<Vec<ExternalAgent>> = LazyLock::new(|| {
    serde_json::from_str(include_str!("../../../core/external-agents.json")).expect("valid agents")
});

#[derive(Clone, Default, Serialize)]
struct ProjectModels {
    lead: Option<SelectedModel>,
    worker: Option<SelectedModel>,
}

impl ProjectModels {
    fn is_empty(&self) -> bool {
        self.lead.is_none() && self.worker.is_none()
    }
}

/// `workers` is in order of preference: the first of two that fit equally well is used, and the
/// very first also does the work that none was picked for. `worker` then only keeps the thinking
/// level for when the list is empty.
#[derive(Clone, Default, Deserialize, Serialize)]
#[serde(from = "saved_models::Preferences")]
struct ModelPreferences {
    hub: Option<RoleModel>,
    lead: Option<RoleModel>,
    worker: Option<RoleModel>,
    fallback: Option<SelectedModel>,
    workers: Vec<WorkerModel>,
    projects: BTreeMap<String, ProjectModels>,
}

/// An entry already there keeps its tags, its note and its own thinking level.
fn put_first(list: &mut Vec<WorkerModel>, model: &SelectedModel, thinking: Option<Thinking>) {
    let mut entry = match list.iter().position(|entry| entry.model == *model) {
        Some(at) => list.remove(at),
        None => WorkerModel {
            model: model.clone(),
            thinking: None,
            tags: vec![],
            note: String::new(),
        },
    };
    entry.thinking = entry.thinking.or(thinking);
    list.insert(0, entry);
}

impl ModelPreferences {
    fn set(
        &mut self,
        role: ModelRole,
        project: Option<&str>,
        selection: RoleModel,
    ) -> Result<(), String> {
        if let Some(id) = project {
            if selection.thinking.is_some() {
                return Err("项目沿用对应角色的思考等级。".into());
            }
            let models = self.projects.entry(id.to_owned()).or_default();
            match role {
                ModelRole::Lead => models.lead = selection.model,
                ModelRole::Worker => models.worker = selection.model,
                ModelRole::Hub => return Err("项目可指定项目主控和执行 Agent 的模型。".into()),
            }
            if models.is_empty() {
                self.projects.remove(id);
            }
        } else {
            let slot = match role {
                ModelRole::Hub => &mut self.hub,
                ModelRole::Lead => &mut self.lead,
                ModelRole::Worker => &mut self.worker,
            };
            *slot = Some(selection);
            self.list_default_worker();
        }
        Ok(())
    }

    /// The default worker used to be set apart from the list. Moves it to the front of the list.
    fn list_default_worker(&mut self) {
        if let Some(RoleModel {
            model: Some(model),
            thinking,
        }) = &self.worker
        {
            put_first(&mut self.workers, model, *thinking);
            self.worker = None;
        }
    }

    /// Replaces the whole list.
    fn set_workers(&mut self, mut list: Vec<WorkerModel>) -> Result<(), String> {
        if list.len() > MAX_WORKER_MODELS {
            return Err(format!("最多 {MAX_WORKER_MODELS} 个模型。"));
        }
        for entry in &mut list {
            entry.note = entry.note.split_whitespace().collect::<Vec<_>>().join(" ");
            if entry.note.chars().count() > 200 {
                return Err("说明最多 200 个字。".into());
            }
            entry.tags = worker_tags(&entry.tags)?;
        }
        if (1..list.len()).any(|at| list[..at].iter().any(|used| used.model == list[at].model)) {
            return Err("这个模型已在名单里。".into());
        }
        self.workers = list;
        Ok(())
    }
}

impl PlanProfile {
    // Before 1213aa every Codex list was compiled in, never fetched.
    fn restore_catalog(&mut self) {
        if self.route != LoginRoute::Codex {
            return;
        }
        if self.catalog_source == CatalogSource::Builtin || self.models.is_empty() {
            self.models = chatgpt_auth::codex_fallback_models();
            self.catalog_source = CatalogSource::Builtin;
        } else {
            self.catalog_source = CatalogSource::Cached;
        }
        self.roles.normalize(&self.models);
    }

    fn catalog_for_login(
        identity: &Identity,
        models: Vec<PlanModel>,
        previous: Option<&Self>,
    ) -> (Vec<PlanModel>, CatalogSource) {
        if identity.route() != LoginRoute::Codex || !models.is_empty() {
            return (models, CatalogSource::Online);
        }
        if let Some(old) = previous
            && old.identity.same_codex_account(identity)
            && old.catalog_source != CatalogSource::Builtin
            && !old.models.is_empty()
        {
            return (old.models.clone(), CatalogSource::Cached);
        }
        (
            chatgpt_auth::codex_fallback_models(),
            CatalogSource::Builtin,
        )
    }

    fn model(&self, name: &str) -> Value {
        json!({"provider": self.id, "id":name})
    }

    fn model_catalog(&self) -> Vec<Value> {
        self.models
            .iter()
            .map(|model| {
                // The plan lists `none` where thinking can be turned off. No list says nothing.
                let efforts = &model.reasoning_levels;
                let always = !efforts.is_empty() && !efforts.iter().any(|effort| effort == "none");
                let levels = level_map(efforts, always);
                json!({
                    "id":model.id, "name":model.name, "contextWindow":model.context_window,
                    "maxTokens":chatgpt_auth::MAX_TOKENS.min(model.context_window.saturating_sub(1)),
                    "input":if model.accepts_images(self.route) { json!(["text","image"]) } else { json!(["text"]) },
                    "cost":{}, "thinkingLevelMap":levels,
                })
            })
            .collect()
    }
}

#[derive(Clone, Copy, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum ApprovalMode {
    #[default]
    Ask,
    Plan,
    Edits,
    Full,
}

#[derive(Clone, Copy, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum HubDispatchMode {
    #[default]
    Confirm,
    Auto,
}

#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct WebSearchPreferences {
    enabled: bool,
    key_ref: Option<String>,
    key_hint: String,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct Settings {
    #[serde(rename = "provider", skip_serializing_if = "Option::is_none")]
    legacy_provider: Option<Provider>,
    providers: Vec<Provider>,
    active_provider: Option<String>,
    model_preferences: ModelPreferences,
    context_windows: BTreeMap<String, BTreeMap<String, u64>>,
    chatgpt_accounts: Vec<PlanProfile>,
    active_chatgpt: Option<String>,
    projects: Vec<Project>,
    workspace: Workspace,
    approval_mode: ApprovalMode,
    worker_limit: u8,
    requirement_limit: u16,
    command_limit: u16,
    provider_limits: BTreeMap<String, usize>,
    hub_dispatch: HubDispatchMode,
    web_search: WebSearchPreferences,
    #[serde(skip_serializing_if = "Option::is_none")]
    linked_skill_sources: Option<BTreeMap<String, bool>>,
    #[serde(skip_serializing_if = "McpPreferences::is_empty")]
    mcp_preferences: McpPreferences,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            legacy_provider: None,
            providers: Vec::new(),
            active_provider: None,
            model_preferences: ModelPreferences::default(),
            context_windows: BTreeMap::new(),
            chatgpt_accounts: Vec::new(),
            active_chatgpt: None,
            projects: Vec::new(),
            workspace: Workspace::default(),
            approval_mode: ApprovalMode::default(),
            worker_limit: 3,
            requirement_limit: 0,
            command_limit: 0,
            provider_limits: BTreeMap::new(),
            hub_dispatch: HubDispatchMode::default(),
            web_search: WebSearchPreferences::default(),
            linked_skill_sources: None,
            mcp_preferences: McpPreferences::default(),
        }
    }
}

impl Settings {
    fn remove_plan(&mut self, id: &str) -> Option<PlanProfile> {
        let index = self
            .chatgpt_accounts
            .iter()
            .position(|profile| profile.id == id)?;
        let profile = self.chatgpt_accounts.remove(index);
        if self.active_chatgpt.as_deref() == Some(id) {
            self.active_chatgpt = None;
        }
        self.context_windows.remove(id);
        let prefs = &mut self.model_preferences;
        let clear = |slot: &mut Option<SelectedModel>| {
            if slot.as_ref().is_some_and(|model| model.provider == id) {
                *slot = None;
            }
        };
        clear(&mut prefs.fallback);
        for role in [&mut prefs.hub, &mut prefs.lead, &mut prefs.worker]
            .into_iter()
            .flatten()
        {
            clear(&mut role.model);
        }
        prefs.workers.retain(|entry| entry.model.provider != id);
        prefs.projects.retain(|_, project| {
            clear(&mut project.lead);
            clear(&mut project.worker);
            !project.is_empty()
        });
        Some(profile)
    }

    fn upgrade_provider(&mut self) {
        if let Some(provider) = self.legacy_provider.take()
            && !self
                .providers
                .iter()
                .any(|existing| existing.id == provider.id)
        {
            self.active_provider
                .get_or_insert_with(|| provider.id.clone());
            self.providers.insert(0, provider);
        }
    }

    #[cfg(any(target_os = "macos", windows))]
    fn reconcile_credentials(&mut self, missing: impl Fn(Purpose, &str) -> bool) {
        // References from older builds cannot authorize a connection in a new store.
        for provider in &mut self.providers {
            if provider
                .key_ref
                .as_deref()
                .is_some_and(|id| missing(Purpose::Model, id))
            {
                provider.disconnect();
            }
        }
        if self
            .web_search
            .key_ref
            .as_deref()
            .is_some_and(|id| missing(Purpose::Search, id))
        {
            self.web_search = WebSearchPreferences::default();
        }
    }

    fn preferred_provider(&self) -> Option<&Provider> {
        self.active_provider
            .as_deref()
            .and_then(|id| self.providers.iter().find(|provider| provider.id == id))
            .or_else(|| self.providers.first())
    }

    fn ready_provider(&self, catalog: &Value) -> Option<&Provider> {
        let ready = |provider: &&Provider| {
            catalog
                .as_array()
                .into_iter()
                .flatten()
                .any(|route| route["id"] == provider.id)
        };
        self.preferred_provider()
            .filter(ready)
            .or_else(|| self.providers.iter().find(ready))
    }
}

struct Active {
    settings: Settings,
    runtime: Value,
    issue: Option<String>,
    plan_sessions: HashMap<String, Arc<PlanSession>>,
    picked_projects: BTreeSet<PathBuf>,
}

impl Active {
    /// Settings ready for a new model choice, once the project and the model are known to exist.
    fn model_change(
        &self,
        project: Option<&str>,
        selection: &RoleModel,
    ) -> Result<Settings, String> {
        let settings = &self.settings;
        if let Some(id) = project
            && !settings
                .projects
                .iter()
                .any(|project| project.id == id && settings.workspace.visible(project))
        {
            return Err("项目已取消登记。".into());
        }
        if let Some(model) = &selection.model {
            model.validate(&self.runtime)?;
        }
        Ok(settings.clone())
    }
}

pub(crate) struct PreviewSettings {
    file: PathBuf,
    hub: PathBuf,
    proxy: ModelProxy,
    active: Mutex<Active>,
    capabilities: Option<filo_agent_lib::PreviewCapabilities>,
    mcp_oauth: Option<McpOAuth>,
    pub(crate) chatgpt_auth: ChatGptAuth,
}

impl Models {
    fn validate(&mut self) -> Result<(), String> {
        let parsed = Url::parse(self.base_url.trim()).map_err(|_| "请输入完整的 API 地址。")?;
        if !matches!(parsed.scheme(), "https" | "http")
            || parsed.host().is_none()
            || !parsed.username().is_empty()
            || parsed.password().is_some()
            || parsed.query().is_some()
            || parsed.fragment().is_some()
        {
            return Err("API 地址须使用 HTTP 或 HTTPS，请去除账号、查询参数和片段。".into());
        }
        self.base_url = parsed.as_str().trim_end_matches('/').to_owned();
        for model in [
            &mut self.hub_model,
            &mut self.lead_model,
            &mut self.worker_model,
        ] {
            *model = model.trim().to_owned();
            if model.is_empty() || model.len() > 256 || model.chars().any(char::is_control) {
                return Err("请填写三个角色的模型 ID，每个 ID 最多 256 字节。".into());
            }
        }
        if !valid_window(self.context_window, self.max_tokens) {
            return Err("最大输出必须小于上下文窗口，且两项均须为有效的 token 数。".into());
        }
        Ok(())
    }

    fn check_key_transport(&self) -> Result<(), String> {
        let url = Url::parse(&self.base_url).map_err(|_| "API 地址无效。")?;
        let loopback = url.host_str().is_some_and(|host| {
            host == "localhost"
                || host == "[::1]"
                || host
                    .parse::<std::net::IpAddr>()
                    .is_ok_and(|ip| ip.is_loopback())
        });
        if url.scheme() != "https" && !loopback {
            return Err("使用 API Key 时，请填写 HTTPS 地址或本机回环地址。".into());
        }
        Ok(())
    }

    fn origin(&self) -> Option<String> {
        Url::parse(&self.base_url)
            .ok()
            .map(|url| url.origin().ascii_serialization())
    }
}

impl Provider {
    fn disconnect(&mut self) {
        self.key_ref = None;
        self.needs_key = true;
        self.device_login = false;
        self.route = new_model_route();
        let mut catalog = self.catalog();
        catalog.enabled = false;
        self.catalog = Some(catalog);
    }

    fn catalog(&self) -> CustomCatalog {
        self.catalog
            .clone()
            .unwrap_or_else(|| CustomCatalog::legacy(&self.models))
    }

    fn view(&self) -> Value {
        let mut view = serde_json::to_value(&self.models).expect("Serializable model settings");
        view["id"] = json!(self.id);
        view["revision"] = json!(self.revision);
        view["hasKey"] = json!(self.key_ref.is_some());
        view["needsKey"] = json!(self.needs_key);
        view["awsIam"] = json!(self.aws_iam);
        view["deviceLogin"] = json!(self.device_login);
        view["catalog"] = json!(self.catalog());
        view
    }

    fn compatibility_view(&self) -> Value {
        let mut view = self.view();
        view["id"] = json!(self.route);
        view
    }

    fn matches(&self, id: &str) -> bool {
        self.id == id || self.route == id
    }

    fn input(&self) -> Result<Option<ProviderInput>, String> {
        let models = &self.models;
        let catalog = self.catalog();
        let models_json: Vec<_> = catalog
            .models
            .iter()
            .filter(|model| model.enabled)
            .map(|model| {
                let mut item = model.for_agent();
                if let Some(api) = model.api {
                    item["api"] = json!(api);
                }
                if matches!(
                    models.api,
                    Api::AzureOpenaiCompletions | Api::AzureOpenaiResponses
                ) && !model.deployment.is_empty()
                {
                    item["deployment"] = json!(model.deployment);
                }
                item
            })
            .collect();
        if self.needs_key || !catalog.enabled || models_json.is_empty() {
            return Ok(None);
        }
        if self.key_ref.is_some() {
            models.check_key_transport()?;
        }
        let secret = read_key(self.key_ref.as_deref())?;
        let input = |key| {
            ProviderInput::preview(
                self.route.clone(),
                models.api,
                models.base_url.clone(),
                key,
                models_json,
            )
            .owned_by(self.id.clone())
        };
        if !self.device_login {
            return Ok(Some(input(secret)));
        }
        let profile = device::for_route(&models.base_url, models.api)
            .ok_or("此版本未配置该服务的设备登录，请改用 API 凭据或安装已配置的版本。")?;
        let session = device::Session::restore(
            profile,
            self.key_ref.as_deref().ok_or("请重新登录。")?,
            &secret,
            replace_device_key,
        )?;
        Ok(Some(input(String::new()).with_device(session)))
    }

    fn model(&self, name: &str) -> Value {
        json!({"provider":self.id,"id":name})
    }
}

// A refresh racing a provider deletion must never recreate its retired key.
static KEY_UPDATE: std::sync::Mutex<()> = std::sync::Mutex::new(());

fn replace_device_key(reference: &str, previous: &str, next: &str) -> Result<(), &'static str> {
    let _guard = KEY_UPDATE.lock().unwrap_or_else(|e| e.into_inner());
    if read_key(Some(reference)).as_deref().ok() != Some(previous) {
        return Err("账号授权已变更，请重新登录。");
    }
    save_key(reference, next).map_err(|_| "无法保存续期后的凭据，请重新登录。")
}

#[cfg(not(any(target_os = "macos", windows)))]
fn read_key(reference: Option<&str>) -> Result<String, String> {
    if reference.is_none() {
        Ok(String::new())
    } else {
        Err("此平台的预览尚未接入凭据存储。".into())
    }
}

#[cfg(not(any(target_os = "macos", windows)))]
fn save_key(_: &str, _: &str) -> Result<(), String> {
    Err("此平台的预览尚未接入凭据存储。".into())
}

#[cfg(not(any(target_os = "macos", windows)))]
fn remove_key(_: &str) -> io::Result<()> {
    Err(io::ErrorKind::Unsupported.into())
}

#[cfg(any(target_os = "macos", windows))]
use crate::local_credentials::Purpose;
#[cfg(any(target_os = "macos", windows))]
fn read_local_key(purpose: Purpose, reference: Option<&str>) -> Result<String, String> {
    let Some(reference) = reference else {
        return Ok(String::new());
    };
    let key = purpose
        .read(reference)
        .ok()
        .flatten()
        .ok_or("无法读取本机凭据，请重新填写或登录。")?;
    String::from_utf8(key).map_err(|_| "本机凭据无效，请重新填写或登录。".into())
}

#[cfg(any(target_os = "macos", windows))]
fn read_key(reference: Option<&str>) -> Result<String, String> {
    read_local_key(Purpose::Model, reference)
}
#[cfg(any(target_os = "macos", windows))]
fn save_key(reference: &str, key: &str) -> Result<(), String> {
    Purpose::Model
        .save(reference, key.as_bytes())
        .map_err(|_| "无法保存模型凭据。".into())
}
#[cfg(any(target_os = "macos", windows))]
fn remove_key(reference: &str) -> io::Result<()> {
    let _guard = KEY_UPDATE.lock().unwrap_or_else(|e| e.into_inner());
    Purpose::Model.remove(reference)
}

fn retire_key(reference: Option<&str>) {
    if let Some(reference) = reference {
        let _ = remove_key(reference);
    }
}

fn provider_origins(active: &Active) -> BTreeMap<String, usize> {
    let custom = active
        .settings
        .providers
        .iter()
        .map(|provider| provider.models.base_url.as_str());
    let plans = active
        .plan_sessions
        .values()
        .map(|session| session.resource());
    custom
        .chain(plans)
        .filter_map(|base| Url::parse(base).ok())
        .map(|url| {
            (
                url.origin().ascii_serialization(),
                default_request_limit(&url),
            )
        })
        .collect()
}

fn public(active: &Active) -> Value {
    let limits: Vec<_> = provider_origins(active)
        .into_iter()
        .map(|(origin, default)| {
            let limit = active
                .settings
                .provider_limits
                .get(&origin)
                .copied()
                .unwrap_or(0);
            json!({"origin":origin, "defaultLimit":default, "limit":limit})
        })
        .collect();
    let workspace = &active.settings.workspace;
    let available_root = workspace.available_root().is_some();
    let projects: Vec<_> = active
        .settings
        .projects
        .iter()
        .filter(|project| workspace.visible(project))
        .map(Project::view)
        .collect();
    let valid = projects
        .iter()
        .any(|project| project["enabled"] == true && project["missing"] == false);
    let missing_project = projects.iter().any(|project| project["missing"] == true);
    let issue = active
        .issue
        .as_deref()
        .or(missing_project.then_some("部分项目目录已不可用，请更新项目登记。"));
    let selected_plan = active.settings.active_chatgpt.as_deref().and_then(|id| {
        active
            .settings
            .chatgpt_accounts
            .iter()
            .find(|profile| profile.id == id)
    });
    let selected_status = selected_plan.map(|profile| {
        active
            .plan_sessions
            .get(&profile.id)
            .map_or(PlanAccess::NeedsLogin, |session| session.status())
    });
    let ready_provider = active.settings.ready_provider(&active.runtime["providers"]);
    let provider = ready_provider.or_else(|| active.settings.preferred_provider());
    let model_ready = !active.runtime["dispatch"].is_null()
        && selected_status.is_none_or(|status| status == PlanAccess::Connected);
    let runtime_models = if let Some(profile) = selected_plan {
        let mut value = serde_json::to_value(&profile.roles).expect("Serializable model roles");
        let context = profile
            .models
            .iter()
            .find(|model| model.id == profile.roles.hub_model)
            .map_or(chatgpt_auth::CONTEXT_WINDOW, |model| model.context_window);
        value["contextWindow"] = json!(context);
        value["maxTokens"] = json!(chatgpt_auth::MAX_TOKENS.min(context.saturating_sub(1)));
        Some(value)
    } else {
        provider.map(|provider| json!({
            "hubModel":provider.models.hub_model, "leadModel":provider.models.lead_model,
            "workerModel":provider.models.worker_model,
            "contextWindow":provider.models.context_window, "maxTokens":provider.models.max_tokens,
        }))
    };
    let accounts: Vec<_> = active.settings.chatgpt_accounts.iter().map(|profile| {
        let status = active.plan_sessions.get(&profile.id)
            .map_or("needs-login", |session| session.status().status());
        json!({
            "id":profile.id,"email":profile.identity.email,"route":profile.route,"status":status,"models":profile.models,
            "catalogSource":profile.catalog_source,
            "hubModel":profile.roles.hub_model,"leadModel":profile.roles.lead_model,
            "workerModel":profile.roles.worker_model,
        })
    }).collect();
    let issue = selected_status
        .filter(|status| *status != PlanAccess::Connected)
        .map(PlanAccess::message)
        .or(issue);
    json!({
        "provider":provider.map(Provider::compatibility_view),
        "providers":active.settings.providers.iter().map(Provider::view).collect::<Vec<_>>(),
        "deviceLogins":device::published(),
        "activeProviderId":ready_provider.map(|provider| &provider.id),
        "modelPreferences":active.settings.model_preferences,
        "contextWindows":active.settings.context_windows,
        "projects":projects,
        "archivedProjects":active.settings.projects.iter().filter(|project| project.archived).map(Project::view).collect::<Vec<_>>(),
        "workspaceRoot":workspace.root,
        "workspaceAvailable":available_root,
        "pendingProjects":workspace.pending(&active.settings.projects, &active.picked_projects),
        "chatGpt":{"available":chatgpt_auth::AVAILABLE,"activeId":active.settings.active_chatgpt,"accounts":accounts},
        "runtimeModels":runtime_models,
        "modelReady":model_ready,
        "dispatchReady":valid || available_root,
        "approvalMode":active.settings.approval_mode,
        "workerLimit":active.settings.worker_limit,
        "requirementLimit":active.settings.requirement_limit,
        "commandLimit":active.settings.command_limit,
        "providerLimits":limits,
        "hubDispatch":active.settings.hub_dispatch,
        "configurationIssue":issue,
    })
}

impl PreviewSettings {
    #[cfg(test)]
    pub(crate) async fn open(data: &Path, hub: PathBuf) -> io::Result<Self> {
        Self::open_with_capabilities(data, hub, None).await
    }

    pub(crate) async fn open_with_capabilities(
        data: &Path,
        hub: PathBuf,
        capabilities: Option<filo_agent_lib::PreviewCapabilities>,
    ) -> io::Result<Self> {
        let file = data.join("preview-settings.json");
        let mut settings: Settings = match fs::read(&file) {
            Ok(bytes) => serde_json::from_slice(&bytes)?,
            Err(error) if error.kind() == io::ErrorKind::NotFound => Settings::default(),
            Err(error) => return Err(error),
        };
        // Older builds retained an empty account row on explicit logout. A profile
        // that still references a credential may just need reauthorization.
        let signed_out: Vec<_> = settings
            .chatgpt_accounts
            .iter()
            .filter(|profile| profile.credential_ref.is_none())
            .map(|profile| profile.id.clone())
            .collect();
        for id in &signed_out {
            settings.remove_plan(id);
        }
        for profile in &mut settings.chatgpt_accounts {
            profile.restore_catalog();
        }
        settings.upgrade_provider();
        #[cfg(any(target_os = "macos", windows))]
        settings.reconcile_credentials(Purpose::missing);
        if settings.workspace.refresh(&mut settings.projects) || !signed_out.is_empty() {
            stage(&file, &settings)?
                .persist(&file)
                .map_err(|e| e.error)?;
        }
        let proxy = ModelProxy::start(Vec::new()).await?;
        let chatgpt_auth = ChatGptAuth::open(data)?;
        let mut active = Active {
            settings,
            runtime: json!({"providers":[],"dispatch":null}),
            issue: None,
            plan_sessions: HashMap::new(),
            picked_projects: BTreeSet::new(),
        };
        for provider in &active.settings.providers {
            match provider.input().and_then(|input| {
                input.map_or(Ok(()), |input| {
                    proxy.add(input).map_err(|error| error.to_string())
                })
            }) {
                Ok(()) => {}
                Err(error) => active.issue = Some(error),
            }
        }
        for profile in &active.settings.chatgpt_accounts {
            if profile.route == profile.identity.route()
                && let Some(reference) = &profile.credential_ref
                && let Ok(session) = PlanSession::load(
                    chatgpt_auth.client.clone(),
                    profile.identity.clone(),
                    reference.clone(),
                )
            {
                if session.status() == PlanAccess::Connected && !profile.models.is_empty() {
                    proxy.update_plan(
                        profile.id.clone(),
                        profile.model_catalog(),
                        Arc::clone(&session),
                    )?;
                }
                active.plan_sessions.insert(profile.id.clone(), session);
            }
        }
        let mcp_oauth = if capabilities.is_some() {
            Some(
                McpOAuth::start(cfg!(test) || std::env::var_os("FILO_PREVIEW_TEST_DATA").is_some())
                    .await?,
            )
        } else {
            None
        };
        proxy.apply_limits(&active.settings.provider_limits);
        active.runtime = configuration(
            &proxy,
            &hub,
            &active.settings,
            capabilities.as_ref(),
            mcp_oauth.as_ref(),
        );
        Ok(Self {
            file,
            hub,
            proxy,
            active: Mutex::new(active),
            capabilities,
            mcp_oauth,
            chatgpt_auth,
        })
    }

    pub(crate) fn bootstrap(&self) -> Option<Value> {
        let active = self
            .active
            .try_lock()
            .expect("Bootstrap configuration precedes UI commands");
        (!active.runtime["dispatch"].is_null()
            || active.runtime["providers"]
                .as_array()
                .is_some_and(|rows| !rows.is_empty())
            || !active.runtime["capabilities"].is_null()
            || active
                .settings
                .projects
                .iter()
                .any(|project| project.archived))
        .then(|| active.runtime.clone())
    }

    /// The folders whose images a message may show by itself.
    pub(crate) async fn preview_roots(&self) -> Vec<PathBuf> {
        let active = self.active.lock().await;
        let workspace = &active.settings.workspace;
        workspace
            .available_root()
            .map(Path::to_path_buf)
            .into_iter()
            .chain(
                active
                    .settings
                    .projects
                    .iter()
                    .filter(|project| workspace.visible(project))
                    .map(|project| project.cwd.clone()),
            )
            .collect()
    }

    pub(crate) async fn view(&self) -> Value {
        let active = self.active.lock().await;
        public(&active)
    }

    pub(crate) async fn refresh_workspace(&self, core: Arc<CoreProcess>) -> Result<Value, String> {
        let mut active = self.active.lock().await;
        let mut next = active.settings.clone();
        if next.workspace.refresh(&mut next.projects) {
            return self.commit(&mut active, next, core).await;
        }
        let runtime = configuration(
            &self.proxy,
            &self.hub,
            &active.settings,
            self.capabilities.as_ref(),
            self.mcp_oauth.as_ref(),
        );
        if active.runtime["dispatch"] != runtime["dispatch"]
            || active.runtime["capabilities"] != runtime["capabilities"]
        {
            install(core, runtime.clone()).await?;
            active.runtime = runtime;
        }
        Ok(public(&active))
    }

    pub(crate) async fn set_linked_skill_source(
        &self,
        id: &str,
        enabled: bool,
        core: Arc<CoreProcess>,
    ) -> Result<(), String> {
        if !["codex", "claude"].contains(&id) {
            return Err("未知的技能来源。".into());
        }
        let mut active = self.active.lock().await;
        let mut next = active.settings.clone();
        next.linked_skill_sources
            .get_or_insert_with(|| {
                self.capabilities
                    .as_ref()
                    .map(filo_agent_lib::PreviewCapabilities::legacy_sources)
                    .unwrap_or_default()
            })
            .insert(id.to_owned(), enabled);
        self.commit(&mut active, next, core).await.map(|_| ())
    }

    fn mcp_scope<'a>(active: &'a Active, project_id: Option<&str>) -> Result<&'a Value, String> {
        let catalog = &active.runtime["capabilities"];
        if let Some(id) = project_id {
            if !active.settings.projects.iter().any(|project| {
                project.id == id
                    && project.enabled
                    && project.available()
                    && active.settings.workspace.visible(project)
            }) {
                return Err("MCP 所在项目已不可用。".into());
            }
            catalog["projects"]
                .as_array()
                .and_then(|projects| projects.iter().find(|project| project["id"] == id))
                .ok_or_else(|| "MCP 所在项目已不可用。".into())
        } else {
            Ok(&catalog["user"])
        }
    }

    pub(crate) async fn set_mcp_preference(
        &self,
        project_id: Option<&str>,
        server: &str,
        update: McpPreference,
        core: Arc<CoreProcess>,
    ) -> Result<(), String> {
        if update.enabled.is_none() && update.exposure.is_none() {
            return Err("请选择要修改的 MCP 设置。".into());
        }
        let mut active = self.active.lock().await;
        let scope = Self::mcp_scope(&active, project_id)?;
        if project_id.is_some() && scope["trusted"] != true {
            return Err("请先信任该项目，再修改项目的 MCP 设置。".into());
        }
        if !scope["mcp"]
            .as_array()
            .is_some_and(|rows| rows.iter().any(|row| row["name"] == server))
        {
            return Err("找不到该 MCP 服务器。".into());
        }
        let mut next = active.settings.clone();
        let settings = if let Some(id) = project_id {
            next.mcp_preferences
                .projects
                .entry(id.to_owned())
                .or_default()
        } else {
            &mut next.mcp_preferences.user
        };
        let preference = settings.entry(server.to_owned()).or_default();
        preference.enabled = update.enabled.or(preference.enabled);
        preference.exposure = update.exposure.or(preference.exposure);
        self.commit(&mut active, next, core).await.map(|_| ())
    }

    pub(crate) async fn mcp_account(
        &self,
        project_id: Option<&str>,
        server: &str,
    ) -> Result<Arc<Account>, String> {
        let active = self.active.lock().await;
        let scope = Self::mcp_scope(&active, project_id)?;
        let row = scope["mcp"]
            .as_array()
            .and_then(|rows| rows.iter().find(|row| row["name"] == server))
            .ok_or("找不到该 MCP 服务器。")?;
        let url = row["spec"]["url"]
            .as_str()
            .ok_or("此服务器当前无法授权。")?;
        self.mcp_oauth
            .as_ref()
            .and_then(|oauth| oauth.account(url))
            .ok_or_else(|| "此服务器没有可用的 OAuth 授权入口。".into())
    }

    pub(crate) fn cancel_mcp_login(&self, login_id: &str) -> bool {
        self.mcp_oauth
            .as_ref()
            .is_some_and(|oauth| oauth.cancel(login_id))
    }

    pub(crate) async fn plan_identity(&self, id: &str) -> Result<Identity, String> {
        let active = self.active.lock().await;
        active
            .settings
            .chatgpt_accounts
            .iter()
            .find(|item| item.id == id)
            .map(|profile| profile.identity.clone())
            .ok_or_else(|| "找不到该 ChatGPT 账号。".into())
    }

    pub(crate) async fn save_chatgpt(
        &self,
        signed: SignIn,
        core: Arc<CoreProcess>,
    ) -> Result<Value, String> {
        let SignIn {
            identity,
            tokens,
            models,
            notice,
        } = signed;
        let mut active = self.active.lock().await;
        let mut next = active.settings.clone();
        let previous = next
            .chatgpt_accounts
            .iter()
            .find(|item| match identity.route() {
                LoginRoute::Official => item.identity.client_id == identity.client_id,
                LoginRoute::Codex => item.identity.same_codex_account(&identity),
            });
        if previous.is_some_and(|item| item.identity.subject != identity.subject) {
            return Err("授权客户端已关联其他账号。".into());
        }
        let (models, catalog_source) = PlanProfile::catalog_for_login(&identity, models, previous);
        let mut roles = previous.map_or_else(PlanRoles::default, |item| item.roles.clone());
        let id = previous.map_or_else(
            || format!("chatgpt-{}", Uuid::new_v4()),
            |item| item.id.clone(),
        );
        let reference = Uuid::new_v4().to_string();
        roles.normalize(&models);
        let can_use = identity.permitted(&tokens) && !models.is_empty();
        let session = chatgpt_auth::store_session(
            self.chatgpt_auth.client.clone(),
            identity.clone(),
            reference.clone(),
            tokens,
        )?;
        let profile = PlanProfile {
            catalog_source,
            route: identity.route(),
            id: id.clone(),
            identity,
            credential_ref: Some(reference),
            roles,
            models,
        };
        let route = if can_use {
            match self
                .proxy
                .update_plan(id.clone(), profile.model_catalog(), Arc::clone(&session))
            {
                Ok(route) => route,
                Err(_) => {
                    session.retire().await;
                    return Err("无法登记 ChatGPT 套餐模型。".into());
                }
            }
        } else {
            self.proxy.take(&id)
        };
        if let Some(current) = next.chatgpt_accounts.iter_mut().find(|item| item.id == id) {
            *current = profile;
        } else {
            next.chatgpt_accounts.push(profile);
        }
        if can_use {
            next.active_chatgpt = Some(id.clone());
        }
        let old_session = active
            .plan_sessions
            .insert(id.clone(), Arc::clone(&session));
        match self.commit(&mut active, next, core).await {
            Ok(mut result) => {
                drop(active);
                if let Some(old) = old_session {
                    old.retire().await;
                }
                result["notice"] = json!(notice);
                result["signedInAccountId"] = json!(id);
                Ok(result)
            }
            Err(error) => {
                self.proxy.restore(&id, route);
                if let Some(old) = old_session {
                    active.plan_sessions.insert(id, old);
                } else {
                    active.plan_sessions.remove(&id);
                }
                session.retire().await;
                Err(error)
            }
        }
    }

    pub(crate) async fn select_chatgpt(
        &self,
        id: Option<String>,
        core: Arc<CoreProcess>,
    ) -> Result<Value, String> {
        let mut active = self.active.lock().await;
        let mut next = active.settings.clone();
        if let Some(id) = id.as_deref() {
            let can_use = active
                .plan_sessions
                .get(id)
                .is_some_and(|session| session.status() == PlanAccess::Connected)
                && next
                    .chatgpt_accounts
                    .iter()
                    .any(|profile| profile.id == id && !profile.models.is_empty());
            if !can_use {
                return Err("此账号暂时没有可用的 ChatGPT 套餐模型。".into());
            }
        } else if next.ready_provider(&active.runtime["providers"]).is_none() {
            return Err("请先配置兼容 API 供应商。".into());
        }
        next.active_chatgpt = id;
        self.commit(&mut active, next, core).await
    }

    pub(crate) async fn save_chatgpt_roles(
        &self,
        id: &str,
        roles: PlanRoles,
        core: Arc<CoreProcess>,
    ) -> Result<Value, String> {
        let mut active = self.active.lock().await;
        let mut next = active.settings.clone();
        let profile = next
            .chatgpt_accounts
            .iter_mut()
            .find(|item| item.id == id)
            .ok_or("找不到该 ChatGPT 账号。")?;
        if !roles
            .values()
            .iter()
            .all(|role| profile.models.iter().any(|model| model.id == *role))
        {
            return Err("请从此账号的可用模型中选择。".into());
        }
        profile.roles = roles;
        self.commit(&mut active, next, core).await
    }

    pub(crate) async fn save_role_model(
        &self,
        role: ModelRole,
        project_id: Option<&str>,
        selection: RoleModel,
        core: Arc<CoreProcess>,
    ) -> Result<Value, String> {
        let mut active = self.active.lock().await;
        let mut next = active.model_change(project_id, &selection)?;
        next.model_preferences.set(role, project_id, selection)?;
        let result = self.commit(&mut active, next, Arc::clone(&core)).await?;
        // Hub and project sessions follow these preferences, so open ones take the change now.
        if matches!(role, ModelRole::Hub | ModelRole::Lead) {
            let _ = tauri::async_runtime::spawn_blocking(move || {
                core.request("host/model/preferences/refresh".into(), json!({}))
            })
            .await;
        }
        Ok(result)
    }

    pub(crate) async fn save_worker_models(
        &self,
        workers: Vec<WorkerModel>,
        core: Arc<CoreProcess>,
    ) -> Result<Value, String> {
        let mut active = self.active.lock().await;
        let mut next = active.settings.clone();
        // One already listed may be unavailable for now. It must not block editing the others.
        let listed = &next.model_preferences.workers;
        for entry in &workers {
            // Another agent is not a provider here: the core finds it on this computer.
            if !EXTERNAL_AGENTS
                .iter()
                .any(|agent| agent.id == entry.model.provider)
                && !listed.iter().any(|used| used.model == entry.model)
            {
                entry.model.validate(&active.runtime)?;
            }
        }
        next.model_preferences.set_workers(workers)?;
        self.commit(&mut active, next, core).await
    }

    pub(crate) async fn save_fallback_model(
        &self,
        model: Option<SelectedModel>,
        core: Arc<CoreProcess>,
    ) -> Result<Value, String> {
        let mut active = self.active.lock().await;
        if let Some(model) = &model {
            model.validate(&active.runtime)?;
        }
        let mut next = active.settings.clone();
        next.model_preferences.fallback = model;
        self.commit(&mut active, next, core).await
    }

    pub(crate) async fn save_context_window(
        &self,
        model: SelectedModel,
        tokens: Option<u64>,
        core: Arc<CoreProcess>,
    ) -> Result<Value, String> {
        let mut active = self.active.lock().await;
        let entry = model
            .entry(&active.runtime)
            .ok_or("请从当前启用的供应商中选择模型。")?;
        let mut next = active.settings.clone();
        if let Some(tokens) = tokens {
            if !context_window_allowed(tokens, &entry["contextWindow"]) {
                return Err("请选择当前模型支持的上下文档位。".into());
            }
            next.context_windows
                .entry(model.provider)
                .or_default()
                .insert(model.id, tokens);
        } else if let Some(windows) = next.context_windows.get_mut(&model.provider) {
            windows.remove(&model.id);
            if windows.is_empty() {
                next.context_windows.remove(&model.provider);
            }
        }
        self.commit(&mut active, next, core).await
    }

    pub(crate) async fn refresh_chatgpt(
        &self,
        id: &str,
        core: Arc<CoreProcess>,
    ) -> Result<Value, String> {
        let session = self
            .active
            .lock()
            .await
            .plan_sessions
            .get(id)
            .cloned()
            .ok_or("请先授权此账号。")?;
        // Serialize startup and manual refresh for this account only. Do not
        // hold the global settings lock while waiting for the provider.
        let _refresh = session.catalog_refresh.lock().await;
        let models = session.models().await;
        let mut active = self.active.lock().await;
        if !active
            .plan_sessions
            .get(id)
            .is_some_and(|current| Arc::ptr_eq(&session, current))
        {
            return Err("账号已切换，请重新刷新。".into());
        }
        let mut next = active.settings.clone();
        let profile = next
            .chatgpt_accounts
            .iter_mut()
            .find(|item| item.id == id)
            .ok_or("找不到该 ChatGPT 账号。")?;
        profile.models = match models {
            Ok(models) => models,
            Err(error) => {
                if session.is_codex()
                    && let Some(current) = active
                        .settings
                        .chatgpt_accounts
                        .iter_mut()
                        .find(|account| account.id == id)
                    && current.catalog_source == CatalogSource::Online
                {
                    current.catalog_source = CatalogSource::Cached;
                }
                return Err(error);
            }
        };
        profile.catalog_source = CatalogSource::Online;
        profile.roles.normalize(&profile.models);
        let route = if profile.models.is_empty() {
            self.proxy.take(id)
        } else {
            self.proxy
                .update_plan(id.to_owned(), profile.model_catalog(), Arc::clone(&session))
                .map_err(|_| "无法登记 ChatGPT 套餐模型。")?
        };
        let result = self.commit(&mut active, next, core).await;
        if result.is_err() {
            self.proxy.restore(id, route);
        }
        result
    }

    pub(crate) async fn refresh_saved_chatgpt(
        &self,
        core: Arc<CoreProcess>,
        mut notify: impl FnMut(),
    ) {
        let ids: Vec<_> = {
            let active = self.active.lock().await;
            active
                .plan_sessions
                .iter()
                .filter(|(_, session)| session.status() == PlanAccess::Connected)
                .map(|(id, _)| id.clone())
                .collect()
        };
        for id in ids {
            let _ = self.refresh_chatgpt(&id, Arc::clone(&core)).await;
            notify();
        }
    }

    pub(crate) async fn sign_out_chatgpt(
        &self,
        id: &str,
        core: Arc<CoreProcess>,
    ) -> Result<Value, String> {
        let mut active = self.active.lock().await;
        let mut next = active.settings.clone();
        let removed = next.remove_plan(id).ok_or("找不到该 ChatGPT 账号。")?;
        let reference = removed.credential_ref;
        let route = self.proxy.take(id);
        let session = active.plan_sessions.remove(id);
        match self.commit(&mut active, next, core).await {
            Ok(_) => {}
            Err(error) => {
                self.proxy.restore(id, route);
                if let Some(session) = session {
                    active.plan_sessions.insert(id.to_owned(), session);
                }
                return Err(error);
            }
        }
        drop(active);
        let disconnected = if let Some(session) = session {
            session.end().await
        } else if let Some(reference) = reference {
            chatgpt_auth::discard_session(&reference);
            false
        } else {
            true
        };
        let mut result = self.view().await;
        if removed.route == LoginRoute::Codex {
            result["notice"] = json!("已在本机退出 Codex，远端授权需在 ChatGPT 中管理。");
        } else if !disconnected {
            result["notice"] =
                json!("已停止在本机使用此账号。未能确认撤销，请在 ChatGPT 设置中断开 Filo。");
        }
        Ok(result)
    }

    pub(crate) async fn save_provider(
        &self,
        draft: ProviderDraft,
        core: Arc<CoreProcess>,
    ) -> Result<Value, String> {
        self.save_authorized_provider(draft, core, None).await
    }

    /// The revision stays: no address, key or choice of the user changes, so an open form can still
    /// be saved.
    pub(crate) async fn save_levels(
        &self,
        id: &str,
        models: Vec<ModelLevels>,
        core: Arc<CoreProcess>,
    ) -> Result<Value, String> {
        let mut active = self.active.lock().await;
        let mut next = active.settings.clone();
        let stale = "配置已改变，请刷新后重试。";
        let provider = next
            .providers
            .iter_mut()
            .find(|provider| provider.id == id)
            .ok_or(stale)?;
        let catalog = provider.catalog.as_mut().ok_or(stale)?;
        for levels in models {
            if let Some(model) = catalog
                .models
                .iter_mut()
                .find(|model| model.id == levels.id)
            {
                model.reasoning_levels = levels.levels;
                model.reasoning_always = levels.always;
            }
        }
        catalog.validate()?;
        // As with any save, a running turn stays on its route and the next one takes the new route.
        let route = new_model_route();
        provider.route = route.clone();
        if let Some(input) = provider.input()? {
            self.proxy.add(input).map_err(|error| error.to_string())?;
        }
        let result = self.commit(&mut active, next, core).await;
        if result.is_err() {
            self.proxy.remove(&route);
        }
        result
    }

    async fn save_authorized_provider(
        &self,
        mut draft: ProviderDraft,
        core: Arc<CoreProcess>,
        grant: Option<device::Grant>,
    ) -> Result<Value, String> {
        if let Some(catalog) = draft.catalog.as_mut() {
            catalog.validate()?;
            catalog.apply_roles(&mut draft.models);
        }
        draft.models.validate()?;
        let mut active = self.active.lock().await;
        let stale = "配置已改变，请刷新后重试。";
        let previous = match (draft.create, draft.expected_id.as_deref()) {
            (true, None) if draft.expected_revision.is_none() => None,
            (true, _) => return Err("新增供应商时请清除原配置的标识。".into()),
            (false, Some(id)) => {
                let provider = active
                    .settings
                    .providers
                    .iter()
                    .find(|provider| provider.matches(id))
                    .ok_or(stale)?;
                if draft
                    .expected_revision
                    .map_or(id != provider.route, |revision| {
                        revision != provider.revision
                    })
                {
                    return Err(stale.into());
                }
                Some(provider)
            }
            (false, None) if draft.expected_revision.is_none() => active
                .settings
                .ready_provider(&active.runtime["providers"])
                .or_else(|| active.settings.preferred_provider()),
            (false, None) => return Err(stale.into()),
        };
        let catalog = match draft.catalog.take() {
            Some(catalog) => catalog,
            None => {
                let mut catalog = match previous {
                    Some(provider) if provider.catalog.is_some() => {
                        let mut catalog = provider.catalog();
                        catalog.merge_legacy_roles(&provider.models, &draft.models);
                        catalog
                    }
                    _ => CustomCatalog::legacy(&draft.models),
                };
                catalog.validate()?;
                catalog.apply_roles(&mut draft.models);
                catalog
            }
        };
        let old_key = previous.and_then(|provider| provider.key_ref.clone());
        let encoded = grant.as_ref().map(device::Grant::encode).transpose()?;
        let new_key = encoded
            .as_deref()
            .or(draft.api_key.as_deref())
            .map(str::trim)
            .filter(|key| !key.is_empty());
        let needs_key = previous.is_some_and(|p| p.needs_key) && new_key.is_none();
        if needs_key && catalog.enabled {
            return Err("请填写 API Key 后再启用。".into());
        }
        let retained_key = if draft.expected_revision.is_none()
            && previous.is_some_and(|provider| {
                provider.models.base_url != draft.models.base_url
                    || provider.models.api != draft.models.api
            }) {
            // The single-provider preview form promises to clear the key on a route change.
            None
        } else {
            if old_key.is_some()
                && new_key.is_none()
                && previous.is_some_and(|provider| {
                    provider.models.origin() != draft.models.origin()
                        || provider.models.api != draft.models.api
                })
            {
                return Err("服务地址或协议已变更，请重新填写凭据。".into());
            }
            old_key.clone()
        };
        let (id, revision) = previous.map_or_else(
            || (Uuid::new_v4().to_string(), 1),
            |provider| (provider.id.clone(), provider.revision.saturating_add(1)),
        );
        let device_login = grant.is_some()
            || (new_key.is_none()
                && retained_key.is_some()
                && previous.is_some_and(|p| p.device_login));
        if device_login
            && catalog.enabled
            && device::for_route(&draft.models.base_url, draft.models.api).is_none()
        {
            return Err("当前地址不可用于设备登录，请重新填写 API 凭据。".into());
        }
        let new_ref = if let Some(key) = new_key {
            draft.models.check_key_transport()?;
            if grant.is_none() {
                draft.models.api.validate_key(&draft.models.base_url, key)?;
            }
            let reference = Uuid::new_v4().to_string();
            save_key(&reference, key)?;
            Some(reference)
        } else {
            None
        };
        let key_ref = new_ref.clone().or(retained_key);
        let replaced_key = key_ref != old_key;
        let route = new_model_route();
        let aws_iam = draft.models.api == Api::BedrockConverseStream
            && key_ref.is_some()
            && new_key.map_or_else(
                || previous.is_some_and(|p| p.aws_iam),
                |key| key.starts_with('{'),
            );
        let provider = Provider {
            id: id.clone(),
            revision,
            route: route.clone(),
            models: draft.models,
            key_ref,
            needs_key,
            aws_iam,
            device_login,
            catalog: Some(catalog),
        };
        let mut removed = Vec::new();
        let mut registered = false;
        let result = async {
            if let Some(input) = provider.input()? {
                self.proxy.add(input).map_err(|error| error.to_string())?;
                registered = true;
            } else {
                removed = self.proxy.take_custom_routes(&id);
            }
            let mut next = active.settings.clone();
            if let Some(existing) = next.providers.iter_mut().find(|existing| existing.id == id) {
                *existing = provider;
            } else {
                next.providers.push(provider);
            }
            next.active_provider.get_or_insert_with(|| id.clone());
            let mut view = self.commit(&mut active, next, core).await?;
            view["savedProviderId"] = json!(id);
            Ok(view)
        }
        .await;
        if result.is_err() {
            if registered {
                self.proxy.remove(&route);
            }
            for (id, route) in removed {
                self.proxy.restore(&id, Some(route));
            }
            retire_key(new_ref.as_deref());
        } else if replaced_key {
            retire_key(old_key.as_deref());
        }
        result
    }

    pub(crate) async fn select_provider(
        &self,
        id: &str,
        core: Arc<CoreProcess>,
    ) -> Result<Value, String> {
        let mut active = self.active.lock().await;
        if !active
            .settings
            .providers
            .iter()
            .any(|provider| provider.id == id)
            || !active.runtime["providers"]
                .as_array()
                .into_iter()
                .flatten()
                .any(|provider| provider["id"] == id)
        {
            return Err("此供应商暂时没有可用模型。".into());
        }
        let mut next = active.settings.clone();
        next.active_chatgpt = None;
        next.active_provider = Some(id.to_owned());
        self.commit(&mut active, next, core).await
    }

    pub(crate) async fn sign_out_provider(
        &self,
        id: &str,
        expected_revision: u64,
        core: Arc<CoreProcess>,
    ) -> Result<Value, String> {
        let mut active = self.active.lock().await;
        let mut next = active.settings.clone();
        let stale = "配置已改变，请刷新后重试。";
        let provider = next
            .providers
            .iter_mut()
            .find(|p| p.id == id && p.revision == expected_revision)
            .ok_or(stale)?;
        let reference = provider.key_ref.take().ok_or(stale)?;
        provider.revision = expected_revision.checked_add(1).ok_or(stale)?;
        provider.disconnect();
        if next
            .providers
            .iter()
            .any(|p| p.key_ref.as_ref() == Some(&reference))
        {
            return Err("该凭据被多条配置引用，无法单独移除。".into());
        }

        // Revoke every revision of this route before advertising the smaller
        // catalog. Keep the file until the core and settings agree on it.
        let previous = active.settings.clone();
        let routes = self.proxy.take_custom_routes(id);
        let result = self.commit(&mut active, next, Arc::clone(&core)).await;
        if result.is_ok() && remove_key(&reference).is_ok() {
            return result;
        }
        for (route, value) in routes {
            self.proxy.restore(&route, Some(value));
        }
        result?;
        // An unlink failure must not be presented as a successful sign-out.
        if self.commit(&mut active, previous, core).await.is_err() {
            self.proxy.take_custom_routes(id);
            return Err("供应商已停用，但无法移除本机凭据，请检查文件权限并刷新。".into());
        }
        Err("无法移除本机凭据，已保留原配置，请检查文件权限后重试。".into())
    }

    pub(crate) async fn remove_provider(
        &self,
        id: &str,
        expected_revision: Option<u64>,
        core: Arc<CoreProcess>,
    ) -> Result<Value, String> {
        let mut active = self.active.lock().await;
        let mut next = active.settings.clone();
        let index = next
            .providers
            .iter()
            .position(|provider| {
                provider.matches(id)
                    && expected_revision.is_none_or(|revision| revision == provider.revision)
            })
            .ok_or("配置已改变，请刷新后重试。")?;
        let provider = next.providers.remove(index);
        if next.active_provider.as_ref() == Some(&provider.id) {
            next.active_provider = None;
        }
        let removed = self.proxy.take_custom_routes(&provider.id);
        let result = self.commit(&mut active, next, core).await;
        if result.is_ok() {
            retire_key(provider.key_ref.as_deref());
        } else {
            for (id, route) in removed {
                self.proxy.restore(&id, Some(route));
            }
        }
        result
    }

    pub(crate) fn quota_changes(&self) -> tokio::sync::watch::Receiver<()> {
        self.proxy.quota_changes()
    }

    pub(crate) async fn provider_quota(
        &self,
        id: &str,
        model: &str,
        force: bool,
        cached_only: bool,
    ) -> Value {
        let route = {
            let active = self.active.lock().await;
            if let Some(provider) = active.settings.providers.iter().find(|p| p.id == id) {
                provider.route.clone()
            } else if active
                .settings
                .chatgpt_accounts
                .iter()
                .any(|account| account.id == id)
            {
                id.to_owned()
            } else {
                return Value::Null;
            }
        };
        if cached_only {
            return self.proxy.cached_quota(&route, model);
        }
        self.proxy.quota(&route, model, force).await
    }

    pub(crate) async fn test_provider_model(&self, id: &str, model: &str) -> Result<(), String> {
        let route = self
            .active
            .lock()
            .await
            .settings
            .providers
            .iter()
            .find(|provider| provider.matches(id))
            .map(|provider| provider.route.clone())
            .ok_or("配置已改变，请刷新后重试。")?;
        self.proxy.test_custom_model(&route, model).await
    }

    pub(crate) async fn choose_workspace(
        &self,
        path: PathBuf,
        core: Arc<CoreProcess>,
    ) -> Result<Value, String> {
        let mut active = self.active.lock().await;
        let mut next = active.settings.clone();
        next.workspace.choose(&path, &mut next.projects)?;
        let changed = next.workspace.root != active.settings.workspace.root;
        let view = self.commit(&mut active, next, core).await?;
        if changed && !active.picked_projects.is_empty() {
            active.picked_projects.clear();
            return Ok(public(&active));
        }
        Ok(view)
    }

    pub(crate) async fn workspace_root(&self) -> Option<PathBuf> {
        self.active
            .lock()
            .await
            .settings
            .workspace
            .available_root()
            .map(Path::to_owned)
    }

    pub(crate) async fn project_folder(&self, id: &str) -> Result<PathBuf, String> {
        let active = self.active.lock().await;
        active
            .settings
            .projects
            .iter()
            .find(|project| {
                project.id == id
                    && active.settings.workspace.visible(project)
                    && project.available()
            })
            .map(|project| project.cwd.clone())
            .ok_or_else(|| "项目未登记或目录不可用。".into())
    }

    pub(crate) async fn pick_project(&self, path: PathBuf) -> Result<Value, String> {
        let project = Project::from_path(&path)?;
        let mut active = self.active.lock().await;
        if active.settings.workspace.root.as_ref() == Some(&project.cwd) {
            return Err("请选择工作区下的项目文件夹或外部项目。".into());
        }
        if active
            .settings
            .projects
            .iter()
            .any(|entry| entry.cwd == project.cwd && entry.archived)
        {
            return Err("请先在「已归档」中恢复此项目。".into());
        }
        if !active
            .settings
            .projects
            .iter()
            .any(|entry| entry.cwd == project.cwd && active.settings.workspace.visible(entry))
        {
            active.picked_projects.insert(project.cwd);
        }
        Ok(public(&active))
    }

    pub(crate) async fn add_project(
        &self,
        path: PathBuf,
        core: Arc<CoreProcess>,
    ) -> Result<Value, String> {
        let project = Project::from_path(&path)?;
        let mut active = self.active.lock().await;
        if active.settings.workspace.root.as_ref() == Some(&project.cwd) {
            return Err("请选择工作区下的项目文件夹或外部项目。".into());
        }
        if active
            .settings
            .projects
            .iter()
            .any(|entry| entry.cwd == project.cwd && entry.archived)
        {
            return Err("请先在「已归档」中恢复此项目。".into());
        }
        if active
            .settings
            .projects
            .iter()
            .any(|entry| entry.cwd == project.cwd && active.settings.workspace.visible(entry))
        {
            return Ok(public(&active));
        }
        let mut next = active.settings.clone();
        let picked = BTreeSet::from([project.cwd]);
        let paths: Vec<_> = picked.iter().cloned().collect();
        next.workspace
            .apply(ProjectAction::Register, &paths, &mut next.projects, &picked)?;
        self.commit(&mut active, next, core).await
    }

    pub(crate) async fn apply_pending_projects(
        &self,
        paths: Vec<PathBuf>,
        action: ProjectAction,
        core: Arc<CoreProcess>,
    ) -> Result<Value, String> {
        let mut active = self.active.lock().await;
        let mut next = active.settings.clone();
        next.workspace
            .apply(action, &paths, &mut next.projects, &active.picked_projects)?;
        self.commit(&mut active, next, core).await?;
        for path in paths {
            active.picked_projects.remove(&path);
        }
        Ok(public(&active))
    }

    #[cfg(test)]
    pub(crate) async fn import_legacy_projects(
        &self,
        source: filo_agent_lib::LegacyWorkspace,
        adopt_workspace: bool,
        core: Arc<CoreProcess>,
    ) -> Result<Value, String> {
        let mut active = self.active.lock().await;
        let mut next = active.settings.clone();
        next.workspace.import_hidden(source.hidden);
        let (imported, skipped) = crate::preview_workspace::merge_registered(
            &mut next.projects,
            source.projects,
            None,
            &BTreeSet::new(),
        );
        if adopt_workspace
            && next.workspace.root.is_none()
            && let Some(root) = source
                .root
                .and_then(|path| path.canonicalize().ok())
                .filter(|path| path.is_dir())
        {
            next.workspace.adopt(root, &mut next.projects);
        }
        let settings = if imported == 0 && next.workspace == active.settings.workspace {
            public(&active)
        } else {
            self.commit(&mut active, next, core).await?
        };
        Ok(json!({"imported":imported,"skipped":skipped,"settings":settings}))
    }

    pub(crate) async fn archive_project(
        &self,
        id: &str,
        archived: bool,
        core: Arc<CoreProcess>,
    ) -> Result<Value, String> {
        let mut active = self.active.lock().await;
        let mut next = active.settings.clone();
        let project = next
            .projects
            .iter_mut()
            .find(|project| {
                project.id == id && (project.archived || next.workspace.visible(project))
            })
            .ok_or("找不到该项目，请刷新后重试。")?;
        if project.archived == archived {
            return Ok(public(&active));
        }
        project.archived = archived;
        self.commit(&mut active, next, core).await
    }

    pub(crate) async fn delete_archive(
        &self,
        project_ids: Vec<String>,
        thread_ids: Vec<String>,
        core: Arc<CoreProcess>,
    ) -> Result<Value, String> {
        let mut active = self.active.lock().await;
        let ids: BTreeSet<_> = project_ids.into_iter().collect();
        let selected: Vec<_> = active
            .settings
            .projects
            .iter()
            .filter(|project| project.archived && ids.contains(&project.id))
            .map(|project| project.id.clone())
            .collect();
        let params = json!({"projectIds":selected,"threadIds":thread_ids});
        let process = Arc::clone(&core);
        let result = tauri::async_runtime::spawn_blocking(move || {
            process.request_with_timeout(
                "host/archive/delete".into(),
                params,
                Duration::from_secs(120),
            )
        })
        .await
        .map_err(|_| "无法联系核心，请刷新归档列表。")?
        .map_err(|error| match error["code"].as_i64() {
            Some(-32004) => error["message"]
                .as_str()
                .unwrap_or("请等待会话结束后重试。")
                .to_owned(),
            _ => "未能完成删除，请刷新归档列表后重试。".into(),
        })?;
        let settings = if selected.is_empty() {
            public(&active)
        } else {
            let mut next = active.settings.clone();
            let mut ignored = BTreeSet::new();
            next.projects.retain(|project| {
                if project.archived && ids.contains(&project.id) {
                    ignored.insert(project.cwd.clone());
                    false
                } else {
                    true
                }
            });
            next.workspace.hide_registered_paths(&ignored);
            self.commit(&mut active, next, core)
                .await
                .map_err(|message| format!("会话删除已处理，项目仍留在归档中。{message}"))?;
            active
                .picked_projects
                .retain(|path| !ignored.contains(path));
            public(&active)
        };
        Ok(
            json!({"deleted":result["deleted"],"projectsRemoved":selected.len(),"settings":settings}),
        )
    }

    pub(crate) async fn set_project_enabled(
        &self,
        id: &str,
        enabled: bool,
        core: Arc<CoreProcess>,
    ) -> Result<Value, String> {
        let mut active = self.active.lock().await;
        let mut next = active.settings.clone();
        let project = next
            .projects
            .iter_mut()
            .find(|project| project.id == id && next.workspace.visible(project))
            .ok_or("项目已取消登记。")?;
        project.enabled = enabled;
        self.commit(&mut active, next, core).await
    }

    pub(crate) async fn save_project_note(
        &self,
        id: &str,
        description: Option<String>,
        aliases: Option<Vec<String>>,
        core: Arc<CoreProcess>,
    ) -> Result<Value, String> {
        let mut active = self.active.lock().await;
        let mut next = active.settings.clone();
        let project = next
            .projects
            .iter_mut()
            .find(|project| project.id == id && next.workspace.visible(project))
            .ok_or("项目已取消登记。")?;
        project.update_note(description.as_deref(), aliases.as_deref(), "manual");
        self.commit(&mut active, next, core).await
    }

    pub(crate) async fn generate_project_note(
        &self,
        id: &str,
        force: bool,
        core: Arc<CoreProcess>,
    ) -> Result<Value, String> {
        let project = {
            let active = self.active.lock().await;
            if active.runtime["dispatch"].is_null() {
                return Err("请先配置中控模型。".into());
            }
            active
                .settings
                .projects
                .iter()
                .find(|project| {
                    project.id == id
                        && active.settings.workspace.visible(project)
                        && project.available()
                })
                .cloned()
                .ok_or("项目未登记或目录不可用。")?
        };
        if !force && (!project.enabled || !project.description.is_empty()) {
            return Ok(json!({"status":"kept"}));
        }
        let cwd = project.cwd.clone();
        let brief = tauri::async_runtime::spawn_blocking(move || read_project_brief(&cwd))
            .await
            .map_err(|_| "暂时无法读取项目资料。")??;
        let params = json!({"id":id, "cwd":project.cwd, "brief":brief,
            "force":force, "hasDescription":!project.description.is_empty()});
        let process = Arc::clone(&core);
        let reply = tauri::async_runtime::spawn_blocking(move || {
            process.request_with_timeout(
                "host/project/note/generate".into(),
                params,
                Duration::from_secs(135),
            )
        })
        .await
        .map_err(|_| "暂时无法联系核心。")?
        .map_err(|error| {
            error["message"]
                .as_str()
                .unwrap_or("核心未能生成项目说明。")
                .to_owned()
        })?;
        if reply["status"] != "candidate" {
            return Ok(reply);
        }
        #[derive(Deserialize)]
        struct Note {
            description: String,
            aliases: Vec<String>,
        }
        let note: Note =
            serde_json::from_value(reply["note"].clone()).map_err(|_| "项目说明格式无效。")?;

        let mut active = self.active.lock().await;
        let mut next = active.settings.clone();
        let Some(current) = next.projects.iter_mut().find(|current| {
            current.id == project.id
                && current.cwd == project.cwd
                && current.workspace == project.workspace
                && current.enabled == project.enabled
                && current.note_revision == project.note_revision
                && next.workspace.visible(current)
                && current.available()
        }) else {
            return Ok(json!({"status":"kept"}));
        };
        let aliases = (force || current.aliases.is_empty()).then_some(note.aliases.as_slice());
        current.update_note(Some(&note.description), aliases, "generated");
        let settings = self.commit(&mut active, next, core).await?;
        Ok(json!({"status":"saved","settings":settings}))
    }

    pub(crate) async fn refresh_project_notes(
        &self,
        core: Arc<CoreProcess>,
        mut progress: impl FnMut(&[&str], &[&str]),
    ) {
        let ids = {
            let active = self.active.lock().await;
            if active.runtime["dispatch"].is_null() {
                return;
            }
            active
                .settings
                .projects
                .iter()
                .filter(|project| {
                    project.enabled
                        && project.description.is_empty()
                        && active.settings.workspace.visible(project)
                        && project.available()
                })
                .map(|project| project.id.clone())
                .collect::<Vec<_>>()
        };
        if ids.is_empty() {
            return;
        }
        let process = Arc::clone(&core);
        let Ok(Ok(Value::Array(due))) = tauri::async_runtime::spawn_blocking(move || {
            process.request("host/project/note/due".into(), json!({"ids":ids}))
        })
        .await
        else {
            return;
        };
        let due: Vec<_> = due.iter().filter_map(Value::as_str).collect();
        let mut saved = Vec::new();
        for (index, &id) in due.iter().enumerate() {
            progress(&due[index..], &[]);
            if self
                .generate_project_note(id, false, Arc::clone(&core))
                .await
                .is_ok_and(|reply| reply["status"] == "saved")
            {
                saved.push(id);
            }
        }
        if !due.is_empty() {
            progress(&[], &saved);
        }
    }

    pub(crate) async fn clear_missing_projects(
        &self,
        ids: Vec<String>,
        core: Arc<CoreProcess>,
    ) -> Result<Value, String> {
        let ids: BTreeSet<_> = ids.into_iter().collect();
        let mut active = self.active.lock().await;
        let mut next = active.settings.clone();
        let before = next.projects.len();
        next.projects.retain(|project| {
            if ids.contains(&project.id) && next.workspace.visible(project) && !project.available()
            {
                next.workspace.dismiss(&project.cwd);
                return false;
            }
            true
        });
        if before == next.projects.len() {
            return Ok(public(&active));
        }
        self.commit(&mut active, next, core).await
    }

    pub(crate) async fn remove_project(
        &self,
        id: &str,
        core: Arc<CoreProcess>,
    ) -> Result<Value, String> {
        let mut active = self.active.lock().await;
        let mut next = active.settings.clone();
        if let Some(index) = next
            .projects
            .iter()
            .position(|project| project.id == id && next.workspace.visible(project))
        {
            let project = next.projects.remove(index);
            next.workspace.dismiss(&project.cwd);
        }
        self.commit(&mut active, next, core).await
    }

    pub(crate) async fn create_project(
        &self,
        expected_root: &Path,
        name: &str,
        description: &str,
        core: Arc<CoreProcess>,
    ) -> Result<String, String> {
        validate_project_name(name)?;
        let mut active = self.active.lock().await;
        let mut next = active.settings.clone();
        let root = next
            .workspace
            .available_root()
            .ok_or("工作区不可用，请在设置里重新选择。")?;
        if expected_root.canonicalize().as_deref().ok() != Some(root) {
            return Err("工作区已改变，请重新确认新项目。".into());
        }
        let path = root.join(name);
        if next
            .projects
            .iter()
            .any(|entry| !entry.detached && entry.cwd == path)
        {
            return Err("已有同名项目登记。".into());
        }
        fs::create_dir(&path).map_err(|error| {
            if error.kind() == io::ErrorKind::AlreadyExists {
                "已存在同名文件或目录。"
            } else {
                "无法创建目录，请检查工作区的写入权限。"
            }
        })?;
        let mut project = Project::from_path(&path)?;
        if project.cwd != path {
            return Err("新目录已创建，目录位置变化后未登记。".into());
        }
        project.update_note(Some(description), None, "hub");
        project.workspace = Some(root.to_owned());
        let id = project.id.clone();
        next.projects.push(project);
        self.commit(&mut active, next, core)
            .await
            .map_err(|message| format!("目录已创建，项目登记未完成。{message}"))?;
        Ok(id)
    }

    pub(crate) async fn save_provider_limit(
        &self,
        origin: String,
        limit: usize,
    ) -> Result<Value, String> {
        let mut active = self.active.lock().await;
        if !provider_origins(&active).contains_key(&origin) || limit > 1024 {
            return Err("请为已配置的服务设置 1 至 1024 个并发请求，或恢复默认值。".into());
        }
        let mut next = active.settings.clone();
        if limit == 0 {
            next.provider_limits.remove(&origin);
        } else {
            next.provider_limits.insert(origin, limit);
        }
        // The limit belongs to the local proxy. No agent catalog or credentials change.
        stage(&self.file, &next)
            .and_then(|file| file.persist(&self.file).map_err(|error| error.error))
            .map_err(|_| "暂时无法写入设置，请检查磁盘后重试。")?;
        self.proxy.apply_limits(&next.provider_limits);
        active.settings = next;
        Ok(public(&active))
    }

    pub(crate) async fn save_preferences(
        &self,
        approval_mode: Option<ApprovalMode>,
        worker_limit: Option<u8>,
        requirement_limit: Option<u16>,
        command_limit: Option<u16>,
        hub_dispatch: Option<HubDispatchMode>,
        core: Arc<CoreProcess>,
    ) -> Result<Value, String> {
        if worker_limit.is_some_and(|limit| !(1..=6).contains(&limit)) {
            return Err("子 Agent 并发上限须为 1 至 6。".into());
        }
        let mut active = self.active.lock().await;
        let mut next = active.settings.clone();
        next.approval_mode = approval_mode.unwrap_or(next.approval_mode);
        next.worker_limit = worker_limit.unwrap_or(next.worker_limit);
        next.requirement_limit = requirement_limit.unwrap_or(next.requirement_limit);
        next.command_limit = command_limit.unwrap_or(next.command_limit);
        next.hub_dispatch = hub_dispatch.unwrap_or(next.hub_dispatch);
        self.commit(&mut active, next, core).await
    }

    async fn commit(
        &self,
        active: &mut Active,
        mut settings: Settings,
        core: Arc<CoreProcess>,
    ) -> Result<Value, String> {
        settings
            .model_preferences
            .projects
            .retain(|id, _| settings.projects.iter().any(|project| &project.id == id));
        let staged =
            stage(&self.file, &settings).map_err(|_| "暂时无法写入设置，请检查磁盘后重试。")?;
        let runtime = configuration(
            &self.proxy,
            &self.hub,
            &settings,
            self.capabilities.as_ref(),
            self.mcp_oauth.as_ref(),
        );
        install(Arc::clone(&core), runtime.clone()).await?;
        if staged.persist(&self.file).is_err() {
            install(core, active.runtime.clone()).await?;
            return Err("保存设置失败，已恢复上一次设置。".into());
        }
        self.proxy.apply_limits(&settings.provider_limits);
        active.settings = settings;
        active.runtime = runtime;
        if !active.runtime["dispatch"].is_null() {
            active.issue = None;
        }
        Ok(public(active))
    }
}

fn stage(path: &Path, settings: &Settings) -> io::Result<NamedTempFile> {
    let mut file = NamedTempFile::new_in(path.parent().ok_or(io::ErrorKind::InvalidInput)?)?;
    file.write_all(&serde_json::to_vec_pretty(settings)?)?;
    file.as_file().sync_all()?;
    Ok(file)
}

fn configuration(
    proxy: &ModelProxy,
    hub: &Path,
    settings: &Settings,
    capabilities: Option<&filo_agent_lib::PreviewCapabilities>,
    mcp_oauth: Option<&McpOAuth>,
) -> Value {
    let mut config = proxy.catalog();
    let providers = config["providers"]
        .as_array_mut()
        .expect("Model proxy catalog");
    providers.retain_mut(|route| {
        if let Some(provider) = settings
            .providers
            .iter()
            .find(|provider| route["id"] == provider.route)
        {
            route["id"] = json!(provider.id);
            true
        } else {
            settings
                .chatgpt_accounts
                .iter()
                .any(|account| route["id"] == account.id)
        }
    });
    for route in providers {
        let Some(windows) = route["id"]
            .as_str()
            .and_then(|id| settings.context_windows.get(id))
        else {
            continue;
        };
        for model in route["models"].as_array_mut().into_iter().flatten() {
            if let Some(tokens) = model["id"].as_str().and_then(|id| windows.get(id)).copied()
                && context_window_allowed(tokens, &model["contextWindow"])
            {
                model["contextWindowOverride"] = json!(tokens);
            }
        }
    }
    config["nativeWebSearch"] = json!(true);
    config["archivedProjects"] = json!(
        settings
            .projects
            .iter()
            .filter(|project| project.archived)
            .map(|project| json!({"id":project.id,"cwd":project.cwd}))
            .collect::<Vec<_>>()
    );
    let projects = settings.projects.iter().filter(|project| {
        project.enabled && project.available() && settings.workspace.visible(project)
    });
    if let Some(capabilities) = capabilities {
        config["capabilities"] = capabilities.snapshot(
            settings.linked_skill_sources.as_ref(),
            &settings.mcp_preferences,
            projects.clone().map(|project| {
                (
                    project.id.as_str(),
                    project.name.as_str(),
                    project.cwd.as_path(),
                )
            }),
        );
        if let Some(oauth) = mcp_oauth {
            oauth.bind_catalog(&mut config["capabilities"]);
        }
    }
    let registered = |id: &str| {
        config["providers"]
            .as_array()
            .is_some_and(|all| all.iter().any(|entry| entry["id"] == id))
    };
    let roles = if let Some(id) = settings.active_chatgpt.as_deref() {
        settings
            .chatgpt_accounts
            .iter()
            .find(|profile| profile.id == id && registered(id))
            .map(|profile| profile.roles.values().map(|role| profile.model(role)))
    } else {
        settings
            .ready_provider(&config["providers"])
            .map(|provider| {
                [
                    provider.model(&provider.models.hub_model),
                    provider.model(&provider.models.lead_model),
                    provider.model(&provider.models.worker_model),
                ]
            })
    };
    config["dispatch"] = roles.map_or(Value::Null, |[hub_model, lead_model, worker_model]| {
        json!({
            "hub":{"cwd":hub,"model":hub_model},
            "leadModel":lead_model,"workerModel":worker_model,
            "modelPreferences":settings.model_preferences,
            "workerLimit":settings.worker_limit, "approvalMode":settings.approval_mode,
            "requirementLimit":settings.requirement_limit, "commandLimit":settings.command_limit,
            "hubDispatch":settings.hub_dispatch,
            "workspaceRoot":settings.workspace.available_root(),
            "projects":projects.map(Project::for_dispatch).collect::<Vec<_>>(),
        })
    });
    config
}

async fn install(core: Arc<CoreProcess>, config: Value) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        core.request("host/runtime/configure".into(), config)
    })
    .await
    .map_err(|_| "无法配置核心，请重试。")?
    .map(|_| ())
    .map_err(|error| match error["code"].as_i64() {
        Some(-32004) => error["message"]
            .as_str()
            .unwrap_or("请等待会话结束后重试。")
            .to_owned(),
        _ => "核心未确认新设置，请重试。".into(),
    })
}

#[cfg(test)]
mod provider_tests;

#[cfg(test)]
mod tests {
    use super::*;

    fn models(url: &str) -> Models {
        Models {
            base_url: url.into(),
            api: Api::OpenaiCompletions,
            hub_model: "hub".into(),
            lead_model: "lead".into(),
            worker_model: "worker".into(),
            context_window: 16000,
            max_tokens: 2048,
        }
    }

    fn worker(provider: &str, tags: &[&str], note: &str) -> WorkerModel {
        serde_json::from_value(json!({
            "model":{"provider":provider,"id":"m"},"thinking":"high","tags":tags,"note":note,
        }))
        .unwrap()
    }

    #[test]
    fn worker_models_keep_their_order() {
        let mut prefs = ModelPreferences::default();
        let list = vec![
            worker("plan", &["hard", "backend"], " 涉及数据库\n时优先 "),
            worker("api", &[], ""),
        ];
        prefs.set_workers(list).unwrap();
        let saved = serde_json::to_value(&prefs).unwrap();
        assert_eq!(
            saved["workers"][0],
            json!({"model":{"provider":"plan","id":"m"},"thinking":"high",
                "tags":["backend","hard"],"note":"涉及数据库 时优先"})
        );
        assert_eq!(saved["workers"][1]["model"]["provider"], "api");

        // Read back as saved.
        let mut prefs: ModelPreferences = serde_json::from_value(saved.clone()).unwrap();
        assert_eq!(serde_json::to_value(&prefs).unwrap(), saved);

        for broken in [
            vec![worker("api", &[], ""), worker("api", &["hard"], "")],
            vec![worker("api", &[" "], "")],
            vec![worker("api", &[&"长".repeat(21)], "")],
            vec![worker("api", &[], &"长".repeat(201))],
            (0..=MAX_WORKER_MODELS)
                .map(|n| worker(&n.to_string(), &[], ""))
                .collect(),
        ] {
            assert!(prefs.set_workers(broken).is_err());
        }
        assert_eq!(prefs.workers.len(), 2);
        // Added tags follow the built-in ones, which can also be written by name.
        let tags = ["数据库", "hard", " 数据库 ", "后端", "UI  细节"].map(String::from);
        assert_eq!(
            worker_tags(&tags).unwrap(),
            ["backend", "hard", "数据库", "UI 细节"]
        );
    }

    #[test]
    fn reads_legacy_provider_settings_and_exposes_the_original_model_fields() {
        let provider: Provider = serde_json::from_value(json!({
            "id":"legacy","baseUrl":"https://models.example/v1","api":"openai-completions",
            "hubModel":"alpha","leadModel":"alpha","workerModel":"beta",
            "contextWindow":16000,"maxTokens":2048,"keyRef":"saved-key-ref",
        }))
        .unwrap();
        let view = provider.view();
        assert_eq!(view["catalog"]["name"], "models.example");
        assert_eq!(view["catalog"]["models"][0]["id"], "alpha");
        assert_eq!(view["catalog"]["models"][1]["id"], "beta");
        assert_eq!(view["catalog"]["models"][0]["maxTokens"], 2048);
        assert_eq!(view["hasKey"], true);
        assert!(!view.to_string().contains("saved-key-ref"));
    }

    #[test]
    fn saved_catalog_preserves_model_metadata_and_defaults_only_missing_roles() {
        let mut draft = models("https://models.example/v1");
        let mut catalog = CustomCatalog::legacy(&draft);
        catalog.name = "Fixture Provider".into();
        catalog.models[0].enabled = false;
        catalog.models[1].name = "Lead display".into();
        catalog.models[1].vision = true;
        catalog.models[1].reasoning = true;
        catalog.models[1].context_window = 24000;
        catalog.models[1].max_tokens = 3000;
        catalog.validate().unwrap();
        catalog.apply_roles(&mut draft);
        assert_eq!(draft.hub_model, "lead");
        assert_eq!(draft.lead_model, "lead");
        assert_eq!(draft.worker_model, "worker");
        assert_eq!(draft.context_window, 24000);
        let record = &catalog.models[1];
        assert_eq!(record.for_agent()["name"], "Lead display");
        assert_eq!(record.for_agent()["input"], json!(["text", "image"]));
        assert_eq!(
            record.for_agent()["thinkingLevelMap"],
            json!({"low":"low","medium":"medium","high":"high"})
        );
        // The levels of the online list replace the usual three.
        catalog.models[1].reasoning_levels = ["max", "none", "low", "low", "turbo"]
            .map(str::to_owned)
            .into();
        catalog.validate().unwrap();
        assert_eq!(
            catalog.models[1].for_agent()["thinkingLevelMap"],
            json!({"off":"none","low":"low","max":"max"})
        );
        catalog.models[1].reasoning_levels = vec!["low".into()];
        catalog.models[1].reasoning_always = true;
        assert_eq!(
            catalog.models[1].for_agent()["thinkingLevelMap"],
            json!({"off":null,"low":"low"})
        );
        catalog.models[1].reasoning = false;
        assert_eq!(catalog.models[1].for_agent()["thinkingLevelMap"], json!({}));
    }

    #[test]
    fn protects_api_keys_without_restricting_unauthenticated_lan_models() {
        for address in [
            "http://localhost:11434/v1",
            "http://[::1]:11434/v1",
            "https://models.example/v1/",
        ] {
            assert!(models(address).validate().is_ok());
            assert!(models(address).check_key_transport().is_ok());
        }
        for address in [
            "https://key@models.example/v1",
            "https://models.example/?key=value",
        ] {
            assert!(models(address).validate().is_err());
        }
        let mut lan = models("http://models.example/v1");
        assert!(lan.validate().is_ok());
        assert!(lan.check_key_transport().is_err());
    }

    #[test]
    #[cfg(any(target_os = "macos", windows))]
    fn missing_old_credentials_require_new_input_without_erasing_other_providers() {
        let mut settings: Settings = serde_json::from_value(json!({
            "providers":[
                {"id":"former","baseUrl":"https://example.invalid/v1","api":"openai-completions",
                 "hubModel":"model","leadModel":"model","workerModel":"model","contextWindow":16000,
                 "maxTokens":2048,"keyRef":"old-ref","deviceLogin":true},
                {"id":"retained","baseUrl":"https://example.invalid/v1","api":"openai-completions",
                 "hubModel":"model","leadModel":"model","workerModel":"model","contextWindow":16000,
                 "maxTokens":2048,"keyRef":"local-ref"}
            ],
            "webSearch":{"enabled":true,"keyRef":"old-search","keyHint":"test"}
        }))
        .unwrap();
        settings.reconcile_credentials(|_, id| id != "local-ref");
        let former = settings.providers[0].view();
        assert_eq!(former["needsKey"], true);
        assert_eq!(former["hasKey"], false);
        assert_eq!(former["deviceLogin"], false);
        assert_eq!(former["catalog"]["enabled"], false);
        assert!(settings.providers[0].input().unwrap().is_none());
        assert_eq!(settings.providers[1].view()["hasKey"], true);
        assert!(!settings.providers[1].needs_key);
        assert!(!settings.web_search.enabled && settings.web_search.key_ref.is_none());
    }

    #[tokio::test]
    async fn stored_search_preference_is_inert_and_preserved() {
        let settings: Settings = serde_json::from_value(json!({
            "webSearch":{"enabled":true,"keyRef":"fixture-old-search","keyHint":"test"}
        }))
        .unwrap();
        let proxy = ModelProxy::start(vec![]).await.unwrap();
        let hub = tempfile::tempdir().unwrap();
        let runtime = configuration(&proxy, hub.path(), &settings, None, None);
        assert_eq!(runtime["nativeWebSearch"], true);
        assert!(runtime.get("webSearch").is_none());
        assert!(!runtime.to_string().contains("fixture-old-search"));
        assert_eq!(
            serde_json::to_value(&settings).unwrap()["webSearch"]["keyRef"],
            "fixture-old-search"
        );
        let view = public(&Active {
            settings,
            runtime,
            issue: None,
            plan_sessions: HashMap::new(),
            picked_projects: BTreeSet::new(),
        });
        assert!(view.get("webSearch").is_none());
    }

    #[test]
    fn the_ui_view_only_reports_whether_a_key_is_set() {
        let settings = Settings {
            providers: vec![Provider {
                id: "provider".into(),
                revision: 0,
                route: new_model_route(),
                models: models("https://models.example/v1"),
                key_ref: Some("private-test-reference".into()),
                needs_key: false,
                aws_iam: false,
                device_login: false,
                catalog: None,
            }],
            ..Settings::default()
        };
        let view = public(&Active {
            settings,
            runtime: json!({"providers":[],"dispatch":null}),
            issue: None,
            plan_sessions: HashMap::new(),
            picked_projects: BTreeSet::new(),
        });
        assert_eq!(view["provider"]["hasKey"], true);
        assert!(!view.to_string().contains("private-test-reference"));
        assert!(view["provider"]["apiKey"].is_null());
        assert_eq!(view["approvalMode"], "ask");
        assert_eq!(view["workerLimit"], 3);
    }

    #[tokio::test]
    async fn dispatch_mode_defaults_to_confirmation_and_survives_reopen() {
        let data = tempfile::tempdir().unwrap();
        let file = data.path().join("preview-settings.json");
        let mut old: Settings = serde_json::from_value(json!({
            "workerLimit":2,
            "approvalMode":"plan",
            "provider": {
                "id":"fixture","baseUrl":"http://127.0.0.1:11434/v1","api":"openai-completions",
                "hubModel":"hub","leadModel":"lead","workerModel":"worker","contextWindow":16000,"maxTokens":2048,
            },
        }))
        .unwrap();
        assert!(matches!(old.hub_dispatch, HubDispatchMode::Confirm));
        assert_eq!((old.requirement_limit, old.command_limit), (0, 0));
        old.requirement_limit = 2;
        old.command_limit = 4;
        old.provider_limits
            .insert("http://127.0.0.1:11434".into(), 5);
        old.hub_dispatch = HubDispatchMode::Auto;
        stage(&file, &old).unwrap().persist(&file).unwrap();
        let reopened = PreviewSettings::open(data.path(), data.path().to_path_buf())
            .await
            .unwrap();
        let view = reopened.view().await;
        assert_eq!(view["hubDispatch"], "auto");
        assert_eq!(view["approvalMode"], "plan");
        assert_eq!(view["workerLimit"], 2);
        assert_eq!(view["providerLimits"][0]["limit"], 5);
        assert_eq!(view["providerLimits"][0]["defaultLimit"], 1);
        let config = reopened.bootstrap().unwrap();
        for (field, limit) in [("requirementLimit", 2), ("commandLimit", 4)] {
            assert_eq!(view[field], limit);
            assert_eq!(config["dispatch"][field], limit);
        }
        assert_eq!(
            reopened.bootstrap().unwrap()["dispatch"]["hubDispatch"],
            "auto"
        );
    }

    #[test]
    fn plan_catalog_retains_screenshot_support_across_restarts() {
        let mut profile = PlanProfile {
            catalog_source: CatalogSource::Online,
            route: LoginRoute::Codex,
            id: "chatgpt-fixture".into(),
            identity: chatgpt_auth::tests::offline_codex_sign_in("local").identity,
            credential_ref: None,
            roles: PlanRoles::default(),
            models: serde_json::from_value(json!([
                {"id":"gpt-6.2-sol","name":"Old","contextWindow":32000},
                {"id":"unknown","name":"Unknown","contextWindow":32000},
                {"id":"gpt-6.3-astra","name":"Text","contextWindow":32000,"vision":false},
                {"id":"new","name":"Vision","contextWindow":32000,"vision":true}
            ]))
            .unwrap(),
        };
        profile.restore_catalog();
        let catalog = profile.model_catalog();
        assert_eq!(catalog[0]["input"], json!(["text", "image"]));
        assert_eq!(catalog[1]["input"], json!(["text"]));
        assert_eq!(catalog[2]["input"], json!(["text"]));
        assert_eq!(catalog[3]["input"], json!(["text", "image"]));
        profile.models.clear();
        profile.restore_catalog();
        assert!(profile.model_catalog().iter().any(|model| {
            model["id"] == "gpt-6.2-sol" && model["input"] == json!(["text", "image"])
        }));
    }

    #[test]
    fn plan_models_offer_the_reasoning_levels_the_plan_lists() {
        let profile = PlanProfile {
            catalog_source: CatalogSource::Online,
            route: LoginRoute::Official,
            id: "chatgpt-fixture".into(),
            identity: Identity {
                codex_account: None,
                client_id: "oaiapp_fixture".into(),
                subject: "fixture-subject".into(),
                email: "fixture@example.invalid".into(),
            },
            credential_ref: None,
            roles: PlanRoles::default(),
            models: vec![
                PlanModel {
                    vision: None,
                    id: "deep".into(),
                    name: "Deep".into(),
                    context_window: 32000,
                    reasoning_levels: vec!["low".into(), "high".into(), "max".into()],
                },
                PlanModel {
                    vision: None,
                    id: "quick".into(),
                    name: "Quick".into(),
                    context_window: 32000,
                    reasoning_levels: vec!["none".into(), "minimal".into()],
                },
                PlanModel {
                    vision: None,
                    id: "plain".into(),
                    name: "Plain".into(),
                    context_window: 32000,
                    reasoning_levels: Vec::new(),
                },
            ],
        };
        let catalog = profile.model_catalog();
        assert_eq!(
            catalog[0]["thinkingLevelMap"],
            json!({"off":null,"low":"low","high":"high","max":"max"})
        );
        assert_eq!(
            catalog[1]["thinkingLevelMap"],
            json!({"off":"none","minimal":"minimal"})
        );
        assert_eq!(catalog[2]["thinkingLevelMap"], json!({}));
    }

    #[test]
    fn plan_accounts_publish_models_and_status_without_credential_references() {
        let route = "chatgpt-fixture";
        let roles = PlanRoles {
            hub_model: "plan-hub".into(),
            lead_model: "plan-lead".into(),
            worker_model: "plan-worker".into(),
        };
        let active = Active {
            settings: Settings {
                active_chatgpt: Some(route.into()),
                chatgpt_accounts: vec![PlanProfile {
                    catalog_source: CatalogSource::Online,
                    route: LoginRoute::Official,
                    id: route.into(),
                    identity: Identity {
                        codex_account: None,
                        client_id: "oaiapp_fixture".into(),
                        subject: "fixture-subject".into(),
                        email: "fixture@example.invalid".into(),
                    },
                    credential_ref: Some("fixture-local-ref".into()),
                    roles,
                    models: vec![PlanModel {
                        vision: None,
                        id: "plan-hub".into(),
                        name: "Fixture hub".into(),
                        context_window: 32000,
                        reasoning_levels: Vec::new(),
                    }],
                }],
                ..Settings::default()
            },
            runtime: json!({"providers":[],"dispatch":{}}),
            issue: None,
            plan_sessions: HashMap::from([(route.into(), PlanSession::fixture(false, None))]),
            picked_projects: BTreeSet::new(),
        };
        let view = public(&active);
        assert_eq!(view["modelReady"], true);
        assert_eq!(view["chatGpt"]["activeId"], route);
        assert_eq!(view["chatGpt"]["accounts"][0]["status"], "connected");
        assert_eq!(view["runtimeModels"]["hubModel"], "plan-hub");
        assert_eq!(view["runtimeModels"]["contextWindow"], 32000);
        let encoded = view.to_string();
        for secret in [
            "synthetic-access",
            "synthetic-refresh",
            "fixture-local-ref",
            "oaiapp_fixture",
            "fixture-subject",
        ] {
            assert!(!encoded.contains(secret));
        }
    }
}
