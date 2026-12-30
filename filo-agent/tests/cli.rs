use std::process::{Command, Output, Stdio};

fn cli(args: &[&str]) -> Output {
    let dir = tempfile::tempdir().unwrap();
    let output = Command::new(env!("CARGO_BIN_EXE_filo-agent"))
        .args(args)
        .env_remove("FILO_RPC_TRACE")
        .current_dir(dir.path())
        .stdin(Stdio::null())
        .output()
        .unwrap();
    assert_eq!(dir.path().read_dir().unwrap().count(), 0);
    output
}

#[test]
fn help_and_offline_turn_are_human_readable() {
    let help = cli(&["--help"]);
    assert!(String::from_utf8_lossy(&help.stdout).contains("filo-agent run"));
    let output = cli(&["run", "--echo", "你好，Filo"]);
    assert!(output.status.success(), "{:?}", output.stderr);
    assert_eq!(String::from_utf8(output.stdout).unwrap(), "你好，Filo\n");
}

#[test]
fn invalid_runs_fail_before_any_model_or_tool_is_contacted() {
    for args in [
        &["run", "--model", "local"][..],
        &[
            "run",
            "--model",
            "local",
            "--base-url",
            "http://127.0.0.1@example.org/v1",
            "test",
        ],
        &["run", "--tools", "--model", "local", "test"],
        &["run", "--echo", "--model", "local", "test"],
        &["unknown"],
    ] {
        let output = cli(args);
        assert_eq!(output.status.code(), Some(2), "{args:?}");
        assert!(output.stdout.is_empty());
        assert!(!output.stderr.is_empty());
    }
}

#[test]
fn explicitly_saved_sessions_can_be_resumed_by_another_process() {
    let dir = tempfile::tempdir().unwrap();
    let run = |args: &[&str]| {
        let output = Command::new(env!("CARGO_BIN_EXE_filo-agent"))
            .current_dir(dir.path())
            .args(["run", "--echo", "--sessions", "history"])
            .args(args)
            .output()
            .unwrap();
        assert!(output.status.success(), "{output:?}");
        String::from_utf8(output.stderr).unwrap()
    };
    let saved = run(&["first"]);
    let reference = saved.trim().strip_prefix("session: ").unwrap();
    assert_eq!(saved, run(&["--resume", reference, "second"]));
    let history = std::fs::read_to_string(dir.path().join("history").join(reference)).unwrap();
    assert!(history.contains("first") && history.contains("second"));
}
