<script setup>
import { computed } from "vue";

const props = defineProps({
  requirement: { type: Object, required: true },
  busy: Boolean,
});
const emit = defineEmits(["open-thread", "stop"]);
const statusLabels = {
  starting: "启动中",
  running: "进行中",
  queued: "排队中",
  done: "已回报",
  failed: "失败",
  stopped: "已停止",
  interrupted: "已中断",
};
const workerStatusLabels = { ...statusLabels, idle: "待开始" };
const workerKindLabels = { modify: "修改", research: "调研", review: "验收" };
const active = computed(() => ["starting", "running", "queued"].includes(props.requirement.status));
const workers = computed(() => Array.isArray(props.requirement.workers) ? props.requirement.workers : []);
const doneCount = computed(() => workers.value.filter((worker) => worker.status === "done").length);
const statusText = computed(() => statusLabels[props.requirement.status] || props.requirement.status || "状态未知");
const deliveryText = computed(() => ({
  pending: "回报待提交",
  submitted: "主控已回报",
  unavailable: "主控回报不可用",
}[props.requirement.delivery] || ""));
const constraints = computed(() => Array.isArray(props.requirement.constraints)
  ? props.requirement.constraints.join("\n")
  : props.requirement.constraints || "");
const summary = computed(() => typeof props.requirement.summary === "string"
  ? props.requirement.summary
  : props.requirement.summary == null ? "" : JSON.stringify(props.requirement.summary, null, 2));
</script>

<template>
  <section class="requirement-card" :class="requirement.status" aria-label="项目需求" :aria-busy="busy">
    <header class="card-header">
      <div class="title-line"><span class="project">{{ requirement.project?.name || "项目" }}</span><h3>{{ requirement.title || "项目需求" }}</h3></div>
      <span class="status" role="status"><i aria-hidden="true" />{{ statusText }}</span>
    </header>

    <div class="progress-line">
      <span>项目主控</span>
      <span v-if="workers.length">执行 {{ doneCount }}/{{ workers.length }}</span>
      <span v-if="deliveryText">{{ deliveryText }}</span>
    </div>

    <details class="requirement-source">
      <summary>需求原文与约束</summary>
      <p>{{ requirement.requirement || "需求为空" }}</p>
      <p v-if="constraints" class="constraints">{{ constraints }}</p>
    </details>

    <div class="thread-actions">
      <button type="button" :disabled="!requirement.leadThreadId" @click="emit('open-thread', { threadId: requirement.leadThreadId, role: 'lead', name: `主控 · ${requirement.title}`, requirementId: requirement.id })">查看项目主控</button>
      <button v-if="active" type="button" class="stop-requirement" :disabled="busy" @click="emit('stop')">{{ busy ? "正在停止…" : "停止需求" }}</button>
    </div>

    <ul v-if="workers.length" class="workers" aria-label="执行线程">
      <li v-for="worker in workers" :key="worker.threadId || `${worker.title}-${worker.kind}`">
        <button type="button" :disabled="!worker.threadId" :aria-label="`查看执行线程 ${worker.title || ''}`" @click="emit('open-thread', { threadId: worker.threadId, role: 'worker', name: worker.title || '执行线程', requirementId: requirement.id })">
          <span class="worker-title">{{ worker.title || "执行线程" }}</span>
          <span v-if="worker.kind" class="worker-kind">{{ workerKindLabels[worker.kind] || worker.kind }}</span>
          <span class="worker-status">{{ workerStatusLabels[worker.status] || worker.status || "待开始" }}</span>
        </button>
        <p v-if="worker.summary" class="worker-summary">{{ worker.summary }}</p>
      </li>
    </ul>

    <div v-if="summary" class="delivery">
      <strong>主控回报</strong>
      <p>{{ summary }}</p>
    </div>
    <p v-else-if="requirement.delivery === 'unavailable'" class="unavailable" role="status">主控回报不可用</p>
    <p v-if="requirement.error" class="requirement-error" role="alert">{{ requirement.error }}</p>
  </section>
</template>

<style scoped>
.requirement-card { margin:14px 0 0 76px;padding:14px 16px;border:1px solid var(--line);border-radius:13px;background:var(--bg-elev); }
.card-header { display:flex;align-items:flex-start;justify-content:space-between;gap:12px; }
.title-line { display:flex;align-items:baseline;gap:8px;min-width:0; }
.project { flex:none;color:var(--fg-2);font-size:12px; }
h3 { margin:0;min-width:0;font-size:13.5px;font-weight:600;overflow-wrap:anywhere; }
.status { display:flex;align-items:center;gap:6px;flex:none;color:var(--fg-2);font-size:11.5px; }
.status i { width:7px;height:7px;border-radius:50%;background:var(--fg-3); }
.starting .status i,.running .status i { background:var(--accent);animation:pulse 1.2s ease-in-out infinite; }
.done .status i { background:var(--ok); }
.failed .status i,.interrupted .status i { background:var(--err); }
.progress-line { display:flex;align-items:center;gap:10px;margin-top:7px;color:var(--fg-3);font-size:11.5px; }
.progress-line span + span::before { content:"·";margin-right:10px; }
.requirement-source { margin-top:9px;color:var(--fg-2);font-size:12px; }
.requirement-source summary { width:max-content;cursor:pointer;color:var(--fg-3);font-size:11.5px; }
.requirement-source p { margin:7px 0 0;overflow-wrap:anywhere;white-space:pre-wrap;user-select:text;-webkit-user-select:text; }
.requirement-source .constraints { padding-top:7px;border-top:1px solid var(--line);color:var(--fg-3); }
.thread-actions { display:flex;align-items:center;gap:12px;margin-top:10px; }
.thread-actions button { color:var(--accent);font-size:12px; }
.thread-actions button:disabled { color:var(--fg-3);opacity:.55; }
.thread-actions .stop-requirement { margin-left:auto;color:var(--fg-2); }
.thread-actions .stop-requirement:hover { color:var(--err); }
.workers { display:grid;gap:5px;margin:11px 0 0;padding:10px 0 0;border-top:1px solid var(--line);list-style:none; }
.workers li > button { display:flex;align-items:center;gap:7px;width:100%;min-width:0;padding:3px 0;text-align:left; }
.worker-title { flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12px; }
.worker-kind { flex:none;color:var(--fg-3);font-size:11px; }
.worker-status { flex:none;color:var(--fg-2);font-size:11px; }
.worker-summary { margin:2px 0 4px;color:var(--fg-2);font-size:11.5px;line-height:1.55;white-space:pre-wrap;overflow-wrap:anywhere; }
.delivery { margin-top:12px;padding:10px 12px;border-radius:8px;background:var(--bg-soft); }
.delivery strong { color:var(--fg-2);font-size:11.5px;font-weight:600; }
.delivery p { margin:5px 0 0;font-size:12.5px;line-height:1.65;white-space:pre-wrap;overflow-wrap:anywhere;user-select:text;-webkit-user-select:text; }
.unavailable { margin:10px 0 0;color:var(--fg-3);font-size:12px; }
.requirement-error { margin:10px 0 0;color:var(--err);font-size:12px;overflow-wrap:anywhere; }
@keyframes pulse { 50% { opacity:.3; } }
</style>
