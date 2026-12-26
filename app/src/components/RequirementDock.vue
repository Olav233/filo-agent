<script setup>
import { tr } from "../lib/i18n.js";
// 当前对话 in the sidebar: every requirement this conversation handed out, by project, with nothing cut
// off. A requirement is one row, its latest round; the others open under it. A row leads to its card in the conversation. One without a card there opens in place.
import { computed, onBeforeUnmount, reactive, ref, watch } from "vue";
import Icon from "./Icon.vue";
import RequirementProgress from "./RequirementProgress.vue";
import { core, coreRequirementHubId } from "../lib/coreDesktop.js";
import { elapsedLabel, needsUser, olderProjects, permissionSubject, plainPermission, planPosition, planStates, projectActivityAt, requirementRows, requirementStatusLine, requirementWait } from "../lib/coreActivity.js";

const props = defineProps({ cards: { type: Array, default: () => [] }, reportLinks: Map });
const emit = defineEmits(["locate"]);

const statusText = computed(() => ({ queued: tr('排队中'), starting: tr('启动中'), running: tr('进行中'), done: tr('已完成'), failed: tr('没做完'), stopped: tr('已停止'), interrupted: tr('已中断') }));
const isActive = s => s === "queued" || s === "starting" || s === "running";
const unfolded = reactive(new Set());
// Requirements that list their other rounds too.
const history = reactive(new Set());
// The latest round stands for its requirement, so a failure that was made good stops counting.
const rows = computed(() => requirementRows(props.cards));
const heads = computed(() => rows.value.map(row => row.head));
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
let shownFor = core.selectedId;
// Turning to 全部项目 takes the list away too, but that is not leaving the conversation.
onBeforeUnmount(() => { if (core.selectedId !== shownFor) markSeen(unseenShown); });

watch([() => core.selectedId, () => props.cards], ([thread, cards], [previous]) => {
  if (thread !== previous) {
    markSeen(unseenShown);
    unfolded.clear();
    history.clear();
  } else if (unfolded.size) {
    const keys = new Set(cards.map(card => card.cardKey));
    for (const key of unfolded) if (!keys.has(key)) unfolded.delete(key);
  }
  shownFor = thread;
  unseenShown = unseenNow();
});

// What was sent out last comes first, both for projects and inside one.
const latestOf = row => Math.max(...row.rounds.map(({ card }) => card.created || 0));
const groups = computed(() => {
  const byProject = new Map();
  for (const row of [...rows.value].sort((a, b) => latestOf(b) - latestOf(a))) {
    const name = row.head.project?.name || tr('未命名项目');
    const key = row.head.project?.cwd || name;
    if (!byProject.has(key)) byProject.set(key, { key, name, rows: [] });
    const list = row.rounds.map((round, i) => ({ ...round, number: i + 1 }));
    const latest = list.find(({ card }) => card === row.head) ?? list.at(-1), others = list.filter(round => round !== latest).reverse();
    byProject.get(key).rows.push({ id: row.id, others: others.length, queued: others.filter(({ card }) => card.status === "queued").length,
      rounds: history.has(row.id) ? [latest, ...others] : [latest] });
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
const asks = card => needsUser(card, core.requests);
const approves = card => plainPermission(requirementWait(card, core.requests));
const stepsOf = card => card.status === "running" ? planStates(card) : [];
// What it is doing: the step it is on. That it waits for the user is said on the right.
const lineOf = card => {
  if (!isActive(card.status) || card.status === "queued") return "";
  const steps = stepsOf(card), at = planPosition(steps);
  if (asks(card)) return approves(card) ? permissionSubject(requirementWait(card, core.requests)) : at >= 0 ? steps[at].label : "";
  if (at >= 0) return steps[at].label;
  return requirementStatusLine(card, core.requests, core.requirements, tr, now.value);
};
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
const wordsOf = card => asks(card) ? approves(card) ? tr('待批准') : tr('待确认') : statusText.value[card.status] || card.status;
// On the right: where it stands, as a step count or a word. One that is done says how long it took.
const stateOf = card => {
  const steps = asks(card) ? [] : stepsOf(card), at = planPosition(steps);
  if (steps.length) return `${at < 0 ? steps.length : at + 1}/${steps.length}`;
  return card.status === "done" && timeOf(card) || wordsOf(card);
};

const leadsToCard = card => !unfolded.has(card.cardKey) && canLocate(card);
function activate(card) { leadsToCard(card) ? locate(card) : toggle(card); }
function toggle(card) {
  // Closing an earlier row would move the clicked row even without scrolling.
  if (unfolded.delete(card.cardKey)) return;
  unfolded.add(card.cardKey);
  if (ended(card)) markSeen([card.cardKey]);
}
// The conversation knows its own cards. From a project session it has yet to be opened.
function canLocate(card) {
  return card.hubThreadId === core.selectedId ? !!props.reportLinks?.has(card.cardKey)
    : isActive(card.status) || card.delivery === "submitted" || !!card.anchorItemId;
}
function locate(card) {
  if (!canLocate(card)) return;
  if (ended(card)) markSeen([card.cardKey]);
  emit("locate", card.cardKey);
}
function onEscape(event) {
  if (event.defaultPrevented) return;
  const button = event.target.closest(".unfolded")?.querySelector("[data-card]");
  if (!button) return;
  event.preventDefault();
  event.stopPropagation();
  unfolded.delete(button.dataset.card);
  button.focus({ preventScroll: true });
}
</script>

<template>
  <div class="tasks" role="region" :aria-label="tr('项目需求')" @keydown.esc="onEscape">
    <div v-if="!groups.length" class="empty">{{ tr('当前对话暂无项目需求') }}</div>
    <template v-for="group in sections" :key="group.key">
      <button v-if="group.older" class="more" type="button" :aria-expanded="showOlder" @click="showOlder = !showOlder">
        {{ tr('更早的项目') }} {{ group.older }}<Icon class="chev" name="chevron" :size="12" />
      </button>
      <section v-else :aria-label="group.name">
        <h4>{{ group.name }}</h4>
        <ul v-for="row in group.rows" :key="row.id">
          <template v-for="({ card, title, number }, i) in row.rounds" :key="card.cardKey">
            <li :class="[asks(card) ? 'wait' : card.status, { alert: alerting(card), unfolded: unfolded.has(card.cardKey), other: i }]">
              <button type="button" class="entry" :data-card="card.cardKey" :aria-expanded="leadsToCard(card) ? undefined : unfolded.has(card.cardKey)"
                :aria-label="[(i || row.others) && tr('第 {0} 轮', number), title, wordsOf(card)].filter(Boolean).join(' · ')" :title="card.requirement || title" @click="activate(card)">
                <span v-if="i" class="number">{{ tr('第 {0} 轮', number) }}</span><span v-else class="dot" aria-hidden="true" />
                <span class="what">{{ title }}<small v-if="!unfolded.has(card.cardKey) && lineOf(card)">{{ lineOf(card) }}</small></span>
                <span v-if="!unfolded.has(card.cardKey)" class="state">{{ stateOf(card) }}</span>
                <Icon v-if="!leadsToCard(card)" class="chev" name="chevron" :size="12" />
              </button>
              <RequirementProgress v-if="unfolded.has(card.cardKey)" bare :id="String(card.id)" :core-requirement="card"
                :requirement="card.requirement" :elapsed="timeOf(card)" :locatable="canLocate(card)" @locate="locate(card)" />
            </li>
            <li v-if="!i && row.others">
              <button type="button" class="rounds" :aria-expanded="history.has(row.id)" @click="toggleHistory(row)">{{ row.queued ? tr('另有 {0} 轮，{1} 轮排队中', row.others, row.queued) : tr('之前 {0} 轮', row.others) }}<Icon class="chev" name="chevron" :size="11" /></button>
            </li>
          </template>
        </ul>
      </section>
    </template>
  </div>
</template>

<style scoped>
/* Reserve the same scrollbar space before and after a round expands. */
.tasks { flex:1;min-width:0;min-height:0;overflow-y:scroll;padding:0 0 20px 8px;overscroll-behavior:contain;overflow-anchor:none;font-size:13px;container:requirements / inline-size; }
/* The project stays in view while its own rows scroll past. */
h4 { position:sticky;top:0;z-index:1;margin:0;padding:10px 8px 4px;background:var(--bg-side);color:var(--fg-3);font-size:12px;line-height:16px;font-weight:600;overflow-wrap:anywhere; }
section:first-child h4 { padding-top:4px; }
ul { list-style:none;margin:0;padding:0; }
.entry { display:flex;align-items:flex-start;gap:9px;width:100%;padding:5px 8px;border-radius:8px;line-height:19px;text-align:left;transition:background-color var(--t-fast) ease-out; }
/* The other rounds are this requirement's past, not work under it: no indent and no dot of their own. */
.other > .entry { padding-block:4px;color:var(--fg-2);font-size:12.5px;line-height:18px; }
.number { flex:none;color:var(--fg-3);font-size:12px;font-variant-numeric:tabular-nums; }
.rounds { display:flex;align-items:center;gap:5px;min-height:24px;margin:-2px 0 0 17px;padding:0 7px;border-radius:7px;color:var(--fg-3);font-size:12px; }
:is(.entry, .more, .rounds):is(:hover, :focus-visible) { background:var(--bg-hover); }
.what { flex:1;min-width:0;overflow-wrap:anywhere; }
.what small { display:block;color:var(--fg-2);font-size:12px;line-height:17px; }
.state { flex:none;color:var(--fg-3);font-size:12px;font-variant-numeric:tabular-nums; }
:is(.running, .starting, .wait, .alert) .state { color:var(--accent);font-weight:600; }
.wait .state { color:var(--warn); }
.alert .state { color:var(--err); }
.dot { flex:none;width:7px;height:7px;margin-top:6px;border-radius:50%;background:var(--fg-3); }
:is(.running, .starting) .dot { background:var(--accent);animation:pulse 1.4s ease-in-out infinite; }
.wait .dot { background:var(--warn); }
.done .dot { width:11px;height:11px;margin:4px -2px 0;border-radius:0;background:var(--settled);-webkit-mask:var(--tick);mask:var(--tick); }
.alert .dot { background:var(--err); }
.unfolded { border-radius:9px;background:var(--bg-hover); }
.unfolded .what { font-weight:550; }
.more { display:flex;align-items:center;justify-content:space-between;gap:6px;width:100%;min-height:28px;margin-top:2px;padding:0 10px;border-radius:8px;color:var(--fg-3);font-size:12px;text-align:left; }
.chev { flex:none;color:var(--fg-3);transition:transform .15s ease-out; }
.entry .chev { margin-top:4px; }
[aria-expanded="true"] > .chev { transform:rotate(90deg); }
.empty { padding:10px;color:var(--fg-3);font-size:12px; }
@keyframes pulse { 50% { opacity:.35; } }
@media (prefers-reduced-motion: reduce) { .chev { transition:none; } .dot { animation:none !important; } }
</style>
