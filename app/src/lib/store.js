import { tr } from "./i18n.js";
// App state and the reducer that rebuilds the conversation from pi's event
// stream (docs/json.md: deltas are applied live, *_end / message_end replace
// them with the authoritative content).
import { reactive, computed, shallowRef, watch } from "vue";
import * as pi from "./pi.js";
import { preferences } from "./preferences.js";
import { notify } from "./notify.js";
import { textOf, imagesOf, joinAttachments, relativePath, splitAttachments } from "./attachments.js";
import { splitPins, splitSkillBlock } from "../../src-tauri/desktop/pins.js";
import { configure as configureDispatch, autoAnswer, desktopCommands, syncDispatchApproval, startRequirement, followUp, isBusySession, sameSessionFile, markSeen } from "./dispatch.js";
import { selectTaskModel } from "./taskModels.js";
import { ideaHandoff, isIdeaHandoff } from "./makeReal.js";
import { drafts, draftKeyOf, newDraftKey } from "./drafts.js";
import { createNoteQueue, describeFromFiles, describeProject } from "./projectNotes.js";
import { agentModels, agentSetting, levelsFor, modelKey } from "./agentModels.js";
import { keepKeys } from "./messageKeys.js";

let keySeq = 0;
const withKey = (m) => ({ ...m, content: Array.isArray(m.content) ? m.content.map((b) => ({ ...b })) : m.content, _k: ++keySeq });

export const state = reactive({
  home: "",
  mode: "code", // "code": a project with tools; "chat": plain conversation in the app's chat folder
  ideaDraftSession: null, // isolate a fresh handoff from the hub folder's unsent draft
  sendingIdea: false,
  ideaOpening: false, // a 动手 handoff is opening its hub conversation; it is not an empty one
  nextMode: null, // mode being switched to
  sent: 0, // counts prompts sent from this window; the thread jumps to its end on each
  chatDir: "",
  hubDir: "", // the hub (中控) runs pi here; its sessions are the hub conversations
  cwd: "",
  projects: [],
  archive: { projects: [], sessions: {} },
  ignoredProjects: [],
  updatingArchive: false,
  switching: false,
  compactPending: false,
  autoCompact: null,
  applyingWindow: false,
  changingModel: false,
  providers: [],
  officialProviderNames: {},
  updatingProviders: false,
  authenticating: false,
  providerUnavailable: false,
  hubModelError: "",
  desktopWindowModel: null,
  running: false, // pi process is up
  starting: false,
  exited: null, // { code } when pi died unexpectedly
  stderr: [],
  sessionId: null,
  sessionFile: null,
  sessionName: null,
  openingSession: null,
  model: null,
  models: [],
  thinking: "off",
  thinkingLevels: [],
  streaming: false,
  compacting: false,
  retry: null,
  messages: [],
  tools: {}, // toolCallId -> { status, partial, result, isError, durationMs }
  queue: { steering: [], followUp: [] },
  stats: null,
  quota: null,
  quotas: {}, // "provider/modelId" -> the latest quota report from any process using that model
  sessions: [],
  commands: [],
  statuses: {},
  widgets: {},
  dialogs: [],
  toasts: [],
  editorText: null, // text pi or an abort wants put back into the composer
  editorImages: null, // images to restore alongside editorText
  preview: null, // { path, cwd, name, messages, loading } read-only view of another session
  shell: null, // { command, output } while a ! command runs
  computerUseEnabled: false,
  computerUseError: '正在检查电脑操作驱动。',
  computerUseProvider: null,
  computerUseScreenOwner: null,
  computerUseAdhoc: false, // ad-hoc signed build: macOS grants do not survive a rebuild
  approvalMode: null, // mode the running pi confirmed
  approvals: [], // tool calls waiting for the user's approval
  hubCards: [], // requirement / new-project cards the hub is waiting on
  hubCapabilities: null, // { user: { skills, mcp }, projects: [{ name, path, skills, mcp }] } for naming them in the hub
  workspaceVersion: 0, // bumped when the app itself changes workspace.json
  describing: [], // workspace projects whose note is being written
  newProjects: [], // new workspace folders to ask about: { path, name, empty, status: "ask" | "registering" | "failed" }
  dropActive: false, // files are being dragged over the window
});

export { textOf, imagesOf };
export const isChat = computed(() => state.mode === "chat");
export const isHub = computed(() => !!state.hubDir && state.cwd === state.hubDir);
/** The pi flavour a folder runs: plain chat, the hub, or a project with tools. */
const engineFor = cwd => cwd === state.chatDir ? "chat" : cwd === state.hubDir ? "hub" : "code";
export function sessionTitle() {
  if (state.sessionName) return state.sessionName;
  const first = state.messages.find(m => m.role === "user" && !(isHub.value && isIdeaHandoff(m)));
  const untitled = isChat.value || isHub.value ? tr('新对话') : tr('新会话');
  if (!first) return state.openingSession?.preview || untitled;
  const { body: withPins, paths } = splitAttachments(textOf(first));
  const body = splitPins(splitSkillBlock(withPins).body).body;
  return body.split("\n")[0].slice(0, 80) || paths[0]?.split("/").pop() || untitled;
}

const LS = {
  get(k) {
    try {
      return localStorage.getItem(k);
    } catch {
      return null;
    }
  },
  set(k, v) {
    try {
      localStorage.setItem(k, v);
    } catch {}
  },
};

function saved(key, fallback) {
  try { return JSON.parse(LS.get(key)) ?? fallback; } catch { return fallback; }
}

const lastSessions = new Map(Object.entries(saved("projectSessions", {})));
export const projectArchived = path => state.archive.projects.includes(path);
export const sessionArchived = path => !!path && Object.hasOwn(state.archive.sessions, path);
const projectIgnored = path => state.ignoredProjects.includes(path);
const projectHidden = path => projectArchived(path) || projectIgnored(path);
export const activeProjects = computed(() => state.projects.filter(p => !projectHidden(p)));

export async function changeArchive(target, archived) {
  if (navigationBusy.value || state.updatingArchive) return false;
  state.updatingArchive = true;
  try {
    state.archive = await pi.setArchived(target, archived);
    const cwd = target.kind === "project" ? target.path : target.cwd;
    if (target.kind === "project") {
      if (archived) state.newProjects = state.newProjects.filter(p => p.path !== cwd);
      state.workspaceVersion++;
      await alignWorkspace({ force: true }).catch(report);
    }
    if (!archived && !state.projects.includes(cwd)) state.projects = [...state.projects, cwd];
    if (state.cwd === cwd) await refreshSessions();
    toast(archived ? tr('已归档') : tr('已恢复'));
    return true;
  } catch (e) { report(e); return false; }
  finally { state.updatingArchive = false; }
}
/** 已归档 → 删除: session files go to the trash; a project's folder stays where it is. */
export async function deleteArchived(targets) {
  if (!targets.length || navigationBusy.value || state.updatingArchive) return false;
  state.updatingArchive = true;
  try {
    const projects = targets.filter(t => t.kind === "project").map(t => t.path);
    const sessions = new Set(targets.filter(t => t.kind === "session").map(t => t.path));
    const gone = file => !!file && (sessions.has(file) || projects.includes(state.archive.sessions[file]?.cwd));
    if (state.preview && (gone(state.preview.path) || projects.includes(state.preview.cwd))) closePreview();
    // Step off what is about to go first.
    if (projects.includes(state.cwd)) {
      const next = activeProjects.value.find(p => !projects.includes(p)) || (!projects.includes(state.home) && state.home);
      if (next) await openFolder(next);
      if (projects.includes(state.cwd)) throw new Error(tr('无法离开当前项目，未删除。'));
    } else if (state.running && gone(state.sessionFile)) {
      const other = state.sessions.find(x => !sessionArchived(x.path));
      if (other) await openSession(other); else await newSession();
      if (gone(state.sessionFile)) throw new Error(tr('无法离开当前会话，未删除。'));
    }
    state.archive = await pi.deleteArchived(targets);
    if (projects.length) {
      state.ignoredProjects = [...new Set([...state.ignoredProjects, ...projects])];
      forgetProjects(projects);
      state.newProjects = state.newProjects.filter(p => !projects.includes(p.path));
      state.workspaceVersion++;
      await alignWorkspace({ force: true }).catch(report);
    }
    toast(targets.length > 1 ? tr('已删除 {0} 项，会话记录已移到废纸篓', targets.length) : tr('已删除，会话记录已移到废纸篓'));
    return true;
  } catch (e) { report(e); return false; }
  finally { state.updatingArchive = false; }
}
// Navigation locks commands for the outgoing session. Keep it separate from the
// engine state used to render persistent controls while the next snapshot loads.
export const changingSession = computed(() => state.switching || state.starting);
export const agentBusy = computed(() => state.sendingIdea || !!state.shell || state.streaming || state.compacting || state.compactPending || state.applyingWindow || state.changingModel || state.updatingProviders || state.authenticating);
export const navigationBusy = computed(() => changingSession.value || agentBusy.value);
export const canCompact = computed(() => state.running && !state.exited && !agentBusy.value && !!state.model &&
  state.messages.some(m => m.role === "user" || m.role === "assistant"));

const windowStorageKey = "pi.desktop.contextWindows";
export const windowPresets = Object.freeze([1_000_000, 500_000, 400_000, 300_000]);
const storedWindows = saved(windowStorageKey, {});
const windows = reactive(storedWindows && typeof storedWindows === "object" && !Array.isArray(storedWindows) ? storedWindows : {});
let extensionPath;
let windowCommand;
let forkCommand;
let providerCommand;
let providerAck;
let testCommand;
let testAck;
let approvalCommand;
let catalogPending = false;
export const providerLabel = id => state.providers.find(p => "pi-desktop-" + p.id === id)?.name || state.officialProviderNames[id] || id;

// Keep the engine catalog intact for active sessions, context limits and auth.
// Only explicit exclusions are saved, so a newly available model starts visible.
const visibilityKey = "pi.desktop.hiddenModels";
const hiddenEntries = saved(visibilityKey, []);
const hiddenModels = shallowRef(new Set(Array.isArray(hiddenEntries) ? hiddenEntries.filter(k => typeof k === "string") : []));
const visibilityId = model => JSON.stringify([model.provider, model.id]);
export const isModelVisible = model => !hiddenModels.value.has(visibilityId(model));
export const visibleModels = computed(() => state.models.filter(isModelVisible));

export function groupModels(models, query) {
  const groups = new Map();
  const term = query.trim().toLowerCase();
  for (const model of models) {
    if (term && !`${model.provider}/${model.id} ${providerLabel(model.provider)} ${model.name || ""}`.toLowerCase().includes(term)) continue;
    if (!groups.has(model.provider)) groups.set(model.provider, []);
    groups.get(model.provider).push(model);
  }
  return groups;
}

export function setModelsVisible(models, visible) {
  const next = new Set(hiddenModels.value);
  for (const model of models) {
    const key = visibilityId(model);
    if (visible) next.delete(key);
    else next.add(key);
  }
  try {
    localStorage.setItem(visibilityKey, JSON.stringify([...next]));
    hiddenModels.value = next;
  } catch { toast(tr('无法保存模型显示设置。'), "error"); }
}
export const windowModel = computed(() => state.models.find(m =>
  m.provider === state.model?.provider && m.id === state.model?.id && m.api !== "pi-virtual" && m.contextWindow > 0));
const windowKey = computed(() => windowModel.value && JSON.stringify([windowModel.value.provider, windowModel.value.id]));
export const savedWindow = computed(() => {
  const value = windows[windowKey.value];
  return windowPresets.includes(value) && value <= windowModel.value?.contextWindow ? value : null;
});
export const nextWindow = computed(() => {
  if (!windowModel.value) return undefined;
  if (savedWindow.value !== null) return savedWindow.value;
  return state.desktopWindowModel === windowKey.value ? windowModel.value.contextWindow : state.model.contextWindow;
});

export function saveContextWindow(value) {
  const key = windowKey.value;
  if (!key || (value !== null && (!windowPresets.includes(value) || value > windowModel.value.contextWindow))) {
    throw new Error(tr('请选择当前模型支持的上下文档位。'));
  }
  const updated = { ...windows };
  if (value === null) delete updated[key];
  else updated[key] = value;
  localStorage.setItem(windowStorageKey, JSON.stringify(updated));
  if (value === null) delete windows[key];
  else windows[key] = value;
}

function rememberProject(cwd) {
  unforget([cwd]);
  const recent = saved("recentProjects", []);
  const paths = [cwd, ...(Array.isArray(recent) ? recent : [])];
  LS.set("recentProjects", JSON.stringify([...new Set(paths)].slice(0, 30)));
  if (!state.projects.includes(cwd)) state.projects = [cwd, ...state.projects];
  LS.set("cwd", cwd);
}

// The conversation on screen: the live session, or a read-only preview of another one.
export const shownMessages = computed(() => state.preview?.messages ?? state.messages);
export const toolResults = computed(() => {
  const map = {};
  for (const m of shownMessages.value) if (m.role === "toolResult") map[m.toolCallId] = m;
  return map;
});

// The last hub card per requirement in this transcript (confirmed requirement or follow-up):
// only that one shows the full progress, earlier ones stay one line.
export const latestRequirementCard = computed(() => {
  const map = {};
  for (const m of shownMessages.value) {
    if (m.role !== "toolResult" || !m.details?.reply) continue; // only hub cards carry a reply
    let reply = null;
    try { reply = JSON.parse(m.details.reply); } catch {}
    if (reply?.id && ["start", "create", "failed", "sent"].includes(reply.action)) map[reply.id] = m.toolCallId;
  }
  return map;
});

export function toast(text, kind = "info") {
  const id = ++keySeq;
  state.toasts.push({ id, text, kind });
  setTimeout(() => {
    const i = state.toasts.findIndex((t) => t.id === id);
    if (i >= 0) state.toasts.splice(i, 1);
  }, kind === "error" ? 7000 : 4000);
}

const report = (e) => toast(e?.message || String(e), "error");

// ---------- event reducer ----------

function lastAssistant() {
  const m = state.messages[state.messages.length - 1];
  return m && m.role === "assistant" ? m : null;
}

function applyUpdate(ev) {
  const m = lastAssistant();
  if (!m) return;
  const i = ev.contentIndex;
  const c = m.content;
  switch (ev.type) {
    case "text_start":
      c[i] = { type: "text", text: "" };
      break;
    case "text_delta":
      c[i] ??= { type: "text", text: "" };
      c[i].text += ev.delta;
      break;
    case "text_end":
      c[i] = { type: "text", text: ev.content ?? c[i]?.text ?? "" };
      break;
    case "thinking_start":
      c[i] = { type: "thinking", thinking: "" };
      break;
    case "thinking_delta":
      c[i] ??= { type: "thinking", thinking: "" };
      c[i].thinking += ev.delta;
      break;
    case "thinking_end":
      c[i] = { type: "thinking", thinking: ev.content ?? c[i]?.thinking ?? "" };
      break;
    case "toolcall_start":
      c[i] = { type: "toolCall", id: ev.id, name: ev.toolName, arguments: {}, _raw: "" };
      break;
    case "toolcall_delta":
      if (c[i]) c[i]._raw = (c[i]._raw || "") + ev.delta;
      break;
    case "toolcall_end":
      c[i] = { ...ev.toolCall };
      break;
  }
}

function onRecord(r) {
  switch (r.type) {
    case "__fallback_model":
      state.model = r.model;
      state.desktopWindowModel = null;
      toast(tr('已切换到兜底模型 {0}。', r.model.name || r.model.id), "warning");
      break;
    case "agent_start":
      ++settledCheck;
      state.streaming = true;
      break;
    case "agent_settled": {
      state.approvals = [];
      if (r.modelError && isHub.value) {
        state.hubModelError = r.modelError;
        report(r.modelError);
      }
      const checkLimit = state.streaming && !state.compactPending && !r.aborted && lastAssistant()?.stopReason !== "error";
      if (state.streaming && !r.aborted) {
        const last = lastAssistant();
        if (last?.stopReason === "error") notify(tr('任务出错 · {0}', sessionTitle()), last.errorMessage || tr('请求失败'));
        else notify(tr('任务完成 · {0}', sessionTitle()), textOf(last).trim().split("\n")[0] || "");
      }
      const finishedTurn = state.streaming && !r.aborted && lastAssistant()?.stopReason !== "error";
      state.streaming = false;
      state.retry = null;
      if (!changingSession.value) afterRun(checkLimit);
      if (finishedTurn && state.cwd && engineFor(state.cwd) === "code") noteProject(state.cwd, state.messages);
      break;
    }
    case "message_start":
      state.messages.push(withKey(r.message));
      break;
    case "message_update":
      applyUpdate(r.assistantMessageEvent);
      break;
    case "message_end": {
      const last = state.messages[state.messages.length - 1];
      if (last && last.role === r.message.role && last.timestamp === r.message.timestamp) {
        state.messages[state.messages.length - 1] = { ...withKey(r.message), _k: last._k };
      } else {
        state.messages.push(withKey(r.message));
      }
      break;
    }
    case "tool_execution_start":
      state.tools[r.toolCallId] = { status: "running", started: Date.now() };
      break;
    case "tool_execution_update":
      state.tools[r.toolCallId] = { ...state.tools[r.toolCallId], status: "running", partial: r.partialResult };
      break;
    case "tool_execution_end":
      state.tools[r.toolCallId] = { status: r.isError ? "error" : "done", result: r.result, isError: r.isError, durationMs: r.durationMs };
      break;
    case "queue_update":
      state.queue = { steering: r.steering || [], followUp: r.followUp || [] };
      break;
    case "session_info_changed":
      if (!state.switching && !state.starting) {
        state.sessionName = r.name ?? null;
        refreshSessions();
      }
      break;
    case "thinking_level_changed":
      state.thinking = r.level;
      break;
    case "compaction_start":
      state.compacting = true;
      break;
    case "compaction_end":
      state.compacting = false;
      if (!state.compactPending) {
        if (r.errorMessage) toast(tr('压缩失败：{0}', r.errorMessage), "error");
        if (r.result) Promise.all([reloadMessages(), refreshStats()]).catch(report);
      }
      break;
    case "auto_retry_start":
      state.retry = { attempt: r.attempt, max: r.maxAttempts, error: r.errorMessage };
      break;
    case "auto_retry_end":
      state.retry = null;
      if (!r.success && r.finalError) toast(r.finalError, "error");
      break;
    case "bash_execution_update":
      if (state.shell && typeof r.delta === "string") state.shell.output += r.delta;
      break;
    case "extension_error":
      toast(tr('扩展出错：{0}', r.error), "error");
      break;
    case "extension_ui_request":
      onUiRequest(r);
      break;
    case "__stderr":
      state.stderr.push(r.line);
      if (state.stderr.length > 40) state.stderr.shift();
      break;
    case "__exit":
      state.dialogs = [];
      state.approvals = [];
      state.hubCards = [];
      state.running = false;
      state.streaming = false;
      state.exited = { code: r.code };
      break;
  }
}

// A replacement engine can publish widgets before its conversation is ready.
// Interactive extension prompts still need an immediate response during startup.
let startupPresentation = null;
function onUiRequest(r) {
  const presentation = startupPresentation ?? state;
  switch (r.method) {
    case "select": {
      let approval;
      try { approval = JSON.parse(r.title); } catch {}
      if (approval?.piDesktopApproval) {
        state.approvals.push({ id: r.id, options: r.options, ...approval });
        notify(tr('需要批准 · {0}', sessionTitle()), approval.command || approval.path || approval.tool);
        break;
      }
    }
    // falls through
    case "input": {
      let card;
      try { card = JSON.parse(r.title); } catch {}
      if (card?.piDesktopHub) {
        const auto = mustConfirmCards() ? null : autoAnswer(card, { mode: preferences.hubDispatch, workerLimit: preferences.workerLimit });
        if (auto) { answerHubCard({ id: r.id, ...card }, auto).catch(report); break; }
        state.hubCards.push({ id: r.id, ...card });
        if (card.piDesktopHub === "question") notify(tr('需要你的输入 · {0}', sessionTitle()), card.question || "");
        else notify(card.piDesktopHub === "new_project" ? tr('新建项目 · {0}', card.name) : tr('需求卡 · {0}', card.project?.name || tr('待选择项目')), card.requirement || "");
        break;
      }
    }
    // falls through
    case "confirm":
    case "editor":
      state.dialogs.push(r);
      notify(tr('需要确认 · {0}', sessionTitle()), r.title || r.message || "");
      // pi resolves timed-out requests itself, including ones deferred in the composer.
      if (Number.isFinite(r.timeout) && r.timeout > 0) {
        setTimeout(() => {
          const i = state.dialogs.findIndex(d => d.id === r.id);
          if (i >= 0) state.dialogs.splice(i, 1);
        }, r.timeout);
      }
      break;
    case "notify":
      toast(r.message, r.notifyType === "error" ? "error" : r.notifyType === "warning" ? "warning" : "info");
      break;
    case "setStatus":
      if (r.statusKey === "pi.desktop.quota") {
        presentation.quota = rememberQuota(r.statusText);
        break;
      }
      if (r.statusKey === "pi.desktop.catalog") { providerAck = r.statusText; break; }
      if (r.statusKey === "pi.desktop.approval") { state.approvalMode = r.statusText || null; break; }
      if (r.statusKey === "pi.desktop.provider-test") {
        try { testAck = JSON.parse(r.statusText); } catch { testAck = null; }
        break;
      }
      if (r.statusText) presentation.statuses[r.statusKey] = r.statusText;
      else delete presentation.statuses[r.statusKey];
      break;
    case "setWidget":
      if (r.widgetLines?.length) presentation.widgets[r.widgetKey] = r.widgetLines;
      else delete presentation.widgets[r.widgetKey];
      break;
    case "set_editor_text":
      presentation.editorText = r.text ?? "";
      break;
  }
}

export function answerDialog(req, fields) {
  const i = state.dialogs.indexOf(req);
  if (i >= 0) state.dialogs.splice(i, 1);
  pi.respond(req.id, fields).catch(report);
}

// ---------- loading ----------

function applyState(s) {
  state.sessionId = s.sessionId || null;
  if (state.openingSession?.id !== state.sessionId) state.openingSession = null;
  state.model = s.model || null;
  state.providerUnavailable = !!state.model && ((catalogPending && state.model.provider.startsWith("pi-desktop-")) ||
    !state.models.some(m => m.provider === s.model.provider && m.id === s.model.id));
  if (state.providerUnavailable) {
    state.model = null;
    state.stats = null;
    state.thinkingLevels = [];
  }
  state.thinking = s.thinkingLevel || "off";
  state.sessionFile = s.sessionFile || null;
  state.sessionName = s.sessionName || null;
  state.autoCompact = s.autoCompactionEnabled ?? null;
  if (s.autoCompactionEnabled === false) keepAutoCompactOn();
  if (state.cwd && lastSessions.get(state.cwd) !== state.sessionFile) {
    lastSessions.set(state.cwd, state.sessionFile);
    LS.set("projectSessions", JSON.stringify(Object.fromEntries(lastSessions)));
  }
  state.streaming = !!s.isStreaming;
  state.compacting = !!s.isCompacting;
}

let viewRevision = 0;
async function loadState() {
  const revision = viewRevision;
  const snapshot = await pi.send("get_state");
  if (revision === viewRevision) applyState(snapshot);
}

// Read into a local snapshot so Vue renders the new session in a single update.
async function readConversation() {
  const [session, history, thinking, stats, commands] = await Promise.all([
    pi.send("get_state"), pi.send("get_messages"), pi.send("get_available_thinking_levels"),
    pi.send("get_session_stats").catch(() => null), pi.send("get_commands"),
  ]);
  return { session, messages: (history.messages || []).map(withKey), levels: thinking.levels || [], stats, commands: commands.commands || [] };
}

function applyConversation({ session, messages, levels, stats, commands }) {
  const internal = desktopCommands(commands, extensionPath);
  const commandName = name => internal.find(c => c.name.split(":")[0] === name)?.name;
  quotaCommand = commandName("pi-desktop-refresh-quota");
  windowCommand = commandName("pi-desktop-context-window");
  forkCommand = commandName("pi-desktop-fork-answer");
  providerCommand = commandName("pi-desktop-reload-providers");
  testCommand = commandName("pi-desktop-test-provider");
  approvalCommand = commandName("pi-desktop-approval");
  state.commands = commands.filter(c => !internal.includes(c));
  state.messages = messages;
  state.tools = {};
  state.thinkingLevels = levels;
  state.stats = stats;
  applyState(session);
}

async function reloadMessages() {
  const revision = viewRevision;
  const { messages } = await pi.send("get_messages");
  if (revision !== viewRevision) return;
  state.tools = {};
  state.messages = keepKeys(state.messages, (messages || []).map(withKey));
}

async function loadThinkingLevels() {
  const revision = viewRevision;
  const { levels } = await pi.send("get_available_thinking_levels");
  if (revision === viewRevision) state.thinkingLevels = state.providerUnavailable ? [] : levels || [];
}

let statsRequest = 0;
export async function refreshStats() {
  const request = ++statsRequest;
  const cwd = state.cwd;
  const session = state.sessionFile;
  const stats = await pi.send("get_session_stats").catch(() => null);
  if (request === statsRequest && state.cwd === cwd && state.sessionFile === session) state.stats = state.providerUnavailable ? null : stats;
}

let sessionsRequest = 0;
export async function refreshSessions() {
  const cwd = state.cwd;
  if (!cwd) return;
  const request = ++sessionsRequest;
  const sessions = await pi.listSessions(cwd).catch(() => []);
  if (request === sessionsRequest && cwd === state.cwd) {
    state.sessions = sessions;
    if (state.openingSession && sessions.some(s => sameSessionFile(s.path,state.openingSession.path) && (s.name || s.preview))) state.openingSession = null;
  }
}

let settledCheck = 0;
async function afterRun(checkLimit) {
  const revision = viewRevision;
  const check = ++settledCheck;
  try {
    await loadState();
    if (revision !== viewRevision) return;
    await Promise.all([refreshStats(), refreshSessions()]);
    if (!checkLimit || revision !== viewRevision || check !== settledCheck || !canCompact.value || !state.autoCompact) return;
    const usage = state.stats?.contextUsage;
    if (preferences.earlyLimit !== "engine" && Number.isFinite(usage?.tokens) && usage.contextWindow > 0 &&
        usage.tokens >= Math.ceil(usage.contextWindow * Number(preferences.earlyLimit) / 100)) {
      await compact();
    }
  } catch { /* The active session may have changed while usage was being read. */ }
}

// Auto compaction is always on (Settings no longer offers a switch). A session that reports it
// off, e.g. from an older choice saved by pi, is switched back on once per session file.
let autoCompactFixedFor = null;
function keepAutoCompactOn() {
  const file = state.sessionFile;
  if (!state.running || state.exited || autoCompactFixedFor === file) return;
  autoCompactFixedFor = file;
  pi.send("set_auto_compaction", { enabled: true })
    .then(() => { if (state.sessionFile === file) state.autoCompact = true; })
    .catch(() => {});
}
// ---------- actions ----------

let subscribed = false;


export async function boot() {
  if (!subscribed) {
    pi.onRecord(onRecord);
    // Folders moved into the workspace while the app was in the background.
    window.addEventListener("focus", () => { if (state.cwd) alignWorkspace().catch(() => {}); });
    // And while it is in front: new folders are offered within seconds, deleted ones leave the sidebar.
    setInterval(() => { if (state.cwd && document.visibilityState === "visible") alignWorkspace().catch(() => {}); }, 10000);
    subscribed = true;
  }
  const info = await pi.appInfo();
  extensionPath = info.desktopExtension;
  state.archive = await pi.listArchive();
  const workspace = await pi.workspaceConfig().catch(() => null);
  if (workspace) {
    state.ignoredProjects = workspace.ignored || [];
    noteWorkspaceRoot(workspace.root);
  }
  state.providers = await pi.listProviders().catch(e => { report(e); return []; });
  state.home = info.home;
  state.computerUseEnabled = info.computerUseEnabled === true;
  state.computerUseError = info.computerUseError;
  state.computerUseProvider = info.computerUseProvider;
  state.computerUseScreenOwner = info.computerUseScreenOwner;
  state.computerUseAdhoc = info.computerUseAdhoc === true;
  state.chatDir = info.chatDir || "";
  state.hubDir = info.hubDir || "";
  configureDispatch({
    createClient: pi.createClient,
    desktopExtension: extensionPath,
    model: (role, cwd) => agentSetting(role,cwd).model || modelKey(state.model),
    fallback: () => agentModels.fallback,
    thinking: (role, cwd, model) => agentThinking(role, cwd, model),
    home: () => state.home,
    approval: () => preferences.approval,
    onReport: deliverReport,
    onActivity: refreshLivePreview,
    notify,
    onQuota: rememberQuota,
    load: () => saved("pi.desktop.requirements", null),
    save: value => LS.set("pi.desktop.requirements", JSON.stringify(value)),
  });
  const forgottenList = saved(forgottenKey, []);
  const forgotten = new Set(Array.isArray(forgottenList) ? forgottenList : []);
  const isProject = p => typeof p === "string" && p && p !== state.chatDir && p !== state.hubDir && !forgotten.has(p) && !projectIgnored(p);
  const recent = saved("recentProjects", []);
  uncheckedRecentProjects = Array.isArray(recent) ? recent.filter(isProject) : [];
  state.projects = [...new Set([...(Array.isArray(recent) ? recent : []), LS.get("cwd") || info.home])].filter(isProject);
  const discovered = pi.listProjects().then(paths => {
    state.projects = [...new Set([...state.projects, ...paths])].filter(isProject);
    // Session history can name workspace folders deleted while the app was closed.
    alignWorkspace().catch(() => {});
  }).catch(report);
  // A launch starts a new conversation where the user left off: a new chat in chat mode,
  // otherwise a new hub conversation (the sidebar expands only the open folder, the hub).
  // pi writes no session file until something is said, so this leaves no empty sessions behind.
  const landing = LS.get("mode") === "chat" && state.chatDir ? state.chatDir : state.hubDir;
  if (landing) {
    await openFolder(landing, { fresh: true });
    if (state.cwd) { alignWorkspace().catch(() => {}); return; }
  }
  let initial = LS.get("cwd") || info.home;
  if (projectHidden(initial)) {
    await discovered;
    initial = activeProjects.value[0] || (!projectArchived(info.home) && info.home);
  }
  if (initial) await openFolder(initial);
  if (!state.cwd && initial !== info.home && !projectArchived(info.home)) await openFolder(info.home);
  // After the first session is up, so the note process has a model to use.
  alignWorkspace().catch(() => {});
}

async function startPi(cwd, session = null, sessions = null) {
  ++viewRevision;
  ++statsRequest;
  ++sessionsRequest;
  state.starting = true;
  state.exited = null;
  state.stderr = [];
  state.dialogs = [];
  startupPresentation = { widgets: {}, statuses: {}, editorText: null, quota:null };
  state.retry = null;
  state.approvals = [];
  state.hubCards = [];
  state.approvalMode = null;
  const engine = engineFor(cwd);
  const mode = engine === "chat" ? "chat" : "code";
  try {
    if (engine === "hub") await alignWorkspace({ force: true }).catch(report);
    // Code sessions read the project list for the approval rules on other projects; refresh it in the background.
    else if (engine === "code") alignWorkspace().catch(() => {});
    await pi.start({ cwd, session, mode: engine });
    const [conversation, models, rows] = await Promise.all([
      readConversation(), pi.send("get_available_models"),
      sessions ?? pi.listSessions(cwd),
    ]);
    // Restarting the conversation on screen (a web search toggle, say) keeps the thread as it is.
    if (session && session === state.sessionFile && cwd === state.cwd) conversation.messages = keepKeys(state.messages, conversation.messages);
    closePreview();
    state.cwd = cwd;
    state.mode = mode;
    state.desktopWindowModel = null;
    state.sessions = rows;
    state.models = models.models || [];
    catalogPending = false;
    state.queue = { steering: [], followUp: [] };
    applyConversation(conversation);
    state.running = true;
    LS.set("mode", mode);
    if (engine === "code") {
      rememberProject(cwd);
      await applyApprovalMode(preferences.approval);
    } else if (engine === "hub") {
      LS.set("cwd", cwd);
      await applyHubModel();
      flushReports();
    }
  } catch (e) {
    closePreview();
    Object.assign(state, {
      cwd, mode, sessionFile: session, sessionId: null, sessionName: null, running: false,
      streaming: false, compacting: false, autoCompact: null, sessions: sessions || [],
      messages: [], tools: {}, model: null, models: [], thinkingLevels: [], stats: null,
      commands: [], queue: { steering: [], followUp: [] },
    });
    state.exited ??= { code: null, error: e?.message || String(e) };
  } finally {
    Object.assign(state, startupPresentation);
    startupPresentation = null;
    state.starting = false;
  }
}

export async function openFolder(cwd, { sessionPath, fresh = false } = {}) {
  if (navigationBusy.value) return;
  if (projectArchived(cwd)) return toast(tr('请先在「已归档」中恢复此项目。'));
  if (projectIgnored(cwd)) return;
  if (sessionArchived(sessionPath)) return;
  // A project left with an unsent new conversation opens on that conversation again.
  if (!sessionPath && drafts.has(newDraftKey(cwd))) fresh = true;
  state.switching = true;
  try {
    const sessions = await pi.listSessions(cwd);
    // A session a background agent is writing must not get a second writer.
    const usable = s => !isBusySession(s.path);
    const previous = sessions.find(s => s.path === lastSessions.get(cwd) && usable(s));
    const target = fresh ? null : ((sessionPath && !isBusySession(sessionPath) ? sessionPath : null) || previous?.path || sessions.find(usable)?.path || null);
    await startPi(cwd, target, sessions);
  } catch (e) {
    report(e);
  } finally {
    state.switching = false;
  }
}
// A handoff always opens its own hub session. Ordinary tab switches still resume drafts.
const leftWithDraft = {};
const confirmationKey = "pi.desktop.unconfirmedIdeas";
const unconfirmedIdeas = new Set(saved(confirmationKey, []));
const mustConfirmCards = () => unconfirmedIdeas.has(state.sessionId);
function confirmIdeaManually(session, pending) {
  if (pending) unconfirmedIdeas.add(session); else unconfirmedIdeas.delete(session);
  LS.set(confirmationKey, JSON.stringify([...unconfirmedIdeas]));
}

export async function makeItReal(message) {
  if (!isChat.value || state.nextMode || navigationBusy.value) return;
  if (!state.hubDir) return report(tr('无法打开中控目录。'));
  const idea = ideaHandoff(state.messages, message, state.cwd);
  if (!idea) return;
  if (state.sessionFile) leftWithDraft.chat = { cwd: state.cwd, sessionPath: state.sessionFile };
  // The hub conversation takes the chat's title: its own first message (the handoff) is never shown.
  const title = sessionTitle();
  state.nextMode = "code";
  state.ideaOpening = true;
  try {
    await openFolder(state.hubDir, { fresh: true });
    if (!isHub.value || !state.running || !state.sessionId) {
      report(state.exited?.error || tr('无法打开中控目录。'));
      state.ideaOpening = false;
      return;
    }
    state.ideaDraftSession = state.sessionId;
    confirmIdeaManually(state.sessionId, true);
    state.sendingIdea = true;
  } finally { state.nextMode = null; }
  try {
    await sendPrompt(idea.text, idea.images);
    const session = state.sessionId;
    pi.send("set_session_name", { name: title }).then(() => {
      if (state.sessionId === session) state.sessionName = title;
      return refreshSessions();
    }).catch(() => {});
  }
  catch (e) { state.editorImages = idea.images; state.editorText = idea.text; report(e); }
  finally { state.sendingIdea = false; state.ideaOpening = false; }
}

export async function switchMode(mode) {
  if (mode === state.mode || state.nextMode || navigationBusy.value || !["chat", "code"].includes(mode)) return;
  const target = mode === "code" ? state.hubDir : state.chatDir;
  if (!target) return toast(mode === "code" ? tr('无法打开中控目录。') : tr('无法打开对话目录。'), "error");
  if (state.messages.length && state.sessionFile && drafts.has(draftKeyOf(state))) {
    leftWithDraft[state.mode] = { cwd: state.cwd, sessionPath: state.sessionFile };
  } else if (!state.ideaDraftSession || state.sessionId !== state.ideaDraftSession) {
    leftWithDraft[state.mode] = null;
  }
  const back = leftWithDraft[mode];
  leftWithDraft[mode] = null;
  state.nextMode = mode;
  try {
    // Without a draft to return to, the switch opens a new conversation (where a new one's draft waits).
    await openFolder(back?.cwd || target, back ? { sessionPath: back.sessionPath } : { fresh: true });
  } finally { state.nextMode = null; }
}

export const restart = () => navigationBusy.value ? undefined : startPi(state.cwd, state.sessionFile);

// Web search for chat and hub conversations (src-tauri/src/web_search.rs), shared by the composer
// toggle and Settings. pi reads the switch when it starts, so a change restarts the open chat or hub.
export const webSearch = reactive({ enabled: false, hasKey: false, keyHint: "", loaded: false, saving: false });
export async function loadWebSearch() {
  try { Object.assign(webSearch, await pi.webSearchSettings(), { loaded: true }); }
  catch (e) { toast(String(e?.message || e), "error"); }
}
export async function saveWebSearch(fields) {
  if (webSearch.saving) return false;
  webSearch.saving = true;
  try {
    Object.assign(webSearch, await pi.saveWebSearch(fields), { loaded: true });
    if ((isChat.value || isHub.value) && state.running && !navigationBusy.value) restart();
    return true;
  } catch (e) { toast(String(e?.message || e), "error"); return false; }
  finally { webSearch.saving = false; }
}

export async function testProviderModel(id, modelId) {
  if (navigationBusy.value || !state.running || !testCommand) throw new Error(tr('请在 pi 空闲时测试连接。'));
  state.updatingProviders = true;
  try {
    const token = crypto.randomUUID();
    const args = JSON.stringify({ provider: "pi-desktop-" + id, modelId, token });
    await pi.send("prompt", { message: "/" + testCommand + " " + args });
    if (testAck?.token !== token) throw new Error(tr('pi 未返回连接结果。'));
    if (testAck.status !== "ok") throw new Error(testAck.status);
  } finally { state.updatingProviders = false; }
}

// A provider edit updates the running registry in place, preserving the current chat and draft.
export async function updateProviders(operation, authRefresh) {
  if (navigationBusy.value) throw new Error(tr('请在本轮任务结束后更改供应商。'));
  state.updatingProviders = true;
  try {
    const before = state.providers;
    const result = operation ? await operation() : { providers: await pi.listProviders() };
    state.providers = result.providers;
    if (result.warning) toast(result.warning, "warning");
    if (!state.running || state.exited) return;
    try {
      if (!providerCommand) throw new Error(tr('桌面供应商扩展尚未加载。'));
      const token = crypto.randomUUID();
      await pi.send("prompt", { message: "/" + providerCommand + " " + JSON.stringify({ token, authRefresh }) });
      if (providerAck !== token) throw new Error(tr('pi 未完成供应商刷新。'));
      const { models } = await pi.send("get_available_models");
      state.models = models || [];
      const current = (await pi.send("get_state")).model;
      const selected = state.providers.find(p => "pi-desktop-" + p.id === current?.provider);
      if (authRefresh?.network && !state.models.some(m => m.provider === current?.provider && m.id === current?.id)) {
        const first = visibleModels.value.find(m => m.provider === authRefresh.provider);
        if (first) await pi.send("set_model", { provider:first.provider, modelId:first.id });
      }
      if (selected && (catalogPending || before.find(p => p.id === selected.id)?.revision !== selected.revision) &&
          state.models.some(m => m.provider === current.provider && m.id === current.id)) {
        await pi.send("set_model", { provider: current.provider, modelId: current.id });
        state.desktopWindowModel = null;
      }
      catalogPending = false;
      await loadState();
      await Promise.all([loadThinkingLevels(), refreshStats()]);
    } catch (e) {
      catalogPending = true;
      if (state.model?.provider.startsWith("pi-desktop-")) { state.providerUnavailable = true; state.model = null; }
      throw new Error((operation ? tr('配置已保存。') : "") + tr('模型列表刷新失败，请点击刷新重试。') + (e.message || ""));
    }
  } finally { state.updatingProviders = false; }
}

async function showSwitchedSession(sessionPath) {
  closePreview();
  try {
    applyConversation(await readConversation());
    if (isHub.value) { await applyHubModel(); flushReports(); }
  } catch {
    // pi has already switched. Reconnect to the intended session before accepting input.
    await startPi(state.cwd, sessionPath, state.sessions);
  }
}

// While a task runs, other sessions open as read-only previews; the run keeps going.
let previewRequest = 0;

let quotaCommand;
export async function retryQuota() {
  if (!quotaCommand || !state.running || navigationBusy.value) return;
  await pi.send("prompt", {message:"/" + quotaCommand}).catch(report);
}
pi.setQuotaSeen(() => {
  const seen = Object.fromEntries(Object.entries(state.quotas).filter(([, q]) => q.windows?.length || q.balances?.length).map(([k, q]) => [k, q.updatedAt]));
  return Object.keys(seen).length ? JSON.stringify(seen) : null;
});
/** Parse a quota report (from the main process or an agent) and keep it by model. */
function rememberQuota(text) {
  let q = null;
  try { q = JSON.parse(text); } catch {}
  if (!q || !Array.isArray(q.windows) || !Number.isFinite(q.updatedAt) || !q.provider || !q.modelId) return null;
  const key = q.provider + "/" + q.modelId;
  const known = state.quotas[key];
  // A process that just picked the model reports empty rows before its first query.
  if (!known || q.updatedAt >= known.updatedAt && (q.confirmed === true || q.windows.length || q.balances?.length || !(known.windows.length || known.balances?.length)))
    state.quotas[key] = q;
  return q;
}
/** The model a saved session last answered with, from its messages. */
export function sessionModel(messages) {
  for (let i = (messages?.length ?? 0) - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role === "assistant" && m.provider && m.model) return { provider: m.provider, id: m.model };
  }
  return null;
}
export async function previewSession(s) {
  if (state.running && !state.exited && sameSessionFile(s.path, state.sessionFile)) {
    closePreview();
    markSeen(s.path, s.id);
    return;
  }
  const request = ++previewRequest;
  state.preview = { path: s.path, cwd: s.cwd, id: s.id || null, name: s.name || s.preview || tr('未命名会话'), messages: [], loading: true };
  try {
    const messages = (await pi.readSessionView(s.path)).map(withKey);
    if (request === previewRequest) {
      state.preview = { ...state.preview, messages, loading: false };
      markSeen(s.path, s.id);
    }
  } catch (e) {
    if (request === previewRequest) state.preview = null;
    report(e);
  }
}
// A preview of a session a background agent is writing follows it.
let previewTimer = null;
function refreshLivePreview() {
  if (previewTimer || !state.preview) return;
  previewTimer = setTimeout(async () => {
    previewTimer = null;
    const p = state.preview;
    if (!p) return;
    try {
      const messages = (await pi.readSessionView(p.path)).map(withKey);
      if (state.preview?.path === p.path) state.preview = { ...state.preview, messages, loading: false };
    } catch {}
  }, 800);
}
export function closePreview() {
  ++previewRequest;
  state.preview = null;
}

export async function openSession(s) {
  if (projectHidden(s.cwd) || sessionArchived(s.path)) return;
  if (state.running && !state.exited && sameSessionFile(s.path, state.sessionFile)) {
    closePreview();
    markSeen(state.sessionFile, state.sessionId || s.id);
    return;
  }
  if (isBusySession(s.path)) return previewSession(s);
  if (changingSession.value) return;
  if (agentBusy.value) return previewSession(s);
  if (!state.running || state.exited || s.cwd !== state.cwd) {
    await openFolder(s.cwd || state.cwd, { sessionPath: s.path });
  } else {
    state.switching = true;
    ++viewRevision;
    ++statsRequest;
    try {
      const r = await pi.send("switch_session", { sessionPath: s.path });
      if (r?.cancelled) return;
      await showSwitchedSession(s.path);
    } catch (e) {
      report(e);
      return;
    } finally {
      state.switching = false;
    }
  }
  if (state.running && !state.exited && (sameSessionFile(s.path, state.sessionFile) || (s.id && s.id === state.sessionId))) {
    markSeen(state.sessionFile || s.path, state.sessionId || s.id);
  }
}

export async function newSessionForMode() {
  if (navigationBusy.value || state.nextMode) return;
  if (isChat.value || (isHub.value && state.running && !state.exited)) return newSession();
  if (state.hubDir) return openFolder(state.hubDir, { fresh: true });
}

export async function newSession() {
  if (navigationBusy.value || !state.running) return;
  if (projectArchived(state.cwd)) return toast(tr('新建会话前请先恢复此项目。'));
  state.switching = true;
  ++viewRevision;
  ++statsRequest;
  try {
    const r = await pi.send("new_session");
    if (r?.cancelled) return;
    await showSwitchedSession(null);
    await refreshSessions();
  } catch (e) {
    report(e);
  } finally {
    state.switching = false;
  }
}

export async function forkAnswer(message) {
  if (navigationBusy.value || !state.running || state.exited) return false;
  const index = state.messages.filter(m => m.role === "assistant").indexOf(message);
  if (!forkCommand || !state.sessionId || index < 0) {
    toast(tr('当前回答无法创建分支，请重新打开会话。'), "error");
    return false;
  }
  const sessionId = state.sessionId;
  const name = state.sessionName || state.sessions.find(s => s.path === state.sessionFile)?.preview || tr('对话');
  state.switching = true;
  ++viewRevision;
  ++statsRequest;
  try {
    const target = { sessionId, index, timestamp: message.timestamp, responseId: message.responseId };
    const result = await pi.send("prompt", { message: `/${forkCommand} ${JSON.stringify(target)}` });
    const session = await pi.send("get_state");
    if (result?.disposition !== "handled" || session.sessionId === sessionId) return false;
    await pi.send("set_session_name", { name: tr('分支 · {0}', name.replace(/^(?:分支|Branch) · /, "").slice(0, 60)) }).catch(report);
    await showSwitchedSession(session.sessionFile);
    await refreshSessions();
    if (state.exited || state.sessionId !== session.sessionId) return false;
    toast(tr('已打开分支会话'));
    return true;
  } catch (error) {
    report(error);
    // A replacement may already have finished inside pi before its reply reached the UI.
    if (state.running && !state.exited) {
      try { applyConversation(await readConversation()); await refreshSessions(); }
      catch (syncError) { report(syncError); }
    }
    return false;
  }
  finally { state.switching = false; }
}

/** mode: "prompt" (default; steers while streaming) or "followUp". */
export async function sendPrompt(text, images = [], mode = "prompt") {
  if (changingSession.value) throw new Error(tr('请等待会话打开后再发送。'));
  await applyApprovalMode(preferences.approval);
  if (isHub.value && state.hubModelError && !state.changingModel) {
    await applyHubModel();
    if (state.hubModelError) throw new Error(state.hubModelError);
  }
  if (state.authenticating || state.updatingProviders || state.providerUnavailable || !state.model) throw new Error(tr('请先选择可用模型。'));
  if (state.applyingWindow || state.changingModel) throw new Error(tr('模型正在更新，请稍后发送。'));
  const tokens = nextWindow.value;
  if (tokens && tokens !== state.model?.contextWindow) {
    if (!windowCommand) throw new Error(tr('上下文长度扩展未加载，请重新启动 pi。'));
    state.applyingWindow = true;
    try {
      const { provider, id } = state.model;
      const args = JSON.stringify({ provider, id, tokens });
      const result = await pi.send("prompt", { message: `/${windowCommand} ${args}` });
      await loadState();
      if (result?.disposition !== "handled" || state.model?.provider !== provider || state.model?.id !== id || state.model?.contextWindow !== tokens) {
        throw new Error(tr('pi 未应用新的上下文长度，消息已退回输入框。'));
      }
      state.desktopWindowModel = tokens === windowModel.value?.contextWindow ? null : windowKey.value;
      await refreshStats();
      await submitPrompt(text, images, mode);
    } finally { state.applyingWindow = false; }
    return;
  }
  await submitPrompt(text, images, mode);
}

async function submitPrompt(text, images, mode) {
  const first = state.sessionId && state.sessionFile && !state.messages.some(m => m.role === "user") &&
    !state.sessions.some(s => sameSessionFile(s.path,state.sessionFile) && (s.name || s.preview));
  const {body, paths} = splitAttachments(text);
  const preview = splitPins(splitSkillBlock(body).body).body.trim().split("\n")[0].slice(0,80) ||
    paths[0]?.split(/[/\\]/).pop() || tr('图片');
  const row = first ? { id:state.sessionId, path:state.sessionFile, cwd:state.cwd, preview, modified:Date.now() } : null;
  if (row) state.openingSession = row;
  const revision = viewRevision;
  try {
    if (isHub.value) await alignWorkspace({ force: true, wait: 10000 }).catch(report);
    if (revision !== viewRevision) throw new Error(tr('会话已切换，请重新发送。'));
    const fields = { message: text };
    if (images.length) fields.images = images;
    if (state.streaming) fields.streamingBehavior = mode === "followUp" ? "followUp" : "steer";
    state.sent++;
    const reply = await pi.send("prompt", fields);
    if (row && reply?.disposition === "handled" && state.openingSession?.id === row.id) state.openingSession = null;
  } catch (error) {
    if (row && state.openingSession?.id === row.id) state.openingSession = null;
    throw error;
  }
}

export async function abort() {
  try {
    const q = await pi.send("clear_queue");
    const back = [...(q?.steering || []), ...(q?.followUp || [])].join("\n\n");
    if (back) state.editorText = back;
    await pi.send("abort");
  } catch (e) {
    report(e);
  }
}

export async function refreshAvailableModels() {
  if (!state.running || state.exited || navigationBusy.value) return;
  const revision = viewRevision;
  const previous = state.models;
  const { models } = await pi.send("get_available_models");
  if (revision === viewRevision && state.models === previous && !navigationBusy.value) {
    state.models = models || [];
  }
}

export async function setModel(key) {
  if (navigationBusy.value) return;
  const m = state.models.find((x) => `${x.provider}/${x.id}` === key);
  if (!m) return;
  if (isHub.value) {
    await setHubPreference({ model: key });
    return;
  }
  state.changingModel = true;
  try {
    state.model = await pi.send("set_model", { provider: m.provider, modelId: m.id });
    state.desktopWindowModel = null;
    await loadThinkingLevels();
    await loadState();
    refreshStats();
  } catch (e) {
    report(e);
  } finally { state.changingModel = false; }
}

// ---------- project notes for the hub (lib/projectNotes.js) ----------

const noteDeps = () => ({
  createClient: pi.createClient, workspaceIndex: pi.workspaceIndex,
  saveProjectNote: pi.saveProjectNote, projectBrief: pi.projectBrief,
  readLatestMessages: latestProjectMessages,
  storage: localStorage, cwd: state.hubDir || state.chatDir,
  selectModel: client => selectTaskModel(client, agentModels.hub.model || modelKey(state.model), agentModels.fallback),
});

const noteToast = notes => notes.length === 1
  ? tr('已写好 {0} 的项目说明，可在「设置 → 工作区与项目」修改', notes[0].path.split("/").pop())
  : tr('已为 {0} 个项目写好说明，可在「设置 → 工作区与项目」修改', notes.length);

let noteQueue = null;
function notes() {
  noteQueue ??= createNoteQueue({
    ...noteDeps(),
    // Read when each note is written: the hub folder and the model are known only after boot.
    get cwd() { return state.hubDir || state.chatDir; },
    selectModel: client => noteDeps().selectModel(client),
    ready: () => !!(agentModels.hub.model || state.model || agentModels.fallback),
    onBusy: paths => { state.describing = paths; },
    onDescribed: done => { state.workspaceVersion++; toast(noteToast(done)); },
    onFound: foundProjects,
  });
  return noteQueue;
}

/**
 * Bring <workspace>/.filo/workspace.json in line with the folders (vanished ones
 * are marked, new ones offered for registration) and describe registered
 * projects that have no description yet. Returns the project list.
 */
export async function alignWorkspace(options) {
  const index = await notes().align(options);
  showWorkspaceProjects(index);
  const recent = uncheckedRecentProjects;
  uncheckedRecentProjects = [];
  const candidates = recent.filter(path => canOfferProject(path, index));
  if (candidates.length) {
    const found = await pi.inspectPaths(candidates).catch(() => []);
    for (const { path, dir } of found) {
      if (dir) queueProjectRegistration(path, index);
    }
  }
  dropDeletedProjects(index).catch(() => {});
  return index;
}

// ---------- skills and MCP servers the user can name in the hub ----------

let capabilitiesAt = 0;
/** Read the skills and MCP servers project leads can use (from the hub index), at most every few seconds. */
export async function loadHubCapabilities({ force = false } = {}) {
  if (!force && state.hubCapabilities && Date.now() - capabilitiesAt < 5000) return state.hubCapabilities;
  capabilitiesAt = Date.now();
  try {
    const index = await pi.hubIndex();
    state.hubCapabilities = {
      user: { skills: index?.user?.skills || [], mcp: index?.user?.mcp || [] },
      projects: (index?.projects || []).map(p => ({ name: p.name, path: p.path, skills: p.skills || [], mcp: p.mcp || [] })),
    };
  } catch (e) { report(e); }
  return state.hubCapabilities;
}

/** What a lead in this project can use; with no project, the user-level ones. Same rule as desktop/hub.js. */
export function capabilitiesFor(projectPath) {
  const caps = state.hubCapabilities;
  if (!caps) return { skills: [], mcp: [] };
  const own = projectPath ? caps.projects.find(p => p.path === projectPath) : null;
  return {
    skills: [...(own?.skills || []), ...caps.user.skills.filter(s => !(own?.skills || []).some(o => o.name === s.name))],
    mcp: own ? own.mcp : caps.user.mcp,
  };
}

/** Everything the composer can offer: user-level entries, then each project's own, labelled with the project. */
export function allCapabilities() {
  const caps = state.hubCapabilities;
  if (!caps) return [];
  const out = [];
  const add = (kind, item, project) => {
    const key = `${kind}:${item.name}`;
    const row = out.find(x => x.key === key);
    if (row) { if (project && !row.projects.includes(project)) row.projects.push(project); return; }
    out.push({ key, kind, name: item.name, description: item.description || "", origin: item.origin || "", enabled: item.enabled !== false, projects: project ? [project] : [] });
  };
  for (const s of caps.user.skills) add("skill", s, null);
  for (const m of caps.user.mcp) add("mcp", m, null);
  for (const p of caps.projects) {
    for (const s of p.skills) add("skill", s, p.name);
    for (const m of p.mcp) if (m.scope === "project") add("mcp", m, p.name);
  }
  return out;
}

let workspaceRoot; // undefined until read; settings report changes (noteWorkspaceRoot)
export function noteWorkspaceRoot(root) { workspaceRoot = root || null; }

/**
 * A project folder deleted from the workspace leaves the sidebar too, even if
 * old sessions still name it. Checked on disk, so a list a few seconds old
 * (align is throttled) never drops a folder that was just created.
 */
async function dropDeletedProjects(index) {
  if (workspaceRoot === undefined) workspaceRoot = (await pi.workspaceConfig().catch(() => ({}))).root || null;
  const root = workspaceRoot;
  if (!root) return;
  const listed = new Set(index.filter(p => !p.missing).map(p => p.path));
  const parent = p => p.slice(0, p.lastIndexOf("/"));
  const candidates = state.projects.filter(p => parent(p) === root && !p.slice(root.length + 1).startsWith(".") && !listed.has(p) && !projectArchived(p));
  if (!candidates.length) return;
  const found = await pi.inspectPaths(candidates);
  const gone = candidates.filter(p => found.find(f => f.path === p)?.exists === false);
  if (gone.length) forgetProjects(gone);
}

/** List workspace projects in the sidebar, including new folders that have no session yet. */
export function showWorkspaceProjects(index) {
  state.newProjects = state.newProjects.filter(p => !projectArchived(p.path) &&
    (!projectIgnored(p.path) || p.manual) && !index.some(row => row.registered && sameSessionFile(row.path, p.path)));
  const known = new Set(state.projects);
  const added = index.filter(p => !p.missing && !projectHidden(p.path) && !known.has(p.path) && p.path !== state.chatDir && p.path !== state.hubDir).map(p => p.path);
  if (!added.length) return;
  unforget(added); // a cleaned project whose folder came back
  state.projects = [...state.projects, ...added];
}

// Projects cleaned in settings (their folder is gone) stay out of the sidebar,
// even though old sessions still name them.
const forgottenKey = "forgottenProjects";
function unforget(paths) {
  const list = saved(forgottenKey, []);
  if (Array.isArray(list) && list.some(p => paths.includes(p))) LS.set(forgottenKey, JSON.stringify(list.filter(p => !paths.includes(p))));
}

/** Settings → 工作区与项目 → 清理: take the projects out of the sidebar too. */
export function forgetProjects(paths) {
  if (!paths.length) return;
  state.projects = state.projects.filter(p => !paths.includes(p));
  const recent = saved("recentProjects", []);
  if (Array.isArray(recent)) LS.set("recentProjects", JSON.stringify(recent.filter(p => !paths.includes(p))));
  const list = saved(forgottenKey, []);
  LS.set(forgottenKey, JSON.stringify([...new Set([...(Array.isArray(list) ? list : []), ...paths])].slice(-200)));
}

// ---------- new folders in the workspace: ask, then register ----------

const dismissedKey = "pi.desktop.dismissedFolders";
const dismissed = () => { const v = saved(dismissedKey, []); return new Set(Array.isArray(v) ? v : []); };
let uncheckedRecentProjects = [];

/** The queue found settled, unregistered folders: ask about the ones not answered yet. */
function foundProjects(found, pending) {
  const no = dismissed();
  // Registered meanwhile (settings, another window) or gone: stop asking, unless a registration is running.
  // Manually picked and recently opened folders can be outside the workspace scan.
  const kept = state.newProjects.filter(p => p.status === "registering" || p.opened || pending.includes(p.path));
  const fresh = found.filter(f => !projectHidden(f.path) && !no.has(f.path) && !kept.some(p => sameSessionFile(p.path, f.path))).map(f => ({ ...f, status: "ask" }));
  if (fresh.length || kept.length !== state.newProjects.length) state.newProjects = [...kept, ...fresh];
}

function canOfferProject(path, index, manual = false) {
  return path && ![state.home, state.chatDir, state.hubDir, workspaceRoot].includes(path) &&
    !projectArchived(path) && (manual || (!projectIgnored(path) && !dismissed().has(path))) &&
    !index.some(p => p.registered && sameSessionFile(p.path, path));
}

function queueProjectRegistration(path, index, manual = false) {
  if (!canOfferProject(path, index, manual)) return;
  const pending = state.newProjects.find(p => sameSessionFile(p.path, path));
  if (pending) {
    pending.opened = true;
    pending.manual ||= manual;
    if (manual) state.newProjects = [pending, ...state.newProjects.filter(p => p !== pending)];
    return;
  }
  const name = path.split(/[\\/]/).filter(Boolean).pop() || path;
  const row = { path, name, status: "ask", opened: true, manual };
  state.newProjects = manual ? [row, ...state.newProjects] : [...state.newProjects, row];
}

/** Both pickers ask before making an unregistered directory available to the hub. */
export async function addProjectFolder(path, { open = false } = {}) {
  if (projectArchived(path)) return toast(tr('请先在「已归档」中恢复此项目。'));
  const index = await alignWorkspace({ force: true });
  queueProjectRegistration(path, index, true);
  if (open && !projectIgnored(path) && path !== state.cwd) await openFolder(path);
}

/** Not now: stop asking about these folders. They stay unregistered; settings can still register them. */
export function dismissNewProjects(paths) {
  LS.set(dismissedKey, JSON.stringify([...new Set([...dismissed(), ...paths])].slice(-500)));
  state.newProjects = state.newProjects.filter(p => !paths.includes(p.path));
}

const setNewStatus = (path, status) => {
  state.newProjects = state.newProjects.map(p => p.path === path ? { ...p, status } : p);
};

const registeringProjects = new Set();
/** Confirmation commits registration. Description generation runs through the workspace queue. */
export async function registerProjects(paths) {
  for (const path of paths) {
    if (projectArchived(path) || registeringProjects.has(path)) continue;
    registeringProjects.add(path);
    setNewStatus(path, "registering");
    try {
      const index = await pi.registerProject(path);
      state.ignoredProjects = state.ignoredProjects.filter(p => !sameSessionFile(p, path));
      state.newProjects = state.newProjects.filter(p => !sameSessionFile(p.path, path));
      showWorkspaceProjects(index);
      state.workspaceVersion++;
    } catch (e) {
      report(e);
      setNewStatus(path, "failed");
    } finally {
      registeringProjects.delete(path);
    }
  }
  alignWorkspace({ force: true }).catch(() => {});
}

/** Settings → 工作区与项目 → 重新生成: describe a project again from its files, or from its latest conversation when the folder is empty. */
export async function regenerateNote(project) {
  if (state.describing.includes(project.path)) return;
  state.describing = [...state.describing, project.path];
  try {
    const result = await describeFromFiles(project.path, noteDeps(), { force: true, hasDescription: !!project.description });
    if (result.status === "saved") toast(noteToast([result.note]));
    else if (result.status === "empty") toast(tr('{0} 是空文件夹，也没有对话可以参考', project.name), "warning");
    else if (result.status === "insufficient") toast(tr('{0} 的文件和会话信息不足，可以手动填写说明。', project.name), "warning");
    else if (result.status === "failed") toast(tr('模型返回的内容无法用作 {0} 的项目说明。', project.name), "error");
    state.workspaceVersion++;
  } catch (e) { report(e); }
  finally { state.describing = state.describing.filter(p => p !== project.path); }
}

/** Write the hub's note for a workspace project that has none, from a conversation in it. */
export async function noteProject(path, messages) {
  try {
    if (projectHidden(path) || state.describing.includes(path)) return null; // being written from its files
    const note = await describeProject(path, messages, noteDeps());
    if (!note) return null;
    state.workspaceVersion++;
    toast(noteToast([note]));
    return note;
  } catch (e) {
    console.warn("project note failed", e);
    return null;
  }
}

async function latestProjectMessages(path) {
  if (projectHidden(path)) return [];
  const [latest] = await pi.listSessions(path);
  return latest ? pi.readSessionView(latest.path) : [];
}

// ---------- dispatcher role models (lib/agentModels.js) ----------

/** The model configured for a role in a project, or null to follow the session on screen. */
export function agentModel(role, cwd = "") {
  const key = agentSetting(role, cwd).model;
  return key ? state.models.find(m => modelKey(m) === key) || null : null;
}

/** The role's thinking level when its model accepts it, else the session's level if that fits. */
function agentThinking(role, cwd = "", model = agentModel(role, cwd) || state.model) {
  const levels = levelsFor(model);
  const level = agentSetting(role, cwd).thinking;
  if (level && levels.includes(level)) return level;
  return levels.includes(state.thinking) ? state.thinking : null;
}

let hubSettingsPending = false;

export function setHubPreference(fields) {
  Object.assign(agentModels.hub, fields);
  const model = agentModel("hub");
  if (model && !levelsFor(model).includes(agentModels.hub.thinking)) agentModels.hub.thinking = "";
  hubSettingsPending = true;
  return syncHubSettings();
}

async function syncHubSettings() {
  if (!hubSettingsPending || navigationBusy.value || !isHub.value || !state.running || state.exited) return;
  await applyHubModel();
  if (state.hubModelError) report(state.hubModelError);
}

/** The saved hub choice applies to new and reopened conversations and changes made while idle. */
async function applyHubModel() {
  if (!isHub.value || !state.running || state.exited) return;
  hubSettingsPending = false;
  const current = modelKey(state.model);
  const primary = agentModels.hub.model || current;
  if (!primary && !agentModels.fallback) {
    pi.setModelRecovery(null);
    state.hubModelError = tr('请先选择可用模型。');
    return;
  }
  state.changingModel = true;
  try {
    const selected = await selectTaskModel(pi, primary,agentModels.fallback,state.model);
    if (modelKey(selected) !== primary) toast(tr('已切换到兜底模型 {0}。', selected.name || selected.id), "warning");
    const level = agentThinking("hub","",selected);
    if (level && (modelKey(selected) !== current || level !== state.thinking)) {
      await pi.send("set_thinking_level", { level });
    }
    state.hubModelError = "";
    if (modelKey(selected) !== current) state.desktopWindowModel = null;
    await loadState();
    await loadThinkingLevels();
    refreshStats();
  } catch (e) {
    state.hubModelError = e?.message || String(e);
  } finally { state.changingModel = false; }
}
watch(() => agentModels.fallback, () => {
  hubSettingsPending = true;
  void syncHubSettings();
});
watch(navigationBusy, busy => { if (!busy) void syncHubSettings(); });

export async function setThinking(level) {
  if (isHub.value) {
    await setHubPreference({ thinking: level });
    return;
  }
  try {
    await pi.send("set_thinking_level", { level });
    state.thinking = level;
  } catch (e) {
    report(e);
  }
}

export async function compact() {
  if (changingSession.value || !canCompact.value) return;
  state.compactPending = true;
  try {
    await pi.send("compact");
    await Promise.all([reloadMessages(), refreshStats()]);
    toast(tr('会话已压缩'));
  } catch (e) {
    report(e);
  } finally {
    state.compactPending = false;
  }
}

// ---------- message actions ----------

/** Retry the last failed answer. A turn that failed before any work resends the
 * same prompt; one that failed midway asks the model to continue. pi leaves the
 * failed message out of model context either way. */
export async function retryMessage(msg) {
  if (navigationBusy.value || !state.running || state.exited) return;
  const at = state.messages.indexOf(msg);
  let u = at - 1;
  while (u >= 0 && state.messages[u].role !== "user") u--;
  if (at < 0 || u < 0) return;
  const user = state.messages[u];
  const immediate = state.messages.slice(u + 1, at).every(m => m.role !== "assistant" && m.role !== "toolResult");
  try {
    if (immediate) await sendPrompt(textOf(user), imagesOf(user));
    else await sendPrompt("继续完成上面的任务。");
  } catch (e) { report(e); }
}

/** Branch before a user message and put it back into the composer for editing. */
export async function editMessage(msg) {
  if (navigationBusy.value || !state.running || state.exited) return false;
  const users = state.messages.filter(m => m.role === "user");
  const fromEnd = users.length - 1 - users.indexOf(msg);
  const text = textOf(msg).trim();
  const name = sessionTitle().replace(/^(?:分支|Branch) · /, "").slice(0, 60);
  state.switching = true;
  ++viewRevision;
  ++statsRequest;
  try {
    const { messages = [] } = await pi.send("get_fork_messages");
    const same = m => (m?.text || "").trim() === text;
    const target = same(messages[messages.length - 1 - fromEnd]) ? messages[messages.length - 1 - fromEnd] : [...messages].reverse().find(same);
    if (!target) throw new Error(tr('找不到这条消息，请重新打开会话后再试。'));
    const result = await pi.send("fork", { entryId: target.entryId });
    if (result?.cancelled) return false;
    const session = await pi.send("get_state");
    await pi.send("set_session_name", { name: tr('分支 · {0}', name) }).catch(report);
    await showSwitchedSession(session.sessionFile);
    await refreshSessions();
    state.editorImages = imagesOf(msg);
    state.editorText = result?.text ?? textOf(msg);
    toast(tr('已在分支会话中打开，修改后重新发送'));
    return true;
  } catch (error) {
    report(error);
    if (state.running && !state.exited) {
      try { applyConversation(await readConversation()); await refreshSessions(); } catch {}
    }
    return false;
  } finally { state.switching = false; }
}

/** `!cmd` runs in the project directory; `!!cmd` keeps the output out of model context. */
export async function runShell(command, excludeFromContext = false) {
  if (state.mode === "chat") throw new Error(tr('对话模式不能执行命令，请切换到动手模式。'));
  if (isHub.value) throw new Error(tr('中控不能执行命令，请在项目中执行。'));
  if (navigationBusy.value || !state.running || state.exited) throw new Error(tr('请在 pi 空闲时执行命令。'));
  state.shell = { command, output: "", excludeFromContext };
  try {
    const result = await pi.send("bash", { command, excludeFromContext });
    await reloadMessages();
    if (result?.cancelled) toast(tr('命令已中止'));
  } finally { state.shell = null; }
}
export const abortShell = () => pi.send("abort_bash").catch(report);

// ---------- session management ----------

export async function renameSession(s, name) {
  name = name.trim();
  if (!name) return false;
  try {
    if (state.running && s.path === state.sessionFile) {
      await pi.send("set_session_name", { name });
      state.sessionName = name;
    } else await pi.renameSessionFile(s.path, name);
    if (state.preview?.path === s.path) state.preview = { ...state.preview, name };
    if (s.cwd === state.cwd) await refreshSessions();
    return true;
  } catch (e) { report(e); return false; }
}

/** Move a session file to the Trash. The open session is left first so pi stops writing to it. */
export async function trashSession(s) {
  if (navigationBusy.value) return false;
  try {
    if (state.running && s.path === state.sessionFile) {
      const other = state.sessions.find(x => x.path !== s.path && !sessionArchived(x.path));
      if (other) await openSession(other);
      else await newSession();
      if (state.sessionFile === s.path) throw new Error(tr('无法离开当前会话，未删除。'));
    }
    if (state.preview?.path === s.path) closePreview();
    await pi.trashSession(s.path);
    if (s.cwd === state.cwd) await refreshSessions();
    toast(tr('会话已移到废纸篓'));
    return true;
  } catch (e) { report(e); return false; }
}

// ---------- approval modes ----------

const approvalNames = { plan: '只读规划', ask: '每步批准', edits: '自动改文件', full: '完全访问' };
async function applyApprovalMode(mode) {
  if (state.mode !== "code" || isHub.value || !state.running || state.exited) return;
  if (!approvalCommand) throw new Error(tr('桌面扩展没有加载，无法设置批准模式。'));
  if (state.approvalMode === mode) return;
  await pi.send("prompt", { message: `/${approvalCommand} ${mode}` });
  if (state.approvalMode !== mode) throw new Error(tr('pi 未切换到「{0}」，请重新启动 pi 后再试。', tr(approvalNames[mode])));
}
export function setApprovalMode(mode) {
  if (!Object.hasOwn(approvalNames, mode)) return;
  preferences.approval = mode;
}
// Settings and the composer both change the preference; the running pi follows it.
watch(() => preferences.approval, mode => {
  applyApprovalMode(mode).catch(report);
  syncDispatchApproval().catch(report);
});

export function answerApproval(request, choice) {
  const i = state.approvals.indexOf(request);
  if (i >= 0) state.approvals.splice(i, 1);
  pi.respond(request.id, { value: choice }).catch(report);
}

// ---------- hub (中控) ----------

const ownerText = o => o?.kind === "project" ? tr('来自 {0}', o.name) : o?.kind === "workspace" ? tr('workspace 内') : tr('workspace 外');

/** The first message of the project session: the requirement, read-only references, and the files as attachments. */
export function handoffMessage(card, requirement, projectPath) {
  const mine = f => f.owner?.kind === "project" && f.owner.path === projectPath;
  const refs = card.files.filter(f => !mine(f) || f.role !== "modify");
  const lines = [requirement.trim()];
  if (refs.length) lines.push("", "以下附件只作参考，不要修改：", ...refs.map(f => `- ${mine(f) ? relativePath(f.path, projectPath) : f.path}（${mine(f) ? "本项目" : ownerText(f.owner)}）`));
  const paths = card.files.filter(f => f.owner?.kind !== "missing")
    .map(f => (mine(f) ? relativePath(f.path, projectPath) : f.path).replace(/\/?$/, f.owner?.dir ? "/" : ""));
  return joinAttachments(lines.join("\n"), paths);
}

/**
 * Answer a hub card. A confirmed requirement starts its project lead in the
 * background first, so the hub learns the requirement id (or why it failed).
 */
export async function answerHubCard(card, reply) {
  let answer = reply;
  // Handing work out counts as sending: the thread follows to the task card that appears.
  if (reply.action !== "cancel") state.sent++;
  const confirmedSession = !reply.auto && mustConfirmCards() ? state.sessionId : null;
  if (reply.action === "start" || reply.action === "create") {
    try {
      const r = await startRequirement({
        project: reply.project, requirement: reply.requirement, workerLimit: reply.workerLimit ?? preferences.workerLimit, title: card.title, hubSession: state.sessionFile,
        message: handoffMessage(card, reply.requirement, reply.project.path), skills: reply.skills ?? card.skills, mcp: reply.mcp ?? card.mcp,
      });
      answer = { ...reply, id: r.id };
      toast(tr(reply.auto ? '已自动交给 {0}，在后台处理' : '已交给 {0}，在后台处理', reply.project.name));
    } catch (e) {
      answer = { action: "failed", id: e?.requirementId, project: reply.project, error: e?.message || String(e) };
      report(e);
    }
  } else if (reply.action === "send") {
    try {
      const r = await followUp(card.target, reply.message, { hubSession: state.sessionFile, skills: reply.skills ?? card.skills, mcp: reply.mcp ?? card.mcp });
      answer = { action: "sent", id: r.id, project: r.project, auto: !!reply.auto };
      if (reply.auto) toast(tr('已把补充交给 {0}：{1}', r.project.name, r.title));
    } catch (e) {
      answer = { action: "failed", error: e?.message || String(e) };
      report(e);
    }
  }
  // Answering the hub's question is the user's say on a handoff: the card after it follows the dispatch setting.
  const answered = card.piDesktopHub === "question" && answer.action === "answer";
  if (confirmedSession && (answered || ["start", "create", "sent"].includes(answer.action))) confirmIdeaManually(confirmedSession, false);
  const i = state.hubCards.indexOf(card);
  if (i >= 0) state.hubCards.splice(i, 1);
  await pi.respond(card.id, { value: JSON.stringify(answer) }).catch(report);
}

// Project reports go to the hub conversation that handed the requirement out.
// If that conversation is not on screen, they wait until it is opened again.
const reportsKey = "pi.desktop.hubReports";
function deliverReport(requirement, text) {
  refreshLivePreview();
  // The project map's 最近任务 (project_map.rs): finished requirements and the files they changed.
  if (requirement.status === "done" && requirement.project?.path)
    pi.recordProjectTask(requirement.project.path, requirement.title || "", (requirement.files || []).map(f => f.path)).catch(() => {});
  const here = isHub.value && state.running && !state.exited && !changingSession.value && state.sessionFile === requirement.hubSession;
  if (here && !state.hubModelError) {
    pi.send("prompt", { message: text, ...(state.streaming ? { streamingBehavior: "followUp" } : {}) })
      .catch(() => queueReport(requirement, text));
    return;
  }
  queueReport(requirement, text);
}
function queueReport(requirement, text) {
  const verb = { done: tr('已回报'), stopped: tr('已停止'), failed: tr('失败') }[requirement.status] || tr('有更新');
  if (!requirement.hubSession) return toast(`${requirement.project.name} ${verb}：${requirement.title}`);
  const queued = saved(reportsKey, {});
  (queued[requirement.hubSession] ||= []).push(text);
  LS.set(reportsKey, JSON.stringify(queued));
  toast(tr('{0} {1}：{2}。回到中控查看。', requirement.project.name, verb, requirement.title));
}
function flushReports() {
  const queued = saved(reportsKey, {});
  const texts = state.sessionFile && queued[state.sessionFile];
  if (!texts?.length || !isHub.value || !state.running || state.exited || state.hubModelError) return;
  delete queued[state.sessionFile];
  LS.set(reportsKey, JSON.stringify(queued));
  pi.send("prompt", { message: texts.join("\n\n"), ...(state.streaming ? { streamingBehavior: "followUp" } : {}) }).catch(report);
}

/** Create the folder for a new-project card, then hand the requirement to it. */
export async function createHubProject(card, { name, description, requirement, workerLimit, skills, mcp }) {
  const path = await pi.createProject(name, description);
  await answerHubCard(card, { action: "create", project: { name, path }, requirement, workerLimit, skills, mcp });
}
