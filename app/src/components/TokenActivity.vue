<script>
import { shallowRef } from "vue";
import { core, coreDesktop } from "../lib/coreDesktop.js";
import { invoke } from "@tauri-apps/api/core";
const history = shallowRef(null);
const failed = shallowRef(false);
let pending;
// The compact chart and settings may share a request. If a turn settles or
// history changes mid-read, discard the stale snapshot and read once more.
function refresh() {
  if (pending) return pending;
  const revision = core.activityRevision;
  pending = invoke("token_activity").then(data => {
    if (revision !== core.activityRevision) return;
    history.value = data;
    failed.value = false;
  }).catch(() => {
    if (revision === core.activityRevision) failed.value = true;
  }).finally(() => {
    pending = null;
    if (revision !== core.activityRevision && !document.hidden) return refresh();
  });
  return pending;
}
</script>

<script setup>
import { computed, onMounted, onBeforeUnmount, ref, watch } from "vue";
import { calendarWeeks, localDay, usageSummary } from "../lib/tokenCalendar.js";
import { locale, tr } from "../lib/i18n.js";
import Icon from "./Icon.vue";
import UiSelect from "./UiSelect.vue";
import { vSegment } from "../lib/segment.js";

const props = defineProps({ compact: Boolean });
defineEmits(["open"]);
const today = ref(localDay());
const selectedYear = ref(Number(today.value.slice(0, 4)));
const period = ref("daily");
const selected = ref(null);
let timer;
function update() {
  if (document.hidden) return;
  const previous = Number(today.value.slice(0, 4));
  today.value = localDay();
  if (selectedYear.value === previous && previous !== Number(today.value.slice(0, 4))) {
    selectedYear.value = Number(today.value.slice(0, 4));
    selected.value = null;
  }
  refresh();
}
if (coreDesktop) {
  watch(() => [core.activityRevision, core.connection], () => {
    if (core.connection === "ready") update();
  });
}
onMounted(() => {
  update();
  window.addEventListener("focus", update);
  timer = setInterval(update, 60000);
});
onBeforeUnmount(() => { window.removeEventListener("focus", update); clearInterval(timer); });
const days = computed(() => history.value || {});
const years = computed(() => [...new Set([Number(today.value.slice(0, 4)), ...Object.keys(days.value).map(k => Number(k.slice(0, 4)))])].sort((a,b) => b-a));
watch(years, values => {
  if (!values.includes(selectedYear.value)) {
    selectedYear.value = Number(today.value.slice(0, 4));
    selected.value = null;
  }
});
const stats = computed(() => usageSummary(days.value, today.value));
const periods = [["daily","按日"], ["weekly","按周"], ["monthly","按月"]];
const weeks = computed(() => calendarWeeks(days.value, selectedYear.value, today.value, props.compact));
const cells = computed(() => weeks.value.flat());
const number = computed(() => new Intl.NumberFormat(locale.value));
const abbreviated = computed(() => new Intl.NumberFormat(locale.value, {notation:"compact", maximumFractionDigits:1}));
const monthFmt = computed(() => new Intl.DateTimeFormat(locale.value, {month:"short",timeZone:"UTC"}));
const month = n => monthFmt.value.format(new Date(Date.UTC(selectedYear.value, n, 1)));
const stamp = c => c.key + " · " + number.value.format(c.value) + " tokens";
const fmt = n => history.value ? abbreviated.value.format(n) : "—";
const dayFmt = computed(() => new Intl.DateTimeFormat(locale.value, {month:"short",day:"numeric",timeZone:"UTC"}));
const weekdayFmt = computed(() => new Intl.DateTimeFormat(locale.value, {weekday:"narrow",timeZone:"UTC"}));
// 2024-01-01 was a Monday; rows run Monday to Sunday and only Mon/Wed/Fri are labelled.
const weekdays = computed(() => Array.from({length:7}, (_, i) => i % 2 || i > 4 ? "" : weekdayFmt.value.format(new Date(Date.UTC(2024, 0, 1 + i)))));
const shiftDay = (key, n) => new Date(Date.parse(key + "T00:00:00Z") + n * 86400000).toISOString().slice(0, 10);
const sumRange = (from, to) => Object.entries(days.value).reduce((s, [k, v]) => k >= from && k <= to ? s + v : s, 0);
const recent = computed(() => {
  const current = sumRange(shiftDay(today.value, -29), today.value);
  const previous = sumRange(shiftDay(today.value, -59), shiftDay(today.value, -30));
  return { current, change: previous ? (current - previous) / previous : null };
});
const peakDay = computed(() => Object.entries(days.value).reduce((best, [k, v]) => k <= today.value && v > 0 && (!best || v > days.value[best]) ? k : best, null));
const percent = computed(() => new Intl.NumberFormat(locale.value, {style:"percent",maximumFractionDigits:0,signDisplay:"exceptZero"}));
const monthMarks = computed(() => period.value === "monthly"
  ? Array.from({length:12}, (_, i) => ({ col:i + 1, label:month(i) }))
  : weeks.value.flatMap((week, i) => week.filter(c => c.inRange && c.key.endsWith("-01")).map(c => ({ col:i + 1, label:month(Number(c.key.slice(5, 7)) - 1) }))));
const peak = computed(() => Math.max(1, ...cells.value.filter(c => c.available).map(c => c.value)));
function level(c) {
  if (!c.available) return "outside";
  if (!c.value) return "zero";
  const ratio = c.value / peak.value;
  return ratio > .66 ? "v4" : ratio > .25 ? "v3" : ratio > .08 ? "v2" : "v1";
}
const groups = computed(() => {
  if (period.value === "weekly") return weeks.value.map(week => {
    const within = week.filter(c => c.inRange);
    return { key: within[0].key + " – " + within.at(-1).key, available: within[0].available, value: within.reduce((s,c) => s + (c.available ? c.value : 0), 0) };
  });
  return Array.from({length:12}, (_, i) => {
    const key = selectedYear.value + "-" + String(i+1).padStart(2,"0");
    return { key, available: key <= today.value.slice(0, 7), value: cells.value.reduce((s,c) => s + (c.available && c.key.startsWith(key) ? c.value : 0), 0) };
  });
});
const groupPeak = computed(() => Math.max(1, ...groups.value.map(g => g.value)));
const hasYearData = computed(() => cells.value.some(c => c.available && c.value > 0));
// Keep the full year's axis but stop keyboard and hover navigation at this period.
const plotted = computed(() => (period.value === "daily" ? cells.value : groups.value).filter(c => c.available));
const pointIndex = computed(() => {
  const i = plotted.value.findIndex(p => p.key === selected.value);
  return i < 0 ? plotted.value.length - 1 : i;
});
const detail = computed(() => selected.value && plotted.value[pointIndex.value] ? stamp(plotted.value[pointIndex.value]) : "");
function browse(event) {
  const last = plotted.value.length - 1;
  const moves = { Home: 0, End: last, ArrowLeft: pointIndex.value - 1, ArrowDown: pointIndex.value - 1,
    ArrowRight: pointIndex.value + 1, ArrowUp: pointIndex.value + 1 };
  if (!Object.hasOwn(moves, event.key) || last < 0) return;
  event.preventDefault();
  selected.value = plotted.value[Math.min(last, Math.max(0, moves[event.key]))].key;
}
</script>

<template>
  <button v-if="compact" type="button" class="activity-mini" :aria-label="tr('查看使用统计')" @click="$emit('open')">
    <span class="mini-copy"><b>{{ tr('Token 活动') }}</b><small>{{ failed ? tr('无法读取用量') : tr('最近 16 周') }}</small></span>
    <span class="mini-grid" aria-hidden="true"><i v-for="c in cells" :key="c.key" :class="level(c)" :title="c.available ? stamp(c) : ''"/></span>
    <Icon name="chevron" :size="12" class="forward"/>
  </button>
  <div v-else class="dashboard">
    <div class="summary">
      <div class="hero" :title="history ? number.format(stats.total) : ''">
        <span>{{ tr('累计 Token 数') }}</span>
        <strong>{{ fmt(stats.total) }}</strong>
        <small v-if="history">{{ tr('近 30 天 {0}', fmt(recent.current)) }}<b v-if="recent.change !== null" :class="recent.change >= 0 ? 'up' : 'down'">{{ tr('较前 30 天 {0}', percent.format(recent.change)) }}</b></small>
      </div>
      <dl class="stats">
        <div :title="history ? number.format(stats.peak) : ''"><dt>{{ tr('单日峰值') }}</dt><dd>{{ fmt(stats.peak) }}</dd><small v-if="peakDay">{{ dayFmt.format(new Date(peakDay + 'T00:00:00Z')) }}</small></div>
        <div><dt>{{ tr('活跃日均') }}</dt><dd>{{ fmt(stats.active ? Math.round(stats.total / stats.active) : 0) }}</dd></div>
        <div><dt>{{ tr('活跃天数') }}</dt><dd>{{ history ? number.format(stats.active) : '—' }}</dd></div>
        <div><dt>{{ tr('当前连续天数') }}</dt><dd>{{ history ? number.format(stats.current) : '—' }}</dd><small v-if="history">{{ tr('最长 {0} 天', number.format(stats.longest)) }}</small></div>
      </dl>
    </div>
    <div class="plot">
      <header><h4>{{ tr('Token 活动') }}</h4>
        <UiSelect v-model="selectedYear" class="year" size="sm" :label="tr('年份')" :options="years.map(y => ({ value:y, label:String(y) }))" @update:model-value="selected = null"/>
        <div v-segment class="periods"><button v-for="[key,label] in periods" :key="key" type="button" :aria-pressed="period === key" @click="period = key; selected = null">{{ tr(label) }}</button></div>
      </header>
      <p v-if="failed" role="status">{{ tr('无法读取用量') }} <button type="button" class="retry" @click="refresh">{{ tr('重试读取') }}</button></p>
      <p v-else-if="!history" role="status">{{ tr('正在读取用量…') }}</p>
      <template v-if="history">
        <div class="chart">
          <div class="weekdays" :class="{ hidden: period !== 'daily' }" aria-hidden="true"><span v-for="(d, i) in weekdays" :key="i">{{ d }}</span></div>
          <div class="chart-input" tabindex="0" role="slider" :aria-label="tr('统计日期')" :aria-valuemin="1"
            :aria-valuemax="plotted.length" :aria-valuenow="pointIndex + 1" :aria-valuetext="plotted[pointIndex] ? stamp(plotted[pointIndex]) : ''"
            @focus="selected = plotted[pointIndex]?.key" @blur="selected = null" @keydown="browse"
            @mouseleave="!$event.currentTarget.matches(':focus') && (selected = null)">
            <div v-if="period === 'daily'" class="heatmap" :style="{ '--weeks':weeks.length }">
              <i v-for="c in cells" :key="c.key" :class="level(c)" :title="c.available ? stamp(c) : ''" :data-today="c.key === today || undefined" :data-current="selected === c.key || undefined" @mouseenter="selected = c.available ? c.key : null"/>
            </div>
            <div v-else class="bars">
              <span v-for="g in groups" :key="g.key" :title="g.available ? stamp(g) : ''" :data-current="selected === g.key || undefined" :class="{ outside: !g.available }" @mouseenter="selected = g.available ? g.key : null"><i :style="{height:Math.max(g.value ? 2 : 0, 100*g.value/groupPeak)+'%'}"/></span>
            </div>
          </div>
          <div class="months" :style="{ '--cols': period === 'monthly' ? 12 : weeks.length }" aria-hidden="true"><span v-for="m in monthMarks" :key="m.col" :style="{ gridColumnStart:m.col }">{{ m.label }}</span></div>
        </div>
        <footer><span class="detail">{{ detail || (!hasYearData ? tr('暂无 Token 记录') : tr('本机历史会话')) }}</span>
          <span v-if="period === 'daily'" class="legend">{{ tr('少') }} <i v-for="l in ['zero','v1','v2','v3','v4']" :key="l" :class="l"/> {{ tr('多') }}</span></footer>
      </template>
    </div>
  </div>
</template>

<style scoped>
.activity-mini,.dashboard { --tile:color-mix(in srgb,var(--fg) 8%,var(--bg-elev)); --ink:var(--d-blue); }
.zero { background:var(--tile); }
.outside { background:transparent; }
.v1 { background:color-mix(in srgb,var(--ink) 25%,var(--tile)); }
.v2 { background:color-mix(in srgb,var(--ink) 48%,var(--tile)); }
.v3 { background:color-mix(in srgb,var(--ink) 72%,var(--tile)); }
.v4 { background:var(--ink); }
.activity-mini { display:flex; align-items:center; justify-content:center; gap:18px; max-width:calc(100% - 32px); margin:8px auto 0; padding:5px 9px; border-radius:8px; color:var(--fg-2); }
.activity-mini:hover { background:var(--bg-hover); }
.mini-copy { display:grid; gap:4px; text-align:left; font-size:14px; }
.mini-copy b { font-weight:550; } .mini-copy small { color:var(--fg-3); font-size:12px; }
.mini-grid,.heatmap { display:grid; grid-template-rows:repeat(7,1fr); grid-auto-flow:column; }
/* Square cells sized from the window height, so the start page grows the grid only where there is room. */
.mini-grid { --cell:clamp(7px,1.75vh,13px); gap:2px; grid-template-columns:repeat(16,var(--cell)); grid-template-rows:repeat(7,var(--cell)); }
.mini-grid i { border-radius:2px; }
.forward { color:var(--fg-3); transform:rotate(-90deg); }
.dashboard { display:grid; gap:12px; min-width:0; container-type:inline-size; }
.summary,.plot { background:var(--bg); border:1px solid var(--line); border-radius:14px; }
.summary { display:grid; grid-template-columns:minmax(0,1fr) minmax(0,2fr); }
.hero { display:grid; align-content:center; gap:6px; padding:18px 20px; border-right:1px solid var(--line); min-width:0; }
.hero > span,.stats dt { font-size:11.5px; color:var(--fg-2); }
.hero strong { font-size:clamp(26px,4.4cqw,36px); font-weight:650; line-height:1.1; letter-spacing:-.02em; font-variant-numeric:tabular-nums; }
.hero small { display:flex; flex-wrap:wrap; gap:2px 8px; font-size:11.5px; color:var(--fg-3); }
.hero small b { font-weight:500; color:var(--fg-2); }
.hero small b.up::before { content:"↑ "; } .hero small b.down::before { content:"↓ "; }
.stats { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:1px; margin:0; background:var(--line); border-radius:0 13px 13px 0; overflow:hidden; }
.stats > div { display:grid; align-content:start; gap:4px; padding:14px 18px; min-width:0; background:var(--bg); }
.stats dd { margin:0; font-size:19px; font-weight:600; line-height:1.2; font-variant-numeric:tabular-nums; }
.stats small { font-size:11px; color:var(--fg-3); }
.plot { min-width:0; padding:16px 18px 14px; }
.plot header,.plot footer,.periods,.legend { display:flex; align-items:center; gap:6px; }
.plot header { flex-wrap:wrap; margin-bottom:18px; }
.plot h4 { margin-right:auto; font-size:13.5px; font-weight:600; }
.year { width:84px; --select-line:var(--line); }
.periods { background:var(--bg-soft); padding:2px; border-radius:7px; gap:1px; }
.periods button { font-size:11.5px; padding:3px 9px; border-radius:5px; color:var(--fg-2); }
.periods button[aria-pressed=true] { color:var(--fg); }
.chart { display:grid; grid-template-columns:auto minmax(0,1fr); gap:6px 8px; }
/* Zero own height: the labels take the heatmap's row height instead of stretching it in small sizes. */
.weekdays { display:grid; grid-template-rows:repeat(7,minmax(0,1fr)); gap:3px; height:0; min-height:100%; font-size:10px; line-height:1; color:var(--fg-3); }
.weekdays span { display:flex; align-items:center; min-height:0; }
.weekdays.hidden { visibility:hidden; }
.heatmap { grid-template-columns:repeat(var(--weeks),minmax(0,1fr)); gap:3px; }
.heatmap i { aspect-ratio:1; border-radius:3px; transition:outline-color .12s; }
.heatmap [data-today] { box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--ink) 60%,transparent); }
.chart-input { border-radius:4px; }
.chart-input:focus-visible { outline:2px solid var(--focus-ring); outline-offset:4px; }
.chart-input [data-current] { outline:1.5px solid var(--fg-2); outline-offset:0; }
.bars { display:flex; align-items:stretch; gap:3px; height:clamp(72px,17cqw,132px); border-bottom:1px solid var(--line-strong); }
.bars span { flex:1; display:flex; align-items:flex-end; border-radius:4px 4px 0 0; }
.bars span:not(.outside):hover,.bars span[data-current] { background:var(--bg-hover); outline:0; }
.bars i { width:100%; background:color-mix(in srgb,var(--ink) 78%,var(--tile)); border-radius:3px 3px 0 0; transition:background-color .12s; }
.bars span[data-current] i { background:var(--ink); }
.months { grid-column:2; display:grid; grid-template-columns:repeat(var(--cols),minmax(0,1fr)); font-size:10.5px; color:var(--fg-3); }
.months span { grid-row:1; white-space:nowrap; }
.plot footer { justify-content:space-between; min-height:18px; margin-top:14px; gap:8px; font-size:11.5px; color:var(--fg-2); }
.detail { min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; font-variant-numeric:tabular-nums; }
.legend { flex:none; gap:3px; font-size:11px; color:var(--fg-3); } .legend i { width:10px; height:10px; border-radius:3px; }
.retry { color:var(--accent); } .plot p { font-size:12px; color:var(--fg-2); }
@container (max-width:600px) {
  .summary { grid-template-columns:minmax(0,1fr); }
  .hero { border-right:0; border-bottom:1px solid var(--line); padding:14px 16px; }
  .stats { border-radius:0 0 13px 13px; }
  .stats > div { padding:12px 16px; }
}
@container (max-width:420px) { .months span:nth-child(even) { visibility:hidden; } .plot { padding:12px; } .heatmap,.weekdays { gap:2px; } .heatmap i { border-radius:2px; } }
@media (max-height:560px) { .activity-mini { margin-top:0; padding-block:2px; } .mini-grid { --cell:3px; gap:1px; } }
</style>
