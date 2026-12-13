<script setup>
import { tr } from "../lib/i18n.js";
import { computed } from "vue";
import { tokenRows, tokenRowsFor, count, short, shownStats } from "../lib/context.js";
import { coreActiveUsage, coreDesktop } from "../lib/coreDesktop.js";
const rows = computed(() => coreDesktop ? tokenRowsFor(coreActiveUsage.value) : tokenRows.value);
const stats = computed(() => coreDesktop ? coreActiveUsage.value : shownStats.value);
const chart = computed(() => rows.value.every(r => r.percent != null));
</script>
<template>
  <div class="usage-card">
    <div class="total"><span>{{ tr('累计 Token') }}</span><strong :title="count(stats?.tokens?.total)">{{ short(stats?.tokens?.total) }}</strong></div>
    <div v-if="chart" class="stack" aria-hidden="true">
      <i v-for="r in rows" :key="r.key" :style="{ flexGrow: r.value, background: r.color }"></i>
    </div>
    <div v-for="r in rows" :key="r.key" class="stat">
      <span class="name"><i :style="{background:r.color}"></i>{{ r.label }}</span>
      <span :title="count(r.value)">{{ short(r.value) }}</span>
      <small>{{ r.percent == null ? '—' : r.percent.toFixed(1) + '%' }}</small>
    </div>
  </div>
</template>
<style scoped>
.total, .name { display:flex; align-items:center; gap:8px; }
.total { justify-content:space-between; font-size:12px; color:var(--fg-2); }
.total strong { color:var(--fg); font-size:14px; font-variant-numeric:tabular-nums; }
.stack { display:flex; gap:2px; height:6px; margin:9px 0; border-radius:4px; overflow:hidden; background:var(--bg-soft); }
.stack i { flex-basis:0; min-width:3px; }
.stat { display:grid; grid-template-columns:minmax(0,1fr) auto 46px; gap:6px; padding:4px 0; font-size:12px; text-align:right; font-variant-numeric:tabular-nums; }
.name { color:var(--fg-2); text-align:left; }
.name i { width:10px; height:10px; flex:none; border-radius:3px; }
small { color:var(--fg-3); font-size:11px; }
</style>
