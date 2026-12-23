import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { promisify } from "node:util";
import { RpcError } from "./rpc.js";
import { compactNotice, formatNotes, markStale, NOTES_BUDGET, NOTES_FILE, NOTES_TARGET, notesSize,
  parseNotes, renderProjectMap, SECTION_LIMIT, SECTIONS, SKIP } from "../app/src-tauri/desktop/project-map.js";

const LIMIT = 64 * 1024;
const RECENT = "最近任务";
const ORDER = [...Object.values(SECTIONS), RECENT];
const git = promisify(execFile);
const date = new Intl.DateTimeFormat("sv-SE", { year: "numeric", month: "2-digit", day: "2-digit" });
const invalid = message => new RpcError(-32602, message);
const unavailable = message => new RpcError(-32001, message);
const within = (root, path) => {
  const name = relative(root, path);
  return name !== ".." && !name.startsWith(".." + sep) && !isAbsolute(name);
};

export const updateProjectMapTool = {
  name: "update_project_map", label: "更新项目地图", readOnly: true, sequential: true,
  description: "更新 .filo/context.md 的一节。每次传完整的新内容，覆盖这一节。",
  promptSnippet: "更新项目地图的目录与文件、约定或注意事项。",
  promptGuidelines: ["用列表记下值得保留的事实，路径用反引号。发现记载已经过期时请更正。",
    "常驻内容只写跨任务的事实、约定和约束。详细决策优先引用现有文档。需要保存专题时，用正常文件工具在 .filo/memory/ 下维护按主题命名的 Markdown 文件，遵守项目写入权限。临时要求只留在当前会话。",
    `三节超过 ${NOTES_BUDGET} 字时，请合并删减到 ${NOTES_TARGET} 字以内。`],
  parameters: { type: "object", required: ["section", "content"], properties: {
    section: { type: "string", enum: Object.keys(SECTIONS) },
    content: { type: "string", maxLength: SECTION_LIMIT },
  } },
};

async function checkedDirectory(cwd) {
  if (typeof cwd !== "string" || !isAbsolute(cwd) || await realpath(cwd).catch(() => null) !== cwd || !(await stat(cwd)).isDirectory()) {
    throw unavailable("项目目录已变更或不可用。");
  }
}

async function boundedText(file, limit = LIMIT) {
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > limit) throw unavailable("项目地图或清单的文件过大或不可用。");
    const bytes = Buffer.alloc(info.size + 1);
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
    if (bytesRead !== info.size) throw unavailable("文件内容已变化，请重试。");
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, bytesRead));
  } finally {
    await handle.close();
  }
}

// Only advertise local filenames. The normal file tools check permission for the body.
async function memoryTopics(cwd) {
  const folder = join(cwd, ".filo", "memory");
  try {
    if (!(await lstat(folder)).isDirectory() || await realpath(folder) !== folder) return [];
    const entries = await readdir(folder, { withFileTypes: true });
    return entries.filter(entry => entry.isFile() && /^[\p{L}\p{N}_][-\p{L}\p{M}\p{N}_. ()（）]{0,119}\.md$/iu.test(entry.name))
      .map(entry => ".filo/memory/" + entry.name).sort();
  } catch {
    // A missing or inaccessible optional folder must not hide the project constraints.
    return [];
  }
}

// Git discovers worktrees in ancestors as well as the current folder. A .git
// file is also valid. On ambiguous paths leave discovery to Git itself.
async function mayHaveGit(cwd) {
  if (process.env.GIT_DIR || process.env.GIT_WORK_TREE) return true;
  for (let dir = cwd; ; dir = dirname(dir)) {
    for (const marker of [".git", "HEAD"]) {
      try {
        await lstat(join(dir, marker));
        return true;
      } catch (error) {
        if (error.code !== "ENOENT") return true;
      }
    }
    if (dirname(dir) === dir) return false;
  }
}

async function gitOutput(cwd, args) {
  try {
    const { stdout } = await git("git", ["-c", "core.fsmonitor=false", "--no-optional-locks", ...args],
      { cwd, timeout: 2500, maxBuffer: 16 * 1024 * 1024, encoding: "utf8", windowsHide: true });
    return stdout;
  } catch { return null; }
}

async function projectFiles(cwd, tracked, deleted) {
  if (tracked !== null) {
    const removed = new Set((deleted ?? "").split("\0"));
    return [...new Set(tracked.split("\0"))].filter(file => file && !removed.has(file) && !file.split("/").some(part => SKIP.has(part)));
  }
  const files = [];
  const walk = async (directory, depth) => {
    if (depth > 6 || files.length >= 5000) return;
    const entries = await readdir(join(cwd, directory), { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (files.length >= 5000) break;
      if (SKIP.has(entry.name) || entry.isDirectory() && entry.name.startsWith(".")) continue;
      const path = directory ? `${directory}/${entry.name}` : entry.name;
      if (entry.isDirectory()) await walk(path, depth + 1);
      else if (entry.isFile()) files.push(path);
    }
  };
  await walk("", 0);
  return files;
}

function replaceSection(text, title, body, commit = "") {
  if (!text.trim()) return formatNotes([{ title, commit, body }]);
  const lines = text.replace(/\r\n/g, "\n").trimEnd().split("\n");
  const start = lines.findIndex(line => line.trimEnd() === `## ${title}`);
  const laterSection = start < 0 ? lines.findIndex(line => line.startsWith("## ") && ORDER.indexOf(line.slice(3).trimEnd()) > ORDER.indexOf(title))
    : lines.findIndex((line, index) => index > start && line.startsWith("## "));
  const from = start >= 0 ? start : laterSection >= 0 ? laterSection : lines.length;
  const before = lines.slice(0, from).join("\n").trimEnd();
  const after = laterSection < 0 ? "" : lines.slice(laterSection).join("\n");
  const section = body ? `## ${title}\n${commit ? `<!-- filo:commit ${commit} -->\n` : ""}${body}` : "";
  return [before, section, after].filter(Boolean).join("\n\n") + "\n";
}

export class ProjectMaps {
  #writes = new Map();

  async read(cwd) {
    await checkedDirectory(cwd);
    const file = join(cwd, NOTES_FILE);
    let text = "";
    try {
      const folder = dirname(file);
      if (await realpath(folder) !== folder || !(await lstat(folder)).isDirectory()) throw unavailable("项目地图目录位置不符。");
      if (!(await lstat(file)).isFile() || await realpath(file) !== file) throw unavailable("项目地图文件位置不符。");
      text = await boundedText(file);
    } catch (error) {
      if (error.code !== "ENOENT") throw error instanceof RpcError ? error : unavailable("无法读取项目地图。");
    }
    return { text, revision: createHash("sha256").update(text).digest("hex") };
  }

  #change(cwd, transform, signal) {
    const operation = (this.#writes.get(cwd) ?? Promise.resolve()).catch(() => {}).then(async () => {
      signal?.throwIfAborted();
      const current = await this.read(cwd);
      const text = await transform(current);
      if (Buffer.byteLength(text) > LIMIT) throw invalid("项目地图太长，请精简到 64 KB 以内。");
      const file = join(cwd, NOTES_FILE);
      const folder = dirname(file);
      if (text === current.text) return current;
      await mkdir(folder).catch(error => { if (error.code !== "EEXIST") throw error; });
      if (await realpath(folder) !== folder) throw unavailable("项目地图目录位置不符。");
      const temp = join(folder, `.context-${randomUUID()}.tmp`);
      try {
        const mode = await stat(file).then(info => info.mode & 0o777, error => {
          if (error.code === "ENOENT") return 0o600;
          throw error;
        });
        await writeFile(temp, text, { flag: "wx", mode });
        if ((await this.read(cwd)).revision !== current.revision) throw unavailable("项目地图已更新，请重新打开后再编辑。");
        signal?.throwIfAborted();
        await rename(temp, file);
        return { text, revision: createHash("sha256").update(text).digest("hex") };
      } finally {
        await rm(temp, { force: true }).catch(() => {});
      }
    });
    this.#writes.set(cwd, operation);
    const clear = () => { if (this.#writes.get(cwd) === operation) this.#writes.delete(cwd); };
    operation.then(clear, clear);
    return operation;
  }

  save(cwd, text, revision) {
    if (typeof text !== "string" || Buffer.byteLength(text) > LIMIT) throw invalid("项目地图太长，请精简到 64 KB 以内。");
    return this.#change(cwd, current => {
      if (current.revision !== revision) throw unavailable("项目地图已更新，请重新打开后再编辑。");
      return text.trim() ? text.trimEnd() + "\n" : "";
    });
  }

  async update(cwd, args, signal) {
    const title = Object.hasOwn(SECTIONS, args?.section) ? SECTIONS[args.section] : null;
    if (!title || typeof args.content !== "string" || args.content.length > SECTION_LIMIT) throw invalid("请选择地图分节并填写完整内容。");
    const body = args.content.replace(/^#+ .*$/gm, "").trim();
    const saved = await this.#change(cwd, async ({ text }) => {
      const commit = await mayHaveGit(cwd) ? (await gitOutput(cwd, ["rev-parse", "--short", "HEAD"]))?.trim() : "";
      return replaceSection(text, title, body, /^[a-f0-9]{7,64}$/i.test(commit) ? commit : "");
    }, signal);
    const notice = compactNotice(notesSize(parseNotes(saved.text)));
    return [`已更新项目地图「${title}」。`, notice].filter(Boolean).join("\n");
  }

  record(cwd, title, changes) {
    const clean = value => value.replace(/[\r\n`]+/g, " ").trim();
    const files = [...new Set(changes)].map(file => clean(within(cwd, file) ? relative(cwd, file).split(sep).join("/") : file));
    const listed = files.slice(0, 6).filter(Boolean).map(file => `\`${file}\``).join(", ");
    const suffix = listed ? ` — ${listed}${files.length > 6 ? ` 等 ${files.length} 个` : ""}` : "";
    const entry = `- ${date.format(new Date())} ${clean(title).slice(0, 60)}${suffix}`;
    return this.#change(cwd, ({ text }) => {
      const previous = parseNotes(text).find(section => section.title === RECENT)?.body ?? "";
      const old = previous.split("\n").filter(line => line.startsWith("- ")).slice(0, 4);
      return replaceSection(text, RECENT, [entry, ...old].join("\n"));
    });
  }

  async context(cwd, role) {
    const gitAvailable = await mayHaveGit(cwd);
    const query = args => gitAvailable ? gitOutput(cwd, args) : null;
    const [current, tracked, deleted, topics] = await Promise.all([this.read(cwd),
      query(["ls-files", "-z", "--cached", "--others", "--exclude-standard"]),
      query(["ls-files", "-z", "--deleted"]), memoryTopics(cwd)]);
    const notes = parseNotes(current.text);
    const files = await projectFiles(cwd, tracked, deleted);
    const manifestNames = new Set(["package.json", "Cargo.toml", "pyproject.toml", "go.mod", "Makefile"]);
    const manifestPaths = files.filter(file => file.split("/").length <= 2 && manifestNames.has(basename(file))).slice(0, 40);
    const readManifest = new Map(await Promise.all(manifestPaths.map(async file => {
      const path = join(cwd, file);
      if (!within(cwd, path) || await realpath(path).catch(() => null) !== path) return [path, undefined];
      return [path, await boundedText(path, 256 * 1024).catch(() => undefined)];
    })));
    const commits = [...new Set(notes.map(section => section.commit))].filter(id => /^[a-f0-9]{7,64}$/i.test(id));
    const changed = new Map(await Promise.all(commits.map(async id => [id,
      await query(["diff", "--name-only", "-z", "--relative", "--no-ext-diff", "--no-textconv", id, "--"])])));
    // Untracked files also mark paths mentioned in an older section.
    const fresh = commits.length ? await query(["ls-files", "-z", "--others", "--exclude-standard"]) : null;
    return renderProjectMap(cwd, { role, files, notes, topics, readManifest: path => readManifest.get(path),
      stale: section => {
        const diff = changed.get(section.commit);
        const paths = diff == null ? null : new Set((diff + (fresh ?? "")).split("\0").filter(Boolean));
        return markStale(section.body, "", cwd, paths);
      },
    });
  }
}
