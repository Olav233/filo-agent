// Project map (项目地图): a short, shared picture of a project that the project lead and its
// workers read at the start of every task, so they can go straight to the right files.
//
// Three parts:
// - an overview the core generates on each task start (folder tree, manifests and their
//   commands, languages);
// - the core's optional index of <project>/.filo/memory/*.md, paths only;
// - notes in <project>/.filo/context.md: sections the lead keeps up to date with
//   update_project_map (folders and files, conventions, cautions), plus 最近任务, which the core
//   writes when a requirement ends (project-maps.js). The user may edit the file.
//
// Each notes section carries the git commit it was written at. Lines that name a path changed
// since then (or no longer there) are marked 可能已过期 when the map is shown.
import { existsSync } from "node:fs";
import path from "node:path";

export const NOTES_FILE = path.join(".filo", "context.md");
// Sections the lead may write, in file order. 最近任务 belongs to the app.
export const SECTIONS = { dirs: "目录与文件", conventions: "约定", cautions: "注意事项" };
const TASKS = "最近任务";
const ORDER = [SECTIONS.dirs, SECTIONS.conventions, SECTIONS.cautions, TASKS];
export const SECTION_LIMIT = 1000; // characters one write may carry, so a single call cannot run away
// Like context compaction: once the lead's three sections pass NOTES_BUDGET together, the lead is
// told to rewrite them under NOTES_TARGET before its summary. The gap keeps it from compacting every task.
// 最近任务 is the app's and does not count.
export const NOTES_BUDGET = 2000;
export const NOTES_TARGET = 1200;
const MAP_LIMIT = 3500; // characters of the whole map in the prompt; a safety net, it is sent with every task
const TOPIC_LIMIT = 500;
export const SKIP = new Set(["node_modules", ".git", ".filo", "dist", "build", "target", "out", ".next", ".nuxt", ".venv", "venv", "__pycache__", "coverage", ".cache", ".idea", ".vscode"]);
const HEADER = "<!-- Filo 项目地图：项目主控在任务结束时更新前三节，app 记录「最近任务」。可以手动编辑；每节的 filo:commit 用来判断内容是否过期。 -->";

// ---------- notes file ----------

/** Sections of a notes file: [{ title, commit, body }] in file order. */
export function parseNotes(text) {
  const sections = [];
  let current = null;
  for (const line of String(text || "").split("\n")) {
    const heading = /^## (.+?)\s*$/.exec(line);
    if (heading) { current = { title: heading[1], commit: "", lines: [] }; sections.push(current); continue; }
    if (!current) continue;
    const mark = /^<!-- filo:commit (\w+) -->$/.exec(line.trim());
    if (mark) current.commit = mark[1];
    else current.lines.push(line);
  }
  return sections.map(s => ({ title: s.title, commit: s.commit, body: s.lines.join("\n").trim() }));
}

export function formatNotes(sections) {
  const known = ORDER.map(t => sections.find(s => s.title === t)).filter(Boolean);
  const extra = sections.filter(s => !ORDER.includes(s.title));
  const parts = [...known, ...extra].filter(s => s.body).map(s => `## ${s.title}\n${s.commit ? `<!-- filo:commit ${s.commit} -->\n` : ""}${s.body}`);
  return `${HEADER}\n\n${parts.join("\n\n")}\n`;
}

/** Characters in the lead's sections, the part compaction can shrink. */
export function notesSize(sections) {
  const lead = Object.values(SECTIONS);
  return sections.filter(s => lead.includes(s.title)).reduce((n, s) => n + s.body.length, 0);
}

/** What the lead is told when its sections are over budget, or "" when they fit. */
export function compactNotice(size) {
  if (size <= NOTES_BUDGET) return "";
  return `项目地图的目录与文件、约定、注意事项三节合计 ${size} 字，超过 ${NOTES_BUDGET} 字。这次任务的汇总之前，用 update_project_map 重写各节，三节合计压到 ${NOTES_TARGET} 字以内：合并重复的条目，删掉已过期的、只和某次任务有关的、从文件名或代码能直接看出来的内容，保留最容易让人出错的约定和注意事项。`;
}

// ---------- stale lines ----------

/** Paths a line names in backticks, e.g. `src/app.js` or `src/components/`. */
export function namedPaths(line) {
  return [...line.matchAll(/`([^`\s]+)`/g)].map(m => m[1].replace(/^\.\//, "")).filter(p => /[/.]/.test(p) && !/^https?:/.test(p) && !p.startsWith("-"));
}

/** The body with lines whose paths changed since the section was written marked. `changed` is a Set, or null without git. */
export function markStale(body, cwd, changed) {
  return body.split("\n").map(line => {
    const named = namedPaths(line);
    if (!named.length) return line;
    if (named.some(p => !existsSync(path.join(cwd, p)))) return `${line}（可能已过期：路径已不存在）`;
    if (changed && named.some(p => { const dir = p.replace(/\/$/, ""); return [...changed].some(f => f === dir || f.startsWith(dir + "/")); }))
      return `${line}（可能已过期：之后有改动）`;
    return line;
  }).join("\n");
}

// ---------- generated overview ----------

/** Folder tree two levels deep, with file counts for what lies below. */
export function tree(files, { lines: max = 60 } = {}) {
  const top = new Map(); // name -> { files, subdirs: Map }
  const rootFiles = [];
  for (const f of files) {
    const parts = f.split("/");
    if (parts.length === 1) { rootFiles.push(f); continue; }
    const t = top.get(parts[0]) || { count: 0, subs: new Map() };
    t.count++;
    if (parts.length > 2) t.subs.set(parts[1], (t.subs.get(parts[1]) || 0) + 1);
    else t.subs.set(parts[1], t.subs.get(parts[1]) ?? null); // a file directly inside
    top.set(parts[0], t);
  }
  const out = [];
  for (const [name, t] of [...top].sort(([a], [b]) => a.localeCompare(b))) {
    out.push(`${name}/ （${t.count} 个文件）`);
    const dirs = [...t.subs].filter(([, n]) => n !== null).sort(([a], [b]) => a.localeCompare(b));
    const direct = [...t.subs].filter(([, n]) => n === null).map(([n]) => n).sort();
    for (const [sub, n] of dirs.slice(0, 12)) out.push(`  ${sub}/ （${n}）`);
    if (dirs.length > 12) out.push(`  …另有 ${dirs.length - 12} 个文件夹`);
    if (direct.length) out.push(`  ${direct.slice(0, 8).join(", ")}${direct.length > 8 ? ` …共 ${direct.length} 个文件` : ""}`);
  }
  if (rootFiles.length) out.push(rootFiles.sort().slice(0, 20).join(", ") + (rootFiles.length > 20 ? ` …共 ${rootFiles.length} 个` : ""));
  return out.length > max ? [...out.slice(0, max), `…（已截断，共 ${out.length} 行）`] : out;
}

function readJson(file, read) { try { return JSON.parse(read(file)); } catch { return null; } }
function tomlName(file, read) {
  try { return /^\s*name\s*=\s*"([^"]+)"/m.exec(read(file))?.[1] || ""; } catch { return ""; }
}

/** Manifests at the root and one level down, with the commands they define. */
export function manifests(cwd, files, read) {
  const near = files.filter(f => f.split("/").length <= 2);
  const out = [];
  for (const f of near) {
    const base = path.basename(f), abs = path.join(cwd, f);
    if (base === "package.json") {
      const p = readJson(abs, read);
      if (!p) continue;
      const scripts = Object.entries(p.scripts || {}).slice(0, 8).map(([k, v]) => `    ${k}: ${String(v).slice(0, 80)}`);
      out.push(`- ${f}${p.name ? `（${p.name}）` : ""}${scripts.length ? "，脚本：\n" + scripts.join("\n") : ""}`);
    } else if (base === "Cargo.toml" || base === "pyproject.toml") {
      const name = tomlName(abs, read);
      out.push(`- ${f}${name ? `（${name}）` : ""}`);
    } else if (base === "go.mod") {
      try { out.push(`- ${f}（${/^module\s+(\S+)/m.exec(read(abs))?.[1] || ""}）`); } catch {}
    } else if (base === "Makefile" && !f.includes("/")) {
      try {
        const targets = [...read(abs).matchAll(/^([A-Za-z][\w-]*):/gm)].map(m => m[1]).slice(0, 8);
        out.push(`- Makefile${targets.length ? `，目标：${targets.join(", ")}` : ""}`);
      } catch {}
    } else if (["requirements.txt", "Gemfile", "pom.xml", "build.gradle", "CMakeLists.txt", "Dockerfile"].includes(base) && !f.includes("/")) {
      out.push(`- ${f}`);
    }
  }
  return out.slice(0, 10);
}

const LANG = { js: "JavaScript", mjs: "JavaScript", cjs: "JavaScript", ts: "TypeScript", tsx: "TypeScript", jsx: "JavaScript", vue: "Vue", svelte: "Svelte", py: "Python", rs: "Rust", go: "Go", java: "Java", kt: "Kotlin", swift: "Swift", rb: "Ruby", php: "PHP", cs: "C#", cpp: "C++", cc: "C++", c: "C", h: "C/C++", html: "HTML", css: "CSS", scss: "SCSS", md: "Markdown", tex: "LaTeX", sql: "SQL", sh: "Shell", dart: "Dart" };
export function languages(files) {
  const counts = new Map();
  for (const f of files) {
    const lang = LANG[path.extname(f).slice(1).toLowerCase()];
    if (lang) counts.set(lang, (counts.get(lang) || 0) + 1);
  }
  return [...counts].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([l, n]) => `${l} ${n}`);
}

// ---------- the map ----------

/**
 * The map as a prompt section. `role` "worker" leaves out 最近任务 (the lead's brief is enough).
 * Returns "" for a folder with nothing to show.
 */
export function renderProjectMap(cwd, { role, files, notes, topics = [], readManifest, stale }) {
  if (!files.length && !notes.length && !topics.length) return "";
  const parts = ["# 项目地图（Filo 维护）",
    "用它直接找到相关文件，不必先通读整个项目。改文件前仍要先读那个文件；标「可能已过期」的条目先核实。"];
  // Near the top so the cut at MAP_LIMIT never drops it.
  const notice = role === "lead" || role === "act" ? compactNotice(notesSize(notes)) : "";
  if (notice) parts.push(`注意：${notice}`);
  // Spend the budget on durable instructions before the generated manifests and tree.
  const priority = [SECTIONS.conventions, SECTIONS.cautions];
  for (const title of priority) {
    const body = notes.filter(s => s.title === title && s.body).map(s => stale(s)).join("\n");
    if (body) parts.push("", "## " + title, body.length <= SECTION_LIMIT ? body :
      body.slice(0, SECTION_LIMIT).replace(/[\uD800-\uDBFF]$/, "") + "\n…（本节有省略，先读 .filo/context.md 中的完整约束）");
  }
  if (topics.length) {
    parts.push("", "## 项目专题（按需用 read 读取相关文档，文件名仅供定位）");
    let remaining = TOPIC_LIMIT;
    for (const path of topics) {
      const line = "- `" + path + "`";
      if (line.length + 1 > remaining) {
        parts.push("…（更多专题见 .filo/memory/）");
        break;
      }
      parts.push(line);
      remaining -= line.length + 1;
    }
  }
  for (const s of notes) {
    if (!s.body || priority.includes(s.title) || (role === "worker" && s.title === TASKS)) continue;
    parts.push("", `## ${s.title}`, s.title === TASKS ? s.body : stale(s));
  }
  const langs = languages(files), mans = manifests(cwd, files, readManifest);
  const scope = topics.length ? "（不含 .filo/ 等忽略目录）" : "";
  const overview = [`共 ${files.length} 个文件${scope}${langs.length ? `；主要语言：${langs.join("，")}` : ""}。`];
  if (mans.length) overview.push("清单与命令：", ...mans);
  parts.push("## 概况（自动生成）", ...overview, "", "## 目录结构（自动生成，两层）", "```", ...tree(files), "```");
  if (!topics.length && !notes.some(s => s.title !== TASKS && s.body)) parts.push("", "（还没有目录说明、约定和注意事项。）");
  const text = parts.join("\n");
  const suffix = "\n…（地图已截断）";
  if (text.length <= MAP_LIMIT) return text;
  const prefix = text.slice(0, MAP_LIMIT - suffix.length);
  return prefix.slice(0, prefix.lastIndexOf("\n")) + suffix;
}

/** Install the map: a prompt section for the lead and workers, and the lead's update tool. */
