<script setup>
import { tr } from "../lib/i18n.js";
import Icon from "./Icon.vue";
import SessionUsage from "./SessionUsage.vue";
import { short, count, compositionFor, compositionRows } from "../lib/context.js";
import { computed, ref, watch } from "vue";
import { activeCatalog, reconnectServer, serverStatus, threadCatalog } from "../lib/coreCapabilities.js";
import {
  coreRunning, coreToast, core, coreActiveCompacting, coreActiveRole, coreActiveThread, coreActiveUsage,
  coreCanCompactThread, coreContextCapacity, coreCompactThread, coreLoadThreadUsage, coreMessages,
} from "../lib/coreDesktop.js";
// What the environment rows describe.
const kind = computed(() => coreActiveRole.value === "hub" ? "hub" : coreActiveRole.value === "chat" ? "chat" : "project");
const panelContext = computed(() => {
  const usage = coreActiveUsage.value?.contextUsage;
  const capacity = usage?.contextWindow ?? coreContextCapacity(coreActiveThread.value);
  const used = usage?.tokens;
  const known = Number.isFinite(used) && capacity > 0;
  return { used, capacity, percent:known ? used / capacity * 100 : null, free:known ? Math.max(0, capacity - used) : null };
});
const panelComposition = computed(() => {
  const sizes = coreActiveUsage.value?.composition;
  return sizes ? compositionRows(sizes) : compositionFor(coreMessages.value);
});
// The part pointed at says its own size.
const hot = ref("");
const lit = computed(() => panelComposition.value.find(row => row.key === hot.value));
const used = computed(() => panelContext.value.percent == null ? panelComposition.value.length ? 30 : 0 : Math.min(100, panelContext.value.percent));
const parts = computed(() => panelComposition.value.length ? panelComposition.value.map(row => ({ ...row, share: row.percent * used.value / 100 })) : used.value ? [{ key: "all", share: used.value, color: "var(--d-blue)" }] : []);
const room = computed(() => Math.max(0.5, 100 - used.value));
const usageError = computed(() => core.usages.get(core.selectedId)?.error || "");
const compacting = computed(() => coreActiveCompacting.value);
const canCompactNow = computed(() => coreCanCompactThread(coreActiveThread.value));
function compactNow() {
  // A disabled button must not reach core at all.
  if (!canCompactNow.value) return;
  coreCompactThread(core.selectedId);
}
watch(() => core.selectedId, threadId => { coreLoadThreadUsage(threadId); }, { immediate:true });

defineEmits(["settings"]);
const reconnecting = ref("");
async function reconnect(server) {
  if (reconnecting.value) return;
  reconnecting.value = server;
  try { await reconnectServer(server); }
  catch (e) { coreToast(e.message || String(e), "error"); }
  finally { reconnecting.value = ""; }
}
</script>

<template>
  <!-- The context in use, as a card opened from the ring in the status line. -->
  <div id="context-card" class="context-card" role="dialog" :aria-label="tr('上下文')">
    <header>
      <strong>{{ tr('上下文') }}</strong>
      <button type="button" class="compact" :disabled="!canCompactNow" @click="compactNow">{{ compacting ? tr('正在压缩…') : tr('压缩会话') }}</button>
    </header>
    <section class="capacity" @pointerleave="hot = ''">
      <p class="figure" :title="panelContext.free == null ? undefined : tr('剩余 {0} Token', count(panelContext.free))"><template v-if="lit"><b>{{ short(lit.tokens) }}</b><span>{{ lit.label }}</span></template>
        <template v-else-if="panelContext.percent == null"><b>—</b><span>{{ tr('用量待更新') }}</span></template><template v-else><b>{{ short(panelContext.used) }}</b><span>/ {{ short(panelContext.capacity) }}</span></template></p>
      <!-- The parts are estimated; together they are drawn as long as what is really in use. -->
      <div class="track" :role="panelContext.percent == null ? 'img' : 'meter'" :aria-label="panelContext.percent == null ? tr('上下文占用待更新') : tr('上下文占用')" aria-valuemin="0" aria-valuemax="100" :aria-valuenow="panelContext.percent == null ? undefined : Math.min(100, panelContext.percent)" :aria-valuetext="panelContext.percent == null ? tr('等待核心更新用量') : count(panelContext.used) + ' Token'">
        <i v-for="r in parts" :key="r.key" :class="{ dim: hot && hot !== r.key }" :style="{ flexGrow: r.share, background: r.color }" @pointerenter="hot = r.key" />
        <i class="room" :class="{ dim: hot }" :style="{ flexGrow: room }" @pointerenter="hot = ''" />
      </div>
      <ul v-if="panelComposition.length" class="legend" :aria-label="tr('上下文构成（估算）')" :title="tr('上下文构成（估算）')">
        <li v-for="r in panelComposition" :key="r.key" :class="{ on: hot === r.key }" @pointerenter="hot = r.key"><i :style="{ background: r.color }" /><span>{{ r.label }}</span><small>{{ Math.round(r.percent) }}%</small></li>
      </ul>
      <p v-if="usageError" class="hint error" role="alert">{{ usageError }}</p>
    </section>
    <section class="extras">
      <details class="more"><summary><span>{{ tr('会话累计用量') }}</span><Icon name="chevron" :size="12"/></summary><SessionUsage /></details>
      <details v-if="kind === 'project'" class="more">
        <summary><span>{{ tr('技能与 MCP') }}</span><Icon name="chevron" :size="12"/></summary>
        <dl>
          <dt>{{ tr('技能') }}</dt><dd>{{ activeCatalog.skills.length }}</dd>
          <dt>{{ tr('提示模板') }}</dt><dd>{{ activeCatalog.prompts.length }}</dd>
        </dl>
        <div v-for="server in activeCatalog.mcp" :key="server.name" class="server">
          <div>{{ server.name }}<small>{{ serverStatus(server) }}</small></div>
          <button v-if="server.enabled && threadCatalog && coreActiveThread?.sessionRef" type="button" class="icon-btn"
            :disabled="coreRunning || !!reconnecting || coreActiveThread.archived" :aria-label="tr('重新连接 {0}', server.name)" :title="tr('重新连接 {0}', server.name)" @click="reconnect(server.name)">
            <Icon name="refresh" :size="13"/>
          </button>
        </div>
      </details>
    </section>
  </div>
</template>
<style scoped>
.context-card { display:flex; flex-direction:column; width:min(300px, calc(100vw - 24px)); max-height:min(70vh, 560px); overflow:auto; overscroll-behavior:contain; padding:14px 14px 6px; border:1px solid var(--line-strong); border-radius:16px; background:var(--bg-elev); box-shadow:var(--shadow-lift); color:var(--fg); font-size:12.5px; text-align:left; cursor:default; animation:card-in .14s var(--ease-out, ease-out); }
header,summary { display:flex; align-items:center; justify-content:space-between; gap:8px; }
header strong { font-size:14px; font-weight:600; }
p,dl,dd { margin:0; }
dd,small { font-variant-numeric:tabular-nums; }
.compact { flex:none; height:26px; padding:0 10px; border-radius:8px; background:var(--fg); color:var(--bg); font-size:12.5px; font-weight:600; }
.compact:disabled { background:var(--bg-soft); color:var(--fg-2); }
.figure { display:flex; align-items:baseline; gap:6px; margin:8px 0 12px; color:var(--fg-2); font-size:13px; font-variant-numeric:tabular-nums; }
.figure b { color:var(--fg); font-size:26px; line-height:30px; font-weight:600; }
.track { display:flex; gap:3px; height:28px; }
.track i { flex-basis:0; min-width:3px; border-radius:4px; transition:flex-grow .8s cubic-bezier(.65,0,.2,1), opacity .22s; }
.track i:first-child { border-radius:7px 4px 4px 7px; }
.track .room { border-radius:4px 7px 7px 4px; background:var(--bg-active); }
.track .dim { opacity:.22; }
.legend { display:flex; flex-wrap:wrap; gap:6px; margin:12px 0; padding:0; list-style:none; }
.legend li { display:inline-flex; align-items:center; gap:7px; height:26px; padding:0 10px; border-radius:99px; background:var(--bg-soft); transition:background-color .16s; }
.legend li.on { background:var(--bg-active); }
.legend i { flex:none; width:8px; height:8px; border-radius:2px; }
.legend small { color:var(--fg-3); font-size:12px; }
.hint { margin:6px 0; font-size:12px; line-height:1.5; }
.hint.error { color:var(--err); overflow-wrap:anywhere; }
.extras { padding:4px 0; border-top:1px solid var(--line); }
dl { display:grid; grid-template-columns:auto minmax(0,1fr); gap:6px 10px; }
dt { color:var(--fg-2); }
dd { text-align:right; overflow-wrap:anywhere; }
.more + .more { margin-top:2px; }
summary { padding:6px 0; cursor:pointer; list-style:none; color:var(--fg-2); }
summary:hover { color:var(--fg); }
summary::-webkit-details-marker { display:none; }
summary span { flex:1; }
summary svg { color:var(--fg-3); transition:transform .15s; }
details[open] summary svg { transform:rotate(90deg); }
details[open] { padding-bottom:6px; }
details dl { padding:0 2px 4px 8px; }
.server { display:flex; align-items:center; justify-content:space-between; gap:8px; padding-top:7px; overflow-wrap:anywhere; }
.server small { display:block; color:var(--fg-3); font-size:11.5px; }
@keyframes card-in { from { opacity:0; transform:translateY(4px); } }
@media (prefers-reduced-motion: reduce) { .context-card, .track i { animation:none; transition:none; } }
</style>
