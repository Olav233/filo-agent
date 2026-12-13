//! Export only display fields. Journal records can also contain private model state.
use std::{collections::HashMap, fmt::Write, sync::LazyLock};

use base64::{Engine, engine::general_purpose::STANDARD};
use filo_protocol::requests::{ExportFormat, ExportLocale};
use filo_session::{Journal, index::content_text};
use serde_json::Value;

use super::conversation::{DisplayImages, shell_text};

pub(super) fn render(journal: &Journal, format: ExportFormat, locale: ExportLocale) -> String {
    let lang = Language(locale);
    let name = journal
        .name()
        .unwrap_or(lang.pick("Filo Agent 会话", "Filo conversation"));
    match format {
        ExportFormat::Markdown => markdown(journal, name, &lang),
        ExportFormat::Html => html(journal, name, &lang),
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

fn escape(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

// The viewer is built from the desktop's pinned Markdown and syntax packages.
// Base64 keeps the bundle out of HTML parsing, including any literal closing tags.
static VIEWER: LazyLock<String> =
    LazyLock::new(|| STANDARD.encode(include_bytes!("export-viewer.min.js")));

fn assistant_metrics(out: &mut String, m: &Value) {
    let model = text(&m["model"]);
    let provider = text(&m["provider"]);
    if !model.is_empty() {
        let label = if provider.is_empty() {
            model.to_owned()
        } else {
            format!("{provider}/{model}")
        };
        write!(out, r#" data-model="{}""#, escape(&label)).unwrap();
    }
    let usage = &m["usage"];
    for (attribute, field) in [
        ("input", "input"),
        ("output", "output"),
        ("read", "cacheRead"),
        ("write", "cacheWrite"),
    ] {
        if let Some(value) = usage[field].as_u64() {
            write!(out, r#" data-{attribute}="{value}""#).unwrap();
        }
    }
    let cost = &usage["cost"];
    if cost.is_object() {
        let total = cost["total"].as_f64().unwrap_or_else(|| {
            ["input", "output", "cacheRead", "cacheWrite"]
                .iter()
                .filter_map(|key| cost[key].as_f64())
                .sum()
        });
        if total.is_finite() {
            write!(out, r#" data-cost="{total}""#).unwrap();
        }
    }
}

fn tool_preview(out: &mut String, call: &Value, lang: &Language) {
    let name = text(&call["name"]);
    let args = &call["arguments"];
    let path = args["file_path"]
        .as_str()
        .unwrap_or_else(|| text(&args["path"]));
    let mut detail = match name {
        "read" | "write" | "edit" | "ls" => path
            .split(['\n', '\r'])
            .next()
            .unwrap_or_default()
            .to_owned(),
        "bash" => format!("$ {}", text(&args["command"])),
        _ => preview(call),
    };
    if name == "read" && (!args["offset"].is_null() || !args["limit"].is_null()) {
        let number = |v: &Value| v.as_u64().or_else(|| text(v).trim().parse::<u64>().ok());
        let start = number(&args["offset"]).unwrap_or(1);
        write!(detail, ":{start}").unwrap();
        if let Some(end) = number(&args["limit"])
            .and_then(|n| n.checked_sub(1))
            .and_then(|n| start.checked_add(n))
        {
            write!(detail, "-{end}").unwrap();
        }
    }
    if name == "ls"
        && let Some(n) = args["limit"].as_u64()
    {
        write!(detail, " · {} {n}", lang.pick("上限", "limit")).unwrap();
    }
    let extension = path
        .split(['\n', '\r'])
        .next()
        .and_then(|s| s.rsplit_once('.'))
        .map(|(_, ext)| ext)
        .filter(|ext| ext.len() <= 16 && ext.bytes().all(|c| c.is_ascii_alphanumeric()))
        .unwrap_or_default();
    write!(
        out,
        r#"<pre class="call" data-language="{extension}"><strong>{}</strong> {}</pre>"#,
        escape(name),
        escape(&detail)
    )
    .unwrap();
    if name == "write"
        && let Some(content) = args["content"].as_str().filter(|s| !s.is_empty())
    {
        write!(
            out,
            r#"<details class="output"><summary>{} · {} {}</summary><pre data-language="{extension}">{}</pre></details>"#,
            lang.pick("写入内容", "Written content"),
            content.lines().count(),
            lang.pick("行", "lines"),
            escape(content)
        ).unwrap();
    }
}

fn body<'a>(
    out: &mut String,
    m: &Value,
    lang: &Language,
    content: impl Iterator<Item = &'a Value>,
) {
    if let Some(s) = m["content"].as_str() {
        write!(out, "<pre>{}</pre>", escape(s)).unwrap();
    }
    for b in content {
        match text(&b["type"]) {
            "text" => write!(out, "<pre>{}</pre>", escape(text(&b["text"]))).unwrap(),
            "image" => {
                let mime = text(&b["mimeType"]);
                let data = text(&b["data"]);
                if matches!(
                    mime,
                    "image/png" | "image/jpeg" | "image/gif" | "image/webp"
                ) && !data.is_empty()
                    && data
                        .bytes()
                        .all(|c| c.is_ascii_alphanumeric() || b"+/=".contains(&c))
                {
                    write!(out,r#"<button class="picture"><img loading="lazy" alt="{}" src="data:{mime};base64,{data}"></button>"#,lang.pick("查看图片","View image")).unwrap();
                } else {
                    out.push_str(lang.pick("（图片）", "(image)"));
                }
            }
            "thinking" if m["role"] == "assistant" => {
                write!(
                    out,
                    r#"<details class="thought"><summary>{}</summary><pre>{}</pre></details>"#,
                    lang.pick("思考", "Thinking"),
                    escape(text(&b["thinking"]))
                )
                .unwrap();
            }
            "toolCall" if m["role"] == "assistant" => tool_preview(out, b, lang),
            _ => {}
        }
    }
    if m["stopReason"] == "error" {
        write!(
            out,
            r#"<pre class="error">{}</pre>"#,
            escape(&lang.failed(m))
        )
        .unwrap();
    }
}

fn html(journal: &Journal, name: &str, lang: &Language) -> String {
    let (head, tail) = include_str!("export.html")
        .split_once("<!--entries-->")
        .unwrap();
    let mut out = head
        .replace("@lang@", lang.pick("zh-CN", "en"))
        .replace("@date@", &escape(text(&journal.header()["timestamp"])))
        .replace("@tree@", lang.pick("会话树", "Session tree"))
        .replace("@title@", &escape(name));
    let mut labels = HashMap::new();
    for entry in journal.entries().iter().filter(|e| e["type"] == "label") {
        labels.insert(text(&entry["targetId"]), text(&entry["label"]));
    }
    // Map skipped rows to their closest visible ancestor. Never use journal IDs as markup.
    let mut ancestors = HashMap::new();
    let mut leaf = 0;
    let mut assistant_by_parent = HashMap::new();
    let mut attachments = DisplayImages::default();
    for (index, entry) in journal.entries().iter().enumerate() {
        attachments.collect(entry);
        let parent = *ancestors.get(text(&entry["parentId"])).unwrap_or(&0);
        let id = text(&entry["id"]);
        let m = &entry["message"];
        let (kind, title) = match text(&entry["type"]) {
            "message" => match text(&m["role"]) {
                "user" => ("user", lang.pick("用户", "User")),
                "assistant" => ("assistant", "Filo Agent"),
                "toolResult" => (
                    "tool",
                    m["toolName"].as_str().unwrap_or(lang.pick("工具", "Tool")),
                ),
                "bashExecution" => ("shell", lang.pick("终端", "Shell")),
                _ => ("", ""),
            },
            "custom_message"
                if entry["display"] == true && entry["customType"] != "filo.hidden-input" =>
            {
                ("custom", lang.pick("自定义消息", "Custom message"))
            }
            "compaction" => ("compact", lang.pick("上下文已压缩", "Context compacted")),
            "branch_summary" => ("branch", lang.pick("分支摘要", "Branch summary")),
            "model_change" => ("setting", lang.pick("模型", "Model")),
            "thinking_level_change" => ("setting", lang.pick("思考强度", "Thinking level")),
            _ => ("", ""),
        };
        if kind.is_empty() || entry["display"] == false {
            leaf = parent;
            ancestors.insert(id, parent);
            continue;
        }
        leaf = index + 1;
        ancestors.insert(id, leaf);
        write!(
            out,
            r#"<article id="e{leaf}" data-parent="e{parent}" data-kind="{kind}""#
        )
        .unwrap();
        // Calls are local to the nearest assistant on this branch. Reused IDs in
        // siblings must not change the language or status of an earlier result.
        let source = assistant_by_parent.get(&parent).copied();
        if kind == "assistant" {
            assistant_metrics(&mut out, m);
            assistant_by_parent.insert(leaf, index);
        } else if let Some(source) = source
            && kind != "user"
        {
            assistant_by_parent.insert(leaf, source);
            if kind == "tool"
                && let Some(call_id) = m["toolCallId"].as_str()
            {
                let caller = &journal.entries()[source]["message"];
                if let Some(slot) = blocks(caller)
                    .iter()
                    .filter(|b| b["type"] == "toolCall")
                    .position(|b| b["id"] == call_id && b["name"] == m["toolName"])
                {
                    write!(out, r#" data-source="e{}" data-slot="{slot}""#, source + 1).unwrap();
                }
            }
        }
        write!(out, "><header><b>{}</b>", escape(title)).unwrap();
        if let Some(label) = labels.get(id).filter(|l| !l.is_empty()) {
            write!(out, "<mark>{}</mark>", escape(label)).unwrap();
        }
        if m["isError"] == true || m["cancelled"] == true {
            write!(
                out,
                r#"<span class="error">{}</span>"#,
                if m["cancelled"] == true {
                    lang.pick("已取消", "Cancelled")
                } else {
                    lang.pick("失败", "Failed")
                }
            )
            .unwrap();
        }
        write!(
            out,
            "<time>{}</time></header>",
            escape(text(&entry["timestamp"]))
        )
        .unwrap();
        match kind {
            "tool" => {
                write!(
                    out,
                    r#"<details class="output"><summary>{}</summary>"#,
                    lang.pick("工具输出", "Tool output")
                )
                .unwrap();
                if m["toolName"] == "edit" {
                    let details = &m["details"];
                    if let Some(patch) = ["patch", "diff"]
                        .into_iter()
                        .filter_map(|key| details[key].as_str())
                        .find(|s| !s.is_empty())
                    {
                        write!(out, r#"<pre data-language="diff">{}</pre>"#, escape(patch))
                            .unwrap();
                    }
                }
                body(&mut out, m, lang, blocks(m).iter());
                out.push_str("</details>");
            }
            "shell" => write!(out, "<pre>{}</pre>", escape(&shell_text(m))).unwrap(),
            "setting" => write!(
                out,
                "<pre>{}</pre>",
                escape(text(
                    entry.get("modelId").unwrap_or(&entry["thinkingLevel"])
                ))
            )
            .unwrap(),
            "compact" | "branch" => {}
            "custom" => body(&mut out, entry, lang, blocks(entry).iter()),
            "user" => body(
                &mut out,
                m,
                lang,
                attachments.restore(id, blocks(m)).into_iter(),
            ),
            _ => body(&mut out, m, lang, blocks(m).iter()),
        }
        out.push_str("</article>\n");
    }
    let (start, end) = tail.split_once("@viewer@").unwrap();
    write!(
        out,
        r#"<span id="leaf" data-id="e{leaf}"></span>{start}{}{end}"#,
        *VIEWER
    )
    .unwrap();
    out
}
