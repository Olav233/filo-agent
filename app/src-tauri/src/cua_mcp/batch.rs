use std::time::{Duration, Instant};

use super::*;

const MAX_STEPS: usize = 8;
const MAX_WAIT_MS: u64 = 3000;
const FIND_TIMEOUT_MS: u64 = 750;
const OBSERVATION_KEYS: &[&str] = &["query", "max_elements", "max_depth", "full_output"];

pub(super) struct Observation {
    id: String,
    scope: Value,
}

impl Observation {
    pub(super) fn from_state(state: &Value, args: &Value) -> Option<Self> {
        Some(Self {
            id: state["snapshot_id"].as_str()?.into(),
            scope: Value::Object(
                OBSERVATION_KEYS
                    .iter()
                    .filter_map(|&key| args.get(key).map(|value| (key.into(), value.clone())))
                    .collect(),
            ),
        })
    }
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
enum Step {
    Click {
        role: String,
        name: String,
    },
    Fill {
        role: String,
        name: String,
        value: String,
    },
    PressKey {
        role: String,
        name: String,
        key: String,
    },
    WaitFor {
        role: String,
        name: String,
        timeout_ms: Option<u64>,
    },
}

impl Step {
    fn selector(&self) -> (&str, &str) {
        match self {
            Self::Click { role, name }
            | Self::Fill { role, name, .. }
            | Self::PressKey { role, name, .. }
            | Self::WaitFor { role, name, .. } => (role, name),
        }
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Batch {
    app: String,
    snapshot_id: String,
    steps: Vec<Step>,
}

pub(super) fn definition() -> Value {
    let schema = |action: &str, extra: Option<(&str, Value, bool)>| {
        let mut properties = json!({
            "action":{"type":"string","const":action},
            "role":{"type":"string","minLength":1,"maxLength":128},
            "name":{"type":"string","minLength":1,"maxLength":256},
        });
        let mut required = vec!["action", "role", "name"];
        if let Some((key, spec, needed)) = extra {
            properties[key] = spec;
            if needed {
                required.push(key);
            }
        }
        json!({"type":"object","properties":properties,"required":required,"additionalProperties":false})
    };
    json!({
        "name":"run_steps",
        "description":"Run up to eight exact role/name actions or waits in the currently observed window. Use the latest snapshot_id. Stops on the first failure, reports which steps were sent, and returns changed window rows when available. Check the resulting state before repeating an action.",
        "inputSchema":{
            "type":"object",
            "properties":{
                "app":{"type":"string","description":"Application name used in the preceding get_window_state call"},
                "snapshot_id":{"type":"string"},
                "steps":{"type":"array","minItems":1,"maxItems":MAX_STEPS,"items":{"oneOf":[
                    schema("click", None),
                    schema("fill", Some(("value", json!({"type":"string","maxLength":4096}), true))),
                    schema("press_key", Some(("key", json!({"type":"string","enum":["Return","Tab","Escape","Space","Backspace","Delete","Up","Down","Left","Right"]}), true))),
                    schema("wait_for", Some(("timeout_ms", json!({"type":"integer","minimum":1,"maximum":MAX_WAIT_MS}), false))),
                ]}}
            },
            "required":["app","snapshot_id","steps"],
            "additionalProperties":false
        }
    })
}

fn decode(args: &Value) -> Result<Batch, String> {
    let batch: Batch = serde_json::from_value(args.clone()).map_err(|_| "批量动作参数无效。")?;
    if !(1..=MAX_STEPS).contains(&batch.steps.len()) {
        return Err(format!("批量动作需要 1 到 {MAX_STEPS} 步。"));
    }
    for step in &batch.steps {
        let (role, name) = step.selector();
        if role.trim().is_empty()
            || role.chars().count() > 128
            || name.trim().is_empty()
            || name.chars().count() > 256
        {
            return Err("需要明确的元素角色和准确名称。".into());
        }
        let valid = match step {
            Step::Fill { value, .. } => value.chars().count() <= 4096,
            Step::PressKey { key, .. } => matches!(
                key.as_str(),
                "Return"
                    | "Tab"
                    | "Escape"
                    | "Space"
                    | "Backspace"
                    | "Delete"
                    | "Up"
                    | "Down"
                    | "Left"
                    | "Right"
            ),
            Step::WaitFor { timeout_ms, .. } => {
                timeout_ms.is_none_or(|ms| (1..=MAX_WAIT_MS).contains(&ms))
            }
            Step::Click { .. } => true,
        };
        if !valid {
            return Err("文字、按键或等待时间超出批量动作的支持范围。".into());
        }
    }
    Ok(batch)
}

fn active(flag: &Path, selection: &Path, pick: &Pick) -> Result<(), String> {
    if !flag.is_file() {
        return Err("电脑操作已关闭。".into());
    }
    if read_pick(selection).as_ref() != Some(pick) {
        return Err("观察窗口已变更，请重新确认后继续。".into());
    }
    Ok(())
}

fn observe(up: &mut Upstream, target: Target, mut args: Value) -> Result<Value, String> {
    args["include_screenshot"] = json!(false);
    scope_input(&mut args, target, "get_window_state")?;
    let state = up.data("get_window_state", args)?;
    if state["window_id"].as_i64() != Some(target.window_id)
        || state["pid"].as_i64().is_some_and(|pid| pid != target.pid)
        || state["snapshot_id"].as_str().is_none()
    {
        return Err("窗口状态不可用，请重新观察原窗口。".into());
    }
    Ok(state)
}

fn find_element<'a>(
    state: &'a Value,
    role: &str,
    name: &str,
    wait: bool,
) -> Result<Option<&'a Value>, String> {
    // A non-exhaustive AX provider cannot prove absence. It can still supply an
    // addressable row when the returned tree was not cut short.
    if state["truncated"] == true || !state["elements"].is_array() {
        return Err("窗口元素读取不完整，无法确认目标唯一。".into());
    }
    let mut matches = ["elements", "observations"]
        .iter()
        .filter(|&&key| wait || key == "elements")
        .flat_map(|&key| state[key].as_array().into_iter().flatten())
        .filter(|item| {
            item["role"]
                .as_str()
                .is_some_and(|value| value.eq_ignore_ascii_case(role))
                && item["label"] == name
        });
    let first = matches.next();
    if matches.next().is_some() {
        return Err(format!("找到多个同名元素 {role} {name:?}。"));
    }
    Ok(first)
}

pub(super) fn run(
    up: &mut Upstream,
    args: &Value,
    flag: &Path,
    selection: &Path,
    session: &mut WindowSession,
) -> Result<Value, String> {
    let batch = decode(args)?;
    if session
        .app
        .as_deref()
        .is_none_or(|app| !app.eq_ignore_ascii_case(&batch.app))
    {
        return Err("批量动作的应用与已观察窗口不匹配。".into());
    }
    let pick = session
        .binding
        .as_ref()
        .ok_or("请先观察任务指定的应用。")?
        .clone();
    let baseline = session
        .observation
        .as_ref()
        .filter(|baseline| session.fresh && baseline.id == batch.snapshot_id)
        .ok_or("请使用当前窗口的最新 snapshot_id。")?;
    active(flag, selection, &pick)?;
    let mut readback = baseline.scope.clone();
    readback["since"] = json!(baseline.id);
    readback["tree_format"] = json!("markdown");
    readback["timeout_ms"] = json!(FIND_TIMEOUT_MS);
    session.fresh = false;
    session.observation = None;
    session.capture = None;

    let mut completed = Vec::new();
    let mut failed = None;
    for (index, step) in batch.steps.iter().enumerate() {
        let mut phase = "locate";
        let result = (|| {
            let (role, name) = step.selector();
            let wait = matches!(step, Step::WaitFor { .. });
            let timeout_ms = match step {
                Step::WaitFor { timeout_ms, .. } => timeout_ms.unwrap_or(1500),
                _ => 1500,
            };
            let deadline = Instant::now() + Duration::from_millis(timeout_ms);
            let (token, revision) = loop {
                active(flag, selection, &pick)?;
                let query = json!({
                    "tree_format":"elements","timeout_ms":FIND_TIMEOUT_MS,"max_elements":600
                });
                let state = observe(up, pick.target, query)?;
                if let Some(element) = find_element(&state, role, name, wait)? {
                    if wait {
                        return Ok("found".to_owned());
                    }
                    break (
                        element["element_token"]
                            .as_str()
                            .ok_or("窗口元素缺少操作编号。")?
                            .to_owned(),
                        state.get("ui_tree_revision").cloned(),
                    );
                }
                if Instant::now() >= deadline {
                    return Err(format!("等待 {role} {name:?} 超时。"));
                }
                std::thread::sleep(Duration::from_millis(75));
            };
            active(flag, selection, &pick)?;
            let (tool, mut input) = match step {
                Step::Click { .. } => ("click", json!({})),
                Step::Fill { value, .. } => ("set_value", json!({"value":value})),
                Step::PressKey { key, .. } => ("press_key", json!({"key":key})),
                Step::WaitFor { .. } => unreachable!(),
            };
            input["element_token"] = json!(token);
            if let Some(revision) = revision {
                input["ui_tree_revision"] = revision;
            }
            scope_input(&mut input, pick.target, tool)?;
            phase = "action";
            let result = up.call(tool, input)?;
            let effect = result["structuredContent"]["effect"].as_str();
            if result["isError"] == true || effect == Some("refused") {
                return Err(result["content"][0]["text"]
                    .as_str()
                    .unwrap_or("驱动拒绝了此次操作。")
                    .into());
            }
            Ok(effect.unwrap_or("unverified").to_owned())
        })();
        match result {
            Ok(effect) => completed.push(json!({"step":index+1,"effect":effect})),
            Err(reason) => {
                failed = Some(json!({"step":index+1,"phase":phase,"reason":reason}));
                break;
            }
        }
    }
    let current =
        active(flag, selection, &pick).and_then(|()| observe(up, pick.target, readback.clone()));
    let observation = match current {
        Ok(state) => {
            session.observation = Observation::from_state(&state, &readback);
            session.fresh = session.observation.is_some();
            let fields = [
                "snapshot_id",
                "since_status",
                "tree_diff",
                "tree_markdown",
                "truncated",
                "elements_complete",
            ];
            Value::Object(
                fields
                    .iter()
                    .filter_map(|&key| state.get(key).map(|value| (key.into(), value.clone())))
                    .collect(),
            )
        }
        Err(error) => json!({"error":error}),
    };
    let summary = json!({"completed":completed,"failed":failed,"observation":observation});
    Ok(json!({
        "isError":failed.is_some() || !session.fresh,
        "structuredContent":summary,
        "content":[{"type":"text","text":summary.to_string()}]
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_all_steps_before_any_input() {
        let mut args = json!({"app":"Fixture","snapshot_id":"s1","steps":[
            {"action":"fill","role":"AXTextField","name":"Name","value":"Filo"},
            {"action":"click","role":"AXButton","name":"Submit"}
        ]});
        assert!(decode(&args).is_ok());
        args["steps"][1]["window_id"] = json!(12);
        assert!(decode(&args).is_err());
        args["steps"][1] =
            json!({"action":"press_key","role":"AXButton","name":"Submit","key":"Command+Q"});
        assert!(decode(&args).is_err());
    }

    #[test]
    fn incomplete_or_ambiguous_accessibility_rows_cannot_be_used_as_targets() {
        let button = json!({"role":"AXButton","label":"Submit","element_token":"s1:1"});
        let mut state = json!({"elements":[button.clone()]});
        assert!(
            find_element(&state, "AXButton", "Submit", false)
                .unwrap()
                .is_some()
        );
        assert!(
            find_element(&state, "AXButton", "Sub", false)
                .unwrap()
                .is_none()
        );
        state["truncated"] = json!(true);
        assert!(find_element(&state, "AXButton", "Submit", false).is_err());
        state["truncated"] = json!(false);
        state["elements_complete"] = json!(false);
        assert!(
            find_element(&state, "AXButton", "Submit", false)
                .unwrap()
                .is_some()
        );
        state["elements"] = json!([button.clone(), button]);
        assert!(find_element(&state, "AXButton", "Submit", false).is_err());
    }
}
