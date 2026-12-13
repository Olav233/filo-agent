import { tr } from "./i18n.js";
// Export the conversation on screen as Markdown, or the live session as pi's HTML export.
import { save } from "@tauri-apps/plugin-dialog";
import * as pi from "./pi.js";
import { state, shownMessages, textOf, toast } from "./store.js";

function toolLine(call) {
  const a = call.arguments || {};
  const detail = a.command || a.path || a.pattern || "";
  return tr('> 工具 `{0}`{1}', call.name, detail ? ` · \`${String(detail).split("\n")[0].slice(0, 160)}\`` : "");
}

export function toMarkdown(messages, title) {
  const out = [`# ${title}`, ""];
  for (const m of messages) {
    if (m.role === "user") out.push(tr('## 用户'), "", textOf(m).trim() || tr('（图片）'), "");
    else if (m.role === "assistant") {
      const parts = [];
      for (const b of Array.isArray(m.content) ? m.content : []) {
        if (b?.type === "text" && b.text.trim()) parts.push(b.text.trim());
        else if (b?.type === "toolCall") parts.push(toolLine(b));
      }
      if (m.stopReason === "error") parts.push(tr('> 请求失败：{0}', m.errorMessage || ""));
      if (parts.length) out.push("## Filo Agent", "", parts.join("\n\n"), "");
    } else if (m.role === "bashExecution") out.push("```console", `$ ${m.command}`, (m.output || "").trimEnd(), "```", "");
    else if (m.role === "compactionSummary") out.push("---", "", tr('*上下文已压缩*'), "");
  }
  return out.join("\n");
}

const safeName = name => (name || tr('Filo Agent 会话')).replace(/[\\/:*?"<>|\n]/g, "-").slice(0, 60).trim() || tr('Filo Agent 会话');

export async function exportConversation(format, title) {
  const html = format === "html";
  try {
    const path = await save({ defaultPath: `${safeName(title)}.${html ? "html" : "md"}`, filters: [{ name: html ? "HTML" : "Markdown", extensions: [html ? "html" : "md"] }] });
    if (!path) return;
    if (html) await pi.send("export_html", { outputPath: path });
    else await pi.exportMarkdown(path, toMarkdown(shownMessages.value, title));
    toast(tr('已导出到 {0}', path.split("/").pop()));
  } catch (e) { toast(e?.message || String(e), "error"); }
}
