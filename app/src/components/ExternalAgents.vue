<script setup>
import { tr, unit } from "../lib/i18n.js";
// Settings → 编码 agent: checks which other agents on this computer can take worker jobs. Each one
// is installed and signed in outside Filo. A check starts the program and reads its models. It
// sends nothing to a model, so it costs nothing. Models are picked in 分工与派发, with all others.
import { computed, onMounted } from "vue";
import { openUrl } from "@tauri-apps/plugin-opener";
import Icon from "./Icon.vue";
import { cliMark } from "../lib/cliView.js";
import { core, coreCheckExternalAgent, coreLoadExternalAgents, coreToast, coreWorkerModels, externalAgents } from "../lib/coreDesktop.js";

const emit = defineEmits(["pick"]);
const inList = computed(() => coreWorkerModels().map(entry => entry.model.provider));
const names = { "signed-out": "未登录", empty: "没有可用模型", failed: "检测失败", missing: "未安装" };
const rows = computed(() => externalAgents.map(agent => ({ ...agent, status: null, ...core.externalAgents[agent.id],
  checking: core.externalAgentsChecking.has(agent.id), picked: inList.value.filter(id => id === agent.id).length })));
// What can take work comes first. One being checked again stays where it was.
const groups = computed(() => [
  { name: tr('可以派活'), rows: rows.value.filter(agent => agent.status === "ready") },
  { name: tr('还不能用'), rows: rows.value.filter(agent => agent.status && agent.status !== "ready") },
  { name: tr('未检测'), rows: rows.value.filter(agent => !agent.status) },
].filter(group => group.rows.length));
const checking = computed(() => core.externalAgentsChecking.size > 0);

onMounted(() => coreLoadExternalAgents());
async function copy(command) {
  try { await navigator.clipboard.writeText(command); coreToast(tr('已复制')); }
  catch { coreToast(tr('复制失败'), "error"); }
}
async function visit(site) {
  try { await openUrl(site); }
  catch { coreToast(tr('无法打开浏览器。'), "error"); }
}
</script>

<template>
  <div class="agents">
    <section v-for="(group, i) in groups" :key="group.name" :aria-label="group.name">
      <header>
        <h4>{{ group.name }}</h4>
        <button v-if="!i" type="button" class="btn sm" :disabled="checking" @click="coreLoadExternalAgents(true)"><Icon :class="{ spin: checking }" name="refresh" :size="12"/>{{ tr('全部检测') }}</button>
      </header>
      <div class="list">
        <div v-for="agent in group.rows" :key="agent.id" class="agent" :data-agent="agent.id" :aria-busy="agent.checking ? 'true' : undefined">
          <div class="about">
            <strong><i :style="{ '--mark': cliMark(agent)?.color }" aria-hidden="true" />{{ agent.name }}</strong>
            <span class="state" :class="agent.checking ? '' : agent.status" role="status">{{ agent.checking ? tr('正在检测…') : agent.status === 'ready' ? unit('{0} 个模型', agent.models).replace('{0}', agent.models) : agent.status ? tr(names[agent.status]) : tr('未检测') }}</span>
            <small v-if="!agent.checking && agent.status && agent.status !== 'ready' && agent.picked">{{ tr('已选的 {0} 个模型暂不可用', agent.picked) }}</small>
            <small v-if="!agent.checking && agent.detail" class="detail">{{ agent.detail }}</small>
          </div>
          <div class="next">
            <button v-if="!agent.checking && agent.status === 'ready'" type="button" class="link" :aria-label="tr('去选 {0} 的模型', agent.name)" @click="emit('pick')">{{ tr('去选模型') }}<Icon name="chevron" :size="11"/></button>
            <button v-else-if="!agent.checking && ['signed-out', 'empty'].includes(agent.status)" type="button" class="command" :title="tr('复制，在终端里运行后登录')" :aria-label="tr('复制登录命令 {0}', agent.login)" @click="copy(agent.login)"><code>{{ agent.login }}</code><Icon name="copy" :size="12"/></button>
            <button v-else-if="!agent.checking && agent.status === 'missing'" type="button" class="link" :title="agent.site" @click="visit(agent.site)">{{ tr('安装说明') }}<span aria-hidden="true">↗</span></button>
          </div>
          <button type="button" class="icon-btn" :disabled="agent.checking" :title="tr('检测 {0}', agent.name)" :aria-label="tr('检测 {0}', agent.name)" @click="coreCheckExternalAgent(agent.id, true)"><Icon :class="{ spin: agent.checking }" name="refresh" :size="13"/></button>
        </div>
      </div>
    </section>
  </div>
</template>

<style scoped>
.agents { display:grid;gap:20px;font-size:12.5px; }
header { display:flex;align-items:center;justify-content:space-between;min-height:28px;margin-bottom:6px; }
h4 { margin:0;color:var(--fg-2);font-size:12.5px;font-weight:550; }
header .btn { display:flex;align-items:center;gap:6px; }
.list { border:1px solid var(--line);border-radius:9px;background:var(--bg); }
.list > * + * { border-top:1px solid var(--line); }
.agent { display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr) auto;align-items:center;gap:10px;min-height:44px;padding:6px 8px 6px 12px; }
.about { display:flex;flex-wrap:wrap;align-items:baseline;gap:2px 9px;min-width:0; }
.about strong { display:flex;align-items:center;gap:8px;font-size:13px;font-weight:600; }
.about i { flex:none;width:8px;height:8px;border-radius:2px;background:var(--mark, var(--fg-3)); }
.about small { flex-basis:100%;color:var(--fg-3);font-size:11.5px; }
.detail { overflow-wrap:anywhere; }
.state { color:var(--fg-3);font-size:12px; }
.state.ready { color:var(--ok); }
.state:is(.signed-out,.empty) { color:var(--warn); }
.state.failed { color:var(--err); }
.next { display:flex;justify-content:flex-end;min-width:0; }
.command { display:flex;align-items:center;gap:6px;min-width:0;height:26px;padding:0 8px;border-radius:6px;background:var(--bg-soft);color:var(--fg-2); }
.command code { overflow:hidden;font:12px var(--mono);text-overflow:ellipsis;white-space:nowrap; }
.command:is(:hover,:focus-visible) { background:var(--bg-hover);color:var(--fg); }
.link { display:inline-flex;align-items:center;gap:3px;color:var(--fg-2); }
.link:is(:hover,:focus-visible) { color:var(--fg);text-decoration:underline;text-underline-offset:3px; }
.spin { animation:spin 1s linear infinite; }
@keyframes spin { to { transform:rotate(360deg); } }
@media (prefers-reduced-motion: reduce) { .spin { animation:none; } }
@media (max-width: 760px) { .agent { grid-template-columns:minmax(0,1fr) auto; } .next { grid-column:1 / -1;grid-row:2;justify-content:flex-start; } .next:empty { display:none; } }
</style>
