<script setup>
import { shortcut, primaryKey, windows } from "./lib/platform.js";
import { locale, tr } from "./lib/i18n.js";
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from "vue";
import { openUrl } from "@tauri-apps/plugin-opener";
import Sidebar from "./components/Sidebar.vue";
import SettingsDialog from "./components/SettingsDialog.vue";
import Icon from "./components/Icon.vue";
import NewProjects from "./components/NewProjects.vue";
import FileRefs from "./components/FileRefs.vue";
import ThreadNav from "./components/ThreadNav.vue";
import TurnWindow from "./components/TurnWindow.vue";
import { useTranscript } from "./lib/transcript.js";
import { reportTargets } from "./lib/threadNav.js";
import { endedRounds, placeRounds, roundStates } from "./lib/rounds.js";
import { pickGreeting, pickEnglishGreeting } from "./lib/greetings.js";
import ProviderQuota from "./components/ProviderQuota.vue";
import ContextPanel from "./components/ContextPanel.vue";
import MessageView from "./components/MessageView.vue";
import TokenActivity from "./components/TokenActivity.vue";
import Composer from "./components/Composer.vue";
import UiDialog from "./components/UiDialog.vue";
import ChangeSummary from "./components/ChangeSummary.vue";
import FindBar from "./components/FindBar.vue";
import ApprovalCard from "./components/ApprovalCard.vue";
import HubCard from "./components/HubCard.vue";
import QuestionCard from "./components/QuestionCard.vue";
import ContextRing from "./components/ContextRing.vue";
import ModeSwitch from "./components/ModeSwitch.vue";
import { isIdeaHandoff } from "./lib/makeReal.js";
import AgentRequestCard from "./components/AgentRequestCard.vue";
import { openWindowMonitor } from "./lib/pi.js";
import AgentsPanel from "./components/AgentsPanel.vue";
import { dispatch, agentSession, isBusySession, requirementOf } from "./lib/dispatch.js";
import { state, isChat, isHub, activeProjects, projectArchived, sessionArchived, changeArchive, boot, restart, canCompact, changingSession, compact, forkAnswer, navigationBusy, agentBusy, newSessionForMode, toast,
  shownMessages, toolResults, sessionTitle, closePreview, switchMode, openSession, retryMessage, editMessage, renameSession, trashSession } from "./lib/store.js";
import { exportConversation } from "./lib/exporter.js";
import { changesByTurn } from "./lib/changes.js";
import { preferences } from "./lib/preferences.js";
import StepsFold from "./components/StepsFold.vue";
import SessionPlan from "./components/SessionPlan.vue";
import CollarLoader from "./components/CollarLoader.vue";
import ThinkingLabel from "./components/ThinkingLabel.vue";
import RequirementDock from "./components/RequirementDock.vue";
import { slideIn } from "./lib/motion.js";
import { watchCapabilities } from "./lib/coreCapabilities.js";
import { bootCore, core, coreActiveCompacting, coreActiveUsage, coreCanCompactThread, coreCompactThread, coreActiveDraftRequests, coreActiveProject, coreActiveRequirements, coreRequirementHubId, coreActiveRole, coreActiveShell, coreActiveThread, coreActiveTurnError, coreArchiveProject, coreArchiveSession, coreArchivedProject, coreDeleteSession, coreDesktop, coreEditQuestion, coreExportSession, coreForkAnswer, coreHandoffAnswer, coreLeadQuestions, coreLoadComputerUse, coreLoadSettings, coreMessages, coreNewForMode, coreOpenThread, coreOpening, corePermissionRequests, coreProjectArchived, coreProjectUsable, coreReadOnly, coreReconnect, coreRefreshWorkspace, coreReload, coreRenameSession, coreRequestThreadName, coreRetryAnswer, coreRetryPending, coreRunning, coreSelectThread, coreSwitchMode, coreThreadMessageLocked, coreThreadWritable, coreToast, disposeCore, hasCoreBridge } from "./lib/coreDesktop.js";
import { loadBrowser } from "./lib/browserSettings.js";

const sidebar = ref(null);
const requirementHost = computed(() => sidebar.value?.requirementHost);
const settingsOpen = ref(false);
const settingsSection = ref("appearance");
function openSettings(section = "appearance") {
  settingsSection.value = section;
  settingsOpen.value = true;
  if (coreDesktop) coreLoadSettings();
}
const archivedHere = computed(() => {
  if (coreDesktop) {
    const thread = coreActiveThread.value;
    if (!thread) return null;
    // A whole archived project is restored from its registration; a single session inside it stays
    // archived until the project is back.
    if (coreProjectArchived(thread)) return { kind:"project", projectId:coreArchivedProject(thread)?.id ?? thread.projectId ?? null };
    return thread.archived ? { kind:"session", threadId:thread.threadId } : null;
  }
  if (projectArchived(state.cwd)) return {kind:"project",path:state.cwd};
  if (sessionArchived(state.sessionFile)) return {kind:"session",path:state.sessionFile,...state.archive.sessions[state.sessionFile]};
  return null;
});
const restoreDisabled = computed(() => {
  if (!coreDesktop) return state.updatingArchive;
  const here = archivedHere.value;
  if (!here) return true;
  return here.kind === "project"
    ? here.projectId == null || core.projectArchiveBusy.has(String(here.projectId))
    : !coreActiveThread.value?.sessionRef || core.sessionBusy.has(core.selectedId);
});
const contextAnchor = ref(null);
const saved = (key, fallback) => { try { const v = localStorage.getItem(key); return v === null ? fallback : v === "open"; } catch { return fallback; } };
const keep = (key, open) => { try { localStorage.setItem(key, open ? "open" : "closed"); } catch {} };

// Window layout. The conversation keeps MAIN_MIN (room for the hub composer's toolbar). As the
// window narrows the sidebar folds away; it comes back when the window widens, unless the user
// closed it. In a window too narrow for it, the toggle floats it over the conversation instead.
const MAIN_MIN = 560, SIDE_MIN = 220, SIDE_MAX = 480;
const winW = ref(innerWidth);
addEventListener("resize", () => { winW.value = innerWidth; });
const sideOpen = ref(saved("sidebar", true));
const sideFloat = ref(false); // floating over a narrow window, not kept
const sideFits = computed(() => winW.value >= SIDE_MIN + MAIN_MIN);
const sideDocked = computed(() => sideOpen.value && sideFits.value);
const sideShown = computed(() => sideDocked.value || sideFloat.value);
// Docked or floating, what docks again closes its float.
watch(sideDocked, on => { if (on) sideFloat.value = false; });
// The context card opens from the ring in the status line and closes on a click elsewhere,
// Escape, or another conversation.
const contextOpen = ref(false);
function toggleContext(open = !contextOpen.value, restoreFocus = false) {
  contextOpen.value = open;
  if (!open && restoreFocus) nextTick(() => contextAnchor.value?.querySelector(".ring")?.focus());
}
function contextOutside(e) { if (!contextAnchor.value?.contains(e.target)) contextOpen.value = false; }
watch(contextOpen, on => on ? document.addEventListener("pointerdown", contextOutside, true) : document.removeEventListener("pointerdown", contextOutside, true));
watch(() => [core.selectedId, state.sessionFile, state.preview?.path], () => { contextOpen.value = false; });
function toggleSide() {
  if (sideDocked.value) { sideOpen.value = false; keep("sidebar", false); }
  else if (sideFloat.value) sideFloat.value = false;
  else if (sideFits.value) { sideOpen.value = true; keep("sidebar", true); }
  else sideFloat.value = true;
}
// A conversation picked in the floating sidebar replaces it.
watch(() => [state.cwd, state.sessionFile, state.preview?.path, state.mode, core.selectedId], () => { sideFloat.value = false; });

// The sidebar's width: drag its right edge, arrow keys on the edge, double-click to reset.
function savedSideWidth() {
  try { const w = Number(localStorage.getItem("sidebarWidth")); return w >= SIDE_MIN && w <= SIDE_MAX ? w : null; } catch { return null; }
}
const sideWidth = ref(savedSideWidth());
const sideDragging = ref(false);
// The width it asks for (dragged, or a quarter of the window), then what is left beside the conversation.
const sideWant = computed(() => sideWidth.value ?? Math.round(Math.min(260, Math.max(SIDE_MIN, winW.value * .25 - 30))));
const sideW = computed(() => sideDocked.value
  ? Math.max(SIDE_MIN, Math.min(sideWant.value, winW.value - MAIN_MIN))
  : Math.min(Math.max(sideWant.value, 260), winW.value - 48)); // floating: wide enough to cover the title bar's own toggle and switch
const layoutStyle = computed(() => ({
  "--sidebar-width": sideW.value + "px",
  gridTemplateColumns: [sideDocked.value && sideW.value + "px", "minmax(0, 1fr)"].filter(Boolean).join(" "),
  gridTemplateAreas: '"' + [sideDocked.value && "sidebar", "conversation"].filter(Boolean).join(" ") + '"',
}));
const sideBox = () => document.querySelector(".app > .side")?.getBoundingClientRect();
function setSideWidth(w, save = true) {
  sideWidth.value = w == null ? null : Math.round(Math.min(SIDE_MAX, Math.max(SIDE_MIN, w)));
  if (!save) return;
  try { sideWidth.value ? localStorage.setItem("sidebarWidth", sideWidth.value) : localStorage.removeItem("sidebarWidth"); } catch {}
}
function startSideDrag(e) {
  if (e.button !== 0) return;
  e.preventDefault();
  const handle = e.currentTarget, left = sideBox()?.left ?? 0;
  handle.setPointerCapture(e.pointerId);
  sideDragging.value = true;
  const move = ev => setSideWidth(ev.clientX - left, false);
  const end = () => {
    sideDragging.value = false;
    handle.removeEventListener("pointermove", move);
    handle.removeEventListener("pointerup", end);
    handle.removeEventListener("pointercancel", end);
    if (sideWidth.value) setSideWidth(sideWidth.value);
  };
  handle.addEventListener("pointermove", move);
  handle.addEventListener("pointerup", end);
  handle.addEventListener("pointercancel", end);
}
function sideKey(e) {
  const step = e.shiftKey ? 48 : 16;
  const now = sideWidth.value ?? sideBox()?.width ?? 240;
  if (e.key === "ArrowLeft") setSideWidth(now - step);
  else if (e.key === "ArrowRight") setSideWidth(now + step);
  else if (e.key === "Home") setSideWidth(SIDE_MIN);
  else if (e.key === "End") setSideWidth(SIDE_MAX);
  else return;
  e.preventDefault();
}

const deferredConfirm = ref(null);
const deferredInputs = reactive(new Set());
const inputRequests = computed(() => core.requests.filter(entry => entry.method === "user/input"));
watch(inputRequests, entries => {
  for (const id of deferredInputs) {
    if (!entries.some(entry => entry.id === id)) deferredInputs.delete(id);
  }
});
const activeDialog = computed(() => {
  if (!coreDesktop) return state.dialogs.find(d => d.id !== deferredConfirm.value);
  if (settingsOpen.value) return null;
  const entry = inputRequests.value.find(item => !deferredInputs.has(item.id));
  if (!entry) return null;
  const { kind, title, message, options, placeholder } = entry.params;
  return {
    id: entry.id, method: kind, message, options, placeholder, coreRequest: entry,
    title: title === "MCP requests input" ? tr('MCP 请求输入') : title,
    source: coreRequestThreadName(entry),
  };
});
function deferDialog() {
  if (coreDesktop) deferredInputs.add(activeDialog.value.id);
  else deferredConfirm.value = activeDialog.value.id;
}
function reviewDialog() {
  if (coreDesktop) deferredInputs.delete(deferredInputs.values().next().value);
  else deferredConfirm.value = null;
}

const scroller = ref(null);
const inner = ref(null);
const composer = ref(null);
// The new-project prompt sits in the main area's bottom-right corner, above the input bar when it is docked at the bottom.
const foot = ref(null);
const footHeight = ref(0);
const scrollbarWidth = ref(0); // what the thread loses to its scrollbar; the composer leaves the same room
const stick = ref(true);
// The message at the top of the view and how far it is scrolled, per conversation. Heights above it
// can differ by the time the user returns, so the pixel position alone would show something else.
const readingPositions = new Map();
function readingPlace(root) {
  const { top } = root.getBoundingClientRect();
  for (const message of root.querySelectorAll("[data-msg]")) {
    const box = message.getBoundingClientRect();
    if (box.height && box.bottom > top) return { key: message.dataset.msg, offset: box.top - top, scrollTop: root.scrollTop };
  }
  return { scrollTop: root.scrollTop };
}
function returnTo(root, place) {
  root.scrollTop = place.scrollTop;
  const message = place.key && root.querySelector(`[data-msg="${CSS.escape(place.key)}"]`);
  if (message) root.scrollTop += message.getBoundingClientRect().top - root.getBoundingClientRect().top - place.offset;
}
const sessionKey = computed(() => {
  if (coreDesktop) return core.selectedId ? JSON.stringify(["core", core.selectedId]) : null;
  if (state.preview) return JSON.stringify(["preview", state.preview.path]);
  const id = state.sessionId || state.sessionFile;
  return id ? JSON.stringify([state.cwd, id]) : null;
});
watch(sessionKey, async (key, previous) => {
  const el = scroller.value;
  if (!el) return;
  // The pre-flush watcher can still measure the outgoing conversation.
  if (previous) {
    if (stick.value) readingPositions.delete(previous);
    else readingPositions.set(previous, readingPlace(el));
  }
  await nextTick();
  if (sessionKey.value !== key) return;
  pinning = false;
  const place = readingPositions.get(key);
  stick.value = !place;
  if (place) returnTo(el, place);
  else el.scrollTop = el.scrollHeight;
  checkArrivals();
});

const waitingForSession = ref(false);
watch(changingSession, (pending, _, cleanup) => {
  waitingForSession.value = false;
  if (pending && state.running) {
    const timer = setTimeout(() => { waitingForSession.value = true; }, 250);
    cleanup(() => clearTimeout(timer));
  }
});

const liveTitle = computed(() => coreDesktop ? coreActiveThread.value?.name || tr('新对话') : sessionTitle());
// Keep the composer anchored to the displayed conversation while the next one loads.
// A 动手 handoff's message stays out of the hub thread (makeReal.js).
const inHub = computed(() => coreDesktop ? coreActiveRole.value === "hub" : !!state.hubDir && (state.preview?.cwd || state.cwd) === state.hubDir);
const roundCache = new Map();
const placed = computed(() => coreDesktop && inHub.value
  ? placeRounds(coreMessages.value, coreActiveRequirements.value, core.selectedId, roundCache)
  : { messages: coreMessages.value, targets: new Map() });
const visible = computed(() => coreDesktop
  ? placed.value.messages.filter(m => m.role !== "system" && m.role !== "toolResult" && !(inHub.value && isIdeaHandoff(m)))
  : shownMessages.value.filter((m) => m.role !== "system" && m.role !== "toolResult" && !(inHub.value && isIdeaHandoff(m))));
// Empty means nothing was said yet, hidden handoff included, and no handoff is on its way.
const emptySession = computed(() => coreDesktop
  ? !coreRunning.value && !coreActiveDraftRequests.value.length && (!inHub.value || !coreActiveRequirements.value.length) && !coreMessages.value.some(m => m.role === "user" || m.role === "assistant")
  : state.running && !state.exited && !state.preview && !state.ideaOpening && !state.streaming &&
    !shownMessages.value.some(m => m.role === "user" || m.role === "assistant"));
const title = computed(() => coreDesktop ? liveTitle.value : state.preview ? state.preview.name : liveTitle.value);
// Re-picked when the empty chat appears and when the window comes back, so a time slot change shows up.
const greetingTime = ref(new Date());
const greeting = computed(() => locale.value === "en" ? pickEnglishGreeting(greetingTime.value) : pickGreeting(greetingTime.value));
const refreshGreeting = () => { greetingTime.value = new Date(); };
function onWindowFocus() {
  refreshGreeting();
  if (coreDesktop) {
    coreLoadComputerUse();
    coreRefreshWorkspace();
    loadBrowser();
  }
}
watch(emptySession, (shown) => { if (shown) refreshGreeting(); });

// One entry per question asked, for the navigation rail of long conversations.
const turns = computed(() => transcript.value.groups.flatMap(group => group.navigation.value));
const NAV_MIN = 5; // rounds before the left rail appears; the thread then keeps room for it
const lastAnswer = computed(() => [...state.messages].reverse().find(m => m.role === "assistant"));
// Core's retry belongs to the trailing item of the conversation on screen when that item is a
// failed answer: a newer question has already superseded it. Only while that conversation may be
// written to and nothing else is going on in it.
const coreLastItem = computed(() => coreDesktop
  ? [...coreMessages.value].reverse().find(m => m.itemId != null && (m.role === "user" || m.role === "assistant"))
  : null);
const coreMessageWritable = computed(() => coreDesktop && coreThreadWritable(core.selectedId));
const coreMessageLocked = computed(() => coreDesktop && coreThreadMessageLocked(core.selectedId));
const retryable = m => coreDesktop
  ? m === coreLastItem.value && m.role === "assistant" && m.stopReason === "error" && !coreRunning.value &&
    coreMessageWritable.value && !coreRetryPending(m.threadId, m.itemId)
  : !state.preview && !state.streaming && m === lastAnswer.value && m.stopReason === "error";
// Changed files per finished turn; the turn still running is summarized once it settles.
const changes = computed(() => {
  if (coreDesktop) {
    // Core reports what a turn changed on its own answer; the summary follows that item.
    const turns = new Map();
    for (const m of visible.value) if (m.fileChanges?.length) turns.set(m, m.fileChanges);
    return turns;
  }
  const turns = changesByTurn(shownMessages.value, toolResults.value, { cwd: state.preview?.cwd || state.cwd, home: state.home });
  if (!state.preview && state.streaming) turns.delete(lastAnswer.value);
  return turns;
});
// The directory the changed files of a message are shown relative to.
const changesCwd = computed(() => coreDesktop
  ? coreActiveThread.value?.cwd || coreActiveProject.value?.cwd || ''
  : state.preview?.cwd || state.cwd);

// Finished turns fold their working steps into one row (lib/steps.js), unless the setting keeps them open.
const liveTurn = computed(() => coreDesktop ? coreRunning.value : state.preview ? isBusySession(state.preview.path) : state.streaming);
const transcript = useTranscript(visible, liveTurn, () => ({
  compact: preferences.transcript === "compact",
  fold: preferences.steps !== "open",
  results: coreDesktop ? undefined : toolResults.value,
}), coreDesktop);
// A card that grows above the reader must not move what is being read; TurnWindow sees to that.
const virtualHistory = computed(() => coreDesktop && (inHub.value || transcript.value.groups.length >= 20));
const reportLinks = computed(() => inHub.value
  ? new Map([...reportTargets(coreActiveRequirements.value.filter(card => !placed.value.targets.has(card.cardKey)), visible.value), ...placed.value.targets])
  : new Map());
const locatedReport = ref(null);
let reportTimer;
function clearLocatedReport() {
  clearTimeout(reportTimer);
  locatedReport.value = null;
}
watch(sessionKey, clearLocatedReport);
onBeforeUnmount(clearLocatedReport);

// A result lands in its own card, which may be off screen by then: say so until it was in view.
const arrivals = ref([]);
const arrival = computed(() => arrivals.value.find(entry => entry.hubId === core.selectedId && entry.direction));
const arrivalState = computed(() => arrival.value && ({ done: tr('已完成'), interrupted: tr('已中断') }[arrival.value.status] ?? tr('失败')));
if (coreDesktop) watch(() => roundStates(core.requirements), (now, before) => {
  const ended = endedRounds(before, now);
  if (!ended.length) return;
  arrivals.value = [...arrivals.value, ...ended];
  checkArrivals();
});
async function checkArrivals() {
  if (!arrivals.value.length) return;
  await nextTick();
  requestAnimationFrame(() => {
    const root = scroller.value?.getBoundingClientRect();
    if (!root) return;
    const next = arrivals.value.flatMap(entry => {
      const key = entry.hubId === core.selectedId && reportLinks.value.get(entry.cardKey);
      const box = key && scroller.value.querySelector(`[data-msg="${CSS.escape(key)}"]`)?.getBoundingClientRect();
      if (!box) return [entry];
      // A retry has taken the card over, so the earlier outcome is old news.
      const shown = visible.value.find(m => m._k === key)?.round;
      if (shown && shown !== entry.cardKey) return [];
      const direction = box.bottom < root.top + 40 ? "up" : box.top > root.bottom - 40 ? "down" : null;
      return direction ? [entry.direction === direction ? entry : { ...entry, direction }] : [];
    });
    if (next.length !== arrivals.value.length || next.some((entry, i) => entry !== arrivals.value[i])) arrivals.value = next;
  });
}

let reportNavigation = 0;
async function locateReport(cardKey) {
  const hubId = coreRequirementHubId.value;
  if (!hubId) return;
  const navigation = ++reportNavigation;
  sideFloat.value = false;
  if (core.selectedId !== hubId || coreOpening.value) {
    coreSelectThread(hubId);
    if (core.selectedId !== hubId) return;
    // Share the selection's open request. A detached transcript can be stale.
    try { await coreOpenThread(hubId); }
    catch { return; } // The thread already shows the open error.
    await nextTick();
    if (navigation !== reportNavigation || core.selectedId !== hubId) return;
  }
  const key = reportLinks.value.get(cardKey);
  if (!key) {
    coreToast(tr('当前对话中找不到这条回报。'), "warning");
    return;
  }
  revealMatch(key);
  clearLocatedReport();
  // A report starts its own turn. Pin it before looking up the DOM node, even
  // when the transcript only has a height placeholder for that turn.
  locatedReport.value = key;
  await nextTick();
  if (locatedReport.value !== key) return;
  const root = scroller.value;
  const target = root?.querySelector(`.report[data-msg="${CSS.escape(key)}"]`);
  if (!target) {
    clearLocatedReport();
    coreToast(tr('当前对话中找不到这条回报。'), "warning");
    return;
  }
  const offset = target.getBoundingClientRect().top - root.getBoundingClientRect().top;
  const instant = virtualHistory.value || matchMedia("(prefers-reduced-motion: reduce)").matches;
  root.scrollTo({ top: root.scrollTop + offset - (findOpen.value ? 64 : 18), behavior: instant ? "instant" : "smooth" });
  reportTimer = setTimeout(clearLocatedReport, 1800);
}
const planFor = m => transcript.value.byMessage.get(m)?.plan.value;
const openTurns = reactive(new Set()); // turns the user unfolded, by their first answer's key
const foldOf = m => { const f = planFor(m)?.fold.get(m); return f && !openTurns.has(f.turn) ? f : null; };
const toggleTurn = key => { if (!openTurns.delete(key)) openTurns.add(key); };

// A failed answer already shows core's own error and offers its retry, so the generic turn error
// stays the fallback for a failure of this round that left no message of its own to show it.
const coreTurnError = computed(() => {
  if (!coreDesktop || !coreActiveTurnError.value) return null;
  const list = visible.value;
  let from = 0;
  for (let i = list.length - 1; i >= 0; i--) {
    if (list[i].role === "user" && list[i].itemId != null) { from = i + 1; break; }
  }
  const shown = list.slice(from).some(m => m.role === "assistant" && m.stopReason === "error" && !foldOf(m)?.empty);
  return shown ? null : coreActiveTurnError.value;
});

// The session the title bar acts on: the live one or the one being previewed.
const shownSession = computed(() => coreDesktop
  ? coreActiveThread.value ? {
    threadId:coreActiveThread.value.threadId,
    sessionRef:coreActiveThread.value.sessionRef,
    path:coreActiveThread.value.threadId,
    cwd:coreActiveThread.value.cwd || "",
    name:coreActiveThread.value.name,
  } : null
  : state.preview
    ? { path: state.preview.path, cwd: state.preview.cwd, name: state.preview.name }
    : state.sessionFile ? { path: state.sessionFile, cwd: state.cwd, name: state.sessionName, preview: liveTitle.value } : null);
// A session a hub requirement started links back: a project lead to its hub conversation, a worker to its lead.
const origin = computed(() => {
  if (coreDesktop) {
    const id = core.selectedId;
    if (!id || !["lead", "worker"].includes(coreActiveRole.value)) return null;
    const requirement = core.requirements.find(r => r.leadThreadId === id || (r.workers || []).some(w => w.threadId === id));
    const worker = coreActiveRole.value === "worker";
    const to = worker ? requirement?.leadThreadId : coreRequirementHubId.value;
    if (!to || !core.threads.some(thread => thread.threadId === to && thread.role === (worker ? "lead" : "hub"))) return null;
    return { label: worker ? tr('项目主控') : tr('中控对话'), to };
  }
  const id = state.preview ? state.preview.id : state.sessionId;
  const path = state.preview ? state.preview.path : state.sessionFile;
  const r = requirementOf({ id, path });
  if (!r) return null;
  const worker = agentSession(id)?.worker != null || (path !== r.sessionFile && r.workers.some(w => w.sessionFile === path));
  if (worker) return r.sessionFile ? { label: tr('项目主控'), to: { path: r.sessionFile, cwd: r.project.path, name: tr('需求 · {0}', r.title), id: r.sessionId } } : null;
  return r.hubSession ? { label: tr('中控对话'), to: { path: r.hubSession, cwd: state.hubDir } } : null;
});
function openOrigin() {
  if (coreDesktop) { if (origin.value?.to) coreSelectThread(origin.value.to); return; }
  if (origin.value?.to) openSession(origin.value.to);
}
const menuOpen = ref(false), confirmTrash = ref(false), renaming = ref(false), titleDraft = ref(""), titleInput = ref(null), menuRoot = ref(null);
const menuButton = ref(null), menuPanel = ref(null);
let menuReturnFocus = null, titleReturnFocus = null, renameThreadId = "", renameSelectionId = "", savingTitle = false;
const coreManageable = computed(() => !!coreActiveThread.value?.sessionRef && !coreActiveThread.value?.local);
const renameDisabled = computed(() => coreDesktop && (!coreManageable.value || coreRunning.value || coreOpening.value || core.sessionBusy.has(core.selectedId)));
const exportDisabled = computed(() => coreDesktop
  ? !coreManageable.value || core.sessionBusy.has(core.selectedId)
  : !!state.preview || !state.running);
const deleteDisabled = computed(() => coreDesktop
  ? !coreManageable.value || coreRunning.value || coreOpening.value || core.sessionBusy.has(core.selectedId)
  : navigationBusy.value);
const menuItems = () => [...(menuPanel.value?.querySelectorAll('[role="menuitem"]') || [])].filter(item => !item.disabled);
function closeMenu(restore = false) {
  const target = menuReturnFocus;
  menuOpen.value = false; confirmTrash.value = false;
  document.removeEventListener("pointerdown", menuOutside);
  document.removeEventListener("focusin", menuOutside);
  menuReturnFocus = null;
  if (restore) nextTick(() => target?.isConnected && target.focus({ preventScroll:true }));
}
function menuOutside(e) { if (!menuRoot.value?.contains(e.target)) closeMenu(); }
function toggleMenu(e, initial = "first") {
  if (menuOpen.value) return closeMenu();
  menuReturnFocus = e?.currentTarget || menuButton.value;
  menuOpen.value = true;
  document.addEventListener("pointerdown", menuOutside);
  document.addEventListener("focusin", menuOutside);
  if (e?.detail === 0) nextTick(() => (initial === "last" ? menuItems().at(-1) : menuItems()[0])?.focus({ preventScroll:true }));
}
function openMenuFromKeyboard(e) {
  const initial = e?.key === "ArrowUp" ? "last" : "first";
  if (!menuOpen.value) toggleMenu({ currentTarget:menuButton.value, detail:0 }, initial);
  else nextTick(() => (initial === "last" ? menuItems().at(-1) : menuItems()[0])?.focus({ preventScroll:true }));
}
function menuKeydown(e) {
  if (!menuOpen.value) return;
  if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); closeMenu(true); return; }
  if (e.key === "Tab") { menuReturnFocus?.focus({ preventScroll:true }); closeMenu(); return; }
  if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) return;
  const items = menuItems();
  if (!items.length) return;
  e.preventDefault();
  const current = items.indexOf(document.activeElement);
  const index = e.key === "Home" ? 0 : e.key === "End" ? items.length - 1
    : (current + (e.key === "ArrowUp" ? -1 : 1) + items.length) % items.length;
  items[index].focus({ preventScroll:true });
}
function hoverMenuItem(e) {
  const item = e.target.closest('[role="menuitem"]');
  if (item && menuPanel.value?.contains(item) && !item.disabled) item.focus({ preventScroll:true });
}
async function startRename() {
  if (renameDisabled.value) return;
  if (!shownSession.value) { closeMenu(); return; }
  titleReturnFocus = menuReturnFocus;
  renameThreadId = shownSession.value.threadId || "";
  renameSelectionId = core.selectedId;
  closeMenu();
  titleDraft.value = title.value;
  renaming.value = true;
  await nextTick();
  titleInput.value?.focus(); titleInput.value?.select();
}
async function commitRename() {
  if (!renaming.value || savingTitle) return;
  if (coreDesktop && (shownSession.value?.threadId !== renameThreadId || core.selectedId !== renameSelectionId)) { renaming.value = false; return; }
  const name = titleDraft.value.trim();
  if (!name || name === title.value || !shownSession.value) { renaming.value = false; return; }
  savingTitle = true;
  try {
    if (coreDesktop) await coreRenameSession(renameThreadId, name);
    else await renameSession(shownSession.value, name);
  } finally { savingTitle = false; renaming.value = false; titleReturnFocus = null; }
}
function cancelTitleRename(restore = false) {
  if (savingTitle) return;
  const target = titleReturnFocus;
  const same = !coreDesktop || shownSession.value?.threadId === renameThreadId && core.selectedId === renameSelectionId;
  renaming.value = false; titleReturnFocus = null;
  if (restore && same) nextTick(() => target?.isConnected && target.focus({ preventScroll:true }));
}
async function exportAs(format) {
  closeMenu();
  if (coreDesktop) await coreExportSession(shownSession.value?.threadId, format);
  else await exportConversation(format, title.value);
}
async function trashShown() {
  if (deleteDisabled.value) return;
  if (!confirmTrash.value) { confirmTrash.value = true; return; }
  closeMenu();
  if (!shownSession.value) return;
  if (coreDesktop) await coreDeleteSession(shownSession.value.threadId);
  else await trashSession(shownSession.value);
}
async function restoreArchived() {
  const here = archivedHere.value;
  if (!here || restoreDisabled.value) return;
  if (!coreDesktop) return void await changeArchive(here, false);
  if (here.kind === "project") await coreArchiveProject(here.projectId, false);
  else await coreArchiveSession(here.threadId, false);
}

const findOpen = ref(false), findBar = ref(null);
const findActive = ref(false);
function revealMatch(messageKey) {
  pinning = false;
  stick.value = false;
  if (messageKey == null) return;
  const message = visible.value.find(m => String(m._k) === messageKey);
  const fold = planFor(message)?.fold.get(message);
  if (fold) openTurns.add(fold.turn);
}
function openFind() { if (findOpen.value) findBar.value?.focus(); else findOpen.value = true; }
function closeFind() { findActive.value = false; findOpen.value = false; composer.value?.focus(); }

const thinkingDots = computed(() => {
  if (coreDesktop) {
    if (!coreRunning.value) return false;
    const last = visible.value.findLast(m => !m.round);
    return !last || last.role !== "assistant" || !(last.content || []).some(block => block?.type === "text" && block.text);
  }
  if (state.preview) return false;
  if (!state.streaming) return state.ideaOpening && isHub.value; // the handoff is on its way to the hub
  const last = state.messages[state.messages.length - 1];
  if (!last || last.role !== "assistant") return true;
  return !(last.content || []).some((b) => (b?.type === "text" && b.text) || b?.type === "toolCall");
});

const ctx = computed(() => {
  if (coreDesktop) {
    const usage = coreActiveUsage.value?.contextUsage;
    return usage?.contextWindow > 0 && Number.isFinite(usage.tokens)
      ? { pct:Math.round(usage.tokens / usage.contextWindow * 100) } : null;
  }
  const u = state.stats?.contextUsage;
  if (!u || u.percent == null) return null;
  return { pct: Math.round(u.percent) };
});
const statuses = computed(() => coreDesktop ? [] : Object.values(state.statuses));
watchCapabilities();
const coreHubCard = computed(() => {
  const request = coreActiveDraftRequests.value[0];
  if (!request?.draft) return null;
  const draft = request.draft;
  const followUp = ["follow_up_requirement","steer_requirement"].includes(request.params?.name);
  const projects = core.settings.projects.filter(coreProjectUsable).map(project => ({ ...project, path: project.id }));
  const proposal = draft.newProject;
  return {
    id: `core:${String(request.id)}`,
    piDesktopHub: followUp ? "follow_up" : proposal ? "new_project" : "requirement",
    root: proposal?.root,
    name: proposal?.name,
    description: proposal?.description,
    target: draft.target,
    steer: draft.steer,
    project: draft.project ? { ...draft.project, path: draft.project.id } : null,
    projects,
    title: draft.title,
    requirement: draft.requirement || "",
    constraints: draft.constraints,
    confidence: draft.confidence,
    reason: draft.reason,
    skills: draft.skills,
    mcp: draft.mcp,
    warnings: (draft.warnings || []).filter(w => !draft.capabilityWarnings?.includes(w)),
    files: draft.files || [],
    coreRequest: request,
  };
});
const coreApproval = computed(() => corePermissionRequests.value[0] || null);
// A project session's own steps stay pinned while it works and until every step is done.
const coreSessionPlan = computed(() => {
  const thread = coreActiveThread.value;
  const plan = ["act", "lead"].includes(thread?.role) ? thread.plan || [] : [];
  return plan.length && (coreRunning.value || plan.some(step => step.status !== "done")) ? plan : null;
});
// Questions and proposals share the same queue across conversations.
const coreQuestion = computed(() => {
  const request = coreActiveDraftRequests.value[0];
  if (request?.question?.role !== "hub") return null;
  return {
    id: `core:${String(request.id)}`,
    question: request.question.text,
    options: request.question.options || [],
    multiple: request.question.multiple === true,
    coreRequest: request,
  };
});
// A project lead's question is a background one and shows in every view, as in the pi branch.
const coreLeadQuestion = computed(() => {
  const request = coreLeadQuestions.value[0];
  if (!request) return null;
  const question = request.question;
  return {
    key: `core:${String(request.id)}`,
    kind: "ask",
    method: "input",
    question: question.text,
    options: (question.options || []).map(option => option.label),
    source: question.source ? tr('{0} · 项目主控', question.source) : coreRequestThreadName(request),
    coreRequest: request,
  };
});
const coreConnectionLabel = computed(() => {
  if (!hasCoreBridge) return tr('核心连接失败');
  if (core.connection === "ready") return tr('Agent 连接中');
  if (core.connection === "error") return tr('核心连接失败');
  return tr('正在连接核心');
});
const shownToasts = computed(() => coreDesktop ? core.toasts : state.toasts);
function showWindowMonitor() {
  openWindowMonitor().catch(error => {
    const message = String(error);
    if (coreDesktop) coreToast(message, "error");
    else toast(message);
  });
}

// While a jump to the end is in flight, its own scroll events must not turn following off;
// the user scrolling with the wheel or a touch takes over again.
let pinning = false;
let followedTop = null, followedHeight = 0, handledAt = -Infinity;
function onScroll() {
  checkArrivals();
  const el = scroller.value;
  const atEnd = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
  if (pinning) { if (atEnd) pinning = false; return; }
  // An estimated turn may materialize between our scroll write and its event.
  // Only a real move away from that position cancels following the live tail.
  if (virtualHistory.value && stick.value && !atEnd && el.scrollTop === followedTop) return;
  // Content that shrinks and grows again moves the view by itself; the resize observer is about to follow it.
  if (virtualHistory.value && stick.value && !atEnd && el.scrollHeight !== followedHeight && performance.now() - handledAt > 200) return;
  if (atEnd) followedHeight = el.scrollHeight;
  stick.value = atEnd;
}
const release = () => { pinning = false; handledAt = performance.now(); };
function toBottom(behavior = "smooth") {
  const el = scroller.value;
  stick.value = true;
  if (!el) return;
  pinning = el.scrollHeight - el.scrollTop - el.clientHeight >= 40;
  followedHeight = el.scrollHeight;
  el.scrollTo({ top: el.scrollHeight, behavior: virtualHistory.value ? "instant" : behavior });
}
// Mode switch: the thread and composer dim on click (.mode-leaving) and slide in once the new mode is open.
watch(() => coreDesktop ? core.mode : state.mode, mode => slideIn([scroller.value, foot.value], mode === "code" || mode === "act"), { flush: "post" });
// Sending always brings the thread to its end, where the reply will appear.
watch(() => state.sent, () => toBottom());
// Only an explicit send resumes following. Streaming chunks, tool results and history
// snapshots can all add messages while the user is reading earlier turns.
watch(() => coreDesktop && (core.pendingSends.has(core.selectedId) || core.pendingShellRuns.has(core.selectedId)),
  sending => { if (sending) toBottom(); });
function focusNewComposer() {
  sideFloat.value = false;
  nextTick(() => composer.value?.focus());
}
watch(() => core.selectedId, id => {
  if (!coreDesktop) return;
  if (renaming.value && id !== renameSelectionId) { renaming.value = false; titleReturnFocus = null; }
  nextTick(() => composer.value?.focus());
});
// Shown while reading earlier messages: the collar turns while a reply is still coming, an arrow once it is done.
const showJump = computed(() => !stick.value && !state.preview && visible.value.length > 0);

async function editFrom(message) {
  if (coreDesktop) {
    const branch = await coreEditQuestion(message);
    // Only a branch the user is still here to enter gets the ordinary scroll.
    if (!branch?.entered) return;
    await nextTick();
    if (core.selectedId !== branch.threadId) return;
    scroller.value.scrollTop = scroller.value.scrollHeight;
    return;
  }
  if (!await editMessage(message)) return;
  await nextTick();
  scroller.value.scrollTop = scroller.value.scrollHeight;
}
async function openPreviewed() {
  const p = state.preview;
  if (p) await openSession({ path: p.path, cwd: p.cwd });
}

async function branchFrom(message) {
  if (coreDesktop) {
    const branch = await coreForkAnswer(message);
    // Only a branch the user is still here to enter gets the ordinary scroll and focus.
    if (!branch?.entered) return;
    await nextTick();
    if (core.selectedId !== branch.threadId) return;
    scroller.value.scrollTop = scroller.value.scrollHeight;
    composer.value?.focus();
    return;
  }
  if (!await forkAnswer(message)) return;
  await nextTick();
  scroller.value.scrollTop = scroller.value.scrollHeight;
  composer.value?.focus();
}

const retryFrom = message => coreDesktop ? coreRetryAnswer(message) : retryMessage(message);
const actFrom = message => coreDesktop ? coreHandoffAnswer(message) : undefined;

let ro, workspaceTimer;
onMounted(() => {
  ro = new ResizeObserver(() => {
    scrollbarWidth.value = scroller.value ? scroller.value.offsetWidth - scroller.value.clientWidth : 0;
    if (stick.value && scroller.value) {
      scroller.value.scrollTop = scroller.value.scrollHeight;
      followedTop = scroller.value.scrollTop;
      followedHeight = scroller.value.scrollHeight;
    }
  });
  ro.observe(inner.value);
  ro.observe(scroller.value);
  new ResizeObserver(([e]) => { footHeight.value = e.target.offsetHeight; }).observe(foot.value);
  window.addEventListener("keydown", onGlobalKey);
  window.addEventListener("focus", onWindowFocus);
  if (coreDesktop) {
    bootCore().catch(() => {});
    workspaceTimer = setInterval(() => {
      if (document.visibilityState === "visible") coreRefreshWorkspace();
    }, 10000);
  }
  else boot().catch((e) => toast(e?.message || String(e), "error"));
});
onBeforeUnmount(() => {
  closeMenu();
  clearInterval(workspaceTimer);
  if (coreDesktop) disposeCore();
  ro?.disconnect();
  window.removeEventListener("keydown", onGlobalKey);
  window.removeEventListener("focus", onWindowFocus);
});

function onGlobalKey(e) {
  if ((e.metaKey || e.ctrlKey) && e.key === ",") {
    e.preventDefault();
    if (!activeDialog.value) openSettings();
    return;
  }
  if (settingsOpen.value || activeDialog.value) return;
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "f") {
    e.preventDefault();
    openFind();
    return;
  }
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
    e.preventDefault();
    if (!sideShown.value) toggleSide();
    sidebar.value?.focusSearch();
    return;
  }
  if (e.key === "Escape" && sideFloat.value && !state.dialogs.length && !e.defaultPrevented) {
    sideFloat.value = false;
    return;
  }
  if (e.key === "Escape" && contextOpen.value && !state.dialogs.length && !e.defaultPrevented) {
    toggleContext(false, true);
    return;
  }
  if ((e.metaKey || e.ctrlKey) && (e.key === "1" || e.key === "2")) {
    e.preventDefault();
    if (coreDesktop) coreSwitchMode(e.key === "1" ? "chat" : "act");
    else switchMode(e.key === "1" ? "chat" : "code");
    return;
  }
  if (primaryKey(e) && e.key.toLowerCase() === "n") {
    e.preventDefault();
    if (coreDesktop) { if (coreNewForMode()) focusNewComposer(); else openSettings(core.settings.modelReady ? "workspace" : "models"); }
    else if (!navigationBusy.value) newSessionForMode().then(() => composer.value?.focus());
  }
}

// Delegated handlers for v-html content: external links and copy buttons.
function onClick(e) {
  const a = e.target.closest("a[href]");
  if (a) {
    e.preventDefault();
    if (a.hasAttribute("data-external")) openUrl(a.getAttribute("href")).catch(() => {});
    return;
  }
  const btn = e.target.closest(".copy");
  if (btn) {
    const code = btn.closest(".code")?.querySelector("code")?.innerText ?? "";
    navigator.clipboard.writeText(code).then(() => {
      btn.textContent = tr('已复制');
      setTimeout(() => (btn.textContent = tr('复制')), 1200);
    });
  }
}
</script>

<template>
  <div class="app" :class="{ resizing: sideDragging }" :style="layoutStyle" @click="onClick">
    <Sidebar v-show="sideShown || !sideFits" ref="sidebar" :class="{ floating: sideFloat || !sideFits, 'float-open': sideFloat }" :inert="settingsOpen || !sideShown || null" @settings="openSettings" @toggle="toggleSide" @compose="focusNewComposer" />
    <div v-if="sideDocked" class="side-resize" role="separator" aria-orientation="vertical" :aria-label="tr('调整侧栏宽度')" tabindex="0"
      :aria-valuemin="SIDE_MIN" :aria-valuemax="SIDE_MAX" :aria-valuenow="sideWidth ?? undefined"
      @pointerdown="startSideDrag" @dblclick="setSideWidth(null)" @keydown="sideKey"></div>
    <FileRefs />

    <main class="main" :class="{ centered: emptySession, 'mode-leaving': state.nextMode }" :inert="settingsOpen || null">
      <header class="bar" :class="{ 'windows-bar': windows }" :data-tauri-drag-region="windows ? undefined : ''">
        <!-- The sidebar's top row moves here while the sidebar is folded away. -->
        <div v-if="!sideDocked" class="lead">
          <span v-if="!windows" class="lights" data-tauri-drag-region></span>
          <button class="icon-btn" type="button" :title="tr('展开侧栏')" :aria-label="tr('展开侧栏')" :aria-expanded="sideFloat" @click="toggleSide"><Icon name="sidebar" :size="16" /></button>
          <ModeSwitch />
        </div>
        <input v-if="renaming" ref="titleInput" v-model="titleDraft" class="title-input" :aria-label="tr('会话名称')" maxlength="120"
          @keydown.enter.prevent="commitRename" @keydown.esc.prevent.stop="cancelTitleRename(true)" @blur="commitRename" />
        <div v-else class="title" :data-tauri-drag-region="windows ? undefined : ''">
          <span v-if="coreReadOnly || state.preview" class="badge">{{ tr('只读预览') }}</span>{{ title }}
        </div>
        <button v-if="origin" class="origin" type="button" @click="openOrigin"><Icon name="hub" :size="13"/>{{ origin.label }}</button>
        <button v-if="archivedHere" class="archive-restore" type="button" :disabled="restoreDisabled" @click="restoreArchived">{{ archivedHere.kind === 'project' ? tr('项目已归档') : tr('会话已归档') }} {{ tr('· 恢复') }}</button>
        <div class="controls">
          <button v-if="coreDesktop ? core.mode === 'act' && core.settings.computerUseEnabled && core.settings.computerUseProvider : state.computerUseEnabled && state.computerUseProvider && !isChat" class="icon-btn" type="button" :title="tr('窗口监视')" :aria-label="tr('窗口监视')" @click="showWindowMonitor"><Icon name="appearance" :size="17" /></button>
          <!-- The core desktop shows requirements in the hub's dock and agents in the sidebar. -->
          <AgentsPanel v-if="!coreDesktop" />
          <div v-if="shownSession" ref="menuRoot" class="session-menu" @keydown="menuKeydown">
            <button ref="menuButton" class="icon-btn" type="button" :aria-label="tr('会话操作')" :title="tr('会话操作')" aria-haspopup="menu" :aria-expanded="menuOpen" @keydown.down.prevent.stop="openMenuFromKeyboard" @keydown.up.prevent.stop="openMenuFromKeyboard" @click="toggleMenu"><Icon name="more" :size="17" /></button>
            <div v-if="menuOpen" ref="menuPanel" class="menu" role="menu" :aria-label="tr('会话操作')" @pointermove="hoverMenuItem">
              <button type="button" role="menuitem" @click="closeMenu(); openFind()"><Icon name="search" :size="14"/>{{ tr('查找') }}<kbd>{{ shortcut('⌘F') }}</kbd></button>
              <button v-if="coreDesktop" type="button" role="menuitem" @click="closeMenu(); coreReload()"><Icon name="refresh" :size="14"/>{{ tr('重新加载界面') }}</button>
              <button type="button" role="menuitem" :disabled="renameDisabled" @click="startRename"><Icon name="pencil" :size="14"/>{{ tr('重命名') }}</button>
              <button type="button" role="menuitem" :disabled="exportDisabled" @click="exportAs('html')"><Icon name="export" :size="14"/>{{ tr('导出 HTML') }}</button>
              <button type="button" role="menuitem" :disabled="exportDisabled" @click="exportAs('md')"><Icon name="export" :size="14"/>{{ tr('导出 Markdown') }}</button>
              <button type="button" role="menuitem" class="danger" :disabled="deleteDisabled" @click="trashShown"><Icon name="trash" :size="14"/>{{ confirmTrash ? tr('确认删除') : tr('删除') }}</button>
            </div>
          </div>
        </div>
      </header>

      <FindBar v-if="findOpen" ref="findBar" :root="inner" :session="sessionKey" :running="liveTurn" @active="findActive = $event" @reveal="revealMatch" @close="closeFind" />
      <div ref="scroller" class="scroll" :class="{ 'with-nav': turns.length >= NAV_MIN }" @scroll.passive="onScroll" @wheel.passive="release" @touchstart.passive="release">
        <div ref="inner" class="thread" :aria-busy="coreDesktop ? coreOpening : changingSession">
          <div v-if="coreDesktop && !hasCoreBridge" class="fatal">
            <h3>{{ tr('核心连接失败') }}</h3><p>{{ tr('当前界面没有 Tauri 连接，无法连接新核心。') }}</p>
            <button class="btn primary" type="button" @click="coreReload">{{ tr('重新加载界面') }}</button>
          </div>
          <div v-else-if="coreDesktop && core.connection === 'error' && !visible.length" class="fatal">
            <h3>{{ tr('核心连接失败') }}</h3><p class="selectable">{{ core.errorText }}</p>
            <button class="btn primary reconnect" type="button" @click="coreReconnect">{{ tr('重新连接') }}</button>
          </div>
          <div v-else-if="coreDesktop && coreOpening && !visible.length" class="hello"><span class="loading">{{ tr('正在读取会话…') }}</span></div>
          <div v-else-if="!coreDesktop && state.exited" class="fatal">
            <h3>{{ state.exited.error ? tr('pi 未能启动') : tr('pi 已退出{0}', state.exited.code != null ? tr('（代码 {0}）', state.exited.code) : "") }}</h3>
            <p v-if="state.exited.error" class="selectable">{{ state.exited.error }}</p>
            <pre v-if="state.stderr.length" class="selectable">{{ state.stderr.slice(-12).join("\n") }}</pre>
            <button class="btn primary" type="button" @click="restart()">{{ tr('重新启动') }}</button>
          </div>

          <div v-else-if="!coreDesktop && state.home && !state.running && !changingSession && !isChat && !activeProjects.length" class="hello">
            <div class="no-project"><p>{{ tr('暂无活动项目') }}</p><button class="btn" type="button" @click="sidebar?.pickFolder()">{{ tr('打开项目') }}</button>
              <button class="btn" type="button" @click="sidebar?.showArchive()">{{ tr('查看归档') }}</button></div>
          </div>
          <div v-else-if="state.preview?.loading" class="hello"><span class="loading">{{ tr('正在读取会话…') }}</span></div>

          <TurnWindow v-for="(group, index) in transcript.groups" :key="group.key"
            :anchor="group.key" :scroller="scroller" :virtual="virtualHistory" :following="stick" :tail="index >= transcript.groups.length - 10"
            :pinned="findActive || group.key === locatedReport || index === transcript.groups.length - 1">
            <template v-for="m in group.messages" :key="m._k">
              <StepsFold v-if="group.plan.value.turns.get(m)" :summary="group.plan.value.turns.get(m)" :open="openTurns.has(group.plan.value.turns.get(m).key)" @toggle="toggleTurn(group.plan.value.turns.get(m).key)" />
              <MessageView v-if="!foldOf(m)?.empty || changes.get(m) || findActive" :located="locatedReport === m._k" :hidden="foldOf(m)?.empty && !changes.get(m)" :finding="findActive" :data-msg="m._k" :msg="m" :show-actions="group.plan.value.actions.has(m)" :settled="!liveTurn" :readonly="coreDesktop ? !coreMessageWritable : !!state.preview" :locked="coreMessageLocked" :chat="coreDesktop && coreActiveRole === 'chat'" :retryable="retryable(m)"
                :cwd="coreDesktop ? coreActiveThread?.cwd || coreActiveProject?.cwd || '' : state.preview?.cwd || state.cwd" :fold="foldOf(m)?.mode || ''" @fork="branchFrom" @edit="editFrom" @retry="retryFrom" @real="actFrom" @quote="composer?.focus()">
                <ChangeSummary v-if="changes.get(m)" :files="changes.get(m)" :cwd="changesCwd" />
              </MessageView>
            </template>
          </TurnWindow>

          <p v-if="coreDesktop && core.noticeText" class="core-request-notice" role="status">{{ core.noticeText }}</p>

          <div v-if="!coreDesktop && state.shell && !state.preview" class="shell-live selectable">
            <div class="cmdline">$ {{ state.shell.command }}<span class="spinner" :aria-label="tr('运行中')"/></div>
            <pre v-if="state.shell.output">{{ state.shell.output }}</pre>
          </div>

          <!-- The manual command of the selected thread, as core reports it: waiting for a slot, or
               running with the output it has produced so far. -->
          <div v-if="coreDesktop && coreActiveShell" class="shell-live selectable">
            <div class="cmdline">$ {{ coreActiveShell.command }}<span v-if="coreActiveShell.state === 'waiting'">{{ tr('排队中') }}</span><span v-else class="spinner" :aria-label="tr('运行中')"/></div>
            <pre v-if="coreActiveShell.output">{{ coreActiveShell.output }}</pre>
          </div>

          <div v-if="coreDesktop && coreTurnError" class="core-turn-error selectable" role="alert">
            <strong>{{ tr('本轮请求失败') }}</strong><p v-if="coreTurnError.text">{{ coreTurnError.text }}</p>
          </div>
          <div v-if="thinkingDots" class="thinking"><CollarLoader /><ThinkingLabel /></div>
        </div>
      </div>

      <!-- Move the same instance so selection, read markers and timers follow the view. -->
      <Teleport v-if="coreDesktop" :to="requirementHost || 'body'" :disabled="!requirementHost">
        <RequirementDock :cards="coreActiveRequirements" :embedded="!!requirementHost" :report-links="reportLinks" @locate="locateReport" />
      </Teleport>
      <ThreadNav @navigate="revealMatch()" :turns="turns" :scroller="scroller" :min="NAV_MIN" />
      <Transition name="jump">
        <button v-if="arrival" class="arrival" type="button" :style="{ bottom: footHeight + (showJump ? 58 : 14) + 'px' }" @click="locateReport(arrival.cardKey)">
          <span class="arrival-name">{{ arrival.label }}</span><span>{{ arrivalState }}</span><Icon :class="arrival.direction" name="arrow-down" :size="14" />
        </button>
      </Transition>
      <Transition name="jump">
        <button v-if="showJump" class="jump" type="button" :style="{ bottom: footHeight + 14 + 'px' }"
          :aria-label="liveTurn ? tr('回到最新消息（正在回复）') : tr('回到最新消息')" @click="toBottom()">
          <span v-if="liveTurn" class="jump-collar" aria-hidden="true"><CollarLoader /></span>
          <Icon v-else name="arrow-down" :size="17" />
        </button>
      </Transition>

      <footer ref="foot" class="foot" :class="{ 'with-nav': turns.length >= NAV_MIN }" :style="{ paddingRight: scrollbarWidth + 'px' }">
        <div class="composer-width">
          <AgentRequestCard v-if="coreDesktop ? coreLeadQuestion : dispatch.requests[0]" :key="coreDesktop ? coreLeadQuestion.key : dispatch.requests[0].key" :request="coreDesktop ? coreLeadQuestion : dispatch.requests[0]" />
          <QuestionCard v-if="coreDesktop && coreQuestion" :key="coreQuestion.id" :card="coreQuestion" />
          <HubCard v-else-if="coreDesktop && coreHubCard" :key="coreHubCard.id" :card="coreHubCard" />
          <template v-if="!coreDesktop && state.hubCards.length && !state.preview">
            <QuestionCard v-if="state.hubCards[0].piDesktopHub === 'question'" :key="state.hubCards[0].id" :card="state.hubCards[0]" />
            <HubCard v-else :key="state.hubCards[0].id" :card="state.hubCards[0]" />
          </template>
          <ApprovalCard v-if="coreDesktop && coreApproval" :key="String(coreApproval.id)" :request="coreApproval" />
          <ApprovalCard v-else-if="!coreDesktop && state.approvals.length" :key="state.approvals[0].id" :request="state.approvals[0]" />
          <SessionPlan v-if="coreDesktop && coreSessionPlan" :plan="coreSessionPlan" :running="coreRunning" />
          <div v-if="emptySession" class="greet">{{ greeting }}</div>
          <Composer v-show="coreDesktop ? !coreReadOnly : !state.preview" ref="composer" :pending-inputs="deferredInputs.size" @review-approval="reviewDialog" @settings="openSettings" />
        </div>
        <div v-if="coreDesktop && coreReadOnly" class="preview-bar" role="status">
          <span class="preview-text">{{ tr('执行线程为只读会话，请在项目主控里追加。') }}</span>
          <button v-if="deferredInputs.size" class="btn" type="button" @click="reviewDialog">{{ tr('待确认 ·') }} {{ deferredInputs.size }}</button>
          <button v-if="origin" class="btn" type="button" @click="openOrigin">{{ tr('返回') }}</button>
        </div>
        <div v-else-if="!coreDesktop && state.preview" class="preview-bar" role="status">
          <span class="preview-text">{{ agentBusy ? tr('「{0}」运行中，此处只读', liveTitle.length > 16 ? liveTitle.slice(0, 16) + '…' : liveTitle) : tr('只读预览') }}</span>
          <button class="btn" type="button" @click="closePreview()">{{ agentBusy ? tr('回到运行中的会话') : tr('返回') }}</button>
          <button class="btn primary" type="button" :disabled="navigationBusy" :title="agentBusy ? tr('当前任务结束后可打开') : ''" @click="openPreviewed">{{ tr('打开此会话') }}</button>
        </div>
        <div class="status">
          <template v-if="coreDesktop && core.connection !== 'ready'">
            <span role="status">{{ coreConnectionLabel }}</span>
            <button v-if="hasCoreBridge && core.connection === 'error' && visible.length" class="link reconnect" type="button" @click="coreReconnect">{{ tr('重新连接') }}</button>
          </template>
          <span v-else-if="coreDesktop && coreActiveThread?.retry" class="live warn" role="status">{{ tr('正在重试（第 {0} 次）', coreActiveThread.retry.attempt) }}</span>
          <span v-else-if="coreDesktop && (coreActiveCompacting || coreActiveThread?.compactionMode)" class="live" role="status">{{ tr('正在压缩上下文…') }}</span>
          <span v-else-if="coreDesktop && coreOpening" role="status">{{ tr('正在打开会话…') }}</span>
          <!-- A working connection says nothing; only a starting Agent is worth a word. -->
          <span v-else-if="coreDesktop && core.agentState === 'connecting'" role="status">{{ coreConnectionLabel }}</span>
          <span v-if="coreDesktop && core.pendingSends.has(core.selectedId)" class="live">{{ tr('正在发送…') }}</span>
          <span v-if="!coreDesktop && state.starting && !state.running">{{ tr('正在启动…') }}</span>
          <span v-else-if="!coreDesktop && waitingForSession" role="status">{{ tr('正在打开会话…') }}</span>
          <span v-if="!coreDesktop && state.compacting" class="live">{{ tr('正在压缩上下文…') }}</span>
          <span v-if="!coreDesktop && state.retry" class="live warn">{{ tr('重试') }} {{ state.retry.attempt }}/{{ state.retry.max }} · {{ state.retry.error }}</span>
          <span v-for="(s, i) in statuses" :key="i">{{ s }}</span>
          <span class="grow" />
          <template v-if="ctx">
            <button v-if="ctx.pct >= 50 && (coreDesktop ? !coreActiveThread?.compactionMode && coreCanCompactThread() : canCompact)" class="link" type="button" :inert="!coreDesktop && changingSession" @click="coreDesktop ? coreCompactThread() : compact()">{{ tr('压缩') }}</button>
          </template>
          <ProviderQuota/>
          <div v-if="coreDesktop || !state.preview" ref="contextAnchor" class="context-anchor">
            <ContextRing :expanded="contextOpen" @open="toggleContext()" />
            <ContextPanel v-if="contextOpen" class="context-pop" @settings="toggleContext(false); openSettings('context')" />
          </div>
        </div>
        <TokenActivity v-if="emptySession && (coreDesktop ? core.mode === 'act' : !isChat)" class="start-activity" compact @open="openSettings('usage')" />
      </footer>
      <NewProjects v-if="coreDesktop ? core.mode === 'act' && !settingsOpen && !coreActiveDraftRequests.length && !coreApproval && !coreLeadQuestion : !isChat" class="corner" :style="{ bottom: (emptySession ? 16 : footHeight + 8) + 'px' }" />
      <!-- Top right of the conversation, clear of the composer and its send button. -->
      <div class="toasts">
        <div v-for="t in shownToasts" :key="t.id" class="toast selectable" :class="t.kind">{{ t.text }}</div>
      </div>
    </main>
    <div class="panel-backdrop" :class="{ shown: sideFloat, blurred: sideFloat }" aria-hidden="true" @pointerdown="sideFloat = false"></div>

    <SettingsDialog v-if="settingsOpen" :initial-section="settingsSection" @close="settingsOpen = false" />
    <UiDialog v-if="activeDialog" :key="activeDialog.id" :req="activeDialog" @defer="deferDialog" />

    <div v-if="state.dropActive" class="drop-overlay" aria-hidden="true">
      <div class="drop-card">
        <span class="drop-icon"><Icon name="attach" :size="26" /></span>
        <strong>{{ tr('松开即可添加') }}</strong>
        <span>{{ (coreDesktop ? coreActiveRole === 'chat' : isChat) ? tr('图片和文本文件会作为附件') : tr('图片作为附件，其他文件和文件夹会附上路径') }}</span>
      </div>
    </div>
  </div>
</template>

<style scoped>
/* Columns come from the script (layoutStyle): the sidebar only while docked. */
.app {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  grid-template-rows: minmax(0, 1fr);
  height: 100%;
}
.app { position: relative; --float-duration: 180ms; }
.app > .side:not(.floating) { grid-area: sidebar; }
.side-resize { position:absolute;z-index:20;top:0;bottom:0;left:calc(var(--sidebar-width) - 3px);width:7px;cursor:col-resize;touch-action:none; }
.side-resize::after { content:"";position:absolute;top:0;bottom:0;left:3px;width:1px;background:transparent;transition:background-color .12s; }
.side-resize:hover::after,.app.resizing .side-resize::after { background:var(--accent);width:2px;left:2px; }
.side-resize:focus-visible { outline:none; }
.side-resize:focus-visible::after { background:var(--focus-ring);width:2px;left:2px; }
.app.resizing { cursor:col-resize;user-select:none; }
.app.resizing :deep(*) { cursor:col-resize !important; }
/* In a window too narrow to dock it, the sidebar floats over the conversation. */
.app > .side.floating { position:absolute;z-index:30;top:0;bottom:0; }
/* It slides in as one solid panel. Fading it would show its text over the conversation before its
   background covers what is below. While closed it stays drawn beyond the edge (inert keeps it out
   of reach), so the first frame is already complete. */
.app > .side.floating {
  left: 0;
  width: var(--sidebar-width);
  transform: translateX(-100%);
  will-change: transform;
  transition: transform var(--float-duration) var(--ease-out), box-shadow var(--float-duration) var(--ease-out);
}
.app > .side.floating.float-open {
  transform: translateX(0);
  box-shadow: 0 0 0 1px var(--line), 0 16px 48px rgba(0,0,0,.2);
}
.panel-backdrop {
  position: absolute;
  inset: 0;
  z-index: 25;
  visibility: hidden;
  pointer-events: none;
  background-color: transparent;
  -webkit-backdrop-filter: blur(0);
  backdrop-filter: blur(0);
  transition: background-color var(--float-duration) var(--ease-out),
    -webkit-backdrop-filter var(--float-duration) var(--ease-out),
    backdrop-filter var(--float-duration) var(--ease-out), visibility 0s var(--float-duration);
}
.panel-backdrop.shown {
  visibility: visible;
  pointer-events: auto;
  background-color: rgb(0 0 0 / 12%);
  transition-delay: 0s;
}
.panel-backdrop.blurred { -webkit-backdrop-filter: blur(4px); backdrop-filter: blur(4px); }
@media (prefers-reduced-motion: reduce) {
  .app > .side.floating, .panel-backdrop { transition: none; }
}
.lead { display:flex;align-items:center;gap:6px;flex:none;min-width:0; }
.lead .lights { width:60px;align-self:stretch; } /* with the bar's 20px padding: the toggle at 86, as in the sidebar */
.lead .icon-btn { width:28px;height:28px; }
.main {
  --panel-inset: 16px;
  grid-area: conversation;
  position: relative;
  display: grid;
  grid-template-rows: auto minmax(0, 1fr) auto;
  grid-template-columns: minmax(0, 1fr);
  min-width: 0;
  min-height: 0;
  z-index: 1;
  background: var(--bg);
  box-shadow: var(--main-raise);
}
.windows-bar { border-top: 1px solid var(--line); }
.bar {
  height: 46px;
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 0 14px 0 20px;
}
.title {
  flex: 1;
  min-width: 0;
  font-weight: 600;
  font-size: 13px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.title .badge { display:inline-block;margin-right:8px;padding:1px 7px;border-radius:6px;background:color-mix(in srgb, var(--accent) 14%, transparent);color:var(--accent);font-size:11px;font-weight:600;vertical-align:1px; }
.title-input { flex:1;min-width:0;height:28px;padding:0 8px;border:1px solid var(--focus-line);border-radius:7px;background:var(--bg-elev);color:var(--fg);font-size:13px;font-weight:600;outline:none;user-select:text; }
.session-menu { position:relative; }
.session-menu .menu { position:absolute;right:0;top:calc(100% + 4px);z-index:30;display:grid;min-width:180px;padding:4px;border:1px solid var(--line-strong);border-radius:11px;background:var(--bg-elev);box-shadow:var(--shadow); }
.session-menu .menu button { display:flex;align-items:center;gap:9px;padding:7px 10px;border-radius:7px;font-size:13px;text-align:left; }
.session-menu .menu button:hover:not(:disabled) { background:var(--bg-hover); }
.session-menu .menu button:disabled { opacity:.45; }
.session-menu .menu kbd { margin-left:auto;color:var(--fg-3);font:11px var(--sans); }
.session-menu .menu .danger { color:var(--err); }
.loading { color:var(--fg-3);font-size:13px; }
.core-request-notice { margin:8px 0;padding:8px 11px;border-radius:8px;background:var(--bg-soft);color:var(--fg-2);font-size:12.5px; }
.core-turn-error { margin:12px 0;padding:10px 12px;border:1px solid color-mix(in srgb, var(--err) 45%, var(--line));border-radius:10px;background:color-mix(in srgb, var(--err) 7%, var(--bg-elev));color:var(--err);font-size:12.5px; }
.core-turn-error strong { font-weight:600; }
.core-turn-error p { margin:5px 0 0;line-height:1.55;white-space:pre-wrap;overflow-wrap:anywhere; }
.shell-live { margin:14px 0;border:1px solid var(--line);border-radius:10px;background:var(--code-bg);overflow:hidden; }
.shell-live .cmdline { display:flex;align-items:center;gap:8px;padding:7px 12px;font:12.5px var(--mono);border-bottom:1px solid var(--line); }
.shell-live pre { margin:0;padding:8px 12px;max-height:320px;overflow:auto;font:12px/1.5 var(--mono);white-space:pre-wrap; }
.shell-live .spinner { width:11px;height:11px;border-radius:50%;border:2px solid var(--line-strong);border-top-color:var(--fg-2);animation:spin .8s linear infinite; }
@keyframes spin { to { transform:rotate(360deg); } }
.preview-bar { max-width:800px;margin:0 auto;padding:10px 24px 0;display:flex;align-items:center;gap:8px;flex-wrap:wrap; }
.preview-bar .preview-text { flex:1;min-width:0;padding:9px 14px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;border-radius:12px;background:var(--bg-soft);color:var(--fg-2);font-size:13px; }
.preview-bar .btn { height:34px;font-size:13px;border-radius:10px; }
.origin { display:inline-flex;align-items:center;gap:5px;flex:none;color:var(--fg-2);font-size:12px;padding:3px 8px;border-radius:6px;background:var(--bg-soft); }
.origin:hover { color:var(--fg); }
.archive-restore { color:var(--fg-2);font-size:12px;padding:3px 7px;border-radius:6px;background:var(--bg-soft); }
.controls {
  display: flex;
  gap: 2px;
  flex: none;
}
.scroll {
  overflow-y: auto;
}
.thread {
  max-width: 800px;
  margin: 0 auto;
  padding: 18px 24px 28px;
}
/* With the conversation rail, keep at least 44px left of the text so the rail never
   covers it; wide windows stay centred as before. */
.scroll.with-nav .thread { margin-left: max(44px, calc((100% - 800px) / 2)); margin-right: auto; }
:root[data-text-size="small"] .thread { font-size: 13px; }
:root[data-text-size="large"] .thread { font-size: 17px; }
.hello {
  display: grid;
  place-items: center;
  height: 52vh;
}
.no-project { text-align:center;color:var(--fg-2); } .no-project button { margin:3px; }
.foot {
  position: relative;
  padding: 0 0 8px;
}
.composer-width { inline-size:100%; max-inline-size:800px; margin-inline:auto; padding-inline:24px; }
/* The composer keeps the same edges as the thread above it. */
.foot.with-nav .composer-width { inline-size:auto; margin-inline:max(44px, calc((100% - 800px) / 2)) auto; }
/* Fade the thread into the page just above the composer, so scrolled content is not cut
   in a hard line behind its rounded top corners. Stops short of the scrollbar. */
.foot::before {
  content: "";
  position: absolute;
  left: 0;
  right: 12px;
  bottom: 100%;
  height: 32px;
  background: linear-gradient(to bottom, color-mix(in srgb, var(--bg) 0%, transparent), var(--bg) 85%);
  pointer-events: none;
}
.corner { position: absolute; right: 16px; z-index: 20; }
.main > .scroll, .main > .foot { transition: opacity .15s ease-out; }
.main.mode-leaving > .scroll, .main.mode-leaving > .foot { opacity: .3; }
.jump { position: absolute; left: 50%; z-index: 15; display: grid; place-items: center; width: 36px; height: 36px; border: 1px solid var(--line-strong); border-radius: 50%;
  background: var(--bg-elev); color: var(--fg); box-shadow: var(--shadow); translate: -50% 0; transition: box-shadow .15s, background-color .15s; }
.jump:hover { background: color-mix(in srgb, var(--fg) 4%, var(--bg-elev)); box-shadow: var(--shadow-lift); }
.arrival { position:absolute;left:50%;z-index:15;display:flex;align-items:center;gap:6px;max-width:min(440px,calc(100% - 48px));height:32px;padding:0 12px;border:1px solid var(--line-strong);border-radius:16px;
  background:var(--bg-elev);color:var(--fg);font-size:12.5px;box-shadow:var(--shadow);translate:-50% 0;transition:background-color .15s; }
.arrival:hover { background:color-mix(in srgb,var(--fg) 4%,var(--bg-elev)); }
.arrival span { flex:none;white-space:nowrap; }
.arrival .arrival-name { flex:0 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis; }
.arrival .up { rotate:180deg; }
.thinking { display: flex; align-items: center; gap: 8px; }
/* The collar loader is 32×20 with its own padding; shrink it to sit inside the round button. */
.jump-collar { display: grid; place-items: center; scale: .72; }
.jump-collar :deep(.collar-loader) { padding: 0; }
.jump-enter-active, .jump-leave-active { transition: opacity .18s ease-out, transform .18s var(--ease-out); }
.jump-enter-from, .jump-leave-to { opacity: 0; transform: translateY(6px) scale(.92); }
/* Empty chat: equal free space above and below the greeting and composer (less above, offsetting the title bar). */
.main.centered { grid-template-rows: auto minmax(0, .8fr) auto minmax(0, 1fr); }
.centered .thread:empty { padding:0; }
.main.centered::after { content: ""; }
 /* On the centred start page the activity hangs below the status line, outside the centring,
   so the composer sits at the same height in chat and code modes. */
.main.centered .start-activity { position: absolute; top: 100%; left: 50%; translate: -50% 0; }
.greet { margin: 0 0 22px; text-align: center; font-size: 24px; font-weight: 500; color: var(--fg); letter-spacing: -.01em; }
.status {
  position: relative;
  padding: 7px max(30px, 50% - 370px) 0;
  display: flex;
  align-items: center;
  gap: 3px 10px;
  flex-wrap: wrap;
  font-size: 11.5px;
  color: var(--fg-3);
  white-space: nowrap;
  min-height: 26px;
}
.context-anchor { display: inline-flex; }
/* Anchor the popover to the full conversation width, even when the composer is capped. */
.context-pop { position: absolute; z-index: 20; right: var(--panel-inset); bottom: calc(100% + 1px); }
.status .grow {
  flex: 1;
}
.status .live {
  animation: pulse 1.6s infinite;
}
.status .warn {
  color: var(--warn);
  overflow: hidden;
  text-overflow: ellipsis;
}
.link {
  color: var(--accent);
  font-size: 11.5px;
}
.fatal {
  margin: 40px auto;
  max-width: 520px;
  padding: 18px;
  border: 1px solid var(--line);
  border-radius: 14px;
  background: var(--bg-elev);
}
.fatal h3 {
  margin: 0 0 6px;
  font-size: 15px;
}
.fatal p {
  margin: 0 0 10px;
  color: var(--fg-2);
}
.fatal pre {
  background: var(--code-bg);
  border-radius: 8px;
  font-size: 11.5px;
  max-height: 200px;
  white-space: pre-wrap;
  margin-bottom: 14px;
}
.drop-overlay { position:fixed;inset:0;z-index:70;display:grid;place-items:center;padding:14px;background:color-mix(in srgb, var(--bg) 72%, transparent);backdrop-filter:blur(3px);pointer-events:none;animation:fade .12s ease-out; }
.drop-overlay::before { content:"";position:absolute;inset:12px;border:2px dashed color-mix(in srgb, var(--accent) 70%, transparent);border-radius:18px; }
.drop-card { display:grid;justify-items:center;gap:6px;padding:26px 34px;border-radius:18px;background:var(--bg-elev);box-shadow:var(--shadow);text-align:center; }
.drop-card strong { font-size:16px; }
.drop-card span:last-child { font-size:12.5px;color:var(--fg-3); }
.drop-icon { display:grid;place-items:center;width:52px;height:52px;margin-bottom:4px;border-radius:15px;background:color-mix(in srgb, var(--accent) 14%, transparent);color:var(--accent); }
@keyframes fade { from { opacity:0; } }
.toasts {
  position: absolute;
  top: 54px; /* below the 46px title bar */
  right: 16px;
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 8px;
  z-index: 60;
  max-width: min(380px, calc(100% - 32px));
}
.main:has(> .find) .toasts { top: 98px; } /* below the find bar, which can reach the right edge in a narrow window */
.toast {
  padding: 9px 13px;
  border-radius: 10px;
  background: var(--bg-elev);
  border: 1px solid var(--line-strong);
  box-shadow: var(--shadow);
  font-size: 13px;
}
.toast.error {
  border-color: var(--err);
  color: var(--err);
}
.toast.warning {
  border-color: var(--warn);
}
</style>
