//! Profile selection applies to the upgrade build only. No file from the old profile is copied.
use super::{Paths, Res, err};
use std::{
    fs,
    io::{ErrorKind, Write},
    path::{Path, PathBuf},
};

const SELECT: &str = "请选择要使用的浏览器配置。";
const CHANGED: &str = "浏览器配置已变更，请重新打开设置。";

fn real_directory(path: &Path) -> Res<bool> {
    match fs::symlink_metadata(path) {
        Ok(meta) => {
            #[cfg(windows)]
            {
                use std::os::windows::fs::MetadataExt;
                if meta.file_attributes()
                    & windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT
                    != 0
                {
                    return Err(CHANGED.into());
                }
            }
            if !meta.is_dir() {
                return Err(CHANGED.into());
            }
            Ok(true)
        }
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(false),
        Err(_) => Err(CHANGED.into()),
    }
}

fn existing_profile(path: &Path) -> Res<bool> {
    if !real_directory(path.parent().ok_or(CHANGED)?)? {
        return Ok(false);
    }
    real_directory(path)
}

impl Paths {
    fn saved_choice(&self) -> Res<Option<&'static str>> {
        if self.legacy_profile.is_none() || !real_directory(&self.config)? {
            return Ok(None);
        }
        let file = self.config.join("browser.profile");
        match fs::symlink_metadata(&file) {
            Err(e) if e.kind() == ErrorKind::NotFound => return Ok(None),
            Ok(m) if m.is_file() && m.len() <= 6 => {}
            _ => return Err(CHANGED.into()),
        }
        match fs::read(file).map_err(|_| CHANGED)?.as_slice() {
            b"fresh" => Ok(Some("fresh")),
            b"legacy" => Ok(Some("legacy")),
            _ => Err(CHANGED.into()),
        }
    }

    pub(super) fn profile_choice(&self) -> Res<&'static str> {
        if let Some(choice) = self.saved_choice()? {
            return Ok(choice);
        }
        if let Some(old) = &self.legacy_profile
            && !self.flag().exists()
            && !existing_profile(&self.data.join("profile"))?
            && existing_profile(old).unwrap_or(false)
        {
            return Ok("pending");
        }
        Ok("fresh")
    }

    pub(super) fn profile_path(&self) -> Res<PathBuf> {
        let path = match self.profile_choice()? {
            "fresh" => self.data.join("profile"),
            "legacy" => self.legacy_profile.clone().ok_or(CHANGED)?,
            _ => return Err(SELECT.into()),
        };
        // Recheck when opening and clearing, even if the selection predates a directory change.
        existing_profile(&path)?;
        Ok(path)
    }

    pub(super) fn select_profile(&self, requested: Option<&str>) -> Res<()> {
        let current = self.profile_choice()?;
        let choice = match (current, requested) {
            ("pending", Some(value @ ("fresh" | "legacy"))) => value,
            ("pending", _) => return Err(SELECT.into()),
            (_, Some(value)) if current != value => return Err(CHANGED.into()),
            _ => current,
        };
        if self.legacy_profile.is_none() {
            self.profile_path()?;
            return Ok(());
        }
        if let Some(saved) = self.saved_choice()? {
            if saved != choice {
                return Err(CHANGED.into());
            }
            self.profile_path()?;
            return Ok(());
        }
        fs::create_dir_all(&self.config).map_err(err)?;
        let mut staged = tempfile::NamedTempFile::new_in(&self.config).map_err(err)?;
        staged.write_all(choice.as_bytes()).map_err(err)?;
        staged.as_file().sync_all().map_err(err)?;
        staged
            .persist_noclobber(self.config.join("browser.profile"))
            .map_err(|_| CHANGED)?;
        self.profile_path()?;
        Ok(())
    }
}
