// The hub picks projects by their notes (description and aliases). Projects in
// the workspace folder are registered in <root>/.filo/workspace.json (hub.rs).
// A new folder is registered only when the user agrees: the queue below reports
// new folders once they have settled and the app asks (NewProjects.vue).
//
// Registered projects without a description get one in the background, using
// recent conversation context when the file list is insufficient.
//
// Generated notes never replace an existing description; only an explicit
// request (重新生成) does. The model runs in a one-off pi process ("note" mode:
// no tools, no session file).
//
// Dependencies are passed in, so this also runs under node/bun against fakes or real pi.

import { tr } from "./i18n.js";

const TRIED = "pi.desktop.notedProjects"; // conversation notes tried, by path
// Retry older blanks once under the new description rules.
const FILES_TRIED = "pi.desktop.projectNoteAttempts";
const RETRY_AFTER = 24 * 3600 * 1000;
const RETRY_FAILURE = 10 * 60 * 1000;
const textOf = m => (typeof m?.content === "string" ? m.content : Array.isArray(m?.content) ? m.content.filter(b => b?.type === "text").map(b => b.text).join("\n") : "").trim();
const baseName = p => p.split("/").filter(Boolean).pop() || p;

/** User and assistant text of a conversation, clipped for a short prompt. */
export function transcript(messages, limit = 6000) {
  const lines = [];
  let size = 0;
  for (const m of messages || []) {
    if (m.role !== "user" && m.role !== "assistant") continue;
    let text = textOf(m).replace(/^\[项目回报\][\s\S]*/, "");
    if (!text) continue;
    if (text.length > 800) text = text.slice(0, 800) + "…";
    const line = `${m.role === "user" ? "用户" : "助手"}：${text}`;
    if (size + line.length > limit) break;
    lines.push(line);
    size += line.length;
  }
  return lines.join("\n\n");
}

/** A reply with an empty description means the model had insufficient context. */
export function parseNote(reply) {
  const match = /\{[\s\S]*\}/.exec(String(reply || ""));
  if (!match) return null;
  let data;
  try { data = JSON.parse(match[0]); } catch { return null; }
  if (typeof data?.description !== "string") return null;
  const description = data.description.trim().slice(0, 80);
  const aliases = (Array.isArray(data.aliases) ? data.aliases : [])
    .filter(a => typeof a === "string").map(a => a.trim()).filter(Boolean).slice(0, 3);
  return { description, aliases };
}

/** The prompt for a note from the project's files. */
export function briefMessage(brief) {
  return [
    `项目文件夹：${brief.name}`,
    brief.entries?.length ? `顶层文件：\n${brief.entries.join("\n")}` : "",
    brief.manifest ? `清单文件 ${brief.manifest}` : "",
    brief.readme ? `README：\n${brief.readme}` : "",
  ].filter(Boolean).join("\n\n");
}

function readJSON(storage, key, fallback) {
  try { return JSON.parse(storage.getItem(key) || "null") ?? fallback; } catch { return fallback; }
}
function writeJSON(storage, key, value) {
  try { storage.setItem(key, JSON.stringify(value)); } catch {}
}
const tried = storage => new Set(readJSON(storage, TRIED, []));
function markTried(storage, path) {
  const set = tried(storage);
  set.add(path);
  writeJSON(storage, TRIED, [...set].slice(-500));
}

/** Ask a one-off pi process for a note. */
async function ask(deps, message) {
  const client = deps.createClient(`note-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`);
  let last;
  let settle;
  const settled = new Promise(resolve => { settle = resolve; });
  const off = client.onRecord(r => {
    if (r.type === "message_end" && r.message?.role === "assistant") last = r.message;
    if (r.type === "agent_settled" || r.type === "__exit") settle(r);
  });
  let timer;
  try {
    await client.start({ cwd: deps.cwd, mode: "note" });
    if (deps.selectModel) await deps.selectModel(client);
    const accepted = await client.send("prompt", { message });
    if (accepted?.disposition === "handled") throw new Error(tr('项目说明请求没有启动。'));
    const finished = await Promise.race([settled, new Promise(resolve => { timer = setTimeout(resolve, deps.timeout ?? 120000); })]);
    if (!finished) throw new Error(tr('等待模型生成项目说明超时。'));
    if (finished.type === "__exit") throw new Error(tr('生成项目说明的进程提前退出。'));
    if (finished.aborted) throw new Error(tr('项目说明生成已取消。'));
    if (finished.modelError || last?.stopReason === "error") {
      const detail = finished.modelError || last?.errorMessage || "";
      const code = /(?:^|[:：]\s*|\b(?:HTTP\s+|status(?: code)?\s*[:=]?\s*))([45]\d{2})\b/i.exec(detail)?.[1];
      throw new Error(code ? tr('项目说明的模型请求失败（HTTP {0}）。', code) : tr('项目说明的模型请求失败。请检查中控模型与连接。'));
    }
    return parseNote(textOf(last));
  } finally {
    clearTimeout(timer);
    off();
    await client.dispose().catch(() => {});
  }
}

/**
 * Describe a project from its files. Returns { status, note? }:
 * "saved", "kept", "empty", "insufficient", "unsettled" or "failed".
 * `force` replaces an existing description (the settings page's 重新生成).
 */
export async function describeFromFiles(path, deps, { force = false, hasDescription = false } = {}) {
  const brief = await deps.projectBrief(path);
  if (!brief.stable && !force) return { status: "unsettled" };
  const prompt = briefMessage(brief);
  let note;
  if (!brief.empty) {
    note = await ask(deps, prompt);
    if (!note) return { status: "failed" };
  }
  if (!note?.description && deps.readLatestMessages) {
    const text = transcript(await deps.readLatestMessages(path));
    if (text) {
      note = await ask(deps, prompt + "\n\n对话节选：\n" + text);
      if (!note) return { status: "failed" };
    }
  }
  if (!note?.description) {
    if (brief.empty && !note) return { status: "empty" };
    const hasDocuments = brief.entries?.some(name => /\.(docx?|pdf|tex|odt)$/i.test(name));
    if (!hasDocuments || hasDescription) return { status: "insufficient" };
    const name = [...brief.name].slice(0, 48).join("");
    note = { description: tr('「{0}」相关的文档资料。', name), aliases: [] };
  }
  const saved = await deps.saveProjectNote(path, note.description, note.aliases, "generated", force);
  return saved ? { status: "saved", note: { path, ...note } } : { status: "kept" };
}

/**
 * Write the hub note for a registered project with no description from a conversation.
 *
 * deps: createClient, workspaceIndex, saveProjectNote,
 *       cwd (where the note process runs), storage (localStorage-like),
 *       selectModel(client)?, timeout?
 * `force` writes over an existing description (the settings page's 重新生成).
 */
export async function describeProject(path, messages, deps, { force = false } = {}) {
  if (!path || (!force && tried(deps.storage).has(path))) return null;
  const text = transcript(messages);
  if (!text) return null;
  const index = await deps.workspaceIndex();
  const known = index.find(p => p.path === path);
  if (!known || known.excluded || known.missing || known.registered === false) return null;
  if (known.description && !force) { markTried(deps.storage, path); return null; }

  const message = [
    `项目文件夹：${baseName(path)}`,
    known?.summary ? `README / package 简介：${known.summary}` : "",
    "对话节选：",
    text,
  ].filter(Boolean).join("\n\n");
  const note = await ask(deps, message);
  if (!note?.description) return null;
  // Saved only if the project still has no description (the user may have written one meanwhile).
  const saved = await deps.saveProjectNote(path, note.description, note.aliases, "generated", force);
  if (saved) markTried(deps.storage, path);
  return saved ? { path, ...note } : null;
}

/**
 * Keeps the workspace file aligned and fills in missing descriptions.
 *
 * align({ force, wait }) asks the Rust side to align (at most every few seconds
 * unless forced) and returns the project list. Registered projects without a
 * description are queued and described one at a time; `wait` (ms) waits for
 * the queue, at most that long, before returning. Unregistered folders are
 * reported through onFound(found, pending) once they have settled: `found` are
 * { path, name, empty } for settled folders, `pending` all unregistered paths.
 *
 * deps: everything describeFromFiles needs, plus workspaceIndex,
 *       ready()? (false while there is no model to ask yet),
 *       readLatestMessages(path)?, onDescribed(notes)?, onBusy(paths)?, onFound(found, pending)?,
 *       now()?, throttle?, settleDelay?
 */
export function createNoteQueue(deps) {
  const now = deps.now || Date.now;
  const throttle = deps.throttle ?? 5000;
  let lastAlign = 0;
  let lastIndex = null;
  let aligning = null;
  let running = null;
  let retryTimer = null;
  const busy = new Set();
  const queued = [];

  const setBusy = () => deps.onBusy?.([...busy, ...queued]);
  const triedFiles = () => readJSON(deps.storage, FILES_TRIED, {});
  const due = p => now() >= (triedFiles()[p.path] ?? 0);
  const retryAt = (path, delay) => writeJSON(deps.storage, FILES_TRIED, { ...triedFiles(), [path]: now() + delay });

  function retryLater() {
    if (retryTimer) return;
    retryTimer = setTimeout(() => { retryTimer = null; align({ force: true }).catch(() => {}); }, deps.settleDelay ?? 8000);
  }

  async function drain() {
    const done = [];
    let unsettled = false;
    while (queued.length) {
      const path = queued.shift();
      busy.add(path);
      setBusy();
      try {
        const result = await describeFromFiles(path, deps);
        if (result.status === "unsettled") unsettled = true;
        else if (result.status !== "empty") retryAt(path, result.status === "failed" ? RETRY_FAILURE : RETRY_AFTER);
        if (result.status === "saved") done.push(result.note);
      } catch (e) {
        // No model or pi did not start: try again in ten minutes rather than on every focus.
        console.warn("project note failed", path, e);
        retryAt(path, RETRY_FAILURE);
      } finally {
        busy.delete(path);
        setBusy();
      }
    }
    if (unsettled) retryLater();
    if (done.length) deps.onDescribed?.(done);
  }

  // New folders: ask about them once nothing in them has changed for a while.
  let discovering = null;
  async function discover(index) {
    const pending = index.filter(p => p.registered === false && !p.missing);
    const found = [];
    let unsettled = false;
    for (const p of pending) {
      try {
        const brief = await deps.projectBrief(p.path);
        if (brief.stable) found.push({ path: p.path, name: p.name, empty: brief.empty });
        else unsettled = true;
      } catch {}
    }
    if (unsettled) retryLater();
    deps.onFound?.(found, pending.map(p => p.path));
  }

  function enqueue(index) {
    if (deps.onFound && !discovering) discovering = discover(index).finally(() => { discovering = null; });
    if (deps.ready && !deps.ready()) return;
    for (const p of index) {
      if (p.registered === false || p.description || p.excluded || p.missing || !due(p)) continue;
      if (busy.has(p.path) || queued.includes(p.path)) continue;
      queued.push(p.path);
    }
    setBusy();
    if (queued.length && !running) running = drain().finally(() => { running = null; });
  }

  async function align({ force = false, wait = 0 } = {}) {
    if (!force && lastIndex && now() - lastAlign < throttle) { enqueue(lastIndex); return lastIndex; }
    aligning ??= deps.workspaceIndex().finally(() => { aligning = null; });
    const index = await aligning;
    lastAlign = now();
    lastIndex = index;
    enqueue(index);
    if (wait && running) {
      let timer;
      await Promise.race([running, new Promise(resolve => { timer = setTimeout(resolve, wait); })]);
      clearTimeout(timer);
      return deps.workspaceIndex();
    }
    return index;
  }

  return { align, idle: () => Promise.all([running, discovering]), busy: () => [...busy, ...queued] };
}
