import { tr } from "./i18n.js";
// Code mode sends file attachments as `@path` lines at the end of the message,
// where the agent's tools can read them. Chat mode has no tools, so text files are
// inlined as `<file path="...">` blocks. The UI turns both back into file tiles.
export const textOf = m => typeof m?.content === "string" ? m.content : (m?.content || []).filter(b => b?.type === "text").map(b => b.text).join("\n");
export const imagesOf = m => Array.isArray(m?.content) ? m.content.filter(b => b?.type === "image") : [];

export const quotePath = p => /\s/.test(p) ? `"${p}"` : p;
const TOKEN = /^@(?:"([^"]+)"|(\S+))$/;

export function relativePath(path, cwd) {
  if (/^(?:[a-z]:[/\\]|\\\\)/i.test(path)) {
    const base = (cwd || '').replaceAll('\\', '/').replace(/\/$/, '');
    const value = path.replaceAll('\\', '/');
    if (base && value.toLowerCase().startsWith(base.toLowerCase() + '/')) return value.slice(base.length + 1);
  }
  return cwd && path.startsWith(cwd + "/") ? path.slice(cwd.length + 1) : path;
}
export function absolutePath(path, cwd) {
  return /^(?:[a-z]:[/\\]|\\\\)/i.test(path) || path.startsWith("/") || !cwd ? path : `${cwd.replace(/\/$/, "")}/${path}`;
}

export function joinAttachments(body, paths) {
  if (!paths.length) return body;
  return [body.trimEnd(), paths.map(p => "@" + quotePath(p)).join("\n")].filter(Boolean).join("\n\n");
}

const escapeAttr = s => s.replace(/&/g, "&amp;").replace(/"/g, "&quot;");
const unescapeAttr = s => s.replace(/&quot;/g, '"').replace(/&amp;/g, "&");
const FILE_BLOCK = /<file path="([^"]*)">\n([\s\S]*?)\n<\/file>/g;

/** Chat mode: append each { path, text } as a file block. */
export function joinInlineFiles(body, files) {
  const blocks = files.map(f => `<file path="${escapeAttr(f.path)}">\n${f.text.replace(/\n$/, "")}\n</file>`);
  return [body.trimEnd(), ...blocks].filter(Boolean).join("\n\n");
}

function splitInlineFiles(text) {
  const matches = [...text.matchAll(FILE_BLOCK)];
  for (let k = 0; k < matches.length; k++) {
    const start = matches[k].index, before = text.slice(0, start);
    if (before.trim() && !/\n[ \t]*\n\s*$/.test(before)) continue;
    if (text.slice(start).replace(FILE_BLOCK, "").trim()) continue;
    const inline = matches.slice(k).map(m => ({ path: unescapeAttr(m[1]), text: m[2] }));
    return { body: before.trimEnd(), paths: inline.map(f => f.path), inline };
  }
  return null;
}

/** Split trailing attachments off a message: { body, paths, inline }. */
export function splitAttachments(text) {
  text = String(text || "");
  if (text.includes("<file path=\"")) {
    const found = splitInlineFiles(text);
    if (found) return found;
  }
  const lines = String(text || "").split("\n");
  const paths = [];
  let i = lines.length - 1;
  while (i >= 0 && !lines[i].trim()) i--;
  for (; i >= 0; i--) {
    const m = TOKEN.exec(lines[i].trim());
    if (!m) break;
    paths.unshift(m[1] || m[2]);
  }
  if (!paths.length || (i >= 0 && lines[i].trim())) return { body: text, paths: [], inline: [] };
  return { body: lines.slice(0, Math.max(i, 0)).join("\n").trimEnd(), paths, inline: [] };
}

const TYPES = [
  [/\.(js|mjs|cjs|ts|tsx|jsx|vue|svelte)$/i, "代码", "#3b82f6"],
  [/\.(py|rb|go|rs|java|kt|swift|c|cc|cpp|h|hpp|cs|php|lua|sh|zsh|bash|sql)$/i, "代码", "#6366f1"],
  [/\.(html?|css|scss|less)$/i, "网页", "#f97316"],
  [/\.(json|ya?ml|toml|xml|ini|env|lock|csv|tsv)$/i, "数据", "#10b981"],
  [/\.(md|mdx|txt|rst|log)$/i, "文本", "#64748b"],
  [/\.pdf$/i, "PDF", "#ef4444"],
  [/\.(docx?|rtf|pages)$/i, "文档", "#2563eb"],
  [/\.(xlsx?|numbers)$/i, "表格", "#16a34a"],
  [/\.(pptx?|key)$/i, "演示", "#ea580c"],
  [/\.(png|jpe?g|gif|webp|svg|heic|bmp|ico)$/i, "图片", "#a855f7"],
  [/\.(zip|tar|gz|tgz|rar|7z|dmg)$/i, "压缩包", "#a16207"],
  [/\.(mp4|mov|mp3|wav|m4a)$/i, "媒体", "#db2777"],
];
export function fileKind(path, dir = false) {
  const name = path.replace(/[/\\]$/, "").split(/[/\\]/).pop() || path;
  if (dir) return { name, label: tr("文件夹"), ext: "", color: "#d4a017", dir: true };
  const ext = /\.([a-z0-9]{1,5})$/i.exec(name)?.[1]?.toUpperCase() || "";
  const type = TYPES.find(([re]) => re.test(name));
  return { name, label: type ? tr(type[1]) : (ext ? tr("{0} 文件", ext) : tr("文件")), ext, color: type?.[2] || "#8f8b85", dir: false };
}
export function formatSize(bytes) {
  if (!bytes) return "";
  const units = ["B", "KB", "MB", "GB"];
  let i = 0, n = bytes;
  while (n >= 1024 && i < units.length - 1) { n /= 1024; i++; }
  return `${n < 10 && i ? n.toFixed(1) : Math.round(n)} ${units[i]}`;
}
