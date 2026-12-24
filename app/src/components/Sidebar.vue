<script setup>
import { shortcut, windows } from "../lib/platform.js";
import { locale, threadName, tr, unit } from "../lib/i18n.js";
import { computed, nextTick, onBeforeUnmount, reactive, ref, watch } from "vue";
import { open } from "@tauri-apps/plugin-dialog";
import Icon from "./Icon.vue";
import SessionItem from "./SessionItem.vue";
import MenuButton from "./MenuButton.vue";
import { vSegment } from "../lib/segment.js";
import { dayGroups } from "../lib/dayGroups.js";
import {
  core, coreActiveThread, coreRequirementHubId, coreAddProject, coreApplyProjects, coreToast, coreArchiveProject,
  coreArchiveSession, coreCompacting, coreDeleteArchived, coreOpenThread, coreProjectArchived, coreSearchSidebar,
  coreSessionActivity, coreSidebarThreads, coreVisibleThreads, hasCoreBridge, coreNewAct, coreNewHub,
  coreSelectThread,
} from "../lib/coreDesktop.js";

const emit = defineEmits(["settings", "toggle", "compose"]);
const input = ref(null);
const searchButton = ref(null);
const searchOpen = ref(false);
const query = ref("");
const archiveOpen = ref(false);
const searchLabel = computed(() => {
  if (archiveOpen.value) return tr('搜索归档');
  return tr('搜索对话');
});
// Conversations without a project of their own. Older ones are chats, new ones are hubs.
const isConversation = thread => ["hub", "chat"].includes(thread?.role || "chat");
const archiveCount = computed(() => core.settings.archivedProjects.length + core.threads.filter(thread => thread.archived).length);
const newSessionLabel = computed(() => tr('新建对话'));
const modeList = ref(null);

const clock = ms => new Date(ms).toLocaleTimeString(locale.value, { hour: "2-digit", minute: "2-digit" });
const term = computed(() => query.value.trim());
// Only the archive page filters locally; the normal list hands a term to core's own search.
const coreMatches = text => !term.value || String(text ?? "").toLowerCase().includes(term.value.toLowerCase());
const coreSession = thread => ({ ...thread, id: thread.threadId, path: thread.threadId });
const coreArchivedProjects = computed(() => core.settings.archivedProjects
  .filter(project => coreMatches(`${project.name || ""} ${project.cwd || ""}`)));
const coreArchivedRows = computed(() => core.threads
  .filter(thread => thread.archived && coreMatches(`${thread.name || ""} ${thread.cwd || ""}`))
  .map(coreSession));
function coreDayMeta(thread, group) {
  if (thread.local) return coreMeta(thread);
  if (!Number.isFinite(thread.modified)) return "";
  return group.recent ? clock(thread.modified) : ago(thread.modified);
}
const pinnedTime = thread => coreSessionActivity.value.get(thread.threadId)?.at || 0;
const byActivity = (a, b) => pinnedTime(b) - pinnedTime(a) ||
  Number(!!b.local) - Number(!!a.local) || (b.modified || 0) - (a.modified || 0);
const coreHubRows = computed(() => coreSidebarThreads.value.filter(isConversation).sort(byActivity).map(coreSession));
// A hub whose work still runs or waits for the user belongs to today, whenever it was last used.
const coreHubGroups = computed(() => dayGroups(coreHubRows.value, thread => {
  const activity = coreSessionActivity.value.get(thread.threadId);
  return thread.local || activity?.active || activity?.waiting ? Infinity : thread.modified;
}, tr));
const coreActiveHub = computed(() => isConversation(coreVisibleThreads.value.find(t => t.threadId === core.selectedId) ?? { role: "" }));
const requirementHost = ref(null);
const showRequirements = computed(() => !!coreRequirementHubId.value && core.currentProjectsOnly);
const coreProjectGroups = computed(() => {
  // Only a registered project can be archived as a group; a group the requirements or the
  // leftover threads form on their own carries no archive entry.
  const groups = new Map(core.settings.projects.filter(project => !project.missing).map(project => [String(project.id), { ...project, key: String(project.id), registered: true, nodes: [] }]));
  const used = new Set();
  for (const requirement of core.requirements) {
    const lead = coreVisibleThreads.value.find(t => t.threadId === requirement.leadThreadId);
    if (!lead) continue;
    const project = requirement.project || {};
    const key = String(project.id || project.cwd || requirement.id);
    if (!groups.has(key)) groups.set(key, { key, id: project.id, name: project.name || tr('项目'), cwd: project.cwd || "", nodes: [] });
    const workers = (requirement.workers || []).map(w => coreVisibleThreads.value.find(t => t.threadId === w.threadId)).filter(Boolean);
    groups.get(key).nodes.push({ lead, workers });
    used.add(lead.threadId);
    for (const worker of workers) used.add(worker.threadId);
  }
  for (const thread of coreSidebarThreads.value.filter(t => t.role === "act")) {
    const project = core.settings.projects.find(entry => entry.id === thread.projectId);
    const key = String(thread.projectId || "other");
    if (!groups.has(key)) groups.set(key, { key, id: thread.projectId, name: project?.name || tr('其他线程'), cwd: project?.cwd || thread.cwd || "", nodes: [] });
    // A project session is the project lead the user talks to directly; its workers sit under it.
    const workers = coreVisibleThreads.value.filter(t => t.role === "worker" && t.parentThreadId === thread.threadId);
    groups.get(key).nodes.push({ lead: thread, workers });
    used.add(thread.threadId);
    for (const worker of workers) used.add(worker.threadId);
  }
  const others = coreVisibleThreads.value.filter(t => ["lead", "worker"].includes(t.role) && !used.has(t.threadId));
  if (others.length) groups.set("other", { key: "other", name: tr('其他线程'), cwd: "", nodes: others.map(lead => ({ lead, workers: [] })) });
  for (const group of groups.values()) {
    group.nodes.sort((a, b) => byActivity(a.lead, b.lead));
    // The latest activity of any session in the project: what "修改时间" sorts by.
    group.attention = Math.max(0, ...group.nodes.map(({ lead }) => Math.max(pinnedTime(lead), lead.modified || 0)));
  }
  const order = new Map(projectOrder.value.map((key, index) => [key, index]));
  const compare = {
    name: (a, b) => nameOrder.compare(a.name || "", b.name || ""),
    created: (a, b) => (b.created || 0) - (a.created || 0),
    modified: (a, b) => b.attention - a.attention,
    // A project the saved order does not know yet goes after the ordered ones, newest first.
    manual: (a, b) => (order.get(a.key) ?? Infinity) - (order.get(b.key) ?? Infinity) || (b.created || 0) - (a.created || 0),
  }[projectSort.value];
  const list = [...groups.values()];
  // Threads without a project stay last whatever the order.
  return [...list.filter(g => g.key !== "other").sort((a, b) => compare(a, b) || nameOrder.compare(a.name || "", b.name || "")),
    ...list.filter(g => g.key === "other")];
});
const activeProjectKey = computed(() => {
  const thread = coreActiveThread.value;
  // A new project draft belongs to its folder before it has a sidebar row.
  if (thread?.role === "act") return String(thread.projectId || "other");
  if (thread?.role !== "lead" && thread?.role !== "worker") return null;
  return coreProjectGroups.value.find(group => group.nodes.some(node =>
    node.lead.threadId === thread.threadId || node.workers.some(worker => worker.threadId === thread.threadId)))?.key;
});
const corePending = computed(() => core.settings.pendingProjects.filter(project =>
  !project.ignored && coreMatches([project.name, project.cwd].join(" "))));
async function pickCoreFolder() {
  try {
    if (await coreAddProject()) query.value = "";
  } catch (error) { coreToast(error?.message || String(error), "error"); }
}
async function registerCoreFolder(project) {
  try { await coreApplyProjects([project.cwd], "register"); }
  catch (error) { coreToast(error?.message || String(error), "error"); }
}
const coreGroupRunning = group => group.nodes.some(node => [node.lead, ...node.workers].some(thread => coreSessionActivity.value.get(thread.threadId)?.active || ["starting", "running"].includes(thread.status)));
const coreGroupUnread = group => group.nodes.some(node => [node.lead, ...node.workers].some(thread => thread.unread));
const coreMeta = thread => thread.local ? tr('未发送') : thread.modified ? ago(thread.modified) : ({ hub: tr('中控'), act: tr('动手'), lead: tr('项目主控'), worker: tr('执行线程') }[thread.role] || tr('对话'));
function coreArchiveDeleteDisabled(thread) {
  return !thread.sessionRef || core.sessionBusy.has(thread.threadId) ||
    ["starting", "running"].includes(thread.status) || core.openingIds.has(thread.threadId);
}
// A project cannot be archived while its own sessions or requirements are still at work. The host
// checks again; every other project stays available.
function coreProjectBusy(group) {
  if (group.id != null && core.projectArchiveBusy.has(String(group.id))) return true;
  for (const node of group.nodes) {
    for (const thread of [node.lead, ...node.workers]) {
      if (["starting", "running"].includes(thread.status) || thread.shellBusy || coreCompacting(thread.threadId)) return true;
      if (core.sessionBusy.has(thread.threadId) || core.pendingSends.has(thread.threadId) ||
        core.pendingStops.has(thread.threadId) || core.openingIds.has(thread.threadId)) return true;
    }
  }
  const id = String(group.id ?? "");
  return core.requirements.some(requirement => String(requirement.project?.id ?? "") === id &&
    ["queued", "starting", "running"].includes(requirement.status));
}
async function archiveCoreProject(group) {
  if (!group.registered || coreProjectBusy(group)) return;
  if (await coreArchiveProject(group.id, true)) coreChanged();
}
async function restoreCoreProject(project) {
  if (!project?.id || core.projectArchiveBusy.has(String(project.id))) return;
  if (await coreArchiveProject(project.id, false)) coreChanged();
}
async function restoreCore(thread) {
  if (!thread.sessionRef || core.sessionBusy.has(thread.threadId) || coreProjectArchived(thread)) return;
  if (await coreArchiveSession(thread.threadId, false)) coreChanged();
}
// Deleting asks twice: the first click binds the exact entries on screen, and a new query, leaving the archive or a change of the entries themselves drops that binding.
const coreArmed = ref(null);
const coreDeleting = ref(false);
let coreDisarmTimer = null;
const coreArchiveTargets = computed(() => ({
  projectIds: coreArchivedProjects.value.map(project => project.id),
  threadIds: coreArchivedRows.value.map(row => row.threadId),
}));
const coreArchiveSignature = computed(() => JSON.stringify([term.value, coreArchiveTargets.value]));
function coreDisarm() { coreArmed.value = null; clearTimeout(coreDisarmTimer); }
function coreArm(key, targets) {
  coreArmed.value = { key, projectIds: targets.projectIds, threadIds: targets.threadIds, signature: coreArchiveSignature.value };
  clearTimeout(coreDisarmTimer);
  coreDisarmTimer = setTimeout(coreDisarm, 4000);
}
watch([term, archiveOpen, coreArchiveSignature], coreDisarm);
async function coreRemove(key, targets) {
  if (coreDeleting.value) return;
  if (coreArmed.value?.key !== key || coreArmed.value.signature !== coreArchiveSignature.value) return coreArm(key, targets);
  const { projectIds, threadIds } = coreArmed.value;
  coreDisarm();
  coreDeleting.value = true;
  try { await coreDeleteArchived(projectIds, threadIds); }
  finally { coreDeleting.value = false; }
}
async function removeCore(thread) {
  if (coreArchiveDeleteDisabled(thread)) return;
  await coreRemove(`core:${thread.threadId}`, { projectIds: [], threadIds: [thread.threadId] });
}
function coreChanged() { if (term.value) searchVersion.value++; }
// Any newer selection ends what a search hit was waiting for, and a sidebar that is gone clears
// nothing.
let corePick = 0, coreAlive = true;
onBeforeUnmount(() => { coreAlive = false; });
function coreOpen(thread) {
  const pick = ++corePick;
  coreSelectThread(thread.threadId);
  // A deliberate hub selection includes clicking the same row again after a manual switch.
  if (thread.role === "hub" && core.selectedId === thread.threadId) core.currentProjectsOnly = true;
  return pick;
}
function enterComposer(opened, group) {
  if (!opened) return emit("settings", core.settings.modelReady ? "workspace" : "models");
  if (group && collapsedProjects.has(group)) setProjectExpanded(group, true);
  emit("compose");
}
function coreCreatePrimary() { enterComposer(coreNewHub()); }
function coreCreateAct(group) { enterComposer(coreNewAct(group), group.key); }
// How the conversations and the list below them share the height: drag the line between them, arrow
// keys on it, double-click to reset. A share, so it holds when the window changes size.
const HUB_MIN = 15, HUB_MAX = 80, HUB_DEFAULT = 47;
const hubShare = ref((() => {
  try { const share = Number(localStorage.getItem("sidebarHubShare")); return share >= HUB_MIN && share <= HUB_MAX ? share : HUB_DEFAULT; }
  catch { return HUB_DEFAULT; }
})());
function setHubShare(share, save = true) {
  hubShare.value = share == null ? HUB_DEFAULT : Math.round(Math.min(HUB_MAX, Math.max(HUB_MIN, share)) * 10) / 10;
  if (!save) return;
  try { share == null ? localStorage.removeItem("sidebarHubShare") : localStorage.setItem("sidebarHubShare", hubShare.value); } catch {}
}
function startSplitDrag(e) {
  if (e.button !== 0) return;
  e.preventDefault();
  const handle = e.currentTarget, box = modeList.value.getBoundingClientRect(), from = hubShare.value;
  handle.setPointerCapture(e.pointerId);
  const move = ev => setHubShare(from + (ev.clientY - e.clientY) / box.height * 100, false);
  const end = () => {
    handle.removeEventListener("pointermove", move);
    handle.removeEventListener("pointerup", end);
    handle.removeEventListener("pointercancel", end);
    if (hubShare.value !== from) setHubShare(hubShare.value);
  };
  handle.addEventListener("pointermove", move);
  handle.addEventListener("pointerup", end);
  handle.addEventListener("pointercancel", end);
}
function splitKey(e) {
  const step = e.shiftKey ? 15 : 5;
  if (e.key === "ArrowUp") setHubShare(hubShare.value - step);
  else if (e.key === "ArrowDown") setHubShare(hubShare.value + step);
  else if (e.key === "Home") setHubShare(HUB_MIN);
  else if (e.key === "End") setHubShare(HUB_MAX);
  else return;
  e.preventDefault();
}
function coreToggle(key) { expanded.has(key) ? expanded.delete(key) : expanded.add(key); }
const coreHits = ref([]);
const searchVersion = ref(0);
// What core's own search can answer differently: the threads that exist, their role, name and
// archive state. Token streams, busy flags and usage updates leave it untouched.
const coreSearchable = computed(() => JSON.stringify(coreVisibleThreads.value.filter(thread => !thread.local).map(thread => [
  thread.threadId, thread.role || "", thread.name || "", !!thread.archived, coreProjectArchived(thread), thread.projectId ?? null,
])));
// Core rows are read from the live thread list, so an answer that arrives late cannot bring back a
// session that was deleted or archived while it was on its way.
const coreResults = computed(() => coreHits.value.map(hit => {
  const thread = coreVisibleThreads.value.find(entry => !entry.local && entry.threadId === hit.threadId);
  return thread
    ? coreSession({ ...thread, matchedText: hit.matchedText }) : null;
}).filter(Boolean));
const searchRows = computed(() => coreResults.value);
const coreSnippet = s => s.matchedText && s.matchedText.trim() !== String(s.name || "").trim() ? s.matchedText : "";
const coreResultMeta = thread => {
  const when = Number.isFinite(thread.modified) ? ago(thread.modified) : "";
  return [placeName(thread), when].filter(Boolean).join(" · ");
};
const searching = ref(false);
const searchError = ref("");
const expanded = reactive(new Set());
expanded.add("core:hub");

// Keep the IDs of collapsed projects even if the workspace has not finished loading.
const collapsedKey = "filo.coreDesktop.collapsedProjects";
const collapsedProjects = reactive(new Set());
try {
  const ids = JSON.parse(localStorage.getItem(collapsedKey) || "[]");
  if (Array.isArray(ids)) {
    for (const id of ids) if (typeof id === "string") collapsedProjects.add(id);
  }
} catch { /* Ignore malformed or unavailable local preferences. */ }
// How the project list is ordered, kept on this machine like the folded projects. Moving a project
// up or down switches to the manual order, starting from the order on screen.
const sortKey = "filo.coreDesktop.projectSort", orderKey = "filo.coreDesktop.projectOrder";
const SORTS = ["name", "created", "modified", "manual"];
const readLocal = (key, fallback) => { try { return JSON.parse(localStorage.getItem(key)) ?? fallback; } catch { return fallback; } };
const projectSort = ref(SORTS.includes(readLocal(sortKey)) ? readLocal(sortKey) : "modified");
const projectOrder = ref((Array.isArray(readLocal(orderKey, [])) ? readLocal(orderKey, []) : []).filter(key => typeof key === "string"));
// Names sort a to z with Chinese names placed by the pinyin initial of their first character, so
// 江苏 sits under J rather than before every Latin name, as the plain pinyin collation would put it.
const pinyin = new Intl.Collator("zh-Hans-u-co-pinyin", { numeric: true, sensitivity: "base" });
const PINYIN_STARTS = [..."阿八嚓哒妸发旮哈讥咔垃痳拏噢妑七呥扨它穵夕丫帀"], PINYIN_LETTERS = "abcdefghjklmnopqrstwxyz";
function initial(name) {
  const first = [...name.trim()][0] || "";
  if (/[a-z]/i.test(first)) return first.toLowerCase();
  if (!/\p{Script=Han}/u.test(first)) return "";
  let letter = "";
  for (const [index, start] of PINYIN_STARTS.entries()) if (pinyin.compare(first, start) >= 0) letter = PINYIN_LETTERS[index];
  return letter;
}
const nameOrder = { compare: (a, b) => initial(a).localeCompare(initial(b)) || pinyin.compare(a, b) };
function setProjectSort(mode) {
  projectSort.value = mode;
  try { localStorage.setItem(sortKey, JSON.stringify(mode)); } catch {}
}
const sortItems = computed(() => [["name", tr('名称')], ["created", tr('创建时间')], ["modified", tr('修改时间')], ["manual", tr('手动')]]
  .map(([mode, label]) => ({ label, checked: projectSort.value === mode, run: () => setProjectSort(mode) })));
const orderedKeys = computed(() => coreProjectGroups.value.filter(group => group.key !== "other").map(group => group.key));
function moveProject(group, step) {
  const keys = [...orderedKeys.value];
  const at = keys.indexOf(group.key);
  const to = at + step;
  if (at < 0 || to < 0 || to >= keys.length) return;
  [keys[at], keys[to]] = [keys[to], keys[at]];
  projectOrder.value = keys;
  try { localStorage.setItem(orderKey, JSON.stringify(keys)); } catch {}
  setProjectSort("manual");
}
const projectActions = group => {
  const at = orderedKeys.value.indexOf(group.key);
  return [
    { label: tr('上移'), icon: "arrow-up", disabled: at <= 0, run: () => moveProject(group, -1) },
    { label: tr('下移'), icon: "arrow-down", disabled: at < 0 || at >= orderedKeys.value.length - 1, run: () => moveProject(group, 1) },
    ...(group.registered ? [{ label: tr('归档项目'), icon: "archive", disabled: coreProjectBusy(group), run: () => archiveCoreProject(group) }] : []),
  ];
};
function setProjectExpanded(key, open) {
  if (open) collapsedProjects.delete(key);
  else collapsedProjects.add(key);
  try { localStorage.setItem(collapsedKey, JSON.stringify([...collapsedProjects])); } catch {}
}

const folderName = path => path ? path.split(/[/\\]/).filter(Boolean).pop() || "/" : tr('中控');
// Only a session that works in a project has a place worth naming.
const placeName = thread => isConversation(thread) ? "" : folderName(thread.cwd || "");
// Worker sessions are listed under their project lead, collapsed (docs/dispatcher.md).
const openWorkers = reactive(new Set());
function toggleWorkers(path) { openWorkers.has(path) ? openWorkers.delete(path) : openWorkers.add(path); }
// Whatever opens a conversation (a project report link, a requirement card, a search hit), its row
// shows and stays in view: the project opens, a worker's lead lists its workers. The hub list keeps
// the state the user left it in.
watch([() => core.selectedId, activeProjectKey, showRequirements, () => !!term.value, archiveOpen], ([threadId, key]) => {
  const thread = coreActiveThread.value;
  if (!thread || term.value || archiveOpen.value) return;
  if (thread.role !== "hub" && !showRequirements.value && key && collapsedProjects.has(key)) setProjectExpanded(key, true);
  if (thread.role === "worker") {
    const node = coreProjectGroups.value.flatMap(group => group.nodes)
      .find(entry => entry.workers.some(worker => worker.threadId === threadId));
    if (node) openWorkers.add(node.lead.threadId);
  }
  nextTick(() => {
    const selector = showRequirements.value ? ".hub-group .item.on, .source-hub .item" : ".sessions .item.on";
    modeList.value?.querySelector(selector)?.scrollIntoView({ block: "nearest" });
  });
}, { immediate: true });

function toggleArchive() {
  closeSearch();
  archiveOpen.value = !archiveOpen.value;
}
// Core searches titles and bodies. A new term, opening the archive,
// clearing the box or unmounting drops the request that is still out; what core can answer
// differently for the same term (a thread added, renamed, archived, restored or removed) asks again.
let coreSearchToken = 0;
watch([term, archiveOpen, searchVersion, coreSearchable], ([q], [previous], clean) => {
  if (q !== previous) coreHits.value = [];
  searchError.value = "";
  searching.value = !!q && !archiveOpen.value;
  if (!searching.value) return;
  const token = ++coreSearchToken;
  let current = true;
  const timer = setTimeout(async () => {
    try {
      const rows = await coreSearchSidebar(q);
      if (current && token === coreSearchToken) coreHits.value = rows;
    } catch (e) {
      if (current && token === coreSearchToken) searchError.value = e?.message || String(e);
    } finally {
      if (current && token === coreSearchToken) searching.value = false;
    }
  }, 200);
  clean(() => { current = false; clearTimeout(timer); });
});

async function selectCoreResult(thread) {
  const id = thread?.threadId;
  if (!id) return;
  const asked = query.value;
  // The results go away once the conversation is really open. A
  // failed open keeps them, and the same real thread may be asked for again.
  const pick = coreOpen(thread);
  if (core.selectedId !== id) return;
  try { await coreOpenThread(id); }
  catch { return; }
  if (!coreAlive || pick !== corePick) return;
  if (core.selectedId !== id || archiveOpen.value || query.value !== asked) return;
  closeSearch();
}
async function focusSearch() {
  searchOpen.value = true;
  await nextTick();
  input.value?.focus();
  input.value?.select();
}
function closeSearch() {
  query.value = "";
  searchOpen.value = false;
}
function escapeSearch(event) {
  if (event.isComposing) return;
  event.preventDefault();
  closeSearch();
  searchButton.value?.focus();
}
defineExpose({ focusSearch, requirementHost, showArchive: () => { closeSearch(); archiveOpen.value = true; } });

function ago(ms) {
  const s = (Date.now() - ms) / 1000;
  if (s < 60) return tr('刚刚');
  if (s < 3600) return tr('{0} 分钟前', Math.floor(s / 60));
  if (s < 86400) return tr('{0} 小时前', Math.floor(s / 3600));
  if (s < 86400 * 7) return tr('{0} 天前', Math.floor(s / 86400));
  return new Date(ms).toLocaleDateString(locale.value, { month: "short", day: "numeric" });
}
</script>

<template>
  <aside class="side">
    <!-- The window's top row: room for the macOS window buttons, then the sidebar toggle. -->
    <div class="top" :data-tauri-drag-region="windows ? undefined : ''">
      <span v-if="!windows" class="lights" data-tauri-drag-region></span>
      <button class="icon-btn fold" type="button" :title="tr('收起侧栏')" :aria-label="tr('收起侧栏')" @click="$emit('toggle')"><Icon name="sidebar" :size="16" /></button>
      <span class="grow" :data-tauri-drag-region="windows ? undefined : ''"></span>
    </div>
    <div class="actions">
      <button ref="searchButton" class="icon-btn search-toggle" type="button" :aria-label="searchLabel" :title="searchLabel + shortcut(' (⌘K)')"
        :aria-expanded="searchOpen" @click="searchOpen ? closeSearch() : focusSearch()">
        <Icon name="search" :size="16" />
      </button>
      <button class="new" type="button" :disabled="!hasCoreBridge" :title="newSessionLabel + shortcut(' (⌘N)')" @click="closeSearch(); coreCreatePrimary()">
        <Icon name="plus" :size="17" />{{ newSessionLabel }}
      </button>
    </div>
    <label v-if="searchOpen" class="search">
      <input ref="input" v-model="query" type="search" :placeholder="searchLabel" :aria-label="searchLabel" @keydown.esc.stop="escapeSearch" />
    </label>

    <nav v-if="archiveOpen" class="list" :aria-label="tr('已归档')">
      <div class="section-title">{{ tr('已归档') }}
        <span class="archive-tools">
          <button v-if="coreArchiveTargets.projectIds.length + coreArchiveTargets.threadIds.length" class="remove-all" type="button" :class="{ armed: coreArmed?.key === 'all' }" :disabled="coreDeleting"
            @click="coreRemove('all', coreArchiveTargets)">{{ coreArmed?.key === 'all' ? tr('确认删除 {0} 项', coreArchiveTargets.projectIds.length + coreArchiveTargets.threadIds.length) : tr('全部删除') }}</button>
          <button class="icon-btn" type="button" :aria-label="tr('返回对话列表')" @click="toggleArchive"><Icon name="x" :size="14"/></button>
        </span>
      </div>
      <div v-if="coreArchivedProjects.length" class="section-title">{{ tr('项目') }}</div>
      <div v-for="project in coreArchivedProjects" :key="project.id" class="archive-row">
        <span class="archive-name" :title="project.cwd || ''">{{ project.name || folderName(project.cwd || '') }}<small>{{ project.cwd || '' }}</small></span>
        <button class="restore" type="button" :disabled="core.projectArchiveBusy.has(String(project.id))" :aria-label="tr('恢复项目 ')+(project.name || folderName(project.cwd || ''))" @click="restoreCoreProject(project)">{{ tr('恢复') }}</button>
        <button class="remove" type="button" :class="{ armed: coreArmed?.key === `project:${project.id}` }" :disabled="coreDeleting"
          :aria-label="(coreArmed?.key === `project:${project.id}` ? tr('确认删除项目 ') : tr('删除项目 '))+(project.name || folderName(project.cwd || ''))"
          @click="coreRemove(`project:${project.id}`, { projectIds: [project.id], threadIds: [] })">{{ coreArmed?.key === `project:${project.id}` ? tr('确认删除') : tr('删除') }}</button>
      </div>
      <div v-if="coreArchivedRows.length" class="section-title">{{ tr('会话') }}</div>
      <div v-for="s in coreArchivedRows" :key="s.threadId" class="archive-row">
        <span class="archive-name" :title="threadName(s.name)">{{ threadName(s.name) || tr('未命名会话') }}<small v-if="placeName(s) || coreProjectArchived(s)">{{ placeName(s) }}{{ coreProjectArchived(s) ? tr(' · 项目已归档') : '' }}</small></span>
        <button class="restore" type="button" :disabled="!s.sessionRef || core.sessionBusy.has(s.threadId) || coreProjectArchived(s)" :aria-label="tr('恢复会话 ')+(s.name || tr('未命名会话'))" @click="restoreCore(s)">{{ tr('恢复') }}</button>
        <button class="remove" type="button" :class="{ armed: coreArmed?.key === `core:${s.threadId}` }" :disabled="coreArchiveDeleteDisabled(s) || coreDeleting"
          :aria-label="(coreArmed?.key === `core:${s.threadId}` ? tr('确认删除会话 ') : tr('删除会话 '))+(s.name || tr('未命名会话'))"
          @click="removeCore(s)">{{ coreArmed?.key === `core:${s.threadId}` ? tr('确认删除') : tr('删除') }}</button>
      </div>
      <div v-if="!coreArchivedProjects.length && !coreArchivedRows.length" class="empty">{{ term ? tr('没有匹配的归档') : tr('暂无归档') }}</div>
    </nav>
    <nav v-else-if="term" class="list" :aria-label="tr('搜索结果')">
      <div class="section-title">{{ tr('搜索结果') }} <span v-if="!searching && !searchError">{{ searchRows.length }}</span></div>
      <div v-if="searching && !searchRows.length" class="empty" role="status">{{ tr('正在搜索…') }}</div>
      <div v-else-if="searchError" class="empty" role="alert">{{ searchError }}</div>
      <div v-else-if="!searchRows.length" class="empty">{{ tr('没有找到会话，试试其他关键词。') }}</div>
      <SessionItem v-for="s in searchRows" :key="s.threadId" :s="s" :snippet="coreSnippet(s)"
        :meta="coreResultMeta(s)"
        @open="selectCoreResult(s)" @changed="coreChanged()" />
    </nav>
    <!-- Keep both scroll positions and the task panel mounted during search and archive. -->
    <nav v-show="!term && !archiveOpen" ref="modeList" class="list split-list" :aria-label="tr('项目与会话')">
      <div class="project-group hub-group" :class="{ expanded: expanded.has('core:hub') }" :style="{ '--hub-share': hubShare + '%' }">
        <div class="project-row">
          <button class="folder" type="button" :class="{ active: coreActiveHub }" :aria-expanded="expanded.has('core:hub')" :aria-label="tr('对话')" @click="coreToggle('core:hub')">
            <span class="fname wordmark" aria-hidden="true">filo</span><Icon class="chev" name="chevron" :size="12" />
          </button>
        </div>
        <div v-if="expanded.has('core:hub')" class="sessions flat">
          <template v-for="group in coreHubGroups" :key="group.label">
            <div class="day">{{ group.label }}</div>
            <SessionItem v-for="s in group.rows" :key="s.threadId"
              :class="{ 'source-hub': showRequirements && !coreActiveHub && s.threadId === coreRequirementHubId }"
              :s="s" :meta="coreDayMeta(s, group)" @open="coreOpen" @changed="coreChanged" />
          </template>
          <div v-if="!coreHubRows.length" class="empty">{{ tr('暂无对话') }}</div>
        </div>
      </div>
      <div v-if="expanded.has('core:hub')" class="split-handle" role="separator" aria-orientation="horizontal" tabindex="0"
        :aria-label="tr('调整对话列表高度')" :aria-valuenow="hubShare" :aria-valuemin="HUB_MIN" :aria-valuemax="HUB_MAX"
        @pointerdown="startSplitDrag" @dblclick="setHubShare(null)" @keydown="splitKey" />
      <div class="section-title project-heading">
        <div v-segment class="project-view" role="group" :aria-label="tr('项目')">
          <button type="button" :aria-pressed="!showRequirements" @click="core.currentProjectsOnly = false">{{ tr('全部项目') }}</button>
          <button type="button" :aria-pressed="showRequirements" :disabled="!coreRequirementHubId" @click="core.currentProjectsOnly = true">{{ tr('当前对话') }}</button>
        </div>
        <span v-if="!showRequirements" class="section-tools">
          <MenuButton icon="sort" :label="tr('项目排序')" :items="sortItems" />
          <button class="icon-btn open-folder" type="button" :title="tr('打开项目文件夹')" :aria-label="tr('打开项目文件夹')" :disabled="!hasCoreBridge || !!core.workspaceAction" @click="pickCoreFolder"><Icon name="folder-plus" :size="15" /></button>
        </span>
      </div>
      <div v-if="showRequirements" ref="requirementHost" class="requirement-host"></div>
      <div v-show="!showRequirements" class="project-list">
        <template v-for="group in coreProjectGroups" :key="group.key">
          <div class="project-group">
            <div class="project-row">
              <button class="folder" type="button" :class="{ active: group.key === activeProjectKey }" :title="group.cwd"
                :aria-expanded="!collapsedProjects.has(group.key)" @click="setProjectExpanded(group.key, collapsedProjects.has(group.key))">
                <Icon class="ficon" :name="collapsedProjects.has(group.key) ? 'folder' : 'folder-open'" :size="16" /><span class="fname">{{ group.name }}</span>
                <!-- An open project shows the state on its sessions, so only a folded one carries it. -->
                <template v-if="collapsedProjects.has(group.key)">
                <i v-if="coreGroupRunning(group)" class="mark live" :title="tr('中控任务进行中')" :aria-label="tr('中控任务进行中')"/>
                <i v-else-if="coreGroupUnread(group)" class="mark unread" :title="tr('中控任务有新结果')" :aria-label="tr('中控任务有新结果')"/>
                </template>
              </button>
              <MenuButton v-if="group.key !== 'other'" class="project-more" :label="tr('{0} 的操作', group.name)" :items="projectActions(group)" />
              <button v-if="group.registered" class="icon-btn project-new" type="button" :title="group.missing ? tr('项目目录不可用，请检查工作区与项目设置。') : group.enabled === false ? tr('此项目已停用，无法发送消息或新建动手会话。') : tr('在 {0} 中新建会话', group.name)" :aria-label="tr('在 {0} 中新建会话', group.cwd || group.name)" :disabled="!hasCoreBridge || group.missing || group.enabled === false" @click="coreCreateAct(group)"><Icon name="plus" :size="13" /></button>
            </div>
            <div v-if="!collapsedProjects.has(group.key)" class="sessions flat">
              <template v-for="node in group.nodes" :key="node.lead.threadId">
                <SessionItem :s="coreSession(node.lead)" :meta="coreMeta(node.lead)" @open="coreOpen" @changed="coreChanged" />
                <template v-if="node.workers.length">
                  <button class="workers-toggle" type="button" :aria-expanded="openWorkers.has(node.lead.threadId)" @click="toggleWorkers(node.lead.threadId)">
                    <Icon class="chev" name="chevron" :size="10" />{{ node.workers.length }} {{ unit('个执行 agent', node.workers.length) }}
                  </button>
                  <div v-if="openWorkers.has(node.lead.threadId)" class="workers">
                    <SessionItem v-for="worker in node.workers" :key="worker.threadId" :s="coreSession(worker)" :meta="coreMeta(worker)" @open="coreOpen" @changed="coreChanged" />
                  </div>
                </template>
              </template>
              <div v-if="!group.nodes.length" class="empty">{{ tr('暂无会话') }}</div>
            </div>
          </div>
        </template>
        <div v-for="project in corePending" :key="project.cwd" class="project-row pending-project">
          <span class="folder" :title="project.cwd">
            <Icon class="ficon" name="folder" :size="16" /><span class="fname">{{ project.name }}</span>
            <small v-if="project.added">{{ tr('外部') }}</small>
          </span>
          <button class="btn quiet" type="button" :aria-label="tr('注册 {0}', project.name)" :disabled="!!core.workspaceAction" @click="registerCoreFolder(project)">{{ tr('注册') }}</button>
        </div>
      </div>
    </nav>
    <div class="side-foot">
      <button class="settings-link" type="button" :title="tr('设置 (⌘,)')" @click="$emit('settings')"><Icon name="settings" :size="16" />{{ tr('设置') }}</button>
      <button class="archive-link" type="button" :aria-pressed="archiveOpen" @click="toggleArchive"><Icon name="archive" :size="16"/>{{ tr('已归档') }}<span v-if="archiveCount" class="archive-count">{{ archiveCount }}</span></button>
    </div>
  </aside>
</template>

<style scoped>
.side { display: flex; flex-direction: column; min-height: 0; min-width: 0; background: var(--bg-side); }
/* 46px, like the conversation's title bar. tauri.conf.json puts the window buttons at x 16–76, centred
   23px down (on macOS 27 their centre sits at trafficLightPosition.y − 2); the toggle starts at 86. */
.top { container: top-row / inline-size; display: flex; align-items: center; gap: 6px; height: 46px; flex: none; padding: 0 8px 0 10px; }
.lights { flex: none; width: 70px; align-self: stretch; }
.top .grow { flex: 1 1 12px; min-width: 0; align-self: stretch; }
.fold { flex: none; width: 28px; height: 28px; }
.new, .search, .folder { display: flex; align-items: center; gap: 9px; text-align: left; }
.actions, .search { margin: 0 12px 6px; }
.actions { display: flex; align-items: center; gap: 4px; }
.search-toggle { flex: none; width: 32px; height: 32px; border-radius: 8px; }
.search-toggle[aria-expanded="true"] { background: var(--bg-hover); color: var(--fg); }
.new, .search { padding: 7px 8px; border-radius: 8px; }
.list { transition: opacity .15s ease-out; }
.list.leaving { opacity: .3; }
.new { flex: 1; font-weight: 600; }
.new:hover, .folder:hover, .item:hover { background: var(--bg-hover); }
.search { background: var(--bg-elev); border: 1px solid var(--line); color: var(--fg-2); }
.search:focus-within { border-color: var(--focus-line); }
.search input { min-width: 0; flex: 1; background: transparent; border: 0; outline: 0; user-select: text; }
kbd, .time { color: var(--fg-3); font: 11px var(--sans); }
/* The scrollbar's room is always kept (its thumb is invisible until something scrolls), so
   expanding a project until the list overflows does not narrow every row. */
.list { min-height: 0; flex: 1; overflow-y: scroll; padding: 4px 0 12px 8px; }
.section-title { display: flex; align-items: center; justify-content: space-between; min-height: 34px; margin: 0 6px; font-size: 12px; color: var(--fg-2); }
.folder, .item { width: 100%; border-radius: 7px; padding: 6px 9px; }
.project-row .folder { padding: 7px 10px; }
.folder { color: var(--fg-2); font-size: 13px; }
/* Work list: a folder icon shows whether the project is open (no chevron), and the whole row
   (with its buttons) darkens on hover. The project of the open conversation is bold. */
.project-row .folder { gap: 8px; font-weight: 500; }
.project-row .folder .ficon { flex: none; color: var(--fg-2); }
.project-row:hover .folder .ficon, .folder.active .ficon { color: var(--fg); }
.pending-project .folder .ficon { color: var(--fg-3); }
.project-row .folder .fname { flex: 0 1 auto; }
.project-row .folder .mark { margin-left: 4px; }
.project-row { border-radius: 8px; padding-right: 4px; }
.project-row:hover { background: var(--bg-hover); }
.project-row .folder:hover { background: transparent; }
.project-row:hover .folder, .folder.active { color: var(--fg); }
.folder.active { font-weight: 650; }
.fname, .title, .snippet, .time { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.fname { flex: 1; }
.wordmark {
  font: italic 700 17px/1 Georgia, serif;
  letter-spacing: -.02em;
  margin: -2px 0;
  padding: 1px 3px 1px 0;
  overflow: visible;
  color: var(--fg);
}
.chev { flex: none; }
.folder[aria-expanded="true"] .chev { transform: rotate(90deg); }
.sessions { margin: 2px 0 6px 13px; border-left: 1px solid var(--line); padding-left: 5px; }
/* Sessions sit flush under the project name, one line each. */
.sessions.flat { margin: 2px 0 14px; border-left: 0; padding-left: 0; }
/* Session titles line up with the project name, past its folder icon; the highlight keeps the full row. */
.sessions.flat :deep(.item) { padding: 7px 10px 7px 35px; }
.sessions.flat .workers :deep(.item) { padding-left: 10px; }
.sessions.flat :deep(.title) { font-size: 13.5px; color: var(--fg); }
.sessions.flat :deep(:is(.snippet, .time)) { display: none; }
.sessions.flat .empty { padding: 6px 10px 6px 35px; }
.sessions.flat .workers-toggle { margin-left: 30px; }
.sessions.flat .workers { margin-left: 35px; }
.item { display: flex; flex-direction: column; gap: 3px; text-align: left; margin-bottom: 2px; }
.item.on { background: var(--bg-active); }
.title, .snippet, .time { max-width: 100%; }
.title { font-size: 13px; }
.snippet, .empty { font-size: 12px; color: var(--fg-2); }
.empty { padding: 8px 10px; }
button:disabled { opacity: .55; }
.project-row { display: flex; align-items: center; }
.project-row .folder { flex: 1; min-width: 0; }
.pending-project .folder { color: var(--fg-3); }
.pending-project .btn { flex: none; height: 24px; padding: 0 6px; font-size: 12px; }
.project-new { width: 24px; height: 24px; flex: none; opacity: 0; }
/* Same size and right edge as the row buttons (.project-new): .section-title is inset 6px. */
.section-title .open-folder { width: 24px; height: 24px; }
.section-tools { display: flex; align-items: center; gap: 2px; margin-right: -6px; }
/* Like the row's "+", the project menu shows on hover, on focus and while it is open. */
.project-more { opacity: 0; }
.project-row:is(:hover, :focus-within) .project-more, .project-more.open { opacity: 1; }
@media (hover: none) { .project-more { opacity: 1; } }
.hub-group .project-new { opacity: 1; }
.hub-group { margin-bottom: 4px; }
.day { padding:8px 10px 3px;color:var(--fg-3);font-size:11.5px; }
.day:first-child { padding-top:2px; }
.hub-group .sessions.flat :deep(.item) { flex-direction:row;align-items:baseline;gap:8px;padding-left:18px; }
.hub-group .sessions.flat :deep(.title) { flex:1;min-width:0; }
.hub-group .sessions.flat :deep(.time) { display:block;flex:none; }
.hub-group .sessions.flat .empty { padding-left:18px; }
.split-list { display:flex;flex-direction:column;overflow:hidden;padding:0; }
.split-list .hub-group { display:flex;flex-direction:column;min-height:0;margin:0; }
.split-list .hub-group.expanded { flex:0 0 var(--hub-share); }
.split-list .hub-group > .project-row { flex:none;margin:0 8px; }
.split-list .hub-group .sessions, .project-list {
  flex:1;min-height:0;overflow-y:scroll;overscroll-behavior:contain;margin:0;padding:2px 0 8px 8px;
}
.split-handle { position:relative;z-index:2;flex:none;height:9px;margin:-4px 0 -5px;cursor:row-resize;touch-action:none; }
.split-handle::after { content:"";position:absolute;left:12px;right:12px;top:4px;height:1px;background:transparent;transition:background-color .12s; }
.split-handle:is(:hover,:active)::after { height:2px;background:var(--accent); }
.split-handle:focus-visible { outline:none; }
.split-handle:focus-visible::after { height:2px;background:var(--focus-ring); }
.project-heading { flex:none;min-height:42px;border-top:1px solid var(--line);margin:0 12px; }
.project-heading .section-tools { margin-right:-4px; }
.project-view { display:flex;gap:2px;padding:2px;border-radius:8px;background:color-mix(in srgb,var(--fg) 6%,transparent); }
.project-view button { height:24px;padding:0 8px;white-space:nowrap;border-radius:6px;font-size:12px;color:var(--fg-2); }
.source-hub :deep(.item) { background:var(--bg-active); }
.project-view button:disabled { opacity:.45;cursor:default; }
.project-view button:enabled:is(:hover,[aria-pressed="true"]) { color:var(--fg); }
.requirement-host { flex:1;min-height:0;display:flex; }
.project-row:hover .project-new, .project-row:focus-within .project-new { opacity: 1; }
@media (hover: none) { .project-new { opacity: 1; } }
.workers-toggle { display:flex;align-items:center;gap:5px;margin:-2px 0 2px 9px;padding:2px 5px;border-radius:5px;font-size:11.5px;color:var(--fg-3); }
.workers-toggle:hover { color:var(--fg-2);background:var(--bg-hover); }
.workers-toggle[aria-expanded="true"] .chev { transform:rotate(90deg); }
.workers { margin:0 0 4px 12px;padding-left:5px;border-left:1px solid var(--line); }
.side-foot { flex: none; display: flex; justify-content: space-between; border-top: 1px solid var(--line); padding: 5px 8px; }
.settings-link,.archive-link { display: flex; align-items: center; gap: 7px; height: 30px; padding: 0 8px; border-radius: 7px; color: var(--fg-2); font-size: 13px; white-space: nowrap; }
.settings-link:hover,.archive-link:hover { background: var(--bg-hover); }
.session-row,.archive-row { display:flex;align-items:center;min-width:0; }
.session-row .item { flex:1;min-width:0; }
.archive-action { opacity:0;flex:none;width:22px;height:24px; }
:is(.project-row,.session-row):is(:hover,:focus-within) .archive-action:not(:disabled) { opacity:1; }
@media (hover:none) { .archive-action { opacity:1; } }
.archive-row { padding:5px 6px;gap:5px; }
.archive-name { flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:13px; }
.archive-name small { display:block;color:var(--fg-3);overflow:hidden;text-overflow:ellipsis; }
.archive-action:disabled { opacity:0; }
.archive-count { font-size:12px;color:var(--fg-3); }
.restore,.remove,.remove-all { flex:none;padding:3px 6px;border-radius:6px;font-size:12px;color:var(--fg-2); }
.restore:hover:not(:disabled),.remove:hover:not(:disabled),.remove-all:hover:not(:disabled) { background:var(--bg-hover);color:var(--fg); }
.remove.armed,.remove-all.armed { color:var(--err);background:color-mix(in srgb, var(--err) 10%, transparent); }
.archive-tools { display:flex;align-items:center;gap:2px; }
.archive-link[aria-pressed=true] { background:var(--bg-active); }
.mark { flex:none;width:7px;height:7px;border-radius:50%; }
.mark.live { background:var(--accent);animation:blink 1s ease-in-out infinite; }
.mark.unread { background:var(--err); }
@keyframes blink { 50% { opacity:.15; } }
@media (prefers-reduced-motion: reduce) { .mark.live { animation:none; } }
</style>
