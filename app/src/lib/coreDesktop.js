import { computed, reactive } from "vue";
import { cliMark } from "./cliView.js";
import { Channel, invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { locale, tr } from "./i18n.js";
import { toolBlock, toolEventItem, mergeToolSnapshot } from "./toolCards.js";
import { preferences } from "./preferences.js";
import { thinkingLabels } from "./agentModels.js";
import { composerDraft, drafts, loadingAttachments, reusableDraft } from "./drafts.js";
import { finishedBackgroundThread, openedThreadSummary, orderPermissions, requirementHubId, sessionActivity, retryableRound, roundTitle } from "./coreActivity.js";
import { coreProjectReport } from "./threadNav.js";
import { hasPins, splitPins } from "./pins.js";
import workerTags from "../../../core/worker-tags.json";
import externalAgents from "../../../core/external-agents.json";
import { nearestLevel } from "../../../core/thinking-levels.js";
import { hasOnlineModels, outdatedLevels, serviceOf } from "./modelCatalog.js";

export { externalAgents };
/** The other agent on this computer behind a model, if it is not one of Filo's own. */
export const coreExternalAgent = model => externalAgents.find(agent => agent.id === model?.provider) ?? null;
export const CORE_CHAT_GPT_USAGE_URL = "https://chatgpt.com/settings/usage";

// This is deliberately a small, independent mirror of the core UI protocol. It never writes
// requirement/session records in the webview.
export const hasCoreBridge = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
function messageError(error) { return error?.message || String(error); }
const normalizeThread = thread => ({ ...thread, role: thread?.role || "chat" });

export const core = reactive({
  threads: [],
  requests: [],
  requirements: [],
  localDrafts: new Map(),
  turnErrors: new Map(),
  // A hub conversation that was opened by a handoff whose send did not finish: threadId → the
  // message core reported. It belongs to that thread, so it shows whenever that thread is on screen.
  handoffErrors: new Map(),
  usages: new Map(),
  // A new window inherits the mode only. Its first subscription creates a local draft.
  selectedId: "",
  previousHubId: null,
  currentProjectsOnly: false,
  capabilityRevision: 0,
  quotaRevision: 0,
  activityRevision: 0,
  queues: new Map(),
  // Last observed inputs only. Recovery is local to this webview and always manual.
  interruptedQueues: new Map(),
  connection: hasCoreBridge ? "connecting" : "unavailable",
  coreState: "restarting",
  agentState: "connecting",
  errorText: "",
  threadErrors: new Map(),
  noticeText: "",
  openingIds: new Set(),
  pendingSends: new Set(),
  pendingStops: new Set(),
  sessionBusy: new Set(),
  // Threads whose manual compaction was accepted and has not reported its end yet.
  compactPending: new Set(),
  pendingRequirementRequests: new Set(),
  pendingPermissionAnswers: new Set(),
  // A question stays locked from the first answer until core reports the request removed, so a
  // second submit cannot slip in while the card is still on screen.
  pendingQuestionAnswers: new Set(),
  pendingRequirementStops: new Set(),
  // Hub thread id -> the report its next message answers: { itemId, label }.
  quotes: new Map(),
  pendingRequirementRetries: new Set(),
  // Suggestions being adopted, as "report item id:index".
  pendingSuggestions: new Set(),
  // Suggestions just clicked and not sent yet, by the same key: the timer that sends them.
  delayedSuggestions: new Map(),
  needsResume: new Set(),
  // Manual commands core is still running, by thread id: the record it reports, with the output
  // this webview has merged so far.
  shells: new Map(),
  pendingShellRuns: new Set(),
  pendingShellAborts: new Set(),
  // Whole-project archive requests in flight, by project id. Each project is on its own.
  projectArchiveBusy: new Set(),
  settingsOpen: false,
  settingsLoading: false,
  // Role preference saves in flight, by role, so a send waits for the choice on screen.
  selectionSaves: { hub: 0, lead: 0 },
  settingsLoaded: false,
  settingsError: "",
  // The Agent catalog read from ui/model/list; a refresh keeps the previous list on failure.
  modelCatalog: [],
  modelCatalogLoading: false,
  // What the last check said of each other agent on this computer, by id, and the checks under way.
  externalAgents: {},
  externalAgentsChecking: new Set(),
  workspaceAction: null,
  projectNoteBusy: new Set(),
  pendingProjectNotes: new Set(),
  // Kept outside settings so closing the settings view cannot lose login feedback or confirmation.
  chatGptLogin: null,
  chatGptLoginAttempt: null,
  chatGptLoginError: "",
  chatGptNotice: "",
  chatGptPlanConfirmation: null,
  settings: {
    // The host user's directory and the workspace root: what a `~` reference and a bare relative
    // one are read against. Save responses need not repeat them, so they are kept from the read.
    homeDir: "",
    workspaceRoot: "",
    workspaceAvailable: false,
    pendingProjects: [],
    provider: null,
    providers: [],
    // The real configured provider id, the same value the catalog reports; provider.id is only
    // the old interface's routing id and changes.
    activeProviderId: null,
    modelPreferences: { hub: null, lead: null, worker: null, fallback: null, workers: [], projects: {} },
    // The context window each model is pinned to in the host settings, keyed by provider then id.
    contextWindows: {},
    runtimeModels: null,
    chatGpt: null,
    projects: [],
    archivedProjects: [],
    modelReady: false,
    dispatchReady: false,
    approvalMode: "full",
    workerLimit: 3,
    hubDispatch: "confirm",
    configurationIssue: "",
    computerUseEnabled: false,
    computerUseError: "正在检查电脑操作驱动。",
    computerUseProvider: null,
    computerUseScreenOwner: null,
    computerUseAdhoc: false,
  },
  toasts: [],
});

// Map insertion is part of the message dependency graph: the first item often creates the store
// after coreMessages has already evaluated for a newly started thread.
const stores = reactive(new Map());
const requestActions = new Map();
let unlisten = null;
let unlistenCatalog = null;
let unlistenNotes = null;
let unlistenHidden = null;
let bootPromise = null;
let disposed = false;
let eventSerial = 0;
let coreEpoch = 0;
let agentRevision = 0;
let subscribePromise = null;
let subscribeRequest = 0;
let toastSerial = 0;
const threadVersions = new Map();
const openGenerations = new Map();
const openPromises = new Map();
const openEpochs = new Map();
const queueSubmissions = new Map();
// A late snapshot or open response must never resurrect a thread removed in this webview.
const deletedThreadIds = new Set();
const requestVersions = new Map();
const requirementVersions = new Map();
// One running command's output, by thread id: a continuous bounded tail and the offsets it really
// covers, so the snapshot and the live increments of the same task merge without repeating a
// character and without splicing two pieces that do not connect.
const shellStreams = new Map();
// threadId → the ids of commands that already reported their end, so a late snapshot or a late
// open response cannot bring a finished command back.
const finishedShells = new Map();
// threadId → the serial of the last lifecycle event (ui/shell/updated): what a command is and
// whether it is still there. Output increments never move it.
const shellVersions = new Map();
// threadId → the serial of the last output increment: it only says that the tail moved on, and
// never replaces a task's identity or its lifecycle version.
const shellStreamVersions = new Map();
// Threads whose terminal notification named no task. What ended is unknown, so an open response
// captured before that notification must not bring any command back.
const shellUnknownEnd = new Set();
// Threads whose command state this webview has read, from an open snapshot or a lifecycle event.
// Until then a subscription that only says shellBusy leaves the thread closed to new writes.
const shellStateKnown = new Set();
// Core keeps the whole output; only the tail the cards can show is held while a task is open.
const SHELL_TAIL = 51200;

/** The archived registration a thread belongs to. Core decides ownership: only an act, lead or
 *  worker thread, or a history core itself marked as archived with its project, can belong to one.
 *  A chat or hub conversation that merely shares the directory never joins a project, and a
 *  subdirectory of an archived project is never caught by the path. A thread with its own project
 *  id is matched by that id alone; only one without an id falls back to its exact path. */
export function coreArchivedProject(thread) {
  if (!thread) return null;
  if (!["act", "lead", "worker"].includes(thread.role) && thread.projectArchived !== true) return null;
  const list = core.settings.archivedProjects;
  if (thread.projectId == null) return list.find(project => !!project.cwd && project.cwd === thread.cwd) || null;
  return list.find(project => String(project.id) === String(thread.projectId)) || null;
}
/** Whether the thread's own project is archived: what core reports on the thread, or what the
 *  registration list says when that report has not arrived yet. */
export function coreProjectArchived(thread) {
  return thread?.projectArchived === true || Boolean(coreArchivedProject(thread));
}

// Project history stays on disk. A disabled project can still be read, but a missing
// registration must not return through its old threads, drafts, or search results.
const listedProjectIds = computed(() => new Set(core.settings.projects
  .filter(project => !project.missing).map(project => String(project.id))));
const requirementProjects = computed(() => new Map(core.requirements.map(row => [row.id, row.project?.id])));
function projectListed(thread) {
  if (!["act", "lead", "worker"].includes(thread.role)) return true;
  const projectId = thread.projectId ?? requirementProjects.value.get(thread.requirementId);
  if (projectId == null || listedProjectIds.value.has(String(projectId))) return true;
  // Never hide an in-flight job that the user might need to stop or approve.
  return ["starting", "running"].includes(thread.status) || !!thread.shellBusy ||
    core.pendingSends.has(thread.threadId) || coreCompacting(thread.threadId);
}
export const coreVisibleThreads = computed(() => [
  ...[...core.localDrafts.values()].filter(projectListed),
  ...core.threads.filter(thread => !thread.archived && !coreProjectArchived(thread) &&
    !deletedThreadIds.has(thread.threadId) && projectListed(thread)),
]);
const draftStarting = id => core.pendingSends.has(id) || core.pendingShellRuns.has(id);
function hasComposerDraft(id) {
  const key = JSON.stringify(["core", id]);
  return drafts.has(key) || loadingAttachments(key);
}
// A blank composer is a navigation target, not an entry in the session history.
export const coreSidebarThreads = computed(() => coreVisibleThreads.value.filter(thread =>
  !thread.local || draftStarting(thread.threadId) || hasComposerDraft(thread.threadId)));
export const coreThread = threadId => core.localDrafts.get(threadId) || core.threads.find(thread => thread.threadId === threadId) || null;
export const coreActiveThread = computed(() => coreThread(core.selectedId));
export const coreActiveRole = computed(() => coreActiveThread.value?.role || "chat");
export const coreActiveChatGptAccount = computed(() => {
  const chatGpt = core.settings.chatGpt;
  return chatGpt?.activeId ? chatGpt.accounts.find(account => account.id === chatGpt.activeId) || null : null;
});
export function coreRoleDefaultModel(role = "chat") {
  const field = role === "worker" ? "workerModel" : role === "lead" || role === "act" ? "leadModel" : "hubModel";
  const runtime = core.settings.runtimeModels;
  if (runtime) return runtime[field] || "";
  // Only old custom-provider-only responses fall back to provider. An explicit null runtime
  // means that the current source has no complete set of orchestration defaults.
  return core.settings.chatGpt ? "" : core.settings.provider?.[field] || "";
}
export function coreThreadModel(thread) {
  return coreThreadModelRef(thread)?.id || coreRoleDefaultModel(thread?.role || "chat");
}
/** The real provider a role default runs under: the active connected ChatGPT account id, else the
 *  configured provider id. Never a bare model id and never the old interface's routing id. */
function activeSourceProvider() {
  const account = coreActiveChatGptAccount.value;
  if (account?.status === "connected") return String(account.id);
  return core.settings.activeProviderId == null ? "" : String(core.settings.activeProviderId);
}
const localDraft = thread => thread?.local === true || Boolean(thread?.threadId && core.localDrafts.has(thread.threadId));
/** The role preference a conversation shares with the settings: the hub its own, a project session (a project lead the user talks to) the lead's. Saved chats keep their
 *  own choice. */
export function coreSharedRole(thread) {
  if (thread?.role === "hub") return "hub";
  return coreProjectSession(thread) ? "lead" : null;
}
/** The model that role preference names; a project's own lead model wins over the role's. */
export function coreSharedModelRef(thread) {
  const role = coreSharedRole(thread);
  if (role === "lead") return coreProjectModelRef(thread.projectId, "lead") || coreRoleModelRef("lead");
  return role ? coreRoleModelRef(role) : null;
}
/** The saved level of that role; projects share their role's level. */
export function coreSharedThinking(thread) {
  const role = coreSharedRole(thread);
  return role ? coreRoleThinking(role) : null;
}
const sharedSaving = thread => Boolean(core.selectionSaves[coreSharedRole(thread)]);

// A restored hub can carry a snapshot from a previous run. Show the next selection
// while idle, but keep the real model on a running turn or an active fallback.
function followsSharedSelection(thread) {
  if (!coreSharedRole(thread)) return false;
  if (localDraft(thread)) return true;
  return !thread.archived && !["starting", "running"].includes(thread.status) &&
    !sameModel(thread.modelFallback?.primary, coreSharedModelRef(thread));
}
export function coreThreadModelRef(thread) {
  const role = thread?.role || "chat";
  if (followsSharedSelection(thread)) {
    const role = coreSharedRole(thread);
    const preferred = (role === "lead" && coreProjectModelRef(thread.projectId, "lead")) || coreRolePreference(role)?.model;
    if (preferred) return preferred;
  }
  if (thread?.model?.id) {
    return { provider: thread.model.provider == null ? "" : String(thread.model.provider), id: String(thread.model.id) };
  }
  const id = coreRoleDefaultModel(role);
  const provider = activeSourceProvider();
  return id && provider ? { provider, id: String(id) } : null;
}
export function coreChatGptAccountForThread(thread) {
  const chatGpt = core.settings.chatGpt;
  if (!thread || !chatGpt) return null;
  // The plan is read from the provider of the model the thread actually runs or will start with,
  // hub role settings included. Never infer a plan source from a model ID, which can be identical
  // under a custom API or another account.
  const provider = coreThreadModelRef(thread)?.provider;
  return provider ? chatGpt.accounts.find(account => account.id === provider || `chatgpt:${account.id}` === provider) || null : null;
}
// A restored snapshot can name a different model from the next selection.
export function coreThreadModelName(thread) {
  const ref = coreThreadModelRef(thread);
  if (!ref) return coreThreadModel(thread) || "";
  return coreCatalogModel(ref)?.name || (sameModel(ref, thread?.model) && thread.model.name) || String(ref.id);
}
export function coreThreadThinking(thread) {
  const ref = coreThreadModelRef(thread);
  let level = thread?.thinking;
  if (followsSharedSelection(thread)) {
    const shared = coreSharedThinking(thread);
    if (shared) return shared;
    if (thread.model && !sameModel(thread.model, ref)) level = "off";
  }
  return coreLevelWith(ref, level || "off");
}
export const coreActiveProject = computed(() => coreThreadProject(coreActiveThread.value));
export function coreThreadProject(thread) {
  const registered = core.settings.projects.find(project => project.id === thread?.projectId);
  if (registered) return registered;
  const requirement = core.requirements.find(entry => entry.leadThreadId === thread?.threadId || (entry.workers || []).some(worker => worker.threadId === thread?.threadId));
  return requirement?.project || null;
}
export function coreContextCapacity(thread) {
  const ref = coreThreadModelRef(thread);
  const catalog = coreCatalogModel(ref)?.contextWindow;
  const tier = coreSavedContextWindow(ref);
  // Ignore a saved tier if the provider has since reduced its limit.
  return (catalog > 0 && tier > catalog ? null : tier) ?? catalog;
}
export const coreActiveUsage = computed(() => {
  const id = core.selectedId;
  const saved = core.needsResume.has(id) && stores.get(id)?.savedUsage;
  if (!saved) return core.usages.get(id)?.data || null;
  const contextWindow = saved.contextUsage?.contextWindow ?? coreContextCapacity(coreActiveThread.value);
  return { ...saved, contextUsage: { ...saved.contextUsage, contextWindow } };
});
/** A thread is compacting while core reports it, or while its own request has not reported its
 *  end yet. Other threads are untouched, so this is always read per thread. */
export function coreCompacting(threadId = core.selectedId) {
  if (!threadId || deletedThreadIds.has(threadId)) return false;
  if (core.compactPending.has(threadId)) return true;
  return core.threads.find(entry => entry.threadId === threadId)?.compacting === true;
}
export const coreActiveCompacting = computed(() => coreCompacting(core.selectedId));
export const coreActiveTurnError = computed(() => core.turnErrors.get(core.selectedId) || null);
// A worker belongs to its lead and stays read-only. A requirement's lead is talked to like a
// project session (the project's "+" conversation); nothing typed there goes back to the hub.
export const coreReadOnly = computed(() => coreActiveRole.value === "worker");
/** The other agent that runs a worker thread. Such a thread looks like a terminal. */
export const coreThreadCli = thread => thread?.role === "worker" ? coreExternalAgent(coreThreadModelRef(thread)) : null;
/** The box such a terminal opens with: who is at work, on what model and where. The version of its
 *  program is known once the models have been read. */
export function coreCliHead(thread, messages) {
  const agent = coreThreadCli(thread);
  if (!agent) return null;
  const prefix = agent.name + " · ", name = coreThreadModelName(thread), home = core.settings.homeDir, cwd = thread.cwd || "";
  return { name: agent.name, mark: cliMark(agent), version: coreCatalogModel(coreThreadModelRef(thread))?.version || "",
    model: [name.startsWith(prefix) ? name.slice(prefix.length) : name, thread.thinking !== "off" && thread.thinking].filter(Boolean).join(" "),
    cwd: home && (cwd === home || cwd.startsWith(home + "/")) ? "~" + cwd.slice(home.length) : cwd,
    since: messages.findLast(message => message.role === "user")?.timestamp || 0 };
}
// The requirement a lead thread runs for.
const leadRequirement = thread => thread?.role === "lead"
  ? core.requirements.find(requirement => String(requirement.leadThreadId) === thread.threadId) || null : null;
export const coreLeadRequirement = computed(() => leadRequirement(coreActiveThread.value));
/** A conversation with a project's lead: a project session, or a requirement's lead. */
export function coreProjectSession(thread) {
  return ["act", "lead"].includes(thread?.role);
}
/** A lead saved before it carried its project id takes its requirement's. */
export function coreThreadProjectId(thread) {
  if (thread?.projectId || thread?.role !== "lead") return thread?.projectId;
  return core.requirements.find(requirement => String(requirement.leadThreadId) === String(thread.threadId))?.project?.id;
}
const threadRunning = thread => ["starting", "running"].includes(thread?.status);
export const coreRunning = computed(() => threadRunning(coreActiveThread.value));
export const coreOpening = computed(() => core.openingIds.has(core.selectedId));
export const coreIsLocalDraft = computed(() => core.localDrafts.has(core.selectedId));
// Keep the same request mounted while switching threads so unsent edits survive.
export const coreActiveDraftRequests = computed(() => core.requests.filter(request =>
  request.draft || request.question?.role === "hub"));
export function coreHubSource(request) {
  const id = request.draft?.hubThreadId ?? request.params?.threadId;
  if (id === core.selectedId) return "";
  return tr("来自 {0}", tr("中控") + " · " + coreRequestThreadName(request));
}
// A project lead's question is a background one: it shows in every view, never only in its thread.
export const coreLeadQuestions = computed(() => core.requests.filter(request => request.question?.role === "lead"));
export const coreSessionActivity = computed(() => sessionActivity(core.threads, core.requirements, core.requests, tr));
// Navigation context only. The page's composer and permissions always address selectedId.
export const coreRequirementHubId = computed(() => {
  const id = requirementHubId(coreActiveThread.value, core.requirements, core.previousHubId);
  return id && coreVisibleThreads.value.some(t => t.role === "hub" && t.threadId === id) ? id : null;
});
// One progress card per confirmation. A follow-up keeps the original requirement id (view and
// stop still address that requirement), but has its own creation time, status and delivery.
export const coreActiveRequirements = computed(() => {
  const hubId = coreRequirementHubId.value;
  if (!hubId) return [];
  const cards = [];
  for (const requirement of core.requirements) {
    const requirementId = String(requirement.id);
    const followUps = Array.isArray(requirement.followUps) ? requirement.followUps : [];
    // The initial card reads its own list and a follow-up its own; an old row that has neither may
    // borrow the aggregate only while nothing followed it. requirement.files are the attachments
    // handed to the project, never its changes.
    const initialChanges = coreFileChanges(requirement.initialChanges)
      ?? (followUps.length ? [] : coreFileChanges(requirement.changedFiles) ?? []);
    if (String(requirement.hubThreadId) === hubId) {
      const initial = requirement.initialResult;
      cards.push({
        ...requirement,
        ...(initial ? { status:initial.status, summary:initial.summary, delivery:initial.delivery, phase:initial.phase,
          reportItemId:initial.reportItemId } : {}),
        // How long the round ran: its own end, else the requirement's while nothing followed it.
        started:requirement.started === undefined ? requirement.createdAt : requirement.started,
        ended:initial?.finished ?? (followUps.length ? null : requirement.finishedAt ?? null),
        workers:(requirement.workers || []).filter(worker => !worker.followUpId),
        leadModel:requirement.initialLeadModel,
        answer:!!requirement.initialAnswer,
        changes: initialChanges,
        requirementTitle:requirement.title,
        retryable:!followUps.length && retryableRound(requirement, initial ?? requirement),
        cardKey:`${requirementId}:initial`,
        created:requirement.createdAt,
        follow:false,
        compact:false,
      });
    }
    for (const [index, follow] of followUps.entries()) {
      if (String(follow.hubThreadId) !== hubId) continue;
      cards.push({
        ...requirement,
        ...follow,
        started:follow.started === undefined ? follow.created : follow.started,
        ended:follow.finished ?? (index === followUps.length - 1 ? requirement.finishedAt ?? null : null),
        id:requirement.id,
        requirement:follow.requirement,
        title:roundTitle(follow, requirement.title),
        requirementTitle:requirement.title,
        retryable:retryableRound(requirement, follow),
        status:follow.status,
        summary:follow.summary ?? "",
        delivery:follow.delivery,
        leadModel:follow.leadModel,
        changes: coreFileChanges(follow.changedFiles) ?? [],
        // A follow-up brings its own steps; without this it would show the requirement's plan.
        plan:follow.plan ?? [],
        changeSummary:follow.changeSummary,
        phase:follow.phase,
        workers:(requirement.workers || []).filter(worker => worker.followUpId === follow.id),
        // The requirement's own belong to its first round.
        anchorItemId:follow.anchorItemId,
        reportItemId:follow.reportItemId,
        retry:follow.retry === true,
        answer:!!follow.answer,
        cardKey:`${requirementId}:follow:${String(follow.id)}`,
        follow:true,
        compact:false,
      });
    }
  }
  const created = card => {
    const value = card.created ?? card.createdAt;
    const number = Number(value);
    if (Number.isFinite(number)) return number;
    const date = Date.parse(value);
    return Number.isFinite(date) ? date : 0;
  };
  cards.sort((a, b) => created(a) - created(b));
  const latest = new Map();
  for (const card of cards) {
    const id = String(card.id);
    const previous = latest.get(id);
    if (card.status !== "queued" || !previous || !["starting", "running", "queued"].includes(previous.status)) {
      latest.set(id, card);
    }
  }
  return cards.map(card => ({ ...card, compact:latest.get(String(card.id)) !== card }));
});
export const corePermissionRequests = computed(() => orderPermissions(core.requests));
export const coreProjectUsable = project => !!project && project.enabled !== false && !project.missing;
/** Whether there is anywhere to send a requirement. Without it the hub still talks. */
export const coreCanDispatch = computed(() => core.settings.dispatchReady &&
  (core.settings.workspaceAvailable || core.settings.projects.some(coreProjectUsable)));
function configurationMessage(thread) {
  if (thread?.role === "worker") return "";
  // An archived session or project is restored from the title bar; it is not a setup problem and
  // must not send anyone to the settings.
  if (thread && (thread.archived || coreProjectArchived(thread))) return "";
  if (!hasCoreBridge) return "当前界面没有 Tauri 连接，无法读取模型与项目配置。";
  if (core.settingsLoading && !core.settingsLoaded) return "正在检查模型与项目配置…";
  if (core.settingsError && !core.settingsLoaded) return "无法读取模型与项目配置，请打开设置重试。";
  if (!core.settings.provider && !coreActiveChatGptAccount.value) return "尚未配置模型供应商，请在设置中完成。";
  if (!core.settings.modelReady || !coreThreadModel(thread)) return core.settings.configurationIssue || "模型配置尚未完成，请检查设置。";
  if (coreProjectSession(thread)) {
    const project = core.settings.projects.find(entry => entry.id === coreThreadProjectId(thread));
    if (!project) return "项目登记已失效，请从已登记项目新建动手会话。";
    if (project.missing) return tr('项目目录不可用，请检查工作区与项目设置。');
    if (project.enabled === false) return tr('此项目已停用，无法发送消息或新建动手会话。');
  }
  return "";
}
const canCompose = (threadId, thread = coreThread(threadId)) => Boolean(
  hasCoreBridge && core.connection === "ready" && core.agentState !== "connecting" &&
  threadId && thread?.role !== "worker" && core.settings.modelReady && !!coreThreadModel(thread) &&
  // An archived conversation keeps its history readable, but nothing may be written to it.
  !thread?.archived && !coreProjectArchived(thread) &&
  !core.pendingSends.has(threadId) && !core.pendingStops.has(threadId) && !coreCompacting(threadId) &&
  // A message action on this conversation pauses its own writes until core answers;
  // every other conversation stays free to send.
  !core.sessionBusy.has(threadId) &&
  !sharedSaving(thread) &&
  (!coreProjectSession(thread) || core.settings.projects.some(project =>
    project.id === coreThreadProjectId(thread) && coreProjectUsable(project))) &&
  (thread?.role !== "lead" || !!leadRequirement(thread))
);

/** What a composer has to know about the conversation it writes to: the one on the page, or a
 *  lead's beside it. */
export function coreConversation(idOf) {
  const thread = computed(() => coreThread(idOf())), requirement = computed(() => leadRequirement(thread.value));
  const running = computed(() => threadRunning(thread.value)), writable = computed(() => canCompose(idOf()));
  return reactive({
    thread, requirement, running, canCompose: writable,
    ready: computed(() => writable.value && !running.value),
    role: computed(() => thread.value?.role || "chat"),
    project: computed(() => coreThreadProject(thread.value)),
    // Messages to a lead at work steer its requirement. Stop cancels the requirement.
    live: computed(() => ["queued", "starting", "running"].includes(requirement.value?.status)),
    shell: computed(() => core.shells.get(idOf()) || null),
    configurationMessage: computed(() => configurationMessage(thread.value)),
  });
}

export function coreToast(text, kind = "info") {
  const id = ++toastSerial;
  core.toasts.push({ id, text, kind });
  setTimeout(() => {
    const index = core.toasts.findIndex(toast => toast.id === id);
    if (index >= 0) core.toasts.splice(index, 1);
  }, kind === "error" ? 7000 : 4000);
}

function request(method, params = {}) {
  return invoke("core_preview_request", { method, params });
}

// ---------- file references ----------
// The host answers these. Resolving reads metadata only; reading, saving, opening and revealing stay the user's own click.
export function coreInspectPaths(paths) {
  return invoke("preview_inspect_paths", { paths }).then(rows => (Array.isArray(rows) ? rows : []).map(row => ({
    path: row?.path,
    exists: row?.exists === true,
    dir: row?.dir === true,
    size: row?.size ?? null,
  })));
}
export async function coreReadFileReference(path) {
  const text = await invoke("preview_read_file_reference", { path });
  if (typeof text !== "string") throw new Error(tr('无法读取文件'));
  return text;
}
/** True when a copy was written; false when the user cancelled the host's own save dialog. */
export async function coreSaveFileReference(path) {
  return await invoke("preview_save_file_reference", { path }) === true;
}

/** The sidebar's search over session titles and bodies. Only the ids and the
 *  matched snippet come back; each row itself is read from the live thread list. */
export function coreSearchSidebar(query) {
  return request("ui/sidebar/search", { query }).then(rows => (Array.isArray(rows) ? rows : [])
    .filter(row => row?.thread?.threadId)
    .map(row => ({ threadId: String(row.thread.threadId), matchedText: typeof row.matchedText === "string" ? row.matchedText : "" })));
}

function getStore(threadId) {
  let store = stores.get(threadId);
  if (!store) {
    store = reactive({ items: [], byId: new Map(), itemVersions: new Map(), loaded: false });
    stores.set(threadId, store);
  }
  return store;
}

function inputText(input) {
  if (typeof input === "string") return input;
  return Array.isArray(input)
    ? input.filter(part => part?.type === "text").map(part => part.text || "").join("")
    : "";
}

// ---------- changed files ----------
// An assistant item carries the files its turn changed; turn/settled and thread/exited report the
// same thing again as fileSummaries: [{ itemId, files }]. A summary that arrives before the item
// itself is kept here, by thread and item, and applied when that item shows up, so nothing is
// lost, nothing crosses into another thread and no item is invented for it.
const fileSummaries = new Map(); // threadId → itemId → { at, files }

/** What a turn changed: real absolute paths, with an unknown line count kept unknown (never 0). */
export function coreFileChanges(files) {
  if (!Array.isArray(files)) return null;
  return files.filter(file => typeof file?.path === "string" && file.path).map(file => ({
    path: file.path,
    add: Number.isFinite(file.add) ? file.add : null,
    del: Number.isFinite(file.del) ? file.del : null,
  }));
}

function noteFileSummary(threadId, itemId, files) {
  let byItem = fileSummaries.get(threadId);
  if (!byItem) fileSummaries.set(threadId, byItem = new Map());
  const entry = { at: ++eventSerial, files };
  byItem.set(String(itemId), entry);
  return entry;
}
/** An explicit list replaces what was held for that item, an empty one included; a summary that
 *  names no files leaves it alone. */
function applyFileSummaries(threadId, summaries) {
  if (!Array.isArray(summaries)) return;
  const store = getStore(threadId);
  for (const summary of summaries) {
    if (summary?.itemId == null || !Array.isArray(summary.files)) continue;
    const entry = noteFileSummary(threadId, summary.itemId, coreFileChanges(summary.files));
    const item = store.byId.get(String(summary.itemId));
    if (item) item.fileChanges = entry.files;
  }
}
const recordedSummary = (threadId, itemId) => fileSummaries.get(threadId)?.get(String(itemId)) || null;

function normalizeItem(item, fallbackKind = "assistant") {
  const normalized = {
    ...item,
    id: String(item.id),
    kind: item.kind || fallbackKind,
    text: typeof item.text === "string" ? item.text : inputText(item.input),
  };
  if (Object.hasOwn(item, "fileChanges")) normalized.fileChanges = coreFileChanges(item.fileChanges);
  return normalized;
}

function oldMessage(item, threadId) {
  const common = { _k: `core:${threadId}:${item.id}`, timestamp: item.timestamp };
  // The ask_user tool record is read back only once it is a finished question and answer; the call
  // still waiting for the user stays out of the thread.
  if (item.kind === "toolCall" && askTool(item)) {
    const record = askRecord(item);
    return record ? askMessage(item, record, threadId) : null;
  }
  if (item.kind === "toolCall") {
    const block = toolBlock(item, common._k);
    return block ? { ...common, role: "assistant", content: [block] } : null;
  }
  // A saved manual command reads as a command card, with its !! marker and its
  // exit code. It is the one place a command's result is shown, so it merges by its own item id.
  if (item.kind === "shell") {
    return {
      ...common,
      role: "bashExecution",
      command: item.command || "",
      output: item.output || "",
      excludeFromContext: item.excludeFromContext === true,
      exitCode: item.exitCode ?? null,
    };
  }
  // Keep user input verbatim. In particular, core's [项目回报] input must reach MessageView's
  // existing report renderer rather than being rewritten as an assistant reply or a fake message.
  // A real user or assistant item carries its own thread and item ids, so an action addresses the
  // very item it was asked on instead of guessing from text, order or the composite key.
  if (item.kind === "user") return { ...common, role: "user", threadId, itemId: String(item.id), content: Array.isArray(item.input) && item.input.length
    ? item.input
    : [{ type: "text", text: item.text || "" }] };
  if (item.kind === "assistant") {
    // The message identity stays stable as the live body grows. Only consumers
    // of this particular body should depend on its high-frequency fields.
    const blocks = computed(() => {
      const content = [];
      if (item.reasoning) content.push({ type: "thinking", thinking: item.reasoning });
      content.push({ type: "text", text: item.text || "" });
      return content;
    });
    return {
      ...common,
      role: "assistant",
      threadId,
      itemId: String(item.id),
      stopReason: item.stopReason,
      errorMessage: itemError(item),
      get content() { return blocks.value; },
      fileChanges: Array.isArray(item.fileChanges) ? item.fileChanges : null,
    };
  }
  if (item.kind === "reasoning") {
    const thinking = item.reasoning || item.text;
    return typeof thinking === "string" && thinking ? { ...common, role: "assistant", content: [{ type: "thinking", thinking }] } : null;
  }
  if (item.text) return { ...common, role: "custom", display: true, content: [{ type: "text", text: item.text }] };
  return null;
}

// A live item reports its failure as item.error.message, a saved one as errorMessage.
function itemError(item) {
  if (typeof item?.errorMessage === "string" && item.errorMessage) return item.errorMessage;
  if (typeof item?.error === "string") return item.error;
  return item?.error?.message || "";
}

const askTool = item => (item?.tool || item?.name) === "ask_user";
// A finished record is the question, then the answer or the skip note. The host sends them as two
// text blocks or merged into one with the one-line question on top, so a record without both, or
// one that failed, is still the tool call in flight and is not read back.
function askRecord(item) {
  if (!askTool(item) || item.isError === true || item.result?.isError === true) return null;
  const texts = (Array.isArray(item.result?.content) ? item.result.content : [])
    .filter(part => part?.type === "text").map(part => part.text || "");
  if (!texts.length) return null;
  if (texts.length > 1) return { question: texts[0], answer: texts.slice(1).join("\n") };
  const cut = texts[0].indexOf("\n");
  return cut < 0 ? null : { question: texts[0].slice(0, cut), answer: texts[0].slice(cut + 1) };
}
// The record reaches the thread as one tool call carrying its own result, so ToolCard renders it
// through its ordinary one-line question and expanded body.
function askMessage(item, record, threadId) {
  return {
    _k: `core:${threadId}:${item.id}`,
    timestamp: item.timestamp,
    role: "assistant",
    content: [{
      type: "toolCall",
      id: item.id,
      name: "ask_user",
      arguments: { question: record.question },
      coreResult: item.result,
    }],
  };
}

// A snapshot may replace an item under the same id, so key by object identity.
const messageViews = new WeakMap();
export const coreMessages = computed(() => coreThreadMessages(core.selectedId));
export function coreThreadMessages(threadId) {
  const store = stores.get(threadId);
  return (store?.items || []).map(item => {
    let view = messageViews.get(item);
    if (!view) {
      view = computed(() => oldMessage(item, threadId));
      messageViews.set(item, view);
    }
    return view.value;
  }).filter(Boolean);
}

// Read from the items, since the hub's own cards take its tool calls out of the messages.
const DISPATCH_TOOLS = new Set(["propose_requirement", "propose_new_project", "follow_up_requirement", "steer_requirement", "stop_requirement"]);
/** The answers 动手 can act on: any in an older chat, and in a hub those of a turn that dispatched nothing. */
export const coreActableAnswers = computed(() => {
  const answers = new Set();
  if (!["hub", "chat"].includes(coreActiveRole.value)) return answers;
  let turn = [];
  for (const item of stores.get(core.selectedId)?.items || []) {
    if (item.kind === "user") turn = [];
    else if (item.kind === "toolCall" && DISPATCH_TOOLS.has(item.tool || item.name)) {
      for (const id of turn ?? []) answers.delete(id);
      turn = null;
    } else if (item.kind === "assistant" && turn) { turn.push(String(item.id)); answers.add(String(item.id)); }
  }
  return answers;
});

export { coreProjectReport };
/** Whether that very summary already reached the thread on screen as its own item, so a progress
 *  card does not show the same report twice. */
export function coreThreadShowsReport(requirementId, summary, threadId = core.selectedId) {
  const text = String(summary || "").trim();
  if (requirementId == null || !text) return false;
  return (stores.get(threadId)?.items || []).some(item => item.kind === "user" &&
    coreProjectReport(item.text)?.id === String(requirementId) && item.text.includes(text));
}

function noteThreadEvent(threadId) {
  const serial = ++eventSerial;
  threadVersions.set(threadId, serial);
  return serial;
}
function noteRequestEvent(id) {
  const serial = ++eventSerial;
  requestVersions.set(String(id), serial);
  return serial;
}
function noteRequirementEvent(id) {
  const serial = ++eventSerial;
  requirementVersions.set(String(id), serial);
  return serial;
}

// model/fallback carries {threadId,turnId,model,primary,thinking,error}. The thread itself stays
// the display source: the notice only brings its model and thinking up to date.
const announcedFallbacks = new Map();
const sameModel = (a, b) => Boolean(a?.id) && Boolean(b?.id) && String(a.id) === String(b.id) &&
  (a.provider == null || b.provider == null || String(a.provider) === String(b.provider));
function modelLabel(model) {
  return coreCatalogModel(model)?.name || model?.name || String(model?.id ?? "");
}
// The switch is announced once per turn, and only for the session on screen, as the old version did.
function announceFallback(threadId, notice) {
  if (!notice?.model?.id || !notice?.primary?.id || sameModel(notice.model, notice.primary)) return;
  if (threadId !== core.selectedId) return;
  const turnId = notice.turnId == null ? "" : String(notice.turnId);
  if (announcedFallbacks.get(threadId) === turnId) return;
  announcedFallbacks.set(threadId, turnId);
  coreToast(tr('已切换到兜底模型 {0}。', modelLabel(notice.model)), "warning");
}
function applyModelNotice(params) {
  const threadId = params.threadId;
  if (!threadId || deletedThreadIds.has(threadId) || core.localDrafts.has(threadId)) return;
  const thread = core.threads.find(entry => entry.threadId === threadId);
  // A notice never creates a thread: one that is not listed yet gets its model from its snapshot.
  if (thread) {
    noteThreadEvent(threadId);
    upsertThread({
      ...thread,
      threadId,
      ...(params.model ? { model: params.model } : {}),
      ...(params.thinking != null ? { thinking: params.thinking } : {}),
    });
  }
  announceFallback(threadId, params);
}

function upsertThread(summary) {
  if (!summary?.threadId || deletedThreadIds.has(summary.threadId)) return;
  core.localDrafts.delete(summary.threadId);
  const index = core.threads.findIndex(thread => thread.threadId === summary.threadId);
  // A partial update, such as a new name, must not turn a hub into a chat even for a moment.
  if (index === -1) core.threads.push(normalizeThread(summary));
  else core.threads[index] = normalizeThread({ ...core.threads[index], ...summary, role: summary.role || core.threads[index].role });
}
function updateThreadStatus(threadId, status) {
  if (!status) return;
  const thread = core.threads.find(entry => entry.threadId === threadId);
  upsertThread({ ...(thread || { threadId, name: "会话" }), status });
}
function settledError(params) {
  const candidates = [params.error, params.errorMessage, params.turn?.error, params.result?.error];
  for (const candidate of candidates) {
    const text = typeof candidate === "string" ? candidate : candidate?.message || candidate?.error;
    if (typeof text !== "string" || !text.trim()) continue;
    // Keep the core's message, but do not repeat a serialized JavaScript stack in the thread.
    const lines = text.trim().split(/\r?\n/);
    const stack = lines.findIndex(line => /^\s*at\s+/.test(line));
    return (stack >= 0 ? lines.slice(0, stack) : lines).join("\n").trim() || lines[0];
  }
  return "";
}
function settleTurn(threadId, params) {
  if (["failed", "error"].includes(params.status)) core.turnErrors.set(threadId, { text:settledError(params) });
  else core.turnErrors.delete(threadId);
  updateThreadStatus(threadId, params.status);
}
function upsertRequest(request) {
  if (request?.id == null) return;
  const key = String(request.id);
  const index = core.requests.findIndex(entry => String(entry.id) === key);
  if (index === -1) core.requests.push(request);
  else core.requests[index] = { ...core.requests[index], ...request, id: core.requests[index].id ?? request.id };
}
const requirementProgress = { queued: 0, starting: 1, running: 2, done: 3, failed: 3, stopped: 3, interrupted: 3 };
function upsertRequirement(requirement) {
  if (requirement?.id == null) return;
  const key = String(requirement.id);
  const index = core.requirements.findIndex(entry => String(entry.id) === key);
  if (index === -1) {
    core.requirements.push(requirement);
    return;
  }
  const existing = core.requirements[index];
  const oldFollowUps = Array.isArray(existing.followUps) ? existing.followUps : [];
  const hasFollowUps = Array.isArray(requirement.followUps);
  const newFollowUps = hasFollowUps ? requirement.followUps : oldFollowUps;
  const oldProgress = requirementProgress[existing.status] ?? -1;
  const newProgress = requirementProgress[requirement.status] ?? -1;
  // A new follow-up legitimately reopens a finished requirement. Within the same confirmation
  // round, retain the old monotonic guard; older rounds and partial old rows cannot remove follows.
  const advancedRound = requirement.status === "queued" && existing.status === "running" &&
    ((!existing.initialResult && requirement.initialResult) ||
      newFollowUps.some((follow, index) => follow.finished && !oldFollowUps[index]?.finished));
  if (newFollowUps.length < oldFollowUps.length ||
    (newFollowUps.length === oldFollowUps.length && newProgress < oldProgress && !advancedRound)) return;
  core.requirements[index] = {
    ...existing,
    ...requirement,
    followUps:newFollowUps,
    id:existing.id ?? requirement.id,
  };
}
function mergeSnapshot(current, incoming, versions, capturedVersions) {
  const previous = new Map(current.map(item => [String(item.id), item]));
  const included = new Set();
  const next = [];
  for (const raw of Array.isArray(incoming) ? incoming : []) {
    if (raw?.id == null) continue;
    const key = String(raw.id);
    included.add(key);
    const changed = (versions.get(key) || 0) !== (capturedVersions.get(key) || 0);
    if (changed && !previous.has(key)) continue;
    next.push(changed ? { ...raw, ...previous.get(key), id: previous.get(key).id } : raw);
  }
  for (const item of current) {
    const key = String(item.id);
    if (!included.has(key) && (versions.get(key) || 0) > (capturedVersions.get(key) || 0)) next.push(item);
  }
  return next;
}

function mergeEventItem(threadId, source, mode) {
  const store = getStore(threadId);
  const id = String(source.id);
  const existing = store.byId.get(id);
  if (mode === "delta") {
    const item = existing || normalizeItem({ id, kind: source.toolArgs != null ? "toolCall" : "assistant" });
    for (const field of ["text", "reasoning", "toolArgs"]) {
      if (typeof source[field] === "string") item[field] = (item[field] || "") + source[field];
    }
    if (!existing) {
      store.items.push(item);
      store.byId.set(id, item);
    }
  } else {
    const item = normalizeItem(source, existing?.kind);
    if (existing) {
      // Late lifecycle events without a body must not erase deltas already received.
      if (typeof source.text !== "string" && source.input == null) item.text = existing.text || "";
      if (typeof source.reasoning !== "string") delete item.reasoning;
      Object.assign(existing, item);
      if (item.kind === "toolCall" && item.input) delete existing.toolArgs;
    } else {
      store.items.push(item);
      store.byId.set(id, item);
    }
  }
  // What a settled turn reported about this very item stays the last word on its changed files.
  const recorded = recordedSummary(threadId, id);
  if (recorded) store.byId.get(id).fileChanges = recorded.files;
  store.itemVersions.set(id, eventSerial);
}

// ---------- manual commands ----------

// A lifecycle event moves what a command is and whether it is still there. An output increment only
// moves the tail. The two are kept apart, so a snapshot older than an increment can still say
// which task that output belongs to.
function noteShellEvent(threadId) {
  const serial = ++eventSerial;
  shellVersions.set(threadId, serial);
  shellStateKnown.add(threadId);
  return serial;
}

function noteShellStreamEvent(threadId) {
  const serial = ++eventSerial;
  shellStreamVersions.set(threadId, serial);
  return serial;
}

function shellStream(threadId, shellId) {
  const id = String(shellId ?? "");
  let stream = shellStreams.get(threadId);
  if (!stream || stream.id !== id) {
    stream = { id, text: "", start: 0, end: 0 };
    shellStreams.set(threadId, stream);
  }
  return stream;
}

// The tail always covers [start, end) with nothing missing in between.
function trimShellStream(stream) {
  if (stream.text.length > SHELL_TAIL) stream.text = stream.text.slice(stream.text.length - SHELL_TAIL);
  stream.start = stream.end - stream.text.length;
}

// A chunk covers [outputEnd - chunk.length, outputEnd). What is already held is never taken twice.
// A chunk that starts behind the end of the tail is a piece that does not connect, so it becomes
// the tail by itself instead of being glued onto a run it does not belong to. An event without the
// offsets is still read as the next piece, in arrival order.
function appendShellChunk(stream, chunk, outputEnd) {
  if (typeof chunk !== "string" || !chunk) return;
  if (!Number.isInteger(outputEnd) || outputEnd < chunk.length) {
    stream.text += chunk;
    stream.end += chunk.length;
    trimShellStream(stream);
    return;
  }
  const end = outputEnd;
  const from = end - chunk.length;
  if (end <= stream.end) return;
  if (from > stream.end) {
    stream.text = chunk;
    stream.start = from;
    stream.end = end;
  } else {
    stream.text += chunk.slice(stream.end - from);
    stream.end = end;
  }
  trimShellStream(stream);
}

// A snapshot is a contiguous tail covering [outputEnd - output.length, outputEnd). Where it meets
// the held tail each position is kept once: it fills what lies before the tail, keeps what already
// arrived and adds what it reaches beyond. Where it does not meet it, the two pieces are never
// glued into an offset that is not continuous; the run that reaches further is the one kept.
function mergeShellSnapshot(stream, output, outputEnd) {
  const text = typeof output === "string" ? output : "";
  if (!text) return;
  if (!Number.isInteger(outputEnd) || outputEnd < text.length) {
    if (stream.text) return;
    stream.text = text;
    stream.start = 0;
    stream.end = text.length;
    trimShellStream(stream);
    return;
  }
  const end = outputEnd;
  const from = end - text.length;
  if (end < stream.start || from > stream.end) {
    if (end > stream.end) {
      stream.text = text;
      stream.start = from;
      stream.end = end;
      trimShellStream(stream);
    }
    return;
  }
  const head = from < stream.start ? text.slice(0, stream.start - from) : "";
  const tail = end > stream.end ? text.slice(stream.end - from) : "";
  stream.text = head + stream.text + tail;
  stream.start = Math.min(stream.start, from);
  stream.end = Math.max(stream.end, end);
  trimShellStream(stream);
}

const shellFinished = (threadId, shellId) => Boolean(shellId) && (finishedShells.get(threadId)?.has(String(shellId)) ?? false);

/** What core reports for the command it is still running in a thread. A record of a task that
 *  already reported its end is never brought back. */
function applyShellRecord(threadId, shell) {
  const id = String(shell?.id ?? "");
  if (!id || shellFinished(threadId, id)) return;
  // A task named here supersedes a terminal notification that could not name one.
  shellUnknownEnd.delete(threadId);
  const stream = shellStream(threadId, id);
  mergeShellSnapshot(stream, shell.output, shell.outputEnd);
  const previous = core.shells.get(threadId);
  const same = previous?.id === id ? previous : null;
  // A slot core already handed out never goes back to waiting for the same task.
  const running = shell.state === "running" || same?.state === "running";
  core.shells.set(threadId, {
    id,
    command: shell.command ?? same?.command ?? "",
    state: running ? "running" : "waiting",
    excludeFromContext: shell.excludeFromContext === true,
    output: stream.text,
    outputEnd: stream.end,
  });
}

/** A live increment of one task. It only moves that task's own output range: it never replaces
 *  what the task is, nor whether it is still there. An event that arrives before the thread is
 *  open still builds the tail, so the snapshot that follows merges into it without repeating it. */
function applyShellOutput(threadId, params) {
  const record = core.shells.get(threadId);
  const id = params.shellId == null ? (record?.id ?? "") : String(params.shellId);
  if (!id || shellFinished(threadId, id)) return;
  // A task core already replaced must not move the tail of the one that took its place.
  if (record && record.id !== id) return;
  const stream = shellStream(threadId, id);
  appendShellChunk(stream, params.chunk, params.outputEnd);
  if (record?.id === id) {
    record.output = stream.text;
    record.outputEnd = stream.end;
  }
}

/** An open response captured before a lifecycle event or an increment arrived. It may still say
 *  which task the output belongs to and fill what came before the tail, but it never clears a
 *  newer record, never replaces the state core has reported since, and never brings back a command
 *  that already ended. It answers whether the thread's command is known after reading it. */
function applyStaleShell(threadId, shell) {
  if (!shell) return false;
  const id = String(shell.id ?? "");
  const record = core.shells.get(threadId) || null;
  if (record) {
    // What core already reported decides; an older response may only fill the same task in.
    if (record.id !== id || shellFinished(threadId, id)) return true;
    const stream = shellStream(threadId, id);
    mergeShellSnapshot(stream, shell.output, shell.outputEnd);
    record.output = stream.text;
    record.outputEnd = stream.end;
    if (!record.command) record.command = shell.command ?? "";
    return true;
  }
  // Nothing but increments so far, or a terminal that named no task: an older response that
  // cannot be matched to what is held decides nothing.
  if (!id || shellUnknownEnd.has(threadId) || shellFinished(threadId, id)) return false;
  const held = shellStreams.get(threadId) || null;
  if (!held || held.id !== id) return false;
  // The older response is what names the task those increments belong to.
  const stream = shellStream(threadId, id);
  mergeShellSnapshot(stream, shell.output, shell.outputEnd);
  core.shells.set(threadId, {
    id,
    command: shell.command ?? "",
    state: shell.state === "running" ? "running" : "waiting",
    excludeFromContext: shell.excludeFromContext === true,
    output: stream.text,
    outputEnd: stream.end,
  });
  return true;
}

/** The task ended: the saved item joins the thread once, by its own id, and everything this
 *  webview held for the running task goes away. What is said about it belongs to that thread. */
function settleShell(threadId, params) {
  const item = params.item;
  // The task that ended is the one this thread was running, or the one its increments came from.
  // The saved entry carries an id of its own numbering, which is never read as a task id.
  const id = String(params.shellId ?? core.shells.get(threadId)?.id ?? shellStreams.get(threadId)?.id ?? "");
  if (item?.id != null) mergeEventItem(threadId, item, "completed");
  if (id) {
    let done = finishedShells.get(threadId);
    if (!done) finishedShells.set(threadId, done = new Set());
    done.add(id);
    if (done.size > 32) done.delete(done.values().next().value);
  } else {
    // Nothing says which task ended, so an open response captured before this one must not bring
    // any command back.
    shellUnknownEnd.add(threadId);
  }
  core.shells.delete(threadId);
  shellStreams.delete(threadId);
  core.pendingShellAborts.delete(threadId);
  if (core.selectedId !== threadId) return;
  if (item && !item.excludeFromContext) coreLoadThreadUsage(threadId, true);
  if (params.error) coreToast(messageError(params.error), "error");
  else if (item?.cancelled === true) coreToast(tr('命令已中止'));
}

function clearShellState(threadId) {
  core.shells.delete(threadId);
  shellStreams.delete(threadId);
  finishedShells.delete(threadId);
  shellVersions.delete(threadId);
  shellStreamVersions.delete(threadId);
  shellUnknownEnd.delete(threadId);
  shellStateKnown.delete(threadId);
  core.pendingShellAborts.delete(threadId);
}

function clearAllShells() {
  core.shells.clear();
  shellStreams.clear();
  finishedShells.clear();
  shellVersions.clear();
  shellStreamVersions.clear();
  shellUnknownEnd.clear();
  shellStateKnown.clear();
  core.pendingShellRuns.clear();
  core.pendingShellAborts.clear();
}

export const coreActiveShell = computed(() => core.shells.get(core.selectedId) || null);
/** Whether a command of this thread is starting or still running: nothing else may be written to it. */
export function coreShellBusy(threadId = core.selectedId) {
  if (!threadId) return false;
  if (core.pendingShellRuns.has(threadId) || core.shells.has(threadId)) return true;
  // The subscription says a command is running while this webview has not yet read the snapshot
  // that says what it is. The thread stays closed to a second send or command until that arrives.
  if (shellStateKnown.has(threadId)) return false;
  const thread = core.threads.find(entry => entry.threadId === threadId);
  return thread?.shellBusy === true;
}

function applyOpenSnapshot(threadId, result, capturedItems, capturedThreadVersion, capturedShellVersion, capturedStreamVersion, capturedSummaries, epoch) {
  if (epoch !== coreEpoch || deletedThreadIds.has(threadId)) return;
  const store = getStore(threadId);
  if ((threadVersions.get(threadId) || 0) === capturedThreadVersion) {
    // A saved snapshot is only for display. Never feed it to early compaction.
    store.savedUsage = result.opened === false ? result.savedUsage ?? null : null;
    if (result.opened === false) core.needsResume.add(threadId);
    else core.needsResume.delete(threadId);
    const existing = core.threads.find(thread => thread.threadId === threadId);
    upsertThread(openedThreadSummary(existing, threadId, result));
  }
  // The snapshot's own view of the running command. A response captured before a lifecycle event
  // or an increment arrived is older than what this webview has read since: it may still name the
  // task and fill what came before the tail, but it never clears a newer record and never replaces
  // the state core has reported since. Until the thread's command is really known, a subscription
  // that says shellBusy keeps it closed to new writes.
  if (Object.hasOwn(result, "shell")) {
    const stale = (shellVersions.get(threadId) || 0) !== capturedShellVersion ||
      (shellStreamVersions.get(threadId) || 0) !== capturedStreamVersion;
    if (!stale) {
      shellStateKnown.add(threadId);
      if (result.shell == null) {
        core.shells.delete(threadId);
        shellStreams.delete(threadId);
        shellUnknownEnd.delete(threadId);
      } else applyShellRecord(threadId, result.shell);
    } else if (applyStaleShell(threadId, result.shell)) shellStateKnown.add(threadId);
  }
  if (!Array.isArray(result.items)) return;

  const merged = new Map();
  const snapshotIds = new Set();
  for (const raw of result.items) {
    if (raw?.id == null) continue;
    const id = String(raw.id);
    snapshotIds.add(id);
    const existing = store.byId.get(id);
    const changed = (store.itemVersions.get(id) || 0) !== (capturedItems.get(id) || 0);
    let item = changed && existing ? existing : normalizeItem(raw, existing?.kind);
    if (changed && existing && raw.kind === "toolCall") item = mergeToolSnapshot(raw, existing);
    // A summary read since this response was captured is newer than the response, and one read
    // before it must not be lost when the snapshot's own item names no files.
    const recorded = recordedSummary(threadId, id);
    if (recorded && (recorded.at > (capturedSummaries.get(id) || 0) || !Object.hasOwn(raw, "fileChanges"))) {
      item.fileChanges = recorded.files;
    }
    merged.set(id, item);
  }
  const extras = store.items.filter(item => !snapshotIds.has(item.id) &&
    (store.itemVersions.get(item.id) || 0) > (capturedItems.get(item.id) || 0));
  store.items = [...merged.values(), ...extras];
  store.byId.clear();
  for (const item of store.items) store.byId.set(item.id, item);
  store.loaded = true;
}

function openThread(threadId) {
  if (!threadId || deletedThreadIds.has(threadId) || core.localDrafts.has(threadId)) return Promise.resolve(null);
  if (openPromises.has(threadId) && openEpochs.get(threadId) === coreEpoch) return openPromises.get(threadId);
  const generation = (openGenerations.get(threadId) || 0) + 1;
  openGenerations.set(threadId, generation);
  const epoch = coreEpoch;
  const store = getStore(threadId);
  const capturedItems = new Map(store.itemVersions);
  const capturedThreadVersion = threadVersions.get(threadId) || 0;
  const capturedQueue = core.queues.get(threadId);
  const capturedShellVersion = shellVersions.get(threadId) || 0;
  const capturedStreamVersion = shellStreamVersions.get(threadId) || 0;
  const capturedSummaries = new Map();
  for (const [id, entry] of fileSummaries.get(threadId) || []) capturedSummaries.set(id, entry.at);
  core.openingIds.add(threadId);

  const promise = request("ui/thread/open", { threadId }).then(result => {
    if (disposed || openGenerations.get(threadId) !== generation || epoch !== coreEpoch) return result;
    if (core.queues.get(threadId) === capturedQueue && !deletedThreadIds.has(threadId)) {
      core.queues.set(threadId, result.queue || {});
    }
    applyOpenSnapshot(threadId, result, capturedItems, capturedThreadVersion, capturedShellVersion, capturedStreamVersion, capturedSummaries, epoch);
    // A reopened session reads what it uses now, never what was cached before it was reopened;
    // a running one reads its live snapshot.
    coreLoadThreadUsage(threadId, true, true);
    // Switching conversations only changes this webview's subscription, never the core turn.
    if (core.selectedId !== threadId) closeThread(threadId);
    return result;
  }).finally(() => {
    if (openGenerations.get(threadId) === generation) {
      core.openingIds.delete(threadId);
      openPromises.delete(threadId);
      openEpochs.delete(threadId);
    }
  });
  openPromises.set(threadId, promise);
  openEpochs.set(threadId, epoch);
  return promise;
}

// The threads shown beside the conversation (ThreadPane.vue). They stay open whatever is selected.
const watchedThreads = new Set();
export const coreOnScreen = threadId => threadId === core.selectedId || watchedThreads.has(threadId);
/** What went wrong with a conversation stands at its own composer. Without a text it is cleared. */
function noteError(threadId, text = "") {
  if (threadId === core.selectedId) core.errorText = text;
  else if (text) core.threadErrors.set(threadId, text);
  else core.threadErrors.delete(threadId);
}
export function coreWatchThread(threadId) {
  watchedThreads.add(threadId);
  return openThread(threadId);
}
export function coreUnwatchThread(threadId) {
  core.threadErrors.delete(threadId);
  if (watchedThreads.delete(threadId) && core.selectedId !== threadId) closeThread(threadId);
}

function closeThread(threadId) {
  if (watchedThreads.has(threadId)) return;
  if (!threadId || deletedThreadIds.has(threadId) || core.localDrafts.has(threadId)) return;
  if (!core.threads.some(thread => thread.threadId === threadId)) return;
  // Core only stops viewing this thread: the command it is running goes on. What this webview read
  // about it stops being kept up to date, so the next open has to say what it is again, and until
  // that response arrives a subscription that says shellBusy keeps the thread closed to new writes.
  shellStateKnown.delete(threadId);
  core.queues.delete(threadId);
  request("ui/thread/close", { threadId }).catch(() => {});
}

function applySubscribeSnapshot(result, captured, epoch) {
  if (epoch !== coreEpoch) return;
  const previous = new Map(core.threads.map(thread => [thread.threadId, thread]));
  const included = new Set();
  const next = [];
  for (const summary of Array.isArray(result.threads) ? result.threads : []) {
    if (!summary?.threadId || deletedThreadIds.has(summary.threadId)) continue;
    included.add(summary.threadId);
    const changed = (threadVersions.get(summary.threadId) || 0) !== (captured.threads.get(summary.threadId) || 0);
    const kept = changed && previous.has(summary.threadId) ? previous.get(summary.threadId) : summary;
    // The snapshot is the current actual model: no switch record from an earlier turn survives it.
    next.push(normalizeThread({ ...kept, modelFallback: kept.modelFallback ?? null }));
  }
  for (const thread of core.threads) {
    if (!included.has(thread.threadId) &&
      (threadVersions.get(thread.threadId) || 0) > (captured.threads.get(thread.threadId) || 0)) next.push(thread);
  }
  core.threads = next;
  core.requests = mergeSnapshot(core.requests, result.requests, requestVersions, captured.requests);
  core.requirements = mergeSnapshot(core.requirements, result.requirements, requirementVersions, captured.requirements);
  if (agentRevision === captured.agent) core.agentState = result.agent?.state || core.agentState;
  for (const id of core.interruptedQueues.keys()) {
    if (!included.has(id) && !next.some(thread => thread.threadId === id)) core.interruptedQueues.delete(id);
  }

  // Core forgot what this window was viewing.
  for (const id of watchedThreads) if (id !== core.selectedId) openThread(id).catch(() => {});
  // Reconnect only to a selection made in this window, including an unlisted draft.
  const id = core.selectedId;
  const retained = coreActiveThread.value;
  if (!retained) {
    coreNewDraft("hub");
  } else if (!core.localDrafts.has(id)) {
    openThread(id).catch(error => {
      if (core.selectedId === id) core.errorText = messageError(error);
    });
  }
}

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
async function subscribeAttempt(epoch) {
  let lastError;
  for (let attempt = 0; attempt < 4; attempt++) {
    if (disposed || epoch !== coreEpoch) return false;
    const captured = {
      agent: agentRevision,
      threads: new Map(threadVersions),
      requests: new Map(requestVersions),
      requirements: new Map(requirementVersions),
    };
    try {
      const result = await request("ui/subscribe", { streamAck: true });
      if (epoch !== coreEpoch || disposed) return false;
      const recovered = core.connection === "error";
      core.coreState = "started";
      core.connection = "ready";
      if (recovered) {
        core.errorText = "";
        core.noticeText = tr('核心连接已恢复');
      }
      applySubscribeSnapshot(result, captured, epoch);
      return true;
    } catch (error) {
      lastError = error;
      if (attempt < 3) await wait(250 * (attempt + 1));
    }
  }
  if (epoch === coreEpoch && !disposed) {
    core.connection = "error";
    core.errorText = messageError(lastError);
  }
  return false;
}

function subscribeCore() {
  subscribeRequest++;
  if (subscribePromise) return subscribePromise;
  subscribePromise = (async () => {
    while (!disposed) {
      const epoch = coreEpoch;
      const completedRequest = subscribeRequest;
      await subscribeAttempt(epoch);
      if (subscribeRequest === completedRequest && epoch === coreEpoch) break;
    }
  })().finally(() => { subscribePromise = null; });
  return subscribePromise;
}

/** The end of a compaction, reported after the update that cleared thread.compacting. False
 *  without an error means there was no earlier conversation to shrink. */
function applyCompactionResult(params) {
  const threadId = params.threadId;
  if (!threadId || deletedThreadIds.has(threadId)) return;
  const requested = core.compactPending.delete(threadId);
  coreLoadThreadUsage(threadId, true);
  if (!requested || core.selectedId !== threadId) return;
  if (params.compacted === true) coreToast(tr('会话已压缩'));
  else if (params.error) coreToast(tr('压缩会话失败，请重试。'), "error");
  else coreToast(tr('没有可压缩的较早对话。'));
}

// While a turn runs, the context panel follows it: each finished reply, tool result or user message
// asks for the live snapshot, at most once every 3 seconds. The last event in a burst still gets
// its read, and the settled turn reads once more (refreshSettledUsage).
const LIVE_USAGE_INTERVAL = 3000;
const liveUsage = new Map();
function followLiveUsage(threadId) {
  if (threadId !== core.selectedId) return;
  let entry = liveUsage.get(threadId);
  if (!entry) liveUsage.set(threadId, entry = { last: 0, timer: null });
  if (entry.timer) return;
  const read = () => {
    entry.timer = null;
    entry.last = Date.now();
    if (threadId === core.selectedId) coreLoadThreadUsage(threadId, true, true);
  };
  const wait = entry.last + LIVE_USAGE_INTERVAL - Date.now();
  if (wait <= 0) read();
  else entry.timer = setTimeout(read, wait);
}
function stopLiveUsage(threadId) {
  const entry = liveUsage.get(threadId);
  if (entry?.timer) clearTimeout(entry.timer);
  liveUsage.delete(threadId);
}

// Compaction is the engine's own or the user's (the context card); the desktop no longer starts one.
function refreshSettledUsage(threadId) {
  return coreLoadThreadUsage(threadId, true);
}

function retainQueue(threadId, queue) {
  if (!threadId || !(queue?.steering?.length || queue?.followUp?.length)) return;
  core.interruptedQueues.set(threadId, queue);
}

function resetConnection() {
  coreEpoch++;
  core.connection = "connecting";
  core.agentState = "connecting";
  // Only the open threads receive queue updates. Background previews can be stale.
  for (const id of new Set([core.selectedId, ...watchedThreads])) retainQueue(id, core.queues.get(id));
  core.queues.clear();
  core.requests = [];
  requestActions.clear();
  core.pendingRequirementRequests.clear();
  core.pendingPermissionAnswers.clear();
  core.pendingQuestionAnswers.clear();
  core.pendingRequirementStops.clear();
  core.pendingRequirementRetries.clear();
  core.pendingSuggestions.clear();
  for (const timer of core.delayedSuggestions.values()) clearTimeout(timer);
  core.delayedSuggestions.clear();
  core.compactPending.clear();
  core.noticeText = "";
  clearAllShells();
}

// Return credit after Vue has consumed this batch. A timer also works in hidden windows.
let receipt = null;
function acknowledgeStream(through) {
  if (!Number.isSafeInteger(through)) return;
  if (receipt && receipt.epoch === coreEpoch) {
    receipt.through = Math.max(receipt.through, through);
    return;
  }
  const batch = receipt = { epoch: coreEpoch, through };
  setTimeout(() => {
    if (receipt !== batch) return;
    receipt = null;
    if (disposed || coreEpoch !== batch.epoch) return;
    request("ui/stream/ack", { through: batch.through }).catch(() => {
      if (!disposed && coreEpoch === batch.epoch && core.connection === "ready") {
        setTimeout(() => {
          if (coreEpoch === batch.epoch && !disposed) acknowledgeStream(batch.through);
        }, 500);
      }
    });
  }, 0);
}

function handleCoreEvent(event) {
  const payload = event.payload;
  const method = payload?.method;
  const params = payload?.params || {};
  if (method === "item/delta") acknowledgeStream(params.streamSeq);
  if (method === "ui/capability/updated") {
    if (!params.threadId || params.threadId === core.selectedId) core.capabilityRevision++;
    return;
  }
  if (method === "ui/core/status") {
    core.coreState = params.state;
    if (params.state === "started" || params.state === "restarting") {
      resetConnection();
      if (params.state === "started") subscribeCore();
    }
    return;
  }
  if (method === "ui/agent/status") {
    agentRevision++;
    core.agentState = params.agent?.state || params.state || core.agentState;
    return;
  }
  if (method === "ui/thread/removed") {
    if (params.threadId) removeThreadState(params.threadId);
    return;
  }
  if (method === "thread/updated" || method === "ui/thread/updated") {
    const { interruptedQueue, ...summary } = params.thread || params;
    if (!summary.threadId || deletedThreadIds.has(summary.threadId)) return;
    const previous = core.threads.find(thread => thread.threadId === summary.threadId);
    noteThreadEvent(summary.threadId);
    if (summary.opened === false) core.needsResume.add(summary.threadId);
    if (summary.status === "interrupted" || interruptedQueue) {
      retainQueue(summary.threadId, interruptedQueue);
      core.queues.set(summary.threadId, {});
      core.turnErrors.delete(summary.threadId);
    }
    upsertThread(summary);
    if (method === "ui/thread/updated" && finishedBackgroundThread(previous, summary)) {
      core.quotaRevision++;
      core.activityRevision++;
    }
    return;
  }
  if (method === "ui/thread/compacted") {
    applyCompactionResult(params);
    return;
  }
  if (method === "model/fallback") {
    applyModelNotice(params);
    return;
  }
  if (method === "ui/request/added") {
    const request = params.request || params;
    if (request.id == null) return;
    noteRequestEvent(request.id);
    upsertRequest(request);
    return;
  }
  if (method === "ui/request/updated") {
    if (params.id == null) return;
    noteRequestEvent(params.id);
    // Partial updates intentionally merge with the original tool/permission record.
    upsertRequest(params);
    core.pendingPermissionAnswers.delete(String(params.id));
    return;
  }
  if (method === "ui/request/removed") {
    if (params.id == null) return;
    const key = String(params.id);
    const action = requestActions.get(key);
    noteRequestEvent(params.id);
    core.requests = core.requests.filter(request => String(request.id) !== key);
    core.pendingPermissionAnswers.delete(key);
    core.pendingQuestionAnswers.delete(key);
    requestActions.delete(key);
    if (action) core.noticeText = action === "confirm" ? "需求已确认" : "需求已撤回";
    return;
  }
  if (method === "ui/requirement/auto-dispatched") {
    // The conversation on screen shows the card itself.
    if (params.hubThreadId === core.selectedId) return;
    coreToast(params.followUp
      ? tr('已把补充交给 {0}：{1}', params.projectName, params.title)
      : tr('已自动交给 {0}，在后台处理', params.projectName));
    return;
  }
  if (method === "ui/requirement/updated") {
    if (params.id == null) return;
    noteRequirementEvent(params.id);
    upsertRequirement(params);
    if (["需求已确认", "停止需求请求已提交"].includes(core.noticeText)) core.noticeText = "";
    return;
  }

  const threadId = params.threadId;
  if (!threadId || deletedThreadIds.has(threadId)) return;
  if (method === "ui/shell/updated") {
    noteShellEvent(threadId);
    if (params.shell == null) settleShell(threadId, params);
    else applyShellRecord(threadId, params.shell);
    return;
  }
  if (method === "shell/output") {
    // An increment moves the tail only: it never replaces what the task is, nor whether it is
    // still there, so a snapshot captured before it can still name the task.
    noteShellStreamEvent(threadId);
    applyShellOutput(threadId, params);
    return;
  }
  if (method === "queue/updated") {
    core.queues.set(threadId, { steering: params.steering, followUp: params.followUp });
    return;
  }
  if (method === "turn/settled" || method === "thread/exited") {
    core.queues.set(threadId, {});
    applyFileSummaries(threadId, params.fileSummaries);
  }
  if (["item/started", "item/completed", "item/delta", "turn/started", "turn/settled", "thread/exited", "tool/started", "tool/progress", "tool/completed"].includes(method)) {
    noteThreadEvent(threadId);
    // The next activity of this thread supersedes the failure a retry was asked for.
    retrying.delete(threadId);
  }
  if (method === "turn/settled" || method === "thread/exited") {
    const store = stores.get(threadId);
    for (const item of store?.items || []) {
      if (item.kind !== "toolCall" || item.result || item.skipped) continue;
      item.running = false;
      item.skipped = true;
      store.itemVersions.set(item.id, eventSerial);
    }
  }
  if (method === "item/completed" || method === "tool/completed") followLiveUsage(threadId);
  if ((method === "item/started" || method === "item/completed") && params.item?.id != null) {
    mergeEventItem(threadId, params.item, method === "item/started" ? "started" : "completed");
  } else if (method === "item/delta" && params.itemId != null) {
    mergeEventItem(threadId, { id: params.itemId, text: params.text, reasoning: params.reasoning, toolArgs: params.toolArgs }, "delta");
  } else if (method === "tool/started" || method === "tool/progress" || method === "tool/completed") {
    const previous = getStore(threadId).byId.get(String(params.itemId));
    const item = toolEventItem(method, params, previous);
    if (item) mergeEventItem(threadId, item, "execution");
  } else if (method === "turn/started") {
    core.turnErrors.delete(threadId);
    updateThreadStatus(threadId, "running");
  } else if (method === "turn/settled") {
    stopLiveUsage(threadId);
    settleTurn(threadId, params);
    core.quotaRevision++;
    core.activityRevision++;
    if (threadId === core.selectedId) refreshSettledUsage(threadId);
  }
}

export function bootCore() {
  if (!hasCoreBridge) return Promise.resolve();
  if (bootPromise) return bootPromise;
  disposed = false;
  bootPromise = (async () => {
    try {
      // Events can precede the first snapshot, so install the listener before ui/subscribe.
      unlisten = await listen("filo-core-event", handleCoreEvent);
      unlistenHidden = await listen("filo-preview-hidden", leaveIdleHistory);
      // A startup sync can finish after the first settings snapshot was read.
      // Queue a fresh read even when another settings request is still pending.
      unlistenCatalog = await listen("filo-plan-catalog-updated", () => {
        if (!disposed) invokeCoreSettings("preview_settings_get").catch(error => { core.settingsError = messageError(error); });
      });
      unlistenNotes = await listen("filo-project-note-updated", ({ payload }) => {
        updateProjectNoteProgress(payload);
        if (payload?.saved?.length) {
          refreshProjectNotes(payload.saved).catch(error => coreToast(messageError(error), "error"));
        }
      });
      await Promise.all([subscribeCore(), coreLoadSettings(), coreLoadComputerUse(), coreLoadModelCatalog()]);
      void syncThinkingLevels();
    } catch (error) {
      core.connection = "error";
      core.errorText = messageError(error);
      throw error;
    }
  })();
  return bootPromise;
}

export function disposeCore() {
  disposed = true;
  unlisten?.();
  unlisten = null;
  unlistenHidden?.();
  unlistenHidden = null;
  unlistenCatalog?.();
  unlistenCatalog = null;
  unlistenNotes?.();
  unlistenNotes = null;
  bootPromise = null;
}

export function selectThread(threadId, sourceHubId = coreRequirementHubId.value) {
  if (!threadId || deletedThreadIds.has(threadId) || threadId === core.selectedId) return;
  const previous = core.selectedId;
  core.previousHubId = sourceHubId;
  core.selectedId = threadId;
  if (coreActiveRole.value === "hub") coreRefreshWorkspace();
  core.errorText = "";
  core.noticeText = "";
  if (previous) closeThread(previous);
  if (!core.localDrafts.has(threadId)) {
    openThread(threadId).catch(error => {
      if (core.selectedId === threadId) core.errorText = messageError(error);
    });
  }
}
export const coreSelectThread = selectThread;
/** The real open request of a thread, for a caller that must know how it went: the sidebar's
 *  search hit awaits it, keeps its hits when it fails, and may ask again for the same real thread,
 *  which a second selectThread refuses. A request already on its way is shared. */
export async function coreOpenThread(threadId) {
  if (!threadId || deletedThreadIds.has(threadId)) return null;
  // Nothing else clears the error of the failed attempt that left this thread selected.
  if (threadId === core.selectedId) { core.errorText = ""; core.noticeText = ""; }
  try { return await openThread(threadId); }
  catch (error) {
    if (core.selectedId === threadId) core.errorText = messageError(error);
    throw error;
  }
}

function unfinishedThread(thread) {
  const id = thread.threadId;
  const activity = coreSessionActivity.value.get(id);
  return hasComposerDraft(id) || draftStarting(id) || !idleThread(thread) ||
    activity?.active || activity?.waiting || core.interruptedQueues.has(id);
}

// Closing the desktop window hides it. Switching apps or minimizing never runs this.
function leaveIdleHistory() {
  core.currentProjectsOnly = false;
  const thread = coreActiveThread.value;
  if (!thread || thread.local || unfinishedThread(thread)) return;
  coreNewDraft("hub");
}

export function coreNewDraft(role = "hub", project = null) {
  const previous = core.selectedId;
  role = role === "act" ? "act" : "hub";
  const existing = reusableDraft(core.localDrafts.values(), role, project?.id, previous, draftStarting);
  if (existing) {
    if (role === "act") existing.cwd = project.cwd;
    selectThread(existing.threadId);
    return true;
  }
  const threadId = crypto.randomUUID();
  core.localDrafts.set(threadId, {
    threadId,
    get name() { return tr("新对话"); },
    role,
    projectId: role === "act" ? project?.id : undefined,
    cwd: role === "act" ? project?.cwd : undefined,
    status: "idle",
    local: true,
  });
  core.selectedId = threadId;
  core.errorText = "";
  core.noticeText = "";
  if (previous) closeThread(previous);
  return true;
}

export function coreNewHub() {
  coreRefreshWorkspace();
  return coreNewDraft("hub");
}

export function coreNewAct(project) {
  if (!core.settings.modelReady || !core.settings.projects.some(entry => entry.id === project?.id && coreProjectUsable(entry))) return false;
  return coreNewDraft("act", project);
}

function draftName(text, limit = 28) {
  const firstLine = text.trim().split(/\r?\n/, 1)[0].trim();
  return [...firstLine].slice(0, limit).join("") || "新会话";
}

/** A local draft becomes a real thread under its own id, so no empty session is created for it. */
async function startDraftThread(threadId, draft, name, autoTitle = false) {
  const params = { threadId, name, role: draft.role };
  if (params.role === "hub" && autoTitle) params.autoTitle = true;
  if (params.role === "act") params.projectId = draft.projectId;
  const result = await request("ui/thread/start", params);
  noteThreadEvent(threadId);
  core.localDrafts.delete(threadId);
  upsertThread({
    ...result.thread,
    role: result.thread?.role || draft.role,
    projectId: result.thread?.projectId ?? draft.projectId,
    sessionRef: result.sessionRef ?? result.thread?.sessionRef,
  });
}

/** The thread is open and continuable, or the history core could not restore is resumed first.
 *  Everything here addresses this thread's own id and nothing else. */
async function openWritableThread(threadId) {
  await openThread(threadId);
  if (core.needsResume.has(threadId)) {
    const result = await request("ui/thread/resume", { threadId });
    noteThreadEvent(threadId);
    upsertThread({ ...result.thread, sessionRef: result.sessionRef ?? result.thread?.sessionRef });
    await openThread(threadId);
  }
}

async function prepareHubWorkspace() {
  const root = core.settings.workspaceRoot;
  await invokeCoreSettings("preview_settings_get");
  if (root === core.settings.workspaceRoot && coreCanDispatch.value &&
      core.settings.projects.some(project => coreProjectUsable(project) && !project.description)) {
    // The host bounds this wait. Keep the settings queue free for user edits and progress.
    await invoke("preview_project_notes_wait");
    await invokeCoreSettings("preview_settings_get");
  }
  if (root !== core.settings.workspaceRoot) throw new Error(tr("工作区已切换，请重新发送。"));
}

export async function coreSend(text, images = [], name = "", mode = "prompt", threadId = core.selectedId) {
  const input = [
    ...(String(text || "").trim() ? [{ type: "text", text }] : []),
    ...images.map(image => ({ type: "image", mimeType: image.mimeType, data: image.data,
      ...(image.name ? { name: image.name } : {}),
      ...(image.sourcePath ? { sourcePath: image.sourcePath } : {}) })),
  ];
  // A selection save on this thread is still in flight, so nothing may be sent under it, and a
  // command that is starting or running in it leaves no room for a competing turn.
  const running = threadRunning(coreThread(threadId));
  if (!canCompose(threadId) || !input.length || core.pendingSends.has(threadId) || core.sessionBusy.has(threadId) ||
    coreShellBusy(threadId)) return false;
  const draft = core.localDrafts.get(threadId);
  const wasLocal = Boolean(draft);
  const quote = core.quotes.get(threadId);
  core.pendingSends.add(threadId);
  noteError(threadId);
  if (core.selectedId === threadId) core.noticeText = "";
  core.turnErrors.delete(threadId);
  try {
    const thread = coreThread(threadId);
    if (!running && ["hub", "act"].includes(thread?.role) && hasWorkspaceFolders()) {
      // Finish discovery before opening the first turn. A poll may still be in flight
      // or a folder may have moved since the window regained focus.
      if (thread.role === "hub") await prepareHubWorkspace();
      else await invokeCoreSettings("preview_settings_get");
      if (thread.role === "act" && !core.settings.projects.some(p => p.id === thread.projectId && coreProjectUsable(p))) {
        throw new Error(tr("项目目录不可用，请检查工作区与项目设置。"));
      }
    }
    if (wasLocal) {
      const hub = draft.role === "hub";
      const body = hub ? splitPins(text || "").body : text;
      const fallback = images.length && !body?.trim() ? tr('图片') : draftName(body || "", hub ? 60 : 28);
      await startDraftThread(threadId, draft, name || fallback, hub && !name);
    }
    if (thread?.role === "lead") {
      // Bind live input to its managed round even if the UI is one event behind.
      const requirement = core.requirements.find(row => String(row.leadThreadId) === threadId);
      const live = ["queued", "starting", "running"].includes(requirement?.status);
      const managed = live && (requirement.followUps?.find(f => ["starting","running"].includes(f.status))?.id ?? requirement.id);
      const submission = request("ui/turn/start", { threadId, input,
        ...(live && { managed }),
        ...(running || live ? { behavior: mode === "followUp" ? "followUp" : "steer" } : {}), context: { sections: {} } });
      if (running || live) queueSubmissions.set(threadId, submission);
      await submission;
      return true;
    }
    if (!running) await openWritableThread(threadId);
    if (quote) {
      await replyToReport({ threadId, ...(quote.requirementId ? { requirementId: quote.requirementId } : { itemId: quote.itemId }), input }, running);
      if (core.quotes.get(threadId) === quote) core.quotes.delete(threadId);
      return true;
    }
    const submission = request("ui/turn/start", {
      threadId,
      input,
      ...(running ? { behavior: mode === "followUp" ? "followUp" : "steer" } : {}),
      context: { sections: {} },
    });
    if (running) queueSubmissions.set(threadId, submission);
    await submission;
    // The draft that was left behind by a handoff that did not finish has now been sent.
    core.handoffErrors.delete(threadId);
    return true;
  } catch (error) {
    if (coreOnScreen(threadId)) noteError(threadId, messageError(error));
    throw error;
  } finally {
    queueSubmissions.delete(threadId);
    core.pendingSends.delete(threadId);
  }
}

/** A manual command runs only in a project act session that may still be written to: registered,
 *  enabled, not archived, and with nothing else going on in it. */
function shellRunnableThread(threadId) {
  if (!threadId || deletedThreadIds.has(threadId) || core.connection !== "ready") return null;
  if (coreShellBusy(threadId) || core.pendingSends.has(threadId) || core.pendingStops.has(threadId) ||
    core.sessionBusy.has(threadId) || coreCompacting(threadId)) return null;
  const thread = core.localDrafts.get(threadId) || core.threads.find(entry => entry.threadId === threadId);
  if (!coreProjectSession(thread) || thread.archived || coreProjectArchived(thread)) return null;
  if (["starting", "running"].includes(thread.status)) return null;
  const project = core.settings.projects.find(entry => String(entry.id) === String(coreThreadProjectId(thread)));
  return coreProjectUsable(project) ? thread : null;
}

// Only an explicit reconnect needs a live agent thread. Listing and authorization stay local.
export async function coreReconnectMcp(threadId, projectId, server) {
  const thread = shellRunnableThread(threadId);
  if (!thread || thread.projectId !== projectId || !coreOnScreen(threadId)) {
    throw new Error(tr('请在项目会话空闲时重连。'));
  }
  core.sessionBusy.add(threadId);
  try {
    const draft = core.localDrafts.get(threadId);
    if (draft) await startDraftThread(threadId, draft, "MCP · " + server);
    await openWritableThread(threadId);
    if (!coreOnScreen(threadId) || coreThreadProject(coreThread(threadId))?.id !== projectId) {
      throw new Error(tr('配置已改变，请刷新后重试。'));
    }
    return await request("ui/capability/reconnect", { threadId, server });
  } finally { core.sessionBusy.delete(threadId); }
}

/** `!cmd` runs in the project directory; `!!cmd` keeps the output out of the model context. Core
 *  owns the slots and the command itself: until it accepts the request nothing is on its way, so a
 *  failure here still belongs to the input; afterwards the task is only read from what core
 *  reports and is never put back into the input or run again. */
export async function coreRunShell(command, excludeFromContext = false, threadId = core.selectedId) {
  if (typeof command !== "string" || !command || !shellRunnableThread(threadId)) return false;
  const draft = core.localDrafts.get(threadId) || null;
  core.pendingShellRuns.add(threadId);
  noteError(threadId);
  if (core.selectedId === threadId) core.noticeText = "";
  try {
    if (draft) await startDraftThread(threadId, draft, draftName(command));
    await openWritableThread(threadId);
    await request("ui/shell/run", { threadId, command, excludeFromContext: excludeFromContext === true });
    return true;
  } catch (error) {
    if (coreOnScreen(threadId)) noteError(threadId, messageError(error));
    throw error;
  } finally {
    core.pendingShellRuns.delete(threadId);
  }
}

/** Stop the command of one thread, and only that one. Core answers null and reports the end
 *  through its own notification, which is what takes the task off the screen. */
export async function coreAbortShell(threadId = core.selectedId) {
  if (!threadId || !core.shells.has(threadId) || core.pendingShellAborts.has(threadId)) return;
  core.pendingShellAborts.add(threadId);
  try { await request("ui/shell/abort", { threadId }); }
  catch (error) {
    if (coreOnScreen(threadId)) noteError(threadId, messageError(error));
    throw error;
  } finally { core.pendingShellAborts.delete(threadId); }
}

/** A model or thinking change waits for a quiet thread: a running turn, a send, an open or a save
 *  in flight, an archived thread, an archived project, a busy shell, a thread the host is still
 *  opening, a compaction in progress, a background requirement thread and a disconnected core
 *  cannot be changed. */
export function coreModelChangeLocked(thread) {
  const threadId = thread?.threadId;
  if (!threadId || deletedThreadIds.has(threadId)) return true;
  if (!["chat", "act", "lead", "hub"].includes(thread.role)) return true;
  if (sharedSaving(thread)) return true;
  if (thread.archived || coreProjectArchived(thread) || thread.shellBusy || thread.opening) return true;
  if (["starting", "running"].includes(thread.status)) return true;
  if (core.connection !== "ready") return true;
  return core.pendingSends.has(threadId) || core.pendingStops.has(threadId) ||
    core.openingIds.has(threadId) || core.sessionBusy.has(threadId) || coreCompacting(threadId) ||
    coreShellBusy(threadId);
}

function selectionThread(threadId) {
  const thread = core.localDrafts.get(threadId) || core.threads.find(entry => entry.threadId === threadId);
  return thread && !coreModelChangeLocked(thread) ? thread : null;
}

// The session API answers with the thread snapshot, which is the current actual model: a switch
// record from an earlier turn is dropped when this snapshot carries none. A closed thread is never
// opened or resumed for the change; its usage belongs to the model it just left.
async function setSessionSelection(threadId, params) {
  core.sessionBusy.add(threadId);
  try {
    const result = await request("ui/thread/model/set", params);
    if (deletedThreadIds.has(threadId)) return false;
    const summary = result?.thread || result;
    if (summary?.threadId) {
      noteThreadEvent(threadId);
      upsertThread({ ...summary, modelFallback: summary.modelFallback ?? null });
    }
    core.usages.delete(threadId);
    coreLoadThreadUsage(threadId);
    return true;
  } catch (error) {
    // A slow answer must not report on the conversation the user moved to meanwhile.
    if (coreOnScreen(threadId)) coreToast(messageError(error), "error");
    return false;
  } finally { core.sessionBusy.delete(threadId); }
}

// The hub and project sessions keep their choice as the role preference, which the settings view
// reads back from the snapshot the save returns. A project with its own lead model keeps a new
// model there; the level is always the role's.
async function saveSharedSelection(threadId, thread, changes) {
  const role = coreSharedRole(thread);
  const projectId = role === "lead" && changes.model && coreProjectModelRef(thread.projectId, "lead") ? thread.projectId : null;
  core.sessionBusy.add(threadId);
  try {
    if (projectId) await coreSaveRoleModel(role, { model: changes.model, thinking: null }, projectId);
    else await coreSaveRoleModel(role, coreRoleSelection(role, changes));
    return true;
  } catch (error) {
    if (coreOnScreen(threadId)) coreToast(messageError(error), "error");
    return false;
  } finally { core.sessionBusy.delete(threadId); }
}

// The hub, a new chat and project sessions save to the settings; saved chats keep their own choice.
export async function coreSetThreadModel(threadId, model) {
  const ref = normalizeModelRef(model);
  const thread = ref && threadId ? selectionThread(threadId) : null;
  if (!thread) return false;
  if (coreSharedRole(thread)) return saveSharedSelection(threadId, thread, { model: ref });
  if (core.localDrafts.has(threadId)) {
    thread.model = ref;
    thread.thinking = coreLevelWith(ref, thread.thinking);
    return true;
  }
  // The core keeps the level, or takes the nearest one the new model has.
  return setSessionSelection(threadId, { threadId, model: ref });
}

export async function coreSetThreadThinking(threadId, level) {
  const thread = typeof level === "string" && level && threadId ? selectionThread(threadId) : null;
  if (!thread) return false;
  if (coreSharedRole(thread)) return saveSharedSelection(threadId, thread, { thinking: level });
  if (core.localDrafts.has(threadId)) {
    thread.thinking = level;
    // A level picked alone belongs to the model that was on screen, so a default source changing
    // before the send cannot hand core another model under it.
    if (!thread.model) {
      const ref = coreThreadModelRef(thread);
      if (ref) thread.model = ref;
    }
    return true;
  }
  return setSessionSelection(threadId, { threadId, thinking: level });
}

const usageReads = new Map();
/** `live` reads a running turn too: core answers from the agent's snapshot (followLiveUsage). */
export async function coreLoadThreadUsage(threadId = core.selectedId, force = false, live = false) {
  if (!threadId || deletedThreadIds.has(threadId) || core.localDrafts.has(threadId)) return null;
  const thread = core.threads.find(entry => entry.threadId === threadId);
  if (!thread) return null;
  const previous = core.usages.get(threadId);
  const running = ["starting", "running"].includes(thread.status);
  if (thread.status === "opening" || (running && !live) || thread.compacting || thread.shellBusy) {
    return previous?.data || null;
  }
  if (previous?.promise && !force) return previous.promise;
  if (previous?.data && !force) return previous.data;
  // Only the newest read may land, so a slower older one cannot replace what a later refresh
  // found, after a compaction or a saved context window.
  const read = (usageReads.get(threadId) || 0) + 1;
  usageReads.set(threadId, read);
  const entry = { data:previous?.data || null, error:"", promise:null };
  entry.promise = request("ui/thread/usage", { threadId }).then(result => {
    if (deletedThreadIds.has(threadId) || usageReads.get(threadId) !== read) return null;
    // A live read the agent could not answer yet keeps the numbers already shown.
    entry.data = result || (live ? entry.data : null);
    core.usages.set(threadId, { data:entry.data, error:"", promise:null });
    return entry.data;
  }).catch(error => {
    if (deletedThreadIds.has(threadId) || usageReads.get(threadId) !== read) return null;
    core.usages.set(threadId, { data:entry.data, error:messageError(error), promise:null });
    return entry.data;
  });
  core.usages.set(threadId, entry);
  return entry.promise;
}

/** A manual compaction needs a saved conversation core can still continue: a real thread with a
 *  session, a chat, act or hub role, a ready connection and an idle thread. A thread whose history
 *  is not open yet is left to core to restore. */
function compactableThread(threadId) {
  const thread = core.threads.find(entry => entry.threadId === threadId);
  if (!thread || deletedThreadIds.has(threadId) || core.localDrafts.has(threadId)) return null;
  if (!thread.sessionRef || !["chat", "act", "hub"].includes(thread.role)) return null;
  if (thread.archived || coreProjectArchived(thread) || thread.shellBusy) return null;
  if (["starting", "running"].includes(thread.status) || core.connection !== "ready") return null;
  if (core.pendingSends.has(threadId) || core.pendingStops.has(threadId) || core.sessionBusy.has(threadId)) return null;
  if (coreShellBusy(threadId)) return null;
  return coreCompacting(threadId) ? null : thread;
}
export function coreCanCompactThread(thread = coreActiveThread.value) {
  return Boolean(compactableThread(thread?.threadId));
}
/** The request only says core accepted the compaction; the outcome arrives as ui/thread/compacted. */
export async function coreCompactThread(threadId = core.selectedId) {
  if (!compactableThread(threadId)) return false;
  core.compactPending.add(threadId);
  core.sessionBusy.add(threadId);
  try {
    await request("ui/thread/compact", { threadId });
    return true;
  } catch {
    core.compactPending.delete(threadId);
    if (core.selectedId === threadId) coreToast(tr('压缩会话失败，请重试。'), "error");
    return false;
  } finally { core.sessionBusy.delete(threadId); }
}

export async function coreStop(onCleared, threadId = core.selectedId) {
  if (!threadId || !threadRunning(coreThread(threadId)) || core.pendingStops.has(threadId) || core.connection !== "ready") return;
  const epoch = coreEpoch;
  const current = () => epoch === coreEpoch && !deletedThreadIds.has(threadId) && !disposed;
  core.pendingStops.add(threadId);
  noteError(threadId);
  try {
    // The core can still be preparing a queued turn. A rejection is restored
    // by the sender. An acceptance can precede the queue/updated event.
    const submission = queueSubmissions.get(threadId);
    if (submission) await submission.catch(() => {});
    if (!current()) return;
    const cleared = await request("ui/queue/clear", { threadId });
    if (!current()) return;
    onCleared?.(cleared);
    await request("ui/turn/abort", { threadId });
  } catch (error) {
    if (current() && coreOnScreen(threadId)) noteError(threadId, messageError(error));
    throw error;
  } finally {
    core.pendingStops.delete(threadId);
  }
}

function normalizeRuntimeModels(models) {
  if (!models || typeof models !== "object") return null;
  return {
    hubModel: models.hubModel || "",
    leadModel: models.leadModel || "",
    workerModel: models.workerModel || "",
    contextWindow: models.contextWindow,
    maxTokens: models.maxTokens,
  };
}

function normalizeProvider(provider) {
  if (!provider || typeof provider !== "object") return null;
  let hostname = "";
  try { hostname = new URL(provider.baseUrl || "").hostname; } catch {}
  const contextWindow = provider.contextWindow || 128000;
  const maxTokens = provider.maxTokens || 8192;
  const catalog = provider.catalog && typeof provider.catalog === "object" ? {
    name: provider.catalog.name || hostname || "自定义 API",
    enabled: provider.catalog.enabled !== false,
    models: (Array.isArray(provider.catalog.models) ? provider.catalog.models : []).filter(model => model?.id).map(model => ({
      id: String(model.id),
      name: model.name || model.id,
      enabled: model.enabled !== false,
      contextWindow: model.contextWindow || contextWindow,
      maxTokens: model.maxTokens || maxTokens,
      vision: model.vision === true,
      ...(model.deployment ? { deployment:model.deployment } : {}),
      ...(model.api ? { api:model.api } : {}),
      reasoning: model.reasoning === true,
      ...(model.reasoningLevels?.length ? { reasoningLevels:model.reasoningLevels } : {}),
      ...(model.reasoningAlways ? { reasoningAlways:true } : {}),
    })),
  } : {
    name: hostname || "自定义 API",
    enabled: true,
    models: [...new Set([provider.hubModel, provider.leadModel, provider.workerModel].filter(Boolean))].map(id => ({
      id, name:id, enabled:true, contextWindow, maxTokens, vision:false, reasoning:false,
    })),
  };
  return {
    id: provider.id == null ? null : String(provider.id),
    revision: provider.revision,
    needsKey: provider.needsKey === true,
    awsIam: provider.awsIam === true,
    deviceLogin: provider.deviceLogin === true,
    baseUrl: provider.baseUrl || "",
    api: provider.api || "openai-completions",
    hubModel: provider.hubModel || "",
    leadModel: provider.leadModel || "",
    workerModel: provider.workerModel || "",
    contextWindow,
    maxTokens,
    hasKey: Boolean(provider.hasKey),
    catalog,
  };
}

function normalizeChatGpt(chatGpt) {
  if (!chatGpt || typeof chatGpt !== "object") return null;
  const statuses = ["connected", "needs-login", "plan-disabled", "unavailable"];
  const accounts = (Array.isArray(chatGpt.accounts) ? chatGpt.accounts : [])
    .filter(account => account?.id != null && account.status !== "signed-out");
  const selected = chatGpt.activeId == null ? null : String(chatGpt.activeId);
  return {
    available: chatGpt.available === true,
    activeId: accounts.some(account => String(account.id) === selected) ? selected : null,
    accounts: accounts.map(account => ({
      id: String(account.id),
      email: account.email || "",
      route: account.route === "codex" ? "codex" : "official",
      catalogSource: account.catalogSource,
      status: statuses.includes(account.status) ? account.status : "unavailable",
      models: (Array.isArray(account.models) ? account.models : []).filter(model => model?.id).map(model => ({
        id:String(model.id), name:model.name || model.id, contextWindow:model.contextWindow,
        reasoningLevels: Array.isArray(model.reasoningLevels) ? model.reasoningLevels : [],
      })),
      hubModel: account.hubModel || "",
      leadModel: account.leadModel || "",
      workerModel: account.workerModel || "",
    })),
  };
}

// The original model-menu controls read the same real provider/id catalog as the role pickers, so
// a visibility switch in the menu applies to the very entry a picker offers. Each account and each
// configured provider stays its own group, so identical model ids under different sources stay
// distinct.
function providerEnabled(provider) {
  const key = String(provider ?? "");
  const account = core.settings.chatGpt?.accounts.find(entry => entry.id === key);
  if (account) return account.status === "connected";
  // A late catalog response must not bring back models of a removed account.
  if (key.startsWith("chatgpt-")) return false;
  const config = core.settings.providers.find(entry => String(entry.id) === key);
  return config ? config.catalog?.enabled !== false : true;
}
// The models a role, a project override or the fallback may pick: every catalog entry of a
// provider that is enabled.
export const coreAgentCatalog = computed(() => core.modelCatalog.filter(model => providerEnabled(model.provider)));
export const coreModelCatalog = coreAgentCatalog;
export function coreModelProviderLabel(id) {
  const key = String(id ?? "");
  const external = coreExternalAgent({ provider: key });
  if (external) return external.name;
  const account = core.settings.chatGpt?.accounts.find(entry => entry.id === key);
  if (account) {
    const label = account.email || account.id || "ChatGPT";
    return account.route === "codex" ? label + " · Codex" : label;
  }
  const provider = core.settings.providers.find(entry => String(entry.id) === key);
  return provider?.catalog?.name || key;
}

// The Agent catalog from ui/model/list. Its provider field is the host's own value and the only
// one ever saved.
function normalizeCatalog(list) {
  return (Array.isArray(list) ? list : [])
    .filter(model => model?.id != null && model?.provider != null)
    .map(model => ({
      provider: String(model.provider),
      id: String(model.id),
      name: model.name || String(model.id),
      ...(model.external && { external: true }), // another agent, only offered as a worker
      ...(typeof model.version === "string" && { version: model.version }), // of that agent's program
      contextWindow: model.contextWindow,
      maxTokens: model.maxTokens,
      thinkingLevels: (Array.isArray(model.thinkingLevels) ? model.thinkingLevels : []).filter(level => typeof level === "string"),
    }));
}

// The catalog follows the configured sources: it is read again whenever a provider or a login
// status changes, and otherwise served from what was already read. The menu that opens it passes
// force to read it again even when nothing in the settings changed.
function catalogSourceSignature() {
  const providers = core.settings.providers.map(entry => [entry.id, entry.baseUrl, entry.catalog?.enabled !== false,
    (entry.catalog?.models || []).map(model => [model.id, model.enabled !== false, model.reasoning, model.reasoningLevels, model.reasoningAlways])]);
  const accounts = (core.settings.chatGpt?.accounts || []).map(account => [account.id, account.status, account.models.map(model => [model.id, model.name, model.contextWindow, model.reasoningLevels])]);
  return JSON.stringify([providers, accounts, listedAgents(), core.settings.chatGpt?.activeId ?? null, core.settings.activeProviderId ?? null]);
}

// The other agents whose models a worker list uses. Asking one starts its program, so the rest are
// only asked where they can be picked (coreLoadExternalAgents).
function listedAgents() {
  const used = coreWorkerModels().map(entry => entry.model.provider);
  return externalAgents.map(agent => agent.id).filter(id => used.includes(id));
}

let catalogRequest = 0;
let catalogSignature = "";
let catalogLoaded = false;
export function coreLoadModelCatalog(force = false) {
  const signature = catalogSourceSignature();
  if (!force && catalogLoaded && signature === catalogSignature) return Promise.resolve(core.modelCatalog);
  const id = ++catalogRequest;
  core.modelCatalogLoading = true;
  const own = request("ui/model/list", { wait: false });
  // The other agents take seconds to answer the first time. Filo's own models do not wait for them.
  const listed = listedAgents();
  if (listed.length) void own.then(() => request("ui/model/list", { wait: listed })).then(list => {
    if (id === catalogRequest) core.modelCatalog = normalizeCatalog(list);
  }).catch(() => {});
  return own.then(list => {
    // A slower earlier read must not replace a newer one. Models of other agents that are already
    // shown stay until they have answered.
    if (id === catalogRequest) {
      const read = normalizeCatalog(list), seen = new Set(read.map(model => model.provider));
      core.modelCatalog = [...read, ...core.modelCatalog.filter(model => model.external && !seen.has(model.provider)
        && ["ready", undefined].includes(core.externalAgents[model.provider]?.status))];
      catalogSignature = signature;
      catalogLoaded = true;
    }
    return core.modelCatalog;
  }).catch(() => core.modelCatalog).finally(() => {
    if (id === catalogRequest) core.modelCatalogLoading = false;
  });
}
/** Asks whether one of the other agents is installed and signed in. `refresh` really asks it again. */
export async function coreCheckExternalAgent(id, refresh = false) {
  if (core.externalAgentsChecking.has(id)) return;
  core.externalAgentsChecking.add(id);
  try {
    const [state] = await request("ui/agent/list", { id, refresh });
    core.externalAgents[id] = state;
    await coreLoadModelCatalog(true);
  } catch (error) { core.externalAgents[id] = { id, status: "failed", models: 0, detail: messageError(error) }; }
  finally { core.externalAgentsChecking.delete(id); }
}
/** All of them, a few at a time because each check starts a program. */
export async function coreLoadExternalAgents(refresh = false) {
  const queue = externalAgents.map(agent => agent.id);
  await Promise.all([1, 2, 3].map(async () => { while (queue.length) await coreCheckExternalAgent(queue.shift(), refresh); }));
}

// The same id under another provider is another model, so a selection is keyed by both.
export const coreModelKey = model => (model ? JSON.stringify([model.provider, model.id]) : "");
export function coreModelRef(key) {
  if (!key) return null;
  try {
    const [provider, id] = JSON.parse(key);
    return provider && id ? { provider: String(provider), id: String(id) } : null;
  } catch { return null; }
}
export function coreCatalogModel(ref) {
  if (!ref?.id) return null;
  return core.modelCatalog.find(model => model.id === String(ref.id) && model.provider === String(ref.provider)) || null;
}
/** The thinking levels the model itself offers, in the order the role settings list them. */
export function coreLevelsFor(model) {
  if (!model) return [];
  const offered = new Set(model.thinkingLevels || []);
  return Object.keys(thinkingLabels).filter(level => offered.has(level));
}
/** The level a saved one comes down to with this model, as the core settles it. A model that is not
 *  in the catalog right now says nothing about it. */
export function coreLevelWith(ref, level) {
  const model = level && coreCatalogModel(ref);
  return model ? nearestLevel(model, level) : level || null;
}

const ROLE_FIELDS = { hub: "hubModel", lead: "leadModel", worker: "workerModel" };
function normalizeModelRef(model) {
  if (!model || typeof model !== "object") return null;
  const provider = model.provider == null ? "" : String(model.provider);
  const id = model.id == null ? "" : String(model.id);
  return provider && id ? { provider, id } : null;
}
function normalizeRolePreference(entry) {
  if (!entry || typeof entry !== "object") return null;
  return { model: normalizeModelRef(entry.model), thinking: typeof entry.thinking === "string" && entry.thinking ? entry.thinking : null };
}
function normalizeWorkers(list) {
  return (Array.isArray(list) ? list : []).map(entry => ({ ...normalizeRolePreference(entry),
    tags: (Array.isArray(entry?.tags) ? entry.tags : []).map(String), note: String(entry?.note ?? "") })).filter(entry => entry.model);
}
function normalizeModelPreferences(preferences) {
  return {
    hub: normalizeRolePreference(preferences?.hub),
    lead: normalizeRolePreference(preferences?.lead),
    worker: normalizeRolePreference(preferences?.worker),
    fallback: normalizeModelRef(preferences?.fallback),
    workers: normalizeWorkers(preferences?.workers),
    // Project overrides are keyed by the registered project id and stored as plain own properties.
    projects: Object.fromEntries(Object.entries(preferences?.projects || {}).map(([projectId, entry]) => [
      projectId,
      { lead: normalizeModelRef(entry?.lead), worker: normalizeModelRef(entry?.worker) },
    ])),
  };
}
function normalizeProviders(providers) {
  const list = Array.isArray(providers) ? providers : providers && typeof providers === "object" ? [providers] : [];
  return list.map(normalizeProvider).filter(Boolean);
}
// The tiers the host has pinned, keyed by the real provider and then the model id, so the same
// id under another source keeps its own window.
function normalizeContextWindows(value) {
  const windows = {};
  if (!value || typeof value !== "object") return windows;
  for (const [provider, models] of Object.entries(value)) {
    if (!models || typeof models !== "object") continue;
    const pinned = Object.entries(models).filter(([, tokens]) => Number.isInteger(tokens) && tokens > 0);
    if (pinned.length) windows[String(provider)] = Object.fromEntries(pinned);
  }
  return windows;
}

// Without a saved role preference the active source's old per-role models still apply. The real
// provider is the active account id or activeProviderId, never the routing id in provider.id, and
// it is never dropped: a model the catalog does not offer right now still shows with its provider.
// A save goes through preview_role_model_save, never the provider form.
function legacyRoleModelRef(role) {
  const field = ROLE_FIELDS[role];
  const account = coreActiveChatGptAccount.value;
  if (account) {
    const id = account[field] || "";
    return id ? { provider: String(account.id), id: String(id) } : null;
  }
  const provider = core.settings.activeProviderId;
  const config = core.settings.providers.find(entry => String(entry.id) === String(provider)) || core.settings.provider;
  const id = config?.[field] || "";
  return provider && id ? { provider: String(provider), id: String(id) } : null;
}

export function coreRolePreference(role) { return core.settings.modelPreferences?.[role] || null; }
export function coreRoleModelRef(role) {
  const preference = coreRolePreference(role);
  return preference ? preference.model : legacyRoleModelRef(role);
}
export function coreRoleModel(role) { return coreCatalogModel(coreRoleModelRef(role)); }
export function coreRoleThinking(role) { return coreLevelWith(coreRoleModelRef(role), coreRolePreference(role)?.thinking); }
/** A full selection for one save: the other field keeps its saved value, and a level the newly
 *  picked model does not offer becomes the nearest one it has. */
export function coreRoleSelection(role, changes = {}) {
  const preference = coreRolePreference(role);
  const model = changes.model !== undefined ? changes.model : preference ? preference.model : legacyRoleModelRef(role);
  const thinking = changes.thinking !== undefined ? changes.thinking : preference?.thinking;
  return { model: model || null, thinking: coreLevelWith(model, thinking) };
}
export function coreProjectModelRef(projectId, role) {
  const projects = core.settings.modelPreferences?.projects;
  const key = String(projectId);
  return projects && Object.hasOwn(projects, key) ? projects[key]?.[role] || null : null;
}
export function coreFallbackModelRef() { return core.settings.modelPreferences?.fallback || null; }

// Role, project and fallback preferences only ever go through the core settings queue, so a
// slower response cannot overwrite a newer one and the saved value is read back from the
// snapshot the save returns. A failure rejects and leaves the last saved state on screen.
export function coreSaveRoleModel(role, selection, projectId) {
  // Settings may close before the host replies. Do not send a first message
  // under the previous model from another composer during that interval.
  const shared = role === "lead" || (role === "hub" && !projectId);
  if (shared) core.selectionSaves[role]++;
  return invokeCoreSettings("preview_role_model_save", {
    role,
    ...(projectId ? { projectId } : {}),
    selection: { model: selection?.model || null, thinking: selection?.thinking || null },
  }).finally(() => { if (shared) core.selectionSaves[role]--; });
}
// The models that may run worker agents, in the user's order: { model, thinking, tags, note }.
export const maxWorkerModels = 8;
/** What a model can be marked as good for: { id, name, when? }. The built-in ones, then each one the
 *  user added to any of them. Such a tag is its own name, and is gone when no model has it. */
export const coreWorkerTags = computed(() => withOwnTags(coreWorkerModels().flatMap(entry => entry.tags)));
const builtInTags = workerTags.map(tag => ({ ...tag, get label() { return tr(tag.name); }, get hint() { return tr(tag.when); } }));
export const withOwnTags = ids => [...builtInTags,
  ...[...new Set(ids)].filter(id => !workerTags.some(tag => tag.id === id)).map(id => ({ id, name: id, label: id }))];
export function coreWorkerModels() { return core.settings.modelPreferences?.workers ?? []; }
/** Saves the whole list. */
export function coreSaveWorkerModels(workers) { return invokeCoreSettings("preview_worker_models_save", { workers }); }
/** How a sub-agent's row names its work. Work done while types were assigned keeps their name. */
export function coreWorkerType(worker) {
  return worker.workName ? tr(worker.workName) : worker.kind === "modify" ? tr('修改') : tr('调研');
}
/** The model that really did it, fallback included. */
export function coreWorkerModel(worker) {
  if (!worker.model) return "";
  const name = coreCatalogModel(worker.model)?.name || worker.model.id;
  return worker.fallback ? tr('{0}（兜底）', name) : name;
}
export function coreSaveFallbackModel(model) {
  return invokeCoreSettings("preview_fallback_model_save", { model: model || null });
}

/** The context window a model is pinned to in the host settings, or null when it follows 自动. */
export function coreSavedContextWindow(ref) {
  const provider = ref?.provider == null ? "" : String(ref.provider);
  const id = ref?.id == null ? "" : String(ref.id);
  const tokens = core.settings.contextWindows?.[provider]?.[id];
  return Number.isInteger(tokens) && tokens > 0 ? tokens : null;
}
/** The real provider and id identify a model, so a saved window never reaches a session running
 *  the same id under another source. */
const sameModelRef = (a, b) => Boolean(a?.id) && Boolean(b?.id) && String(a.id) === String(b.id) &&
  String(a.provider ?? "") === String(b.provider ?? "");
/** A saved window changes what every session running that model reports, so what was read before
 *  the save is dropped and read again for each session that cached it, the one on screen included.
 *  Sessions running another model keep what they read. */
function refreshUsageForModel(ref) {
  for (const threadId of new Set([...core.usages.keys(), ...core.openingIds, core.selectedId])) {
    if (!threadId || deletedThreadIds.has(threadId) || core.localDrafts.has(threadId)) continue;
    const thread = core.threads.find(entry => entry.threadId === threadId);
    if (!thread || !sameModelRef(coreThreadModelRef(thread), ref)) continue;
    core.usages.delete(threadId);
    coreLoadThreadUsage(threadId, true);
  }
}
/** Pin a model's context window, or follow the model again with null. The choice on screen is read
 *  back from the snapshot the save returns, so a failure leaves the previous one. */
export async function coreSaveContextWindow(threadId, model, tokens) {
  const ref = normalizeModelRef(model);
  const entry = ref ? coreCatalogModel(ref) : null;
  if (!entry || !providerEnabled(entry.provider)) {
    if (coreOnScreen(threadId)) coreToast(tr('请从当前启用的供应商中选择模型。'), "error");
    return false;
  }
  try {
    await invokeCoreSettings("preview_context_window_save", { model: ref, tokens: tokens === null ? null : Number(tokens) });
  } catch (error) {
    // A slow answer must not report on the conversation the user moved to meanwhile.
    if (coreOnScreen(threadId)) coreToast(messageError(error), "error");
    return false;
  }
  refreshUsageForModel(ref);
  return true;
}

// One registered project, active or archived, as the settings view lists it.
function normalizeProject(project) {
  return {
    id: project.id,
    name: project.name,
    cwd: project.cwd,
    enabled: project.enabled !== false,
    source: project.source || "",
    added: project.added === true,
    missing: project.missing === true,
    description: typeof project.description === "string" ? project.description : "",
    aliases: Array.isArray(project.aliases) ? project.aliases.filter(alias => typeof alias === "string") : [],
    // Registration time in ms; older projects report their folder's creation time.
    created: Number.isFinite(project.created) ? project.created : 0,
  };
}

let noteRevision = -1;
function updateProjectNoteProgress(progress) {
  if (!Number.isSafeInteger(progress?.revision) || progress.revision <= noteRevision || !Array.isArray(progress.pending)) return;
  noteRevision = progress.revision;
  core.pendingProjectNotes = new Set(progress.pending);
}
export const coreProjectNoteBusy = id => core.pendingProjectNotes.has(id) || core.projectNoteBusy.has(id);

export function applyCoreSettings(result) {
  updateProjectNoteProgress(result?.projectNotes);
  const provider = result?.provider;
  const previous = core.settings;
  core.settings = {
    ...previous,
    // Save responses need not repeat these paths; retain the values from preview_settings_get.
    homeDir: result?.homeDir ?? previous.homeDir ?? "",
    workspaceRoot: Object.hasOwn(result, "workspaceRoot") ? result.workspaceRoot || "" : previous.workspaceRoot,
    workspaceAvailable: result.workspaceAvailable ?? previous.workspaceAvailable,
    pendingProjects: Array.isArray(result.pendingProjects) ? result.pendingProjects : previous.pendingProjects,
    provider: normalizeProvider(provider),
    deviceLogins: Array.isArray(result?.deviceLogins) ? result.deviceLogins : previous.deviceLogins,
    providers: result && Object.hasOwn(result, "providers") ? normalizeProviders(result.providers) : previous.providers,
    // The real configured provider id; provider.id above is only the old interface's routing id.
    activeProviderId: result && Object.hasOwn(result, "activeProviderId")
      ? (result.activeProviderId == null ? null : String(result.activeProviderId))
      : previous.activeProviderId,
    modelPreferences: result && Object.hasOwn(result, "modelPreferences") ? normalizeModelPreferences(result.modelPreferences) : previous.modelPreferences,
    contextWindows: result && Object.hasOwn(result, "contextWindows") ? normalizeContextWindows(result.contextWindows) : previous.contextWindows,
    runtimeModels: result && Object.hasOwn(result, "runtimeModels") ? normalizeRuntimeModels(result.runtimeModels) : previous.runtimeModels,
    chatGpt: result && Object.hasOwn(result, "chatGpt") ? normalizeChatGpt(result.chatGpt) : previous.chatGpt,
    projects: Array.isArray(result?.projects) ? result.projects.map(normalizeProject) : previous.projects,
    // The archived registrations are part of the same snapshot; one that does not carry them
    // keeps what was last read.
    archivedProjects: Array.isArray(result?.archivedProjects) ? result.archivedProjects.map(normalizeProject) : previous.archivedProjects,
    modelReady: Boolean(result?.modelReady),
    dispatchReady: Boolean(result?.dispatchReady),
    approvalMode: ["ask", "plan", "edits", "full"].includes(result?.approvalMode) ? result.approvalMode : previous.approvalMode,
    workerLimit: Number.isInteger(result?.workerLimit) && result.workerLimit >= 1 && result.workerLimit <= 6 ? result.workerLimit : previous.workerLimit,
    hubDispatch: ["confirm", "auto"].includes(result?.hubDispatch) ? result.hubDispatch : previous.hubDispatch,
    configurationIssue: result?.configurationIssue || "",
  };
  if (previous.chatGpt && result && Object.hasOwn(result, "chatGpt")) {
    const removed = new Set(previous.chatGpt.accounts.map(account => account.id));
    for (const account of core.settings.chatGpt?.accounts || []) removed.delete(account.id);
    if (removed.size) {
      core.modelCatalog = core.modelCatalog.filter(model => !removed.has(model.provider));
      if (removed.has(core.chatGptPlanConfirmation?.accountId)) core.chatGptPlanConfirmation = null;
      const attempt = core.chatGptLoginAttempt;
      if (removed.has(attempt?.signedInAccountId) || removed.has(attempt?.accountId)) {
        core.chatGptLoginAttempt = null;
        core.chatGptNotice = "";
        core.chatGptLoginError = "";
      }
    }
  }
  core.settingsLoaded = true;
  core.settingsError = "";
  coreLoadModelCatalog();
}

// Public settings responses are snapshots. Serialize reads and mutations so a slower, older
// response cannot overwrite a newer account selection or role-model save.
let settingsQueue = Promise.resolve();
let settingsLoadPromise = null;
let chatGptLoginPromise = null;
function queueSettings(operation) {
  const result = settingsQueue.then(operation, operation);
  settingsQueue = result.catch(() => {});
  return result;
}
function invokeCoreSettings(command, args = {}) {
  return queueSettings(async () => {
    const result = await invoke(command, args);
    if (result != null) applyCoreSettings(result);
    return result;
  });
}

export function coreLoadSettings() {
  if (settingsLoadPromise) return settingsLoadPromise;
  core.settingsLoading = true;
  settingsLoadPromise = queueSettings(async () => {
    try { applyCoreSettings(await invoke("preview_settings_get")); }
    catch (error) { core.settingsError = messageError(error); }
    finally { core.settingsLoading = false; }
  }).finally(() => { settingsLoadPromise = null; });
  return settingsLoadPromise;
}

// Computer Use belongs to the desktop host rather than the core session protocol. Keep only
// its app_info fields in preview state so the existing settings and monitor UI can be shared.
export async function coreLoadComputerUse() {
  try {
    const info = await invoke("app_info");
    core.settings = {
      ...core.settings,
      computerUseEnabled: info.computerUseEnabled === true,
      computerUseError: info.computerUseError,
      computerUseProvider: info.computerUseProvider,
      computerUseScreenOwner: info.computerUseScreenOwner,
      computerUseAdhoc: info.computerUseAdhoc === true,
    };
  } catch (error) {
    core.settings = {
      ...core.settings,
      computerUseEnabled: false,
      computerUseError: messageError(error),
      computerUseProvider: null,
      computerUseScreenOwner: null,
      computerUseAdhoc: false,
    };
  }
}

/** What a built-in service offers now, straight from the web. Saves nothing. */
export const coreOnlineModels = service => invoke("preview_provider_models", { service });

export async function coreSaveProvider(config, apiKey = "") {
  const payload = { ...config };
  if (apiKey) payload.apiKey = apiKey;
  const saved = await invokeCoreSettings("preview_provider_save", { config: payload });
  void syncThinkingLevels();
  return saved;
}

/** Gives the models of the saved built-in services the thinking levels their service has now. The
 *  rest of the list waits for the user. Offline the saved levels stay, until the next start. */
async function syncThinkingLevels() {
  const read = provider => ({ provider, service: serviceOf(provider) });
  const known = core.settings.providers.map(read).filter(({ service }) => hasOnlineModels(service));
  await Promise.all(known.map(async ({ provider: { id }, service }) => {
    try {
      const online = await coreOnlineModels(service);
      const provider = core.settings.providers.find(entry => entry.id === id);
      if (disposed || !provider || serviceOf(provider) !== service) return;
      const models = outdatedLevels({ service, models: provider.catalog.models }, online);
      if (models.length) await invokeCoreSettings("preview_provider_levels", { id, models });
    } catch {}
  }));
}

export function coreAuthorizeProvider(config, attempt) {
  return queueSettings(async () => {
    if (attempt.cancelled) throw new Error(tr('授权已取消。'));
    attempt.started = true;
    const onCode = new Channel();
    onCode.onmessage = notice => {
      if (!attempt.cancelled && typeof notice?.userCode === "string" && typeof notice?.host === "string") {
        attempt.code = { userCode:notice.userCode, host:notice.host };
      }
    };
    const result = await invoke("preview_provider_login", { config, attemptId:attempt.id, onCode })
      .finally(() => { attempt.code = null; onCode.onmessage = () => {}; });
    if (!result?.savedProviderId || !result.providers?.some(p => p.id === result.savedProviderId)) {
      throw new Error(tr('未收到完整的供应商保存结果，请刷新后确认。'));
    }
    applyCoreSettings(result);
    return result;
  });
}
export async function coreCancelProviderLogin(attempt) {
  if (attempt.cancelled) return;
  attempt.cancelled = true;
  if (attempt.started) {
    try { await invoke("preview_provider_cancel", { attemptId:attempt.id }); }
    catch (error) { attempt.cancelled = false; throw error; }
  }
}

export function coreRemoveProvider(id, expectedRevision) {
  return invokeCoreSettings("preview_provider_remove", { id, expectedRevision });
}

export function coreSignOutProvider(id, expectedRevision) {
  return queueSettings(async () => {
    const result = await invoke("preview_provider_sign_out", { id, expectedRevision });
    const row = result?.providers?.find(p => p.id === id);
    if (!row || row.revision !== expectedRevision + 1 || row.hasKey !== false ||
        !row.needsKey || row.catalog?.enabled !== false) {
      throw new Error(tr('未收到完整的供应商保存结果，请刷新后确认。'));
    }
    applyCoreSettings(result);
    return result;
  });
}

export function coreSelectProvider(id) {
  return invokeCoreSettings("preview_provider_select", { id });
}

export function coreTestProviderModel(id, modelId) {
  return invoke("preview_provider_test_model", { id, modelId });
}

export async function coreSavePreferences(changes) {
  const payload = {};
  for (const field of ["approvalMode", "workerLimit", "hubDispatch"]) {
    if (Object.hasOwn(changes, field) && changes[field] !== undefined) payload[field] = changes[field];
  }
  return invokeCoreSettings("preview_preferences_save", payload);
}

// External projects also need availability checks when no workspace root is selected.
const hasWorkspaceFolders = () => core.settings.workspaceRoot || core.settings.projects.some(p => p.added);
let workspaceRefresh;
export function coreRefreshWorkspace() {
  if (!hasCoreBridge || !hasWorkspaceFolders() || core.settingsLoading ||
      core.workspaceAction || workspaceRefresh) return;
  workspaceRefresh = invokeCoreSettings("preview_settings_get")
    .catch(() => {}).finally(() => { workspaceRefresh = null; });
}

async function changeWorkspace(command, args = {}) {
  if (core.workspaceAction) return;
  core.workspaceAction = { command, ...args };
  try { return await invokeCoreSettings(command, args); }
  finally { core.workspaceAction = null; }
}
export const coreChooseWorkspace = () => changeWorkspace("preview_workspace_choose");
export const coreAddProject = () => changeWorkspace("preview_project_pick");
export const coreApplyProjects = (paths, action) =>
  changeWorkspace("preview_workspace_projects_apply", { paths, action });
export const coreSaveProjectNote = (id, fields) => invokeCoreSettings("preview_project_notes_save", { id, ...fields });
export const coreReadProjectContext = id => invoke("preview_project_context_get", { id });
export const coreSaveProjectContext = (id, text, revision) => invoke("preview_project_context_save", { id, text, revision });

async function refreshProjectNotes(ids) {
  // Generation may outlive an edit or a workspace change. Read the latest snapshot in queue order.
  await invokeCoreSettings("preview_settings_get");
  const saved = new Set(ids);
  const projects = core.settings.projects.filter(entry => saved.has(entry.id) && entry.source === "generated");
  if (projects.length === 1) {
    coreToast(tr('已写好 {0} 的项目说明，可在「设置 → 工作区与项目」修改', projects[0].name));
  } else if (projects.length) {
    coreToast(tr('已为 {0} 个项目写好说明，可在「设置 → 工作区与项目」修改', projects.length));
  }
}
export async function coreRegenerateNote({ id, name }) {
  if (coreProjectNoteBusy(id)) return;
  core.projectNoteBusy.add(id);
  try {
    // Wait for earlier field saves, then let manual edits proceed while the model is running.
    await settingsQueue;
    const result = await invoke("preview_project_notes_regenerate", { id });
    if (result.status === "saved") await refreshProjectNotes([id]);
    else if (result.status === "empty") coreToast(tr('{0} 是空文件夹，也没有对话可以参考', name), "warning");
    else if (result.status === "insufficient") coreToast(tr('{0} 的文件和会话信息不足，可以手动填写说明。', name), "warning");
    else if (result.status === "busy") coreToast(tr('正在为 {0} 生成说明。', name));
    else if (result.status === "kept") coreToast(tr('{0} 已有变动，保留了当前说明。', name));
    else coreToast(tr('模型返回的内容无法用作 {0} 的项目说明。', name), "error");
  } catch (error) { coreToast(messageError(error), "error"); }
  finally { core.projectNoteBusy.delete(id); }
}

export const coreRemoveProject = id => changeWorkspace("preview_project_remove", { id });
export const coreClearMissingProjects = ids => changeWorkspace("preview_projects_clear_missing", { ids });

export function coreSetProjectEnabled(id, enabled) {
  return invokeCoreSettings("preview_project_enabled", { id, enabled });
}

export function coreDismissChatGptPlanConfirmation() {
  preferences.chatGptPlanConfirmed = true;
  core.chatGptPlanConfirmation = null;
}
function chatGptCatalogReady(account) {
  const runtime = core.settings.runtimeModels;
  return account?.status === "connected" && account.models.length > 0 &&
    ["hubModel", "leadModel", "workerModel"].every(field => runtime?.[field] && account.models.some(model => model.id === runtime[field]));
}

export function coreChatGptLogin(accountId = null, route = "official") {
  if (chatGptLoginPromise) return chatGptLoginPromise;
  const firstLogin = !accountId || !core.settings.chatGpt?.accounts.some(account => account.id === accountId && account.status === "connected");
  const attemptId = crypto.randomUUID();
  if (accountId) route = core.settings.chatGpt?.accounts.find(account => account.id === accountId)?.route || "official";
  const attempt = { attemptId, accountId, route, started:false, cancelling:false, cancelRequested:false };
  core.chatGptLoginAttempt = null;
  core.chatGptLogin = attempt;
  core.chatGptLoginError = "";
  core.chatGptNotice = "";
  chatGptLoginPromise = queueSettings(async () => {
    // A cancel can arrive while an earlier settings read is still finishing. In that case
    // there is no host login to cancel yet; skip it when this queued operation starts.
    if (attempt.cancelRequested) throw new Error(tr('授权已取消。'));
    attempt.started = true;
    const result = await invoke("preview_chatgpt_login", { accountId, attemptId, route });
    applyCoreSettings(result);
    return result;
  }).then(result => {
    const signedInAccountId = result?.signedInAccountId == null ? null : String(result.signedInAccountId);
    Object.assign(attempt, { status:"completed", signedInAccountId });
    core.chatGptLoginAttempt = attempt;
    const account = signedInAccountId
      ? core.settings.chatGpt?.accounts.find(entry => entry.id === signedInAccountId)
      : coreActiveChatGptAccount.value;
    if (result?.notice) core.chatGptNotice = result.notice;
    else if (firstLogin && chatGptCatalogReady(account) && !preferences.chatGptPlanConfirmed && !core.chatGptPlanConfirmation) {
      core.chatGptPlanConfirmation = { accountId:account.id };
    }
    return result;
  }).catch(error => {
    core.chatGptLoginError = attempt.cancelRequested ? tr('授权已取消。') : messageError(error);
    Object.assign(attempt, { status:"failed", signedInAccountId:null });
    core.chatGptLoginAttempt = attempt;
    throw error;
  }).finally(() => {
    if (core.chatGptLogin?.attemptId === attemptId) core.chatGptLogin = null;
    chatGptLoginPromise = null;
  });
  return chatGptLoginPromise;
}

export async function coreChatGptCancel(attemptId) {
  const attempt = core.chatGptLogin;
  if (!attempt || attempt.attemptId !== attemptId || attempt.cancelRequested) return;
  attempt.cancelling = true;
  attempt.cancelRequested = true;
  try { if (attempt.started) await invoke("preview_chatgpt_cancel", { attemptId }); }
  catch (error) { attempt.cancelRequested = false; throw error; }
  finally { attempt.cancelling = false; }
  // The login command owns the waiting state and clears it when its invoke settles.
}

export async function coreChatGptSelect(accountId) {
  return invokeCoreSettings("preview_chatgpt_select", { accountId });
}

export async function coreChatGptSignOut(accountId) {
  const result = await invokeCoreSettings("preview_chatgpt_sign_out", { accountId });
  coreToast(result?.notice || tr('已退出 ChatGPT 账号'), result?.notice ? "warning" : "info");
  return result;
}

export async function coreChatGptRefresh(accountId) {
  return invokeCoreSettings("preview_chatgpt_refresh", { accountId });
}

export function coreChatGptRolesSave(accountId, models) {
  return queueSettings(async () => {
    const account = core.settings.chatGpt?.accounts.find(entry => entry.id === accountId && entry.status === "connected");
    if (!account) throw new Error(tr('此账号需要重新授权。'));
    const payload = { hubModel:models.hubModel, leadModel:models.leadModel, workerModel:models.workerModel };
    if (Object.values(payload).some(id => !account.models.some(model => model.id === id))) {
      throw new Error(tr('请选择此账号模型目录中的模型。'));
    }
    const result = await invoke("preview_chatgpt_roles_save", { accountId, models:payload });
    applyCoreSettings(result);
    return result;
  });
}

function removeRequest(id) {
  const key = String(id);
  noteRequestEvent(id);
  core.requests = core.requests.filter(request => String(request.id) !== key);
  core.pendingPermissionAnswers.delete(key);
  core.pendingQuestionAnswers.delete(key);
  requestActions.delete(key);
}

export async function coreConfirmRequirement(requestEntry, edits = {}) {
  const key = String(requestEntry.id);
  if (core.pendingRequirementRequests.has(key)) return;
  const requirement = String(edits.requirement ?? requestEntry.draft?.requirement ?? "").trim();
  if (!requirement) throw new Error("需求为空，无法派发。");
  const followUp = ["follow_up_requirement","steer_requirement"].includes(requestEntry.params?.name);
  const create = !followUp && requestEntry.draft?.newProject && edits.newProject;
  const projectId = edits.projectId ?? requestEntry.draft?.project?.id;
  const targetProject = core.settings.projects.find(project => project.id === projectId);
  if (!followUp && !create && !coreProjectUsable(targetProject)) throw new Error(tr('此项目已停用，请选择其他项目。'));
  core.pendingRequirementRequests.add(key);
  requestActions.set(key, "confirm");
  core.errorText = "";
  try {
    // Follow-ups inherit project and concurrency from the original requirement. "As new" only
    // hands the edited text back to core, which may propose a fresh requirement card later.
    const params = followUp
      ? { requestId:requestEntry.id, requirement, ...(edits.asNew ? { asNew:true } : {}) }
      : { requestId:requestEntry.id, requirement, projectId, workerLimit:edits.workerLimit };
    const pins = edits.pins;
    if (pins && !edits.asNew) Object.assign(params, pins);
    const eventVersion = eventSerial;
    const result = create ? await queueSettings(async () => {
      const created = await invoke("preview_requirement_create", {
        requestId: requestEntry.id, name: create.name, description: create.description,
        requirement, workerLimit: edits.workerLimit, pins,
      });
      applyCoreSettings(created.settings);
      return created.requirement;
    }) : await request("ui/requirement/start", params);
    // An event for the same round wins over this RPC result; a result with more followUps is a
    // newer round and may fill in its row. In particular, a finished result must not undo running.
    if (result?.id != null) {
      const existing = core.requirements.find(entry => String(entry.id) === String(result.id));
      const oldRounds = Array.isArray(existing?.followUps) ? existing.followUps.length : 0;
      const newRounds = Array.isArray(result.followUps) ? result.followUps.length : 0;
      const eventArrived = (requirementVersions.get(String(result.id)) || 0) > eventVersion;
      if (!eventArrived || newRounds > oldRounds) {
        noteRequirementEvent(result.id);
        upsertRequirement(result);
      }
    }
    removeRequest(requestEntry.id);
    core.noticeText = "需求已确认";
  } catch (error) {
    requestActions.delete(key);
    core.errorText = messageError(error);
    // A directory can be registered even when dispatch failed. Keep the card for "use existing".
    if (create) await invokeCoreSettings("preview_settings_get").catch(() => {});
    throw error;
  } finally { core.pendingRequirementRequests.delete(key); }
}

export async function coreDismissRequirement(requestEntry) {
  const key = String(requestEntry.id);
  if (core.pendingRequirementRequests.has(key)) return;
  core.pendingRequirementRequests.add(key);
  requestActions.set(key, "dismiss");
  core.errorText = "";
  try {
    await request("ui/requirement/dismiss", { requestId: requestEntry.id });
    removeRequest(requestEntry.id);
    core.noticeText = "需求已撤回";
  } catch (error) {
    requestActions.delete(key);
    core.errorText = messageError(error);
    throw error;
  } finally { core.pendingRequirementRequests.delete(key); }
}

export async function coreAnswerPermission(requestEntry, decision, remember = false) {
  const key = String(requestEntry.id);
  if (core.pendingPermissionAnswers.has(key) || (requestEntry.waiting && requestEntry.waiting !== "answer")) return;
  core.pendingPermissionAnswers.add(key);
  core.errorText = "";
  try {
    await request("ui/request/answer", {
      id: requestEntry.id,
      result: decision === "allow"
        ? { decision: "allow", ...(remember === true ? { remember: true } : {}) }
        : { decision: "deny", reason: "用户拒绝了该工具操作。" },
    });
    // Keep the record and local pending guard until core reports updated/removed. Approval can
    // transition to file-lock/command-limit instead of disappearing immediately.
  } catch (error) {
    core.pendingPermissionAnswers.delete(key);
    core.errorText = messageError(error);
    throw error;
  }
}

export async function coreAnswerQuestion(requestEntry, result) {
  const key = String(requestEntry.id);
  if (core.pendingQuestionAnswers.has(key)) return;
  core.pendingQuestionAnswers.add(key);
  try {
    // Core answers with null; the card for this request comes off right away so a missed
    // ui/request/removed cannot leave it locked forever, and that event then only repeats it.
    await request("ui/request/answer", { id: requestEntry.id, result });
    removeRequest(requestEntry.id);
  } catch (error) {
    // A failure keeps the card and whatever the user typed, ready to send again.
    core.pendingQuestionAnswers.delete(key);
    throw error;
  }
}

// Core finds the requirement (from the report, when one is quoted) and answers with its updated record. The words
// are filed in the hub too, but a busy hub takes them only once it is idle.
async function replyToReport(params, hubBusy) {
  const eventVersion = eventSerial;
  const result = await request("ui/requirement/reply", params);
  if (result?.id != null && (requirementVersions.get(String(result.id)) || 0) <= eventVersion) {
    noteRequirementEvent(result.id);
    upsertRequirement(result);
  }
  if (hubBusy) coreToast(tr('已送到项目主控，中控空闲后记入对话。'));
}

// A suggestion starts real work on one click, so the click can be taken back before it is sent.
const SUGGESTION_DELAY = 5000;
export function coreToggleSuggestion(threadId, itemId, suggestion) {
  const key = itemId + ":" + suggestion;
  if (core.delayedSuggestions.has(key)) {
    clearTimeout(core.delayedSuggestions.get(key));
    core.delayedSuggestions.delete(key);
  } else if (!core.pendingSuggestions.has(key)) {
    core.delayedSuggestions.set(key, setTimeout(() => {
      core.delayedSuggestions.delete(key);
      adoptSuggestion(threadId, itemId, suggestion, key);
    }, SUGGESTION_DELAY));
  }
}

async function adoptSuggestion(threadId, itemId, suggestion, key) {
  core.pendingSuggestions.add(key);
  try {
    // The user may have moved to another conversation meanwhile.
    const running = ["starting", "running"].includes(core.threads.find(thread => thread.threadId === threadId)?.status);
    if (!running) await openWritableThread(threadId);
    await replyToReport({ threadId, itemId, suggestion }, running);
  } catch (error) {
    coreToast(messageError(error), "error");
  } finally { core.pendingSuggestions.delete(key); }
}

export async function coreRetryRequirement(requirementId) {
  const key = String(requirementId);
  if (core.pendingRequirementRetries.has(key)) return;
  core.pendingRequirementRetries.add(key);
  try {
    const eventVersion = eventSerial;
    const result = await request("ui/requirement/retry", { requirementId });
    if (result?.id != null && (requirementVersions.get(String(result.id)) || 0) <= eventVersion) {
      noteRequirementEvent(result.id);
      upsertRequirement(result);
    }
  } catch (error) {
    coreToast(messageError(error), "error");
  } finally { core.pendingRequirementRetries.delete(key); }
}

export async function coreStopRequirement(requirementId) {
  const key = String(requirementId);
  if (core.pendingRequirementStops.has(key)) return;
  core.pendingRequirementStops.add(key);
  core.errorText = "";
  try {
    await request("ui/requirement/stop", { requirementId });
    core.noticeText = "停止需求请求已提交";
  } catch (error) {
    core.errorText = messageError(error);
    throw error;
  } finally { core.pendingRequirementStops.delete(key); }
}

export function coreRequestThreadName(request) {
  const threadId = request.draft?.hubThreadId ?? request.params?.threadId;
  return core.threads.find(thread => thread.threadId === threadId)?.name || threadId || "未知线程";
}

/** A thread a requirement names may not be in the list yet. */
/** Fills in what a card knows about a conversation. One core has not listed yet is not made up. */
export function noteRelatedThread(threadId, role = "", requirementId = null) {
  const existing = core.threads.find(thread => thread.threadId === threadId);
  if (existing && (!existing.role || existing.requirementId == null)) {
    upsertThread({ ...existing, role: existing.role || role, requirementId: existing.requirementId ?? requirementId });
  }
}

function managedThread(threadId) {
  const thread = core.threads.find(entry => entry.threadId === threadId);
  return thread?.sessionRef && !deletedThreadIds.has(threadId) ? thread : null;
}

function beginSessionOperation(threadId) {
  const thread = managedThread(threadId);
  if (!thread || core.sessionBusy.has(threadId)) return null;
  core.sessionBusy.add(threadId);
  return thread;
}

function sessionOperationFailed(error) {
  coreToast(messageError(error), "error");
  return false;
}

function applyManagedThreadResult(threadId, result) {
  if (deletedThreadIds.has(threadId)) return;
  const summary = result?.thread || result;
  if (!summary?.threadId) return;
  noteThreadEvent(threadId);
  upsertThread(summary);
}

function removeThreadState(threadId) {
  if (!threadId || deletedThreadIds.has(threadId)) return;
  const wasSelected = core.selectedId === threadId;
  deletedThreadIds.add(threadId);
  core.activityRevision++;
  noteThreadEvent(threadId);
  openGenerations.set(threadId, (openGenerations.get(threadId) || 0) + 1);
  openPromises.delete(threadId);
  openEpochs.delete(threadId);
  stores.delete(threadId);
  core.queues.delete(threadId);
  core.interruptedQueues.delete(threadId);
  fileSummaries.delete(threadId);
  core.threads = core.threads.filter(thread => thread.threadId !== threadId);
  core.localDrafts.delete(threadId);
  core.usages.delete(threadId);
  core.turnErrors.delete(threadId);
  core.handoffErrors.delete(threadId);
  core.quotes.delete(threadId);
  retrying.delete(threadId);
  core.openingIds.delete(threadId);
  core.pendingSends.delete(threadId);
  core.pendingStops.delete(threadId);
  core.needsResume.delete(threadId);
  core.sessionBusy.delete(threadId);
  core.compactPending.delete(threadId);
  clearShellState(threadId);
  core.pendingShellRuns.delete(threadId);
  for (const entry of core.requests) {
    if (entry.params?.threadId !== threadId && entry.draft?.hubThreadId !== threadId) continue;
    const key = String(entry.id);
    noteRequestEvent(entry.id);
    core.pendingPermissionAnswers.delete(key);
    core.pendingQuestionAnswers.delete(key);
    requestActions.delete(key);
  }
  core.requests = core.requests.filter(entry => entry.params?.threadId !== threadId && entry.draft?.hubThreadId !== threadId);
  if (wasSelected) coreNewDraft("hub");
}

export async function coreRenameSession(threadId, name) {
  name = String(name ?? "").trim();
  const length = [...name].length;
  if (!length || length > 120 || !managedThread(threadId) || core.sessionBusy.has(threadId)) return false;
  const thread = core.threads.find(entry => entry.threadId === threadId);
  if (["starting", "running"].includes(thread.status) || core.openingIds.has(threadId)) return false;
  if (name === thread.name) return true;
  if (!beginSessionOperation(threadId)) return false;
  try {
    const result = await request("ui/session/rename", { threadId, name });
    if (deletedThreadIds.has(threadId)) return false;
    applyManagedThreadResult(threadId, result);
    return true;
  } catch (error) { return sessionOperationFailed(error); }
  finally { core.sessionBusy.delete(threadId); }
}

export async function coreArchiveSession(threadId, archived) {
  if (typeof archived !== "boolean" || !beginSessionOperation(threadId)) return false;
  try {
    const result = await request("ui/session/archive", { threadId, archived });
    if (deletedThreadIds.has(threadId)) return false;
    applyManagedThreadResult(threadId, result);
    if (archived && core.selectedId === threadId && coreActiveThread.value?.archived) {
      coreNewDraft("hub");
    }
    return true;
  } catch (error) { return sessionOperationFailed(error); }
  finally { core.sessionBusy.delete(threadId); }
}

export async function coreDeleteSession(threadId) {
  const thread = managedThread(threadId);
  if (!thread || core.sessionBusy.has(threadId) || ["starting", "running"].includes(thread.status) || core.openingIds.has(threadId)) return false;
  if (!beginSessionOperation(threadId)) return false;
  try {
    await request("ui/session/delete", { threadId });
    removeThreadState(threadId);
    coreToast(tr('会话已移到废纸篓'));
    return true;
  } catch (error) { return sessionOperationFailed(error); }
  finally { core.sessionBusy.delete(threadId); }
}

/** Archive or restore a whole registered project. The host answers with the latest settings
 *  snapshot, applied through the shared queue, and reports every thread of that project by its own
 *  update event; nothing on screen is moved from this receipt. */
export async function coreArchiveProject(projectId, archived) {
  if (projectId == null || typeof archived !== "boolean") return false;
  const key = String(projectId);
  if (core.projectArchiveBusy.has(key)) return false;
  core.projectArchiveBusy.add(key);
  try {
    await invokeCoreSettings("preview_project_archive", { id: projectId, archived });
    coreToast(archived ? tr('已归档') : tr('已恢复'));
    return true;
  } catch (error) {
    coreToast(messageError(error), "error");
    return false;
  } finally { core.projectArchiveBusy.delete(key); }
}

/** Delete what the archive page confirmed: whole registrations by their exact project id and
 *  single archived sessions by their thread id. The host decides the scope and moves the logs
 *  itself; each removed thread leaves through its own ui/thread/removed event. */
export async function coreDeleteArchived(projectIds, threadIds) {
  const count = projectIds.length + threadIds.length;
  if (!count) return false;
  let failure = null, receipt = null, unreadable = false;
  try {
    await queueSettings(async () => {
      let result;
      try { result = await invoke("preview_archive_delete", { projectIds, threadIds }); }
      catch (error) { failure = error; return; }
      receipt = result;
      // The records are already moved at this point, so a receipt that cannot be applied is read
      // again below instead of being reported as a failed deletion.
      try { if (result?.settings != null) applyCoreSettings(result.settings); }
      catch { unreadable = true; }
    });
  } catch (error) { failure ??= error; }
  if (failure) {
    coreToast(messageError(failure), "error");
    // The batch may still have moved some records, so what is on screen is read back from the
    // host instead of being guessed from the request that failed.
    await coreResync();
    return false;
  }
  if (unreadable) await coreLoadSettings();
  // The receipt says what the host really did: an empty project registration may be removed
  // without moving a single session log.
  const moved = Number(receipt?.deleted) || 0;
  const removed = Number(receipt?.projectsRemoved) || 0;
  if (moved > 0) coreToast(moved > 1 ? tr('已删除 {0} 项，会话记录已移到废纸篓', moved) : tr('已删除，会话记录已移到废纸篓'));
  else if (removed > 0) coreToast(tr('已删除'));
  else await coreResync();
  return true;
}

/** Read the settings snapshot and the thread list again. */
export function coreResync() {
  return Promise.all([coreLoadSettings(), subscribeCore()]).then(() => {}, () => {});
}

export async function coreReconnect() {
  if (core.connection !== "error") return;
  core.connection = "connecting";
  core.errorText = "";
  if (bootPromise && (!unlisten || !unlistenNotes || !unlistenHidden || !unlistenCatalog)) {
    // A failed listener registration must be retried before the snapshot.
    disposeCore();
    await bootCore().catch(() => {});
  } else {
    await Promise.all([coreResync(), coreLoadModelCatalog(true)]);
  }
  if (!disposed && core.connection === "ready") coreToast(tr('核心连接已恢复'));
}

export async function coreExportSession(threadId, format) {
  if (format === "md") format = "markdown";
  if (!["html", "markdown"].includes(format) || !beginSessionOperation(threadId)) return false;
  try {
    const saved = await invoke("preview_session_export", { threadId, format, locale: locale.value });
    if (!saved) return false;
    coreToast(tr('已导出到 {0}', saved));
    return true;
  } catch (error) { return sessionOperationFailed(error); }
  finally { core.sessionBusy.delete(threadId); }
}

export function coreReload() { location.reload(); }

// ---------- message actions ----------
// Fork, edit, retry and handoff write to the conversation the message came from. Everything they
// need is captured when the action is asked for, so the user may read another conversation while
// the request is out: a late answer then leaves that conversation's input, focus, mode, error and
// notice alone and only records what it created.

const MESSAGE_ROLES = ["chat", "act", "hub"];
// threadId → the item id a retry was asked for, until the thread reports its next activity.
const retrying = new Map();

/** A thread a message action may write to: saved and continuable, its own chat, act or hub role,
 *  and not archived. A background lead or worker thread and an archived project or session are
 *  read-only, so their history can still be copied. */
function writableThread(threadId) {
  if (!threadId || deletedThreadIds.has(threadId) || core.localDrafts.has(threadId)) return null;
  const thread = core.threads.find(entry => entry.threadId === threadId);
  if (!thread?.sessionRef || !MESSAGE_ROLES.includes(thread.role)) return null;
  return thread.archived || coreProjectArchived(thread) ? null : thread;
}

/** ... and nothing else is going on in it: a running turn, a manual compaction, a busy shell, a
 *  start or stop in flight, another message action, or a thread the host is still opening. */
function idleThread(thread) {
  if (!thread) return false;
  const threadId = thread.threadId;
  if (thread.shellBusy || thread.opening) return false;
  if (["starting", "running"].includes(thread.status) || core.connection !== "ready") return false;
  if (core.pendingSends.has(threadId) || core.pendingStops.has(threadId) || core.openingIds.has(threadId)) return false;
  return !core.sessionBusy.has(threadId) && !coreCompacting(threadId) && !coreShellBusy(threadId);
}

/** Whether the actions of a thread's messages may be offered at all. */
export function coreThreadWritable(threadId = core.selectedId) { return Boolean(writableThread(threadId)); }
/** Whether they are paused right now; they stay on screen, disabled. */
export function coreThreadMessageLocked(threadId = core.selectedId) { return !idleThread(writableThread(threadId)); }
export function coreRetryPending(threadId, itemId) {
  return Boolean(threadId) && retrying.get(threadId) === String(itemId);
}

/** The source of an action, read from the message itself at the moment it is asked for. The
 *  session stays busy for the whole request, so a second click cannot submit again and no other
 *  write reaches it meanwhile. */
function beginMessageAction(message) {
  const threadId = message?.threadId;
  const itemId = message?.itemId == null ? "" : String(message.itemId);
  const thread = itemId ? writableThread(threadId) : null;
  if (!thread || !idleThread(thread)) return null;
  core.sessionBusy.add(threadId);
  return { threadId, itemId, thread };
}

function branchName(thread) {
  const base = (thread?.name || tr('对话')).replace(/^(?:分支|Branch) · /, "");
  return tr('分支 · {0}', [...base].slice(0, 60).join(""));
}

function threadCwd(thread) {
  return thread?.cwd || core.settings.projects.find(project => project.id === thread?.projectId)?.cwd || "";
}

/** A created thread enters through the ordinary event and snapshot merge. The receipt is what core
 *  saw when it answered: once the target is already known — a snapshot or a live event brought it
 *  in while the answer was on its way — that real state wins and the receipt only fills what is
 *  still missing, so a conversation that is already running or finished is never set back. */
function applyNewThread(threadId, result, role) {
  const summary = result?.thread || {};
  const receipt = {
    ...summary,
    threadId,
    role: summary.role || role,
    sessionRef: result?.sessionRef ?? summary.sessionRef,
    model: summary.model ?? result?.model,
    thinking: summary.thinking ?? result?.thinking,
    status: summary.status ?? "idle",
  };
  const existing = core.threads.find(entry => entry.threadId === threadId);
  if (!existing) {
    // The receipt is the first data for this thread, so it has to outlive an older subscribe answer.
    noteThreadEvent(threadId);
    upsertThread(receipt);
  } else {
    const missing = {};
    for (const [key, value] of Object.entries(receipt)) {
      if (value === undefined || existing[key] !== undefined) continue;
      missing[key] = value;
    }
    if (Object.keys(missing).length) upsertThread({ ...existing, ...missing });
  }
  return core.threads.find(entry => entry.threadId === threadId) || null;
}

/** Entering a created thread is the user's own move, so it only happens while they are still on
 *  the conversation they acted from. */
function enterThread(threadId, sourceThreadId) {
  if (core.selectedId !== sourceThreadId || deletedThreadIds.has(threadId)) return false;
  const thread = core.threads.find(entry => entry.threadId === threadId);
  if (!thread) return false;
  if (core.selectedId !== threadId) selectThread(threadId);
  return core.selectedId === threadId;
}

/** A recoverable draft belongs to the target's own key, whatever is on screen by then; the source
 *  conversation keeps the draft it had. */
function saveTargetDraft(threadId, input, thread) {
  if (!Array.isArray(input) || !input.length) return;
  const draft = composerDraft(input, threadCwd(thread), thread.role);
  if (draft.text || draft.images.length || draft.files.length || hasPins(draft.pins)) drafts.set(JSON.stringify(["core", threadId]), draft);
}

/** A failure that arrives late belongs to the conversation it was asked from: once the user reads
 *  another one, it must not put its notice over that conversation. */
function messageActionFailed(source, error) {
  if (core.selectedId === source.threadId) coreToast(messageError(error), "error");
}

/** Branch from the selected answer, that answer included, into a session of the same role. */
export async function coreForkAnswer(message) {
  const source = beginMessageAction(message);
  if (!source) return null;
  try {
    const newThreadId = crypto.randomUUID();
    const result = await request("ui/thread/fork", {
      threadId: source.threadId,
      itemId: source.itemId,
      newThreadId,
      name: branchName(source.thread),
    });
    const id = String(result?.threadId || newThreadId);
    applyNewThread(id, result, source.thread.role);
    const entered = enterThread(id, source.threadId);
    if (entered) coreToast(tr('已打开分支会话'));
    return { threadId: id, entered };
  } catch (error) {
    messageActionFailed(source, error);
    return null;
  } finally { core.sessionBusy.delete(source.threadId); }
}

/** Branch before the selected question and put it back into the new conversation's composer. */
export async function coreEditQuestion(message) {
  const source = beginMessageAction(message);
  if (!source) return null;
  try {
    const newThreadId = crypto.randomUUID();
    const result = await request("ui/thread/edit", {
      threadId: source.threadId,
      itemId: source.itemId,
      newThreadId,
      name: branchName(source.thread),
    });
    const id = String(result?.threadId || newThreadId);
    const target = applyNewThread(id, result, source.thread.role);
    saveTargetDraft(id, result?.draft, target || source.thread);
    const entered = enterThread(id, source.threadId);
    if (entered) coreToast(tr('已在分支会话中打开，修改后重新发送'));
    return { threadId: id, entered };
  } catch (error) {
    messageActionFailed(source, error);
    return null;
  } finally { core.sessionBusy.delete(source.threadId); }
}

/** Retry the trailing failed answer. Only the thread and the answer's own id go to core, which
 *  decides whether to resend the original input or to continue with the tool results it has; the
 *  unsent draft of that conversation is left exactly as it is. */
export async function coreRetryAnswer(message) {
  const source = beginMessageAction(message);
  if (!source) return false;
  try {
    const items = stores.get(source.threadId)?.items || [];
    const at = items.findIndex(item => String(item.id) === source.itemId);
    // A newer round already replaced this failure, or one is on its way.
    if (at < 0 || items[at].kind !== "assistant" || items[at].stopReason !== "error" || retrying.has(source.threadId)) return false;
    if (!items.slice(at + 1).every(item => item.kind !== "user" && item.kind !== "assistant")) return false;
    retrying.set(source.threadId, source.itemId);
    const captured = threadVersions.get(source.threadId) || 0;
    const result = await request("ui/turn/retry", { threadId: source.threadId, itemId: source.itemId });
    // A receipt that arrives after the thread already reported its own activity says nothing new:
    // it must not set a round that has started, or already finished, back to its own status.
    if (result?.status && (threadVersions.get(source.threadId) || 0) === captured) {
      noteThreadEvent(source.threadId);
      updateThreadStatus(source.threadId, result.status);
    }
    return true;
  } catch (error) {
    retrying.delete(source.threadId);
    messageActionFailed(source, error);
    return false;
  } finally { core.sessionBusy.delete(source.threadId); }
}

/** Turn an answer into a requirement card. A hub does it in its own conversation. An older chat
 *  cannot dispatch, so its answer goes to a hub conversation of its own: core opens that conversation and
 *  sends the handoff; when the conversation was opened but the send did not finish, its draft
 *  goes into that target's composer with core's own message, ready to send again. */
export async function coreHandoffAnswer(message) {
  if (message?.stopReason === "error") return null;
  const source = beginMessageAction(message);
  if (!source) return null;
  try {
    if (!["chat", "hub"].includes(source.thread.role)) return null;
    if (hasWorkspaceFolders()) await prepareHubWorkspace();
    if (!coreCanDispatch.value) throw new Error(tr('选择工作区目录，或手动添加项目。'));
    if (source.thread.role === "hub") {
      await request("ui/thread/handoff", { threadId: source.threadId, itemId: source.itemId });
      return { threadId: source.threadId, entered: true };
    }
    const newThreadId = crypto.randomUUID();
    const result = await request("ui/thread/handoff", { threadId: source.threadId, itemId: source.itemId, newThreadId });
    const id = String(result?.threadId || newThreadId);
    const target = applyNewThread(id, result, "hub");
    saveTargetDraft(id, result?.draft, target || source.thread);
    if (result?.sendError) core.handoffErrors.set(id, tr(result.sendError));
    const entered = enterThread(id, source.threadId);
    return { threadId: id, entered };
  } catch (error) {
    messageActionFailed(source, error);
    return null;
  } finally { core.sessionBusy.delete(source.threadId); }
}
