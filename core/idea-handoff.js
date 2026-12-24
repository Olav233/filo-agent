import { isAbsolute, resolve, win32 } from "node:path";
import { formatReferences, sourceReferences } from "./hub-attachments.js";

export const IDEA_HEAD = "实现我选中的这条回答。";
export const IDEA_GUIDANCE = [
  "交接消息以「实现我选中的这条回答。」开头。最后标记的回答是实现目标，前面是对话背景。",
  "沿用用户明确提出的目标、约束和最后决定。省略已拒绝的方案和无关讨论。附件默认作为参考，用户明确要求修改时才标记为修改。",
  "如果同一目标有多个方案且用户尚未选定，用 ask_user 多选题先确认。把选中的回答置于首选并标记 recommended，最多四项。",
  "只有一种方案或用户已作决定时，直接提出可编辑的需求卡。把相关图片和文件作为需求的参考材料。",
].join("\n");

const TEXT_BUDGET = 32_000;

function excerpt(text, limit) {
  if (text.length <= limit) return text;
  const gap = "\n…（节选）…\n";
  if (limit <= gap.length) return "";
  const end = Math.floor((limit - gap.length) / 2);
  return text.slice(0, limit - gap.length - end) + gap + (end ? text.slice(-end) : "");
}

function fitTurns(turns, budget) {
  const ordered = [...turns].sort((left, right) => left.text.length - right.text.length);
  for (const [index, turn] of ordered.entries()) {
    turn.text = excerpt(turn.text, Math.floor(budget / (ordered.length - index)));
    budget -= turn.text.length;
  }
  return budget;
}

const chosen = (items, selected) => {
  const at = items.findIndex(item => item.id === selected && item.kind === "assistant");
  return at < 0 || typeof items[at].text !== "string" || !items[at].text.trim() || items[at].stopReason === "error" ? -1 : at;
};

/** The same request inside the hub conversation the answer stands in, which already has the rest. */
export function ideaInPlace(items, selected) {
  const at = chosen(items, selected);
  return at < 0 ? null : [{ type: "text", text: IDEA_HEAD + "\n\n选中实现的回答：\n" + excerpt(items[at].text.trim(), 14_000) }];
}

export function ideaHandoff(items, selected, cwd) {
  const at = chosen(items, selected);
  if (at < 0) return null;
  const paths = new Set();
  const pictures = [];
  const turns = [];
  for (const item of items.slice(0, at)) {
    if (item.kind === "assistant" && item.text?.trim() && item.stopReason !== "error") {
      turns.push({ kind: item.kind, text: item.text.trim() });
    } else if (item.kind === "user" && Array.isArray(item.input)) {
      const message = item.input.filter(part => part.type === "text").map(part => part.text).join("\n");
      const parsed = sourceReferences(message);
      const files = parsed.paths.filter(path => path && !path.includes("\0"))
        .map(path => isAbsolute(path) || win32.isAbsolute(path) ? path : resolve(cwd, path));
      files.forEach(path => paths.add(path));
      const labels = item.input.filter(part => part.type === "image").map(image => {
        pictures.push(image);
        return `图片 ${pictures.length}`;
      });
      turns.push({ kind: item.kind, text: [parsed.body.trim(), ...files.map(path => `附件：${path}`), ...labels].filter(Boolean).join("\n") });
    }
  }

  let answer = items[at].text.trim();
  if (answer.length + turns.reduce((length, turn) => length + turn.text.length, 0) > TEXT_BUDGET) {
    answer = excerpt(answer, 14_000);
    const replies = turns.filter(turn => turn.kind === "assistant");
    const reserve = Math.min(4000, replies.reduce((length, turn) => length + turn.text.length, 0));
    const spare = fitTurns(turns.filter(turn => turn.kind === "user"), TEXT_BUDGET - answer.length - reserve);
    fitTurns(replies, reserve + spare);
  }
  const parts = [IDEA_HEAD, ...turns.filter(turn => turn.text)
    .map(turn => `${turn.kind === "user" ? "用户" : "助手"}：\n${turn.text}`),
  "选中实现的回答：\n" + answer, formatReferences([...paths])];
  return [{ type: "text", text: parts.filter(Boolean).join("\n\n") }, ...pictures];
}
