use serde_json::{Value, json};
use std::io::{self, BufRead, BufReader, Write};

use super::{Launch, Session, close_session, connect_profile, detect};
#[cfg(unix)]
type Channel = std::os::unix::net::UnixStream;
#[cfg(windows)]
type Channel = std::fs::File;

fn var(key: &str) -> io::Result<String> {
    std::env::var(key).map_err(io::Error::other)
}
fn connect_channel() -> io::Result<BufReader<Channel>> {
    let path = var("FILO_BROWSER_SOCKET")?;
    #[cfg(unix)]
    let socket = Channel::connect(path)?;
    #[cfg(windows)]
    let socket = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .open(path)?;
    Ok(BufReader::new(socket))
}
fn exchange(channel: &mut BufReader<Channel>, request: Value) -> io::Result<Value> {
    writeln!(channel.get_mut(), "{request}")?;
    let mut line = String::new();
    channel.read_line(&mut line)?;
    Ok(serde_json::from_str(&line)?)
}
pub fn run() -> io::Result<()> {
    serve(false, io::stdin().lock().lines(), |tool, args| {
        exchange(
            &mut connect_channel()?,
            json!({
                "tool":tool,"args":args,"owner":var("FILO_BROWSER_OWNER")?,"token":var("FILO_BROWSER_TOKEN")?
            }),
        )
    })
}

pub fn run_shared() -> io::Result<()> {
    let mut connection = None;
    serve(true, io::stdin().lock().lines(), |tool, args| {
        if connection.is_none() {
            let mut channel = connect_channel()?;
            let result = exchange(
                &mut channel,
                json!({"connect":"core","token":var("FILO_BROWSER_TOKEN")?}),
            )?;
            if result["ok"] != true {
                return Err(io::Error::new(
                    io::ErrorKind::PermissionDenied,
                    "Browser connection refused",
                ));
            }
            connection = Some(channel);
        }
        let result = exchange(
            connection.as_mut().unwrap(),
            json!({"tool":tool,"args":args}),
        );
        if result.is_err() {
            connection = None;
        }
        result
    })
}

// Keep disposable macOS automation separate from installed browsers and their sign-ins.
#[cfg(target_os = "macos")]
fn test_shell(path: Option<std::path::PathBuf>) -> io::Result<std::path::PathBuf> {
    path.and_then(|p| p.canonicalize().ok())
        .filter(|p| {
            p.is_file()
                && p.file_name()
                    .is_some_and(|name| name == "chrome-headless-shell")
        })
        .ok_or_else(|| {
            io::Error::other("请将 FILO_TEST_HEADLESS_SHELL 指向独立的 chrome-headless-shell。")
        })
}

pub fn run_standalone(headless: bool) -> io::Result<()> {
    let profile = tempfile::Builder::new().prefix("filo-browser-").tempdir()?;
    let installed = || {
        detect::choose(&detect::installations(profile.path()), None)
            .map(|browser| browser.path)
            .ok_or_else(|| io::Error::other("找不到支持的 Chromium 浏览器"))
    };
    #[cfg(target_os = "macos")]
    let executable = if headless {
        test_shell(std::env::var_os("FILO_TEST_HEADLESS_SHELL").map(Into::into))?
    } else {
        installed()?
    };
    #[cfg(not(target_os = "macos"))]
    let executable = installed()?;
    let owner = std::env::var("FILO_BROWSER_OWNER").unwrap_or_else(|_| "standalone".into());
    let mut session: Option<Session> = None;
    let (input, mut lines) = tokio::sync::mpsc::channel(16);
    let (disconnect, mut disconnected) = tokio::sync::watch::channel(false);
    std::thread::spawn(move || {
        for line in io::stdin().lock().lines() {
            if input.blocking_send(line).is_err() {
                break;
            }
        }
        disconnect.send_replace(true);
    });
    let result = serve(
        true,
        std::iter::from_fn(|| lines.blocking_recv()),
        |tool, args| {
            let result = tauri::async_runtime::block_on(async {
                tokio::select! {
                    biased;
                    _ = disconnected.wait_for(|closed| *closed) => Err("浏览器工具连接已关闭".into()),
                    result = async {
                        if session.is_none() {
                            session = Some(
                                connect_profile(profile.path().into(), executable.clone(),
                                    if headless { Launch::Headless } else { Launch::Background }).await?,
                            );
                        }
                        session.as_mut().unwrap().call(&owner, tool, args).await
                    } => result,
                }
            });
            Ok(match result {
                Ok(content) => json!({"ok":true,"content":content}),
                Err(error) => json!({"error":error}),
            })
        },
    );
    tauri::async_runtime::block_on(close_session(&mut session));
    result
}

fn serve(
    standalone: bool,
    lines: impl Iterator<Item = io::Result<String>>,
    mut call: impl FnMut(&str, &Value) -> io::Result<Value>,
) -> io::Result<()> {
    let mut tools: Vec<Value> =
        serde_json::from_str(include_str!("../../desktop/browser-tools.json"))?;
    if standalone {
        tools.push(json!({
            "name":"locator",
            "description":"Find a unique exact role and name, or exact visible text when role is omitted, on the current page. Wait for appearance, click, or fill.",
            "inputSchema":{
                "type":"object",
                "properties":{
                    "tab_id":{"type":"string"},
                    "origin":{"type":"string","description":"Current page origin (scheme, host and port), shown for approval"},
                    "role":{"type":"string"},
                    "name":{"type":"string"},
                    "action":{"type":"string","enum":["click","fill","wait"]},
                    "text":{"type":"string"},
                    "timeout_ms":{"type":"integer","minimum":50,"maximum":5000}
                },
                "required":["tab_id","origin","name","action"],
                "additionalProperties":false
            }
        }));
    }
    let mut stdout = io::stdout().lock();
    for line in lines {
        let req: Value = serde_json::from_str(&line?)?;
        let Some(id) = req.get("id") else { continue };
        let params = &req["params"];
        let result = match req["method"].as_str() {
            Some("initialize") => {
                json!({"protocolVersion":params["protocolVersion"],"capabilities":{"tools":{}},"serverInfo":{"name":"filo_browser","version":"1"}})
            }
            Some("ping") => json!({}),
            Some("tools/list") => json!({"tools":tools}),
            Some("tools/call") => {
                let name = params["name"].as_str().unwrap_or("");
                let r = if tools.iter().any(|tool| tool["name"] == name) {
                    call(name, &params["arguments"])
                        .unwrap_or_else(|e| json!({"error":e.to_string()}))
                } else {
                    json!({"error":"未知浏览器工具"})
                };
                if r["ok"] == true {
                    json!({"content":r["content"]})
                } else {
                    json!({"isError":true,"content":[{"type":"text","text":r["error"]}]})
                }
            }
            _ => {
                writeln!(
                    stdout,
                    "{}",
                    json!({"jsonrpc":"2.0","id":id,"error":{"code":-32601,"message":"Method not found"}})
                )?;
                stdout.flush()?;
                continue;
            }
        };
        writeln!(
            stdout,
            "{}",
            json!({"jsonrpc":"2.0","id":id,"result":result})
        )?;
        stdout.flush()?;
    }
    Ok(())
}

#[cfg(all(test, target_os = "macos"))]
mod headless_tests {
    use super::*;

    #[test]
    fn headless_tests_never_fall_back_to_the_desktop_browser() {
        let root = tempfile::tempdir().unwrap();
        let shell = root.path().join("chrome-headless-shell");
        let chrome = root.path().join("Google Chrome");
        std::fs::write(&chrome, b"fixture").unwrap();
        assert!(test_shell(None).is_err());
        assert!(test_shell(Some(chrome)).is_err());
        assert!(test_shell(Some(shell.clone())).is_err());
        std::fs::write(&shell, b"fixture").unwrap();
        assert!(test_shell(Some(shell)).is_ok());
    }
}
