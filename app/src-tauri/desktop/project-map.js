// Project map (项目地图): a short, shared picture of a project that the project lead and its
// workers read at the start of every task, so they can go straight to the right files.
//
// Three parts:
// - an overview the extension generates on each task start (folder tree, manifests and their
//   commands, languages);
// - the core's optional index of <project>/.filo/memory/*.md, paths only;
// - notes in <project>/.filo/context.md: sections the lead keeps up to date with
//   update_project_map (folders and files, conventions, cautions), plus 最近任务, which the app
//   writes when a requirement ends (hub.rs record_project_task). The user may edit the file.
//
// Each notes section carries the git commit it was written at. Lines that name a path changed
// since then (or no longer there) are marked 可能已过期 when the map is shown.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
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

function git(cwd, args) {
  try {
    // quotePath=false keeps non-ASCII file names readable instead of octal-escaped.
    return execFileSync("git", ["-c", "core.quotePath=false", ...args], { cwd, encoding: "utf8", timeout: 5000, maxBuffer: 16 << 20, stdio: ["ignore", "pipe", "ignore"] });
  } catch { return null; }
}
const headCommit = cwd => git(cwd, ["rev-parse", "--short", "HEAD"])?.trim() || "";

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

export function readNotes(cwd) {
  try { return parseNotes(readFileSync(path.join(cwd, NOTES_FILE), "utf8")); } catch { return []; }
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

/** Replace one lead-written section; returns the text that was saved. */
export function writeSection(cwd, key, content) {
  const title = SECTIONS[key];
  if (!title) throw new Error(`未知的地图分节：${key}`);
  let body = String(content || "").trim();
  if (body.length > SECTION_LIMIT) throw new Error(`内容太长（${body.length} 字），每节不超过 ${SECTION_LIMIT} 字。请只保留最有用的条目。`);
  body = body.replace(/^#+ .*$/gm, "").trim(); // headings would split the section
  const sections = readNotes(cwd).filter(s => s.title !== title);
  sections.push({ title, commit: headCommit(cwd), body });
  mkdirSync(path.join(cwd, ".filo"), { recursive: true });
  writeFileSync(path.join(cwd, NOTES_FILE), formatNotes(sections));
  return body;
}

// ---------- stale lines ----------

/** Paths a line names in backticks, e.g. `src/app.js` or `src/components/`. */
export function namedPaths(line) {
  return [...line.matchAll(/`([^`\s]+)`/g)].map(m => m[1].replace(/^\.\//, "")).filter(p => /[/.]/.test(p) && !/^https?:/.test(p) && !p.startsWith("-"));
}

/** Files changed since `commit` (committed, staged, unstaged and new), or null without git. */
function changedSince(cwd, commit) {
  const diff = git(cwd, ["diff", "--name-only", commit]);
  if (diff === null) return null;
  const fresh = git(cwd, ["ls-files", "--others", "--exclude-standard"]) || "";
  return new Set([...diff.split("\n"), ...fresh.split("\n")].filter(Boolean));
}

/** The body with lines whose paths changed since the section was written marked. */
export function markStale(body, commit, cwd, changed = commit ? changedSince(cwd, commit) : null) {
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

function listFiles(cwd) {
  const tracked = git(cwd, ["ls-files", "--cached", "--others", "--exclude-standard"]);
  if (tracked !== null) {
    // --cached still lists files deleted from the working tree until the deletion is committed.
    const deleted = new Set((git(cwd, ["ls-files", "--deleted"]) || "").split("\n"));
    return tracked.split("\n").filter(f => f && !deleted.has(f) && !f.split("/").some(part => SKIP.has(part)));
  }
  const out = [];
  const walk = (dir, depth) => {
    if (out.length > 5000 || depth > 6) return;
    let entries = [];
    try { entries = readdirSync(path.join(cwd, dir), { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (SKIP.has(e.name) || e.name.startsWith(".") && e.isDirectory()) continue;
      const rel = dir ? `${dir}/${e.name}` : e.name;
      if (e.isDirectory()) walk(rel, depth + 1); else out.push(rel);
    }
  };
  walk("", 0);
  return out;
}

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
export function manifests(cwd, files, read = file => readFileSync(file, "utf8")) {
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
export function buildMap(cwd, { role = "lead" } = {}) {
  const files = listFiles(cwd);
  const notes = readNotes(cwd);
  return renderProjectMap(cwd, { role, files, notes });
}

export function renderProjectMap(cwd, { role, files, notes, topics = [], readManifest, stale = section => markStale(section.body, section.commit, cwd) }) {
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
export function installProjectMap(pi, role) {
  pi.on("before_agent_start", async event => {
    // A prompt section: pi re-sends it only when it changes, so prompt caching keeps working.
    if (!event.systemPromptOptions?.sections) return;
    try {
      const map = buildMap(process.cwd(), { role });
      if (map) event.systemPromptOptions.sections["project-map"] = map;
    } catch (e) { console.error("project map failed", e); }
  });
  if (role !== "lead") return;
  pi.registerTool({
    name: "update_project_map",
    label: "更新项目地图",
    description: "更新项目地图（.filo/context.md）的一节，下次任务的项目主控和执行 agent 会先读它。每次传这一节的完整新内容，会替换旧内容。",
    promptSnippet: "更新项目地图的一节（目录与文件、约定或注意事项）",
    // Writes only Filo's own map file, like update_plan changes only the card.
    annotations: { readOnlyHint: true },
    promptGuidelines: [
      "Before your final summary, if this task taught you something durable about the project, call update_project_map for the sections it affects; fix entries the map got wrong.",
      "Keep each section a short bullet list, one fact per line; name paths in backticks so stale entries can be detected; leave out anything that only mattered for this task or that file names and code already show.",
      `When the map or this tool says the sections are over ${NOTES_BUDGET} characters, rewrite them under ${NOTES_TARGET} in total before your final summary.`,
    ],
    parameters: {
      type: "object",
      properties: {
        section: { type: "string", enum: Object.keys(SECTIONS), description: "dirs：重要目录和文件各是做什么的；conventions：代码放在哪、怎么写的约定；cautions：容易出错、需要避开的地方" },
        content: { type: "string", description: `这一节的完整新内容，Markdown 列表，路径用反引号，不超过 ${SECTION_LIMIT} 字` },
      },
      required: ["section", "content"],
    },
    async execute(_id, params) {
      const saved = writeSection(process.cwd(), params.section, params.content);
      const size = notesSize(readNotes(process.cwd()));
      const notice = compactNotice(size);
      const text = `已更新项目地图「${SECTIONS[params.section]}」（${saved.length} 字，三节合计 ${size} 字）。${notice ? `\n${notice}` : ""}`;
      return { content: [{ type: "text", text }], details: {} };
    },
  });
}
