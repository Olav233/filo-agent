mod sandbox;

use std::{io, time::Duration};

use filo_llm::{ToolCall, ToolDefinition};
use filo_protocol::types::{JsonObject, ToolKind};
use futures_util::future::join_all;
use serde::Deserialize;
use serde_json::{Value, json};
use tokio::sync::{Semaphore, watch};

use super::{Builtin, Output, ToolRun, Tools, abort, decode, mcp};
use sandbox::{Call, Sandbox, Step};

pub(super) const NAME: &str = "run_code";
pub(super) const BROWSER_OPEN: &str = "mcp__filo_browser__open";
pub(super) const BROWSER_LOCATOR: &str = "mcp__filo_browser__locator";
pub(super) const DESKTOP_OBSERVE: &str = "mcp__filo_cua__get_window_state";
pub(super) const DESKTOP_STEP: &str = "mcp__filo_cua__run_steps";
const MAX_SOURCE_BYTES: usize = 64 * 1024;
const MAX_RESULT_BYTES: usize = 16 * 1024;
const MAX_CHILD_BYTES: usize = 8 * 1024;
const MAX_CALLS: u32 = 64;
const READ_CONCURRENCY: usize = 8;
const DEADLINE: Duration = Duration::from_secs(120);
static RUNS: Semaphore = Semaphore::const_new(8);

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Args {
    code: String,
}

pub(super) fn remote_kind(name: &str) -> Option<ToolKind> {
    match name {
        BROWSER_OPEN | BROWSER_LOCATOR => Some(ToolKind::Browser),
        DESKTOP_OBSERVE | DESKTOP_STEP => Some(ToolKind::Computer),
        _ => None,
    }
}

pub(super) fn available_remote(tools: &Tools, name: &str) -> Option<ToolKind> {
    remote_kind(name).filter(|kind| match kind {
        ToolKind::Browser => tools.mcp.browser_page(),
        ToolKind::Computer => tools.mcp.desktop(),
        _ => false,
    })
}

pub(super) fn definition(
    tools: &[Builtin],
    page: bool,
    desktop: bool,
    mcp: bool,
) -> ToolDefinition {
    let mut description = String::from(
        "Run a JavaScript function body in an isolated sandbox. Use await or Promise.all for the allowed tools, then return a short string or JSON value. Each call follows its ordinary permission rules. Check the returned result before using it. Network and process APIs are unavailable in the script.\n\ntype Result = {ok: true, text: string} | {ok: false, error: string};\n",
    );
    for tool in tools {
        use std::fmt::Write;
        let _ = writeln!(
            description,
            "tools.{}(args: {}): Promise<Result>;",
            tool.name(),
            signature(*tool)
        );
    }
    if mcp {
        description.push_str(
            "\nFor connected MCP servers, call tools.mcp_invoke({name, arguments}) using schemas found by the top-level tool_search. \
             tools.list_mcp_resources({server?, cursor?}), tools.list_mcp_resource_templates({server?, cursor?}), and \
             tools.read_mcp_resource({server, uri}) return structured data in result.data when it fits. Each remote call is approved individually.\n",
        );
    }
    if page {
        description.push_str(
            "\nconst opened = await page.open(url); // Result with tab on success\n\
             const tab = opened.tab; // Or page.tab(tabId, origin) for a tab already opened\n\
             tab.getByRole(role, {name}).click(); // Promise<Result>, exact and unique\n\
             tab.getByRole(role, {name}).fill(text); // replaces existing text\n\
             tab.getByText(text).click(); // exact visible text\n\
             tab.getByText(text).waitFor({timeoutMs: 3000}); // also available on role locators\n\
             Await and check each action before starting the next. The locator is evaluated on every action.",
        );
    }
    if desktop {
        description.push_str(
            "\nconst app = desktop.app(appNameOrBundleId);\n\
             await app.observe(); // Window tree in result.state.tree\n\
             const field = app.getByRole(nativeRole, {name}); // exact and unique, e.g. AXTextField\n\
             await field.fill(value); // also click(), press(key), and waitFor({timeoutMs})\n\
             Actions observe the application on first use, then stay in that window. Approvals apply to individual observations and actions. \
             The resulting window changes are in result.state.tree. On uncertainty, inspect the state before repeating input. \
             For controls unavailable by role and name, return to the ordinary window screenshot, zoom, and coordinate tools outside the script.",
        );
    }
    ToolDefinition {
        name: NAME.into(),
        description: Some(description),
        parameters: json!({
            "type":"object",
            "properties":{"code":{"type":"string","description":"JavaScript async function body. Return the final result."}},
            "required":["code"],
            "additionalProperties":false
        }),
    }
}

fn signature(tool: Builtin) -> &'static str {
    match tool {
        Builtin::Read => "{path: string, offset?: number, limit?: number}",
        Builtin::Write => "{path: string, content: string}",
        Builtin::Edit => "{path: string, edits: {oldText: string, newText: string}[]}",
        Builtin::Bash => "{command: string, timeout?: number}",
        Builtin::Grep => {
            "{pattern: string, path?: string, glob?: string, ignoreCase?: boolean, literal?: boolean, context?: number, limit?: number}"
        }
        Builtin::Find => "{pattern: string, path?: string, limit?: number}",
        Builtin::List => "{path?: string, limit?: number}",
        Builtin::History => "{query?: string, entryId?: string, offset?: number}",
    }
}

pub(super) async fn execute(
    tools: &Tools,
    run: &ToolRun<'_>,
    outer: &ToolCall,
) -> io::Result<Output> {
    let Args { code } = decode(Value::Object(outer.arguments.clone()))?;
    if code.trim().is_empty() || code.len() > MAX_SOURCE_BYTES {
        return Err(io::Error::other(
            "Provide a nonempty JavaScript body up to 64 KiB",
        ));
    }
    let mut turn_cancel = run.cancel.clone();
    let (stop, cancel) = watch::channel(false);
    let mut child_run = run.clone();
    child_run.cancel = cancel;
    child_run.parent_tool_call_id = Some(&outer.id);
    let task = drive(tools, &child_run, code);
    tokio::pin!(task);
    let error = tokio::select! {
        biased;
        _ = abort::requested(&mut turn_cancel) => "Program was cancelled",
        _ = tokio::time::sleep(DEADLINE) => "Program deadline exceeded",
        result = &mut task => return result,
    };
    stop.send_replace(true);
    // Let in-flight tool requests withdraw permission prompts and stop their own work.
    let _ = task.await;
    Err(io::Error::other(error))
}

async fn drive(tools: &Tools, run: &ToolRun<'_>, code: String) -> io::Result<Output> {
    let mut cancel = run.cancel.clone();
    let _slot = tokio::select! {
        biased;
        _ = abort::requested(&mut cancel) => return Err(io::Error::other("Program was cancelled")),
        slot = RUNS.acquire() => slot.map_err(io::Error::other)?,
    };
    let mut names: Vec<_> = tools
        .enabled
        .iter()
        .filter(|tool| !tools.disabled.contains(tool))
        .map(|tool| tool.name())
        .collect();
    if tools.mcp.script_api() {
        names.push(mcp::INVOKE);
        names.extend(mcp::RESOURCE_TOOLS);
    }
    let mut command = json!({"code":code,"names":names,"browser":tools.mcp.browser_page(),"desktop":tools.mcp.desktop()});
    let mut sandbox = None;
    let mut next = 1;
    let mut audit = Vec::new();
    loop {
        abort::check(&run.cancel)?;
        let (guest, step) = tokio::task::spawn_blocking(move || {
            let mut guest = match sandbox {
                Some(guest) => guest,
                None => Sandbox::new()?,
            };
            let step = guest.step(&command)?;
            Ok::<_, io::Error>((guest, step))
        })
        .await
        .map_err(io::Error::other)??;
        sandbox = Some(guest);
        let calls = match step {
            Step::Done { text } => {
                return Ok(Output::with_details(
                    bounded(&text, MAX_RESULT_BYTES),
                    json!({"childCalls": audit}),
                ));
            }
            Step::Error { error } => {
                return Ok(Output {
                    is_error: true,
                    ..Output::with_details(
                        bounded(&error, MAX_RESULT_BYTES),
                        json!({"childCalls": audit}),
                    )
                });
            }
            Step::Calls { calls } => calls,
        };
        if calls.is_empty()
            || calls.iter().any(|call| {
                let valid = call.id == next && call.id <= MAX_CALLS;
                next += 1;
                !valid
            })
        {
            return Err(io::Error::other("Invalid sandbox call batch"));
        }
        let mut replies = Vec::with_capacity(calls.len());
        for batch in calls.chunk_by(|a, b| reads(tools, a) && reads(tools, b)) {
            for group in batch.chunks(READ_CONCURRENCY) {
                abort::check(&run.cancel)?;
                let results = join_all(group.iter().map(|call| child(tools, run, call))).await;
                for (reply, record) in results {
                    replies.push(reply);
                    audit.push(record);
                }
            }
        }
        command = json!({"replies": replies});
    }
}

fn reads(tools: &Tools, call: &Call) -> bool {
    tools
        .get(&call.name)
        .is_some_and(|tool| matches!(tool.kind(), filo_protocol::types::ToolKind::Read))
}

async fn child(tools: &Tools, run: &ToolRun<'_>, call: &Call) -> (Value, Value) {
    let id = format!(
        "ptc:{}:{}",
        run.parent_tool_call_id.unwrap_or_default(),
        call.id
    );
    let result = match child_arguments(tools, call) {
        Ok(arguments) => {
            let tool = ToolCall {
                id: id.clone(),
                name: call.name.clone(),
                arguments,
            };
            tools.run_tool(run, &tool).await.map(|outcome| {
                (
                    outcome.is_error,
                    outcome.text,
                    outcome.desktop_state,
                    outcome.record["message"]["details"]["fileChange"].clone(),
                    outcome.script_data,
                )
            })
        }
        Err(error) => Err(error),
    };
    let (is_error, text, state, change, data) =
        result.unwrap_or_else(|error| (true, error.to_string(), None, Value::Null, None));
    let data = data.filter(|data| {
        serde_json::to_vec(data).is_ok_and(|data| data.len() <= MAX_CHILD_BYTES / 2 - 128)
    });
    let limit = if state.is_some() || data.is_some() {
        MAX_CHILD_BYTES / 2 - 128
    } else {
        MAX_CHILD_BYTES
    };
    let text = bridge_text(&text, limit);
    let mut value = if is_error {
        json!({"ok":false,"error":text})
    } else {
        json!({"ok":true,"text":text})
    };
    if let Some(state) = state {
        value["state"] = json!({"snapshotId":state.snapshot_id,
            "tree":state.tree.map(|tree| bridge_text(&tree, limit))});
    }
    if let Some(data) = data {
        value["data"] = data;
    }
    let mut record = json!({"toolCallId":id,"tool":call.name,"isError":is_error});
    if !change.is_null() {
        record["fileChange"] = change;
    }
    (json!({"id":call.id,"value":value}), record)
}

fn child_arguments(tools: &Tools, call: &Call) -> io::Result<JsonObject> {
    let mut args = call
        .args
        .as_object()
        .cloned()
        .ok_or_else(|| io::Error::other("Expected a script tool argument object"))?;
    if tools.get(&call.name).is_none()
        && available_remote(tools, &call.name).is_none()
        && !tools.mcp.script_allows(&call.name)
    {
        return Err(io::Error::other("Script tool is unavailable"));
    }
    if call.name == DESKTOP_OBSERVE {
        if args.len() != 1
            || !args
                .get("app")
                .and_then(Value::as_str)
                .is_some_and(|app| !app.trim().is_empty())
        {
            return Err(io::Error::other(
                "Desktop observation requires one application name",
            ));
        }
        args.insert("include_screenshot".into(), json!(false));
        args.insert("tree_format".into(), json!("markdown"));
        args.insert("max_elements".into(), json!(250));
    }
    if call.name == DESKTOP_STEP
        && args
            .get("steps")
            .and_then(Value::as_array)
            .is_none_or(|steps| steps.len() != 1)
    {
        return Err(io::Error::other(
            "Each script call must request exactly one desktop action",
        ));
    }
    Ok(args)
}

fn bridge_text(text: &str, limit: usize) -> String {
    let text = bounded(text, limit);
    // Control characters can expand to six bytes in JSON. Keep a full batch below the bridge limit.
    if serde_json::to_string(&text).is_ok_and(|json| json.len() <= limit) {
        text
    } else {
        bounded(&text, limit / 6 - 1)
    }
}

fn bounded(text: &str, limit: usize) -> String {
    if text.len() <= limit {
        return text.to_owned();
    }
    let marker = "\n[truncated]";
    let end = text.floor_char_boundary(limit - marker.len());
    format!("{}{marker}", &text[..end])
}
