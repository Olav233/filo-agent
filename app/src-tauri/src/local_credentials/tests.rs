use super::*;

#[test]
fn credential_files_are_scoped_to_the_application_purpose_and_reference() -> io::Result<()> {
    let root = tempfile::tempdir()?;
    let first = Entry::at(root.path(), Purpose::Model, "test-Ref_2")?;
    let second = Entry::at(root.path(), Purpose::Model, "test-ref_2")?;
    let search = Entry::at(root.path(), Purpose::Search, "test-Ref_2")?;
    let plan = Entry::at(root.path(), Purpose::ChatGpt, "test-Ref_2")?;
    let mcp = Entry::at(root.path(), Purpose::Mcp, "test-Ref_2")?;
    assert!(first.read_record()?.is_none());
    assert_eq!(first.path.parent(), Some(root.path()));
    assert_ne!(
        first.path.to_string_lossy().to_lowercase(),
        second.path.to_string_lossy().to_lowercase()
    );
    for other in [search, plan, mcp] {
        assert_ne!(first.path, other.path);
        assert_ne!(first.binding, other.binding);
    }
    for bad in [
        "",
        "..",
        "../file",
        "/tmp/file",
        "C:\\file",
        "alternate:stream",
        &"a".repeat(1024),
    ] {
        assert!(Entry::at(root.path(), Purpose::ChatGpt, bad).is_err());
    }
    Ok(())
}

#[test]
fn rotation_is_atomic_and_invalid_buffers_leave_the_prior_record_intact() -> io::Result<()> {
    let root = tempfile::tempdir()?;
    let entry = Entry::at(root.path(), Purpose::Mcp, "test")?;
    entry.save_record(&[1; 8192])?;
    for invalid in [vec![], vec![4; MAX_BLOB + 1]] {
        assert!(entry.save_record(&invalid).is_err());
    }
    assert_eq!(entry.read_record()?, Some(vec![1; 8192]));
    entry.save_record(&[2; 16384])?;
    assert_eq!(entry.read_record()?, Some(vec![2; 16384]));
    assert_eq!(root.path().read_dir()?.count(), 1);
    entry.remove()?;
    entry.remove()?;
    assert_eq!(entry.read_record()?, None);
    Ok(())
}

#[test]
#[cfg(unix)]
fn links_never_redirect_a_record_to_another_file() -> io::Result<()> {
    let root = tempfile::tempdir()?;
    let entry = Entry::at(root.path(), Purpose::Model, "mock")?;
    let other = root.path().join("other");
    fs::write(&other, b"preserve")?;
    std::os::unix::fs::symlink(&other, &entry.path)?;
    assert!(entry.read_record().is_err());
    assert!(entry.save_record(b"other value").is_err());
    assert!(entry.remove().is_err());
    assert_eq!(fs::read(other)?, b"preserve");
    Ok(())
}

#[test]
#[cfg(windows)]
fn dpapi_roundtrip_rejects_swapped_and_corrupted_records() -> io::Result<()> {
    let root = tempfile::tempdir()?;
    let entry = Entry::at(root.path(), Purpose::Model, "one")?;
    let other = Entry::at(root.path(), Purpose::Model, "two")?;
    let plain = b"synthetic-device-data".repeat(1024);
    entry.store(&plain)?;
    let mut blob = entry.read_record()?.unwrap();
    assert!(!blob.windows(24).any(|b| b == &plain[..24]));
    assert!(entry.load()?.as_deref() == Some(&plain[..]));
    other.save_record(&blob)?;
    assert!(other.load().is_err());
    blob.truncate(blob.len() / 2);
    entry.save_record(&blob)?;
    assert!(entry.load().is_err());
    Ok(())
}

#[test]
#[cfg(target_os = "macos")]
fn mac_records_are_owner_only_and_survive_reopen_without_a_keychain() -> io::Result<()> {
    use std::os::unix::fs::{MetadataExt, PermissionsExt};
    let data = tempfile::tempdir()?;
    let root = directory(data.path())?;
    assert_eq!(root.metadata()?.mode() & 0o777, 0o700);
    for purpose in [
        Purpose::Model,
        Purpose::Search,
        Purpose::Mcp,
        Purpose::ChatGpt,
    ] {
        let entry = Entry::at(&root, purpose, "fixture")?;
        let sample = b"local-test-pattern".repeat(412);
        entry.store(&sample)?;
        assert_eq!(entry.path.metadata()?.mode() & 0o777, 0o600);
        assert!(fs::read(&entry.path)? == sample);
        let reopened = Entry::at(&directory(data.path())?, purpose, "fixture")?;
        assert!(reopened.load()?.as_deref() == Some(sample.as_slice()));
        reopened.store(b"next sample")?;
        assert_eq!(entry.path.metadata()?.mode() & 0o777, 0o600);
        fs::set_permissions(&entry.path, fs::Permissions::from_mode(0o644))?;
        assert!(entry.load().is_err());
        fs::set_permissions(&entry.path, fs::Permissions::from_mode(0o600))?;
        let alias = root.join("alias");
        fs::hard_link(&entry.path, &alias)?;
        assert!(entry.load().is_err());
        fs::remove_file(alias)?;
        entry.remove()?;
        assert!(entry.load()?.is_none());
    }
    Ok(())
}

#[test]
#[cfg(target_os = "macos")]
fn credential_directory_cannot_be_redirected() -> io::Result<()> {
    let data = tempfile::tempdir()?;
    let external = tempfile::tempdir()?;
    std::os::unix::fs::symlink(external.path(), data.path().join("credentials"))?;
    assert!(directory(data.path()).is_err());
    assert_eq!(external.path().read_dir()?.count(), 0);
    Ok(())
}
