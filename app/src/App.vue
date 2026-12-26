<script setup>
import { shortcut, primaryKey, windows } from "./lib/platform.js";
import { locale, threadName, tr } from "./lib/i18n.js";
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from "vue";
import { openUrl } from "@tauri-apps/plugin-opener";
import Sidebar from "./components/Sidebar.vue";
import ArchivePage from "./components/ArchivePage.vue";
import SearchPalette from "./components/SearchPalette.vue";
import SettingsDialog from "./components/SettingsDialog.vue";
import Icon from "./components/Icon.vue";
import NewProjects from "./components/NewProjects.vue";
import FileRefs from "./components/FileRefs.vue";
import ThreadNav from "./components/ThreadNav.vue";
import TurnWindow from "./components/TurnWindow.vue";
import { unshownTurnError, useTranscript } from "./lib/transcript.js";
import { reportTargets } from "./lib/threadNav.js";
import { endedRounds, placeRounds, roundBoards, roundStates } from "./lib/rounds.js";
import { needsUser, plainPermission, requirementTally, requirementWait } from "./lib/coreActivity.js";
import { notices } from "./lib/notices.js";
import { pickGreeting, pickEnglishGreeting } from "./lib/greetings.js";
import ProviderQuota from "./components/ProviderQuota.vue";
import ContextPanel from "./components/ContextPanel.vue";
import MessageView from "./components/MessageView.vue";
import TokenActivity from "./components/TokenActivity.vue";
import Composer from "./components/Composer.vue";
import UiDialog from "./components/UiDialog.vue";
import ChangeSummary from "./components/ChangeSummary.vue";
import FindBar from "./components/FindBar.vue";
import PreviewPane from "./components/PreviewPane.vue";
import TurnTail from "./components/TurnTail.vue";
import { closePreview, preview } from "./lib/preview.js";
import ApprovalCard from "./components/ApprovalCard.vue";
import HubCard from "./components/HubCard.vue";
import QuestionCard from "./components/QuestionCard.vue";
import ContextRing from "./components/ContextRing.vue";
import { isIdeaHandoff } from "./lib/makeReal.js";
import AgentRequestCard from "./components/AgentRequestCard.vue";
import { openWindowMonitor } from "./lib/computerUse.js";
import { preferences } from "./lib/preferences.js";
import StepsFold from "./components/StepsFold.vue";
import SessionPlan from "./components/SessionPlan.vue";
import CollarLoader from "./components/CollarLoader.vue";
import CliHead from "./components/CliHead.vue";
import CliWorking from "./components/CliWorking.vue";
import ThinkingLabel from "./components/ThinkingLabel.vue";
import RequirementDock from "./components/RequirementDock.vue";
import { watchCapabilities } from "./lib/coreCapabilities.js";
import {
  bootCore, core, coreActableAnswers, coreActiveCompacting, coreActiveUsage, coreCanCompactThread, coreCompactThread,
  coreActiveDraftRequests, coreActiveProject, coreActiveRequirements, coreRequirementHubId, coreActiveRole,
  coreActiveShell, coreActiveThread, coreActiveTurnError, coreCliHead, coreThreadCli, coreArchiveProject, coreArchiveSession, coreArchivedProject,
  coreDeleteSession, coreEditQuestion, coreExportSession, coreForkAnswer, coreHandoffAnswer, coreLeadQuestions,
  coreLoadComputerUse, coreLoadSettings, coreMessages, coreNewHub, coreOpenThread, coreOpening,
  corePermissionRequests, coreProjectArchived, coreProjectUsable, coreReadOnly, coreReconnect, coreRefreshWorkspace,
  coreReload, coreRenameSession, coreRequestThreadName, coreRetryAnswer, coreRetryPending, coreRunning,
  coreSelectThread, coreThreadMessageLocked, coreThreadWritable, coreToast, disposeCore, hasCoreBridge,
} from "./lib/coreDesktop.js";
import { loadBrowser } from "./lib/browserSettings.js";

const sidebar = ref(null);
const requirementHost = computed(() => sidebar.value?.requirementHost);
const settingsOpen = ref(false);
const searchOpen = ref(false);
const archiveOpen = ref(false);
const settingsSection = ref("appearance");
function openSettings(section = "appearance") {
  settingsSection.value = section;
  settingsOpen.value = true;
  coreLoadSettings();
}
const archivedHere = computed(() => {
  const thread = coreActiveThread.value;
  if (!thread) return null;
  // A whole archived project is restored from its registration; a single session inside it stays
  // archived until the project is back.
  if (coreProjectArchived(thread)) return { kind:"project", projectId:coreArchivedProject(thread)?.id ?? thread.projectId ?? null };
  return thread.archived ? { kind:"session", threadId:thread.threadId } : null;
});
const restoreDisabled = computed(() => {
  const here = archivedHere.value;
  if (!here) return true;
  return here.kind === "project"
    ? here.projectId == null || core.projectArchiveBusy.has(String(here.projectId))
    : !coreActiveThread.value?.sessionRef || core.sessionBusy.has(core.selectedId);
});
const dropActive = ref(false); // files are being dragged over the window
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
// The context card opens from the ring in the composer (the status line of a read-only thread) and closes on a click elsewhere,
// Escape, or another conversation.
const contextOpen = ref(false);
function toggleContext(open = !contextOpen.value, restoreFocus = false) {
  contextOpen.value = open;
  if (!open && restoreFocus) nextTick(() => contextAnchor.value?.querySelector(".ring")?.focus());
}
function contextOutside(e) { if (!contextAnchor.value?.contains(e.target)) contextOpen.value = false; }
watch(contextOpen, on => on ? document.addEventListener("pointerdown", contextOutside, true) : document.removeEventListener("pointerdown", contextOutside, true));
watch(() => core.selectedId, () => { contextOpen.value = false; archiveOpen.value = false; });
function toggleSide() {
  if (sideDocked.value) { sideOpen.value = false; keep("sidebar", false); }
  else if (sideFloat.value) sideFloat.value = false;
  else if (sideFits.value) { sideOpen.value = true; keep("sidebar", true); }
  else sideFloat.value = true;
}
// A conversation picked in the floating sidebar replaces it.
watch(() => core.selectedId, () => { sideFloat.value = false; });

// The sidebar's width: drag its right edge, arrow keys on the edge, double-click to reset.
function savedSideWidth() {
  try { const w = Number(localStorage.getItem("sidebarWidth")); return w >= SIDE_MIN && w <= SIDE_MAX ? w : null; } catch { return null; }
}
const sideWidth = ref(savedSideWidth());
const sideDragging = ref(false);
// The width it asks for (dragged, or a quarter of the window), then what is left beside the conversation.
const sideWant = computed(() => sideWidth.value ?? Math.round(Math.min(280, Math.max(SIDE_MIN, winW.value * .25 - 30))));
const sideW = computed(() => sideDocked.value
  ? Math.max(SIDE_MIN, Math.min(sideWant.value, winW.value - MAIN_MIN))
  : Math.min(Math.max(sideWant.value, 260), winW.value - 48)); // floating: wide enough to cover the title bar's own toggle and switch
// The file card takes what the conversation can spare, and lies over it when that is too little.
const PREVIEW_MIN = 320;
const previewWidth = ref((() => { try { return Number(localStorage.getItem("previewWidth")) || null; } catch { return null; } })());
const previewOpen = computed(() => preview.tabs.length > 0);
const previewRoom = computed(() => winW.value - (sideDocked.value ? sideW.value : 0) - MAIN_MIN);
const previewDocked = computed(() => previewOpen.value && previewRoom.value >= PREVIEW_MIN);
// Lying over the conversation, the card makes way for the one the user goes to.
const uncover = () => { if (previewOpen.value && !previewDocked.value) closePreview(); };
watch(() => core.selectedId, uncover);
const previewW = computed(() => Math.max(PREVIEW_MIN, Math.min(previewWidth.value ?? (preview.tabs.find(tab => tab.key === preview.active)?.kind === "thread" ? 440 : Math.round(winW.value * .36)), previewRoom.value)));
const layoutStyle = computed(() => ({
  // Folded away, the sidebar leaves the bar to the window buttons, which stand a little higher.
  "--bar-height": sideDocked.value ? "46px" : "34px",
  "--sidebar-width": sideW.value + "px",
  "--preview-width": previewW.value + "px",
  gridTemplateColumns: [sideDocked.value && sideW.value + "px", "minmax(0, 1fr)", previewDocked.value && previewW.value + "px"].filter(Boolean).join(" "),
  gridTemplateAreas: '"' + [sideDocked.value && "sidebar", "conversation", previewDocked.value && "preview"].filter(Boolean).join(" ") + '"',
}));
function setPreviewWidth(w, save = true) {
  previewWidth.value = w == null ? null : Math.round(Math.max(PREVIEW_MIN, Math.min(previewRoom.value, w)));
  if (!save) return;
  try { previewWidth.value ? localStorage.setItem("previewWidth", previewWidth.value) : localStorage.removeItem("previewWidth"); } catch {}
}
function startPreviewDrag(e) {
  if (e.button !== 0) return;
  e.preventDefault();
  const handle = e.currentTarget;
  handle.setPointerCapture(e.pointerId);
  sideDragging.value = true;
  const move = ev => setPreviewWidth(innerWidth - ev.clientX, false);
  const end = () => {
    sideDragging.value = false;
    for (const [type, listener] of [["pointermove", move], ["pointerup", end], ["pointercancel", end]]) handle.removeEventListener(type, listener);
    setPreviewWidth(previewWidth.value);
  };
  for (const [type, listener] of [["pointermove", move], ["pointerup", end], ["pointercancel", end]]) handle.addEventListener(type, listener);
}
function previewKey(e) {
  const step = e.shiftKey ? 48 : 16;
  if (e.key === "ArrowLeft") setPreviewWidth(previewW.value + step);
  else if (e.key === "ArrowRight") setPreviewWidth(previewW.value - step);
  else return;
  e.preventDefault();
}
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

const deferredInputs = reactive(new Set());
const inputRequests = computed(() => core.requests.filter(entry => entry.method === "user/input"));
watch(inputRequests, entries => {
  for (const id of deferredInputs) {
    if (!entries.some(entry => entry.id === id)) deferredInputs.delete(id);
  }
});
const activeDialog = computed(() => {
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
  deferredInputs.add(activeDialog.value.id);
}
function reviewDialog() {
  deferredInputs.delete(deferredInputs.values().next().value);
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
  return core.selectedId ? JSON.stringify(["core", core.selectedId]) : null;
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

const title = computed(() => threadName(coreActiveThread.value?.name) || tr('新对话'));
// Keep the composer anchored to the displayed conversation while the next one loads.
// A hub opened from an older chat starts with that chat's text, which stays out of view (makeReal.js).
const inHub = computed(() => coreActiveRole.value === "hub");
const roundCache = new Map();
const placed = computed(() => inHub.value
  ? placeRounds(coreMessages.value, coreActiveRequirements.value, core.selectedId, roundCache)
  : { messages: coreMessages.value, targets: new Map() });
const openingHandoff = computed(() => {
  const first = inHub.value && coreMessages.value.find(m => m.role === "user");
  return first && isIdeaHandoff(first) && first.itemId === coreMessages.value.find(m => m.itemId)?.itemId ? first : null;
});
const visible = computed(() => placed.value.messages.filter(m => m.role !== "system" && m.role !== "toolResult" && !(m === openingHandoff.value)));
const boards = computed(() => roundBoards(visible.value));
// How the tasks of this conversation stand, in the title bar. A click lists them in the sidebar.
const tally = computed(() => requirementTally(coreActiveRequirements.value, core.requests).map(([state, count]) => ({ state, text: ({
  wait: tr('{0} 个待确认', count), running: tr('{0} 个进行中', count), failed: tr('{0} 个没做完', count), interrupted: tr('{0} 个已中断', count),
  stopped: tr('{0} 个已停止', count), done: tr('{0} 个已完成', count) })[state] ?? state })));
function showTasks() {
  archiveOpen.value = false;
  sidebar.value?.showTasks();
  if (!sideShown.value) toggleSide();
}
// Empty means nothing was said yet, hidden handoff included, and no handoff is on its way.
const emptySession = computed(() => !coreRunning.value && !coreActiveDraftRequests.value.length && (!inHub.value || !coreActiveRequirements.value.length) && !coreMessages.value.some(m => m.role === "user" || m.role === "assistant"));
// Re-picked when the empty chat appears and when the window comes back, so a time slot change shows up.
const greetingTime = ref(new Date());
const greeting = computed(() => locale.value === "en" ? pickEnglishGreeting(greetingTime.value) : pickGreeting(greetingTime.value));
const refreshGreeting = () => { greetingTime.value = new Date(); };
function onWindowFocus() {
  refreshGreeting();
  coreLoadComputerUse();
  coreRefreshWorkspace();
  loadBrowser();
}
watch(emptySession, (shown) => { if (shown) refreshGreeting(); });

// One entry per question asked, for the navigation rail of long conversations.
const turns = computed(() => transcript.value.groups.flatMap(group => group.navigation.value));
const NAV_MIN = 5; // rounds before the left rail appears; the thread then keeps room for it
// Core's retry belongs to the trailing item of the conversation on screen when that item is a
// failed answer: a newer question has already superseded it. Only while that conversation may be
// written to and nothing else is going on in it.
const coreLastItem = computed(() => [...coreMessages.value].reverse().find(m => m.itemId != null && (m.role === "user" || m.role === "assistant")));
const coreMessageWritable = computed(() => coreThreadWritable(core.selectedId));
const coreMessageLocked = computed(() => coreThreadMessageLocked(core.selectedId));
const retryable = m => m === coreLastItem.value && m.role === "assistant" && m.stopReason === "error" && !coreRunning.value &&
    coreMessageWritable.value && !coreRetryPending(m.threadId, m.itemId);
// Changed files per finished turn; the turn still running is summarized once it settles.
const changes = computed(() => {
  // Core reports what a turn changed on its own answer; the summary follows that item.
  const turns = new Map();
  for (const m of visible.value) if (m.fileChanges?.length) turns.set(m, m.fileChanges);
  return turns;
});
// The directory the changed files of a message are shown relative to.
const changesCwd = computed(() => coreActiveThread.value?.cwd || coreActiveProject.value?.cwd || '');

// Finished turns fold their working steps into one row (lib/steps.js), unless the setting keeps them open.
const liveTurn = computed(() => coreRunning.value);
const transcript = useTranscript(visible, liveTurn, () => ({
  compact: preferences.transcript === "compact",
  fold: preferences.steps !== "open",
}));
// A card that grows above the reader must not move what is being read; TurnWindow sees to that.
const virtualHistory = computed(() => inHub.value || transcript.value.groups.length >= 20);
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
const arrivalState = computed(() => arrival.value && ({ done: tr('已完成'), wait: tr('待批准'), interrupted: tr('已中断') }[arrival.value.status] ?? tr('没做完')));
watch(() => roundStates(core.requirements), (now, before) => {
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

// The same for a command that waits for a yes in a card out of sight.
const gates = computed(() => inHub.value ? coreActiveRequirements.value.filter(card => plainPermission(requirementWait(card, core.requests)) && needsUser(card, core.requests)) : []);
let gated = new Set();
watch(gates, now => {
  const waiting = new Set(now.map(card => card.cardKey)), known = new Set(arrivals.value.map(entry => entry.cardKey + entry.status));
  const fresh = now.filter(card => !gated.has(card.cardKey) && !known.has(card.cardKey + "wait"))
    .map(card => ({ cardKey: card.cardKey, hubId: core.selectedId, status: "wait", label: [card.project?.name, card.title].filter(Boolean).join(" · ") }));
  const kept = arrivals.value.filter(entry => entry.status !== "wait" || waiting.has(entry.cardKey));
  gated = waiting;
  if (!fresh.length && kept.length === arrivals.value.length) return;
  arrivals.value = [...kept, ...fresh];
  checkArrivals();
});

let reportNavigation = 0;
async function locateReport(cardKey, hubId = coreRequirementHubId.value) {
  if (!hubId) return;
  const navigation = ++reportNavigation;
  uncover();
  sideFloat.value = false;
  archiveOpen.value = false;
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
  // Nothing to scroll: the end is in view, so no scroll event will say so.
  if (root.scrollHeight <= root.clientHeight) stick.value = true;
  const offset = target.getBoundingClientRect().top - root.getBoundingClientRect().top;
  const instant = virtualHistory.value || matchMedia("(prefers-reduced-motion: reduce)").matches;
  root.scrollTo({ top: root.scrollTop + offset - (findOpen.value ? 64 : 18), behavior: instant ? "instant" : "smooth" });
  reportTimer = setTimeout(clearLocatedReport, 1800);
}
const planFor = m => transcript.value.byMessage.get(m)?.plan.value;
// Turns the user switched, by their first answer's key. They start folded, but open in a terminal.
const switchedTurns = reactive(new Set());
const turnOpen = key => switchedTurns.has(key) !== !!coreThreadCli(coreActiveThread.value);
const foldOf = m => { const f = planFor(m)?.fold.get(m); return f && !turnOpen(f.turn) ? f : null; };
const toggleTurn = key => { if (!switchedTurns.delete(key)) switchedTurns.add(key); };

const coreTurnError = computed(() => unshownTurnError(coreActiveTurnError.value, visible.value, m => !foldOf(m)?.empty));

// A lead and its workers belong to a requirement and are put away with it.
const archivable = computed(() => ["hub", "chat", "act"].includes(coreActiveThread.value?.role || "chat") && !!coreActiveThread.value?.sessionRef && !coreActiveThread.value.archived && !archivedHere.value);
// The session the title bar acts on: the live one or the one being previewed.
const shownSession = computed(() => coreActiveThread.value ? {
    threadId:coreActiveThread.value.threadId,
    sessionRef:coreActiveThread.value.sessionRef,
    path:coreActiveThread.value.threadId,
    cwd:coreActiveThread.value.cwd || "",
    name:coreActiveThread.value.name,
  } : null);
// A session a hub requirement started links back: a project lead to its hub conversation, a worker to its lead.
const origin = computed(() => {
  const id = core.selectedId;
  if (!id || !["lead", "worker"].includes(coreActiveRole.value)) return null;
  const requirement = core.requirements.find(r => r.leadThreadId === id || (r.workers || []).some(w => w.threadId === id));
  const worker = coreActiveRole.value === "worker";
  const to = worker ? requirement?.leadThreadId : coreRequirementHubId.value;
  if (!to || !core.threads.some(thread => thread.threadId === to && thread.role === (worker ? "lead" : "hub"))) return null;
  return { label: worker ? tr('项目主控') : tr('中控对话'), to };
});
function openOrigin() {
  if (origin.value?.to) coreSelectThread(origin.value.to);
}
const menuOpen = ref(false), confirmTrash = ref(false), renaming = ref(false), titleDraft = ref(""), titleInput = ref(null), menuRoot = ref(null);
const menuButton = ref(null), menuPanel = ref(null);
let menuReturnFocus = null, titleReturnFocus = null, renameThreadId = "", renameSelectionId = "", savingTitle = false;
const coreManageable = computed(() => !!coreActiveThread.value?.sessionRef && !coreActiveThread.value?.local);
const renameDisabled = computed(() => !coreManageable.value || coreRunning.value || coreOpening.value || core.sessionBusy.has(core.selectedId));
const exportDisabled = computed(() => !coreManageable.value || core.sessionBusy.has(core.selectedId));
const deleteDisabled = computed(() => !coreManageable.value || coreRunning.value || coreOpening.value || core.sessionBusy.has(core.selectedId));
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
  if (shownSession.value?.threadId !== renameThreadId || core.selectedId !== renameSelectionId) { renaming.value = false; return; }
  const name = titleDraft.value.trim();
  if (!name || name === title.value || !shownSession.value) { renaming.value = false; return; }
  savingTitle = true;
  try {
    await coreRenameSession(renameThreadId, name);
  } finally { savingTitle = false; renaming.value = false; titleReturnFocus = null; }
}
function cancelTitleRename(restore = false) {
  if (savingTitle) return;
  const target = titleReturnFocus;
  const same = shownSession.value?.threadId === renameThreadId && core.selectedId === renameSelectionId;
  renaming.value = false; titleReturnFocus = null;
  if (restore && same) nextTick(() => target?.isConnected && target.focus({ preventScroll:true }));
}
async function exportAs(format) {
  closeMenu();
  await coreExportSession(shownSession.value?.threadId, format);
}
async function trashShown() {
  if (deleteDisabled.value) return;
  if (!confirmTrash.value) { confirmTrash.value = true; return; }
  closeMenu();
  if (!shownSession.value) return;
  await coreDeleteSession(shownSession.value.threadId);
}
async function restoreArchived() {
  const here = archivedHere.value;
  if (!here || restoreDisabled.value) return;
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
  if (fold && !turnOpen(fold.turn)) toggleTurn(fold.turn);
}
function openFind() { if (findOpen.value) findBar.value?.focus(); else findOpen.value = true; }
function closeFind() { findActive.value = false; findOpen.value = false; composer.value?.focus(); }

const thinkingDots = computed(() => {
  if (!coreRunning.value) return false;
  const last = visible.value.findLast(m => !m.round);
  return !last || last.role !== "assistant" || !(last.content || []).some(block => block?.type === "text" && block.text);
});

// The box a terminal opens with: who is at work, on what model and where.
const cli = computed(() => coreCliHead(coreActiveThread.value, visible.value));

const ctx = computed(() => {
  const usage = coreActiveUsage.value?.contextUsage;
  return usage?.contextWindow > 0 && Number.isFinite(usage.tokens)
    ? { pct:Math.round(usage.tokens / usage.contextWindow * 100) } : null;
});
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
// What a card in this conversation or one at the foot of the sidebar already asks is not asked twice.
const askedElsewhere = computed(() => new Set([
  ...gates.value.filter(card => reportLinks.value.has(card.cardKey)).map(card => requirementWait(card, core.requests).id),
  ...(sideShown.value ? notices.value.filter(notice => notice.request).map(notice => notice.request.id) : []),
]));
// What the conversation in the card beside asks, a lead's workers included, is asked there: that is
// where the user is talking to it, and a narrow window has nothing else in sight. Next to the page a
// task card that asks already stays the one place.
const besideThreads = computed(() => {
  const tab = previewOpen.value && preview.tabs.find(entry => entry.key === preview.active);
  if (!tab?.threadId) return new Set();
  const led = core.requirements.find(entry => String(entry.leadThreadId) === tab.threadId);
  return new Set([tab.threadId, ...(led?.workers ?? []).map(worker => worker.threadId)]);
});
const asksBeside = request => besideThreads.value.has(request.params?.threadId) && !(previewDocked.value && askedElsewhere.value.has(request.id));
const approvalsBeside = computed(() => corePermissionRequests.value.filter(asksBeside));
const askedHere = computed(() => corePermissionRequests.value.filter(request => !askedElsewhere.value.has(request.id) && !asksBeside(request)));
const coreApproval = computed(() => askedHere.value[0] || null);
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
// A project lead's question is a background one and shows in every view.
const coreLeadQuestion = computed(() => leadQuestion(coreLeadQuestions.value.find(request => !asksBeside(request))));
const asked = computed(() => ({ question: leadQuestion(coreLeadQuestions.value.find(asksBeside)), approval: approvalsBeside.value[0] || null, more: approvalsBeside.value.length - 1 }));
function leadQuestion(request) {
  if (!request) return null;
  const question = request.question;
  return {
    key: `core:${String(request.id)}`,
    question: question.text,
    options: (question.options || []).map(option => option.label),
    source: question.source ? tr('{0} · 项目主控', question.source) : coreRequestThreadName(request),
    coreRequest: request,
  };
}
const coreConnectionLabel = computed(() => {
  if (!hasCoreBridge) return tr('核心连接失败');
  if (core.connection === "ready") return tr('Agent 连接中');
  if (core.connection === "error") return tr('核心连接失败');
  return tr('正在连接核心');
});
function showWindowMonitor() {
  openWindowMonitor().catch(error => {
    coreToast(String(error), "error");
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
// Only an explicit send resumes following. Streaming chunks, tool results and history
// snapshots can all add messages while the user is reading earlier turns.
watch(() => core.pendingSends.has(core.selectedId) || core.pendingShellRuns.has(core.selectedId),
  sending => { if (sending) toBottom(); });
function focusNewComposer() {
  archiveOpen.value = false;
  searchOpen.value = false;
  sideFloat.value = false;
  nextTick(() => composer.value?.focus());
}
watch(() => core.selectedId, id => {
  if (renaming.value && id !== renameSelectionId) { renaming.value = false; titleReturnFocus = null; }
  nextTick(() => composer.value?.focus());
});
// Shown while reading earlier messages: the collar turns while a reply is still coming, an arrow once it is done.
const showJump = computed(() => !stick.value && visible.value.length > 0);

async function editFrom(message) {
  const branch = await coreEditQuestion(message);
  // Only a branch the user is still here to enter gets the ordinary scroll.
  if (!branch?.entered) return;
  await nextTick();
  if (core.selectedId !== branch.threadId) return;
  scroller.value.scrollTop = scroller.value.scrollHeight;
}

async function branchFrom(message) {
  const branch = await coreForkAnswer(message);
  // Only a branch the user is still here to enter gets the ordinary scroll and focus.
  if (!branch?.entered) return;
  await nextTick();
  if (core.selectedId !== branch.threadId) return;
  scroller.value.scrollTop = scroller.value.scrollHeight;
  composer.value?.focus();
}

const retryFrom = message => coreRetryAnswer(message);
const actFrom = message => coreHandoffAnswer(message);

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
  bootCore().catch(() => {});
  workspaceTimer = setInterval(() => {
    if (document.visibilityState === "visible") coreRefreshWorkspace();
  }, 10000);
});
onBeforeUnmount(() => {
  closeMenu();
  clearInterval(workspaceTimer);
  disposeCore();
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
    if (!searchOpen.value && !archiveOpen.value) openFind();
    return;
  }
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
    e.preventDefault();
    searchOpen.value = !searchOpen.value;
    return;
  }
  if (searchOpen.value) return;
  if (e.key === "Escape" && archiveOpen.value && !e.defaultPrevented) {
    archiveOpen.value = false;
    return;
  }
  if (e.key === "Escape" && sideFloat.value && !e.defaultPrevented) {
    sideFloat.value = false;
    return;
  }
  if (e.key === "Escape" && previewOpen.value && !previewDocked.value && !settingsOpen.value && !e.defaultPrevented) {
    closePreview();
    return;
  }
  if (e.key === "Escape" && contextOpen.value && !e.defaultPrevented) {
    toggleContext(false, true);
    return;
  }
  if (primaryKey(e) && e.key.toLowerCase() === "n") {
    e.preventDefault();
    coreNewHub();
    focusNewComposer();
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
    <Sidebar v-show="sideShown || !sideFits" ref="sidebar" :class="{ floating: sideFloat || !sideFits, 'float-open': sideFloat }" :inert="settingsOpen || !sideShown || null" @settings="openSettings" @toggle="toggleSide" @compose="focusNewComposer"
      :archive-open="archiveOpen" @search="searchOpen = true" @archive="archiveOpen = !archiveOpen; sideFloat = false" @open="archiveOpen = false; sideFloat = false" @locate="locateReport($event.cardKey, $event.hubId)" />
    <div v-if="sideDocked" class="side-resize" role="separator" aria-orientation="vertical" :aria-label="tr('调整侧栏宽度')" tabindex="0"
      :aria-valuemin="SIDE_MIN" :aria-valuemax="SIDE_MAX" :aria-valuenow="sideWidth ?? undefined"
      @pointerdown="startSideDrag" @dblclick="setSideWidth(null)" @keydown="sideKey"></div>
    <FileRefs />

    <main class="main surface" :class="{ centered: emptySession, alone: !sideDocked }" :inert="settingsOpen || searchOpen || null">
      <ArchivePage v-if="archiveOpen" @close="archiveOpen = false">
        <template v-if="!sideDocked" #lead>
          <div class="lead"><span v-if="!windows" class="lights" data-tauri-drag-region></span>
            <button class="icon-btn" type="button" :title="tr('展开侧栏')" :aria-label="tr('展开侧栏')" :aria-expanded="sideFloat" @click="toggleSide"><Icon name="sidebar" :size="16" /></button></div>
        </template>
      </ArchivePage>
      <header class="bar" :inert="archiveOpen || null" :data-tauri-drag-region="windows ? undefined : ''">
        <!-- The sidebar's top row moves here while the sidebar is folded away. -->
        <div v-if="!sideDocked" class="lead">
          <span v-if="!windows" class="lights" data-tauri-drag-region></span>
          <button class="icon-btn" type="button" :title="tr('展开侧栏')" :aria-label="tr('展开侧栏')" :aria-expanded="sideFloat" @click="toggleSide"><Icon name="sidebar" :size="16" /></button>
        </div>
        <input v-if="renaming" ref="titleInput" v-model="titleDraft" class="title-input" :aria-label="tr('会话名称')" maxlength="120"
          @keydown.enter.prevent="commitRename" @keydown.esc.prevent.stop="cancelTitleRename(true)" @blur="commitRename" />
        <div v-else class="title" :data-tauri-drag-region="windows ? undefined : ''">
          {{ title }}
        </div>
        <span v-if="cli" class="cli-name"><span aria-hidden="true">&gt;_</span> {{ cli.name }}</span>
        <button v-if="tally.length" class="tally" type="button" :title="tr('在侧栏查看')" @click="showTasks"><span v-for="{ state, text } in tally" :key="state" :class="state"><i aria-hidden="true" />{{ text }}</span></button>
        <button v-if="origin" class="origin" type="button" @click="openOrigin"><Icon name="hub" :size="13"/>{{ origin.label }}</button>
        <button v-if="archivedHere" class="archive-restore" type="button" :disabled="restoreDisabled" @click="restoreArchived">{{ archivedHere.kind === 'project' ? tr('项目已归档') : tr('会话已归档') }} {{ tr('· 恢复') }}</button>
        <div class="controls">
          <button v-if="core.settings.computerUseEnabled && core.settings.computerUseProvider" class="icon-btn" type="button" :title="tr('窗口监视')" :aria-label="tr('窗口监视')" @click="showWindowMonitor"><Icon name="appearance" :size="17" /></button>
          <button v-if="archivable" class="icon-btn" type="button" :title="tr('归档')" :aria-label="tr('归档')" :disabled="core.sessionBusy.has(core.selectedId)" @click="coreArchiveSession(core.selectedId, true)"><Icon name="archive" :size="16" /></button>
          <div v-if="shownSession" ref="menuRoot" class="session-menu" @keydown="menuKeydown">
            <button ref="menuButton" class="icon-btn" type="button" :aria-label="tr('会话操作')" :title="tr('会话操作')" aria-haspopup="menu" :aria-expanded="menuOpen" @keydown.down.prevent.stop="openMenuFromKeyboard" @keydown.up.prevent.stop="openMenuFromKeyboard" @click="toggleMenu"><Icon name="more" :size="17" /></button>
            <div v-if="menuOpen" ref="menuPanel" class="menu" role="menu" :aria-label="tr('会话操作')" @pointermove="hoverMenuItem">
              <button type="button" role="menuitem" @click="closeMenu(); openFind()"><Icon name="search" :size="14"/>{{ tr('查找') }}<kbd>{{ shortcut('⌘F') }}</kbd></button>
              <button type="button" role="menuitem" @click="closeMenu(); coreReload()"><Icon name="refresh" :size="14"/>{{ tr('重新加载界面') }}</button>
              <button type="button" role="menuitem" :disabled="renameDisabled" @click="startRename"><Icon name="pencil" :size="14"/>{{ tr('重命名') }}</button>
              <button type="button" role="menuitem" :disabled="exportDisabled" @click="exportAs('html')"><Icon name="export" :size="14"/>{{ tr('导出 HTML') }}</button>
              <button type="button" role="menuitem" :disabled="exportDisabled" @click="exportAs('md')"><Icon name="export" :size="14"/>{{ tr('导出 Markdown') }}</button>
              <button type="button" role="menuitem" class="danger" :disabled="deleteDisabled" @click="trashShown"><Icon name="trash" :size="14"/>{{ confirmTrash ? tr('确认删除') : tr('删除') }}</button>
            </div>
          </div>
        </div>
      </header>

      <FindBar v-if="findOpen" ref="findBar" :root="inner" :session="sessionKey" :running="liveTurn" @active="findActive = $event" @reveal="revealMatch" @close="closeFind" />
      <div ref="scroller" class="scroll" :inert="archiveOpen || null" :class="{ 'with-nav': turns.length >= NAV_MIN, terminal: cli }" @scroll.passive="onScroll" @wheel.passive="release" @touchstart.passive="release">
        <div ref="inner" class="thread" :aria-busy="coreOpening">
          <div v-if="!hasCoreBridge" class="fatal">
            <h3>{{ tr('核心连接失败') }}</h3><p>{{ tr('当前界面没有 Tauri 连接，无法连接新核心。') }}</p>
            <button class="btn primary" type="button" @click="coreReload">{{ tr('重新加载界面') }}</button>
          </div>
          <div v-else-if="core.connection === 'error' && !visible.length" class="fatal">
            <h3>{{ tr('核心连接失败') }}</h3><p class="selectable">{{ core.errorText }}</p>
            <button class="btn primary reconnect" type="button" @click="coreReconnect">{{ tr('重新连接') }}</button>
          </div>
          <div v-else-if="coreOpening && !visible.length" class="hello"><span class="loading">{{ tr('正在读取会话…') }}</span></div>

          <CliHead v-if="cli" v-bind="cli" />
          <TurnWindow v-for="(group, index) in transcript.groups" :key="group.key"
            :anchor="group.key" :scroller="scroller" :virtual="virtualHistory" :following="stick" :tail="index >= transcript.groups.length - 10"
            :pinned="findActive || group.key === locatedReport || index === transcript.groups.length - 1">
            <template v-for="m in group.messages" :key="m._k">
              <StepsFold v-if="group.plan.value.turns.get(m)" :summary="group.plan.value.turns.get(m)" :open="turnOpen(group.plan.value.turns.get(m).key)" @toggle="toggleTurn(group.plan.value.turns.get(m).key)" />
              <MessageView :board="boards.get(m)" v-if="!foldOf(m)?.empty || changes.get(m) || findActive" :located="locatedReport === m._k" :hidden="foldOf(m)?.empty && !changes.get(m)" :finding="findActive" :data-msg="m._k" :msg="m" :cli="!!cli" :show-actions="group.plan.value.actions.has(m)" :settled="!liveTurn" :readonly="!coreMessageWritable" :locked="coreMessageLocked" :actable="coreActableAnswers.has(String(m.itemId))" :retryable="retryable(m)"
                :cwd="coreActiveThread?.cwd || coreActiveProject?.cwd || ''" :fold="foldOf(m)?.mode || ''" @fork="branchFrom" @edit="editFrom" @retry="retryFrom" @real="actFrom" @quote="composer?.focus()">
                <ChangeSummary v-if="changes.get(m)" :files="changes.get(m)" :cwd="changesCwd" />
              </MessageView>
            </template>
          </TurnWindow>

          <p v-if="core.noticeText" class="core-request-notice" role="status">{{ core.noticeText }}</p>


          <TurnTail :shell="coreActiveShell" :error="coreTurnError" />
          <CliWorking v-if="cli && coreRunning" :since="cli.since" />
          <div v-else-if="thinkingDots" class="thinking"><CollarLoader /><ThinkingLabel /></div>
        </div>
      </div>

      <!-- Move the same instance so selection, read markers and timers follow the view. -->
      <Teleport v-if="requirementHost" :to="requirementHost">
        <RequirementDock :cards="coreActiveRequirements" :report-links="reportLinks" @locate="locateReport" />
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

      <footer ref="foot" class="foot" :inert="archiveOpen || null" :class="{ 'with-nav': turns.length >= NAV_MIN }" :style="{ paddingRight: scrollbarWidth + 'px' }">
        <div class="composer-width">
          <AgentRequestCard v-if="coreLeadQuestion" :key="coreLeadQuestion.key" :request="coreLeadQuestion" />
          <QuestionCard v-if="coreQuestion" :key="coreQuestion.id" :card="coreQuestion" />
          <HubCard v-else-if="coreHubCard" :key="coreHubCard.id" :card="coreHubCard" />
          <ApprovalCard v-if="coreApproval" :key="String(coreApproval.id)" :request="coreApproval" :more="askedHere.length - 1" />
          <SessionPlan v-if="coreSessionPlan" :plan="coreSessionPlan" :running="coreRunning" />
          <div v-if="emptySession" class="greet">{{ greeting }}</div>
          <Composer v-show="!coreReadOnly" ref="composer" :pending-inputs="deferredInputs.size" @review-approval="reviewDialog" @settings="openSettings" @drag="dropActive = $event">
            <!-- What the next message will be added to, beside the model that reads it. -->
            <template #meter>
              <div v-if="!coreReadOnly" ref="contextAnchor" class="context-anchor">
                <ContextRing :expanded="contextOpen" @open="toggleContext()" />
                <ContextPanel v-if="contextOpen" class="context-pop" @settings="toggleContext(false); openSettings('context')" />
              </div>
            </template>
          </Composer>
        </div>
        <div v-if="coreReadOnly" class="preview-bar" role="status">
          <span class="preview-text">{{ tr('执行线程为只读会话，请在项目主控里追加。') }}</span>
          <button v-if="deferredInputs.size" class="btn" type="button" @click="reviewDialog">{{ tr('待确认 ·') }} {{ deferredInputs.size }}</button>
          <button v-if="origin" class="btn" type="button" @click="openOrigin">{{ tr('返回') }}</button>
        </div>
        <div class="status">
          <template v-if="core.connection !== 'ready'">
            <span role="status">{{ coreConnectionLabel }}</span>
            <button v-if="hasCoreBridge && core.connection === 'error' && visible.length" class="link reconnect" type="button" @click="coreReconnect">{{ tr('重新连接') }}</button>
          </template>
          <span v-else-if="coreActiveThread?.retry" class="live warn" role="status">{{ tr('正在重试（第 {0} 次）', coreActiveThread.retry.attempt) }}</span>
          <span v-else-if="coreActiveCompacting || coreActiveThread?.compactionMode" class="live" role="status">{{ tr('正在压缩上下文…') }}</span>
          <span v-else-if="coreOpening" role="status">{{ tr('正在打开会话…') }}</span>
          <!-- A working connection says nothing; only a starting Agent is worth a word. -->
          <span v-else-if="core.agentState === 'connecting'" role="status">{{ coreConnectionLabel }}</span>
          <span v-if="core.pendingSends.has(core.selectedId)" class="live">{{ tr('正在发送…') }}</span>
          <span class="grow" />
          <template v-if="ctx">
            <button v-if="ctx.pct >= 50 && !coreActiveThread?.compactionMode && coreCanCompactThread()" class="link" type="button" @click="coreCompactThread()">{{ tr('压缩') }}</button>
          </template>
          <ProviderQuota/>
          <div v-if="coreReadOnly" ref="contextAnchor" class="context-anchor">
            <ContextRing :expanded="contextOpen" @open="toggleContext()" />
            <ContextPanel v-if="contextOpen" class="context-pop" @settings="toggleContext(false); openSettings('context')" />
          </div>
        </div>
        <TokenActivity v-if="emptySession" class="start-activity" compact @open="openSettings('usage')" />
      </footer>
      <NewProjects v-if="!settingsOpen && !coreActiveDraftRequests.length && !coreApproval && !coreLeadQuestion" class="corner" :style="{ bottom: (emptySession ? 16 : footHeight + 8) + 'px' }" />
      <!-- Top right of the conversation, clear of the composer and its send button. -->
      <div class="toasts">
        <div v-for="t in core.toasts" :key="t.id" class="toast selectable" :class="t.kind">{{ t.text }}</div>
      </div>
    </main>
    <PreviewPane v-if="previewOpen" :class="{ over: !previewDocked }" :inert="settingsOpen || null" :asked="asked" @settings="openSettings" />
    <div v-if="previewDocked" class="side-resize preview-resize" role="separator" aria-orientation="vertical" :aria-label="tr('调整预览宽度')" tabindex="0"
      :aria-valuemin="PREVIEW_MIN" :aria-valuemax="previewRoom" :aria-valuenow="previewW"
      @pointerdown="startPreviewDrag" @dblclick="setPreviewWidth(null)" @keydown="previewKey"></div>
    <div class="panel-backdrop" :class="{ shown: sideFloat, blurred: sideFloat }" aria-hidden="true" @pointerdown="sideFloat = false"></div>

    <SearchPalette v-if="searchOpen" @close="searchOpen = false" @open="archiveOpen = false" />
    <SettingsDialog v-if="settingsOpen" :initial-section="settingsSection" @close="settingsOpen = false" />
    <UiDialog v-if="activeDialog" :key="activeDialog.id" :req="activeDialog" @defer="deferDialog" />

    <div v-if="dropActive" class="drop-overlay" aria-hidden="true">
      <div class="drop-card">
        <span class="drop-icon"><Icon name="attach" :size="26" /></span>
        <strong>{{ tr('松开即可添加') }}</strong>
        <span>{{ coreActiveRole === 'chat' ? tr('图片和文本文件会作为附件') : tr('图片作为附件，其他文件和文件夹会附上路径') }}</span>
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
/* The handle lies in the gap between the two cards. */
.preview-resize { left:auto;right:calc(var(--preview-width) - 1px); }
/* Beside the window buttons and a strip of the conversation, so both stay in reach. */
.app > .preview.over { position:absolute;z-index:22;top:0;right:0;bottom:0;width:min(600px,100% - 92px);box-shadow:0 12px 40px rgb(0 0 0 / 22%); }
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
.lead .lights { width:53px;align-self:stretch; } /* with the card's edge and the bar's padding: the toggle at 86, as in the sidebar */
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
}
.bar {
  height: var(--bar-height);
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 0 12px 0 20px;
}
.title {
  flex: 1;
  min-width: 0;
  font-weight: 600;
  font-size: 14px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.title-input { flex:1;min-width:0;height:28px;padding:0 8px;border:1px solid var(--focus-line);border-radius:7px;background:var(--bg-elev);color:var(--fg);font-size:14px;font-weight:600;outline:none;user-select:text; }
.session-menu { position:relative; }
.session-menu .menu { position:absolute;right:0;top:calc(100% + 4px);z-index:30;display:grid;min-width:180px;padding:4px;border:1px solid var(--line-strong);border-radius:11px;background:var(--bg-elev);box-shadow:var(--shadow); }
.session-menu .menu button { display:flex;align-items:center;gap:9px;padding:7px 10px;border-radius:7px;font-size:13px;text-align:left; }
.session-menu .menu button:hover:not(:disabled) { background:var(--bg-hover); }
.session-menu .menu button:disabled { opacity:.45; }
.session-menu .menu kbd { margin-left:auto;color:var(--fg-3);font:11px var(--sans); }
.session-menu .menu .danger { color:var(--err); }
.loading { color:var(--fg-3);font-size:13px; }
.core-request-notice { margin:8px 0;padding:8px 11px;border-radius:8px;background:var(--bg-soft);color:var(--fg-2);font-size:12.5px; }
.preview-bar { max-width:768px;margin:0 auto;padding:10px 12px 0;display:flex;align-items:center;gap:8px;flex-wrap:wrap; }
.preview-bar .preview-text { flex:1;min-width:0;padding:9px 14px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;border-radius:12px;background:var(--bg-soft);color:var(--fg-2);font-size:13px; }
.preview-bar .btn { height:34px;font-size:13px;border-radius:10px; }
.cli-name { flex:none;padding:2px 8px;border-radius:5px;background:var(--bg-soft);color:var(--fg);font:600 12px/18px var(--mono); }
.tally { display:flex;flex:none;gap:14px;padding:2px 8px;border-radius:7px;color:var(--fg-2);font-size:12.5px;white-space:nowrap;font-variant-numeric:tabular-nums; }
.tally:hover { background:var(--bg-hover);color:var(--fg); }
.tally span { display:flex;align-items:center;gap:6px; }
.tally i { width:7px;height:7px;border-radius:50%;background:var(--fg-3); }
.tally .running i { background:var(--accent);animation:tally 1.4s ease-in-out infinite; }
.tally .wait i { background:var(--warn); }
.tally :is(.failed, .interrupted) i { background:var(--err); }
.tally .done i { width:11px;height:11px;margin:0 -2px;border-radius:0;background:var(--settled);-webkit-mask:var(--tick);mask:var(--tick); }
@keyframes tally { 50% { opacity:.4; } }
/* Short of room, what is still open matters more than what is done. */
@media (max-width: 900px) { .tally span:not(:first-child) { display:none; } }
@media (prefers-reduced-motion: reduce) { .tally i { animation:none !important; } }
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
  max-width: 768px;
  margin: 0 auto;
  padding: 14px 24px 28px;
}
/* With the conversation rail, keep at least 44px left of the text so the rail never
   covers it; wide windows stay centred as before. */
.scroll.with-nav .thread { margin-left: max(44px, calc((100% - 768px) / 2)); margin-right: auto; }
.thread > :first-child :deep(> .user:first-child), .thread > :deep(.user:first-child) { margin-top: 0; }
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
  padding: 0 0 2px;
}
.composer-width { inline-size:100%; max-inline-size:768px; margin-inline:auto; padding-inline:12px; }
/* The composer keeps the same edges as the thread above it. */
.foot.with-nav .composer-width { inline-size:auto; margin-inline:max(44px, calc((100% - 768px) / 2)) auto; }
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
.greet { margin: 0 0 22px; text-align: center; font-size: 24px; font-weight: 600; color: var(--fg); letter-spacing: -.01em; }
.status {
  position: relative;
  padding: 2px max(26px, 50% - 358px) 0;
  display: flex;
  align-items: center;
  gap: 3px 10px;
  flex-wrap: wrap;
  font-size: 11.5px;
  color: var(--fg-3);
  white-space: nowrap;
  min-height: 18px;
}
.context-anchor { display: inline-flex; }
/* Level with the edge of what it opens from: the composer's box, or the status line. */
.context-pop { position: absolute; z-index: 20; right: 0; bottom: calc(100% + 8px); }
.status .context-pop { right: var(--panel-inset); bottom: calc(100% + 1px); }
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
  color: var(--link);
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
  top: calc(var(--bar-height) + 8px);
  right: 16px;
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 8px;
  z-index: 60;
  max-width: min(380px, calc(100% - 32px));
}
.main:has(> .find) .toasts { top: calc(var(--bar-height) + 52px); } /* below the find bar, which can reach the right edge in a narrow window */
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
