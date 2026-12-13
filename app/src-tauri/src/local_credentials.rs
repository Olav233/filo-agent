//! Per-application credential records. macOS uses owner-only plaintext files.
//! On Windows the current user's DPAPI seals the value before it reaches a file.

use std::{
    fs::{self, File},
    io::{self, Read, Write},
    path::{Path, PathBuf},
};
use tempfile::NamedTempFile;

const MAX_BLOB: usize = 2 * 1024 * 1024;

#[derive(Clone, Copy)]
pub(crate) enum Purpose {
    Model,
    Search,
    ChatGpt,
    Mcp,
}

struct Entry {
    path: PathBuf,
    #[cfg(any(windows, test))]
    binding: String,
}

fn regular(meta: &fs::Metadata, directory: bool) -> io::Result<()> {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if meta.file_attributes()
            & windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT
            != 0
        {
            return Err(io::Error::other(
                "Credential storage cannot use a reparse point",
            ));
        }
    }
    #[cfg(target_os = "macos")]
    {
        use std::os::unix::fs::MetadataExt;
        // SAFETY: geteuid takes no arguments and has no preconditions.
        if meta.uid() != unsafe { libc::geteuid() }
            || (!directory && (meta.nlink() != 1 || meta.mode() & 0o077 != 0))
        {
            return Err(io::Error::other(
                "Credential access must be private to this user",
            ));
        }
    }
    if (directory && meta.is_dir()) || (!directory && meta.is_file()) {
        Ok(())
    } else {
        Err(io::Error::other("Invalid credential storage path"))
    }
}

fn check_size(n: usize) -> io::Result<()> {
    if (1..=MAX_BLOB).contains(&n) {
        Ok(())
    } else {
        Err(io::Error::other("Invalid credential size"))
    }
}

impl Entry {
    fn at(root: &Path, purpose: Purpose, reference: &str) -> io::Result<Self> {
        if reference.is_empty()
            || reference.len() > 96
            || !reference
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"-_".contains(&b))
        {
            return Err(io::Error::other("Invalid credential reference"));
        }
        let kind = match purpose {
            Purpose::Model => "model",
            Purpose::ChatGpt => "chatgpt",
            Purpose::Search => "search",
            Purpose::Mcp => "mcp",
        };
        // MCP keys use case-sensitive base64url. Hex also works on case-insensitive volumes.
        let id = reference
            .bytes()
            .map(|b| format!("{b:02x}"))
            .collect::<String>();
        let extension = if cfg!(windows) { "dpapi" } else { "txt" };
        let path = root.join(format!("{kind}-{id}.{extension}"));
        Ok(Self {
            path,
            #[cfg(any(windows, test))]
            binding: format!("filo-v1/{kind}/{reference}"),
        })
    }

    fn exists(&self) -> io::Result<bool> {
        regular(
            &fs::symlink_metadata(
                self.path
                    .parent()
                    .ok_or_else(|| io::Error::other("Invalid store root"))?,
            )?,
            true,
        )?;
        match self.path.symlink_metadata() {
            Ok(meta) => {
                regular(&meta, false)?;
                Ok(true)
            }
            Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(false),
            Err(e) => Err(e),
        }
    }

    fn read_record(&self) -> io::Result<Option<Vec<u8>>> {
        if !self.exists()? {
            return Ok(None);
        }
        let mut options = File::options();
        options.read(true);
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            options.custom_flags(
                windows_sys::Win32::Storage::FileSystem::FILE_FLAG_OPEN_REPARSE_POINT,
            );
        }
        #[cfg(target_os = "macos")]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
        }
        let file = options.open(&self.path)?;
        regular(&file.metadata()?, false)?;
        let mut data = Vec::new();
        file.take(MAX_BLOB as u64 + 1).read_to_end(&mut data)?;
        check_size(data.len())?;
        Ok(Some(data))
    }

    fn save_record(&self, bytes: &[u8]) -> io::Result<()> {
        check_size(bytes.len())?;
        self.exists()?;
        let mut file = NamedTempFile::new_in(self.path.parent().expect("record has a directory"))?;
        #[cfg(target_os = "macos")]
        {
            use std::os::unix::fs::PermissionsExt;
            file.as_file()
                .set_permissions(fs::Permissions::from_mode(0o600))?;
        }
        file.write_all(bytes)?;
        file.as_file().sync_all()?;
        file.persist(&self.path).map_err(|e| e.error)?;
        Ok(())
    }

    fn remove(&self) -> io::Result<()> {
        if self.exists()? {
            fs::remove_file(&self.path)?;
        }
        Ok(())
    }
}

static ROOT: std::sync::OnceLock<PathBuf> = std::sync::OnceLock::new();

fn directory(data: &Path) -> io::Result<PathBuf> {
    let path = data.join("credentials");
    #[cfg(target_os = "macos")]
    let created = {
        use std::os::unix::fs::DirBuilderExt;
        fs::DirBuilder::new().mode(0o700).create(&path)
    };
    #[cfg(windows)]
    let created = fs::create_dir(&path);
    match created {
        Err(e) if e.kind() == io::ErrorKind::AlreadyExists => {}
        result => result?,
    }
    regular(&path.symlink_metadata()?, true)?;
    #[cfg(target_os = "macos")]
    {
        use std::os::unix::fs::MetadataExt;
        if path.symlink_metadata()?.mode() & 0o077 != 0 {
            return Err(io::Error::other(
                "The credentials directory must be private",
            ));
        }
    }
    Ok(path)
}

pub(crate) fn initialize(data: &Path) -> io::Result<()> {
    ROOT.set(directory(data)?)
        .map_err(|_| io::Error::other("Credential store is already initialized"))
}

impl Purpose {
    fn entry(self, reference: &str) -> io::Result<Entry> {
        let root = ROOT
            .get()
            .ok_or_else(|| io::Error::other("Credential store is unavailable"))?;
        Entry::at(root, self, reference)
    }

    pub(crate) fn missing(self, reference: &str) -> bool {
        // A transient I/O error is not evidence that the credential is gone.
        matches!(
            self.entry(reference).and_then(|entry| entry.exists()),
            Ok(false)
        )
    }

    pub(crate) fn read(self, reference: &str) -> io::Result<Option<Vec<u8>>> {
        self.entry(reference)?.load()
    }
    pub(crate) fn save(self, reference: &str, data: &[u8]) -> io::Result<()> {
        self.entry(reference)?.store(data)
    }
    pub(crate) fn remove(self, reference: &str) -> io::Result<()> {
        self.entry(reference)?.remove()
    }
}

#[cfg(target_os = "macos")]
impl Entry {
    fn store(&self, plain: &[u8]) -> io::Result<()> {
        self.save_record(plain)
    }
    fn load(&self) -> io::Result<Option<Vec<u8>>> {
        self.read_record()
    }
}

#[cfg(windows)]
impl Entry {
    fn store(&self, plain: &[u8]) -> io::Result<()> {
        self.save_record(&dpapi(plain, self.binding.as_bytes(), true)?)
    }
    fn load(&self) -> io::Result<Option<Vec<u8>>> {
        self.read_record()?
            .map(|blob| dpapi(&blob, self.binding.as_bytes(), false))
            .transpose()
    }
}

#[cfg(windows)]
fn dpapi(bytes: &[u8], binding: &[u8], protect: bool) -> io::Result<Vec<u8>> {
    use std::{ptr, slice};
    use windows_sys::Win32::{
        Foundation::LocalFree,
        Security::Cryptography::{
            CRYPT_INTEGER_BLOB, CRYPTPROTECT_UI_FORBIDDEN, CryptProtectData, CryptUnprotectData,
        },
    };
    check_size(bytes.len())?;
    let blob = |s: &[u8]| CRYPT_INTEGER_BLOB {
        cbData: s.len() as u32,
        pbData: s.as_ptr().cast_mut(),
    };
    let input = blob(bytes);
    let entropy = blob(binding);
    let mut output = CRYPT_INTEGER_BLOB::default();
    // SAFETY: both input slices outlive the synchronous call. DPAPI only reads
    // them. The OS allocates the output and requires exactly one LocalFree.
    let ok = unsafe {
        if protect {
            CryptProtectData(
                &input,
                ptr::null(),
                &entropy,
                ptr::null(),
                ptr::null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut output,
            )
        } else {
            CryptUnprotectData(
                &input,
                ptr::null_mut(),
                &entropy,
                ptr::null(),
                ptr::null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut output,
            )
        }
    };
    if ok == 0 {
        return Err(io::Error::last_os_error());
    }
    if output.pbData.is_null() {
        return Err(io::Error::other("Missing DPAPI output"));
    }
    let size = output.cbData as usize;
    // SAFETY: on success output.pbData points to cbData bytes until LocalFree.
    let result =
        check_size(size).map(|()| unsafe { slice::from_raw_parts(output.pbData, size).to_vec() });
    unsafe {
        if !protect {
            for i in 0..size {
                ptr::write_volatile(output.pbData.add(i), 0);
            }
        }
        LocalFree(output.pbData.cast());
    }
    result
}

#[cfg(test)]
mod tests;
