// Token counts, usage rows and the estimated make-up of a context.
import { toRaw } from "vue";
import { locale, tr } from "./i18n.js";

const digits = new Intl.NumberFormat("zh-CN");
export const count = n => Number.isFinite(n) ? digits.format(n) : "—";
export const short = n => Number.isFinite(n) && n >= 10000 ? new Intl.NumberFormat(locale.value, { notation:"compact", maximumFractionDigits:1 }).format(n) : count(n);
const buckets = () => [["input", tr('模型输入'), "var(--d-blue)"], ["output", tr('模型输出'), "var(--d-orange)"],
  ["cacheRead", tr('缓存读取'), "var(--d-teal)"], ["cacheWrite", tr('缓存写入'), "var(--d-yellow)"]];
export function tokenRowsFor(stats) {
  return buckets().map(([key, label, color]) => {
    const tokens = stats?.tokens;
    const value = tokens?.[key];
    const percent = Number.isFinite(value) && tokens?.total > 0 ? value / tokens.total * 100 : null;
    return { key, label, color, value, percent };
  });
}
function declaredToolsFor(messages) {
  const tools = new Map();
  for (const m of messages) {
    if (m.role !== "system") continue;
    for (const t of m.toolsRemoved || []) tools.delete(t.name);
    for (const t of m.toolsAdded || []) tools.set(t.name, t);
  }
  return [...tools.values()].sort((a, b) => a.name.localeCompare(b.name));
}

// Display-only attribution using a length-based fallback (4 characters per token,
// 4,800 character equivalents per image). Never use it to trigger compaction.
function contentLength(blocks) {
  if (typeof blocks === "string") return blocks.length;
  let chars = 0;
  for (const block of Array.isArray(blocks) ? blocks : []) {
    if (!block) continue;
    if (block.type === "text") chars += block.text?.length || 0;
    else if (block.type === "image" && !block.displayOnly) chars += 4800;
    else if (block.type === "thinking") chars += block.thinking?.length || 0;
    else if (block.type === "toolCall") chars += (block.name?.length || 0) + JSON.stringify(block.arguments || {}).length;
  }
  return chars;
}
export function compositionFor(messages) {
  const sizes = { messages: 0, results: 0, tools: 0, system: 0, project: 0, skills: 0 };
  const sections = new Map();
  for (const item of messages) {
    // Unwrap the live message: avoid rescanning history on each text delta.
    const m = toRaw(item);
    switch (m.role) {
      case "user": case "assistant": case "custom":
        sizes.messages += contentLength(m.content);
        // Core attaches a completed result to the proposal. Ignore progress and metadata.
        if (m.role === "assistant" && Array.isArray(m.content)) {
          for (const block of m.content) {
            if (block?.type === "toolCall" && block.coreResult) sizes.results += contentLength(block.coreResult.content);
          }
        }
        break;
      case "toolResult":
        sizes.results += contentLength(m.content); break;
      case "bashExecution":
        if (!m.excludeFromContext) sizes.results += (m.command?.length || 0) + (m.output?.length || 0);
        break;
      case "compactionSummary": case "branchSummary":
        sizes.messages += m.summary?.length || 0; break;
      case "system":
        sizes.system += contentLength(m.content);
        for (const [key, value] of Object.entries(m.sections || {})) {
          if (value == null) sections.delete(key); else sections.set(key, value);
        }
        break;
    }
  }
  for (const [key, text] of sections) {
    const group = key === "skills" ? "skills" : key === "project_context" ? "project" : "system";
    sizes[group] += text.length;
  }
  const declared = declaredToolsFor(messages);
  if (declared.length) sizes.tools = JSON.stringify(declared).length;
  for (const key of Object.keys(sizes)) sizes[key] = Math.ceil(sizes[key] / 4);
  return compositionRows(sizes);
}

export function compositionRows(sizes) {
  const groups = [
    ["messages", tr('对话消息'), "var(--d-blue)"], ["results", tr('工具结果'), "var(--d-orange)"], ["tools", tr('工具定义'), "var(--d-teal)"],
    ["system", tr('系统指令'), "var(--d-yellow)"], ["project", tr('项目指令'), "var(--d-purple)"], ["skills", tr('技能说明'), "var(--d-gray)"],
  ].map(([key, label, color]) => ({ key, label, color, tokens: sizes[key] })).filter(r => Number.isFinite(r.tokens) && r.tokens > 0);
  const total = groups.reduce((sum, r) => sum + r.tokens, 0);
  return groups.map(r => ({ ...r, percent: 100 * r.tokens / total }));
}
