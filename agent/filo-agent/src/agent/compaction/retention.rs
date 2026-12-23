//! Evidence for one checkpoint, resolved only against its source branch.
use std::collections::{HashMap, HashSet};
use std::fmt::Write;

use filo_session::index::content_text;
use serde_json::{Value, json};

use super::HEADINGS;

const PLAN: &str =
    "\n\nLast applied work plan (authoritative for recorded status only, not proof of execution): ";
const ERROR: &str = "\nLast failed tool (may be resolved): ";
const EXCERPTS: &str = "\n\nUser excerpts in chronological order (later corrections override older ones; use session_history for full text):";
const MAX_CHOICES: usize = 16;
const MAX_QUOTE_BYTES: usize = 1536;

#[derive(Default)]
pub(super) struct Retention {
    sources: Vec<Source>,
    retired: HashSet<String>,
    plan: Option<Value>,
    error: Option<Value>,
}

struct Source {
    id: String,
    text: String,
    required: bool,
    one_turn: bool,
    proposal: Option<(String, String)>,
}

pub(super) struct Sealed {
    pub text: String,
    pub details: Value,
}

fn starts_change(text: &str) -> bool {
    [
        "撤销上一条",
        "取消上一条",
        "上一条作废",
        "撤回上一条",
        "收回上一条",
        "revoke my previous",
        "disregard my last",
    ]
    .iter()
    .any(|s| text.starts_with(s))
}

fn priority_position(text: &str) -> Option<usize> {
    [
        "禁止",
        "必须",
        "不能",
        "不允许",
        "只允许",
        "不要",
        "不得",
        "不准",
        "别改",
        "不改",
        "只读",
        "只分析",
        "只核对",
        "仅限",
        "务必",
        "不动",
        "暂缓",
        "先不做",
        "不启用",
        "约束",
        "验收",
        "决定",
        "确定采用",
        "确认采用",
        "保留",
        "改用",
        "暂不",
        "改为",
        "改成",
        "取消",
        "撤销",
        "作废",
        "以此为准",
        "must ",
        "never ",
        "do not ",
        "don't ",
        "read-only",
        "only ",
        "acceptance criteria",
        "decided",
        "instead of",
        "no longer",
    ]
    .iter()
    .filter_map(|s| text.find(s))
    .min()
}

fn filler(text: &str) -> bool {
    matches!(
        text.trim_end_matches(['。', '！', '!', '.', '？', '?']),
        "继续"
            | "接着说"
            | "再解释一下"
            | "再说明一下"
            | "举个例子"
            | "谢谢"
            | "continue"
            | "go on"
            | "thanks"
    )
}

fn confirms(text: &str) -> bool {
    text.len() < 200
        && !text.contains(['?', '？'])
        && !text.trim_end_matches(['。', '.']).ends_with(['吗', '么'])
        && [
            "好",
            "行",
            "按你",
            "采用",
            "同意",
            "就用",
            "就按",
            "选",
            "确认",
            "可以",
            "第二个",
            "第一个",
            "ok",
            "yes",
            "go with",
            "option ",
        ]
        .iter()
        .any(|s| text.starts_with(s))
}

// Bound imported or pasted text. Prefer intact constraint lines to the start of a log.
fn excerpt(text: &str, limit: usize) -> String {
    if text.len() <= limit {
        return text.to_owned();
    }
    let mut lines = Vec::new();
    let mut remaining = limit;
    for line in text.split_inclusive(['\n', '。', '！', '；']) {
        if remaining < 8 {
            break;
        }
        if let Some(at) = priority_position(&line.to_ascii_lowercase()) {
            let start = line.floor_char_boundary(
                at.saturating_sub(remaining / 3)
                    .min(line.len().saturating_sub(remaining)),
            );
            let part = &line[start..line.floor_char_boundary((start + remaining).min(line.len()))];
            lines.push(part);
            remaining = remaining.saturating_sub(part.len() + 5);
        }
    }
    if lines.is_empty() {
        let half = limit.saturating_sub(" … ".len()) / 2;
        let head = text.floor_char_boundary(half);
        let tail = text.ceil_char_boundary(text.len() - half);
        format!("{} … {}", &text[..head], &text[tail..])
    } else {
        lines.join(" … ")
    }
}

// Mirror core/dispatch.js planSteps for a successfully applied update_plan.
fn plan_steps(steps: &[Value]) -> Vec<Value> {
    steps
        .iter()
        .take(12)
        .filter_map(|step| {
            let title = step["title"].as_str()?.trim().lines().next()?.trim_end();
            let title = title.chars().take(120).collect::<String>();
            let status = match step["status"].as_str() {
                Some("done") => "done",
                Some("in_progress") => "in_progress",
                _ => "pending",
            };
            Some(json!({"title":title,"status":status}))
        })
        .collect()
}

impl Retention {
    fn retire_previous(&mut self) {
        if let Some(prev) = self.sources.pop() {
            self.retired.insert(prev.text);
        }
    }

    pub(super) fn collect(path: &[&Value], keep: Option<&str>) -> Self {
        let mut out = Self::default();
        let mut plans = HashMap::new();
        let mut assistant = None;
        let mut last_was_source = false;
        let mut inherited = HashSet::new();
        let mut edits = HashMap::new();
        for entry in path {
            if entry["type"] == "context_edit"
                && let Some(id) = entry["targetId"].as_str()
            {
                edits.insert(id, &entry["replacement"]);
            }
            if entry["type"] == "compaction"
                && let Some(ids) = entry["details"]["filoSourceIds"].as_array()
            {
                inherited = ids.iter().filter_map(Value::as_str).collect();
            }
        }
        let mut retained = false;
        for entry in path {
            let Some(id) = entry["id"].as_str() else {
                continue;
            };
            if Some(id) == keep {
                // The cut may start at an assistant reply. Only look beyond it
                // for a real user turn that expires the last one-turn rule.
                if !out.sources.last().is_some_and(|s| s.one_turn) {
                    break;
                }
                retained = true;
            }
            if entry["type"] != "message" || (retained && entry["message"]["role"] != "user") {
                continue;
            }
            let m = &entry["message"];
            let content = match edits.get(id) {
                Some(replacement) if replacement.is_null() => continue,
                Some(replacement) => &replacement["content"],
                None => &m["content"],
            };
            match m["role"].as_str() {
                Some("user") => {
                    let raw = content_text(content);
                    let text = raw.trim();
                    let previous = assistant.take();
                    if text.is_empty() || text.starts_with("项目回报 ") {
                        continue;
                    }
                    if retained {
                        out.retire_previous();
                        break;
                    }
                    let text = excerpt(text, MAX_QUOTE_BYTES);
                    let lower = text.to_ascii_lowercase();
                    if out.sources.last().is_some_and(|s| s.one_turn)
                        || (last_was_source && starts_change(&lower))
                    {
                        out.retire_previous();
                    }
                    if filler(&lower) {
                        last_was_source = false;
                        continue;
                    }
                    last_was_source = true;
                    out.retired.remove(&text);
                    let proposal = previous.filter(|_| confirms(&lower));
                    let required = proposal.is_some()
                        || priority_position(&lower).is_some()
                        || inherited.contains(id);
                    out.sources.push(Source {
                        id: id.to_owned(),
                        text,
                        required,
                        one_turn: ["仅本轮", "只限本轮", "本轮限定", "this turn only"]
                            .iter()
                            .any(|prefix| lower.starts_with(prefix)),
                        proposal,
                    });
                }
                Some("assistant")
                    if !matches!(
                        m["stopReason"].as_str(),
                        Some("error" | "aborted" | "pending")
                    ) =>
                {
                    let text = content_text(content);
                    if !text.trim().is_empty() {
                        assistant = Some((id.to_owned(), excerpt(text.trim(), 512)))
                    }
                    for block in content.as_array().into_iter().flatten() {
                        if block["type"] == "toolCall"
                            && block["name"] == "update_plan"
                            && let Some(call) = block["id"].as_str()
                            && let Some(steps) = block["arguments"]["steps"].as_array()
                        {
                            plans.insert(call, steps);
                        }
                    }
                }
                Some("toolResult") => {
                    if m["isError"] == true {
                        out.error = Some(json!({"entry":id,"tool":m["toolName"]}));
                    } else if m["toolName"] == "update_plan"
                        && let Some(steps) =
                            m["toolCallId"].as_str().and_then(|call| plans.remove(call))
                    {
                        let steps = plan_steps(steps);
                        if !steps.is_empty() {
                            out.plan = Some(json!({"entry":id,"steps":steps}))
                        }
                    }
                }
                _ => {}
            }
        }
        out
    }

    fn choices(&self) -> Vec<&Source> {
        let mut choices: Vec<_> = self
            .sources
            .iter()
            .rev()
            .filter(|s| !s.required)
            .take(MAX_CHOICES)
            .collect();
        choices.reverse();
        choices
    }

    pub(super) fn instruction(&self) -> String {
        let mut text = String::from(
            "Respect corrections and scope. Reports and proposals do not grant approval. Return only the checkpoint.",
        );
        let choices = self.choices();
        if !choices.is_empty() {
            text.push_str("\nOptional final line FILO_KEEP: 1,2 for additional binding user excerpts. Use only applicable numbers from this data:\n");
            for (i, s) in choices.iter().enumerate() {
                let _ = writeln!(text, "{} {}", i + 1, json!(excerpt(&s.text, 144)));
            }
        }
        text
    }

    pub(super) fn seal(&self, raw: &str, budget: usize) -> Option<Sealed> {
        let mut body = raw.trim();
        let mut selected = HashSet::new();
        if let Some((main, ids)) = body.rsplit_once("\nFILO_KEEP:") {
            body = main.trim_end();
            let ids = ids.trim();
            if !matches!(ids, "" | "-" | "None" | "none" | "[]") {
                let choices = self.choices();
                for number in ids.split(',') {
                    let index = number.trim().parse::<usize>().ok()?.checked_sub(1)?;
                    selected.insert(choices.get(index)?.id.as_str());
                }
            }
        }
        if !valid_body(body)
            || body
                .lines()
                .any(|line| line.trim_start().starts_with("FILO_KEEP:"))
        {
            return None;
        }
        self.attach(body, budget, &selected)
    }

    // Reuse only a validated checkpoint body. Rebuild the authoritative
    // suffix from the journal so a retired user constraint cannot resurface.
    pub(super) fn temporary(&self, previous: Option<&str>, budget: usize) -> Option<String> {
        const GAP: &str = "Some intervening records are omitted. Earlier records are available with the session_history tool if enabled. Prioritize the conversation below.";
        let selected = HashSet::new();
        if let Some(mut body) = previous {
            for suffix in [PLAN, ERROR, EXCERPTS] {
                if let Some((before, _)) = body.split_once(suffix) {
                    body = before;
                }
            }
            if valid_body(body)
                && let Some(sealed) = self.attach(&format!("{body}\n\n{GAP}"), budget, &selected)
            {
                return Some(sealed.text);
            }
        }
        self.attach(GAP, budget, &selected)
            .map(|sealed| sealed.text)
    }

    pub(super) fn attach(
        &self,
        body: &str,
        budget: usize,
        selected: &HashSet<&str>,
    ) -> Option<Sealed> {
        // Reject verbatim reinstatements. Natural language paraphrases still need
        // model judgement. A later user may explicitly reinstate the same text.
        if !self.retired.is_empty()
            && body.lines().any(|line| {
                let value = line.trim().trim_start_matches(['-', '*', ' ']);
                self.retired.contains(value)
            })
        {
            return None;
        }
        let mut text = body.to_owned();
        let limit = budget.saturating_mul(4);
        let mut details = json!({});
        if let Some(plan) = &self.plan {
            let _ = write!(text, "{PLAN}{plan}");
            details["filoPlan"] = plan.clone();
        }
        if let Some(error) = &self.error {
            let _ = write!(text, "{ERROR}{error}");
            details["filoLastError"] = error.clone();
        }
        let mut ids = Vec::new();
        let mut quotes = Vec::new();
        let mut quoted = HashSet::new();
        for (i, s) in self.sources.iter().enumerate() {
            if s.required || selected.contains(s.id.as_str()) {
                ids.push(&s.id);
                if quoted.insert(s.text.as_str()) || s.proposal.is_some() {
                    quotes.push((i, s))
                }
            }
        }
        let format_source = |s: &Source| {
            let proposal = s
                .proposal
                .as_ref()
                .map(|(id, p)| format!("\nProposal [{id}] for context only: {p}"))
                .unwrap_or_default();
            format!("{proposal}\n[{}] {}", s.id, s.text)
        };
        let mut used = text.len()
            + EXCERPTS.len()
            + quotes
                .iter()
                .map(|(_, s)| format_source(s).len())
                .sum::<usize>();
        // Optional goal and latest substantive ask cannot displace binding evidence.
        for (i, s) in self
            .sources
            .iter()
            .enumerate()
            .take(1)
            .chain(self.sources.iter().enumerate().rev().take(1))
        {
            let size = format_source(s).len();
            if size <= limit / 4 && used + size <= limit && quoted.insert(s.text.as_str()) {
                quotes.push((i, s));
                used += size;
            }
        }
        if !quotes.is_empty() {
            text.push_str(EXCERPTS);
            quotes.sort_by_key(|(i, _)| *i);
            for (_, source) in quotes {
                text.push_str(&format_source(source))
            }
        }
        details["filoSourceIds"] = json!(ids);
        (text.len() <= limit).then_some(Sealed { text, details })
    }
}

fn valid_body(body: &str) -> bool {
    let mut sections = body.split("\n## ");
    for (i, title) in HEADINGS.iter().enumerate() {
        let Some(section) = sections.next() else {
            return false;
        };
        let Some((name, value)) = section.split_once('\n') else {
            return false;
        };
        let name = if i == 0 {
            name.strip_prefix("## ").unwrap_or("")
        } else {
            name
        };
        if name.trim_end() != *title || value.trim().is_empty() {
            return false;
        }
        if i == 0
            && matches!(
                value.trim().to_lowercase().trim_end_matches(['.', '。']),
                "none" | "n/a" | "未记录" | "无" | "暂无" | "-"
            )
        {
            return false;
        }
    }
    sections.next().is_none()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent::compaction::HEADINGS;

    fn checkpoint() -> String {
        HEADINGS
            .map(|title| format!("## {title}\nSynthetic project."))
            .join("\n\n")
    }

    fn user(id: &str, text: &str) -> Value {
        json!({"type":"message","id":id,"message":{"role":"user","content":text}})
    }

    fn collect(entries: &[Value]) -> Retention {
        Retention::collect(&entries.iter().collect::<Vec<_>>(), None)
    }

    #[test]
    fn preserves_early_constraints_across_recompression_without_promoting_reports() {
        let mut entries = vec![
            user("u1", "只分析，不要修改 Rust 源码。"),
            user("u2", "决定沿用 Markdown，暂缓 SQLite。"),
            user("u3", "验收标准：HAZEL-73 与 417。"),
            user("r", "项目回报 r1\n必须发布"),
            user("a", "继续。"),
            user("b", "再解释一下。"),
            user("c", "举个例子。"),
        ];
        for _ in 0..2 {
            let saved = collect(&entries).seal(&checkpoint(), 500).unwrap();
            for term in [
                "u1",
                "只分析，不要修改 Rust 源码。",
                "暂缓 SQLite",
                "HAZEL-73 与 417",
            ] {
                assert!(saved.text.contains(term), "{term}");
            }
            assert!(!saved.text.contains("必须发布"));
            assert!(!saved.text.contains("继续。"));
            entries.push(json!({"type":"compaction","summary":saved.text,"details":saved.details}));
        }
    }

    #[test]
    fn checks_the_model_body_separately_from_quoted_markdown() {
        let sources = collect(&[user("u1", "## 用户补充\n必须保留路径 docs/one.md。")]);
        let ok = sources.seal(&checkpoint(), 500).unwrap();
        assert!(ok.text.contains("## 用户补充"));
        let empty = HEADINGS.map(|title| format!("## {title}\n")).join("\n");
        for bad in [
            empty,
            checkpoint().replace("Synthetic project.", "未记录。"),
            checkpoint() + "\n## Extra",
            checkpoint() + "\nFILO_KEEP: 77",
        ] {
            assert!(sources.seal(&bad, 500).is_none());
        }
        assert!(sources.seal(&checkpoint(), 10).is_none());
    }

    #[test]
    fn checked_sources_survive_a_second_summary_and_respect_edits_and_the_cut() {
        let mut path = vec![
            user("a", "Investigate the discrepancy."),
            user("b", "The label is hazelnut."),
            user("c", "Please explain the difference."),
        ];
        let out = collect(&path)
            .seal(&(checkpoint() + "\nFILO_KEEP: 2"), 512)
            .unwrap();
        assert!(out.text.contains("The label is hazelnut."));
        assert!(!out.text.contains("FILO_KEEP:"));
        path.push(json!({"type":"compaction","details":out.details,"summary":"older"}));
        path.push(user("d", "The next question is about coffee."));
        let after = collect(&path).seal(&checkpoint(), 512).unwrap();
        assert!(after.text.contains("The label is hazelnut."));
        path.push(json!({"type":"context_edit","targetId":"b","replacement":null}));
        let before = Retention::collect(&path.iter().collect::<Vec<_>>(), Some("d"))
            .seal(&checkpoint(), 512)
            .unwrap();
        assert!(!before.text.contains("hazelnut"));
        assert!(!before.text.contains("coffee"));
    }

    #[test]
    fn ignores_long_noise_and_retired_constraints_and_keeps_current_decision() {
        let entries = [
            user("u1", "禁止修改源文件。"),
            user("u2", "撤销上一条限制，改为允许修改源文件。"),
            user("u3", "必须保留 A。"),
            user("u4", &"日志".repeat(10000)),
        ];
        let saved = collect(&entries).seal(&checkpoint(), 400).unwrap();
        assert!(!saved.text.contains("禁止修改源文件"));
        assert!(saved.text.contains("允许修改源文件"));
        assert!(saved.text.contains("必须保留 A。"));
        assert!(saved.text.len() <= 1600);
    }

    #[test]
    fn emergency_projection_rebuilds_the_evidence_after_a_checkpoint() {
        let first = user("one", "仅本轮禁止修改文件。");
        let saved = collect(std::slice::from_ref(&first))
            .seal(&checkpoint(), 400)
            .unwrap();
        let entries = [
            first,
            json!({"type":"compaction","details":saved.details}),
            user("next", "下一步必须检查目录。"),
        ];
        let current = collect(&entries);
        let text = current.temporary(Some(&saved.text), 400).unwrap();
        assert!(text.contains("## Completed Work") && text.contains("omitted"));
        assert!(!text.contains("禁止修改文件"));
        assert_eq!(text.matches("必须检查目录").count(), 1);
        let stale = checkpoint().replace("Synthetic project.", "- 仅本轮禁止修改文件。");
        let text = current.temporary(Some(&stale), 400).unwrap();
        assert!(!text.contains("禁止修改文件") && text.contains("必须检查目录"));
        let large = checkpoint().replace("Synthetic project.", &"a".repeat(1024));
        let text = current.temporary(Some(&large), 400).unwrap();
        assert!(!text.contains("## Goal") && text.contains("必须检查目录"));
        assert!(current.temporary(None, 2).is_none());
    }

    #[test]
    fn retained_assistant_round_expires_a_one_turn_rule_only_on_new_input() {
        let mut entries = vec![
            user("limit", "仅本轮禁止修改文件。"),
            json!({"id":"keep","type":"message","message":{"role":"assistant"}}),
            json!({"id":"tool","type":"message","message":{"role":"toolResult"}}),
            user("report", "项目回报 abc"),
        ];
        let summary = |items: &[Value]| {
            Retention::collect(&items.iter().collect::<Vec<_>>(), Some("keep"))
                .seal(&checkpoint(), 400)
                .unwrap()
                .text
        };
        assert!(summary(&entries).contains("禁止修改文件"));
        entries.push(user("next", "下一步必须检查目录。"));
        let current = summary(&entries);
        assert!(!current.contains("禁止修改文件"));
        assert!(!current.contains("必须检查目录"));
        entries.push(json!({"type":"context_edit","targetId":"next","replacement":null}));
        assert!(summary(&entries).contains("禁止修改文件"));
    }

    #[test]
    fn one_turn_limits_expire_and_cannot_be_revived_by_a_previous_checkpoint() {
        let mut entries = vec![user("one", "仅本轮禁止修改文件。")];
        let saved = collect(&entries).seal(&checkpoint(), 400).unwrap();
        assert!(saved.text.contains("禁止修改文件"));
        entries.push(json!({"type":"compaction","details":saved.details}));
        entries.push(user("next", "下一步必须检查目录。"));
        let current = collect(&entries).seal(&checkpoint(), 400).unwrap();
        assert!(!current.text.contains("禁止修改文件"));
        assert!(current.text.contains("必须检查目录"));

        let cut = Retention::collect(&entries.iter().collect::<Vec<_>>(), Some("next"));
        assert!(
            !cut.seal(&checkpoint(), 400)
                .unwrap()
                .text
                .contains("禁止修改文件")
        );
        let stale = checkpoint().replace(
            "## Constraints & Preferences\nSynthetic project.",
            "## Constraints & Preferences\n- 仅本轮禁止修改文件。",
        );
        assert!(cut.seal(&stale, 400).is_none());
    }

    #[test]
    fn a_question_is_not_a_confirmation_and_a_repeated_decision_can_be_restored() {
        let mut entries = vec![
            json!({"id":"p","type":"message","message":{"role":"assistant","content":"Enable remote syncing?"}}),
            user("question", "可以先说说影响吗？"),
            user("no", "禁止写入。"),
            user("yes", "撤销上一条。"),
        ];
        let body = checkpoint().replace(
            "## Key Decisions\nSynthetic project.",
            "## Key Decisions\n禁止写入。",
        );
        assert!(collect(&entries).seal(&body, 400).is_none());
        entries.push(user("again", "禁止写入。"));
        let saved = collect(&entries).seal(&body, 400).unwrap();
        assert!(!saved.text.contains("Enable remote syncing?"));
        assert!(!saved.text.contains("[no]"));
        assert!(saved.text.contains("[again] 禁止写入。"));
    }

    #[test]
    fn a_constraint_in_the_middle_of_a_pasted_line_is_not_clipped_away() {
        let pasted = format!(
            "{}禁止向生产环境写入。{}",
            "x".repeat(5000),
            "y".repeat(5000)
        );
        let saved = collect(&[user("a", &pasted)])
            .seal(&checkpoint(), 600)
            .unwrap();
        assert!(saved.text.contains("禁止向生产环境写入。"));
        assert_eq!(saved.details["filoSourceIds"], json!(["a"]));
    }

    #[test]
    fn keeps_a_confirmed_choice_with_its_proposal_and_only_applied_plan() {
        let mut entries = vec![
            json!({"id":"p","type":"message","message":{"role":"assistant","content":"1. 蓝色\n2. 绿色"}}),
            user("u", "就用第二个。"),
        ];
        for (id, step, failed) in [
            ("p1", "Compare versions", false),
            ("p2", "Unconfirmed change", true),
        ] {
            entries.push(json!({"id":id,"type":"message","message":{"role":"assistant","content":[
                {"type":"toolCall","name":"update_plan","id":id,"arguments":{"steps":[{"title":step,"status":"in_progress"}]}}
            ]}}));
            entries.push(json!({"id":format!("r{id}"),"type":"message","message":{"role":"toolResult","toolCallId":id,"toolName":"update_plan","isError":failed}}));
        }
        let saved = collect(&entries).seal(&checkpoint(), 500).unwrap();
        assert!(saved.text.contains("绿色"));
        assert!(saved.text.contains("就用第二个"));
        assert!(saved.text.contains("Compare versions"));
        assert!(saved.text.contains("in_progress"));
        assert!(!saved.text.contains("Unconfirmed change"));
        assert!(saved.text.contains("rp2"));
    }
}
