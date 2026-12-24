import { textOf } from "./attachments.js";

// 动手 sends a message that opens with this line (core/idea-handoff.js writes it). Inside a hub
// conversation it shows as a quote of the chosen answer. In a hub opened from an older chat it carries
// that whole chat, so it stays hidden and the thread starts with the hub's reply.
export const IDEA_HEAD = "实现我选中的这条回答。";
export const isIdeaHandoff = m => m?.role === "user" && textOf(m).startsWith(IDEA_HEAD);
/** The first line of the answer that was chosen, without its Markdown marks. */
export function ideaAnswer(text) {
  const answer = text.split("选中实现的回答：\n").at(-1);
  return (answer.split("\n").find(line => line.trim()) ?? "").replace(/^[\s#>*-]+|[*`]+/g, "").trim();
}
/** A session list preview without the handoff line, for a hub conversation not yet named. */
export const handoffPreview = p => typeof p === "string" && p.startsWith(IDEA_HEAD) ? p.slice(IDEA_HEAD.length).replace(/^\s*用户：\s*/, "").trim() : p;
