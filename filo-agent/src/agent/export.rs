//! Export only display fields. Journal records can also contain private model state.
use std::{fmt::Write, io};

use filo_protocol::requests::{ExportFormat, ExportLocale};
use filo_session::{Journal, index::content_text};
use serde_json::Value;

use super::conversation::shell_text;

#[cfg(filo_desktop_viewer)]
mod desktop_viewer {
    include!("desktop_viewer.rs");
}

pub(super) fn render(
    journal: &Journal,
    format: ExportFormat,
    locale: ExportLocale,
) -> io::Result<String> {
    let lang = Language(locale);
    let name = journal
        .name()
        .unwrap_or(lang.pick("Filo Agent 会话", "Filo conversation"));
    match format {
        ExportFormat::Markdown => Ok(markdown(journal, name, &lang)),
        #[cfg(filo_desktop_viewer)]
        ExportFormat::Html => Ok(desktop_viewer::html(journal, name, &lang)),
        #[cfg(not(filo_desktop_viewer))]
        ExportFormat::Html => Err(io::Error::new(
            io::ErrorKind::Unsupported,
            "HTML export requires the desktop viewer; use markdown",
        )),
    }
}

struct Language(ExportLocale);

impl Language {
    fn pick<'a>(&self, zh: &'a str, en: &'a str) -> &'a str {
        match self.0 {
            ExportLocale::Zh => zh,
            ExportLocale::En => en,
        }
    }

    fn failed(&self, m: &Value) -> String {
        format!(
            "{}{}",
            self.pick("请求失败：", "Request failed: "),
            text(&m["errorMessage"])
        )
    }
}

fn text(value: &Value) -> &str {
    value.as_str().unwrap_or_default()
}

fn blocks(message: &Value) -> &[Value] {
    message["content"].as_array().map_or(&[], Vec::as_slice)
}

fn preview(call: &Value) -> String {
    ["command", "path", "pattern"]
        .into_iter()
        .map(|key| text(&call["arguments"][key]))
        .find(|s| !s.is_empty())
        .unwrap_or_default()
        .split(['\n', '\r'])
        .next()
        .unwrap_or_default()
        .chars()
        .take(160)
        .collect()
}

fn fence(s: &str, min: usize) -> String {
    let longest = s
        .as_bytes()
        .split(|byte| *byte != b'`')
        .map(<[u8]>::len)
        .max()
        .unwrap_or(0);
    "`".repeat(min.max(longest + 1))
}

fn inline(s: &str) -> String {
    let ticks = fence(s, 1);
    let pad = if s.starts_with('`') || s.ends_with('`') {
        " "
    } else {
        ""
    };
    format!("{ticks}{pad}{s}{pad}{ticks}")
}

fn markdown(journal: &Journal, name: &str, lang: &Language) -> String {
    let mut out = format!("# {name}\n\n");
    for entry in journal.active_path() {
        if entry["type"] == "compaction" {
            writeln!(
                out,
                "---\n\n*{}*\n",
                lang.pick("上下文已压缩", "Context compacted")
            )
            .unwrap();
            continue;
        }
        if entry["type"] != "message" {
            continue;
        }
        let m = &entry["message"];
        match text(&m["role"]) {
            "user" => {
                let body = content_text(&m["content"]);
                let body = if body.trim().is_empty() {
                    lang.pick("（图片）", "(image)")
                } else {
                    body.trim()
                };
                writeln!(out, "## {}\n\n{body}\n", lang.pick("用户", "User")).unwrap();
            }
            "assistant" => {
                let mut parts = Vec::new();
                if let Some(s) = m["content"]
                    .as_str()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    parts.push(s.to_owned());
                }
                for b in blocks(m) {
                    match text(&b["type"]) {
                        "text" if !text(&b["text"]).trim().is_empty() => {
                            parts.push(text(&b["text"]).trim().to_owned())
                        }
                        "toolCall" => {
                            let mut line = format!(
                                "> {} {}",
                                lang.pick("工具", "Tool"),
                                inline(text(&b["name"]))
                            );
                            let detail = preview(b);
                            if !detail.is_empty() {
                                write!(line, " · {}", inline(&detail)).unwrap();
                            }
                            parts.push(line);
                        }
                        _ => {}
                    }
                }
                if m["stopReason"] == "error" {
                    parts.push(format!("> {}", lang.failed(m)));
                }
                if !parts.is_empty() {
                    writeln!(out, "## Filo Agent\n\n{}\n", parts.join("\n\n")).unwrap();
                }
            }
            "bashExecution" => {
                let shell = shell_text(m);
                let ticks = fence(&shell, 3);
                writeln!(out, "{ticks}console\n{}\n{ticks}\n", shell.trim_end()).unwrap();
            }
            _ => {}
        }
    }
    out
}
