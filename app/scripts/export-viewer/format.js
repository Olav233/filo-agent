import { Marked } from "marked";
import { escapeHtml, highlight } from "../../src/lib/syntax.js";

// Only link to explicit external destinations. Never fetch Markdown images on open.
function link(href, label) {
  if (!/^(https?:\/\/|mailto:)/i.test(href || "")) return label;
  return `<a href="${escapeHtml(href)}" rel="noopener noreferrer" target="_blank">${label}</a>`;
}

const markdown = new Marked({
  gfm: true,
  renderer: {
    html({ text }) { return escapeHtml(text); },
    link({ href, tokens }) { return link(href, this.parser.parseInline(tokens)); },
    image({ href, text }) { return link(href, escapeHtml(text || href || "")); },
    heading({ tokens, depth }) {
      const level = Math.min(depth + 1, 6);
      return `<h${level}>${this.parser.parseInline(tokens)}</h${level}>`;
    },
    code({ text, lang }) {
      const language = lang?.trim().split(/\s+/)[0].toLowerCase() || "";
      return `<pre class="code" data-language="${escapeHtml(language)}"><code>${highlight(text, language)}</code></pre>`;
    },
  },
});

export function render(source) {
  return markdown.parse(source, { async: false });
}

export function summarize(entries) {
  const models = new Set();
  const keys = ["calls", "input", "output", "read", "write", "cost"];
  const stats = { user: 0, assistant: 0, tool: 0, compact: 0, branch: 0, custom: 0,
    calls: 0, input: 0, output: 0, read: 0, write: 0, cost: 0 };
  for (const entry of entries) {
    if (["user", "assistant", "tool", "compact", "branch", "custom"].includes(entry.kind)) stats[entry.kind]++;
    if (entry.kind !== "assistant") continue;
    if (entry.model) models.add(entry.model);
    for (const key of keys) stats[key] += Number(entry[key]) || 0;
  }
  return { ...stats, models: Array.from(models) };
}
