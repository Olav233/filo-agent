import { absolutePath, imagesOf, joinAttachments, splitAttachments, textOf } from "./attachments.js";

// The handoff opens with this line (hub-system-prompt.md names it). The hub conversation never shows
// that message: the context goes over in the background and the thread starts with the hub's reply.
export const IDEA_HEAD = "实现我选中的这条回答。";
export const isIdeaHandoff = m => m?.role === "user" && textOf(m).startsWith(IDEA_HEAD);
/** A session list preview without the handoff line, for a hub conversation not yet named. */
export const handoffPreview = p => typeof p === "string" && p.startsWith(IDEA_HEAD) ? p.slice(IDEA_HEAD.length).replace(/^\s*用户：\s*/, "").trim() : p;

// Keep ordinary conversations verbatim. For long ones reserve space for the chosen answer
// and user decisions before spending the remaining budget on earlier assistant proposals.
const TEXT_BUDGET = 32000;
function excerpt(text, limit) {
  if (text.length <= limit) return text;
  const gap = "\n…（节选）…\n";
  if (limit <= gap.length) return "";
  const end = Math.floor((limit - gap.length) / 2);
  return text.slice(0, limit - gap.length - end) + gap + (end ? text.slice(-end) : "");
}

function fitTurns(turns, budget) {
  // Short turns use only what they need; long turns share the remaining space.
  const byLength = [...turns].sort((a, b) => a.text.length - b.text.length);
  for (const [i, turn] of byLength.entries()) {
    turn.text = excerpt(turn.text, Math.floor(budget / (byLength.length - i)));
    budget -= turn.text.length;
  }
  return budget;
}

export function ideaHandoff(messages, selected, cwd) {
  const at = messages.indexOf(selected);
  if (at < 0 || selected.role !== "assistant") return null;
  const files = new Set();
  const images = [];
  const turns = [];
  for (const m of messages.slice(0, at + 1)) {
    if (m.role === "assistant") {
      turns.push({ role: "assistant", text: textOf(m).trim() });
    } else if (m.role === "user") {
      const { body, paths } = splitAttachments(textOf(m));
      const refs = paths.map(p => absolutePath(p, cwd));
      refs.forEach(p => files.add(p));
      const pictures = imagesOf(m);
      const start = images.length;
      images.push(...pictures);
      const labels = pictures.map((_, i) => `图片 ${start + i + 1}`);
      turns.push({ role: "user", text: [body.trim(), ...refs.map(p => `附件：${p}`), ...labels].filter(Boolean).join("\n") });
    }
  }
  const answer = turns.pop();
  if (!answer.text) return null;
  if (answer.text.length + turns.reduce((sum, t) => sum + t.text.length, 0) > TEXT_BUDGET) {
    answer.text = excerpt(answer.text, 14000);
    const remaining = TEXT_BUDGET - answer.text.length;
    const replies = turns.filter(t => t.role === "assistant");
    const reserve = Math.min(4000, replies.reduce((sum, t) => sum + t.text.length, 0));
    const spare = fitTurns(turns.filter(t => t.role === "user"), remaining - reserve);
    fitTurns(replies, reserve + spare);
  }
  const parts = [IDEA_HEAD, ...turns.filter(t => t.text).map(t => (t.role === "user" ? "用户：\n" : "助手：\n") + t.text),
    "选中实现的回答：\n" + answer.text];
  return { text: joinAttachments(parts.join("\n\n"), [...files]), images };
}
