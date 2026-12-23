// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    if std::env::args_os().nth(1).as_deref() == Some(std::ffi::OsStr::new("--filo-desktop-lease")) {
        if hold_desktop().is_err() {
            std::process::exit(1);
        }
        return;
    }
    if std::env::args_os().nth(1).as_deref() == Some(std::ffi::OsStr::new("--filo-cua-mcp")) {
        if filo_agent_lib::cua_mcp::run().is_err() {
            std::process::exit(1);
        }
        return;
    }
    if std::env::args_os().nth(1).as_deref() == Some(std::ffi::OsStr::new("--filo-browser-mcp")) {
        if filo_agent_lib::browser::mcp::run().is_err() {
            std::process::exit(1);
        }
        return;
    }
    if std::env::args_os().nth(1).as_deref()
        == Some(std::ffi::OsStr::new("--filo-browser-standalone"))
    {
        let headless =
            std::env::args_os().nth(2).as_deref() == Some(std::ffi::OsStr::new("--headless"));
        if let Err(error) = filo_agent_lib::browser::mcp::run_standalone(headless) {
            eprintln!("{error}");
            std::process::exit(1);
        }
        return;
    }
    filo_agent_lib::run()
}

// Shared by all local pi processes. The OS drops the lock on exit, even after a crash.
fn hold_desktop() -> std::io::Result<()> {
    use std::io::{self, Write};
    let setting = std::env::var_os("FILO_CUA_SETTING").ok_or(io::ErrorKind::InvalidInput)?;
    let path = std::path::Path::new(&setting).with_extension("lock");
    let file = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(path)?;
    file.lock()?;
    let mut out = io::stdout().lock();
    out.write_all(b"ready\n")?;
    out.flush()?;
    io::copy(&mut io::stdin().lock(), &mut io::sink())?;
    Ok(())
}
