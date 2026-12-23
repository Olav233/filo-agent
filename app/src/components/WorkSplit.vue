<script setup>
import { tr } from "../lib/i18n.js";
// Who did what in a round, where models were picked or named: the piece of work and the model
// that really ran it. Each opens that sub-agent's conversation. The lead has one too when it
// changed files itself (leadModel, noted by the core).
import { computed } from "vue";
import { coreOpenRelatedThread, coreWorkerModel, coreWorkerType } from "../lib/coreDesktop.js";

const props = defineProps({ workers: Array, leadModel: Object, requirementId: [String, Number] });
defineEmits(["lead"]);
const shown = computed(() => (props.workers || []).filter(worker => worker.picked || worker.named || worker.work));
// Next to someone else's changes, the lead's are corrections.
const leadText = computed(() => (props.workers || []).some(worker => worker.kind === "modify") ? tr('主控修改') : tr('主控完成'));
const state = worker => ({ queued: tr('排队中'), running: tr('进行中'), done: tr('已完成'), failed: tr('失败'), stopped: tr('已停止') }[worker.status] || "");
</script>

<template>
  <ul v-if="shown.length || leadModel" class="split" :aria-label="tr('模型分工')">
    <li v-for="worker in shown" :key="worker.threadId">
      <button type="button" :class="worker.status" :title="[worker.title, state(worker)].filter(Boolean).join(' · ')"
        @click="coreOpenRelatedThread(worker.threadId, 'worker', worker.title, requirementId)">
        <span class="mark" aria-hidden="true" /><b>{{ worker.workName ? coreWorkerType(worker) : worker.title || coreWorkerType(worker) }}</b><span class="model">{{ coreWorkerModel(worker) || state(worker) }}</span>
      </button>
    </li>
    <li v-if="leadModel">
      <button type="button" :title="tr('打开项目会话')" @click="$emit('lead')"><b>{{ leadText }}</b><span class="model">{{ coreWorkerModel({ model: leadModel }) }}</span></button>
    </li>
  </ul>
</template>

<style scoped>
.split { display:flex;flex-wrap:wrap;gap:4px 6px;min-width:0;margin:0;padding:0;list-style:none; }
.split li { min-width:0;max-width:100%; }
.split button { display:flex;align-items:center;gap:6px;max-width:100%;min-height:24px;padding:2px 8px;border-radius:7px;background:var(--bg-soft);color:var(--fg-2);font-size:12px; }
.split button:is(:hover,:focus-visible) { background:var(--bg-hover);color:var(--fg); }
.split b { min-width:0;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap; }
.model { flex:none;max-width:60%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap; }
.mark { flex:none;width:6px;height:6px;border-radius:50%;background:var(--fg-3); }
.running .mark { background:var(--accent);animation:pulse 1.4s ease-in-out infinite; }
.done .mark { background:var(--ok); }
.failed .mark { background:var(--err); }
@keyframes pulse { 50% { opacity:.35; } }
@media (prefers-reduced-motion: reduce) { .running .mark { animation:none; } }
</style>
