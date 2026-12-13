import { tr } from "./i18n.js";
// The questions of a conversation, for the navigation rail (components/ThreadNav.vue):
// [{ key, question, answer }] where answer is the start of the reply, as plain text.
import { splitAttachments } from "./attachments.js";
import { splitPins, splitSkillBlock } from "../../src-tauri/desktop/pins.js";

const textOf = m => (typeof m.content === "string" ? m.content : (m.content || []).filter(b => b?.type === "text").map(b => b.text).join("\n"));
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
    if (m.role === "user") {
      const body = splitPins(splitSkillBlock(splitAttachments(textOf(m)).body).body).body;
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
