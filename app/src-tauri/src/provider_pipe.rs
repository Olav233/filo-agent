// A single local pipe per engine. Authenticate the connecting process using
// the kernel's client PID before passing its first request to the catalog.
use std::{
    fs::File,
    io,
    os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle},
    process::Command,
};
use windows_sys::Win32::{
    Foundation::{ERROR_PIPE_CONNECTED, ERROR_PIPE_LISTENING, INVALID_HANDLE_VALUE, WAIT_TIMEOUT},
    Storage::FileSystem::{FILE_FLAG_FIRST_PIPE_INSTANCE, PIPE_ACCESS_DUPLEX},
    System::Pipes::{
        ConnectNamedPipe, CreateNamedPipeW, GetNamedPipeClientProcessId, PIPE_NOWAIT,
        PIPE_REJECT_REMOTE_CLIENTS, PIPE_WAIT, SetNamedPipeHandleState,
    },
    System::Threading::WaitForSingleObject,
};

pub fn prepare(cmd: &mut Command) -> io::Result<File> {
    let name = format!(r"\\.\pipe\filo-providers-{}", uuid::Uuid::new_v4());
    let wide: Vec<_> = name.encode_utf16().chain(Some(0)).collect();
    let handle = unsafe {
        CreateNamedPipeW(
            wide.as_ptr(),
            PIPE_ACCESS_DUPLEX | FILE_FLAG_FIRST_PIPE_INSTANCE,
            PIPE_NOWAIT | PIPE_REJECT_REMOTE_CLIENTS,
            1,
            65536,
            4096,
            0,
            std::ptr::null(),
        )
    };
    if handle == INVALID_HANDLE_VALUE {
        return Err(io::Error::last_os_error());
    }
    cmd.env("PI_DESKTOP_PROVIDER_PIPE", name);
    Ok(unsafe { File::from_raw_handle(handle) })
}

// Keep the process object alive until authentication, so its PID cannot be
// recycled. Exit also wakes the listener if the extension was never loaded.
pub fn accept(pipe: &File, child: u32, process: OwnedHandle) -> bool {
    let h = pipe.as_raw_handle();
    loop {
        if unsafe { ConnectNamedPipe(h, std::ptr::null_mut()) } == 0 {
            let err = io::Error::last_os_error().raw_os_error().unwrap_or(0) as u32;
            if err == ERROR_PIPE_CONNECTED {
                break;
            }
            if err != ERROR_PIPE_LISTENING {
                return false;
            }
        }
        if unsafe { WaitForSingleObject(process.as_raw_handle(), 20) } != WAIT_TIMEOUT {
            return false;
        }
    }
    let mut pid = 0;
    unsafe {
        GetNamedPipeClientProcessId(h, &mut pid) != 0
            && pid == child
            && WaitForSingleObject(process.as_raw_handle(), 0) == WAIT_TIMEOUT
            && SetNamedPipeHandleState(h, &PIPE_WAIT, std::ptr::null(), std::ptr::null()) != 0
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        io::{Read, Write},
        os::windows::io::AsHandle,
        process::Stdio,
    };

    #[test]
    fn child_request() {
        let Some(name) = std::env::var_os("FILO_TEST_PROVIDER_PIPE") else {
            return;
        };
        let mut client = File::options().read(true).write(true).open(name).unwrap();
        client.write_all(&[1]).unwrap();
        let mut reply = [0; 4];
        client.read_exact(&mut reply).unwrap();
        assert_eq!(reply, 42u32.to_be_bytes());
    }

    fn client_command() -> (Command, File, std::ffi::OsString) {
        let mut cmd = Command::new(std::env::current_exe().unwrap());
        cmd.args(["--exact", "provider_pipe::tests::child_request"])
            .stdout(Stdio::null());
        let pipe = prepare(&mut cmd).unwrap();
        let name = cmd
            .get_envs()
            .find(|(k, _)| *k == "PI_DESKTOP_PROVIDER_PIPE")
            .unwrap()
            .1
            .unwrap()
            .to_owned();
        (cmd, pipe, name)
    }

    #[test]
    fn serves_only_the_spawned_child_and_closes_on_exit() {
        let (mut cmd, mut pipe, name) = client_command();
        let mut child = cmd.env("FILO_TEST_PROVIDER_PIPE", name).spawn().unwrap();
        assert!(accept(
            &pipe,
            child.id(),
            child.as_handle().try_clone_to_owned().unwrap()
        ));
        let mut request = [0; 1];
        pipe.read_exact(&mut request).unwrap();
        assert_eq!(request, [1]);
        pipe.write_all(&42u32.to_be_bytes()).unwrap();
        assert!(child.wait().unwrap().success());
        assert!(pipe.read_exact(&mut request).is_err());
    }

    #[test]
    fn unrelated_client_cannot_read_the_catalog() {
        let (mut cmd, pipe, name) = client_command();
        let client = File::options().read(true).write(true).open(name).unwrap();
        let mut child = cmd.spawn().unwrap();
        assert!(!accept(
            &pipe,
            child.id(),
            child.as_handle().try_clone_to_owned().unwrap()
        ));
        drop(pipe);
        drop(client);
        child.wait().unwrap();
    }
}
