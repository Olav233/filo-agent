use std::{
    io,
    path::PathBuf,
    sync::{Arc, Mutex},
};

use serde_json::{Value, json};
use tauri::{AppHandle, Emitter, Manager, State};

use crate::{
    core_process::{CorePaths, CoreProcess},
    model_proxy::{ModelProxy, ProviderInput},
};

#[derive(Default)]
pub(crate) struct PreviewCore {
    process: Mutex<Option<Arc<CoreProcess>>>,
    proxy: Mutex<Option<ModelProxy>>,
}

pub(crate) fn start(app: &AppHandle) -> io::Result<()> {
    let Some(core) = std::env::var_os("FILO_PREVIEW_CORE") else {
        return Ok(());
    };
    let input = |name| {
        std::env::var_os(name)
            .map(PathBuf::from)
            .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, format!("Missing {name}")))
    };
    let agent = input("FILO_PREVIEW_AGENT")?;
    let fixture = input("FILO_PREVIEW_DATA")?.canonicalize()?;
    let temp = std::env::temp_dir().canonicalize()?;
    if fixture == temp || !fixture.starts_with(temp) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "Preview requires a dedicated temporary directory",
        ));
    }
    let proxy = if let Some(path) = std::env::var_os("FILO_PREVIEW_PROVIDERS") {
        let path = PathBuf::from(path).canonicalize()?;
        if !path.starts_with(&fixture) {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "Preview providers must come from the temporary fixture",
            ));
        }
        let inputs: Vec<ProviderInput> = serde_json::from_slice(&std::fs::read(path)?)?;
        Some(tauri::async_runtime::block_on(ModelProxy::start(inputs))?)
    } else {
        None
    };
    let paths = CorePaths {
        core: core.into(),
        agent,
        core_data: fixture.join("core"),
        sessions: fixture.join("sessions"),
        providers: proxy.as_ref().map(ModelProxy::catalog),
        runtime: None,
        tools: None,
    };
    let window = app.clone();
    let process = CoreProcess::start(
        paths,
        Arc::new(move |message| {
            if message["method"] != "host/notification" {
                let _ = window.emit("filo-core-event", message);
            }
        }),
    )?;
    let state = app.state::<PreviewCore>();
    *state.process.lock().unwrap() = Some(process);
    *state.proxy.lock().unwrap() = proxy;
    Ok(())
}

pub(crate) fn stop(app: &AppHandle) {
    if let Some(process) = app.state::<PreviewCore>().process.lock().unwrap().take() {
        process.stop();
    }
    app.state::<PreviewCore>().proxy.lock().unwrap().take();
}

#[tauri::command]
pub(crate) async fn core_preview_request(
    method: String,
    params: Value,
    state: State<'_, PreviewCore>,
) -> Result<Value, Value> {
    if !method.starts_with("ui/") {
        return Err(json!({"code":-32601,"message":"Expected a UI request"}));
    }
    let process = state
        .process
        .lock()
        .unwrap()
        .clone()
        .ok_or_else(|| json!({"code":-32001,"message":"Core preview has not been started"}))?;
    tauri::async_runtime::spawn_blocking(move || process.request(method, params))
        .await
        .map_err(|_| json!({"code":-32603,"message":"Core request failed"}))?
}
