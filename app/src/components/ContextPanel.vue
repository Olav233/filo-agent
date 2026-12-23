<script setup>
import { tr } from "../lib/i18n.js";
import Icon from "./Icon.vue";
import SessionUsage from "./SessionUsage.vue";
import { state, isChat, isHub, changingSession, canCompact, compact } from "../lib/store.js";
import { context, short, count, composition, compositionFor, compositionRows } from "../lib/context.js";
import { computed, ref, watch } from "vue";
import { activeCatalog, reconnectServer, serverStatus, threadCatalog } from "../lib/coreCapabilities.js";
import { coreRunning, coreToast, core, coreActiveCompacting, coreActiveRole, coreActiveThread, coreActiveUsage, coreCanCompactThread, coreContextCapacity,
  coreCompactThread, coreDesktop, coreLoadThreadUsage, coreMessages } from "../lib/coreDesktop.js";
// What the environment rows describe: the previewed session's folder, or the live session.
const kind = computed(() => {
  if (coreDesktop) return coreActiveRole.value === "hub" ? "hub" : coreActiveRole.value === "chat" ? "chat" : "project";
  const cwd = state.preview?.cwd;
  if (!cwd) return isHub.value ? "hub" : isChat.value ? "chat" : "project";
  return cwd === state.hubDir ? "hub" : cwd === state.chatDir ? "chat" : "project";
});
const coreContext = computed(() => {
  const usage = coreActiveUsage.value?.contextUsage;
  const capacity = usage?.contextWindow ?? coreContextCapacity(coreActiveThread.value);
  const used = usage?.tokens;
  const known = Number.isFinite(used) && capacity > 0;
  return { used, capacity, percent:known ? used / capacity * 100 : null, free:known ? Math.max(0, capacity - used) : null };
});
const panelContext = computed(() => coreDesktop ? coreContext.value : context.value);
const panelComposition = computed(() => {
  if (!coreDesktop) return composition.value;
  const sizes = coreActiveUsage.value?.composition;
  return sizes ? compositionRows(sizes) : compositionFor(coreMessages.value);
});
const usageError = computed(() => coreDesktop ? core.usages.get(core.selectedId)?.error || "" : "");
const compacting = computed(() => coreDesktop ? coreActiveCompacting.value : state.compacting || state.compactPending);
const canCompactNow = computed(() => coreDesktop ? coreCanCompactThread(coreActiveThread.value) : canCompact.value && !state.preview);
function compactNow() {
  // A disabled button must not reach core at all.
  if (!canCompactNow.value) return;
  if (coreDesktop) coreCompactThread(core.selectedId);
  else compact();
}
watch(() => core.selectedId, threadId => { if (coreDesktop) coreLoadThreadUsage(threadId); }, { immediate:true });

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
      <span v-if="panelContext.capacity" class="amount" :title="count(panelContext.used) + ' / ' + count(panelContext.capacity) + ' Token'">{{ short(panelContext.used) }} / {{ short(panelContext.capacity) }}</span>
      <!-- The legacy interface still has the desktop compaction limit in settings. -->
      <button v-if="!coreDesktop" class="icon-btn" type="button" :aria-label="tr('打开上下文设置')" :title="tr('上下文设置')" @click="$emit('settings')"><Icon name="settings" :size="14"/></button>
    </header>
    <section class="capacity">
      <div class="track" :class="{ unknown: panelContext.percent == null }" :role="panelContext.percent == null ? 'img' : 'meter'" :aria-label="panelContext.percent == null ? tr('上下文占用待更新') : tr('上下文占用')" aria-valuemin="0" aria-valuemax="100" :aria-valuenow="panelContext.percent == null ? undefined : Math.min(100, panelContext.percent)" :aria-valuetext="panelContext.percent == null ? (coreDesktop ? tr('等待核心更新用量') : tr('等待 pi 更新用量')) : count(panelContext.used) + ' Token'">
        <i v-if="panelContext.percent != null" :style="{ width: Math.min(100, panelContext.percent) + '%' }"></i>
      </div>
      <div class="compact-row">
        <strong :title="panelContext.free == null ? undefined : tr('剩余 {0} Token', count(panelContext.free))">{{ panelContext.percent == null ? tr('用量待更新') : tr('已使用 ') + Number(panelContext.percent.toFixed(1)) + '%' }}</strong>
        <button type="button" class="btn compact" :inert="changingSession" :disabled="!canCompactNow" @click="compactNow">{{ compacting ? tr('正在压缩…') : tr('压缩会话') }}</button>
      </div>
      <p v-if="usageError" class="hint error" role="alert">{{ usageError }}</p>
    </section>
    <section v-if="panelComposition.length" class="composition" :aria-label="tr('上下文构成（估算）')">
      <div class="composition-bar" :title="tr('上下文构成（估算）')" aria-hidden="true"><i v-for="r in panelComposition" :key="r.key" :style="{flexGrow:r.tokens, background:r.color}"/></div>
      <ul class="legend">
        <li v-for="r in panelComposition" :key="r.key" :title="count(r.tokens) + ' Token'"><i :style="{background:r.color}"/><span>{{ r.label }}</span><small>{{ Math.round(r.percent) }}%</small></li>
      </ul>
    </section>
    <section class="extras">
      <details class="more"><summary><span>{{ tr('会话累计用量') }}</span><Icon name="chevron" :size="12"/></summary><SessionUsage /></details>
      <details v-if="coreDesktop && kind === 'project'" class="more">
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
.context-card { display:flex; flex-direction:column; width:min(300px, calc(100vw - 24px)); max-height:min(70vh, 560px); overflow:auto; overscroll-behavior:contain; padding:0 14px 4px; border:1px solid var(--line-strong); border-radius:12px; background:var(--bg-elev); box-shadow:var(--shadow-lift); color:var(--fg); font-size:12px; text-align:left; cursor:default; animation:card-in .14s var(--ease-out, ease-out); }
header,.compact-row,summary { display:flex; align-items:center; justify-content:space-between; gap:8px; }
header { flex:none; height:38px; font-size:13px; }
header strong { flex:1; }
header .amount { font-size:11.5px; color:var(--fg-2); font-variant-numeric:tabular-nums; }
header .icon-btn { width:26px; height:26px; margin-right:-6px; color:var(--fg-2); }
p,dl,dd { margin:0; }
section { padding:10px 0; }
section + section { border-top:1px solid var(--line); }
.capacity { padding-top:0; }
.compact-row strong { font-size:13px; font-variant-numeric:tabular-nums; }
.hint { font-size:11.5px; color:var(--fg-2); }
dd,small { font-variant-numeric:tabular-nums; }
.track { position:relative; height:6px; border-radius:6px; background:var(--bg-soft); margin:0 0 8px; overflow:hidden; }
.track i { display:block; height:100%; border-radius:inherit; background:var(--accent); }
.compact { height:24px; padding:0 9px; font-size:12px; }
.compact:disabled { opacity:.5; }
.hint { margin-top:6px; line-height:1.5; }
.hint.error { color:var(--err); overflow-wrap:anywhere; }
.composition-bar { display:flex; gap:2px; height:6px; margin:0 0 8px; overflow:hidden; border-radius:4px; }
.composition-bar i { flex-basis:0; min-width:3px; }
.legend { display:grid; grid-template-columns:1fr 1fr; gap:4px 12px; margin:0; padding:0; list-style:none; }
.legend li { display:flex; align-items:center; gap:6px; min-width:0; color:var(--fg-2); }
.legend span { flex:1; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.legend i { width:8px; height:8px; flex:none; border-radius:2px; }
.legend small { font-size:11px; color:var(--fg-3); }
.extras { padding:4px 0; }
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
@media (prefers-reduced-motion: reduce) { .context-card { animation:none; } }
</style>
