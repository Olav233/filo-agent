#![cfg_attr(all(windows, not(test)), windows_subsystem = "windows")]

mod chatgpt_auth;
mod core_process;
#[cfg(any(target_os = "macos", windows))]
mod local_credentials;
mod mcp_oauth;
mod model_proxy;
mod preview_attachments;
mod preview_file_refs;
mod preview_models;
mod preview_notes;
mod preview_notifications;
mod preview_settings;
mod preview_window;
mod preview_workspace;

use std::{
    collections::BTreeMap,
    fs::{self, File, OpenOptions},
    io::{self, Write},
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};

use filo_agent_lib::{McpPreference, browser, cua_permissions, window_monitor};
use serde::Deserialize;
use serde_json::{Value, json};
use tauri::{AppHandle, Emitter, Manager, RunEvent, State, WindowEvent};
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_opener::OpenerExt;
use tempfile::NamedTempFile;

use crate::{
    core_process::{CorePaths, CoreProcess},
    preview_settings::{
        ApprovalMode, HubDispatchMode, ModelLevels, ModelRole, PlanRoles, PreviewSettings,
        ProviderDraft, RoleModel, SelectedModel, WorkerModel,
    },
    preview_workspace::ProjectAction,
};

const IDENTIFIER: &str = "com.olav.filo.dispatch-preview";
const CUTOVER_IDENTIFIER: &str = "com.olav.pidesk";

struct Preview {
    exit: Arc<std::sync::Mutex<preview_window::ExitState>>,
    process: Arc<CoreProcess>,
    home: Option<PathBuf>,
    workspace: PathBuf,
    hub: PathBuf,
    settings: PreviewSettings,
    models: preview_models::ModelLists,
    notes: preview_notes::NoteQueue,
    _instance_lock: File,
}

fn directory(path: &Path) -> io::Result<PathBuf> {
    fs::create_dir_all(path)?;
    if fs::symlink_metadata(path)?.is_symlink() {
        return Err(io::Error::other("Preview data must use a real directory"));
    }
    path.canonicalize()
}

fn data_directory(app: &AppHandle) -> Result<PathBuf, Box<dyn std::error::Error>> {
    if let Some(candidate) = std::env::var_os("FILO_PREVIEW_TEST_DATA") {
        let candidate = PathBuf::from(candidate).canonicalize()?;
        let temp = std::env::temp_dir().canonicalize()?;
        if candidate == temp || !candidate.starts_with(temp) {
            return Err(
                io::Error::other("Test data must be in a dedicated temporary directory").into(),
            );
        }
        return Ok(candidate);
    }
    Ok(directory(&app.path().app_data_dir()?)?)
}

fn start(app: &AppHandle) -> Result<Preview, Box<dyn std::error::Error>> {
    let identifier = app.config().identifier.as_str();
    if !matches!(identifier, IDENTIFIER | CUTOVER_IDENTIFIER) {
        return Err(
            io::Error::other("Missing the isolated Filo Preview build configuration").into(),
        );
    }
    let data = data_directory(app)?;
    #[cfg(target_os = "macos")]
    local_credentials::initialize(&data)?;
    #[cfg(windows)]
    {
        let local = if std::env::var_os("FILO_PREVIEW_TEST_DATA").is_some() {
            data.clone()
        } else {
            directory(&app.path().app_local_data_dir()?)?
        };
        local_credentials::initialize(&local)?;
    }
    let legacy_config = if std::env::var_os("FILO_PREVIEW_TEST_DATA").is_some() {
        data.clone()
    } else {
        app.path()
            .app_config_dir()?
            .with_file_name(CUTOVER_IDENTIFIER)
    };
    app.manage(browser::AutomationPaths {
        data: data.join("automation"),
        config: data.join("automation").join("config"),
        legacy_profile: (identifier == CUTOVER_IDENTIFIER).then(|| data.join("browser/profile")),
    });
    let instance_lock = OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(data.join("preview.lock"))?;
    instance_lock.try_lock()?;
    let workspace = directory(&data.join(if identifier == CUTOVER_IDENTIFIER {
        "chat"
    } else {
        "workspace"
    }))?;
    let hub = directory(&data.join("hub"))?;
    let sessions = directory(&data.join("sessions"))?;
    let fixture_home =
        std::env::var_os("FILO_PREVIEW_TEST_DATA").map(|_| data.join("fixture-home"));
    let home = fixture_home.clone().or_else(|| app.path().home_dir().ok());
    let capabilities =
        filo_agent_lib::PreviewCapabilities::from_desktop(legacy_config, fixture_home);
    let settings = tauri::async_runtime::block_on(PreviewSettings::open_with_capabilities(
        &data,
        hub.clone(),
        Some(capabilities),
    ))?;
    let executable = std::env::current_exe()?.canonicalize()?;
    let executable_dir = executable
        .parent()
        .ok_or_else(|| io::Error::other("Missing desktop application directory"))?;
    let sidecar = |name: &str| {
        executable_dir
            .join(format!("{name}{}", std::env::consts::EXE_SUFFIX))
            .canonicalize()
    };
    let core = sidecar("filo-core")?;
    let agent = sidecar("filo-agent")?;
    let (socket, token) = browser::channel::core_endpoint(app).map_err(io::Error::other)?;
    let mut tools = json!({"browser":{
        "binary":executable,"socket":socket,"token":token,"setting":browser::flag(app).map_err(io::Error::other)?,
    }});
    if let Ok(driver) = filo_agent_lib::cua_driver(app) {
        let _ = filo_agent_lib::read_app_info(app.clone());
        let (socket, selection) = window_monitor::paths().map_err(io::Error::other)?;
        tools["computer"] = json!({
            "binary":executable,"driver":driver,"socket":socket,"selection":selection,
            "setting":filo_agent_lib::computer_use_setting(app).map_err(io::Error::other)?,
        });
    }
    let exit = Arc::new(std::sync::Mutex::new(preview_window::ExitState::default()));
    let observer = Arc::clone(&exit);
    let publisher = app.clone();
    let process = CoreProcess::start(
        CorePaths {
            core,
            agent,
            core_data: directory(&data.join("core"))?,
            sessions,
            providers: None,
            runtime: settings.bootstrap(),
            tools: Some(tools),
        },
        Arc::new(move |mut message| {
            if message["method"] == "host/notification" {
                preview_notifications::dispatch(&publisher, message["params"].take());
                return;
            }
            preview_window::observe(&observer, &message);
            let _ = publisher.emit_to("preview", "filo-core-event", message);
        }),
    )?;
    Ok(Preview {
        exit,
        process,
        home,
        workspace,
        hub,
        settings,
        models: preview_models::ModelLists::new()?,
        notes: Default::default(),
        _instance_lock: instance_lock,
    })
}

#[tauri::command]
async fn core_preview_request(
    method: String,
    params: Value,
    runtime: State<'_, Preview>,
) -> Result<Value, Value> {
    let params = match method.as_str() {
        "ui/thread/start" => {
            let role = params["role"].as_str();
            if !params["role"].is_null() && !matches!(role, Some("hub" | "chat" | "act")) {
                return Err(json!({"code":-32602,"message":"Unknown conversation role"}));
            }
            let mut start = json!({
                "threadId": params["threadId"],
                "name": params["name"].as_str(),
                "role": role,
                "projectId": params["projectId"].as_str(),
                "cwd": runtime.workspace,
                "persist": true,
                "tools": [],
            });
            if let Some(preference) = params.get("modelPreference") {
                start["modelPreference"] = preference.clone();
            }
            if let Some(toolset) = params.get("toolset") {
                if role != Some("act")
                    || !matches!(toolset.as_str(), Some("basic" | "search" | "team"))
                {
                    return Err(json!({"code":-32602,"message":"Invalid project toolset"}));
                }
                // Accept known legacy clients without restoring their reduced project tools.
            }
            if role == Some("hub") && params["autoTitle"] == true {
                start["autoTitle"] = json!(true);
            }
            start
        }
        "ui/thread/resume" => json!({
            "threadId": params["threadId"],
            "cwd": runtime.workspace,
            "tools": [],
        }),
        "ui/thread/open" | "ui/thread/usage" | "ui/thread/close" | "ui/thread/compact"
        | "ui/turn/abort" | "ui/queue/clear" => {
            json!({"threadId": params["threadId"]})
        }
        "ui/thread/model/set" => {
            let mut selection = json!({"threadId":params["threadId"]});
            for field in ["model", "thinking"] {
                if let Some(value) = params.get(field) {
                    selection[field] = value.clone();
                }
            }
            selection
        }
        "ui/thread/fork" | "ui/thread/edit" => json!({
            "threadId":params["threadId"], "itemId":params["itemId"],
            "newThreadId":params["newThreadId"], "name":params["name"].as_str(),
        }),
        "ui/thread/handoff" => json!({
            "threadId":params["threadId"], "itemId":params["itemId"], "newThreadId":params["newThreadId"],
        }),
        "ui/turn/retry" => json!({"threadId":params["threadId"], "itemId":params["itemId"]}),
        "ui/shell/run" => json!({
            "threadId":params["threadId"], "command":params["command"],
            "excludeFromContext":params.get("excludeFromContext").cloned().unwrap_or(json!(false)),
        }),
        "ui/shell/abort" => json!({"threadId":params["threadId"]}),
        "ui/capability/list" => json!({"threadId":params["threadId"]}),
        "ui/capability/reconnect" => {
            json!({"threadId":params["threadId"], "server":params["server"].as_str()})
        }
        "ui/session/rename" => json!({"threadId":params["threadId"],"name":params["name"]}),
        "ui/session/archive" => {
            json!({"threadId":params["threadId"],"archived":params["archived"]})
        }
        "ui/session/delete" => json!({"threadId":params["threadId"]}),
        "ui/sidebar/search" => json!({"query":params["query"].as_str()}),
        "ui/turn/start" => preview_attachments::turn_params(&params)?,
        "ui/subscribe" => json!({"streamAck":params["streamAck"] == true}),
        "ui/stream/ack" => json!({"through":params["through"].as_u64()}),
        "ui/model/list" => match &params["wait"] {
            wait @ (Value::Bool(_) | Value::Array(_)) => json!({"wait":wait}),
            _ => json!({}),
        },
        "ui/agent/list" => json!({"id":params["id"].as_str(),"refresh":params["refresh"] == true}),
        "ui/requirement/start" => {
            let mut confirmation = json!({"requestId":params["requestId"]});
            for field in [
                "projectId",
                "requirement",
                "workerLimit",
                "asNew",
                "skills",
                "mcp",
            ] {
                if let Some(value) = params.get(field) {
                    confirmation[field] = value.clone();
                }
            }
            confirmation
        }
        "ui/requirement/dismiss" => json!({"requestId":params["requestId"]}),
        "ui/requirement/reply" => preview_attachments::reply_params(&params)?,
        "ui/requirement/stop" | "ui/requirement/retry" => {
            json!({"requirementId":params["requirementId"]})
        }
        "ui/request/answer" => json!({"id":params["id"],"result":params["result"]}),
        _ => return Err(json!({"code":-32601,"message":"Unknown preview operation"})),
    };
    let process = runtime.process.clone();
    tauri::async_runtime::spawn_blocking(move || process.request(method, params))
        .await
        .map_err(|_| json!({"code":-32603,"message":"Core request failed"}))?
}

#[tauri::command]
async fn preview_settings_get(runtime: State<'_, Preview>) -> Result<Value, String> {
    let mut settings = runtime
        .settings
        .refresh_workspace(Arc::clone(&runtime.process))
        .await?;
    settings["hubDir"] = json!(runtime.hub);
    settings["chatDir"] = json!(runtime.workspace);
    settings["homeDir"] = json!(runtime.home);
    settings["projectNotes"] = runtime.notes.snapshot();
    Ok(settings)
}

#[tauri::command]
async fn preview_role_model_save(
    role: ModelRole,
    project_id: Option<String>,
    selection: RoleModel,
    runtime: State<'_, Preview>,
) -> Result<Value, String> {
    runtime
        .settings
        .save_role_model(
            role,
            project_id.as_deref(),
            selection,
            Arc::clone(&runtime.process),
        )
        .await
}

#[tauri::command]
async fn preview_worker_models_save(
    workers: Vec<WorkerModel>,
    runtime: State<'_, Preview>,
) -> Result<Value, String> {
    runtime
        .settings
        .save_worker_models(workers, Arc::clone(&runtime.process))
        .await
}

#[tauri::command]
async fn preview_fallback_model_save(
    model: Option<SelectedModel>,
    runtime: State<'_, Preview>,
) -> Result<Value, String> {
    runtime
        .settings
        .save_fallback_model(model, Arc::clone(&runtime.process))
        .await
}

#[tauri::command]
async fn preview_context_window_save(
    model: SelectedModel,
    tokens: Option<u64>,
    runtime: State<'_, Preview>,
) -> Result<Value, String> {
    runtime
        .settings
        .save_context_window(model, tokens, Arc::clone(&runtime.process))
        .await
}

#[tauri::command]
async fn preview_set_linked_skill_source(
    id: String,
    enabled: bool,
    runtime: State<'_, Preview>,
) -> Result<(), String> {
    runtime
        .settings
        .set_linked_skill_source(&id, enabled, Arc::clone(&runtime.process))
        .await
}

#[tauri::command]
async fn preview_set_mcp_preference(
    project_id: Option<String>,
    server: String,
    preference: McpPreference,
    runtime: State<'_, Preview>,
) -> Result<(), String> {
    runtime
        .settings
        .set_mcp_preference(
            project_id.as_deref(),
            &server,
            preference,
            Arc::clone(&runtime.process),
        )
        .await
}

#[tauri::command]
async fn preview_mcp_oauth_status(
    project_id: Option<String>,
    server: String,
    runtime: State<'_, Preview>,
) -> Result<&'static str, String> {
    runtime
        .settings
        .mcp_account(project_id.as_deref(), &server)
        .await?
        .status()
        .await
}

#[tauri::command]
async fn preview_mcp_oauth_login(
    project_id: Option<String>,
    server: String,
    login_id: String,
    app: AppHandle,
    runtime: State<'_, Preview>,
) -> Result<(), String> {
    let account = runtime
        .settings
        .mcp_account(project_id.as_deref(), &server)
        .await?;
    account
        .login(login_id, |url| {
            app.opener()
                .open_url(url.as_str(), None::<&str>)
                .map_err(|_| "无法在浏览器中打开 MCP 授权页。".into())
        })
        .await
}

#[tauri::command]
fn preview_mcp_oauth_cancel(login_id: String, runtime: State<'_, Preview>) -> bool {
    runtime.settings.cancel_mcp_login(&login_id)
}

#[tauri::command]
async fn preview_mcp_oauth_logout(
    project_id: Option<String>,
    server: String,
    runtime: State<'_, Preview>,
) -> Result<(), String> {
    runtime
        .settings
        .mcp_account(project_id.as_deref(), &server)
        .await?
        .logout()
        .await
}

/// The models a built-in provider offers now. Nothing is saved until the user saves the form.
#[tauri::command]
async fn preview_provider_models(
    service: String,
    runtime: State<'_, Preview>,
) -> Result<Value, String> {
    runtime.models.get(&service).await
}

/// Takes over the thinking levels the online list names for saved models, and nothing else.
#[tauri::command]
async fn preview_provider_levels(
    id: String,
    models: Vec<ModelLevels>,
    runtime: State<'_, Preview>,
) -> Result<Value, String> {
    runtime
        .settings
        .save_levels(&id, models, Arc::clone(&runtime.process))
        .await
}

#[tauri::command]
async fn preview_provider_save(
    config: ProviderDraft,
    runtime: State<'_, Preview>,
) -> Result<Value, String> {
    runtime
        .settings
        .save_provider(config, Arc::clone(&runtime.process))
        .await
}

#[tauri::command]
async fn preview_provider_login(
    config: ProviderDraft,
    on_code: tauri::ipc::Channel<Value>,
    attempt_id: String,
    app: AppHandle,
    runtime: State<'_, Preview>,
) -> Result<Value, String> {
    runtime
        .settings
        .login_provider(
            config,
            &attempt_id,
            Arc::clone(&runtime.process),
            |url| {
                app.opener()
                    .open_url(url.as_str(), None::<&str>)
                    .map_err(|_| "无法打开浏览器进行授权。".into())
            },
            |notice| {
                on_code
                    .send(notice)
                    .map_err(|_| "无法显示设备验证码，请重试。".into())
            },
        )
        .await
}

#[tauri::command]
async fn preview_provider_cancel(
    attempt_id: String,
    runtime: State<'_, Preview>,
) -> Result<(), String> {
    runtime.settings.chatgpt_auth.cancel(&attempt_id).await;
    Ok(())
}

#[tauri::command]
async fn preview_provider_select(id: String, runtime: State<'_, Preview>) -> Result<Value, String> {
    runtime
        .settings
        .select_provider(&id, Arc::clone(&runtime.process))
        .await
}

#[tauri::command]
async fn preview_provider_sign_out(
    id: String,
    expected_revision: u64,
    runtime: State<'_, Preview>,
) -> Result<Value, String> {
    runtime
        .settings
        .sign_out_provider(&id, expected_revision, Arc::clone(&runtime.process))
        .await
}

#[tauri::command]
async fn preview_provider_remove(
    id: String,
    expected_revision: Option<u64>,
    runtime: State<'_, Preview>,
) -> Result<Value, String> {
    runtime
        .settings
        .remove_provider(&id, expected_revision, Arc::clone(&runtime.process))
        .await
}

#[tauri::command]
async fn preview_provider_quota(
    id: String,
    model_id: String,
    force: bool,
    cached_only: Option<bool>,
    runtime: State<'_, Preview>,
) -> Result<Value, String> {
    Ok(runtime
        .settings
        .provider_quota(&id, &model_id, force, cached_only.unwrap_or(false))
        .await)
}

#[tauri::command]
async fn preview_provider_test_model(
    id: String,
    model_id: String,
    runtime: State<'_, Preview>,
) -> Result<(), String> {
    runtime.settings.test_provider_model(&id, &model_id).await
}

#[tauri::command]
async fn preview_chatgpt_login(
    route: Option<chatgpt_auth::LoginRoute>,
    account_id: Option<String>,
    attempt_id: String,
    app: AppHandle,
    runtime: State<'_, Preview>,
) -> Result<Value, String> {
    let auth = &runtime.settings.chatgpt_auth;
    let mut canceled = auth.begin(&attempt_id).await?;
    let signed_in = tokio::select! {
        biased;
        _ = canceled.wait_for(|value| *value) => Err("已取消 ChatGPT 登录。".into()),
        result = async {
            let existing = match account_id {
                Some(id) => Some(runtime.settings.plan_identity(&id).await?),
                None => None,
            };
            auth.login(route.unwrap_or_default(),existing.as_ref(), |url| {
                app.opener().open_url(url.as_str(), None::<&str>)
                    .map_err(|_| "无法打开浏览器进行 ChatGPT 登录。".into())
            }).await
        } => result,
    };
    if !auth.finish(&attempt_id).await {
        return Err("已取消 ChatGPT 登录。".into());
    }
    runtime
        .settings
        .save_chatgpt(signed_in?, Arc::clone(&runtime.process))
        .await
}

#[tauri::command]
async fn preview_chatgpt_cancel(
    attempt_id: String,
    runtime: State<'_, Preview>,
) -> Result<(), String> {
    runtime.settings.chatgpt_auth.cancel(&attempt_id).await;
    Ok(())
}

#[tauri::command]
async fn preview_chatgpt_select(
    account_id: Option<String>,
    runtime: State<'_, Preview>,
) -> Result<Value, String> {
    runtime
        .settings
        .select_chatgpt(account_id, Arc::clone(&runtime.process))
        .await
}

#[tauri::command]
async fn preview_chatgpt_roles_save(
    account_id: String,
    models: PlanRoles,
    runtime: State<'_, Preview>,
) -> Result<Value, String> {
    runtime
        .settings
        .save_chatgpt_roles(&account_id, models, Arc::clone(&runtime.process))
        .await
}

#[tauri::command]
async fn preview_chatgpt_refresh(
    account_id: String,
    runtime: State<'_, Preview>,
) -> Result<Value, String> {
    runtime
        .settings
        .refresh_chatgpt(&account_id, Arc::clone(&runtime.process))
        .await
}

#[tauri::command]
async fn preview_chatgpt_sign_out(
    account_id: String,
    runtime: State<'_, Preview>,
) -> Result<Value, String> {
    runtime
        .settings
        .sign_out_chatgpt(&account_id, Arc::clone(&runtime.process))
        .await
}

#[tauri::command]
async fn preview_workspace_choose(
    app: AppHandle,
    runtime: State<'_, Preview>,
) -> Result<Option<Value>, String> {
    let initial = runtime.settings.workspace_root().await;
    let Some(path) = pick_local_folder(&app, "选择工作区目录", initial).await? else {
        return Ok(None);
    };
    runtime
        .settings
        .choose_workspace(path, Arc::clone(&runtime.process))
        .await
        .inspect(|_| {
            runtime.notes.request();
        })
        .map(Some)
}

#[tauri::command]
async fn preview_project_add(app: AppHandle, runtime: State<'_, Preview>) -> Result<Value, String> {
    let initial = runtime.settings.workspace_root().await;
    let Some(path) = pick_local_folder(&app, "选择项目文件夹", initial).await? else {
        return Ok(runtime.settings.view().await);
    };
    runtime
        .settings
        .add_project(path, Arc::clone(&runtime.process))
        .await
        .inspect(|_| {
            runtime.notes.request();
        })
}

#[tauri::command]
async fn preview_project_pick(
    app: AppHandle,
    runtime: State<'_, Preview>,
) -> Result<Option<Value>, String> {
    let initial = runtime.settings.workspace_root().await;
    let Some(path) = pick_local_folder(&app, "选择项目文件夹", initial).await? else {
        return Ok(None);
    };
    runtime.settings.pick_project(path).await.map(Some)
}

#[tauri::command]
async fn preview_workspace_projects_apply(
    paths: Vec<PathBuf>,
    action: ProjectAction,
    runtime: State<'_, Preview>,
) -> Result<Value, String> {
    runtime
        .settings
        .apply_pending_projects(paths, action, Arc::clone(&runtime.process))
        .await
        .inspect(|_| {
            if matches!(action, ProjectAction::Register) {
                runtime.notes.request();
            }
        })
}

#[tauri::command]
async fn preview_project_notes_wait(runtime: State<'_, Preview>) -> Result<bool, String> {
    let ticket = runtime.notes.request();
    Ok(runtime.notes.wait(ticket, Duration::from_secs(10)).await)
}

#[tauri::command]
async fn preview_project_notes_save(
    id: String,
    description: Option<String>,
    aliases: Option<Vec<String>>,
    runtime: State<'_, Preview>,
) -> Result<Value, String> {
    runtime
        .settings
        .save_project_note(&id, description, aliases, Arc::clone(&runtime.process))
        .await
}

#[tauri::command]
async fn preview_project_notes_regenerate(
    id: String,
    runtime: State<'_, Preview>,
) -> Result<Value, String> {
    runtime
        .settings
        .generate_project_note(&id, true, Arc::clone(&runtime.process))
        .await
}

#[derive(Deserialize)]
struct ProjectCreationPlan {
    root: PathBuf,
    name: String,
    description: String,
}

async fn project_rpc(
    core: Arc<CoreProcess>,
    method: &'static str,
    params: Value,
) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || core.request(method.into(), params))
        .await
        .map_err(|_| "暂时无法联系核心。")?
        .map_err(|error| {
            error["message"]
                .as_str()
                .unwrap_or("核心未能处理项目操作。")
                .to_owned()
        })
}

async fn create_requirement_project(
    settings: &PreviewSettings,
    core: Arc<CoreProcess>,
    confirmation: Value,
) -> Result<Value, String> {
    let request_id = confirmation["requestId"].clone();
    let prepared = project_rpc(
        Arc::clone(&core),
        "host/requirement/create/prepare",
        confirmation,
    )
    .await?;
    let reservation = prepared["reservation"].clone();
    let result = async {
        let plan: ProjectCreationPlan =
            serde_json::from_value(prepared).map_err(|_| "核心返回了无效的新项目确认。")?;
        let id = settings
            .create_project(&plan.root, &plan.name, &plan.description, Arc::clone(&core))
            .await?;
        let requirement = project_rpc(
            Arc::clone(&core),
            "host/requirement/create/finish",
            json!({
                "requestId":request_id, "reservation":reservation, "projectId":id,
            }),
        )
        .await
        .map_err(|message| format!("项目已创建并登记，可改用这个项目继续派发。{message}"))?;
        Ok(json!({"requirement":requirement, "settings":settings.view().await}))
    }
    .await;
    if result.is_err() {
        let _ = project_rpc(
            core,
            "host/requirement/create/release",
            json!({"requestId":request_id,"reservation":reservation}),
        )
        .await;
    }
    result
}

#[derive(Deserialize)]
struct RequirementPins {
    skills: Vec<String>,
    mcp: Vec<String>,
}

#[tauri::command]
async fn preview_requirement_create(
    request_id: Value,
    name: String,
    description: String,
    requirement: String,
    worker_limit: u8,
    pins: Option<RequirementPins>,
    runtime: State<'_, Preview>,
) -> Result<Value, String> {
    let mut confirmation = json!({
        "requestId":request_id,"name":name,"description":description,"requirement":requirement,"workerLimit":worker_limit,
    });
    if let Some(pins) = pins {
        confirmation["skills"] = json!(pins.skills);
        confirmation["mcp"] = json!(pins.mcp);
    }
    create_requirement_project(
        &runtime.settings,
        Arc::clone(&runtime.process),
        confirmation,
    )
    .await
}

#[tauri::command]
async fn preview_projects_clear_missing(
    ids: Vec<String>,
    runtime: State<'_, Preview>,
) -> Result<Value, String> {
    runtime
        .settings
        .clear_missing_projects(ids, Arc::clone(&runtime.process))
        .await
}

#[tauri::command]
async fn preview_project_remove(id: String, runtime: State<'_, Preview>) -> Result<Value, String> {
    runtime
        .settings
        .remove_project(&id, Arc::clone(&runtime.process))
        .await
}

#[tauri::command]
async fn preview_project_archive(
    id: String,
    archived: bool,
    runtime: State<'_, Preview>,
) -> Result<Value, String> {
    runtime
        .settings
        .archive_project(&id, archived, Arc::clone(&runtime.process))
        .await
}

#[tauri::command]
async fn preview_archive_delete(
    project_ids: Vec<String>,
    thread_ids: Vec<String>,
    runtime: State<'_, Preview>,
) -> Result<Value, String> {
    runtime
        .settings
        .delete_archive(project_ids, thread_ids, Arc::clone(&runtime.process))
        .await
}

#[tauri::command]
async fn preview_project_context_get(
    id: String,
    runtime: State<'_, Preview>,
) -> Result<Value, String> {
    let cwd = runtime.settings.project_folder(&id).await?;
    project_rpc(
        Arc::clone(&runtime.process),
        "host/project/context/read",
        json!({"cwd":cwd}),
    )
    .await
}

#[tauri::command]
async fn preview_project_files(id: String, runtime: State<'_, Preview>) -> Result<Value, String> {
    let cwd = runtime.settings.project_folder(&id).await?;
    tauri::async_runtime::spawn_blocking(move || {
        let files = filo_agent_lib::project_file_references(&cwd)?;
        Ok(json!({"id":id,"cwd":cwd,"files":files}))
    })
    .await
    .map_err(|_| "无法检索项目文件，请重试。")?
}

#[tauri::command]
async fn preview_project_context_save(
    id: String,
    text: String,
    revision: String,
    runtime: State<'_, Preview>,
) -> Result<Value, String> {
    let cwd = runtime.settings.project_folder(&id).await?;
    project_rpc(
        Arc::clone(&runtime.process),
        "host/project/context/save",
        json!({"cwd":cwd,"text":text,"revision":revision}),
    )
    .await
}

#[tauri::command]
async fn preview_project_enabled(
    id: String,
    enabled: bool,
    runtime: State<'_, Preview>,
) -> Result<Value, String> {
    runtime
        .settings
        .set_project_enabled(&id, enabled, Arc::clone(&runtime.process))
        .await
        .inspect(|_| {
            if enabled {
                runtime.notes.request();
            }
        })
}

async fn pick_local_folder(
    app: &AppHandle,
    title: &str,
    initial: Option<PathBuf>,
) -> Result<Option<PathBuf>, String> {
    let (send, receive) = tokio::sync::oneshot::channel();
    let mut dialog = app.dialog().file().set_title(title);
    if let Some(path) = initial {
        dialog = dialog.set_directory(path);
    }
    let selected = move |path| {
        let _ = send.send(path);
    };
    dialog.pick_folder(selected);
    receive
        .await
        .map_err(|_| "文件选择器已关闭。")?
        .map(|value| {
            value
                .into_path()
                .map_err(|_| "请选择本机文件或目录。".to_string())
        })
        .transpose()
}

#[tauri::command]
async fn preview_session_export(
    app: AppHandle,
    thread_id: String,
    format: String,
    locale: Option<String>,
    runtime: State<'_, Preview>,
) -> Result<Option<String>, String> {
    let (label, extension) = match format.as_str() {
        "html" => ("HTML", "html"),
        "markdown" => ("Markdown", "md"),
        _ => return Err("请选择 HTML 或 Markdown 格式。".into()),
    };
    let core = Arc::clone(&runtime.process);
    let english = locale.as_deref() == Some("en");
    let export = tauri::async_runtime::spawn_blocking(move || {
        core.request_with_timeout(
            "host/session/export".into(),
            json!({"threadId":thread_id,"format":format,"locale":locale}),
            Duration::from_secs(120),
        )
    })
    .await
    .map_err(|_| "无法读取要导出的会话。")?
    .map_err(|error| {
        error["message"]
            .as_str()
            .unwrap_or("无法读取要导出的会话。")
            .to_owned()
    })?;
    let content = export["content"]
        .as_str()
        .ok_or("核心没有返回会话内容。")?
        .to_owned();
    let name = export["name"].as_str().unwrap_or("Filo");
    let file_name = export_filename(name, extension);
    let (send, receive) = tokio::sync::oneshot::channel();
    app.dialog()
        .file()
        .set_title(if english {
            "Export conversation"
        } else {
            "导出会话"
        })
        .add_filter(label, &[extension])
        .set_file_name(file_name)
        .save_file(move |path| {
            let _ = send.send(path);
        });
    let Some(path) = receive.await.map_err(|_| "文件选择器已关闭。")? else {
        return Ok(None);
    };
    let path = path.into_path().map_err(|_| "请选择本机文件。")?;
    if !path
        .extension()
        .and_then(|value| value.to_str())
        .is_some_and(|value| value.eq_ignore_ascii_case(extension))
    {
        return Err(format!("请保存为 .{extension} 文件。"));
    }
    let saved_name = path
        .file_name()
        .ok_or("请选择文件名。")?
        .to_string_lossy()
        .into_owned();
    tauri::async_runtime::spawn_blocking(move || write_session_export(&path, &content))
        .await
        .map_err(|_| "无法保存导出的会话。")?
        .map_err(|error| format!("无法保存导出的会话：{error}"))?;
    Ok(Some(saved_name))
}

fn export_filename(name: &str, extension: &str) -> String {
    let stem: String = name
        .chars()
        .take(56)
        .map(|value| {
            if value.is_control() || "/\\:*?\"<>|".contains(value) {
                '_'
            } else {
                value
            }
        })
        .collect();
    let stem = stem.trim_matches(|value: char| value.is_whitespace() || value == '.');
    let stem = if stem.is_empty() { "Filo" } else { stem };
    format!("{stem}.{extension}")
}

fn write_session_export(path: &Path, content: &str) -> io::Result<()> {
    let directory = path.parent().ok_or(io::ErrorKind::InvalidInput)?;
    let mut temp = NamedTempFile::new_in(directory)?;
    temp.write_all(content.as_bytes())?;
    temp.as_file().sync_all()?;
    temp.persist(path)?;
    Ok(())
}

#[tauri::command]
async fn preview_provider_limit_save(
    origin: String,
    limit: usize,
    runtime: State<'_, Preview>,
) -> Result<Value, String> {
    runtime.settings.save_provider_limit(origin, limit).await
}

#[tauri::command]
async fn preview_preferences_save(
    approval_mode: Option<ApprovalMode>,
    worker_limit: Option<u8>,
    requirement_limit: Option<u16>,
    command_limit: Option<u16>,
    hub_dispatch: Option<HubDispatchMode>,
    runtime: State<'_, Preview>,
) -> Result<Value, String> {
    runtime
        .settings
        .save_preferences(
            approval_mode,
            worker_limit,
            requirement_limit,
            command_limit,
            hub_dispatch,
            Arc::clone(&runtime.process),
        )
        .await
}

#[tauri::command]
async fn token_activity(runtime: State<'_, Preview>) -> Result<BTreeMap<String, u64>, String> {
    indexed_activity(Arc::clone(&runtime.process)).await
}

async fn indexed_activity(process: Arc<CoreProcess>) -> Result<BTreeMap<String, u64>, String> {
    let mut usage = tauri::async_runtime::spawn_blocking(move || {
        process.request_with_timeout(
            "ui/session/usage".into(),
            json!({"since":null,"includeActivity":true}),
            Duration::from_secs(120),
        )
    })
    .await
    .map_err(|_| "无法读取用量")?
    .map_err(|_| "无法读取用量")?;
    serde_json::from_value(usage["localActivity"].take()).map_err(|_| "无法读取用量".into())
}

#[tauri::command]
async fn app_info(app: AppHandle) -> Result<Value, String> {
    filo_agent_lib::desktop_status(app).await
}

#[tauri::command]
async fn set_computer_use_enabled(
    app: AppHandle,
    enabled: bool,
) -> Result<Vec<&'static str>, String> {
    filo_agent_lib::configure_computer_use(app, enabled).await
}

fn main() {
    match std::env::args_os()
        .nth(1)
        .as_deref()
        .and_then(|value| value.to_str())
    {
        Some("--filo-browser-shared") => return exit_on_error(browser::mcp::run_shared()),
        Some("--filo-cua-mcp") => return exit_on_error(filo_agent_lib::cua_mcp::run()),
        _ => {}
    }
    let context = tauri::generate_context!();
    #[cfg(windows)]
    let context = {
        let mut context = context;
        context.set_default_window_icon(Some(tauri::include_image!("icons/caption.png")));
        context
    };
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_opener::init())
        .manage(std::sync::Mutex::new(
            preview_notifications::Notifications::default(),
        ))
        .manage(preview_attachments::DroppedAttachments::default())
        .on_webview_event(preview_attachments::on_webview_event)
        .setup(|app| {
            #[cfg(windows)]
            preview_window::install_tray(app.handle())?;
            app.manage(start(app.handle())?);
            #[cfg(target_os = "macos")]
            preview_window::install_quit_menu(app.handle())?;
            #[cfg(windows)]
            if let Some(window) = app.get_webview_window("preview") {
                filo_agent_lib::windows_chrome::configure_windows_chrome(&window)?;
            }
            let mut changes = app.state::<Preview>().settings.quota_changes();
            let quota_app = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                while changes.changed().await.is_ok() {
                    // Coalesce updates without broadcasting account or model identifiers.
                    tokio::time::sleep(std::time::Duration::from_millis(150)).await;
                    changes.borrow_and_update();
                    let _ = quota_app.emit_to("preview", "filo-provider-quota-updated", ());
                }
            });
            let notes_app = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                let runtime = notes_app.state::<Preview>();
                runtime
                    .notes
                    .run(&runtime.settings, &runtime.process, |event| {
                        let _ = notes_app.emit_to("preview", "filo-project-note-updated", event);
                    })
                    .await;
            });
            let app = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                let runtime = app.state::<Preview>();
                runtime
                    .settings
                    .refresh_saved_chatgpt(Arc::clone(&runtime.process), || {
                        let _ = app.emit_to("preview", "filo-plan-catalog-updated", ());
                    })
                    .await;
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            #[cfg(windows)]
            filo_agent_lib::windows_chrome::set_caption_colors,
            preview_window::preview_set_language,
            core_preview_request,
            preview_settings_get,
            preview_role_model_save,
            preview_worker_models_save,
            preview_fallback_model_save,
            preview_context_window_save,
            preview_set_linked_skill_source,
            preview_set_mcp_preference,
            preview_mcp_oauth_status,
            preview_mcp_oauth_login,
            preview_mcp_oauth_cancel,
            preview_mcp_oauth_logout,
            preview_provider_models,
            preview_provider_save,
            preview_provider_levels,
            preview_provider_login,
            preview_provider_cancel,
            preview_provider_select,
            preview_provider_sign_out,
            preview_provider_remove,
            preview_provider_quota,
            preview_provider_test_model,
            preview_chatgpt_login,
            preview_chatgpt_cancel,
            preview_chatgpt_select,
            preview_chatgpt_roles_save,
            preview_chatgpt_refresh,
            preview_chatgpt_sign_out,
            preview_project_add,
            preview_project_pick,
            preview_workspace_choose,
            preview_workspace_projects_apply,
            preview_project_notes_wait,
            preview_project_notes_save,
            preview_project_notes_regenerate,
            preview_project_context_get,
            preview_project_context_save,
            preview_project_files,
            preview_file_refs::preview_inspect_paths,
            preview_file_refs::preview_read_file_reference,
            preview_file_refs::preview_read_file,
            preview_file_refs::preview_read_pdf,
            preview_file_refs::preview_inline_image,
            preview_file_refs::preview_save_file_reference,
            preview_requirement_create,
            preview_project_remove,
            preview_projects_clear_missing,
            preview_project_archive,
            preview_archive_delete,
            preview_project_enabled,
            preview_session_export,
            preview_attachments::preview_pick_attachments,
            preview_attachments::preview_read_dropped_attachments,
            preview_preferences_save,
            preview_provider_limit_save,
            token_activity,
            app_info,
            set_computer_use_enabled,
            cua_permissions::request_computer_use_accessibility,
            cua_permissions::request_computer_use_screen,
            window_monitor::open_window_monitor,
            window_monitor::cua_monitor_frame,
            browser::settings::browser_settings,
            browser::settings::browser_enable,
            browser::settings::browser_choose,
            browser::settings::browser_open,
            browser::settings::browser_clear,
            #[cfg(target_os = "macos")]
            browser::fetch::browser_download_status,
            #[cfg(target_os = "macos")]
            browser::fetch::browser_cancel_download,
            #[cfg(target_os = "macos")]
            browser::fetch::browser_download,
            #[cfg(target_os = "macos")]
            browser::fetch::browser_delete_download,
        ])
        .on_window_event(|window, event| {
            if window.label() != "preview" {
                return;
            }
            match event {
                WindowEvent::DragDrop(_) => window
                    .state::<preview_attachments::DroppedAttachments>()
                    .window_event(event),
                WindowEvent::Focused(true) => preview_notifications::focused(window.app_handle()),
                WindowEvent::CloseRequested { api, .. }
                    if cfg!(any(target_os = "macos", windows)) =>
                {
                    api.prevent_close();
                    if window.hide().is_ok() {
                        let _ = window.emit("filo-preview-hidden", ());
                    }
                }
                _ => {}
            }
        })
        .build(context)
        .expect("Could not open Filo Preview")
        .run(|app, event| match event {
            #[cfg(target_os = "macos")]
            RunEvent::Reopen { .. } => preview_window::restore(app),
            RunEvent::ExitRequested { api, .. } => preview_window::on_exit_requested(app, api),
            RunEvent::Exit => {
                app.state::<Preview>().process.stop();
                tauri::async_runtime::block_on(browser::stop());
                browser::channel::cleanup();
                window_monitor::cleanup();
            }
            _ => {}
        });
}

fn exit_on_error(result: io::Result<()>) {
    if result.is_err() {
        std::process::exit(1);
    }
}

#[cfg(test)]
mod workspace_tests {
    use super::*;
    use http_body_util::{BodyExt, Full};
    use hyper::{
        Request, Response,
        body::{Bytes, Incoming},
        server::conn::http1,
        service::service_fn,
    };
    use hyper_util::rt::TokioIo;
    use std::convert::Infallible;
    use tokio::net::TcpListener;

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn compiled_core_reports_indexed_activity_without_starting_a_model() -> io::Result<()> {
        let (Some(core), Some(agent)) = (
            std::env::var_os("FILO_TEST_CORE"),
            std::env::var_os("FILO_TEST_AGENT"),
        ) else {
            return Ok(());
        };
        let data = tempfile::tempdir()?;
        let root = data.path().canonicalize()?;
        let sessions = directory(&root.join("sessions"))?;
        let nested = directory(&sessions.join("project").join("group"))?;
        let process = CoreProcess::start(
            CorePaths {
                core: core.into(),
                agent: agent.into(),
                core_data: root.join("core"),
                sessions,
                providers: None,
                runtime: None,
                tools: None,
            },
            Arc::new(|_| {}),
        )?;
        let activity = || indexed_activity(Arc::clone(&process));
        assert!(activity().await.unwrap().is_empty());
        let header = json!({"type":"session","id":"example","cwd":root,"version":3,"timestamp":"2026-01-01T00:00:00Z"});
        let reply = json!({"type":"message","id":"one","parentId":null,"timestamp":"2026-01-01T00:00:00Z","message":{
            "role":"assistant","content":"fixture","usage":{"totalTokens":91}
        }});
        let first = nested.join("first.jsonl");
        let second = nested.join("second.jsonl");
        fs::write(&first, format!("{header}\n{reply}\n"))?;
        fs::copy(&first, &second)?;
        assert_eq!(activity().await.unwrap().values().sum::<u64>(), 91);
        fs::rename(&first, root.join("moved.jsonl"))?;
        assert_eq!(activity().await.unwrap().values().sum::<u64>(), 91);
        fs::rename(&second, root.join("also-moved.jsonl"))?;
        assert!(activity().await.unwrap().is_empty());
        process.stop();
        Ok(())
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn compiled_core_expands_commands_from_installed_pi_resources() -> io::Result<()> {
        let (Some(core), Some(agent)) = (
            std::env::var_os("FILO_TEST_CORE"),
            std::env::var_os("FILO_TEST_AGENT"),
        ) else {
            return Ok(());
        };
        let data = tempfile::tempdir()?;
        let root = data.path().canonicalize()?;
        let home = root.join("home");
        let pi = directory(&home.join(".pi/agent"))?;
        let trusted = directory(&root.join("trusted"))?;
        let denied = directory(&root.join("denied"))?;
        let model = json!({"provider":"filo-dev","id":"echo"});
        let projects = json!([
            {"id":"trusted","name":"Trusted","cwd":trusted},
            {"id":"denied","name":"Denied","cwd":denied},
        ]);
        fs::write(
            root.join("preview-settings.json"),
            json!({"projects":projects}).to_string(),
        )?;
        fs::write(
            pi.join("trust.json"),
            json!({(trusted.to_str().unwrap()):true}).to_string(),
        )?;
        for project in [&trusted, &denied] {
            let config = directory(&project.join(".pi"))?;
            let pack = config.join("npm/node_modules/sample");
            fs::write(
                config.join("settings.json"),
                r#"{"packages":["npm:sample@1.0.0"]}"#,
            )?;
            let prompts = directory(&pack.join("prompts/nested"))?;
            fs::write(
                pack.join("package.json"),
                r#"{"name":"sample","version":"1.0.0"}"#,
            )?;
            fs::write(prompts.join("compare.md"), "Compare $1 in ${2:-draft}.")?;
            let skill = directory(&pack.join("skills/inspect"))?;
            fs::write(
                skill.join("SKILL.md"),
                "---\ndescription: Inspect a fixture\n---\nRead the pack instructions.",
            )?;
        }
        let settings = PreviewSettings::open_with_capabilities(
            &root,
            directory(&root.join("hub"))?,
            Some(filo_agent_lib::PreviewCapabilities::from_desktop(
                root.join("legacy"),
                Some(home),
            )),
        )
        .await?;
        let mut runtime = settings.bootstrap().unwrap();
        runtime["dispatch"] = json!({"hub":{"cwd":root,"model":model},"leadModel":model,"workerModel":model,"projects":projects});
        let process = CoreProcess::start(
            CorePaths {
                core: core.into(),
                agent: agent.into(),
                core_data: directory(&root.join("core"))?,
                sessions: directory(&root.join("sessions"))?,
                providers: None,
                runtime: Some(runtime),
                tools: None,
            },
            Arc::new(|_| {}),
        )?;
        let rpc = |method, params| project_rpc(Arc::clone(&process), method, params);
        let catalog = rpc("ui/capability/list", json!({})).await.unwrap();
        assert_eq!(catalog["projects"][0]["prompts"][0]["name"], "compare");
        assert_eq!(catalog["projects"][1]["prompts"], json!([]));
        for project in ["trusted", "denied"] {
            rpc(
                "ui/thread/start",
                json!({"threadId":project,"role":"act","projectId":project}),
            )
            .await
            .unwrap();
        }
        let send = |thread: &'static str, input: &'static str, count: usize| async move {
            rpc("ui/turn/start", json!({"threadId":thread,"input":[{"type":"text","text":input}],"context":{"sections":{}}})).await.unwrap();
            tokio::time::timeout(Duration::from_secs(5), async {
                loop {
                    let view = rpc("ui/thread/open", json!({"threadId":thread}))
                        .await
                        .unwrap();
                    if view["status"] == "done" {
                        let items = view["items"].as_array().unwrap();
                        let mut replies = items.iter().filter(|item| item["kind"] == "assistant");
                        if let Some(last) = replies.nth(count - 1) {
                            return last["text"].as_str().unwrap().to_owned();
                        }
                    }
                    tokio::time::sleep(Duration::from_millis(20)).await;
                }
            })
            .await
            .unwrap()
        };
        assert_eq!(
            send("trusted", "/compare \"sample report\"", 1).await,
            "Compare sample report in draft."
        );
        let skill = send("trusted", "/skill:inspect Check the report.", 2).await;
        assert!(skill.starts_with("<skill name=\"inspect\""));
        assert!(skill.ends_with("Read the pack instructions.\n</skill>\n\nCheck the report."));
        assert_eq!(
            send("denied", "/compare \"sample report\"", 1).await,
            "/compare \"sample report\""
        );
        process.stop();
        Ok(())
    }

    #[cfg(unix)]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn compiled_core_receives_capability_settings_without_a_provider() -> io::Result<()> {
        let (Some(core), Some(agent)) = (
            std::env::var_os("FILO_TEST_CORE"),
            std::env::var_os("FILO_TEST_AGENT"),
        ) else {
            return Ok(());
        };
        let data = tempfile::tempdir()?;
        let root = data.path().canonicalize()?;
        let hub = directory(&root.join("hub"))?;
        let home = root.join("home");
        let skill = home.join(".codex/skills/check/SKILL.md");
        let original = b"---\ndescription: Check fixture\n---\nTest steps.\n";
        fs::create_dir_all(skill.parent().unwrap())?;
        fs::write(&skill, original)?;
        let trusted = directory(&root.join("trusted"))?;
        let untrusted = directory(&root.join("untrusted"))?;
        fs::write(
            root.join("preview-settings.json"),
            json!({"projects":[
                {"id":"trusted","name":"Trusted","cwd":trusted},
                {"id":"untrusted","name":"Untrusted","cwd":untrusted},
            ]})
            .to_string(),
        )?;
        let pi = directory(&home.join(".pi/agent"))?;
        fs::write(
            pi.join("trust.json"),
            json!({(trusted.to_str().unwrap()):true}).to_string(),
        )?;
        let personal_mcp = pi.join("mcp.json");
        let personal = br#"{"mcpServers":{"docs":{"command":"fixture","toolExposure":{"i*":"deferred","*":"hidden","ask":"direct"}}}}"#;
        fs::write(&personal_mcp, personal)?;
        let project_mcp = directory(&trusted.join(".pi"))?.join("mcp.json");
        let project = br#"{"mcpServers":{"docs":{"enabled":false,"exposure":"hidden"}}}"#;
        fs::write(&project_mcp, project)?;
        let source = || {
            filo_agent_lib::PreviewCapabilities::from_desktop(
                root.join("legacy"),
                Some(home.clone()),
            )
        };
        let settings =
            PreviewSettings::open_with_capabilities(&root, hub.clone(), Some(source())).await?;
        let process = CoreProcess::start(
            CorePaths {
                core: core.into(),
                agent: agent.into(),
                core_data: directory(&root.join("core"))?,
                sessions: directory(&root.join("sessions"))?,
                providers: None,
                runtime: settings.bootstrap(),
                tools: None,
            },
            Arc::new(|_| {}),
        )?;
        let view = || project_rpc(Arc::clone(&process), "ui/capability/list", json!({}));
        assert_eq!(view().await.unwrap()["user"]["skills"][0]["name"], "check");
        settings
            .set_linked_skill_source("codex", false, Arc::clone(&process))
            .await
            .unwrap();
        let after = view().await.unwrap();
        assert_eq!(after["sources"][0]["enabled"], false);
        assert_eq!(after["user"]["skills"], json!([]));
        assert_eq!(after["projects"][0]["mcp"][0]["status"], "disabled");
        let enable = |enabled| McpPreference {
            enabled: Some(enabled),
            ..Default::default()
        };
        settings
            .set_mcp_preference(None, "docs", enable(false), Arc::clone(&process))
            .await
            .unwrap();
        assert!(
            settings
                .set_mcp_preference(
                    Some("untrusted"),
                    "docs",
                    enable(true),
                    Arc::clone(&process)
                )
                .await
                .is_err()
        );
        settings
            .set_mcp_preference(Some("trusted"), "docs", enable(true), Arc::clone(&process))
            .await
            .unwrap();
        assert_eq!(
            view().await.unwrap()["projects"][0]["mcp"][0]["exposure"],
            "hidden"
        );
        settings
            .set_mcp_preference(
                Some("trusted"),
                "docs",
                McpPreference {
                    enabled: None,
                    exposure: Some(filo_agent_lib::McpExposure::Deferred),
                },
                Arc::clone(&process),
            )
            .await
            .unwrap();
        let after = view().await.unwrap();
        assert_eq!(after["user"]["mcp"][0]["status"], "disabled");
        assert_eq!(after["projects"][0]["mcp"][0]["status"], "ready");
        assert_eq!(after["projects"][0]["mcp"][0]["exposure"], "deferred");
        assert_eq!(after["projects"][1]["mcp"][0]["status"], "disabled");
        assert_eq!(fs::read(&skill)?, original);
        assert_eq!(fs::read(&personal_mcp)?, personal);
        assert_eq!(fs::read(&project_mcp)?, project);
        let reopened = PreviewSettings::open_with_capabilities(&root, hub, Some(source())).await?;
        let stored = &reopened.bootstrap().unwrap()["capabilities"];
        assert_eq!(stored["sources"][0]["enabled"], false);
        assert_eq!(stored["user"]["mcp"][0]["status"], "disabled");
        assert_eq!(stored["projects"][0]["mcp"][0]["status"], "ready");
        assert_eq!(
            stored["projects"][0]["mcp"][0]["spec"]["exposure"],
            "deferred"
        );
        assert_eq!(
            stored["projects"][0]["mcp"][0]["spec"]["toolExposure"],
            json!([
                {"pattern":"i*","exposure":"deferred"},
                {"pattern":"*","exposure":"hidden"},
                {"pattern":"ask","exposure":"direct"},
            ])
        );
        assert_eq!(
            stored["projects"][0]["mcp"][0]["spec"]["command"],
            "fixture"
        );
        process.stop();
        Ok(())
    }

    #[cfg(unix)]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn compiled_core_runs_a_user_command_and_lists_the_created_project_file() -> io::Result<()>
    {
        let (Some(core), Some(agent)) = (
            std::env::var_os("FILO_TEST_CORE"),
            std::env::var_os("FILO_TEST_AGENT"),
        ) else {
            return Ok(());
        };
        let data = tempfile::tempdir()?;
        let root = data.path().canonicalize()?;
        let cwd = root.join("fixtures");
        fs::create_dir(&cwd)?;
        let model = json!({"provider":"filo-dev","id":"echo"});
        let process = CoreProcess::start(
            CorePaths {
                core: core.into(),
                agent: agent.into(),
                core_data: root.join("core"),
                sessions: root.join("sessions"),
                providers: None,
                tools: None,
                runtime: Some(json!({"providers":[],"dispatch":{
                    "hub":{"cwd":root,"model":model},"leadModel":model,"workerModel":model,
                    "projects":[{"id":"project","name":"Fixture","cwd":cwd}],
                }})),
            },
            Arc::new(|_| {}),
        )?;
        let rpc = |method, params| project_rpc(Arc::clone(&process), method, params);
        rpc(
            "ui/thread/start",
            json!({"threadId":"fixture","role":"act","projectId":"project"}),
        )
        .await
        .unwrap();
        rpc("ui/shell/run", json!({
            "threadId":"fixture","command":"printf 'sample' > 'generated note.txt'; printf 'finished'",
            "excludeFromContext":true,
        })).await.unwrap();
        let result = tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                let view = rpc("ui/thread/open", json!({"threadId":"fixture"}))
                    .await
                    .unwrap();
                if let Some(item) = view["items"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .find(|item| item["kind"] == "shell")
                {
                    break item.clone();
                }
                tokio::time::sleep(Duration::from_millis(15)).await;
            }
        })
        .await
        .unwrap();
        assert_eq!(result["output"], "finished");
        assert_eq!(result["excludeFromContext"], true);
        assert_eq!(result["exitCode"], 0);
        assert_eq!(fs::read(cwd.join("generated note.txt"))?, b"sample");
        assert_eq!(
            filo_agent_lib::project_file_references(&cwd).unwrap(),
            ["generated note.txt"]
        );
        process.stop();
        Ok(())
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn confirmed_project_runs_through_native_registration_and_dispatch() -> io::Result<()> {
        let (Some(core), Some(agent)) = (
            std::env::var_os("FILO_TEST_CORE"),
            std::env::var_os("FILO_TEST_AGENT"),
        ) else {
            return Ok(());
        };
        let server = TcpListener::bind("127.0.0.1:0").await?;
        let upstream = server.local_addr()?;
        let provider = tokio::spawn(async move {
            while let Ok((socket, _)) = server.accept().await {
                tokio::spawn(async move {
                    let handler = service_fn(|request: Request<Incoming>| async {
                        let bytes = request.into_body().collect().await.unwrap().to_bytes();
                        let model: Value = serde_json::from_slice(&bytes).unwrap();
                        let message = model["messages"].as_array().unwrap().last().unwrap();
                        let latest = message["content"].as_str().unwrap_or_default();
                        let (delta, stop) = if model["model"] == "hub"
                            && latest.starts_with("Create a fixture project")
                        {
                            let reference = latest
                                .split_once("filo-user:")
                                .unwrap()
                                .1
                                .chars()
                                .take(24)
                                .collect::<String>();
                            let args = json!({"name":"suggested","description":"Initial note","reason":"No projects registered",
                                "requirement":"Build the sample","userMessageIds":[format!("filo-user:{reference}")]});
                            (
                                json!({"tool_calls":[{"index":0,"type":"function","id":"create-fixture","function":{"name":"propose_new_project","arguments":args.to_string()}}]}),
                                "tool_calls",
                            )
                        } else if model["model"] == "lead" && message["role"] == "user" {
                            let args = json!({"section":"conventions", "content":"- Confirmed project convention."});
                            (
                                json!({"tool_calls":[{"index":0,"type":"function","id":"map-fixture","function":{"name":"update_project_map","arguments":args.to_string()}}]}),
                                "tool_calls",
                            )
                        } else {
                            (json!({"content":"Fixture requirement complete."}), "stop")
                        };
                        let start =
                            json!({"choices":[{"index":0,"delta":delta,"finish_reason":null}]});
                        let finish =
                            json!({"choices":[{"index":0,"delta":{},"finish_reason":stop}]});
                        Ok::<_, Infallible>(
                            Response::builder()
                                .header("content-type", "text/event-stream")
                                .body(Full::new(Bytes::from(format!(
                                    "data: {start}\n\ndata: {finish}\n\ndata: [DONE]\n\n"
                                ))))
                                .unwrap(),
                        )
                    });
                    let _ = http1::Builder::new()
                        .serve_connection(TokioIo::new(socket), handler)
                        .await;
                });
            }
        });
        let data = tempfile::tempdir()?;
        let data_path = data.path().canonicalize()?;
        let workspace = data_path.join("workspace");
        let hub = data_path.join("hub");
        fs::create_dir(&workspace)?;
        fs::create_dir(&hub)?;
        let settings = PreviewSettings::open(&data_path, hub.clone()).await?;
        let (notices, received) = std::sync::mpsc::channel();
        let process = CoreProcess::start(
            CorePaths {
                core: core.into(),
                agent: agent.into(),
                core_data: data_path.join("core"),
                sessions: data_path.join("sessions"),
                providers: None,
                runtime: None,
                tools: None,
            },
            Arc::new(move |message| {
                if message["method"] == "host/notification" {
                    notices.send(message["params"].clone()).unwrap();
                }
            }),
        )?;
        settings
            .choose_workspace(workspace.clone(), Arc::clone(&process))
            .await
            .unwrap();
        let config: ProviderDraft = serde_json::from_value(json!({"baseUrl":format!("http://{upstream}/v1"),
            "api":"openai-completions","hubModel":"hub","leadModel":"lead","workerModel":"lead","contextWindow":16000,"maxTokens":1024})).unwrap();
        let state = settings
            .save_provider(config, Arc::clone(&process))
            .await
            .unwrap();
        assert_eq!(state["dispatchReady"], true);
        assert_eq!(state["projects"], json!([]));
        let view = settings
            .save_preferences(None, None, Some(1), Some(3), None, Arc::clone(&process))
            .await
            .unwrap();
        assert_eq!(view["requirementLimit"], 1);
        assert_eq!(view["commandLimit"], 3);
        let origin = format!("http://{upstream}");
        assert!(
            settings
                .save_provider_limit(origin.clone(), 1025)
                .await
                .is_err()
        );
        let view = settings.save_provider_limit(origin, 2).await.unwrap();
        assert_eq!(view["providerLimits"][0]["limit"], 2);
        let saved = PreviewSettings::open(&data_path, hub.clone()).await?;
        let saved_view = saved.view().await;
        assert_eq!(saved_view["providerLimits"], view["providerLimits"]);
        assert_eq!(saved_view["requirementLimit"], 1);
        assert_eq!(saved_view["commandLimit"], 3);
        drop(saved);
        project_rpc(
            Arc::clone(&process),
            "ui/thread/start",
            json!({"threadId":"fixture","role":"hub"}),
        )
        .await
        .unwrap();
        project_rpc(Arc::clone(&process), "ui/turn/start", json!({"threadId":"fixture","input":[{"type":"text","text":"Create a fixture project"}],"context":{"sections":{}}})).await.unwrap();
        let request_id = tokio::time::timeout(Duration::from_secs(8), async {
            loop {
                let view = project_rpc(Arc::clone(&process), "ui/subscribe", json!({}))
                    .await
                    .unwrap();
                if let Some(request) = view["requests"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .find(|request| !request["draft"]["newProject"].is_null())
                {
                    assert_eq!(view["requirements"], json!([]));
                    break request["id"].clone();
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .unwrap();
        let occupied = workspace.join("occupied");
        fs::create_dir(&occupied)?;
        fs::write(occupied.join("existing.txt"), "keep")?;
        let confirm = |name: &str| json!({"requestId":request_id,"name":name,"description":"Confirmed note","requirement":"Confirmed requirement","workerLimit":2});
        assert!(
            create_requirement_project(&settings, Arc::clone(&process), confirm("occupied"))
                .await
                .is_err()
        );
        assert_eq!(fs::read_to_string(occupied.join("existing.txt"))?, "keep");
        assert!(
            settings.view().await["projects"]
                .as_array()
                .unwrap()
                .is_empty()
        );
        let folder = workspace.join("created");
        let result =
            create_requirement_project(&settings, Arc::clone(&process), confirm("created"))
                .await
                .unwrap();
        assert_eq!(
            result["requirement"]["requirement"],
            "Confirmed requirement"
        );
        assert_eq!(result["requirement"]["project"]["cwd"], json!(folder));
        assert_eq!(
            result["settings"]["projects"][0]["description"],
            "Confirmed note"
        );
        assert!(folder.is_dir());
        assert!(
            create_requirement_project(&settings, Arc::clone(&process), confirm("second"))
                .await
                .is_err()
        );
        assert!(!workspace.join("second").exists());
        tokio::time::timeout(Duration::from_secs(8), async {
            loop {
                let view = project_rpc(Arc::clone(&process), "ui/subscribe", json!({}))
                    .await
                    .unwrap();
                if view["requirements"][0]["delivery"] == "submitted" {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .unwrap();
        let alerts: Vec<_> = received.try_iter().collect();
        let by_kind = |kind: &str| {
            alerts
                .iter()
                .filter(|alert| alert["kind"] == kind)
                .collect::<Vec<_>>()
        };
        assert_eq!(by_kind("newProject").len(), 1);
        assert_eq!(by_kind("newProject")[0]["subject"], "suggested");
        assert_eq!(by_kind("reported").len(), 1);
        assert_eq!(by_kind("reported")[0]["subject"], "created");
        assert_eq!(
            by_kind("reported")[0]["body"],
            result["requirement"]["title"]
        );
        let reopened = PreviewSettings::open(&data_path, hub).await?;
        assert_eq!(
            reopened.view().await["projects"][0]["id"],
            result["requirement"]["project"]["id"]
        );
        let map = project_rpc(
            Arc::clone(&process),
            "host/project/context/read",
            json!({"cwd":folder}),
        )
        .await
        .unwrap();
        let map_text = map["text"].as_str().unwrap();
        assert!(map_text.contains("## 约定\n- Confirmed project convention."));
        assert!(map_text.contains("## 最近任务\n- "));
        process.stop();
        provider.abort();
        Ok(())
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn workspace_discovery_waits_for_confirmation_and_remembers_user_choices()
    -> io::Result<()> {
        let (Some(core), Some(agent)) = (
            std::env::var_os("FILO_TEST_CORE"),
            std::env::var_os("FILO_TEST_AGENT"),
        ) else {
            return Ok(());
        };
        let data = tempfile::tempdir()?;
        let root = data.path().canonicalize()?;
        let workspace = root.join("workspace");
        let hub = root.join("hub");
        let project = workspace.join("project");
        let external = root.join("external");
        let other = root.join("other");
        for directory in [&workspace, &hub, &external, &other, &root.join("sessions")] {
            fs::create_dir(directory)?;
        }
        let process = CoreProcess::start(
            CorePaths {
                core: core.into(),
                agent: agent.into(),
                core_data: root.join("core"),
                sessions: root.join("sessions"),
                providers: None,
                runtime: None,
                tools: None,
            },
            Arc::new(|_| {}),
        )?;
        let settings = PreviewSettings::open(&root, hub.clone()).await?;
        let empty = settings
            .choose_workspace(workspace.clone(), process.clone())
            .await
            .unwrap();
        assert_eq!(empty["pendingProjects"], json!([]));
        fs::create_dir_all(project.join("nested"))?;
        fs::create_dir(workspace.join(".hidden"))?;
        let scanned = settings.refresh_workspace(process.clone()).await.unwrap();
        assert_eq!(scanned["projects"], json!([]));
        assert_eq!(scanned["pendingProjects"].as_array().unwrap().len(), 1);
        assert_eq!(scanned["pendingProjects"][0]["cwd"], json!(project));
        assert_eq!(scanned["pendingProjects"][0]["settling"], true);
        assert!(settings.pick_project(workspace.clone()).await.is_err());
        let picked = settings.pick_project(project.clone()).await.unwrap();
        assert_eq!(picked["pendingProjects"][0]["settling"], false);
        let registered = settings
            .apply_pending_projects(
                vec![project.clone()],
                ProjectAction::Register,
                process.clone(),
            )
            .await
            .unwrap();
        assert_eq!(registered["projects"][0]["added"], false);
        let id = registered["projects"][0]["id"].as_str().unwrap();
        let removed = settings.remove_project(id, process.clone()).await.unwrap();
        assert_eq!(removed["pendingProjects"][0]["ignored"], true);
        let picked = settings.pick_project(external.clone()).await.unwrap();
        assert_eq!(picked["projects"], json!([]));
        assert_eq!(picked["pendingProjects"][0]["added"], true);
        assert_eq!(picked["pendingProjects"][0]["settling"], false);
        settings
            .apply_pending_projects(
                vec![external.clone()],
                ProjectAction::Register,
                process.clone(),
            )
            .await
            .unwrap();
        let switched = settings
            .choose_workspace(other, process.clone())
            .await
            .unwrap();
        assert_eq!(switched["projects"][0]["cwd"], json!(external));
        assert_eq!(switched["projects"][0]["added"], true);
        assert_eq!(switched["pendingProjects"], json!([]));
        drop(settings);
        let settings = PreviewSettings::open(&root, hub).await?;
        let reopened = settings
            .choose_workspace(workspace, process.clone())
            .await
            .unwrap();
        assert_eq!(reopened["projects"][0]["cwd"], json!(external));
        assert_eq!(reopened["pendingProjects"][0]["ignored"], true);
        let picked = settings.pick_project(project.clone()).await.unwrap();
        assert_eq!(picked["pendingProjects"][0]["ignored"], false);
        let added = settings
            .apply_pending_projects(vec![project], ProjectAction::Register, process.clone())
            .await
            .unwrap();
        assert_eq!(added["projects"].as_array().unwrap().len(), 2);
        assert_eq!(added["pendingProjects"], json!([]));
        let original = added["projects"][1]["id"].clone();
        let workspace = root.join("workspace");
        let project = workspace.join("project");
        let offline = root.join("unmounted");
        fs::rename(&workspace, &offline)?;
        let unmounted = settings.refresh_workspace(process.clone()).await.unwrap();
        assert_eq!(unmounted["workspaceAvailable"], false);
        assert_eq!(unmounted["projects"][1]["missing"], true);
        fs::rename(&offline, &workspace)?;
        let sibling = workspace.join("sibling");
        fs::create_dir(&sibling)?;
        settings
            .add_project(sibling.clone(), process.clone())
            .await
            .unwrap();
        fs::rename(&project, root.join("outside"))?;
        fs::rename(&sibling, root.join("other-sibling"))?;
        let unavailable = settings.refresh_workspace(process.clone()).await.unwrap();
        assert_eq!(unavailable["projects"].as_array().unwrap().len(), 3);
        assert_eq!(unavailable["projects"][1]["missing"], true);
        assert_eq!(unavailable["projects"][2]["missing"], true);
        fs::rename(root.join("other-sibling"), &sibling)?;
        // A stale cleanup request must not drop a folder that has just returned.
        let recovered_id = unavailable["projects"][2]["id"]
            .as_str()
            .unwrap()
            .to_owned();
        let cleared = settings
            .clear_missing_projects(vec![recovered_id], process.clone())
            .await
            .unwrap();
        assert_eq!(cleared["projects"][2]["cwd"], json!(sibling));
        let partial = settings.refresh_workspace(process.clone()).await.unwrap();
        assert_eq!(partial["projects"].as_array().unwrap().len(), 2);
        assert!(
            partial["projects"]
                .as_array()
                .unwrap()
                .iter()
                .all(|p| p["id"] != original)
        );
        drop(settings);
        fs::create_dir(&project)?;
        let settings = PreviewSettings::open(&root, root.join("hub")).await?;
        let replaced = settings.view().await;
        assert_eq!(replaced["projects"].as_array().unwrap().len(), 2);
        assert_eq!(replaced["pendingProjects"][0]["cwd"], json!(project));
        let confirmed = settings
            .apply_pending_projects(vec![project], ProjectAction::Register, process.clone())
            .await
            .unwrap();
        assert_eq!(confirmed["projects"][2]["name"], "project");
        assert_ne!(confirmed["projects"][2]["id"], original);
        assert_eq!(confirmed["projects"][2]["missing"], false);
        assert_eq!(confirmed["pendingProjects"], json!([]));
        fs::rename(&sibling, root.join("other-sibling"))?;
        fs::rename(workspace.join("project"), root.join("replacement"))?;
        let ids = confirmed["projects"]
            .as_array()
            .unwrap()
            .iter()
            .map(|p| p["id"].as_str().unwrap().to_owned())
            .collect();
        let cleared = settings
            .clear_missing_projects(ids, process.clone())
            .await
            .unwrap();
        assert_eq!(cleared["projects"].as_array().unwrap().len(), 1);
        assert_eq!(cleared["projects"][0]["cwd"], json!(external));
        assert!(root.join("replacement").is_dir());
        process.stop();
        Ok(())
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn project_archive_survives_restart_and_bulk_trash_leaves_the_project_tree()
    -> io::Result<()> {
        let (Some(core), Some(agent)) = (
            std::env::var_os("FILO_TEST_CORE"),
            std::env::var_os("FILO_TEST_AGENT"),
        ) else {
            return Ok(());
        };
        let data = tempfile::tempdir()?;
        let root = data.path().canonicalize()?;
        let workspace = root.join("workspace");
        let project = workspace.join("project");
        let nested = project.join("nested");
        let hub = root.join("hub");
        let old = root.join("old");
        let old_config = root.join("old-config");
        let sessions = root.join("sessions");
        for directory in [&nested, &hub, &old, &old_config, &sessions] {
            fs::create_dir_all(directory)?;
        }
        let source_file = project.join("keep.txt");
        fs::write(&source_file, b"project source")?;
        let fixture = |dir: &Path, name: &str, cwd: &Path| -> io::Result<PathBuf> {
            let id = uuid::Uuid::new_v4().to_string();
            let header = json!({"type":"session","version":3,"id":id,"cwd":cwd,"timestamp":"2026-12-10T00:00:00.000Z"});
            let user = json!({"type":"message","id":"u","parentId":null,"message":{"role":"user","content":name},
                "timestamp":"2026-12-10T00:00:01.000Z"});
            let path = dir.join(format!("{name}-{id}.jsonl"));
            fs::write(&path, format!("{header}\n{user}\n"))?;
            Ok(path)
        };
        let ordinary = fixture(&old, "Ordinary project session", &project)?;
        let saved = fixture(&old, "Archived project session", &project)?;
        let unrelated = fixture(&old, "Nested project session", &nested)?;
        let standalone = fixture(&old, "Archived chat", &root)?;
        let unindexed = fixture(&sessions, "Unindexed current journal", &project)?;
        fs::write(
            old_config.join("workspace.json"),
            json!({"root":workspace,"added":[project],
                "notes":{(project.to_string_lossy().into_owned()):{"description":"Original routing note","aliases":["work"]}}}).to_string(),
        )?;
        fs::write(
            old_config.join("archive.json"),
            json!({"projects":[project],"sessions":{
                (saved.to_string_lossy().into_owned()):{"cwd":project,"name":"Archived project session"},
                (standalone.to_string_lossy().into_owned()):{"cwd":root,"name":"Archived chat"}
            }}).to_string(),
        )?;
        let paths = CorePaths {
            core: core.into(),
            agent: agent.into(),
            core_data: root.join("core"),
            sessions: sessions.clone(),
            providers: None,
            runtime: None,
            tools: None,
        };
        let process = CoreProcess::start(paths.clone(), Arc::new(|_| {}))?;
        let settings = PreviewSettings::open(&root, hub.clone()).await?;
        settings
            .choose_workspace(workspace.clone(), Arc::clone(&process))
            .await
            .unwrap();
        let refs = filo_agent_lib::legacy_archived_refs(&old_config, &old).unwrap();
        project_rpc(
            Arc::clone(&process),
            "host/sessions/import",
            json!({
                "sourceDir":old,"legacyHub":hub,"legacyArchived":refs,"projects":[],
            }),
        )
        .await
        .unwrap();
        let imported = filo_agent_lib::read_legacy_archived_projects(&old_config).unwrap();
        settings
            .import_legacy_projects(imported, false, Arc::clone(&process))
            .await
            .unwrap();
        let archived = settings.view().await;
        assert_eq!(archived["projects"], json!([]));
        assert_eq!(archived["pendingProjects"], json!([]));
        assert_eq!(
            archived["archivedProjects"][0]["description"],
            "Original routing note"
        );
        let id = archived["archivedProjects"][0]["id"]
            .as_str()
            .unwrap()
            .to_owned();
        assert!(
            settings
                .add_project(project.clone(), Arc::clone(&process))
                .await
                .unwrap_err()
                .contains("恢复")
        );

        process.stop();
        let settings = PreviewSettings::open(&root, hub).await?;
        let process = CoreProcess::start(
            CorePaths {
                runtime: settings.bootstrap(),
                ..paths
            },
            Arc::new(|_| {}),
        )?;
        let view = project_rpc(Arc::clone(&process), "ui/subscribe", json!({}))
            .await
            .unwrap();
        let find = |name| {
            view["threads"]
                .as_array()
                .unwrap()
                .iter()
                .find(|thread| thread["name"] == name)
                .unwrap()
        };
        let left = find("Ordinary project session");
        let individually_archived = find("Archived project session");
        let nested_session = find("Nested project session");
        assert_eq!(left["projectArchived"], true);
        assert_eq!(left["archived"], false);
        assert_eq!(left["role"], "act");
        assert_eq!(left["projectId"], id);
        assert_eq!(individually_archived["archived"], true);
        assert_eq!(nested_session["projectArchived"], false);
        assert!(
            project_rpc(
                Arc::clone(&process),
                "ui/session/archive",
                json!({"threadId":individually_archived["threadId"],"archived":false})
            )
            .await
            .is_err()
        );
        let restored = settings
            .archive_project(&id, false, Arc::clone(&process))
            .await
            .unwrap();
        assert_eq!(restored["projects"][0]["id"], id);
        let view_after = project_rpc(
            Arc::clone(&process),
            "ui/thread/open",
            json!({"threadId":individually_archived["threadId"]}),
        )
        .await
        .unwrap();
        assert_eq!(view_after["projectArchived"], false);
        assert_eq!(view_after["archived"], true);
        assert_eq!(
            view_after["items"][0]["input"][0]["text"],
            "Archived project session"
        );
        assert!(
            sessions
                .join(left["sessionRef"].as_str().unwrap())
                .is_file()
        );
        assert!(
            sessions
                .join(individually_archived["sessionRef"].as_str().unwrap())
                .is_file()
        );

        if cfg!(target_os = "macos") && std::env::var_os("FILO_TEST_ARCHIVE_TRASH").is_some() {
            settings
                .archive_project(&id, true, Arc::clone(&process))
                .await
                .unwrap();
            let deleted = settings
                .delete_archive(
                    vec![id.clone(), id],
                    vec![
                        find("Archived chat")["threadId"].as_str().unwrap().into(),
                        nested_session["threadId"].as_str().unwrap().into(),
                    ],
                    Arc::clone(&process),
                )
                .await
                .unwrap();
            assert_eq!(deleted["deleted"], 4);
            assert_eq!(deleted["projectsRemoved"], 1);
            assert_eq!(deleted["settings"]["archivedProjects"], json!([]));
            assert_eq!(deleted["settings"]["pendingProjects"], json!([]));
            let reopened = PreviewSettings::open(&root, root.join("hub")).await?;
            let scanned = reopened.refresh_workspace(process.clone()).await.unwrap();
            assert_eq!(scanned["pendingProjects"], json!([]));
            let explicit = reopened.pick_project(project.clone()).await.unwrap();
            assert_eq!(explicit["pendingProjects"][0]["cwd"], json!(project));
            let added = reopened
                .apply_pending_projects(
                    vec![project.clone()],
                    ProjectAction::Register,
                    process.clone(),
                )
                .await
                .unwrap();
            assert_eq!(added["projects"][0]["cwd"], json!(project));
            assert_eq!(added["pendingProjects"], json!([]));
            assert!(!sessions.join(left["sessionRef"].as_str().unwrap()).exists());
            assert!(
                !sessions
                    .join(individually_archived["sessionRef"].as_str().unwrap())
                    .exists()
            );
            assert!(
                !sessions
                    .join(find("Archived chat")["sessionRef"].as_str().unwrap())
                    .exists()
            );
            assert!(!unindexed.exists());
            assert!(
                sessions
                    .join(nested_session["sessionRef"].as_str().unwrap())
                    .is_file()
            );
        }
        assert_eq!(fs::read(&source_file)?, b"project source");
        for original in [ordinary, saved, unrelated, standalone] {
            assert!(original.is_file());
        }
        process.stop();
        Ok(())
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn project_notes_use_project_history_and_preserve_concurrent_manual_edits()
    -> io::Result<()> {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use tokio::sync::Notify;

        let (Some(core), Some(agent)) = (
            std::env::var_os("FILO_TEST_CORE"),
            std::env::var_os("FILO_TEST_AGENT"),
        ) else {
            return Ok(());
        };
        let data = tempfile::tempdir()?;
        let root = data.path().canonicalize()?;
        let workspace = root.join("work");
        let routing = workspace.join("routing");
        let protected = workspace.join("protected");
        let hub = root.join("hub");
        fs::create_dir_all(&routing)?;
        fs::create_dir_all(&protected)?;
        fs::write(routing.join("facts.txt"), "Fixture data")?;
        fs::write(protected.join("inventory.pdf"), "")?;
        fs::create_dir(&hub)?;
        #[cfg(unix)]
        {
            let outside = root.join("outside.txt");
            fs::write(&outside, "Outside fixture must be absent")?;
            std::os::unix::fs::symlink(outside, routing.join("README.md"))?;
        }
        let stable = tokio::time::Instant::now() + Duration::from_secs(11);
        let request_started = Arc::new(Notify::new());
        let allow_reply = Arc::new(Notify::new());
        let protected_calls = Arc::new(AtomicUsize::new(0));
        let server = TcpListener::bind("127.0.0.1:0").await?;
        let upstream = server.local_addr()?;
        let provider = tokio::spawn({
            let started = Arc::clone(&request_started);
            let resume = Arc::clone(&allow_reply);
            async move {
                while let Ok((socket, _)) = server.accept().await {
                    let started = Arc::clone(&started);
                    let resume = Arc::clone(&resume);
                    let calls = Arc::clone(&protected_calls);
                    tokio::spawn(async move {
                        let handler = service_fn(move |request: Request<Incoming>| {
                            let started = Arc::clone(&started);
                            let resume = Arc::clone(&resume);
                            let calls = Arc::clone(&calls);
                            async move {
                                let bytes = request.into_body().collect().await.unwrap().to_bytes();
                                let model: Value = serde_json::from_slice(&bytes).unwrap();
                                let input = model["messages"].as_array().unwrap().last().unwrap();
                                let input = input["content"].as_str().unwrap_or_default();
                                let payload = model.to_string();
                                let (delta, stop) = if input.starts_with("项目文件夹：") {
                                    assert_eq!(model["model"], "hub");
                                    assert!(model["tools"].as_array().is_none_or(Vec::is_empty));
                                    assert!(!payload.contains("Outside fixture must be absent"));
                                    let note = if input.starts_with("项目文件夹：protected") {
                                        if calls.fetch_add(1, Ordering::SeqCst) == 0 {
                                            return Ok::<_, Infallible>(Response::builder()
                                                .status(401)
                                                .body(Full::new(Bytes::from_static(b"{\"error\":{\"message\":\"Fixture authorization rejected\"}}")))
                                                .unwrap());
                                        }
                                        started.notify_one();
                                        resume.notified().await;
                                        json!({"description":"Outdated generated note","aliases":["outdated"]})
                                    } else if input.contains("对话节选：") {
                                        assert!(input.contains("登记随访表的工具"));
                                        json!({"description":"门诊登记和随访表管理","aliases":["门诊表单"]})
                                    } else {
                                        json!({"description":"","aliases":[]})
                                    };
                                    (json!({"content":note.to_string()}), "stop")
                                } else if input.starts_with("请修改门诊表单") {
                                    let project = payload
                                        .split(" · routing · 门诊登记和随访表管理 · 门诊表单")
                                        .next()
                                        .unwrap()
                                        .rsplit("\\n")
                                        .next()
                                        .unwrap();
                                    assert!(uuid::Uuid::parse_str(project).is_ok());
                                    let user = input
                                        .split_once("filo-user:")
                                        .unwrap()
                                        .1
                                        .chars()
                                        .take(24)
                                        .collect::<String>();
                                    let args = json!({"project":project,"requirement":"更新门诊表单",
                                        "userMessageIds":[format!("filo-user:{user}")]});
                                    (
                                        json!({"tool_calls":[{"index":0,"id":"route-by-note","type":"function",
                                        "function":{"name":"propose_requirement","arguments":args.to_string()}}]}),
                                        "tool_calls",
                                    )
                                } else {
                                    (json!({"content":"Fixture session reply."}), "stop")
                                };
                                let start = json!({"choices":[{"index":0,"delta":delta,"finish_reason":null}]});
                                let end = json!({"choices":[{"index":0,"delta":{},"finish_reason":stop}]});
                                Ok(Response::builder()
                                    .header("content-type", "text/event-stream")
                                    .body(Full::new(Bytes::from(format!(
                                        "data: {start}\n\ndata: {end}\n\ndata: [DONE]\n\n"
                                    ))))
                                    .unwrap())
                            }
                        });
                        let _ = http1::Builder::new()
                            .serve_connection(TokioIo::new(socket), handler)
                            .await;
                    });
                }
            }
        });
        let settings = Arc::new(PreviewSettings::open(&root, hub.clone()).await?);
        let process = CoreProcess::start(
            CorePaths {
                core: core.into(),
                agent: agent.into(),
                core_data: root.join("core"),
                sessions: root.join("sessions"),
                providers: None,
                runtime: None,
                tools: None,
            },
            Arc::new(|_| {}),
        )?;
        settings
            .choose_workspace(workspace, Arc::clone(&process))
            .await
            .unwrap();
        let config: ProviderDraft = serde_json::from_value(json!({"baseUrl":format!("http://{upstream}/v1"),
            "api":"openai-completions","hubModel":"hub","leadModel":"lead","workerModel":"lead","contextWindow":16000,"maxTokens":1024})).unwrap();
        settings
            .save_provider(config, Arc::clone(&process))
            .await
            .unwrap();
        let registered = settings
            .apply_pending_projects(
                vec![routing, protected],
                ProjectAction::Register,
                Arc::clone(&process),
            )
            .await
            .unwrap();
        let id = |name| {
            registered["projects"]
                .as_array()
                .unwrap()
                .iter()
                .find(|project| project["name"] == name)
                .unwrap()["id"]
                .as_str()
                .unwrap()
        };
        let route_id = id("routing");
        let protected_id = id("protected");

        let rpc = |method, params| project_rpc(Arc::clone(&process), method, params);
        rpc(
            "ui/thread/start",
            json!({"threadId":"project-chat","role":"act","projectId":route_id}),
        )
        .await
        .unwrap();
        rpc("ui/turn/start", json!({"threadId":"project-chat","input":[{"type":"text","text":"做登记随访表的工具"}],"context":{"sections":{}}})).await.unwrap();
        settings
            .save_project_note(
                protected_id,
                Some("Existing note".into()),
                None,
                Arc::clone(&process),
            )
            .await
            .unwrap();
        assert!(
            settings
                .generate_project_note(protected_id, true, Arc::clone(&process))
                .await
                .unwrap_err()
                .contains("HTTP 401")
        );
        assert_eq!(
            settings.view().await["projects"][1]["description"],
            "Existing note"
        );
        let in_flight = tokio::spawn({
            let settings = Arc::clone(&settings);
            let process = Arc::clone(&process);
            let id = protected_id.to_owned();
            async move { settings.generate_project_note(&id, true, process).await }
        });
        tokio::time::timeout(Duration::from_secs(7), request_started.notified())
            .await
            .unwrap();
        assert_eq!(
            settings
                .generate_project_note(protected_id, true, Arc::clone(&process))
                .await
                .unwrap()["status"],
            "busy"
        );
        let snapshot = rpc("ui/subscribe", json!({})).await.unwrap();
        assert_eq!(snapshot["threads"].as_array().unwrap().len(), 1);
        settings
            .save_project_note(
                protected_id,
                Some("Manually updated".into()),
                Some(vec!["alias".into()]),
                Arc::clone(&process),
            )
            .await
            .unwrap();
        allow_reply.notify_one();
        assert_eq!(in_flight.await.unwrap().unwrap()["status"], "kept");

        tokio::time::sleep_until(stable).await;
        let mut progress = Vec::new();
        let notes = preview_notes::NoteQueue::default();
        let ticket = notes.request();
        tokio::select! {
            _ = notes.run(&settings, &process, |event| {
                progress.push(json!([event["pending"], event["saved"]]));
            }) => panic!("note worker stopped"),
            ready = notes.wait(ticket, Duration::from_secs(10)) => assert!(ready),
        }
        assert_eq!(progress, [json!([[route_id], []]), json!([[], [route_id]])]);
        let reopened = PreviewSettings::open(&root, hub).await?;
        let projects = reopened.view().await["projects"].clone();
        assert_eq!(projects[0]["description"], "门诊登记和随访表管理");
        assert_eq!(projects[0]["aliases"], json!(["门诊表单"]));
        assert_eq!(projects[0]["source"], "generated");
        assert_eq!(projects[1]["description"], "Manually updated");
        assert_eq!(projects[1]["aliases"], json!(["alias"]));
        assert_eq!(projects[1]["source"], "manual");
        assert_eq!(
            rpc("ui/session/list", json!({}))
                .await
                .unwrap()
                .as_array()
                .unwrap()
                .len(),
            1
        );

        rpc("ui/thread/start", json!({"threadId":"hub","role":"hub"}))
            .await
            .unwrap();
        rpc("ui/turn/start", json!({"threadId":"hub","input":[{"type":"text","text":"请修改门诊表单"}],"context":{"sections":{}}})).await.unwrap();
        tokio::time::timeout(Duration::from_secs(8), async {
            loop {
                let view = rpc("ui/subscribe", json!({})).await.unwrap();
                if let Some(proposal) = view["requests"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .find(|request| request["draft"]["project"]["id"] == route_id)
                {
                    rpc(
                        "ui/requirement/dismiss",
                        json!({"requestId":proposal["id"]}),
                    )
                    .await
                    .unwrap();
                    break;
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .unwrap();
        process.stop();
        provider.abort();
        Ok(())
    }
}
