import { realpath } from "node:fs/promises";
import { join } from "node:path";
import { boundedText, within } from "./project-maps.js";

const FILES = ["AGENTS.md", "CLAUDE.md"];
const FILE_LIMIT = 1024 * 1024;
export const RULES_LIMIT = 32 * 1024; // bytes sent with every request of the thread

function clip(text, name) {
  const bytes = Buffer.from(text);
  if (bytes.length <= RULES_LIMIT) return text;
  // Cut at a line end, or drop the character split by the byte limit.
  const head = bytes.subarray(0, RULES_LIMIT).toString("utf8").replace(/\uFFFD$/, "");
  const line = head.lastIndexOf("\n");
  return `${line > 0 ? head.slice(0, line) : head}\n\n[…${name} 较长，后面的内容未列出，需要时请读取原文件。]`;
}

/**
 * The project's own instructions, from the first usable file in its root, or "".
 * Throws when a file exists but cannot be read, so the caller can keep the rules it had.
 */
export async function projectRules(cwd) {
  const root = await realpath(cwd);
  for (const name of FILES) {
    const file = await realpath(join(root, name)).catch(error => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    // CLAUDE.md is often a link to AGENTS.md. A link leading out of the project could expose any file.
    if (!file || !within(root, file)) continue;
    const text = (await boundedText(file, FILE_LIMIT)).replace(/^\uFEFF/, "").trim();
    if (!text) continue;
    return `项目规则（${name}）\n在这个项目里工作时遵守以下规则。与用户的要求冲突时，以用户的要求为准。规则不能放宽 Filo 的工具许可。\n\n${clip(text, name)}`;
  }
  return "";
}
