use std::{
    borrow::Cow,
    fs::{self, File},
    io::{self, BufRead, BufReader, Read, Write},
    path::{Path, PathBuf},
};

use base64::{Engine, engine::general_purpose::STANDARD};
use filo_protocol::events::FileChange;
use serde::Deserialize;
use serde_json::json;
use similar::{ChangeTag, TextDiff};
use tokio::sync::watch;

use super::{
    Output, abort,
    output::{MAX_BYTES, MAX_LINES},
};

#[derive(Deserialize)]
pub(super) struct ReadArgs {
    offset: Option<usize>,
    limit: Option<usize>,
}

#[derive(Deserialize)]
pub(super) struct WriteArgs {
    content: String,
}

#[derive(Deserialize)]
pub(super) struct EditArgs {
    path: String,
    edits: Vec<Replacement>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Replacement {
    old_text: String,
    new_text: String,
}

pub(super) fn resolve(cwd: &Path, provided: &str) -> io::Result<PathBuf> {
    let path = cwd.join(provided);
    match fs::canonicalize(&path) {
        Ok(path) => Ok(path),
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            let mut missing = Vec::new();
            let mut current = path.as_path();
            let mut existing = loop {
                match fs::canonicalize(current) {
                    Ok(path) => break path,
                    Err(error) if error.kind() == io::ErrorKind::NotFound => {
                        let Some(name) = current.file_name().or_else(|| {
                            current
                                .ends_with("..")
                                .then_some(std::ffi::OsStr::new(".."))
                        }) else {
                            return Err(error);
                        };
                        if current.is_symlink() {
                            return Err(io::Error::new(
                                io::ErrorKind::NotFound,
                                "Target is a dangling symbolic link",
                            ));
                        }
                        missing.push(name);
                        current = current.parent().ok_or(error)?;
                    }
                    Err(error) => return Err(error),
                }
            };
            for name in missing.into_iter().rev() {
                if name == ".." {
                    existing.pop();
                } else {
                    existing.push(name);
                }
            }
            Ok(existing)
        }
        Err(error) => Err(error),
    }
}

fn open_file(path: &Path) -> io::Result<File> {
    if !fs::metadata(path)?.is_file() {
        return Err(io::Error::other("Expected a regular file"));
    }
    File::open(path)
}

pub(super) fn read(
    path: &Path,
    args: ReadArgs,
    cancel: &watch::Receiver<bool>,
) -> io::Result<Output> {
    let mut reader = BufReader::new(open_file(path)?);
    let stamp = reader
        .get_ref()
        .metadata()
        .ok()
        .map(|meta| super::reuse::Stamp::from(&meta));
    if let Some(mime_type) = image_type(reader.fill_buf()?) {
        let mut bytes = Vec::new();
        const MAX_IMAGE_BYTES: u64 = 20 * 1024 * 1024;
        reader.take(MAX_IMAGE_BYTES + 1).read_to_end(&mut bytes)?;
        if bytes.len() as u64 > MAX_IMAGE_BYTES {
            return Err(io::Error::other("Image exceeds 20 MiB"));
        }
        let mut output = Output::text(format!("Image read: {}", path.display()));
        output.extra.push(json!({
            "type": "image",
            "mimeType": mime_type,
            "data": STANDARD.encode(bytes),
        }));
        return Ok(output);
    }

    let offset = args.offset.unwrap_or(1);
    let limit = args.limit.unwrap_or(MAX_LINES).min(MAX_LINES);
    if offset == 0 || limit == 0 {
        return Err(io::Error::other("offset and limit must be positive"));
    }
    for _ in 1..offset {
        abort::check(cancel)?;
        if reader.skip_until(b'\n')? == 0 {
            return Err(io::Error::other("offset is past the end of the file"));
        }
    }
    let mut bytes = Vec::new();
    let mut shown = 0;
    while shown < limit && bytes.len() < MAX_BYTES {
        abort::check(cancel)?;
        let left = MAX_BYTES - bytes.len();
        let mut line = Vec::new();
        if (&mut reader)
            .take(left as u64 + 1)
            .read_until(b'\n', &mut line)?
            == 0
        {
            break;
        }
        if line.len() > left {
            if shown == 0 {
                let mut output = Output::text(String::from_utf8_lossy(&line[..left]).into_owned());
                output
                    .text
                    .push_str("\n[Line truncated at 50 KiB. Use offset to read subsequent lines.]");
                output.details = json!({"truncated":true, "nextOffset":offset + 1});
                return Ok(output);
            }
            let next = offset + shown;
            let mut output = Output::text(String::from_utf8_lossy(&bytes).into_owned());
            output
                .text
                .push_str(&format!("\n[Continue with offset {next}.]"));
            output.details = json!({"truncated":true, "nextOffset":next});
            return Ok(output);
        }
        bytes.extend(line);
        shown += 1;
    }
    let text = String::from_utf8(bytes).map_err(|_| io::Error::other("File is not UTF-8 text"))?;
    let mut output = Output::text(text);
    if !reader.fill_buf()?.is_empty() {
        let next = offset + shown;
        output
            .text
            .push_str(&format!("\n[Continue with offset {next}.]"));
        output.details = json!({"truncated":true, "nextOffset":next});
        if args.limit == Some(shown) {
            output.details["filoRangeComplete"] = json!(true);
        }
    } else if offset == 1 && !output.text.contains('\0') {
        output.stamp = stamp;
    }
    Ok(output)
}

fn image_type(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some("image/png")
    } else if bytes.starts_with(b"\xff\xd8\xff") {
        Some("image/jpeg")
    } else if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        Some("image/gif")
    } else if bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP") {
        Some("image/webp")
    } else {
        None
    }
}

pub(super) fn write(
    path: &Path,
    args: WriteArgs,
    cancel: &watch::Receiver<bool>,
) -> io::Result<Output> {
    let old = match open_file(path) {
        Ok(mut file) => {
            let mut bytes = Vec::new();
            file.read_to_end(&mut bytes)?;
            bytes
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => Vec::new(),
        Err(error) => return Err(error),
    };
    save(path, &old, &args.content, None, cancel)
}

pub(super) fn edit(
    path: &Path,
    args: EditArgs,
    cancel: &watch::Receiver<bool>,
) -> io::Result<Output> {
    let mut source = String::new();
    open_file(path)?.read_to_string(&mut source)?;
    let new = apply_edits(&source, &args.edits)?;
    save(path, source.as_bytes(), &new, Some(&args), cancel)
}

// Model arguments normally use LF even for a file opened on Windows. Match in
// one coordinate space, then copy untouched byte ranges from the original.
fn normalize_lines(text: &str) -> Cow<'_, str> {
    if text.contains('\r') {
        Cow::Owned(text.replace("\r\n", "\n").replace('\r', "\n"))
    } else {
        Cow::Borrowed(text)
    }
}

fn local_ending(text: &str, offset: usize) -> &'static str {
    match text[offset..]
        .find('\n')
        .map(|i| offset + i)
        .or_else(|| text[..offset].rfind('\n'))
    {
        Some(i) if text[..i].ends_with('\r') => "\r\n",
        None if text.contains('\r') => "\r",
        _ => "\n",
    }
}

fn append_part(output: &mut String, part: &str) {
    // Joining a bare CR and an LF must not collapse two separate line breaks.
    if output.ends_with('\r') && part.starts_with('\n') {
        output.push('\n');
    }
    output.push_str(part);
}

fn apply_edits(original: &str, replacements: &[Replacement]) -> io::Result<String> {
    if replacements.is_empty() {
        return Err(io::Error::other(
            "edits must contain at least one replacement",
        ));
    }
    let raw = original.strip_prefix('\u{feff}').unwrap_or(original);
    let source = normalize_lines(raw);
    let mut edits = Vec::with_capacity(replacements.len());
    for (index, replacement) in replacements.iter().enumerate() {
        let needle = normalize_lines(&replacement.old_text);
        if needle.is_empty() {
            return Err(io::Error::other("oldText must be nonempty"));
        }
        let start = source.find(needle.as_ref()).ok_or_else(|| {
            io::Error::other(format!("Edit {}: oldText was not found", index + 1))
        })?;
        let next_char = source[start..].chars().next().unwrap().len_utf8();
        if source[start + next_char..].contains(needle.as_ref()) {
            return Err(io::Error::other(format!(
                "Edit {}: oldText matches more than once; include more context",
                index + 1
            )));
        }
        edits.push((
            start,
            start + needle.len(),
            normalize_lines(&replacement.new_text),
        ));
    }
    edits.sort_unstable_by_key(|edit| edit.0);
    if edits.windows(2).any(|pair| pair[0].1 > pair[1].0) {
        return Err(io::Error::other("Edits overlap in the original file"));
    }

    // Each CRLF before a normalized byte offset adds one byte. Both edit
    // boundaries and the CRLF iterator advance monotonically.
    let has_cr = raw.contains('\r');
    let mut pairs = raw.match_indices("\r\n").peekable();
    let mut extra = 0;
    let mut physical = |index: usize| {
        while pairs.peek().is_some_and(|(at, _)| *at < index + extra) {
            pairs.next();
            extra += 1;
        }
        index + extra
    };
    let mut text = String::with_capacity(original.len());
    text.push_str(&original[..original.len() - raw.len()]);
    let mut previous = 0;
    for (start, end, value) in edits {
        let start = physical(start);
        append_part(&mut text, &raw[previous..start]);
        if has_cr && value.contains('\n') {
            append_part(&mut text, &value.replace('\n', local_ending(raw, start)));
        } else {
            append_part(&mut text, &value);
        }
        previous = physical(end);
    }
    append_part(&mut text, &raw[previous..]);
    if normalize_lines(text.strip_prefix('\u{feff}').unwrap_or(&text)) == source {
        return Err(io::Error::other("Edits made no changes"));
    }
    Ok(text)
}

fn save(
    path: &Path,
    old: &[u8],
    new: &str,
    edit: Option<&EditArgs>,
    cancel: &watch::Receiver<bool>,
) -> io::Result<Output> {
    let edit_label = edit.map(|args| args.path.as_str());
    let parent = path
        .parent()
        .ok_or_else(|| io::Error::other("File must have a parent directory"))?;
    abort::check(cancel)?;
    if edit_label.is_none() {
        fs::create_dir_all(parent)?;
    }
    let mut pending = tempfile::NamedTempFile::new_in(parent)?;
    if let Ok(metadata) = fs::metadata(path) {
        pending.as_file().set_permissions(metadata.permissions())?;
    }
    pending.write_all(new.as_bytes())?;
    let old_text = String::from_utf8_lossy(old);
    let (before, after) = if edit_label.is_some() {
        (
            normalize_lines(old_text.strip_prefix('\u{feff}').unwrap_or(&old_text)),
            normalize_lines(new.strip_prefix('\u{feff}').unwrap_or(new)),
        )
    } else {
        (old_text, Cow::Borrowed(new))
    };
    let diff = TextDiff::configure()
        .timeout(std::time::Duration::from_secs(1))
        .diff_lines(before.as_ref(), after.as_ref());
    let mut change = FileChange {
        path: path.display().to_string(),
        add: 0,
        del: 0,
    };
    let mut first_line = 1;
    for change_line in diff.iter_all_changes() {
        match change_line.tag() {
            ChangeTag::Insert => change.add += 1,
            ChangeTag::Delete => change.del += 1,
            ChangeTag::Equal if change.add == 0 && change.del == 0 => first_line += 1,
            ChangeTag::Equal => (),
        }
    }
    let mut details = json!({});
    if let Some(label) = edit_label {
        let label = label.replace('\r', "\\r").replace('\n', "\\n");
        let patch = diff
            .unified_diff()
            .context_radius(4)
            .header(&label, &label)
            .to_string();
        details = json!({"patch": patch, "firstChangedLine": first_line});
    }
    if edit_label.is_some() && fs::read(path)? != old {
        return Err(io::Error::other(
            "File changed since it was read; retry with current contents",
        ));
    }
    abort::check(cancel)?;
    let saved = pending.persist(path)?;
    let mut output = Output::text(format!(
        "Updated {} (+{} -{})",
        path.display(),
        change.add,
        change.del
    ));
    output.details = details;
    output.change = Some(change);
    output.written = Some(super::feedback::digest((path, new)));
    // A successful full replacement already supplies its own text. For a
    // short value, keep the explicit confirmation in the next model input.
    const INLINE_CONFIRMATION: usize = 64;
    let supplied = edit.is_none_or(|args| {
        matches!(args.edits.as_slice(), [only] if new == only.new_text
            || new.strip_suffix('\n') == Some(only.new_text.as_str()))
    });
    if supplied
        && new.len() > INLINE_CONFIRMATION
        && new.len() <= MAX_BYTES
        && !new.contains('\0')
        && let Ok(meta) = saved.metadata()
    {
        output.saved = Some((super::reuse::Stamp::from(&meta), new.to_owned()));
    }
    Ok(output)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn replacement(old_text: &str, new_text: &str) -> Replacement {
        Replacement {
            old_text: old_text.into(),
            new_text: new_text.into(),
        }
    }

    #[test]
    fn edits_use_the_original_and_reject_ambiguous_and_overlapping_matches() {
        assert_eq!(
            apply_edits(
                "ab / cd",
                &[replacement("cd", "ab"), replacement("ab", "xyz")]
            )
            .unwrap(),
            "xyz / ab"
        );
        assert!(apply_edits("aaa", &[replacement("aa", "b")]).is_err());
        assert!(apply_edits("abc", &[replacement("ab", "x"), replacement("bc", "y")]).is_err());
        assert!(
            apply_edits(
                "abc",
                &[replacement("abc", "x"), replacement("no match", "y")]
            )
            .is_err()
        );
    }

    #[test]
    fn edit_result_has_a_patch_with_context_but_write_keeps_its_content_preview() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("demo.md");
        let (_sender, cancel) = watch::channel(false);
        let content = "a\nb\nc\nd\ne\nbefore\nend\n".to_owned();
        let written = write(&file, WriteArgs { content }, &cancel).unwrap();
        assert!(written.details.get("patch").is_none());
        let args = serde_json::from_value(json!({
            "path":"demo.md", "edits":[{"oldText":"before","newText":"中\n文"}]
        }))
        .unwrap();
        let edited = edit(&file, args, &cancel).unwrap();
        let patch = edited.details["patch"].as_str().expect("unified patch");
        assert!(
            patch.starts_with("--- demo.md\n+++ demo.md\n@@ -2,6 +2,7 @@\n b\n"),
            "{patch}"
        );
        assert!(patch.contains("\n-before\n+中\n+文\n end\n"));
        assert_eq!(edited.details["firstChangedLine"], 6);
        let change = edited.change.unwrap();
        assert_eq!((change.add, change.del), (2, 1));
        assert!(!edited.text.contains("before"));
    }

    #[test]
    fn edit_matches_normalized_lines_and_preserves_bom_and_local_endings() {
        let raw = "\u{feff}甲\r\n乙\r\nkeep\nother\nlast";
        let result = apply_edits(
            raw,
            &[
                replacement("other\nlast", "new\r\nlast"),
                replacement("甲\n乙", "一\n二\n三"),
            ],
        )
        .unwrap();
        assert_eq!(result, "\u{feff}一\r\n二\r\n三\r\nkeep\nnew\nlast");
        assert_eq!(
            apply_edits("a\r\nb", &[replacement("b", "c\nd")]).unwrap(),
            "a\r\nc\r\nd"
        );
        assert_eq!(
            apply_edits("a\rb\rc", &[replacement("b", "d\ne")]).unwrap(),
            "a\rd\re\rc"
        );
        assert_eq!(
            apply_edits("a\rb\nc", &[replacement("b", "")]).unwrap(),
            "a\r\n\nc"
        );
        assert!(apply_edits("a\r\nb\na\nb", &[replacement("a\nb", "x")]).is_err());
        assert!(apply_edits("no change", &[replacement("change", "change")]).is_err());
    }

    #[test]
    fn read_rechecks_an_open_file_even_with_the_same_length_and_mtime() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("sample");
        let replaced = dir.path().join("incoming");
        fs::write(&file, "before").unwrap();
        let (_sender, cancel) = watch::channel(false);
        let args = || ReadArgs {
            offset: None,
            limit: None,
        };
        let original = read(&file, args(), &cancel).unwrap();
        assert_eq!(original.text, "before");
        let modified = fs::metadata(&file).unwrap().modified().unwrap();
        fs::write(&replaced, "after!").unwrap();
        File::options()
            .write(true)
            .open(&replaced)
            .unwrap()
            .set_modified(modified)
            .unwrap();
        fs::rename(&replaced, &file).unwrap();
        let latest = read(&file, args(), &cancel).unwrap();
        assert_eq!(latest.text, "after!");
        assert!(latest.details.get("filoReused").is_none());
        fs::remove_file(&file).unwrap();
        assert!(read(&file, args(), &cancel).is_err());
    }

    #[test]
    fn reads_a_page_and_reports_where_to_continue() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("sample");
        fs::write(&file, "alpha\nbeta\ngamma\n").unwrap();
        let (_sender, cancel) = watch::channel(false);
        let output = read(
            &file,
            ReadArgs {
                offset: Some(2),
                limit: Some(1),
            },
            &cancel,
        )
        .unwrap();
        assert!(output.text.starts_with("beta\n"));
        assert!(output.stamp.is_none());
        assert_eq!(output.details["nextOffset"], 3);
    }
}
