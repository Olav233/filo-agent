import { tr } from "./i18n.js";
// Folding a finished turn's working steps (thinking, tool calls, the notes between them) into one
// row above its answer, so a long task reads as question → answer. The turn still running stays
// open. Hub cards (they become requirement progress), errors and the final answer stay visible.

// Hub tool calls render as requirement cards or a question and its answer, which are results, not steps.
const KEEP_TOOLS = new Set(["ask_user", "propose_requirement", "propose_new_project", "follow_up_requirement"]);
export const keepTool = (call, result, compact) => KEEP_TOOLS.has(call.name) && (!compact || !!result);
const blocksOf = m => (Array.isArray(m?.content) ? m.content : []);

// Only the terminal assistant reply of each user turn owns answer-level actions.
export function finalReplies(messages, live) {
  const replies = new Set();
  let last;
  function finish() {
    if (last && last.stopReason !== "pending" && last.stopReason !== "toolUse" &&
        (!blocksOf(last).some(b => b?.type === "toolCall") || last.stopReason === "error")) replies.add(last);
  }
  for (const message of messages) {
    if (message.role === "user") { finish(); last = null; }
    else if (message.role === "assistant") last = message;
  }
  if (!live) finish();
  return replies;
}

/**
 * messages: the shown messages in order (tool results may be included; they are skipped).
 * results: toolCallId → tool result message. live: the last turn is still running.
 * Returns { turns, fold } where `turns` maps the turn's first assistant message to its summary
 * { key, tools, thinking, notes, failed, ms }, and `fold` maps each assistant message of a folded
 * turn to "steps" (hide its steps; the answer) or "all" (only results and errors stay) plus whether
 * nothing of it would show (`empty`).
 */
export function foldPlan(messages, results = {}, { live = false, compact = false } = {}) {
  const turns = new Map();
  const fold = new Map();
  const groups = [];
  let current = null;
  for (const m of messages) {
    if (m.role === "user") { current = { user: m, assistants: [] }; groups.push(current); continue; }
    if (m.role !== "assistant") continue;
    if (!current) { current = { user: null, assistants: [] }; groups.push(current); }
    current.assistants.push(m);
  }
  groups.forEach((g, i) => {
    const running = live && i === groups.length - 1;
    if (!g.assistants.length || (running && !compact)) return;
    const last = g.assistants[g.assistants.length - 1];
    const summary = { key: g.assistants[0]._k, tools: 0, thinking: 0, notes: 0, failed: 0, ms: 0 };
    if (running) summary.live = true;
    const plan = new Map();
    for (const m of g.assistants) {
      const final = m === last || running;
      let kept = false;
      for (const b of blocksOf(m)) {
        if (b?.type === "thinking" && b.thinking) summary.thinking++;
        else if (b?.type === "toolCall") {
          if (keepTool(b, results[b.id], compact)) { kept = true; continue; }
          summary.tools++;
          if (results[b.id]?.isError) summary.failed++;
        } else if (b?.type === "text" && b.text?.trim()) {
          if (final) kept = true;
          else summary.notes++;
        }
      }
      const failed = m.stopReason === "error" || m.stopReason === "aborted" || m.stopReason === "length";
      plan.set(m, { mode: final ? "steps" : "all", empty: !final && !kept && !failed });
    }
    if (!summary.tools && !summary.thinking && !summary.notes) return;
    const end = Math.max(...g.assistants.map(m => m.timestamp || 0));
    if (g.user?.timestamp && end > g.user.timestamp) summary.ms = end - g.user.timestamp;
    turns.set(g.assistants[0], summary);
    for (const [m, p] of plan) fold.set(m, { ...p, turn: summary.key });
  });
  return { turns, fold };
}

/** "2 分 13 秒" style duration, or "" when unknown or under a second. */
export function durationText(ms) {
  const s = Math.round(ms / 1000);
  if (!s) return "";
  if (s < 60) return tr('{0} 秒', s);
  const m = Math.floor(s / 60);
  if (m < 60) return s % 60 ? tr('{0} 分 {1} 秒', m, s % 60) : tr('{0} 分', m);
  return tr('{0} 小时 {1} 分', Math.floor(m / 60), m % 60);
}
