import { tr } from "./i18n.js";
// The questions of a conversation, for the navigation rail (components/ThreadNav.vue):
// [{ key, question, answer }] where answer is the start of the reply, as plain text.
import { splitAttachments } from "./attachments.js";
import { splitPins, splitSkillBlock } from "../../src-tauri/desktop/pins.js";

const textOf = m => (typeof m.content === "string" ? m.content : (m.content || []).filter(b => b?.type === "text").map(b => b.text).join("\n"));

export function coreProjectReport(text) {
  const match = /^项目回报 (\S+)\r?\n([\s\S]*)$/.exec(String(text || ""));
  return match ? { id: match[1], body: match[2] } : null;
}

// The user's reply to a report, or words added to a running round (no quote line). Core delivers it to that requirement and files it here (core/dispatch.js).
export function coreReportReply(text) {
  const match = /^回复需求 (\S+)\r?\n([^\n]*)\n(?:> ([^\n]*)\n)?\n([\s\S]*)$/.exec(String(text || ""));
  return match ? { id: match[1], label: match[2], quote: match[3], body: match[4] } : null;
}

const NEXT_STEPS = /^(下一步建议|next steps)[:：]?$/i;
/** Splits the closing 「下一步建议」 list off a report: { body, steps }, each step the Markdown of
 *  its reason. The same reading as nextSteps in core/dispatch.js, so the indexes agree. Returns the
 *  report untouched unless it holds exactly the steps core offers, so no text can get lost. */
export function splitNextSteps(report, count) {
  const whole = { body: report, steps: [] };
  const lines = String(report ?? "").split(/\r?\n/);
  const start = lines.findLastIndex(line => NEXT_STEPS.test(line.replace(/[#*_\s]+/g, " ").trim()));
  if (!count || start < 0) return whole;
  const items = [];
  let blank = false, end = start + 1;
  for (; end < lines.length; end++) {
    const line = lines[end];
    if (!line.trim()) { blank = true; continue; }
    const item = /^\s{0,3}(?:\d+[.、)]|[-*+])\s+(.+)$/.exec(line)?.[1];
    if (item) items.push(item);
    else if (items.length && (!blank || /^\s/.test(line))) items[items.length - 1] += "\n" + line.trim();
    else break;
    blank = false;
  }
  if (items.length !== count) return whole;
  return {
    body: [lines.slice(0, start).join("\n").trimEnd(), lines.slice(end).join("\n").trim()].filter(Boolean).join("\n\n"),
    steps: items.map(item => item.replace(/^\*\*.+?\*\*\s*[:：，,。.]?\s*/, "")),
  };
}

/** The page a round produced, to open from its report: index.html first, else the first page. */
export function reportPage(changes) {
  const pages = (changes || []).filter(file => /\.html?$/i.test(file.path) && !(file.add === 0 && file.del > 0));
  return pages.find(file => /(^|[/\\])index\.html?$/i.test(file.path)) ?? pages[0] ?? null;
}

// New rounds carry the exact thread/append receipt. Earlier versions delivered each
// requirement serially, so consume identical legacy summaries once in transcript order.
export function reportTargets(cards, messages) {
  const targets = new Map();
  if (!cards.length) return targets;
  const receipts = new Map(), legacy = new Map();
  for (const card of cards) {
    if (card.delivery === "unavailable" || card.delivery === "pending") continue;
    if (card.reportItemId) receipts.set(card.reportItemId, card);
    else if (card.summary) {
      const id = String(card.id);
      if (!legacy.has(id)) legacy.set(id, []);
      legacy.get(id).push(card);
    }
  }
  for (const message of messages) {
    if (message.role !== "user") continue;
    const report = coreProjectReport(textOf(message));
    if (!report) continue;
    const card = receipts.get(message.itemId);
    if (card) {
      if (String(card.id) === report.id) targets.set(card.cardKey, message._k);
      continue;
    }
    const queue = legacy.get(report.id);
    if (!queue?.length) continue;
    const body = report.body.replace(/^[^\n]*\n/, "").trim();
    const index = queue.findIndex(round => {
      const text = String(round.summary).trim();
      return text && (body === text || body.startsWith(text + "\n\n未加载的") || body.startsWith(text + "\n\n本次修改的文件（"));
    });
    if (index !== -1) targets.set(queue.splice(index, 1)[0].cardKey, message._k);
  }
  return targets;
}
// Enough Markdown stripped to read as a one-line preview.
export const plain = t => String(t || "")
  .replace(/```[\s\S]*?(```|$)/g, " ")
  .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
  .replace(/^\s{0,3}(#{1,6}|>|[-*+]|\d+\.)\s+/gm, "")
  .replace(/~~|\*+|__|`|\|/g, "")
  .replace(/\s+/g, " ")
  .trim();

export function navTurns(messages) {
  const turns = [];
  for (const m of messages) {
    if (m.round) continue; // a requirement card belongs to the question above it
    if (m.role === "user") {
      const body = splitPins(splitSkillBlock(splitAttachments(coreReportReply(textOf(m))?.body ?? textOf(m)).body).body).body;
      if (/^\[项目回报\]/.test(body)) continue; // the app's report to the hub, not a question
      const question = plain(body) || (Array.isArray(m.content) && m.content.some(b => b?.type === "image") ? tr("[图片]") : "");
      if (question) turns.push({ key: m._k, question: question.slice(0, 200), answer: "" });
    } else if (m.role === "assistant" && turns.length) {
      const last = turns[turns.length - 1];
      if (last.answer.length < 240) last.answer = (last.answer + " " + plain(textOf(m))).trim().slice(0, 240);
    }
  }
  return turns;
}
