<script setup>
import { shortcut, windows } from "../lib/platform.js";
import { locale, tr, unit } from "../lib/i18n.js";
import { computed, nextTick, onBeforeUnmount, reactive, ref, watch } from "vue";
import { open } from "@tauri-apps/plugin-dialog";
import Icon from "./Icon.vue";
import NoticeStack from "./NoticeStack.vue";
import { openThread } from "../lib/preview.js";
import SessionItem from "./SessionItem.vue";
import MenuButton from "./MenuButton.vue";
import { vSegment } from "../lib/segment.js";
import { dayGroups } from "../lib/dayGroups.js";
import { ago, isConversation } from "../lib/threadPlace.js";
import {
  core, coreActiveThread, coreRequirementHubId, coreAddProject, coreApplyProjects, coreToast, coreArchiveProject,
  coreCompacting, coreSessionActivity, coreSidebarThreads, coreVisibleThreads, hasCoreBridge, coreNewAct, coreNewHub,
} from "../lib/coreDesktop.js";

const emit = defineEmits(["settings", "toggle", "compose", "search", "archive", "open", "locate"]);
defineProps({ archiveOpen: Boolean });
const archiveCount = computed(() => core.settings.archivedProjects.length + core.threads.filter(thread => thread.archived).length);
const newSessionLabel = computed(() => tr('新建对话'));
const modeList = ref(null);

const clock = ms => new Date(ms).toLocaleTimeString(locale.value, { hour: "2-digit", minute: "2-digit" });
const coreSession = thread => ({ ...thread, id: thread.threadId, path: thread.threadId });
function coreDayMeta(thread, group) {
  if (thread.local) return coreMeta(thread);
  if (!Number.isFinite(thread.modified)) return "";
  return group.recent && Date.now() - thread.modified >= 60000 ? clock(thread.modified) : ago(thread.modified);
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
  !project.ignored));
async function pickCoreFolder() {
  try {
    await coreAddProject();
  } catch (error) { coreToast(error?.message || String(error), "error"); }
}
async function registerCoreFolder(project) {
  try { await coreApplyProjects([project.cwd], "register"); }
  catch (error) { coreToast(error?.message || String(error), "error"); }
}
const coreGroupRunning = group => group.nodes.some(node => [node.lead, ...node.workers].some(thread => coreSessionActivity.value.get(thread.threadId)?.active || ["starting", "running"].includes(thread.status)));
const coreGroupUnread = group => group.nodes.some(node => [node.lead, ...node.workers].some(thread => thread.unread));
const coreMeta = thread => thread.local ? tr('未发送') : thread.modified ? ago(thread.modified) : ({ hub: tr('中控'), act: tr('动手'), lead: tr('项目主控'), worker: tr('执行线程') }[thread.role] || tr('对话'));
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
  await coreArchiveProject(group.id, true);
}
function coreOpen(thread, label) {
  openThread(thread, label);
  emit("open");
  // A deliberate hub selection includes clicking the same row again after a manual switch.
  if (thread.role === "hub" && core.selectedId === thread.threadId) core.currentProjectsOnly = true;
}
function enterComposer(opened, group) {
  if (!opened) return emit("settings", core.settings.modelReady ? "workspace" : "models");
  if (group && collapsedProjects.has(group)) setProjectExpanded(group, true);
  emit("compose");
}
function coreCreatePrimary() { enterComposer(coreNewHub()); }
function coreCreateAct(group) { enterComposer(coreNewAct(group), group.key); }
// How the conversations and the list below them share the height. By default the conversations take
// what they need up to a limit (see .hub-group). Drag the line between them, or use the arrow keys on
// it, for a share of one's own, which holds when the window changes size; double-click to reset.
const HUB_MIN = 15, HUB_MAX = 80;
const hubGroup = ref(null);
const hubShareNow = () => hubShare.value ?? (hubGroup.value?.offsetHeight ?? 0) / modeList.value.offsetHeight * 100;
const hubShare = ref((() => {
  try { const share = Number(localStorage.getItem("sidebarHubShare")); return share >= HUB_MIN && share <= HUB_MAX ? share : null; }
  catch { return null; }
})());
function setHubShare(share, save = true) {
  hubShare.value = share == null ? null : Math.round(Math.min(HUB_MAX, Math.max(HUB_MIN, share)) * 10) / 10;
  if (!save) return;
  try { share == null ? localStorage.removeItem("sidebarHubShare") : localStorage.setItem("sidebarHubShare", hubShare.value); } catch {}
}
function startSplitDrag(e) {
  if (e.button !== 0) return;
  e.preventDefault();
  const handle = e.currentTarget, box = modeList.value.getBoundingClientRect(), saved = hubShare.value, from = hubShareNow();
  handle.setPointerCapture(e.pointerId);
  const move = ev => setHubShare(from + (ev.clientY - e.clientY) / box.height * 100, false);
  const end = () => {
    handle.removeEventListener("pointermove", move);
    handle.removeEventListener("pointerup", end);
    handle.removeEventListener("pointercancel", end);
    if (hubShare.value !== saved) setHubShare(hubShare.value);
  };
  handle.addEventListener("pointermove", move);
  handle.addEventListener("pointerup", end);
  handle.addEventListener("pointercancel", end);
}
function splitKey(e) {
  const step = e.shiftKey ? 15 : 5;
  if (e.key === "ArrowUp") setHubShare(hubShareNow() - step);
  else if (e.key === "ArrowDown") setHubShare(hubShareNow() + step);
  else if (e.key === "Home") setHubShare(HUB_MIN);
  else if (e.key === "End") setHubShare(HUB_MAX);
  else return;
  e.preventDefault();
}
function coreToggle(key) { expanded.has(key) ? expanded.delete(key) : expanded.add(key); }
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

// Worker sessions are listed under their project lead, collapsed (docs/dispatcher.md).
const openWorkers = reactive(new Set());
function toggleWorkers(path) { openWorkers.has(path) ? openWorkers.delete(path) : openWorkers.add(path); }
// Whatever opens a conversation (a project report link, a requirement card, a search hit), its row
// shows and stays in view: the project opens, a worker's lead lists its workers. The hub list keeps
// the state the user left it in.
watch([() => core.selectedId, activeProjectKey, showRequirements], ([threadId, key]) => {
  const thread = coreActiveThread.value;
  if (!thread) return;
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

defineExpose({ requirementHost, showTasks: () => { core.currentProjectsOnly = true; } });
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
      <button class="hub-toggle" type="button" :aria-expanded="expanded.has('core:hub')" :aria-label="tr('对话')" @click="coreToggle('core:hub')">
        <span class="wordmark" aria-hidden="true">filo</span><Icon class="chev" name="chevron" :size="12" />
      </button>
      <button class="icon-btn search-toggle" type="button" :aria-label="tr('搜索对话')" :title="tr('搜索对话') + shortcut(' (⌘K)')" @click="$emit('search')">
        <Icon name="search" :size="16" />
      </button>
      <button class="icon-btn new" type="button" :disabled="!hasCoreBridge" :aria-label="newSessionLabel" :title="newSessionLabel + shortcut(' (⌘N)')" @click="coreCreatePrimary()">
        <Icon name="plus" :size="17" />
      </button>
    </div>
    <nav ref="modeList" class="list split-list" :aria-label="tr('项目与会话')">
      <div v-if="expanded.has('core:hub')" ref="hubGroup" class="hub-group" :class="{ sized: hubShare, brief: showRequirements }" :style="hubShare && { '--hub-share': hubShare + '%' }">
        <div class="sessions flat">
          <template v-for="group in coreHubGroups" :key="group.label">
            <div class="day">{{ group.label }}</div>
            <SessionItem v-for="s in group.rows" :key="s.threadId"
              :class="{ 'source-hub': showRequirements && !coreActiveHub && s.threadId === coreRequirementHubId }"
              :s="s" :meta="coreDayMeta(s, group)" @open="coreOpen" />
          </template>
          <div v-if="!coreHubRows.length" class="empty">{{ tr('暂无对话') }}</div>
        </div>
      </div>
      <div v-if="expanded.has('core:hub')" class="split-handle" role="separator" aria-orientation="horizontal" tabindex="0"
        :aria-label="tr('调整对话列表高度')" :aria-valuenow="hubShare ?? undefined" :aria-valuemin="HUB_MIN" :aria-valuemax="HUB_MAX"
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
                <Icon class="ficon" name="folder" :size="15" /><span class="fname">{{ group.name }}</span>
                <!-- An open project shows the state on its sessions, so only a folded one carries it. -->
                <template v-if="collapsedProjects.has(group.key)">
                <i v-if="coreGroupRunning(group)" class="mark live" :title="tr('中控任务进行中')" :aria-label="tr('中控任务进行中')"/>
                <i v-else-if="coreGroupUnread(group)" class="mark unread" :title="tr('中控任务有新结果')" :aria-label="tr('中控任务有新结果')"/>
                </template>
                <Icon v-if="group.nodes.length" class="chev" name="chevron" :size="12" />
              </button>
              <MenuButton v-if="group.key !== 'other'" class="project-more" :label="tr('{0} 的操作', group.name)" :items="projectActions(group)" />
              <button v-if="group.registered" class="icon-btn project-new" type="button" :title="group.missing ? tr('项目目录不可用，请检查工作区与项目设置。') : group.enabled === false ? tr('此项目已停用，无法发送消息或新建动手会话。') : tr('在 {0} 中新建会话', group.name)" :aria-label="tr('在 {0} 中新建会话', group.cwd || group.name)" :disabled="!hasCoreBridge || group.missing || group.enabled === false" @click="coreCreateAct(group)"><Icon name="plus" :size="13" /></button>
            </div>
            <div v-if="!collapsedProjects.has(group.key)" class="sessions flat">
              <template v-for="node in group.nodes" :key="node.lead.threadId">
                <SessionItem nested :s="coreSession(node.lead)" :meta="coreMeta(node.lead)" @open="coreOpen" />
                <template v-if="node.workers.length">
                  <button class="workers-toggle" type="button" :aria-expanded="openWorkers.has(node.lead.threadId)" @click="toggleWorkers(node.lead.threadId)">
                    <Icon class="chev" name="chevron" :size="10" />{{ node.workers.length }} {{ unit('个执行 agent', node.workers.length) }}
                  </button>
                  <div v-if="openWorkers.has(node.lead.threadId)" class="workers">
                    <SessionItem nested v-for="worker in node.workers" :key="worker.threadId" :s="coreSession(worker)" :meta="coreMeta(worker)" @open="coreOpen" />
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
    <NoticeStack @locate="$emit('locate', $event)" />
    <div class="side-foot">
      <button class="settings-link" type="button" :title="tr('设置 (⌘,)')" @click="$emit('settings')"><Icon name="settings" :size="16" />{{ tr('设置') }}</button>
      <button class="archive-link" type="button" :aria-pressed="archiveOpen" @click="$emit('archive')"><Icon name="archive" :size="16"/>{{ tr('已归档') }}<span v-if="archiveCount" class="archive-count">{{ archiveCount }}</span></button>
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
.folder { display: flex; align-items: center; gap: 9px; text-align: left; }
.actions { margin: 0 10px 4px 8px; }
.actions { display: flex; align-items: center; gap: 2px; }
.hub-toggle { display: flex; align-items: center; gap: 7px; min-height: 32px; margin: 0 auto 0 0; padding: 0 8px; border-radius: 8px; color: var(--fg-2); }
.hub-toggle:hover { background: var(--bg-hover); }
.hub-toggle[aria-expanded="true"] .chev { opacity: 0; transform: rotate(90deg); }
.hub-toggle:is(:hover, :focus-visible) .chev { opacity: 1; }
:is(.search-toggle, .new) { flex: none; width: 28px; height: 28px; }
.list { transition: opacity .15s ease-out; }
.list.leaving { opacity: .3; }
.folder:hover, .item:hover { background: var(--bg-hover); }
.time { color: var(--fg-3); font: 11px var(--sans); }
/* The scrollbar's room is always kept (its thumb is invisible until something scrolls), so
   expanding a project until the list overflows does not narrow every row. */
.list { min-height: 0; flex: 1; overflow-y: scroll; padding: 4px 0 12px 8px; }
.section-title { display: flex; align-items: center; justify-content: space-between; min-height: 34px; margin: 0 6px; font-size: 12px; color: var(--fg-2); }
.folder, .item { width: 100%; border-radius: 7px; padding: 6px 9px; }
.project-row .folder { min-height: 32px; padding: 0 8px; }
.folder { color: var(--fg-2); font-size: 13.5px; }
/* The whole row, with its buttons, darkens on hover. The project of the open conversation stands out. */
.project-row .folder { gap: 8px; }
.project-row .folder .chev { position: absolute; right: 10px; color: var(--fg-3); transition: rotate .18s var(--ease-out); }
.project-row .folder[aria-expanded="true"] .chev { rotate: 90deg; }
.project-row:is(:hover, :focus-within) .folder .chev { display: none; }
.project-row .folder .ficon { flex: none; color: var(--fg-2); }
.project-row:hover .folder .ficon, .folder.active .ficon { color: var(--fg); }
.pending-project .folder .ficon { color: var(--fg-3); }
.project-row .folder .fname { flex: 0 1 auto; }
.project-row .folder .mark { margin-left: 4px; }
.project-row { position: relative; border-radius: 8px; padding-right: 4px; }
.project-row:hover { background: var(--bg-hover); }
.project-row .folder:hover { background: transparent; }
.project-row:hover .folder, .folder.active { color: var(--fg); }
.folder.active { font-weight: 600; }
.fname, .title, .snippet, .time { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.fname { flex: 1; }
.wordmark {
  font: italic 700 21px/1 Georgia, serif;
  letter-spacing: -.02em;
  margin: -2px 0;
  padding: 1px 3px 1px 0;
  overflow: visible;
  color: var(--fg);
}
.chev { flex: none; }
.sessions { margin: 2px 0 6px 13px; border-left: 1px solid var(--line); padding-left: 5px; }
/* Sessions sit flush under the project name, one line each. */
.sessions.flat { margin: 0 0 6px; border-left: 0; padding-left: 0; }
/* Session titles line up with the project name, past its folder icon; the highlight keeps the full row. */
.sessions.flat :deep(.item) { min-height: 28px; justify-content: center; margin: 0; padding: 4px 8px 4px 31px; }
.sessions.flat .workers :deep(.item) { padding-left: 10px; }
.sessions.flat :deep(.title) { font-size: 13px; color: var(--fg-2); }
.sessions.flat :deep(.item.on .title) { color: var(--fg); }
/* Under a project the title is all there is, so it may take a second line. */
.project-list :deep(.title) { display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; white-space: normal; overflow-wrap: anywhere; line-height: 19px; }
.sessions.flat :deep(:is(.snippet, .time)) { display: none; }
.sessions.flat .empty { padding: 4px 8px 4px 31px; }
.sessions.flat .workers-toggle { margin: 0 0 2px 26px; }
.sessions.flat .workers { margin-left: 31px; }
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
.day { padding:14px 8px 4px;color:var(--fg-3);font-size:12px;line-height:16px; }
.day:first-child { padding-top:8px; }
.hub-group .sessions.flat :deep(.item) { flex-direction:row;align-items:center;justify-content:flex-start;gap:8px;min-height:32px;padding:0 8px; }
.hub-group .sessions.flat :deep(.title) { font-size:13.5px;color:var(--fg); }
.hub-group .sessions.flat :deep(.line) { flex:1; }
.hub-group .sessions.flat :deep(.staged .time) { display:none; }
.hub-group .sessions.flat :deep(.item:not(.staged) .time) { display:block;flex:none; }
.hub-group .sessions.flat .empty { padding-left:8px; }
@media (hover:hover) {
  .hub-group .sessions.flat :deep(.line) { padding-right:0; }
  .hub-group .sessions.flat :deep(.session-row:is(:hover,:focus-within,.menu) .time) { visibility:hidden; }
}
.split-list { display:flex;flex-direction:column;overflow:hidden;padding:0; }
.split-list .hub-group { display:flex;flex-direction:column;flex:0 1 auto;min-height:64px;max-height:40%; }
/* The tasks of the open conversation are what is being looked at: they get more of the height. */
.split-list .hub-group.brief { max-height:27%; }
.split-list .hub-group.sized { flex-basis:var(--hub-share);max-height:none; }
:is(.project-list, .requirement-host) { flex:1 0 170px; }
.split-list .hub-group .sessions, .project-list {
  min-height:0;overflow-y:scroll;overscroll-behavior:contain;margin:0;padding:0 0 20px 8px;
}
/* What goes on below fades out instead of being cut through. */
.split-list .hub-group .sessions, .project-list, .requirement-host :deep(.tasks) { -webkit-mask-image:linear-gradient(#000 calc(100% - 28px),transparent);mask-image:linear-gradient(#000 calc(100% - 28px),transparent); }
.split-handle { position:relative;z-index:2;flex:none;height:9px;margin:-4px 0 -5px;cursor:row-resize;touch-action:none; }
.split-handle::after { content:"";position:absolute;left:10px;right:12px;top:4px;height:1px;background:transparent;transition:background-color .12s; }
.split-handle:is(:hover,:active)::after { height:2px;background:var(--accent); }
.split-handle:focus-visible { outline:none; }
.split-handle:focus-visible::after { height:2px;background:var(--focus-ring); }
/* The lines in the sidebar end where its rows do. */
.project-heading { flex:none;min-height:42px;border-top:1px solid var(--line);margin:0 12px 0 10px; }
.project-heading .section-tools { margin-right:-2px; }
.project-view { --seg-r:7px;display:flex;padding:2px;border-radius:9px;background:var(--bg-active); }
.project-view button { height:24px;padding:0 11px;white-space:nowrap;border-radius:7px;font-size:12.5px;color:var(--fg-2); }
.source-hub :deep(.item) { background:var(--bg-active); }
.project-view button:disabled { opacity:.45;cursor:default; }
.project-view button:enabled:is(:hover,[aria-pressed="true"]) { color:var(--fg); }
.requirement-host { min-height:0;display:flex; }
.project-row:hover .project-new, .project-row:focus-within .project-new { opacity: 1; }
@media (hover: none) { .project-new { opacity: 1; } }
.workers-toggle { display:flex;align-items:center;gap:5px;padding:2px 5px;border-radius:5px;font-size:11.5px;color:var(--fg-3); }
.workers-toggle:hover { color:var(--fg-2);background:var(--bg-hover); }
.workers-toggle[aria-expanded="true"] .chev { transform:rotate(90deg); }
.workers { margin:0 0 4px 12px;padding-left:5px;border-left:1px solid var(--line); }
.side-foot { flex: none; display: flex; justify-content: space-between; margin: 0 12px 0 10px; padding: 6px 0; border-top: 1px solid var(--line); }
.settings-link,.archive-link { display: flex; align-items: center; gap: 6px; height: 28px; margin: 0 -2px; padding: 0 8px; border-radius: 7px; color: var(--fg-2); font-size: 13px; white-space: nowrap; }
.settings-link:hover,.archive-link:hover { background: var(--bg-hover); color: var(--fg); }
.session-row { display:flex;align-items:center;min-width:0; }
.session-row .item { flex:1;min-width:0; }
.archive-action { opacity:0;flex:none;width:22px;height:24px; }
:is(.project-row,.session-row):is(:hover,:focus-within) .archive-action:not(:disabled) { opacity:1; }
@media (hover:none) { .archive-action { opacity:1; } }
.archive-action:disabled { opacity:0; }
.archive-count { font-size:12px;color:var(--fg-3); }
.archive-link[aria-pressed=true] { background:var(--bg-active); }
.mark { flex:none;width:7px;height:7px;border-radius:50%; }
.mark.live { background:var(--accent);animation:blink 1s ease-in-out infinite; }
.mark.unread { background:var(--ok); }
@keyframes blink { 50% { opacity:.3; } }
@media (prefers-reduced-motion: reduce) { .mark.live { animation:none; } }
</style>
