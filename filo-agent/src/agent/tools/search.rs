use std::{io, path::Path};

use globset::{GlobBuilder, GlobMatcher};
use grep_regex::RegexMatcherBuilder;
use grep_searcher::{BinaryDetection, Searcher, SearcherBuilder, Sink, SinkContext, SinkMatch};
use ignore::{Walk, WalkBuilder};
use serde::Deserialize;
use tokio::sync::watch;

use super::{
    Output, abort,
    output::{MAX_LINES, Spool},
};

pub(super) const FIND_LIMIT: usize = 1000;
pub(super) const LIST_LIMIT: usize = 500;
pub(super) const GREP_LIMIT: usize = 100;

#[derive(Deserialize)]
pub(super) struct FindArgs {
    pattern: String,
    limit: Option<usize>,
}

#[derive(Deserialize)]
pub(super) struct ListArgs {
    limit: Option<usize>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct GrepArgs {
    pattern: String,
    glob: Option<String>,
    #[serde(default)]
    ignore_case: bool,
    #[serde(default)]
    literal: bool,
    context: Option<usize>,
    limit: Option<usize>,
}

fn walk(root: &Path, depth: Option<usize>) -> Walk {
    WalkBuilder::new(root)
        .hidden(false)
        .require_git(false)
        .max_depth(depth)
        .sort_by_file_name(|left, right| left.cmp(right))
        .filter_entry(|entry| entry.depth() == 0 || entry.file_name() != ".git")
        .build()
}

struct Filter {
    matcher: GlobMatcher,
    basename: bool,
}

impl Filter {
    fn new(pattern: &str) -> io::Result<Self> {
        let matcher = GlobBuilder::new(pattern)
            .literal_separator(true)
            .build()
            .map_err(io::Error::other)?
            .compile_matcher();
        Ok(Self {
            matcher,
            basename: !pattern.contains('/'),
        })
    }

    fn matches(&self, path: &Path) -> bool {
        let subject = if self.basename {
            path.file_name().map(Path::new).unwrap_or(path)
        } else {
            path
        };
        self.matcher.is_match(subject)
    }
}

fn limit(value: Option<usize>, default: usize) -> io::Result<usize> {
    let limit = value.unwrap_or(default);
    if limit == 0 {
        return Err(io::Error::other("limit must be positive"));
    }
    Ok(limit)
}

pub(super) fn find(
    root: &Path,
    args: FindArgs,
    scratch: &Path,
    cancel: &watch::Receiver<bool>,
) -> io::Result<Output> {
    let filter = Filter::new(&args.pattern)?;
    list_paths(
        root,
        None,
        limit(args.limit, FIND_LIMIT)?,
        scratch,
        cancel,
        Some(&filter),
    )
}

pub(super) fn list(
    root: &Path,
    args: ListArgs,
    scratch: &Path,
    cancel: &watch::Receiver<bool>,
) -> io::Result<Output> {
    list_paths(
        root,
        Some(1),
        limit(args.limit, LIST_LIMIT)?,
        scratch,
        cancel,
        None,
    )
}

fn list_paths(
    root: &Path,
    depth: Option<usize>,
    limit: usize,
    scratch: &Path,
    cancel: &watch::Receiver<bool>,
    filter: Option<&Filter>,
) -> io::Result<Output> {
    if !root.is_dir() {
        return Err(io::Error::other("Expected a directory"));
    }
    let mut out = Spool::new(scratch)?;
    let mut entries = 0;
    let mut limited = false;
    for entry in walk(root, depth).skip(1) {
        abort::check(cancel)?;
        let entry = entry.map_err(io::Error::other)?;
        let relative = entry.path().strip_prefix(root).unwrap_or(entry.path());
        if filter.is_some_and(|filter| !filter.matches(relative)) {
            continue;
        }
        if entries == limit {
            limited = true;
            break;
        }
        let suffix = if entry.file_type().is_some_and(|kind| kind.is_dir()) {
            "/"
        } else {
            ""
        };
        out.append(
            format!(
                "{}{suffix}\n",
                relative
                    .to_string_lossy()
                    .replace(std::path::MAIN_SEPARATOR, "/")
            )
            .as_bytes(),
        )?;
        entries += 1;
    }
    finish(out, entries, limited)
}

pub(super) fn grep(
    root: &Path,
    args: GrepArgs,
    scratch: &Path,
    cancel: &watch::Receiver<bool>,
) -> io::Result<Output> {
    let matcher = RegexMatcherBuilder::new()
        .case_insensitive(args.ignore_case)
        .fixed_strings(args.literal)
        .build(&args.pattern)
        .map_err(io::Error::other)?;
    let filter = args.glob.as_deref().map(Filter::new).transpose()?;
    let context = args.context.unwrap_or(0).min(MAX_LINES);
    let mut searcher = SearcherBuilder::new()
        .before_context(context)
        .after_context(context)
        .line_number(true)
        .binary_detection(BinaryDetection::quit(0))
        .build();
    let mut out = Spool::new(scratch)?;
    let mut remaining = limit(args.limit, GREP_LIMIT)?;
    let original = remaining;
    let mut limited = false;
    for entry in walk(root, None) {
        abort::check(cancel)?;
        let entry = entry.map_err(io::Error::other)?;
        if !entry.file_type().is_some_and(|kind| kind.is_file()) {
            continue;
        }
        let relative = entry
            .path()
            .strip_prefix(root)
            .ok()
            .filter(|path| !path.as_os_str().is_empty())
            .or_else(|| entry.path().file_name().map(Path::new))
            .unwrap_or(entry.path());
        if filter
            .as_ref()
            .is_some_and(|filter| !filter.matches(relative))
        {
            continue;
        }
        if remaining == 0 {
            limited = true;
            break;
        }
        let mut sink = Matches {
            label: relative
                .to_string_lossy()
                .replace(std::path::MAIN_SEPARATOR, "/")
                .to_string(),
            remaining: &mut remaining,
            output: &mut out,
            cancel,
            limited: false,
        };
        searcher.search_path(&matcher, entry.path(), &mut sink)?;
        if sink.limited {
            limited = true;
            break;
        }
    }
    finish(out, original - remaining, limited)
}

fn finish(out: Spool, entries: usize, limited: bool) -> io::Result<Output> {
    let (text, mut details) = out.finish()?;
    details["resultLimitReached"] = limited.into();
    Ok(Output::with_details(
        if entries == 0 {
            "No results.".into()
        } else {
            text
        },
        details,
    ))
}

struct Matches<'a> {
    label: String,
    remaining: &'a mut usize,
    output: &'a mut Spool,
    cancel: &'a watch::Receiver<bool>,
    limited: bool,
}

impl Matches<'_> {
    fn line(&mut self, separator: char, number: Option<u64>, bytes: &[u8]) -> io::Result<()> {
        abort::check(self.cancel)?;
        self.output.append(
            format!(
                "{}{separator}{}{separator}",
                self.label,
                number.unwrap_or_default()
            )
            .as_bytes(),
        )?;
        self.output.append(bytes)?;
        if !bytes.ends_with(b"\n") {
            self.output.append(b"\n")?;
        }
        Ok(())
    }
}

impl Sink for Matches<'_> {
    type Error = io::Error;

    fn matched(&mut self, _: &Searcher, found: &SinkMatch<'_>) -> io::Result<bool> {
        if *self.remaining == 0 {
            self.limited = true;
            return Ok(false);
        }
        *self.remaining -= 1;
        self.line(':', found.line_number(), found.bytes())?;
        Ok(true)
    }

    fn context(&mut self, _: &Searcher, line: &SinkContext<'_>) -> io::Result<bool> {
        self.line('-', line.line_number(), line.bytes())?;
        Ok(true)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn find_and_list_respect_ignore_rules_in_a_non_git_directory() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let scratch = tempfile::tempdir().unwrap();
        fs::write(root.join(".gitignore"), "hidden.txt\n").unwrap();
        fs::write(root.join("hidden.txt"), "hidden match\n").unwrap();
        fs::create_dir(root.join("nested")).unwrap();
        fs::write(
            root.join("nested/visible.txt"),
            "before\nVisible match\nafter\n",
        )
        .unwrap();
        let (_sender, cancel) = watch::channel(false);
        let result = find(
            root,
            FindArgs {
                pattern: "*.txt".into(),
                limit: None,
            },
            scratch.path(),
            &cancel,
        )
        .unwrap();
        assert_eq!(result.text, "nested/visible.txt\n");
        let result = list(root, ListArgs { limit: None }, scratch.path(), &cancel).unwrap();
        assert_eq!(result.text, ".gitignore\nnested/\n");
        let result = grep(
            root,
            GrepArgs {
                pattern: "visible".into(),
                glob: None,
                ignore_case: true,
                literal: true,
                context: Some(1),
                limit: Some(1),
            },
            scratch.path(),
            &cancel,
        )
        .unwrap();
        assert_eq!(
            result.text,
            "nested/visible.txt-1-before\nnested/visible.txt:2:Visible match\nnested/visible.txt-3-after\n"
        );
    }
}
