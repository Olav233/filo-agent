<script setup>
import { tr } from "../lib/i18n.js";
import Icon from "./Icon.vue";
import SessionUsage from "./SessionUsage.vue";
import { state, isChat, isHub, changingSession, canCompact, compact } from "../lib/store.js";
import { context, short, count, activity, activityFor, composition, compositionFor, compositionRows, shownModel } from "../lib/context.js";
import { computed, ref, watch } from "vue";
import { activeCatalog, reconnectServer, serverStatus, threadCatalog } from "../lib/coreCapabilities.js";
import { coreRunning, coreToast, core, coreActiveCompacting, coreActiveModel, coreActiveProject, coreActiveRole, coreActiveThread, coreActiveUsage, coreCanCompactThread, coreContextCapacity,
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
const panelActivity = computed(() => coreDesktop ? activityFor(coreActiveUsage.value) : activity.value);
const panelModel = computed(() => coreDesktop ? { id:coreActiveModel.value } : shownModel.value);
const projectPath = computed(() => coreDesktop ? coreActiveProject.value?.cwd : state.preview?.cwd || state.cwd);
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

defineEmits(["close", "settings"]);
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
  <aside id="context-panel" class="context-panel" :aria-label="tr('上下文')">
    <header data-tauri-drag-region><h2 data-tauri-drag-region>{{ tr('上下文') }}</h2><button class="icon-btn" type="button" :aria-label="tr('收起上下文')" :title="tr('收起上下文')" @click="$emit('close')"><Icon name="x" :size="14"/></button></header>
    <div class="sections">
      <section class="capacity">
        <div class="headline">
          <strong>{{ panelContext.percent == null ? tr('用量待更新') : tr('已使用 ') + Number(panelContext.percent.toFixed(1)) + '%' }}</strong>
          <span :title="count(panelContext.used) + ' / ' + count(panelContext.capacity) + ' Token'">{{ short(panelContext.used) }} / {{ short(panelContext.capacity) }}</span>
        </div>
        <div class="track" :class="{ unknown: panelContext.percent == null }" :role="panelContext.percent == null ? 'img' : 'meter'" :aria-label="panelContext.percent == null ? tr('上下文占用待更新') : tr('上下文占用')" aria-valuemin="0" aria-valuemax="100" :aria-valuenow="panelContext.percent == null ? undefined : Math.min(100, panelContext.percent)" :aria-valuetext="panelContext.percent == null ? (coreDesktop ? tr('等待核心更新用量') : tr('等待 pi 更新用量')) : count(panelContext.used) + ' Token'">
          <i v-if="panelContext.percent != null" :style="{ width: Math.min(100, panelContext.percent) + '%' }"></i>
        </div>
        <p v-if="usageError" class="hint error" role="alert">{{ usageError }}</p>
      </section>
      <section class="composition">
        <div class="section-heading pair"><h3>{{ tr('上下文构成') }}</h3><span class="estimate">{{ tr('估算') }}</span></div>
        <template v-if="panelComposition.length">
          <div class="composition-bar" aria-hidden="true"><i v-for="r in panelComposition" :key="r.key" :style="{flexGrow:r.tokens, background:r.color}"/></div>
          <div v-for="r in panelComposition" :key="r.key" class="category"><span><i :style="{background:r.color}"/>{{ r.label }}</span><span :title="count(r.tokens) + ' Token'">{{ short(r.tokens) }}</span><small>{{ r.percent.toFixed(1) }}%</small></div>
          <p class="hint">{{ tr('按当前记录长度估算 Token，占比以估算合计为基准。') }}</p>
        </template>
        <p v-else class="hint">{{ tr('有对话记录后显示构成。') }}</p>
      </section>
      <section class="resources"><details open><summary><span>{{ tr('会话累计用量') }}</span><Icon name="chevron" :size="12"/></summary><SessionUsage /></details></section>
      <section class="resources">
        <details><summary><span>{{ tr('消息与调用') }}</span><Icon name="chevron" :size="12"/></summary>
          <dl><template v-for="[label, n] in panelActivity" :key="label"><dt>{{ label }}</dt><dd>{{ count(n) }}</dd></template></dl>
        </details>
      </section>
      <section v-if="coreDesktop && kind === 'project'" class="resources">
        <details>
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
      <section>
        <div class="pair section-heading"><h3>{{ tr('工作环境') }}</h3><button class="icon-btn" type="button" :aria-label="tr('打开上下文设置')" :title="tr('上下文设置')" @click="$emit('settings')"><Icon name="settings" :size="14"/></button></div>
        <dl class="environment"><dt>{{ tr('模型') }}</dt><dd>{{ panelModel?.name || panelModel?.id || '—' }}</dd><template v-if="kind === 'hub'"><dt>{{ tr('模式') }}</dt><dd>{{ tr('中控 · 只派活，不改文件') }}</dd></template><template v-else-if="kind === 'project'"><dt>{{ tr('项目') }}</dt><dd class="selectable">{{ projectPath || '—' }}</dd></template><template v-else><dt>{{ tr('模式') }}</dt><dd>{{ tr('对话 · 无工具') }}</dd></template></dl>
      </section>
    </div>
    <footer class="compact-row">
      <span class="subtle" :title="panelContext.free == null ? undefined : count(panelContext.free) + ' Token'">{{ panelContext.free == null ? tr('剩余空间待更新') : tr('剩余空间 ') + short(panelContext.free) }}</span>
      <button type="button" class="btn compact" :inert="changingSession" :disabled="!canCompactNow" @click="compactNow">{{ compacting ? tr('正在压缩…') : tr('压缩会话') }}</button>
    </footer>
  </aside>
</template>
<style scoped>
.context-panel { display:flex; flex-direction:column; min-width:0; min-height:0; background:var(--bg-elev); border-left:1px solid var(--line); }
header,.pair,.headline,.compact-row,summary { display:flex; align-items:center; justify-content:space-between; gap:8px; }
header { height:46px; flex:none; padding:0 14px 0 18px; }
h2,h3,p,dl,dd { margin:0; }
h2 { font-size:14px; }
h3 { margin-bottom:10px; font-size:13px; }
.sections { flex:1; min-height:0; overflow:auto; scrollbar-width:none; padding:0 18px 12px; }
.sections::-webkit-scrollbar { display:none; }
section { padding:14px 0; }
section + section { border-top:1px solid var(--line); }
.headline strong { font-size:14px; }
.headline span,.subtle,.hint { font-size:11.5px; color:var(--fg-2); }
.headline span,.pair span:last-child,dd,small { font-variant-numeric:tabular-nums; }
.track { position:relative; height:6px; border-radius:6px; background:var(--bg-soft); margin:10px 0; overflow:hidden; }
.track i { display:block; height:100%; border-radius:inherit; background:var(--accent); }
.pair { font-size:12px; }
.hint { margin-top:6px; line-height:1.5; }
.hint.error { color:var(--err);overflow-wrap:anywhere; }
.compact-row { flex:none; padding:10px 18px; border-top:1px solid var(--line); background:var(--bg-elev); }
.compact { margin-left:auto; height:26px; font-size:12px; }
.compact:disabled { opacity:.5; }
.server { display:flex; align-items:center; justify-content:space-between; gap:8px; padding-top:7px; font-size:12px; overflow-wrap:anywhere; }
.server small { display:block; color:var(--fg-3); font-size:11.5px; }
.resources { padding:7px 0; }
summary { padding:7px 0; cursor:pointer; font-size:12px; list-style:none; }
summary::-webkit-details-marker { display:none; }
summary span { flex:1; }
summary svg { color:var(--fg-3); }
details[open] summary svg { transform:rotate(90deg); }
dl { display:grid; grid-template-columns:auto minmax(0,1fr); gap:6px 10px; font-size:12px; }
details dl { padding:0 2px 8px 8px; }
dt { color:var(--fg-2); }
dd { text-align:right; overflow-wrap:anywhere; }
.environment dd { text-align:left; }
.section-heading { margin-bottom:8px; }
.section-heading h3 { margin:0; }
.estimate { font-size:11px; color:var(--fg-3); }
.composition-bar { display:flex; gap:2px; height:6px; margin:10px 0 9px; overflow:hidden; border-radius:4px; }
.composition-bar i { flex-basis:0; min-width:3px; }
.category { display:grid; align-items:center; grid-template-columns:minmax(0,1fr) auto 44px; gap:6px; padding:4px 0; text-align:right; font-size:12px; font-variant-numeric:tabular-nums; }
.category span:first-child { display:flex; align-items:center; gap:8px; color:var(--fg-2); text-align:left; }
.category i { width:10px; height:10px; flex:none; border-radius:3px; }
.category small { font-size:11px; color:var(--fg-3); }
</style>
