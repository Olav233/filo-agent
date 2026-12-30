//! A terminal host for the same RPC service used over stdio by the desktop.
use std::{
    env,
    io::{self, IsTerminal, Read, Write},
    path::PathBuf,
};

use filo_agent::{agent::Agent, rpc};
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader, DuplexStream, duplex, split};

const HELP: &str = "Filo Agent
  filo-agent run --model NAME [OPTIONS] PROMPT
  filo-agent run --echo PROMPT
  filo-agent                     JSON-RPC over stdin/stdout

  --base-url URL    Local Chat Completions base (default http://127.0.0.1:11434/v1)
  --tools           Ask before each file or shell operation (interactive terminal only)
  --sessions DIR    Save history under DIR (default: temporary)
  --resume REF      Continue a saved session in --sessions DIR
  --echo            Offline protocol check without a model
  -                 Read the prompt from stdin (without --tools)
  -V, --version     Show version";

#[derive(Default)]
struct Options {
    model: Option<String>,
    base: Option<String>,
    tools: bool,
    sessions: Option<PathBuf>,
    resume: Option<String>,
    prompt: String,
}

fn parse(mut args: impl Iterator<Item = String>) -> Result<Options, &'static str> {
    let mut options = Options::default();
    let mut echo = false;
    while let Some(arg) = args.next() {
        let mut value = || {
            args.next()
                .filter(|s| !s.trim().is_empty() && !s.starts_with('-'))
                .ok_or("missing option value")
        };
        match arg.as_str() {
            "--echo" => echo = true,
            "--tools" => options.tools = true,
            "--model" => options.model = Some(value()?),
            "--sessions" => options.sessions = Some(value()?.into()),
            // Existing journal references can begin with two hyphens.
            "--resume" => {
                options.resume = Some(
                    args.next()
                        .filter(|s| !s.is_empty())
                        .ok_or("missing session reference")?,
                )
            }
            "--base-url" => {
                let url = reqwest::Url::parse(&value()?).map_err(|_| "invalid base URL")?;
                if !matches!(url.scheme(), "http" | "https")
                    || !matches!(url.host_str(), Some("127.0.0.1" | "[::1]" | "localhost"))
                    || !url.username().is_empty()
                    || url.password().is_some()
                    || url.query().is_some()
                    || url.fragment().is_some()
                {
                    return Err("expected a loopback URL without credentials, query or fragment");
                }
                options.base = Some(url.into());
            }
            _ => {
                if arg.starts_with('-') && arg != "-" {
                    return Err("unknown option");
                }
                options.prompt = arg;
                if args.next().is_some() {
                    return Err("quote the prompt as one argument");
                }
                break;
            }
        }
    }
    if echo == options.model.is_some() || (echo && (options.tools || options.base.is_some())) {
        return Err("choose --model NAME or --echo alone");
    }
    if options.resume.is_some() && options.sessions.is_none() {
        return Err("--resume requires --sessions DIR");
    }
    if options.tools
        && (options.prompt == "-" || !io::stdin().is_terminal() || !io::stderr().is_terminal())
    {
        return Err("--tools requires an interactive terminal and a prompt argument");
    }
    if options.prompt.trim().is_empty() {
        return Err("missing prompt");
    }
    Ok(options)
}

pub fn run() -> io::Result<()> {
    let mut args = env::args().skip(1);
    let parsed = match args.next().as_deref() {
        Some("--help" | "-h") => return writeln!(io::stdout(), "{HELP}"),
        Some("--version" | "-V") => {
            return writeln!(io::stdout(), "filo-agent {}", env!("CARGO_PKG_VERSION"));
        }
        Some("run") => parse(args),
        _ => Err("unknown command"),
    };
    let mut options = parsed.unwrap_or_else(|message| {
        eprintln!("{message}\n{HELP}");
        std::process::exit(2);
    });
    if options.prompt == "-" {
        options.prompt.clear();
        io::stdin().read_to_string(&mut options.prompt)?;
        if options.prompt.trim().is_empty() {
            return Err(io::Error::other("empty prompt"));
        }
    }
    tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()?
        .block_on(execute(options))
}

struct Host(BufReader<DuplexStream>);

impl Host {
    async fn send(&mut self, record: Value) -> io::Result<()> {
        self.0
            .get_mut()
            .write_all(format!("{record}\n").as_bytes())
            .await
    }

    async fn receive(&mut self) -> io::Result<Value> {
        let mut line = String::new();
        if self.0.read_line(&mut line).await? == 0 {
            return Err(io::Error::other("agent disconnected"));
        }
        Ok(serde_json::from_str(&line)?)
    }

    async fn request(&mut self, method: &str, params: Value) -> io::Result<Value> {
        self.send(json!({"jsonrpc":"2.0","id":method,"method":method,"params":params}))
            .await?;
        loop {
            let mut message = self.receive().await?;
            if message["id"] == method && message.get("result").is_some() {
                return Ok(message["result"].take());
            }
            if message.get("id").is_some() || message["method"] == "thread/exited" {
                return Err(io::Error::other(format!("{method} failed")));
            }
        }
    }

    async fn finish(&mut self, tools: bool) -> io::Result<()> {
        loop {
            let message = self.receive().await?;
            let params = &message["params"];
            match message["method"].as_str() {
                Some("tool/permission") => {
                    let reply = if tools && confirm(params)? {
                        json!({"decision":"allow"})
                    } else {
                        json!({"decision":"deny","reason":"Terminal user declined"})
                    };
                    self.send(json!({"jsonrpc":"2.0","id":message["id"],"result":reply}))
                        .await?;
                }
                Some("item/completed") if params["item"]["kind"] == "assistant" => {
                    if let Some(text) = params["item"]["text"].as_str().filter(|s| !s.is_empty()) {
                        writeln!(io::stdout(), "{}", printable(text))?;
                    }
                }
                Some("turn/settled") if params["status"] == "done" => return Ok(()),
                Some("turn/settled" | "thread/exited") => {
                    return Err(io::Error::other(
                        "turn failed or interrupted; check local service, model and session directory",
                    ));
                }
                _ if message.get("id").is_some() => {
                    return Err(io::Error::other("unsupported host request"));
                }
                _ => {}
            }
        }
    }
}

fn printable(text: &str) -> String {
    text.chars()
        .filter(|c| !c.is_control() || matches!(c, '\n' | '\t'))
        .collect()
}

fn confirm(params: &Value) -> io::Result<bool> {
    eprintln!(
        "{} {}\npaths: {}",
        params["tool"], params["input"], params["paths"]
    );
    eprint!("Allow this operation once? [y/N] ");
    io::stderr().flush()?;
    let mut answer = String::new();
    io::stdin().read_line(&mut answer)?;
    Ok(answer.trim().eq_ignore_ascii_case("y"))
}

async fn execute(options: Options) -> io::Result<()> {
    let scratch = tempfile::tempdir()?;
    let cwd = env::current_dir()?;
    let sessions = options
        .sessions
        .as_ref()
        .map(|dir| cwd.join(dir))
        .unwrap_or_else(|| scratch.path().join("sessions"));
    let (client, server) = duplex(64 * 1024);
    let (input, output) = split(server);
    let agent = Agent::new(None);
    let task = tokio::spawn(rpc::serve(input, output, None, move |cmd, connection| {
        agent.dispatch(cmd, connection)
    }));
    let mut host = Host(BufReader::new(client));
    host.request("initialize", json!({
        "protocolVersion":"cli","client":{"name":"filo-agent","version":env!("CARGO_PKG_VERSION")},
        "dataDir":scratch.path(),"sessionsDir":sessions
    })).await?;
    let mut thread = json!({
        "threadId":"cli","cwd":cwd,"persist":options.sessions.is_some(),
        "tools":[],"permissionKinds":["read","write","exec","browser","computer","other"],
        "model":{"provider":"filo-dev","id":"echo"}
    });
    if let Some(model) = options.model {
        host.request("providers/set", json!({"providers":[{
            "id":"local","api":"openai-completions","token":"local-placeholder",
            "baseUrl":options.base.as_deref().unwrap_or("http://127.0.0.1:11434/v1"),"headers":{},
            "models":[{"id":model,"name":model,"contextWindow":32768,"maxTokens":4096,
                "input":["text"],"cost":{},"thinkingLevelMap":{}}]
        }]})).await?;
        thread["model"] = json!({"provider":"local","id":model});
    }
    if options.tools {
        thread["tools"] = json!(["read", "ls", "find", "grep", "write", "edit", "bash"]);
    }
    let opened = if let Some(reference) = options.resume {
        thread["sessionRef"] = json!(reference);
        host.request("thread/resume", thread).await?
    } else {
        host.request("thread/start", thread).await?
    };
    if let Some(reference) = opened["sessionRef"].as_str() {
        eprintln!("session: {}", printable(reference));
    }
    host.request("turn/start", json!({
        "threadId":"cli","input":[{"type":"text","text":options.prompt}],"context":{"sections":{}}
    })).await?;
    host.finish(options.tools).await?;
    drop(host);
    task.await?
}
