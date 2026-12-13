use std::{
    io::{self, Read, Seek, SeekFrom, Write},
    path::Path,
};

use serde_json::{Value, json};
use tempfile::NamedTempFile;

pub const MAX_BYTES: usize = 50 * 1024;
pub const MAX_LINES: usize = 2000;

pub(super) struct Spool {
    file: NamedTempFile,
    bytes: u64,
    lines: usize,
    last: Option<u8>,
}

impl Spool {
    pub(super) fn new(dir: &Path) -> io::Result<Self> {
        Ok(Self {
            file: tempfile::Builder::new()
                .prefix("output-")
                .tempfile_in(dir)?,
            bytes: 0,
            lines: 0,
            last: None,
        })
    }

    pub(super) fn append(&mut self, bytes: &[u8]) -> io::Result<()> {
        self.file.write_all(bytes)?;
        self.bytes += bytes.len() as u64;
        self.lines = self
            .lines
            .saturating_add(bytes.iter().filter(|byte| **byte == b'\n').count());
        if let Some(last) = bytes.last() {
            self.last = Some(*last);
        }
        Ok(())
    }

    pub(super) fn finish(mut self) -> io::Result<(String, Value)> {
        let lines = self.lines + usize::from(self.last.is_some_and(|last| last != b'\n'));
        let truncated = self.bytes > MAX_BYTES as u64 || lines > MAX_LINES;
        let reader = self.file.as_file_mut();
        reader.rewind()?;
        if !truncated {
            let mut bytes = Vec::new();
            reader.read_to_end(&mut bytes)?;
            let text = String::from_utf8_lossy(&bytes);
            if text.len() <= MAX_BYTES {
                return Ok((text.into_owned(), json!({"truncated": false})));
            }
            reader.rewind()?;
        }

        let mut head = Vec::new();
        let mut tail = Vec::new();
        let budget = (MAX_BYTES / 2 - 4096) as u64;
        (&mut *reader).take(budget).read_to_end(&mut head)?;
        reader.seek(SeekFrom::Start(self.bytes.saturating_sub(budget)))?;
        reader.read_to_end(&mut tail)?;
        let head_text = String::from_utf8_lossy(&head);
        let tail_text = String::from_utf8_lossy(&tail);
        let head = limited_text(&head_text, false);
        let tail = limited_text(&tail_text, true);

        let (_, path) = self.file.keep()?;
        let note = format!(
            "… Output truncated ({lines} lines, {} bytes). Full output: {} …",
            self.bytes,
            path.display()
        );
        let text = format!("{head}\n{note}\n{tail}");
        Ok((
            text,
            json!({
                "truncated": true,
                "fullOutputPath": path,
                "lines": lines,
                "bytes": self.bytes,
            }),
        ))
    }
}

fn limited_text(text: &str, tail: bool) -> &str {
    let byte_budget = MAX_BYTES / 2 - 4096;
    let line_budget = MAX_LINES / 2 - 1;
    if tail {
        let lower_line = text
            .strip_suffix('\n')
            .unwrap_or(text)
            .rmatch_indices('\n')
            .nth(line_budget - 1)
            .map_or(0, |(index, _)| index + 1);
        let lower_byte = text.ceil_char_boundary(text.len().saturating_sub(byte_budget));
        &text[lower_line.max(lower_byte)..]
    } else {
        let upper_line = text
            .match_indices('\n')
            .nth(line_budget - 1)
            .map_or(text.len(), |(index, _)| index + 1);
        &text[..upper_line.min(text.floor_char_boundary(byte_budget))]
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn large_output_keeps_both_ends_and_the_exact_full_file() {
        let dir = tempfile::tempdir().unwrap();
        let full = format!("first\n{}\nlast", "内容\n".repeat(MAX_LINES));
        let mut spool = Spool::new(dir.path()).unwrap();
        spool.append(full.as_bytes()).unwrap();
        let (excerpt, details) = spool.finish().unwrap();
        assert!(excerpt.starts_with("first\n"));
        assert!(excerpt.ends_with("last"));
        assert!(excerpt.lines().count() <= MAX_LINES);
        assert_eq!(
            std::fs::read_to_string(details["fullOutputPath"].as_str().unwrap()).unwrap(),
            full
        );
    }
}
