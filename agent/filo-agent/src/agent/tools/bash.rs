use std::{
    io,
    path::{Path, PathBuf},
    process::{ExitStatus, Stdio},
    time::Duration,
};

use process_wrap::tokio::{ChildWrapper, CommandWrap, KillOnDrop};
use serde::Deserialize;
use serde_json::json;
use tokio::{
    io::{AsyncReadExt, copy, sink},
    sync::watch,
    time::{Instant, sleep, sleep_until},
};

use super::{
    Output, ToolRun, abort, files,
    output::{MAX_BYTES, Spool},
    shell_paths,
};
use crate::rpc::Connection;
use filo_protocol::events::{NotificationBody, ShellOutput, ThreadEvent, ToolProgress};

/// Limit for a tool call that does not set its own, so an unattended turn cannot hang.
pub(super) const DEFAULT_TIMEOUT_SECS: u32 = 300;
/// After the shell exits, how long its background processes may stay quiet, and how long they may
/// keep talking, before the call returns without them.
const BACKGROUND_QUIET: Duration = Duration::from_millis(250);
const BACKGROUND_MAX: Duration = Duration::from_secs(1);

#[derive(Deserialize)]
pub(super) struct Args {
    pub command: String,
    timeout: Option<f64>,
}

impl Args {
    fn timeout(&self) -> io::Result<Duration> {
        Duration::try_from_secs_f64(self.timeout.unwrap_or(DEFAULT_TIMEOUT_SECS.into()))
            .map_err(io::Error::other)
    }
}

pub(super) fn paths(cwd: &Path, command: &str) -> Vec<PathBuf> {
    let mut paths = Vec::new();
    for word in shell_paths::candidates(command) {
        if word.is_empty() || word.contains(['$', '`', '|', '&', ';', '*', '?', '~', '<', '>']) {
            continue;
        }
        #[cfg(windows)]
        let Some(word) = shell_paths::windows_bash_path(&word) else {
            continue;
        };
        if let Ok(path) = files::resolve(cwd, &word)
            && !paths.contains(&path)
        {
            paths.push(path);
        }
    }
    paths
}

#[cfg(unix)]
fn shell() -> io::Result<PathBuf> {
    Ok(PathBuf::from("/bin/bash"))
}

#[cfg(windows)]
fn shell() -> io::Result<PathBuf> {
    for key in ["ProgramFiles", "ProgramFiles(x86)", "LOCALAPPDATA"] {
        if let Some(root) = std::env::var_os(key) {
            let root = PathBuf::from(root);
            let candidate = if key == "LOCALAPPDATA" {
                root.join("Programs/Git/bin/bash.exe")
            } else {
                root.join("Git/bin/bash.exe")
            };
            if candidate.is_file() {
                return Ok(candidate);
            }
        }
    }
    for dir in std::env::split_paths(&std::env::var_os("PATH").unwrap_or_default()) {
        if dir.join("git.exe").is_file() {
            let candidate = dir.join("../bin/bash.exe");
            if candidate.is_file() {
                return Ok(candidate);
            }
        }
    }
    Err(io::Error::new(
        io::ErrorKind::NotFound,
        "Git Bash installation could not be located",
    ))
}

struct Job {
    child: Box<dyn ChildWrapper>,
    running: bool,
}

enum Progress<'a> {
    Tool(&'a ToolRun<'a>, &'a str),
    Shell(&'a Connection, &'a ThreadEvent),
}

impl Progress<'_> {
    async fn send(&self, text: String) -> io::Result<()> {
        let (connection, event) = match self {
            Self::Tool(run, call_id) => (
                run.connection,
                NotificationBody::ToolProgress(ToolProgress {
                    turn: run.turn.clone(),
                    tool_call_id: (*call_id).into(),
                    partial: json!({"text":text}),
                }),
            ),
            Self::Shell(connection, thread) => (
                *connection,
                NotificationBody::ShellOutput(ShellOutput {
                    thread: (*thread).clone(),
                    chunk: text,
                }),
            ),
        };
        connection.notify(&event).await
    }
}

impl Drop for Job {
    fn drop(&mut self) {
        if self.running {
            let _ = self.child.start_kill();
        }
    }
}

pub(super) async fn execute(
    run: &ToolRun<'_>,
    args: Args,
    scratch: &Path,
    call_id: &str,
) -> io::Result<Output> {
    let timeout = args.timeout()?;
    let (output, _) = run_command(
        run.cwd,
        &args.command,
        scratch,
        run.cancel.clone(),
        Some(timeout),
        Progress::Tool(run, call_id),
    )
    .await?;
    Ok(output)
}

pub(in crate::agent) async fn run_user_shell(
    cwd: &Path,
    command: &str,
    scratch: &Path,
    cancel: watch::Receiver<bool>,
    connection: &Connection,
    thread: &ThreadEvent,
) -> io::Result<serde_json::Value> {
    if cwd.canonicalize().as_deref().ok() != Some(cwd) || !cwd.is_dir() {
        return Err(io::Error::other(
            "The project directory is no longer available",
        ));
    }
    if *cancel.borrow() {
        return Ok(json!({
            "role":"bashExecution","command":command,"output":"","exitCode":null,
            "cancelled":true,"truncated":false,
        }));
    }
    let (output, cancelled) = run_command(
        cwd,
        command,
        scratch,
        cancel,
        None,
        Progress::Shell(connection, thread),
    )
    .await?;
    let mut message = json!({
        "role":"bashExecution","command":command,"output":output.text,
        "exitCode":output.details["exitCode"],"cancelled":cancelled,
        "truncated":output.details["truncated"],
    });
    if let Some(path) = output.details.get("fullOutputPath") {
        message["fullOutputPath"] = path.clone();
    }
    Ok(message)
}

async fn run_command(
    cwd: &Path,
    script: &str,
    scratch: &Path,
    mut cancel: watch::Receiver<bool>,
    limit: Option<Duration>,
    progress: Progress<'_>,
) -> io::Result<(Output, bool)> {
    let timeout = async {
        match limit {
            Some(duration) => sleep(duration).await,
            None => std::future::pending::<()>().await,
        }
    };
    tokio::pin!(timeout);
    abort::check(&cancel)?;
    let mut output = Spool::new(scratch)?;
    let mut command = CommandWrap::with_new(shell()?, |command| {
        command
            .args(["--noprofile", "--norc", "-c", script])
            .current_dir(cwd)
            .env_remove("BASH_ENV")
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
    });
    command.wrap(KillOnDrop);
    #[cfg(unix)]
    command.wrap(process_wrap::tokio::ProcessSession);
    #[cfg(windows)]
    command.wrap(process_wrap::tokio::JobObject);
    let mut job = Job {
        child: command.spawn()?,
        running: true,
    };
    let mut stdout = job.child.stdout().take().expect("stdout was piped");
    let mut stderr = job.child.stderr().take().expect("stderr was piped");
    let drain = async {
        let (mut out, mut err) = ([0; 8192], [0; 8192]);
        let (mut out_open, mut err_open) = (true, true);
        let mut progress_bytes = 0;
        // Only the shell itself. The wrappers would also wait for every process it left behind.
        let exited = job.child.inner_mut().wait();
        tokio::pin!(exited);
        let mut status = None;
        let mut quiet = Instant::now();
        let mut deadline = quiet;
        // Background processes inherit the pipes, so end of file may come long after the shell exits.
        while out_open || err_open {
            let read = async {
                tokio::select! {
                    count = stdout.read(&mut out), if out_open => (true, count),
                    count = stderr.read(&mut err), if err_open => (false, count),
                }
            };
            let (from_stdout, count) = tokio::select! {
                biased;
                result = &mut exited, if status.is_none() => {
                    status = Some(result?);
                    deadline = Instant::now() + BACKGROUND_MAX;
                    quiet = Instant::now() + BACKGROUND_QUIET;
                    continue;
                }
                read = read => read,
                _ = sleep_until(quiet), if status.is_some() => break,
            };
            let count = count?;
            let bytes = if from_stdout {
                out_open = count != 0;
                &out[..count]
            } else {
                err_open = count != 0;
                &err[..count]
            };
            output.append(bytes)?;
            if !bytes.is_empty() && progress_bytes < MAX_BYTES {
                let text = String::from_utf8_lossy(bytes);
                progress_bytes += bytes.len();
                progress.send(text.into_owned()).await?;
            }
            if status.is_some() {
                quiet = Instant::now() + BACKGROUND_QUIET;
                if Instant::now() >= deadline {
                    break;
                }
            }
        }
        let status = match status {
            Some(status) => status,
            None => exited.await?,
        };
        Ok((status, out_open || err_open))
    };
    enum End {
        Done(io::Result<(ExitStatus, bool)>),
        Aborted,
        TimedOut,
    }
    let end = tokio::select! {
        biased;
        _ = abort::requested(&mut cancel) => End::Aborted,
        _ = &mut timeout => End::TimedOut,
        result = drain => End::Done(result),
    };
    let mut background = false;
    let (status, problem, cancelled) = match end {
        End::Done(Ok((status, open))) => {
            background = open;
            (status, None, false)
        }
        End::Done(Err(error)) => {
            stop(&mut job).await?;
            return Err(error);
        }
        End::Aborted => (
            stop(&mut job).await?,
            Some("Command was aborted".to_owned()),
            true,
        ),
        End::TimedOut => {
            let seconds = limit.unwrap_or_default().as_secs_f64();
            let problem =
                format!("Command timed out after {seconds} s. Set timeout to allow longer.");
            (stop(&mut job).await?, Some(problem), false)
        }
    };
    job.running = false;
    if background {
        // Keep reading, or the process would be killed by its next write to a closed pipe.
        tokio::spawn(async move {
            let (mut out, mut err) = (sink(), sink());
            let _ = tokio::join!(copy(&mut stdout, &mut out), copy(&mut stderr, &mut err));
        });
    }
    // Closing the job object ends every process in it, including ones the command left running on
    // purpose. Leave it open; Windows closes it when the agent exits.
    #[cfg(windows)]
    std::mem::forget(job);
    let (mut text, mut details) = output.finish()?;
    details["exitCode"] = json!(status.code());
    if let Some(problem) = &problem {
        text.push_str(&format!("\n[{problem}]"));
    } else if !status.success() {
        text.push_str(&format!("\n[{status}]"));
    }
    if background {
        text.push_str("\n[A background process is still running. Its later output is not shown; redirect it to a file to keep it.]");
    }
    let mut output = Output::with_details(text, details);
    output.is_error = problem.is_some() || !status.success();
    Ok((output, cancelled))
}

async fn stop(job: &mut Job) -> io::Result<ExitStatus> {
    if let Err(error) = job.child.start_kill() {
        #[cfg(unix)]
        let already_exited = error.raw_os_error() == Some(libc::ESRCH);
        #[cfg(windows)]
        let already_exited = false;
        if !already_exited {
            return Err(error);
        }
    }
    let status = job.child.wait().await?;
    job.running = false;
    Ok(status)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_tool_command_always_has_a_time_limit() {
        let limit = |args| serde_json::from_value::<Args>(args).unwrap().timeout();
        assert_eq!(
            limit(json!({"command":"make"})).unwrap(),
            Duration::from_secs(300)
        );
        assert_eq!(
            limit(json!({"command":"make","timeout":1200})).unwrap(),
            Duration::from_secs(1200)
        );
        assert!(limit(json!({"command":"make","timeout":-1})).is_err());
    }

    #[test]
    fn extracts_literal_operands_and_redirections_without_confusing_quoted_text() {
        let workspace = tempfile::tempdir().unwrap();
        let cwd = workspace.path().canonicalize().unwrap();
        assert_eq!(
            paths(
                &cwd,
                "cp -- 'input data.txt' output.txt 2>\"error log.txt\""
            ),
            ["input data.txt", "output.txt", "error log.txt"].map(|path| cwd.join(path)),
        );
        assert_eq!(
            paths(&cwd, "printf '>not-a-path' >out.txt"),
            [cwd.join("out.txt")],
        );
        assert!(paths(&cwd, "cat $(dynamic) > output").is_empty());
        assert!(paths(&cwd, "printf '%s' hello 2>&1").is_empty());
        assert!(paths(&cwd, "cat <<EOF").is_empty());
    }
}
