<script setup>
import { tr } from "../lib/i18n.js";
// The sidebar and floating list share the same expanded rounds.
import { computed, nextTick, onBeforeUnmount, reactive, ref, watch } from "vue";
import Icon from "./Icon.vue";
import RequirementProgress from "./RequirementProgress.vue";
import { core, coreRequirementHubId } from "../lib/coreDesktop.js";
import { elapsedLabel, olderProjects, projectActivityAt, requirementRows, requirementStatusLine } from "../lib/coreActivity.js";

const all = defineProps({ cards: { type: Array, default: () => [] }, embedded: Boolean, reportLinks: Map });
// An answered question is part of the conversation, not a requirement to keep track of.
const props = reactive({ cards: computed(() => all.cards.filter(card => !card.answer)),
  embedded: computed(() => all.embedded), reportLinks: computed(() => all.reportLinks) });
const emit = defineEmits(["locate"]);

const statusText = computed(() => ({ queued: tr('排队中'), starting: tr('启动中'), running: tr('进行中'), done: tr('已完成'), failed: tr('失败'), stopped: tr('已停止'), interrupted: tr('已中断') }));
const isActive = s => s === "queued" || s === "starting" || s === "running";
const titleOf = card => card.requirementTitle || card.title || String(card.requirement || "").split("\n")[0];

// Only an explicit click opens the floating card. Moving the list to or from
// the sidebar must not carry a full-size frame into the conversation.
const root = ref(null);
const open = ref(false);
const expanded = computed(() => props.embedded || open.value);
const unfolded = reactive(new Set());
// Requirements whose earlier rounds are listed.
const history = reactive(new Set());
// The latest round stands for its requirement, so a failure that was made good stops counting.
const rows = computed(() => requirementRows(props.cards));
const heads = computed(() => rows.value.map(row => row.head));
// What this round was about, when it is not the requirement itself.
const roundOf = card => card.title !== card.requirementTitle ? card.title : card.follow ? tr('重试') : tr('首次派发');
const roomy = () => (root.value?.parentElement?.clientWidth || 0) >= 800 + 2 * (300 + 24);
watch(() => props.embedded, () => { open.value = false; });
function setOpen(value) {
  open.value = value;
  nextTick(() => root.value?.querySelector(value ? ".body [data-card]" : ".pill")?.focus({ preventScroll: true }));
}

// A failed or interrupted round is news until seen: once its detail was opened, or the user left the
// conversation while it showed, it stays in the list without the red mark (kept across restarts).
const SEEN = "requirementDock.seen";
const seen = ref(new Set((() => { try { return JSON.parse(localStorage.getItem(SEEN) || "[]"); } catch { return []; } })()));
const ended = card => card.status === "failed" || card.status === "interrupted";
const alerting = card => ended(card) && !seen.value.has(card.cardKey);
function markSeen(keys) {
  const fresh = keys.filter(key => !seen.value.has(key));
  if (!fresh.length) return;
  // Newest last; old keys drop off so the list stays small.
  seen.value = new Set([...seen.value, ...fresh].slice(-300));
  try { localStorage.setItem(SEEN, JSON.stringify([...seen.value])); } catch {}
}
const unseenNow = () => heads.value.filter(alerting).map(card => card.cardKey);
let unseenShown = unseenNow();
onBeforeUnmount(() => markSeen(unseenShown));

watch([() => core.selectedId, () => props.cards], ([thread, cards], [previous]) => {
  if (thread !== previous) {
    markSeen(unseenShown);
    unfolded.clear();
    history.clear();
    open.value = false;
  } else if (unfolded.size) {
    const keys = new Set(cards.map(card => card.cardKey));
    for (const key of unfolded) if (!keys.has(key)) unfolded.delete(key);
  }
  if (!cards.length) open.value = false;
  unseenShown = unseenNow();
});

// Projects in the order they were first handed a requirement; their requirements oldest first.
const groups = computed(() => {
  const byProject = new Map();
  for (const row of rows.value) {
    const name = row.head.project?.name || tr('未命名项目');
    const key = row.head.project?.cwd || name;
    if (!byProject.has(key)) byProject.set(key, { key, name, count: 0, entries: [] });
    const group = byProject.get(key);
    group.count++;
    group.entries.push({ card: row.head, row });
    for (const card of row.queued) group.entries.push({ card });
    if (history.has(row.id)) for (const card of row.earlier) group.entries.push({ card });
  }
  return [...byProject.values()];
});
// Projects without news for days wait under one line at the end. They settle there when the user comes
// to the conversation: one already in view never leaves while it is being looked at.
const older = ref(new Set());
const showOlder = ref(false);
const projects = computed(() => {
  const byProject = new Map(groups.value.map(group => [group.key, []]));
  for (const card of props.cards) byProject.get(card.project?.cwd || card.project?.name || tr('未命名项目'))?.push(card);
  const open = card => card.leadThreadId === core.selectedId || card.workers?.some(worker => worker.threadId === core.selectedId);
  const alert = new Set(heads.value.filter(alerting));
  return [...byProject].map(([key, cards]) => ({ key, at: projectActivityAt(cards, core.threads),
    keep: cards.some(card => isActive(card.status) || alert.has(card) || open(card)) }));
});
let visit = [], inView = new Set();
watch([projects, () => coreRequirementHubId.value, () => core.selectedId], ([list, ...now]) => {
  const staying = now.every((id, index) => id === visit[index]);
  const next = olderProjects(list, Date.now());
  if (staying) for (const key of next) if (inView.has(key)) next.delete(key);
  if (now[0] !== visit[0]) showOlder.value = false;
  visit = now;
  inView = new Set(list.map(project => project.key).filter(key => !next.has(key)));
  if (next.size !== older.value.size || [...next].some(key => !older.value.has(key))) older.value = next;
}, { immediate: true });
const sections = computed(() => {
  const past = groups.value.filter(group => older.value.has(group.key));
  if (!past.length) return groups.value;
  return [...groups.value.filter(group => !older.value.has(group.key)), { key: "older", older: past.length }, ...(showOlder.value ? past : [])];
});
function toggleHistory(row) { history.has(row.id) ? history.delete(row.id) : history.add(row.id); }
const activeCount = computed(() => heads.value.filter(card => isActive(card.status)).length);
const failedCount = computed(() => heads.value.filter(card => card.status === "failed" && alerting(card)).length);
// The folded card tells, without opening, whether anything still runs.
const pillState = computed(() => activeCount.value ? "running" : failedCount.value ? "failed" : "settled");
const pillText = computed(() => activeCount.value ? tr('{0} 个进行中', activeCount.value) : failedCount.value ? tr('{0} 个失败', failedCount.value) : tr('{0} 个', rows.value.length));
const activityOf = card => isActive(card.status) ? requirementStatusLine(card, core.requests, core.requirements, tr, now.value) : "";
// Run time: a running round counts up each second; a queued one has not started yet.
const now = ref(Date.now());
let clock = null;
watch(activeCount, count => {
  clearInterval(clock);
  clock = count ? setInterval(() => { now.value = Date.now(); }, 1000) : null;
  now.value = Date.now();
}, { immediate: true });
onBeforeUnmount(() => clearInterval(clock));
const timeOf = card => card.status === "queued" ? ""
  : elapsedLabel(card.started, isActive(card.status) ? null : card.ended ?? NaN, now.value, tr);
const stateOf = card => {
  const status = statusText.value[card.status] || card.status;
  const time = timeOf(card);
  return time ? `${status} · ${time}` : status;
};

// A finished round has its result in the conversation, so its row leads there. Others open in place,
// as does a finished one without a report here.
const leadsToReport = card => card.status === "done" && !unfolded.has(card.cardKey) && canLocate(card);
function activate(card) { leadsToReport(card) ? locate(card) : toggle(card); }
function toggle(card) {
  // Closing an earlier row would move the clicked row even without scrolling.
  if (unfolded.delete(card.cardKey)) return;
  unfolded.add(card.cardKey);
  if (ended(card)) markSeen([card.cardKey]);
}
function canLocate(card) {
  if (isActive(card.status)) return false;
  return card.hubThreadId === core.selectedId ? props.reportLinks.has(card.cardKey) : card.delivery === "submitted";
}
function locate(card) {
  if (!canLocate(card)) return;
  // Temporarily tuck away a floating list that would cover the report.
  if (!props.embedded && !roomy()) open.value = false;
  if (ended(card)) markSeen([card.cardKey]);
  emit("locate", card.cardKey);
}
function onEscape(event) {
  if (event.defaultPrevented || !expanded.value) return;
  const button = event.target.closest(".unfolded")?.querySelector("[data-card]");
  if (!button && props.embedded) return;
  event.preventDefault();
  event.stopPropagation();
  if (button) {
    unfolded.delete(button.dataset.card);
    button.focus({ preventScroll: true });
  } else setOpen(false);
}
</script>

<template>
  <aside v-if="props.cards.length || embedded" ref="root" :class="{ dock: !embedded, embedded, open: expanded }" :aria-label="tr('项目需求')" @keydown.esc="onEscape">
    <button v-if="!expanded" class="pill" :class="pillState" type="button" :aria-label="tr('展开项目需求（{0}）', pillText)" @click="setOpen(true)">
      <span class="pill-label">{{ tr('项目需求') }}</span>
      <span class="pill-state"><span class="dot" aria-hidden="true" />{{ pillText }}</span>
    </button>

    <div v-else class="card">
      <div v-if="!embedded" class="top">
        <strong class="top-title">{{ tr('项目需求') }}</strong>
        <span class="count">{{ rows.length }}</span>
        <button class="fold" type="button" :aria-label="tr('收起项目需求')" :title="tr('收起')" @click="setOpen(false)"><Icon name="x" :size="13" /></button>
      </div>
      <div :key="coreRequirementHubId" class="body">
        <div v-if="!groups.length" class="empty">{{ tr('当前对话暂无项目需求') }}</div>
        <template v-for="group in sections" :key="group.key">
        <button v-if="group.older" class="older" type="button" :aria-expanded="showOlder" @click="showOlder = !showOlder">
          {{ tr('更早的项目') }}<span class="group-count">{{ group.older }}</span><Icon class="chev" name="chevron" :size="12" />
        </button>
        <section v-else class="group" :aria-label="group.name">
          <h4><span class="group-name">{{ group.name }}</span><span v-if="group.count > 1" class="group-count">{{ group.count }}</span></h4>
          <ul>
            <li v-for="{ card, row } in group.entries" :key="card.cardKey" :class="[card.status, { alert: row && alerting(card), unfolded: unfolded.has(card.cardKey), past: !row, multi: row?.earlier.length }]">
              <div class="row">
                <button type="button" :data-card="card.cardKey" :aria-expanded="leadsToReport(card) ? undefined : unfolded.has(card.cardKey)"
                  :aria-label="leadsToReport(card) ? `${tr('定位回报：{0}', row ? titleOf(card) : roundOf(card))} · ${stateOf(card)}` : undefined"
                  :title="card.requirement || titleOf(card)" @click="activate(card)">
                  <span class="dot" aria-hidden="true" />
                  <span class="row-main">
                    <span class="row-top"><span class="row-title">{{ row ? titleOf(card) : roundOf(card) }}</span><span v-if="!unfolded.has(card.cardKey)" class="row-state">{{ stateOf(card) }}</span></span>
                    <span v-if="row && card.follow" class="row-round">{{ roundOf(card) }}</span>
                    <span v-if="!unfolded.has(card.cardKey) && activityOf(card)" class="row-line">{{ activityOf(card) }}</span>
                  </span>
                  <Icon v-if="!leadsToReport(card)" class="chev" name="chevron" :size="12" />
                  <span v-else class="chev" aria-hidden="true" />
                </button>
                <button v-if="row?.earlier.length" class="rounds" type="button" :aria-expanded="history.has(row.id)"
                  :aria-label="tr('{0}：之前的 {1} 轮', titleOf(card), row.earlier.length)" @click="toggleHistory(row)">{{ tr('{0} 轮', row.earlier.length + 1) }}<Icon class="chev" name="chevron" :size="10" /></button>
              </div>
              <RequirementProgress v-if="unfolded.has(card.cardKey)" bare :id="String(card.id)" :core-requirement="card"
                :requirement="card.requirement" :elapsed="timeOf(card)" :locatable="canLocate(card)" @locate="locate(card)" />
            </li>
          </ul>
        </section>
        </template>
      </div>
    </div>
  </aside>
</template>

<style scoped>
/* Floats over the top-right corner of the conversation, below the title bar. */
.dock { --dock-radius:12px;position:absolute;top:42px;right:var(--panel-inset);z-index:5;display:flex;justify-content:flex-end;max-width:calc(100% - 32px);pointer-events:none;font-size:13px; }
.dock > * { pointer-events:auto; }
.pill { display:inline-flex;align-items:center;gap:7px;height:30px;padding:0 12px;border:1px solid var(--line-strong);border-radius:var(--dock-radius);background:var(--bg-elev);box-shadow:var(--shadow);color:var(--fg-2);font-size:12.5px; }
.pill:hover { color:var(--fg);box-shadow:var(--shadow-lift); }
.pill-label { font-weight:600;color:var(--fg); }
.pill-state { display:inline-flex;align-items:center;gap:5px;color:var(--fg-3); }
.pill.running .pill-state { color:var(--accent); }
.pill.failed .pill-state { color:var(--err); }

.card { display:flex;flex-direction:column;width:300px;max-height:min(62vh, 560px);border:1px solid var(--line-strong);border-radius:var(--dock-radius);background:var(--bg-elev);box-shadow:var(--shadow-lift);overflow:hidden;
  container:requirements / inline-size; }
.top { flex:none;display:flex;align-items:center;gap:7px;height:38px;padding:0 6px 0 12px;border-bottom:1px solid var(--line); }
.top-title { flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:600; }
.count { padding:0 6px;border-radius:9px;background:var(--bg-soft);color:var(--fg-2);font-size:11px;line-height:18px; }
.fold { flex:none;display:grid;place-items:center;width:26px;height:26px;border-radius:7px;color:var(--fg-2); }
.fold:hover { background:var(--bg-hover);color:var(--fg); }
/* Reserve the same scrollbar space before and after a round expands. */
.body { overflow-y:scroll;padding:4px 6px 8px;overscroll-behavior:contain;overflow-anchor:none; }

.group + .group { margin-top:2px;border-top:1px solid var(--line); }
/* The project stays in view while its own rows scroll past. */
h4 { position:sticky;top:0;z-index:1;background:var(--bg-elev);display:flex;align-items:center;gap:6px;margin:0;padding:8px 6px 3px;font-size:11.5px;font-weight:600;color:var(--fg-3); }
.older { display:flex;align-items:center;gap:6px;width:100%;min-height:30px;margin-top:6px;padding:5px 6px;border-radius:7px;color:var(--fg-3);font-size:11.5px;font-weight:600;text-align:left; }
.older:is(:hover,:focus-visible) { background:var(--bg-hover);color:var(--fg-2); }
.older .chev { margin:0 0 0 auto; }
.older[aria-expanded="true"] .chev { transform:rotate(90deg); }
.group-name { min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap; }
.group-count { flex:none;font-weight:500; }
ul { list-style:none;margin:0;padding:0; }
.row { position:relative;display:flex;align-items:flex-start; }
.row-top { display:flex;gap:8px;min-width:0; }
.unfolded { background:var(--bg-hover);border-radius:9px; }
.unfolded .row-title { display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:4;white-space:normal;overflow-wrap:anywhere;font-weight:550; }
li [data-card] { display:flex;flex:1;align-items:flex-start;gap:8px;min-width:0;padding:6px;border-radius:7px;text-align:left; }
li button:hover { background:var(--bg-hover); }

.dot { flex:none;width:7px;height:7px;margin-top:6px;border-radius:50%;background:var(--fg-3); }
.pill .dot { margin-top:0; }
:is(li.running, li.starting) .dot, .pill.running .dot { background:var(--accent);animation:pulse 1.4s ease-in-out infinite; }
li.done .dot { background:var(--ok); }
:is(li.failed, li.interrupted).alert .dot, .pill.failed .dot { background:var(--err); }
.pill.settled .dot { background:var(--ok); }
.row-main { flex:1;min-width:0;display:grid;gap:1px; }
.row-title { flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--fg);line-height:19px; }
.row-round { overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--fg-3);font-size:11.5px; }
.past > .row [data-card] { margin-left:13px; }
.past .row-title { color:var(--fg-2);font-size:12.5px; }
/* On the line that names the latest round, clear of its text. */
.multi .row-round { padding-right:34px; }
.rounds { position:absolute;top:26px;right:4px;display:inline-flex;align-items:center;gap:3px;height:20px;padding:0 5px;border-radius:6px;color:var(--fg-3);font-size:11px; }
.rounds .chev { width:10px;margin:0; }
.rounds[aria-expanded="true"] .chev { transform:rotate(90deg); }
.row-line { overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--accent);font-size:11.5px; }
.row-state { flex:none;color:var(--fg-3);font-size:11.5px;line-height:19px; }
li.failed.alert .row-state { color:var(--err); }
.chev { flex:none;width:12px;margin-top:4px;color:var(--fg-3);transition:transform .15s ease-out; }
.unfolded [data-card] .chev { transform:rotate(90deg); }

@keyframes pulse { 50% { opacity:.35; } }
@media (max-width: 560px) {
  .dock .card { width:calc(100vw - 32px); }
}
.embedded { display:flex;min-width:0;flex:1;font-size:13px; }
.embedded .card { width:100%;max-height:none;background:none;box-shadow:none;border:0; }
.embedded .body { flex:1;min-height:0;padding:0 6px 8px; }
.embedded .empty { color:var(--fg-3);font-size:12px;padding:10px; }
.embedded h4 { padding:8px 8px 4px;background:var(--bg-side); }
.embedded .older { padding:5px 6px 5px 8px; }
.embedded li [data-card] { padding:7px 6px 7px 8px;gap:6px; }
.embedded .row-state { font-size:11px; }
@container requirements (max-width: 254px) {
  .row-top { display:grid;gap:0; }
  .rounds { top:44px; }
}
@media (prefers-reduced-motion: reduce) {
  .chev { transition:none; }
  .dot { animation:none !important; }
}
</style>
