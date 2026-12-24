// A window-scoped MCP facade. Cua owns snapshots, input, cursor and readback.
// Keep the upstream stdio connection alive so its tokens belong to one client.
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::hash::{DefaultHasher, Hash, Hasher};
use std::io::{self, BufRead, BufReader, Write};
use std::path::Path;
use std::process::{Child, ChildStdin, ChildStdout, Stdio};

mod batch;

const INPUT: &[&str] = &[
    "click",
    "double_click",
    "right_click",
    "drag",
    "press_key",
    "hotkey",
    "type_text",
    "set_value",
    "scroll",
];
fn allowed(name: &str) -> bool {
    INPUT.contains(&name)
        || matches!(
            name,
            "get_window_state" | "list_windows" | "verify_state" | "zoom"
        )
}

#[derive(Debug, Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
pub struct Target {
    pub pid: i64,
    pub window_id: i64,
}
impl Target {
    pub fn from(v: &Value) -> Option<Self> {
        let t: Self = serde_json::from_value(v.clone()).ok()?;
        (t.pid > 0 && t.window_id > 0).then_some(t)
    }
}
#[derive(Clone, Deserialize, Serialize, PartialEq, Eq)]
pub struct Pick {
    #[serde(flatten)]
    pub target: Target,
    pub generation: String,
}
pub fn read_pick(path: &Path) -> Option<Pick> {
    serde_json::from_slice(&std::fs::read(path).ok()?).ok()
}
pub fn write_pick(path: &Path, target: Target) -> io::Result<Pick> {
    let pick = Pick {
        target,
        generation: uuid::Uuid::new_v4().to_string(),
    };
    store_json(path, &pick)?;
    Ok(pick)
}
fn store_json(path: &Path, value: &impl Serialize) -> io::Result<()> {
    let mut tmp =
        tempfile::NamedTempFile::new_in(path.parent().ok_or(io::ErrorKind::InvalidInput)?)?;
    serde_json::to_writer(&mut tmp, value)?;
    tmp.persist(path)?;
    Ok(())
}

struct Upstream {
    child: Child,
    input: ChildStdin,
    output: BufReader<ChildStdout>,
    seq: u64,
    session: String,
}
impl Drop for Upstream {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}
impl Upstream {
    fn send(&mut self, msg: &Value) -> io::Result<()> {
        serde_json::to_writer(&mut self.input, msg)?;
        self.input.write_all(b"\n")?;
        self.input.flush()
    }
    fn request(&mut self, method: &str, params: &Value) -> Result<Value, String> {
        self.seq += 1;
        self.send(&json!({"jsonrpc":"2.0","id":self.seq,"method":method,"params":params}))
            .map_err(|e| e.to_string())?;
        let mut line = String::new();
        loop {
            line.clear();
            if self
                .output
                .read_line(&mut line)
                .map_err(|e| e.to_string())?
                == 0
            {
                return Err("Cua Driver 已断开，请重新启用电脑操作。".into());
            }
            let msg: Value = serde_json::from_str(&line).map_err(|e| e.to_string())?;
            if msg["id"].as_u64() != Some(self.seq) {
                continue;
            }
            if let Some(error) = msg.get("error") {
                return Err(error["message"]
                    .as_str()
                    .unwrap_or("Cua Driver RPC 错误")
                    .into());
            }
            return Ok(msg["result"].clone());
        }
    }

    fn call(&mut self, name: &str, mut args: Value) -> Result<Value, String> {
        args["session"] = json!(self.session);
        self.request("tools/call", &json!({"name":name,"arguments":args}))
    }
    fn data(&mut self, name: &str, args: Value) -> Result<Value, String> {
        let r = self.call(name, args)?;
        if r["isError"] == true {
            return Err(r["content"][0]["text"]
                .as_str()
                .unwrap_or("Cua 窗口查询失败")
                .into());
        }
        Ok(r["structuredContent"].clone())
    }
    fn resolve(
        &mut self,
        app: &str,
        wanted: &Value,
        current: Option<Target>,
    ) -> Result<Target, String> {
        let name = app.trim();
        if name.is_empty() || name.len() > 250 || name.contains(['/', '\\', ':']) {
            return Err("请指定应用名称或 bundle ID".into());
        }
        let key = if cfg!(target_os = "macos")
            && (name == "微信" || name.eq_ignore_ascii_case("wechat"))
        {
            "com.tencent.xinWeChat"
        } else {
            name
        };
        let apps = self.data("list_apps", json!({}))?;
        let rows = apps["apps"].as_array().ok_or("Cua 未返回应用列表")?;
        let matches = rows
            .iter()
            .filter(|a| app_matches(a, key))
            .collect::<Vec<_>>();
        if matches.iter().any(|a| protected_app(a)) {
            return Err("此应用不支持窗口监视。".into());
        }
        let mut pids = matches
            .iter()
            .filter_map(|a| a["pid"].as_i64().filter(|n| *n > 0))
            .collect::<Vec<_>>();
        pids.sort_unstable();
        pids.dedup();
        let find = |up: &mut Self, pids: &[i64]| -> Result<Option<Target>, String> {
            let mut choices = Vec::new();
            for &pid in pids {
                if wanted["pid"].as_i64().is_some_and(|p| p != pid) {
                    continue;
                }
                let windows = up.data("list_windows", json!({"pid":pid,"on_screen_only":true}))?;
                choices.extend(
                    windows["windows"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .filter(|w| w["pid"] == pid)
                        .cloned(),
                );
            }
            Ok(select_window(&choices, wanted, current))
        };
        if let Some(t) = find(self, &pids)? {
            return Ok(t);
        }
        if wanted.get("window_id").is_some() {
            return Err("指定窗口已失效，请重新观察。".into());
        }
        let args = matches
            .first()
            .and_then(|a| a["bundle_id"].as_str())
            .or_else(|| {
                (key.contains('.')
                    && key
                        .bytes()
                        .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'.' | b'-')))
                .then_some(key)
            })
            .filter(|_| cfg!(target_os = "macos"))
            .map(|id| json!({"bundle_id":id}))
            .unwrap_or_else(|| json!({"name":name}));
        self.data("launch_app", args)?;
        for _ in 0..12 {
            let data = self.data("list_apps", json!({}))?;
            let active = data["apps"]
                .as_array()
                .into_iter()
                .flatten()
                .filter(|a| app_matches(a, key) && !protected_app(a))
                .filter_map(|a| a["pid"].as_i64().filter(|n| *n > 0))
                .collect::<Vec<_>>();
            if let Some(t) = find(self, &active)? {
                return Ok(t);
            }
            std::thread::sleep(std::time::Duration::from_millis(200));
        }
        Err("应用已请求启动，但还没有可监视的窗口。".into())
    }
}

fn app_matches(app: &Value, name: &str) -> bool {
    let name = if cfg!(target_os = "macos")
        && (name.trim() == "微信" || name.trim().eq_ignore_ascii_case("wechat"))
    {
        "com.tencent.xinWeChat"
    } else {
        name.trim()
    };
    let path_name = app["launch_path"]
        .as_str()
        .and_then(|s| Path::new(s).file_stem())
        .and_then(|s| s.to_str());
    #[cfg(windows)]
    if let Some(exe) = app["name"].as_str() {
        if Path::new(exe)
            .extension()
            .is_some_and(|ext| ext.eq_ignore_ascii_case("exe"))
            && Path::new(exe)
                .file_stem()
                .and_then(|s| s.to_str())
                .is_some_and(|s| s.eq_ignore_ascii_case(name))
        {
            return true;
        }
    }
    [app["name"].as_str(), app["bundle_id"].as_str(), path_name]
        .into_iter()
        .flatten()
        .any(|s| s.eq_ignore_ascii_case(name))
}
pub fn protected_app(app: &Value) -> bool {
    #[cfg(windows)]
    {
        if app["pid"].as_u64() == Some(u64::from(std::process::id())) {
            return true;
        }
        if [
            "Filo Agent",
            "filo-agent",
            "1Password",
            "Bitwarden",
            "Dashlane",
            "LastPass",
            "NordPass",
            "Proton Pass",
        ]
        .iter()
        .any(|name| app_matches(app, name))
        {
            return true;
        }
    }
    let id = app["bundle_id"].as_str().unwrap_or("").to_ascii_lowercase();
    matches!(
        id.as_str(),
        "com.olav.pidesk"
            | "com.olav.filo.dispatch-preview"
            | "com.1password.1password"
            | "com.1password.safari"
            | "com.bitwarden.desktop"
            | "com.dashlane.dashlanephonefinal"
            | "com.lastpass.lastpass"
            | "com.nordsec.nordpass"
            | "me.proton.pass.electron"
            | "me.proton.pass.catalyst"
    )
}
pub fn eligible_window(w: &Value) -> bool {
    Target::from(w).is_some()
        && w["kind"] != "window_sharing_indicator"
        && w["layer"].as_i64().unwrap_or(0) == 0
}
// Keep the observed window while it exists. A popup or another window moving
// forward in the same application must not redirect the next keyboard input.
fn select_window(rows: &[Value], wanted: &Value, current: Option<Target>) -> Option<Target> {
    rows.iter()
        .filter(|w| eligible_window(w))
        .filter_map(|w| {
            let target = Target::from(w)?;
            if wanted["window_id"]
                .as_i64()
                .is_some_and(|id| id != target.window_id)
            {
                return None;
            }
            Some((
                (
                    Some(target) == current,
                    current.is_some_and(|t| t.pid == target.pid),
                    w["z_index"].as_i64().unwrap_or(0),
                ),
                target,
            ))
        })
        .max_by_key(|(rank, _)| *rank)
        .map(|(_, target)| target)
}

#[derive(Default)]
struct WindowSession {
    app: Option<String>,
    binding: Option<Pick>,
    fresh: bool,
    observation: Option<batch::Observation>,
    capture: Option<WindowCapture>,
}

struct WindowCapture {
    id: String,
    zoomed: bool,
}

fn contains_image(result: &Value) -> bool {
    result["content"]
        .as_array()
        .is_some_and(|blocks| blocks.iter().any(|block| block["type"] == "image"))
}

fn scope_input(args: &mut Value, target: Target, name: &str) -> Result<(), String> {
    if args["delivery_mode"] == "foreground"
        || args["scope"].as_str().is_some_and(|s| s != "window")
        || args.get("target").is_some()
        || args["locked_input"] == true
    {
        return Err("Filo 仅允许在已观察窗口中后台操作。".into());
    }
    if name == "click"
        && (args.get("x").is_some() || args.get("y").is_some())
        && args["capture_id"].as_str().is_none_or(str::is_empty)
    {
        return Err("坐标点击需要最近一次窗口截图的 capture_id。".into());
    }
    for (k, v) in [("pid", target.pid), ("window_id", target.window_id)] {
        if args.get(k).is_some_and(|x| x.as_i64() != Some(v)) {
            return Err("目标窗口已改变，请重新观察。".into());
        }
        args[k] = json!(v);
    }
    if INPUT.contains(&name) && name != "set_value" {
        args["delivery_mode"] = json!("background");
    }
    Ok(())
}
fn adapt_list(mut list: Value) -> Value {
    if let Some(tools) = list["tools"].as_array_mut() {
        tools.retain(|t| allowed(t["name"].as_str().unwrap_or("")));
        for t in tools.iter_mut() {
            let name = t["name"].as_str().unwrap_or("").to_owned();
            let schema = &mut t["inputSchema"];
            if let Some(props) = schema["properties"].as_object_mut() {
                for key in [
                    "target",
                    "scope",
                    "screenshot_out_file",
                    "debug_image_out",
                    "locked_input",
                    "session",
                    "delivery_mode",
                ] {
                    props.remove(key);
                }
                if INPUT.contains(&name.as_str()) {
                    props.insert("app".into(),json!({"type":"string","description":"Optional check: must name the already observed app."}));
                }
                if name == "get_window_state" {
                    props.insert("app".into(),json!({"type":"string","description":"App name or bundle ID. Automatically select its window or launch in background. Omit after the first observation to follow this session’s app."}));
                }
            }
            if name == "get_window_state" {
                schema.as_object_mut().unwrap().remove("required");
            }
            if name == "verify_state" {
                schema["required"] = json!(["expect"]);
            }
            if name == "zoom" {
                if let Some(required) = schema["required"].as_array_mut() {
                    required.retain(|field| field != "window_id" && field != "pid");
                }
                t["description"] = json!(
                    "Read a crop of the latest observed window screenshot using x1, y1, x2, y2. Use click with from_zoom and the original PNG capture_id for input."
                );
            }
        }
        if ["get_window_state", "click", "set_value", "press_key"]
            .iter()
            .all(|name| tools.iter().any(|tool| tool["name"] == *name))
        {
            tools.push(batch::definition());
        }
    }
    list
}
fn tool_call(
    up: &mut Upstream,
    params: &Value,
    flag: &Path,
    selection: &Path,
    session: &mut WindowSession,
) -> Result<Value, String> {
    let name = params["name"].as_str().unwrap_or("");
    if name == "run_steps" {
        return batch::run(up, &params["arguments"], flag, selection, session);
    }
    if !allowed(name) {
        return Err("此工具不在 Filo 的窗口操作范围内。".into());
    }
    let mut args = params.get("arguments").cloned().unwrap_or(json!({}));
    if !args.is_object()
        || [
            "screenshot_out_file",
            "debug_image_out",
            "target",
            "locked_input",
        ]
        .iter()
        .any(|k| args.get(k).is_some())
    {
        return Err("窗口工具参数不受支持。".into());
    }
    // Cua includes its public session label in suggested next_call arguments.
    if let Some(label) = args.as_object_mut().unwrap().remove("session") {
        if label != up.session {
            return Err("Cua 会话标识与当前连接不匹配。".into());
        }
    }
    if name == "list_windows" {
        if args.get("app").is_none() && args.get("pid").is_none() {
            return Err("请指定 app 或 pid 来列出该应用的窗口。".into());
        }
        return up.call(name, args);
    }
    if name == "get_window_state" {
        session.fresh = false;
        session.observation = None;
        session.capture = None;
        let named = args.as_object_mut().unwrap().remove("app");
        let app = if let Some(query) = &named {
            query.as_str().ok_or("无效的应用名称")?.to_owned()
        } else if let Some(pid) = args["pid"].as_i64() {
            let apps = up.data("list_apps", json!({}))?;
            let entry = apps["apps"]
                .as_array()
                .into_iter()
                .flatten()
                .find(|a| a["pid"] == pid && !protected_app(a))
                .ok_or("目标进程不是可监视的应用")?;
            entry["bundle_id"]
                .as_str()
                .filter(|s| !s.is_empty())
                .or_else(|| entry["name"].as_str())
                .ok_or("目标应用缺少名称")?
                .to_owned()
        } else {
            session
                .app
                .clone()
                .ok_or("首次观察请在工具的 app 参数中指定任务使用的应用。")?
        };
        let current = session.binding.as_ref().map(|p| p.target);
        let target = up.resolve(&app, &args, current)?;
        scope_input(&mut args, target, name)?;
        let r = up.call(name, args.clone())?;
        if r["isError"] != true {
            let state = &r["structuredContent"];
            if state["window_id"].as_i64() != Some(target.window_id)
                || state["pid"].as_i64().is_some_and(|pid| pid != target.pid)
            {
                return Err("窗口在读取时发生变化。请用任务的应用名称再次观察。".into());
            }
            let pick = match session.binding.as_ref() {
                Some(p) if p.target == target && read_pick(selection).as_ref() == Some(p) => {
                    p.clone()
                }
                _ => write_pick(selection, target).map_err(|e| e.to_string())?,
            };
            session.app = Some(app);
            session.binding = Some(pick);
            session.fresh = true;
            session.observation = batch::Observation::from_state(state, &args);
            session.capture = state["capture_id"]
                .as_str()
                .filter(|id| {
                    !id.is_empty() && state["screenshot_frame_valid"] != false && contains_image(&r)
                })
                .map(|id| WindowCapture {
                    id: id.into(),
                    zoomed: false,
                });
        }
        return Ok(r);
    }
    let p = session
        .binding
        .as_ref()
        .ok_or("请先用 get_window_state 观察任务指定的应用。")?;
    if name == "zoom" {
        if read_pick(selection).as_ref() != Some(p) {
            return Err("观察窗口已变更，请重新确认后继续。".into());
        }
        let capture = session
            .capture
            .as_mut()
            .ok_or("请先获取当前窗口的 PNG 截图。")?;
        capture.zoomed = false;
        let corners = ["x1", "y1", "x2", "y2"].map(|key| args[key].as_f64());
        if !matches!(corners, [Some(x1), Some(y1), Some(x2), Some(y2)]
            if x1 >= 0.0 && y1 >= 0.0 && x2 > x1 && y2 > y1)
        {
            return Err("请提供窗口截图内局部区域的左上角和右下角坐标。".into());
        }
    }
    let from_zoom = args["from_zoom"] == true;
    if from_zoom {
        let capture = session.capture.as_ref().filter(|capture| capture.zoomed);
        if name != "click"
            || args["x"].as_f64().is_none()
            || args["y"].as_f64().is_none()
            || read_pick(selection).as_ref() != Some(p)
            || capture.is_none_or(|capture| args["capture_id"].as_str() != Some(&capture.id))
        {
            return Err("请使用当前窗口的最新局部放大和原 PNG 截图的 capture_id。".into());
        }
    }
    if !session.fresh && name != "verify_state" {
        return Err(
            "本次输入尚未发送。请调用 get_window_state({}) 自动重新观察，再根据最新状态继续。"
                .into(),
        );
    }
    if let Some(app) = args.as_object_mut().unwrap().remove("app") {
        let query = app.as_str().ok_or("无效的应用名称")?;
        let apps = up.data("list_apps", json!({}))?;
        if !apps["apps"]
            .as_array()
            .into_iter()
            .flatten()
            .any(|a| a["pid"] == p.target.pid && app_matches(a, query))
        {
            return Err("指定应用与已观察窗口不匹配。".into());
        }
    }
    scope_input(&mut args, p.target, name)?;
    if from_zoom {
        // Cua links zoom coordinates to its own session. Filo checks the source
        // capture first because the native zoom route cannot accept capture_id.
        args.as_object_mut().unwrap().remove("capture_id");
    }
    let old = p.clone();
    if INPUT.contains(&name) {
        session.fresh = false;
        session.observation = None;
        session.capture = None;
    }
    let result = up.call(name, args)?;
    if name == "zoom"
        && result["isError"] != true
        && contains_image(&result)
        && let Some(capture) = &mut session.capture
    {
        capture.zoomed = true;
    }
    #[cfg(windows)]
    if INPUT.contains(&name)
        && (result["isError"] == true || result["structuredContent"]["effect"] == "refused")
    {
        let detail = result.to_string().to_lowercase();
        if [
            "access denied",
            "access is denied",
            "uipi",
            "integrity level",
            "elevated",
            "拒绝访问",
        ]
        .iter()
        .any(|s| detail.contains(s))
        {
            return Err("Windows 拒绝了此次输入。如果目标应用以管理员权限运行，请以普通用户身份重新打开它后再试。".into());
        }
    }
    if INPUT.contains(&name)
        && result["isError"] != true
        && result["structuredContent"]["effect"] != "refused"
    {
        if let Ok(cursor) = up.data("get_agent_cursor_state", json!({})) {
            let now = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_millis() as u64;
            let _ = store_json(
                &selection.with_file_name("cursor.json"),
                &json!({"generation":old.generation,
                "position":cursor["position"],"at":now,"enabled":cursor["enabled"]}),
            );
        }
    }
    Ok(result)
}

pub fn run() -> io::Result<()> {
    let var = |k| std::env::var_os(k).ok_or(io::ErrorKind::InvalidInput);
    let flag = std::path::PathBuf::from(var("FILO_CUA_SETTING")?);
    let selection = std::path::PathBuf::from(var("FILO_CUA_SELECTION")?);
    if !flag.is_file() {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    let owner = std::env::var("FILO_BROWSER_OWNER").ok();
    let session_label = owner.as_ref().map_or_else(
        || "Filo".into(),
        |owner| {
            let mut id = DefaultHasher::new();
            owner.hash(&mut id);
            format!("Filo-{:016x}", id.finish())
        },
    );
    let mut child = crate::background_command(var("FILO_CUA_DRIVER")?)
        .args(["mcp", "--embedded", "--socket"])
        .arg(var("FILO_CUA_SOCKET")?)
        .env("DO_NOT_TRACK", "1")
        .env("CUA_DRIVER_EMBEDDED", "1")
        .env("CUA_DRIVER_HOST_BUNDLE_ID", "com.olav.pidesk")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()?;
    let mut up = Upstream {
        input: child.stdin.take().unwrap(),
        output: BufReader::new(child.stdout.take().unwrap()),
        child,
        seq: 0,
        session: session_label,
    };
    let mut session = WindowSession::default();
    for line in io::stdin().lock().lines() {
        let msg: Value = serde_json::from_str(&line?)?;
        let method = msg["method"].as_str().unwrap_or("");
        let Some(id) = msg.get("id") else {
            if method == "notifications/initialized" {
                up.send(&msg)?;
            }
            continue;
        };
        let params = msg.get("params").cloned().unwrap_or(json!({}));
        let result = match method {
            "initialize" => up.request(method, &params).map(|mut r|{
                r["instructions"]=json!("Use get_window_state with app to start a window-scoped background session. Use run_steps for exact role and name actions in the observed window. It stops on failure and returns the changed window state. After individual direct inputs, read state again.");
                r["capabilities"]=json!({"tools":{}});r
            }),
            "ping" => up.request(method,&params),
            "tools/list" => up.request(method, &params).map(adapt_list),
            "tools/call" => {
                let result = if flag.is_file() {
                    let _lease = owner.as_ref().map(|_| acquire_call_lease(&flag)).transpose();
                    match _lease {
                        Ok(_lease) if flag.is_file() => tool_call(&mut up, &params, &flag, &selection, &mut session),
                        Ok(_) => Err("电脑操作已关闭。".into()),
                        Err(error) => Err(error),
                    }
                } else {
                    Err("电脑操作已关闭。".into())
                };
                Ok(result.unwrap_or_else(
                    |reason| json!({"isError":true,"content":[{"type":"text","text":reason}]}),
                ))
            }
            _ => Err("不支持的 MCP 方法".into()),
        };
        let reply = match result {
            Ok(r) => json!({"jsonrpc":"2.0","id":id,"result":r}),
            Err(e) => json!({"jsonrpc":"2.0","id":id,"error":{"code":-32601,"message":e}}),
        };
        let mut out = io::stdout().lock();
        serde_json::to_writer(&mut out, &reply)?;
        out.write_all(b"\n")?;
        out.flush()?;
    }
    Ok(())
}

// One session at a time may operate the computer; another call fails instead of waiting.
fn acquire_call_lease(flag: &Path) -> Result<std::fs::File, String> {
    let file = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(flag.with_extension("lock"))
        .map_err(|_| "无法取得电脑操作锁。")?;
    file.try_lock().map_err(|error| match error {
        std::fs::TryLockError::WouldBlock => "另一会话正在操作电脑，请稍后重试。",
        std::fs::TryLockError::Error(_) => "无法取得电脑操作锁。",
    })?;
    Ok(file)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn zoom_uses_the_observed_window_instead_of_exposing_a_target() {
        let schema = json!({"type":"object","properties":{"pid":{},"window_id":{},"session":{},"x1":{}},
            "required":["window_id","x1"]});
        let published = adapt_list(json!({"tools":[{"name":"zoom","inputSchema":schema}]}));
        assert_eq!(
            published["tools"][0]["inputSchema"]["required"],
            json!(["x1"])
        );
        let mut args = json!({"window_id":18});
        assert!(
            scope_input(
                &mut args,
                Target {
                    pid: 9,
                    window_id: 17
                },
                "zoom"
            )
            .is_err()
        );
    }
    #[test]
    fn schema_only_publishes_background_window_routes() {
        let schema = json!({"type":"object","properties":{"scope":{},"delivery_mode":{},"target":{},"session":{},"screenshot_out_file":{},"element_token":{}}});
        let tools = [
            "get_window_state",
            "click",
            "get_desktop_state",
            "run_script",
            "install_extension",
        ]
        .map(|name| json!({"name":name,"inputSchema":schema}));
        let published = adapt_list(json!({"tools":tools}));
        let list = published["tools"].as_array().unwrap();
        assert_eq!(list.len(), 2);
        for tool in list {
            let props = tool["inputSchema"]["properties"].as_object().unwrap();
            assert!(props.contains_key("app"));
            for key in [
                "scope",
                "delivery_mode",
                "target",
                "session",
                "screenshot_out_file",
            ] {
                assert!(!props.contains_key(key));
            }
        }
    }
    #[test]
    fn app_names_and_preview_publication() {
        #[cfg(windows)]
        {
            let app = json!({"name":"FiloPortFixture.exe","launch_path":null,"bundle_id":null});
            assert!(app_matches(&app, "FiloPortFixture"));
            assert!(protected_app(&json!({"name":"1Password.exe"})));
        }
        let safari = json!({"name":"Safari浏览器","launch_path":"/Applications/Safari.app","bundle_id":"com.apple.Safari"});
        assert!(app_matches(&safari, "Safari") && app_matches(&safari, "com.apple.safari"));
        assert!(!app_matches(&safari, "Saf"));
        assert!(protected_app(&json!({"bundle_id":"com.olav.pidesk"})));
        assert!(protected_app(
            &json!({"bundle_id":"com.olav.filo.dispatch-preview"})
        ));
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("selection.json");
        let t = Target {
            pid: 19,
            window_id: 71,
        };
        let published = write_pick(&path, t).unwrap();
        assert!(read_pick(&path) == Some(published));
    }
    #[test]
    fn observation_follows_the_same_window_until_removed_or_explicitly_changed() {
        let safari = Target {
            pid: 31,
            window_id: 4416,
        };
        let previous = json!({"pid":31,"window_id":4416,"z_index":2});
        let new = json!({"pid":31,"window_id":4417,"z_index":9});
        let indicator = json!({"pid":31,"window_id":9000,"layer":3,"z_index":99});
        let rows = [previous, new, indicator];
        assert_eq!(select_window(&rows, &json!({}), Some(safari)), Some(safari));
        let next = Some(Target {
            pid: 31,
            window_id: 4417,
        });
        assert_eq!(select_window(&rows[1..], &json!({}), Some(safari)), next);
        assert_eq!(
            select_window(&rows, &json!({"window_id":4417}), Some(safari)),
            next
        );
        assert!(select_window(&rows[1..], &json!({"window_id":4416}), Some(safari)).is_none());
    }
    #[test]
    fn scope_rejects_global_input_and_target_changes() {
        let t = Target {
            pid: 9,
            window_id: 17,
        };
        for mut args in [
            json!({"scope":"desktop"}),
            json!({"delivery_mode":"foreground"}),
            json!({"pid":8}),
            json!({"target":{"kind":"desktop"}}),
        ] {
            assert!(scope_input(&mut args, t, "click").is_err());
        }
        let mut args = json!({"key":"Return"});
        scope_input(&mut args, t, "press_key").unwrap();
        assert_eq!(
            args,
            json!({"key":"Return","pid":9,"window_id":17,"delivery_mode":"background"})
        );
        assert!(!allowed("run_script") && !allowed("get_desktop_state"));
    }
}
