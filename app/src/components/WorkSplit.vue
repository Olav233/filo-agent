<script setup>
import { tr } from "../lib/i18n.js";
// Who did what in a round, where models were picked or named: the piece of work and the model
// that really ran it. Each shows that sub-agent's conversation beside this one. The lead has one too when it
// changed files itself (leadModel, noted by the core).
import { computed } from "vue";
import Icon from "./Icon.vue";
import { cliMark } from "../lib/cliView.js";
import { coreWorkerModel, coreWorkerType } from "../lib/coreDesktop.js";
import { threadShown, toggleThread } from "../lib/preview.js";

const props = defineProps({ workers: Array, leadModel: Object, requirementId: [String, Number], leadThreadId: String });
defineEmits(["lead"]);
const shown = computed(() => (props.workers || []).filter(worker => worker.picked || worker.named || worker.work));
// Next to someone else's changes, the lead's are corrections.
const leadText = computed(() => (props.workers || []).some(worker => worker.kind === "modify") ? tr('主控修改') : tr('主控完成'));
// Another coding agent keeps the colour of its own mark.
const color = worker => cliMark({ id: worker.model?.provider })?.color;
// Who did it and on which model. With several at work, what each one did tells them apart.
const named = worker => {
  const model = coreWorkerModel(worker), [agent, ...rest] = model.split(" · ");
  const kind = worker.workName ? coreWorkerType(worker) : worker.title || coreWorkerType(worker);
  return shown.value.length > 1 ? [kind, model || state(worker)] : rest.length ? [agent, rest.join(" · ")] : [coreWorkerType(worker), model || state(worker)];
};
const state = worker => ({ queued: tr('排队中'), running: tr('进行中'), done: tr('已完成'), failed: tr('失败'), stopped: tr('已停止') }[worker.status] || "");
</script>

<template>
  <ul v-if="shown.length || leadModel" class="split" :aria-label="tr('模型分工')">
    <li v-for="worker in shown" :key="worker.threadId">
      <button type="button" :class="worker.status" :title="[worker.title, state(worker)].filter(Boolean).join(' · ')"
        :aria-pressed="threadShown(worker.threadId)" @click="toggleThread(worker.threadId, worker.title, requirementId)">
        <span class="mark" :style="{ '--mark': color(worker) }" aria-hidden="true" /><b>{{ named(worker)[0] }}</b><span class="model">{{ named(worker)[1] }}</span><Icon class="go" name="chevron" :size="11" />
      </button>
    </li>
    <li v-if="leadModel">
      <button type="button" :title="tr('打开项目会话')" :aria-pressed="threadShown(leadThreadId)" @click="$emit('lead')"><span class="mark" aria-hidden="true" /><b>{{ leadText }}</b><span class="model">{{ coreWorkerModel({ model: leadModel }) }}</span><Icon class="go" name="chevron" :size="11" /></button>
    </li>
  </ul>
</template>

<style scoped>
.split { display:flex;flex-wrap:wrap;gap:0 14px;min-width:0;margin:0;padding:0;list-style:none; }
.split li { min-width:0;max-width:100%; }
.split button { display:flex;align-items:center;gap:6px;max-width:calc(100% + 6px);min-height:26px;margin-left:-6px;padding:0 6px;border-radius:7px;color:var(--fg-2);font-size:12.5px; }
.split button:is(:hover,:focus-visible,[aria-pressed=true]) { background:var(--bg-soft);color:var(--fg); }
.split b { min-width:0;font-weight:400;overflow:hidden;text-overflow:ellipsis;white-space:nowrap; }
.model { flex:0 1 auto;min-width:0;color:var(--fg-3);overflow:hidden;text-overflow:ellipsis;white-space:nowrap; }
.mark { flex:none;width:7px;height:7px;border-radius:2px;background:var(--mark, var(--fg-3)); }
.go { flex:none;color:var(--fg-3); }
.queued { opacity:.65; }
.running .mark { animation:pulse 1.4s ease-in-out infinite; }
.failed .mark { background:var(--err); }
@keyframes pulse { 50% { opacity:.35; } }
@media (prefers-reduced-motion: reduce) { .running .mark { animation:none; } }
</style>
