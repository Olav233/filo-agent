import { tr } from "./i18n.js";
// Dispatcher agents (docs/dispatcher.md): a project lead per requirement the
// hub hands out, and the worker agents each lead spawns. Every agent is its own
// pi process in the project folder, run in the background next to the main view.
//
// - Readonly workers run in the "plan" approval mode and may run in parallel.
// - Modify workers run one at a time per project folder.
// - Approvals, the lead's questions and other extension dialogs from these
//   processes are collected in `dispatch.requests` for the UI to answer.
// - When a lead finishes, its summary goes back to the hub through onReport.
//
// Dependencies are injected (configure) so this module also runs under node
// with real pi processes in tests.
import { selectTaskModel, TaskModelError } from "./taskModels.js";
import { MAX_TASK_WORKERS, taskWorkerLimit } from "./workerLimits.js";
import { reactive } from "vue";
import { diffStats, resolvePath, mergeChange } from "./changes.js";
import { joinAttachments, splitAttachments } from "./attachments.js";
import { hasPins, pinList } from "../../src-tauri/desktop/pins.js";
import { createFileLocks } from "./fileLocks.js";

const deps = {
  createClient: null, // (procId) => pi client (see pi.js createClient)
  model: (_role, _cwd) => null, // { provider, id } a lead or worker in that project should use
  fallback: () => "",
  thinking: (_role, _cwd) => null,
  home: () => "",
  approval: () => "full", // approval mode for leads and modify workers
  desktopExtension: null,
  onReport: () => {}, // (requirement, text) when a lead finishes
  onActivity: () => {}, // (requirement) when visible progress changes
  notify: () => {}, // (title, body)
  onQuota: () => {}, // (statusText) an agent's quota report for the model it uses
  load: () => null, // persisted requirements (object)
  save: () => {},
  maxAgents: MAX_TASK_WORKERS + 1, // background processes; the main view keeps one more
};

export const dispatch = reactive({
  requirements: {}, // id -> requirement (see newRequirement)
  requests: [], // dialogs waiting for the user, oldest first
  busySessions: [], // session files a background agent is writing
});

const live = new Map(); // requirement id -> running lead state (not reactive)
// Files a requirement is changing stay locked until it ends (fileLocks.js). Waits show on its card.
const locks = createFileLocks({ onChange: () => {
  for (const r of Object.values(dispatch.requirements)) {
    if (!live.has(r.id) && !r.lockWait?.length) continue;
    const waits = locks.waiting(r.id).map(w => ({ path: relative(w.path, r.project.path), title: w.holder?.title || "" }));
    if (JSON.stringify(waits) === JSON.stringify(r.lockWait || [])) continue;
    r.lockWait = waits;
    deps.onActivity(r);
  }
} });
const clip = (text, n) => (text.length > n ? text.slice(0, n) + "…" : text);
const firstLine = text => String(text || "").trim().split("\n")[0].slice(0, 60);
// A short label for lists and session names: the hub's title, else the requirement's first clause.
function shortTitle(title, requirement) {
  const t = String(title || "").trim().split("\n")[0];
  if (t) return clip(t, 30);
  const line = firstLine(requirement);
  const cut = line.search(/[。；;，,：:]/);
  return cut > 3 && cut <= 30 ? line.slice(0, cut) : clip(line, 30);
}
const textOf = m => (Array.isArray(m?.content) ? m.content.filter(b => b?.type === "text").map(b => b.text).join("\n") : String(m?.content || "")).trim();

export function configure(options) {
  Object.assign(deps, options);
  const saved = deps.load();
  if (saved && typeof saved === "object") {
    for (const r of Object.values(saved)) {
      if (!r?.id || !r.project?.path) continue;
      // Processes do not survive an app restart.
      const status = ["starting", "running"].includes(r.status) ? "interrupted" : r.status;
      const workers = (Array.isArray(r.workers) ? r.workers : []).map(w => ({ ...w, activity: "", status: ["queued", "starting", "running"].includes(w.status) ? "stopped" : w.status }));
      const grouped = new Map();
      for (const f of Array.isArray(r.files) ? r.files : []) {
        if (!f || typeof f.path !== "string" || !f.path) continue;
        const path = resolvePath(f.path,r.project.path,deps.home());
        const row = grouped.get(path) || {path,add:0,del:0,by:[]};
        mergeChange(row,f);
        row.by = [...new Set([...row.by,...(Array.isArray(f.by) ? f.by : [])])];
        grouped.set(path,row);
      }
      const files = [...grouped.values()];
      dispatch.requirements[r.id] = { ...r, workerLimit: taskWorkerLimit(r.workerLimit), status, activity: "", workers, files };
    }
  }
}

function persist() {
  const keep = Object.values(dispatch.requirements)
    .sort((a, b) => b.created - a.created).slice(0, 200)
    .map(({ id, title, requirement, project, hubSession, sessionId, sessionFile, status, phase, unread, summary, error, created, dispatched, finished, workerLimit, workers, model, files, skills, mcp, missingSkills, plan }) =>
      ({ id, title, requirement: clip(requirement || "", 2000), project, hubSession, sessionId, sessionFile, status, phase, unread, summary: clip(summary || "", 4000), error, created, dispatched, finished, model, workerLimit, skills, mcp, missingSkills, plan,
        files: (files || []).slice(0, 300),
        // Kept so a follow-up after a restart numbers new workers after the old ones.
        workers: workers.map(({ n, kind, title, task, status, sessionFile, model, error }) => ({ n, kind, title, task: clip(task || "", 300), status, sessionFile, model, error })) }));
  try { deps.save(Object.fromEntries(keep.map(r => [r.id, r]))); } catch {}
}

// ---------- process slots ----------

// Grant the process, task and write slots together so blocked jobs hold no slots.
const active = new Set();
const waiting = [];

function canStart(slot) {
  if (active.size >= deps.maxAgents) return false;
  const running = [...active];
  if (slot.role === "lead") {
    // Leave room for a worker when every running lead is waiting for delegation.
    return running.filter(s => s.role === "lead").length < deps.maxAgents - 1;
  }
  if (slot.writePath && running.some(s => s.writePath === slot.writePath)) return false;
  return running.filter(s => s.role === "worker" && s.task === slot.task).length < slot.task.workerLimit;
}

function drainSlots() {
  for (const entry of [...waiting]) {
    const cancelled = entry.owner.closed;
    if (!cancelled && !canStart(entry)) continue;
    waiting.splice(waiting.indexOf(entry), 1);
    if (cancelled) entry.reject(new Error(tr('需求已停止')));
    else {
      active.add(entry);
      entry.resolve(() => {
        active.delete(entry);
        drainSlots();
      });
    }
  }
}

function acquire(slot) {
  return new Promise((resolve, reject) => {
    waiting.push({ ...slot, resolve, reject });
    drainSlots();
  });
}

export function desktopCommands(commands, extensionPath) {
  return commands.filter(c => c.source === "extension" && sameSessionFile(c.sourceInfo?.path, extensionPath));
}

const busy = (file, on) => {
  if (!file) return;
  const i = dispatch.busySessions.findIndex(p => sameSessionFile(p, file));
  if (on && i < 0) dispatch.busySessions.push(file);
  if (!on && i >= 0) dispatch.busySessions.splice(i, 1);
};
export const isBusySession = file => !!file && dispatch.busySessions.some(path => sameSessionFile(path, file));

const ACTIVE = ["starting", "running"];
export const isActiveRequirement = r => !!r && ACTIVE.includes(r.status);
/** When the hub last handed this requirement out (a follow-up counts). */
export const dispatchedAt = r => r?.dispatched || r?.created || 0;

/**
 * What a requirement is doing, for the sidebar: { label, tone }.
 * 分析 while the lead only reads; 执行 once it changes files itself or hands
 * work to workers; 验收 when those workers are back and the lead checks them.
 */
export function requirementStage(r) {
  if (!r) return { label: tr('中控'), tone: "active" };
  if (isActiveRequirement(r)) {
    // An approval or a question from its agents waits for the user: say so rather than look stuck.
    if (dispatch.requests.some(q => q.requirementId === r.id)) return { label: tr('待确认'), tone: "active" };
    return { label: { exec: tr('执行'), review: tr('验收') }[r.phase] || tr('分析'), tone: "active" };
  }
  return { label: { done: tr('已回报'), failed: tr('失败'), stopped: tr('停止'), interrupted: tr('中断') }[r.status] || tr('中控'), tone: r.status };
}

// pi and the desktop file picker can spell the same absolute session path differently.
function sessionPathKey(file) {
  if (/^(?:[a-z]:[\\/]|[\\/]{2})/i.test(file)) {
    file = file.replaceAll("\\", "/").replace(/^\/\/\?\/UNC\//i, "//").replace(/^\/\/\?\//, "").toLowerCase();
  }
  return file.replace(/\/\.\//g, "/");
}
export function sameSessionFile(a, b) {
  return !!a && !!b && (a === b || sessionPathKey(a) === sessionPathKey(b));
}

/**
 * The requirements a hub conversation handed out, summed up for its sidebar row:
 * { label, tone, active, unread, at }, or null when it sent none. One requirement
 * shows its stage; several show "2/3 完成" while any runs, then the overall result.
 */
export function hubSummary(file) {
  const list = file ? Object.values(dispatch.requirements).filter(r => sameSessionFile(r.hubSession, file)) : [];
  if (!list.length) return null;
  const active = list.some(isActiveRequirement);
  const unread = list.some(r => r.unread);
  const at = Math.max(...list.map(dispatchedAt));
  if (list.length === 1) return { ...requirementStage(list[0]), active, unread, at };
  const done = list.filter(r => r.status === "done").length;
  if (active) return { label: tr('{0}/{1} 已回报', done, list.length), tone: "active", active, unread, at };
  const tone = list.some(r => r.status === "failed") ? "failed" : done === list.length ? "done" : "stopped";
  return { label: { failed: tr('失败'), done: tr('已回报'), stopped: tr('停止') }[tone], tone, active, unread, at };
}

/**
 * The user opened this session: finished requirements it belongs to are no
 * longer new. A hub conversation, where their reports arrive, covers all it sent.
 */
export function markSeen(file, sessionId) {
  const agent = agentSession(sessionId);
  if (agent && agent.worker !== null) return; // Reading a worker does not acknowledge its lead's report.
  const leadId = agent?.requirementId;
  if (!leadId && !file) return;
  let changed = false;
  for (const r of Object.values(dispatch.requirements)) {
    if (!r.unread) continue;
    const matches = leadId ? r.id === leadId : sameSessionFile(r.sessionFile, file) || sameSessionFile(r.hubSession, file);
    if (matches) {
      r.unread = false;
      changed = true;
    }
  }
  if (changed) persist();
}

/** Latest dispatch per project path, over requirements that run or finished unseen. */
export function attentionByProject() {
  const out = new Map();
  for (const r of Object.values(dispatch.requirements)) {
    if (!isActiveRequirement(r) && !r.unread) continue;
    const at = dispatchedAt(r);
    const row = out.get(r.project.path) || { at: 0, active: false, unread: false };
    out.set(r.project.path, { at: Math.max(row.at, at), active: row.active || isActiveRequirement(r), unread: row.unread || !!r.unread });
  }
  return out;
}

/** A dispatched agent's session id: `lead-<requirement>` or `lead-<requirement>-w<n>`. */
export function agentSession(id) {
  const m = /^lead-([a-z0-9]+)(?:-w(\d+))?$/.exec(id || "");
  return m ? { requirementId: m[1], worker: m[2] ? Number(m[2]) : null } : null;
}

/** The requirement a session belongs to, by session id or file. */
export function requirementOf({ id, path } = {}) {
  const a = agentSession(id);
  if (a) return dispatch.requirements[a.requirementId] || null;
  if (!path) return null;
  return Object.values(dispatch.requirements).find(r => sameSessionFile(r.sessionFile, path) || r.workers.some(w => sameSessionFile(w.sessionFile, path))) || null;
}

const approvalFollowers = new Set();
export function syncDispatchApproval() {
  return Promise.all(Array.from(approvalFollowers, sync => sync()));
}

/** Read-only workers stay in plan mode. Other agents follow the current preference. */
async function launch({ procId, cwd, sessionId, role, readOnly = false, name, onRecord, task, owner, writePath, onStart }) {
  const release = await acquire({ role, task, owner, writePath });
  if (owner.closed) { release(); throw new Error(tr('需求已停止')); }
  let client, off, syncApproval, confirmedMode;
  let done = false;
  const stop = async () => {
    if (done) return;
    done = true;
    approvalFollowers.delete(syncApproval);
    off?.();
    dropRequests(procId);
    try { await client?.dispose(); } catch {} finally { release(); }
  };
  try {
    onStart?.();
    client = deps.createClient(procId);
    off = client.onRecord(rec => {
      if (rec.type === "extension_ui_request" && rec.method === "setStatus" && rec.statusKey === "pi.desktop.approval") confirmedMode = rec.statusText;
      onRecord(rec);
    });
    await client.start({ cwd, sessionId, mode: "code", role });
    const model = deps.model(role, cwd);
    const key = typeof model === "string" ? model : model ? model.provider + "/" + model.id : "";
    const selected = await selectTaskModel(client,key,deps.fallback());
    const thinking = deps.thinking(role, cwd, selected);
    if (thinking) await client.send("set_thinking_level", { level: thinking }).catch(() => {});
    const { commands = [] } = await client.send("get_commands");
    const approvalCommand = desktopCommands(commands, deps.desktopExtension).find(c => c.name.split(":")[0] === "pi-desktop-approval")?.name;
    if (!approvalCommand) throw new Error(tr('桌面扩展没有加载，无法设置批准模式。'));
    let pending = Promise.resolve();
    const applyMode = async () => {
      const mode = readOnly ? "plan" : deps.approval();
      if (done || confirmedMode === mode) return;
      await client.send("prompt", { message: `/${approvalCommand} ${mode}` });
      if (!done && confirmedMode !== mode) throw new Error(tr('pi 未切换到「{0}」，请重新启动 pi 后再试。', mode));
    };
    syncApproval = () => (pending = pending.then(applyMode, applyMode));
    if (!readOnly) approvalFollowers.add(syncApproval);
    await syncApproval();
    if (name) await client.send("set_session_name", { name }).catch(() => {});
    const s = await client.send("get_state");
    // What actually runs: a configured model the provider refused falls back to pi's default.
    const label = s.model ? `${s.model.name || s.model.id}${s.thinkingLevel && s.thinkingLevel !== "off" ? ` · ${s.thinkingLevel}` : ""}` : "";
    return { client, sessionFile: s.sessionFile, model: label, commands, stop };
  } catch (e) {
    await stop();
    throw e;
  }
}

// ---------- dialogs from agents ----------

let requestSeq = 0;
function dropRequests(procId) {
  for (let i = dispatch.requests.length - 1; i >= 0; i--) if (dispatch.requests[i].procId === procId) dispatch.requests.splice(i, 1);
}

/** The lead's step list from an update_plan call, cleaned for the card. */
export function planFrom(args) {
  const steps = Array.isArray(args?.steps) ? args.steps : [];
  return steps.slice(0, 12).map(s => ({
    title: clip(String(s?.title || "").trim().split("\n")[0], 120),
    status: ["pending", "in_progress", "done"].includes(s?.status) ? s.status : "pending",
  })).filter(s => s.title);
}

function describe(tool, args = {}) {
  const a = args || {};
  if (tool === "bash") return tr('运行 {0}', clip(String(a.command || ""), 80));
  if (tool === "edit" || tool === "write") return tr('修改 {0}', a.path || "");
  if (tool === "read") return tr('读取 {0}', a.path || "");
  if (tool === "run_worker") return a.kind === "modify" ? tr('派出修改任务') : tr('派出调研任务');
  if (tool === "ask_user") return tr('等待你回答');
  if (tool === "update_plan") return tr('更新步骤');
  return tool;
}

/** Route an extension dialog from an agent: worker hand-offs run, everything else waits for the user. */
function onDialog(requirement, procId, client, source, r) {
  let data = null;
  try { data = JSON.parse(r.title); } catch {}
  if (data?.piDesktopDispatch && procId === `lead-${requirement.id}`) return runWorker(requirement, r, data);
  if (data?.piDesktopLock && typeof data.path === "string") return onLock(requirement, client, r, data);
  const base = { key: ++requestSeq, procId, requirementId: requirement.id, source, method: r.method,
    respond: fields => client.respond(r.id, fields).catch(() => {}) };
  let request;
  if (data?.piDesktopAsk) request = { ...base, kind: "ask", question: data.question, options: data.options || [] };
  else if (data?.piDesktopApproval) request = { ...base, kind: "approval", options: r.options, tool: data.tool, toolKind: data.kind, browser: data.browser, scope: data.scope, targets: data.targets, command: data.command, path: data.path, edits: data.edits };
  else request = { ...base, kind: "dialog", title: r.title, message: r.message, options: r.options, placeholder: r.placeholder, prefill: r.prefill };
  dispatch.requests.push(request);
  deps.notify(request.kind === "approval" ? tr('需要批准 · {0}', source) : tr('需要回答 · {0}', source), request.question || request.command || request.path || request.title || "");
}

// A lead or worker asks for a file lock before a change, or who holds a file it just read.
function onLock(requirement, client, dialog, data) {
  const owner = { id: requirement.id, title: requirement.title, since: requirement.dispatched || requirement.created || 0 };
  const reply = value => client.respond(dialog.id, { value: JSON.stringify(value) }).catch(() => {});
  if (data.op === "read") return reply(locks.read(owner, data.path));
  return locks.acquire(owner, data.path).then(reply);
}

export function answerRequest(request, fields) {
  const i = dispatch.requests.indexOf(request);
  if (i >= 0) dispatch.requests.splice(i, 1);
  return request.respond(fields);
}

// ---------- skills and MCP servers the user named ----------

/**
 * A message for a project lead with the skills and MCP servers the user named in the hub.
 * `commands` is the lead's get_commands list: only skills it actually loaded are used.
 * The first one leads the message as `/skill:name`, which pi replaces with the skill's text;
 * pi expands only one, so the others are listed for the lead to read. Returns
 * { message, missing } with the named skills the lead does not have.
 */
export function pinnedMessage(message, pins, commands = []) {
  const skills = pinList(pins?.skills), mcp = pinList(pins?.mcp);
  if (!skills.length && !mcp.length) return { message, missing: [] };
  const loaded = new Map(commands.filter(c => c.source === "skill").map(c => [c.name.replace(/^skill:/, ""), c]));
  const found = skills.filter(n => loaded.has(n));
  const missing = skills.filter(n => !loaded.has(n));
  const notes = [];
  if (found.length > 1) notes.push(["用户还指定了以下技能，开始前先读取各自的 SKILL.md 并按它做：",
    ...found.slice(1).map(n => `- ${n}：${loaded.get(n).sourceInfo?.path || ""}`)].join("\n"));
  if (missing.length) notes.push(`用户指定的技能 ${missing.join("、")} 在本项目没有加载（不存在，或项目没有被信任）。不要假装用过它们，在汇总里告诉用户。`);
  if (mcp.length) notes.push(`用户指定使用 MCP 服务器：${mcp.join("、")}。它们的工具名为 mcp__<服务器>__<工具>，通过 codemode 或 tool_search 找到后调用。服务器连不上或没有需要的工具时，在汇总里说明，不要改用别的方式悄悄完成。`);
  if (found.length || mcp.length) notes.push("把需要这些技能或 MCP 的子任务派给执行 agent 时，在 task 开头写 /skill:名称（每个任务只能展开一个技能，其余写明 SKILL.md 路径），用到的 MCP 服务器在 task 里写明。");
  const { body, paths } = splitAttachments(message);
  const text = joinAttachments([body.trimEnd(), "", "---", ...notes].join("\n"), paths);
  return { message: found.length ? `/skill:${found[0]} ${text}` : text, missing };
}

const pinsOf = r => ({ skills: r.skills || [], mcp: r.mcp || [] });
const pinsIn = card => hasPins(card) ? { skills: pinList(card.skills), mcp: pinList(card.mcp) } : {};

/** Send a lead a message with the requirement's pins, noting skills it lacks. */
async function sendPinned(r, client, commands, message, pins, fields = {}) {
  if (!hasPins(pins)) return client.send("prompt", { message, ...fields });
  const out = pinnedMessage(message, pins, commands);
  if (out.missing.length) {
    r.missingSkills = [...new Set([...(r.missingSkills || []), ...out.missing])];
    persist();
    deps.notify(tr('{0} 缺少技能', r.project.name), out.missing.join("、"));
  }
  return client.send("prompt", { message: out.message, ...fields });
}

// ---------- leads ----------

const newId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 5);

/**
 * Start a project lead for a confirmed requirement card.
 * message is the lead's first prompt (the requirement with its attachments).
 */
export async function startRequirement({ project, requirement, message, title = "", hubSession = null, workerLimit, skills = [], mcp = [] }) {
  const id = newId();
  dispatch.requirements[id] = {
    id, title: shortTitle(title, requirement) || tr('需求'), requirement, project, hubSession, skills: pinList(skills), mcp: pinList(mcp), missingSkills: [],
    sessionId: `lead-${id}`, sessionFile: null, status: "starting", activity: tr('正在启动'),
    workerLimit: taskWorkerLimit(workerLimit), workers: [], files: [], model: "", summary: "", error: null, created: Date.now(), finished: null,
  };
  const r = dispatch.requirements[id];
  try {
    await runLead(r, message, true, pinsOf(r));
  } catch (e) {
    if (r.status === "stopped") throw e;
    Object.assign(r, { status: "failed", error: e?.message || String(e), activity: "", finished: Date.now() });
    persist();
    const error = new Error(r.error);
    error.requirementId = id;
    throw error;
  }
  return r;
}

async function runLead(r, message, fresh, pins = null) {
  const procId = `lead-${r.id}`;
  const state = { client: null, stop: null, sent: false, started: false, closed: false, last: "", lastError: null, seq: r.workers.length, workers: new Map(), args: new Map() };
  live.set(r.id, state);
  Object.assign(r, { status: "starting", phase: "plan", unread: false, dispatched: Date.now(), lastEventAt: Date.now(), activity: tr('正在启动'), error: null, finished: null });
  persist();
  const source = tr('{0} · 项目主控', r.project.name);
  let launched;
  try {
    launched = await launch({
      procId, cwd: r.project.path, sessionId: r.sessionId, role: "lead", task: r, owner: state,
      name: fresh ? tr('需求 · {0}', r.title) : null,
      onRecord: rec => onLeadRecord(r, state, procId, source, rec),
    });
  } catch (e) {
    finishLead(r,state,"failed",e?.message || String(e));
    throw e;
  }
  if (state.closed) { await launched.stop(); throw new Error(tr('需求已停止')); }
  state.client = launched.client;
  state.commands = launched.commands;
  state.stop = launched.stop;
  r.sessionFile = launched.sessionFile;
  r.model = launched.model;
  busy(r.sessionFile, true);
  state.sent = true;
  Object.assign(r, { status: "running", activity: tr('正在分析需求') });
  persist();
  try { await sendPinned(r, launched.client, launched.commands, message, pins); }
  catch (e) { finishLead(r, state, "failed", e?.message || String(e)); throw e; }
}

// When a requirement's agents last did something visible (not saved): a long quiet spell shows on its card.
const touch = (r, rec) => { if (["agent_start", "tool_execution_start", "tool_execution_end", "message_end"].includes(rec.type)) r.lastEventAt = Date.now(); };

function onLeadRecord(r, state, procId, source, rec) {
  touch(r, rec);
  switch (rec.type) {
    case "agent_start":
      if (state.sent) state.started = true;
      break;
    case "__fallback_model":
      r.model = (rec.model.name || rec.model.id) + tr('（兜底）');
      persist();
      break;
    case "tool_execution_start":
      state.args.set(rec.toolCallId, rec.args);
      if (rec.toolName === "update_plan") {
        const plan = planFrom(rec.args);
        if (plan.length) { r.plan = plan; persist(); }
        if (plan.some(s => s.status !== "pending") && r.phase === "plan") r.phase = "exec";
        deps.onActivity(r);
        break;
      }
      // The lead does the work itself: a simple requirement never sees a worker.
      if (r.phase === "plan" && (rec.toolName === "edit" || rec.toolName === "write")) r.phase = "exec";
      r.activity = describe(rec.toolName, rec.args);
      deps.onActivity(r);
      break;
    case "tool_execution_end":
      recordChange(r, state.args, rec, tr('项目主控'));
      break;
    case "message_end":
      if (rec.message?.role === "assistant") {
        const text = textOf(rec.message);
        if (text) state.last = text;
        state.lastError = rec.message.stopReason === "error" ? rec.message.errorMessage || tr('请求失败') : null;
        deps.onActivity(r);
      }
      break;
    case "extension_ui_request":
      if (["select", "confirm", "input", "editor"].includes(rec.method)) onDialog(r, procId, state.client, source, rec);
      else if (rec.method === "setStatus" && rec.statusKey === "pi.desktop.quota") deps.onQuota(rec.statusText);
      break;
    case "agent_settled":
      if (!state.started) break;
      state.started = false;
      if (rec.modelError) finishLead(r,state,"failed",rec.modelError);
      else if (rec.aborted) finishLead(r, state, "stopped");
      else if (state.lastError) finishLead(r, state, "failed", state.lastError);
      else finishLead(r, state, "done");
      break;
    case "__exit":
      finishLead(r, state, "failed", tr('项目主控进程意外退出。'));
      break;
  }
}

function reportText(r) {
  const head = `[项目回报] 需求 ${r.id}「${r.title}」（项目 ${r.project.name}）`;
  const files = (r.files?.length ? `\n\n本次修改的文件（${r.files.length} 个）：\n${filesText(r)}` : "") +
    (r.missingSkills?.length ? `\n\n注意：用户指定的技能 ${r.missingSkills.join("、")} 在这个项目里没有加载。` : "");
  if (r.status === "done") return `${head}已回报。\n\n项目主控的汇总：\n\n${r.summary || tr('（没有汇总）')}${files}`;
  if (r.status === "stopped") return `${head}已被用户停止。${r.summary ? `\n\n停止前的进展：\n${r.summary}` : ""}${files}`;
  return `${head}失败：${r.error || tr('未知原因')}${r.summary ? `\n\n失败前的进展：\n${r.summary}` : ""}${files}`;
}

const relative = (path, root) => path.startsWith(root.replace(/\/$/, "") + "/") ? path.slice(root.replace(/\/$/, "").length + 1) : path;
function filesText(r) {
  const lines = r.files.slice(0, 50).map(f => `- ${relative(f.path, r.project.path)}${f.add == null ? "" : ` (+${f.add} −${f.del})`}`);
  if (r.files.length > 50) lines.push(tr('- ……另有 {0} 个', r.files.length - 50));
  return lines.join("\n");
}

/**
 * Files a lead or its workers changed with edit/write, merged per path.
 * Shell commands that write files are not tracked (the same limit as the main view's change list).
 */
function recordChange(r, pendingArgs, rec, by) {
  const args = pendingArgs.get(rec.toolCallId);
  pendingArgs.delete(rec.toolCallId);
  if ((rec.toolName !== "edit" && rec.toolName !== "write") || rec.isError || !args?.path) return;
  const path = resolvePath(rec.result?.details?.fileChange?.path || args.path, r.project.path, deps.home());
  if (!path) return;
  let row = r.files.find(f => f.path === path);
  if (!row) { row = {path,add:0,del:0,by:[]}; r.files.push(row); }
  mergeChange(row,diffStats(rec.result));
  if (!row.by.includes(by)) row.by.push(by);
  persist();
  deps.onActivity(r);
}

function finishLead(r, state, status, error = null) {
  if (state.closed) return;
  state.closed = true;
  drainSlots();
  locks.release(r.id);
  for (const w of state.workers.values()) { w.settle({ error: tr('项目主控已结束。') }); w.stop(); }
  state.workers.clear();
  busy(r.sessionFile, false);
  // Something to look at, unless the user stopped it. It stays new until the user
  // clicks its row, even if its session or hub conversation is already on screen.
  const unread = status === "done" || status === "failed";
  Object.assign(r, { status, error, unread, summary: state.last, activity: "", finished: Date.now() });
  for (const w of r.workers) if (["queued", "starting", "running"].includes(w.status)) w.status = "stopped";
  live.delete(r.id);
  persist();
  state.stop?.();
  const verb = { done: tr('已回报'), stopped: tr('已停止'), failed: tr('失败') }[status];
  deps.notify(`${r.project.name} ${verb}`, r.title);
  deps.onReport(r, reportText(r));
}

export async function stopRequirement(id) {
  const r = dispatch.requirements[id];
  const state = live.get(id);
  if (!r || !state) return;
  await state.client?.send("abort").catch(() => {});
  finishLead(r, state, "stopped");
}

/**
 * A follow-up for an existing requirement: steer the running lead, or reopen its session.
 * `hubSession`: the hub conversation it came from, where the report now goes.
 */
export async function followUp(id, message, { hubSession = null, skills = [], mcp = [] } = {}) {
  const r = dispatch.requirements[id];
  if (!r) throw new Error(tr('找不到需求 {0}。', id));
  if (hubSession) r.hubSession = hubSession;
  const pins = { skills: pinList(skills), mcp: pinList(mcp) };
  // The requirement remembers every skill and server named for it, for the hub's list.
  Object.assign(r, { dispatched: Date.now(), unread: false, skills: pinList([...(r.skills || []), ...pins.skills]), mcp: pinList([...(r.mcp || []), ...pins.mcp]) });
  persist();
  const state = live.get(id);
  if (state?.client && !state.closed) {
    await sendPinned(r, state.client, state.commands || [], message, pins, { streamingBehavior: "followUp" });
    return r;
  }
  await runLead(r, message, false, pins);
  return r;
}

/**
 * With auto dispatch on, the answer the user would most likely give to a hub card,
 * or null when the card needs them: the hub is unsure, a fact contradicts it (an
 * unknown project, a file to change elsewhere, a missing file), the requirement it
 * continues is unknown, or it would create a project folder.
 */
export function autoAnswer(card, { mode, workerLimit }) {
  if (mode !== "auto" || !card) return null;
  if (card.piDesktopHub === "requirement" && card.project && card.confidence === "high" && !card.warnings?.length && card.requirement?.trim())
    return { action: "start", project: card.project, requirement: card.requirement.trim(), workerLimit, auto: true, ...pinsIn(card) };
  if (card.piDesktopHub === "follow_up" && dispatch.requirements[card.target] && card.message?.trim())
    return { action: "send", message: card.message.trim(), auto: true, ...pinsIn(card) };
  return null;
}

export const runningCount = () => live.size;

// ---------- workers ----------

async function runWorker(r, dialog, req) {
  const lead = live.get(r.id);
  if (!lead) return;
  const n = ++lead.seq;
  r.workers.push({ n, kind: req.kind, title: shortTitle(req.title, req.task), task: req.task, status: "queued", activity: "", sessionFile: null, model: "" });
  const w = r.workers[r.workers.length - 1]; // the reactive proxy
  r.phase = "exec";
  const answer = result => lead.client?.respond(dialog.id, { value: JSON.stringify(result) }).catch(() => {});
  const procId = `lead-${r.id}/w${n}`;
  const run = { sent: false, started: false, last: "", lastError: null, settle: null, args: new Map() };
  const settled = new Promise(resolve => { run.settle = resolve; });
  const source = tr('{0} · 执行 agent {1}', r.project.name, n);
  let launched;
  try {
    launched = await launch({
      procId, cwd: r.project.path, sessionId: `${r.sessionId}-w${n}`, role: "worker",
      task: r, owner: lead, writePath: req.kind === "modify" ? r.project.path : null,
      onStart: () => { w.status = "starting"; deps.onActivity(r); },
      readOnly: req.kind === "readonly", name: tr('执行 · {0}', w.title),
      onRecord: rec => onWorkerRecord(r, w, run, procId, launched?.client, source, rec),
    });
  } catch (e) {
    if (lead.closed) return;
    w.status = "failed";
    w.error = e?.message || String(e);
    if (e instanceof TaskModelError && !lead.closed) { finishLead(r,lead,"failed",source + "：" + w.error); return; }
    return answer({ ok: false, summary: e?.message || String(e) });
  }
  if (lead.closed) { await launched.stop(); w.status = "stopped"; return; }
  // finishLead settles and stops running workers, so a stopped lead never leaves a job (or a project lock) hanging.
  lead.workers.set(n, { stop: launched.stop, settle: run.settle });
  busy(launched.sessionFile, true);
  w.sessionFile = launched.sessionFile;
  w.model = launched.model;
  run.client = launched.client;
  run.sent = true;
  w.status = "running";
  deps.onActivity(r);
  launched.client.send("prompt", { message: req.task }).catch(e => run.settle({ error: e?.message || String(e) }));
  const result = await settled;
  lead.workers.delete(n);
  busy(launched.sessionFile, false);
  await launched.stop();
  if (lead.closed) return;
  if (result.error) w.error = result.error;
  if (result.modelError) { w.status = "failed"; finishLead(r,lead,"failed",source + "：" + result.error); return; }
  w.status = result.error ? "failed" : "done";
  w.activity = "";
  // The last worker of this round is back: the lead checks the results.
  if (!r.workers.some(x => ["queued", "starting", "running"].includes(x.status))) r.phase = "review";
  persist();
  deps.onActivity(r);
  answer(result.error ? { ok: false, summary: result.error } : { ok: true, summary: clip(run.last || tr('（没有汇报）'), 8000) });
}

function onWorkerRecord(r, w, run, procId, _client, source, rec) {
  touch(r, rec);
  switch (rec.type) {
    case "agent_start":
      if (run.sent) run.started = true;
      break;
    case "__fallback_model":
      w.model = (rec.model.name || rec.model.id) + tr('（兜底）');
      persist();
      break;
    case "tool_execution_start":
      run.args.set(rec.toolCallId, rec.args);
      w.activity = describe(rec.toolName, rec.args);
      deps.onActivity(r);
      break;
    case "tool_execution_end":
      recordChange(r, run.args, rec, tr('执行 agent {0}', w.n));
      break;
    case "message_end":
      if (rec.message?.role === "assistant") {
        const text = textOf(rec.message);
        if (text) run.last = text;
        run.lastError = rec.message.stopReason === "error" ? rec.message.errorMessage || tr('请求失败') : null;
      }
      break;
    case "extension_ui_request":
      if (["select", "confirm", "input", "editor"].includes(rec.method) && run.client) onDialog(r, procId, run.client, source, rec);
      else if (rec.method === "setStatus" && rec.statusKey === "pi.desktop.quota") deps.onQuota(rec.statusText);
      break;
    case "agent_settled":
      if (!run.started) break;
      run.settle(rec.modelError ? {modelError:true,error:rec.modelError} : rec.aborted ? { error: tr('执行 agent 被中止。') } : run.lastError ? { error: run.lastError } : {});
      break;
    case "__exit":
      run.settle({ error: tr('执行 agent 进程意外退出。') });
      break;
  }
}
