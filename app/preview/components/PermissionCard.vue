<script setup>
import { computed } from "vue";

const props = defineProps({
  request: { type: Object, required: true },
  busy: Boolean,
  threadName: { type: String, default: "" },
});
const emit = defineEmits(["answer"]);
const params = computed(() => props.request.params || {});
const waitingText = computed(() => ({
  answer: "等待你审批",
  "file-lock": "等待文件锁释放",
  "command-limit": "等待命令执行名额",
}[props.request.waiting] || (props.request.waiting ? `等待：${props.request.waiting}` : "等待你审批")));
const queued = computed(() => Boolean(props.request.waiting && props.request.waiting !== "answer"));
const paths = computed(() => Array.isArray(params.value.paths) ? params.value.paths : []);
const inputText = computed(() => {
  const input = params.value.input;
  if (typeof input === "string") return input;
  if (input == null) return "";
  try { return JSON.stringify(input, null, 2); } catch { return String(input); }
});
</script>

<template>
  <section class="permission-card" aria-label="工具许可请求" :aria-busy="busy">
    <header>
      <strong>工具许可</strong>
      <span class="waiting" role="status">{{ waitingText }}</span>
    </header>
    <div class="tool-line"><span>{{ params.tool || "工具" }}</span><span v-if="params.kind" class="kind">{{ params.kind }}</span></div>
    <p v-if="threadName" class="thread-name">{{ threadName }}</p>
    <p class="scope">工作区内</p>
    <ul v-if="paths.length" class="paths" aria-label="涉及路径"><li v-for="path in paths" :key="path">{{ path }}</li></ul>
    <pre v-if="inputText" class="tool-input">{{ inputText }}</pre>
    <div class="permission-actions">
      <button type="button" class="deny-button" :disabled="busy || queued" @click="emit('answer', 'deny')">拒绝</button>
      <button type="button" class="allow-button" :disabled="busy || queued" @click="emit('answer', 'allow')">{{ busy ? "正在提交…" : "批准" }}</button>
    </div>
  </section>
</template>

<style scoped>
.permission-card { margin-top:10px;padding:12px 14px;border:1px solid var(--line-strong);border-radius:12px;background:var(--bg-elev); }
header { display:flex;align-items:center;justify-content:space-between;gap:12px; }
strong { font-size:12.5px;font-weight:600; }
.waiting { color:var(--warn);font-size:11.5px; }
.tool-line { display:flex;align-items:center;gap:7px;margin-top:7px;color:var(--fg);font-size:13px;overflow-wrap:anywhere; }
.kind { flex:none;padding:0 5px;border-radius:4px;background:var(--bg-soft);color:var(--fg-2);font-size:11px; }
.thread-name { margin:2px 0 0;color:var(--fg-3);font-size:11px; }
.scope { margin:5px 0 0;color:var(--fg-2);font-size:11.5px; }
.paths { margin:7px 0 0;padding:0;list-style:none;color:var(--fg-2);font-size:11.5px; }
.paths li { overflow-wrap:anywhere;user-select:text;-webkit-user-select:text; }
.tool-input { max-height:150px;margin:8px 0 0;padding:8px 10px;overflow:auto;border-radius:7px;background:var(--bg-soft);color:var(--fg-2);font:11.5px/1.55 ui-monospace,SFMono-Regular,Menlo,monospace;white-space:pre-wrap;overflow-wrap:anywhere;user-select:text;-webkit-user-select:text; }
.permission-actions { display:flex;justify-content:flex-end;gap:7px;margin-top:10px; }
.permission-actions button { min-width:56px;min-height:29px;padding:3px 10px;border-radius:7px;font-size:12px;font-weight:550; }
.deny-button { border:1px solid var(--line);color:var(--fg-2); }
.allow-button { color:var(--bg);background:var(--fg); }
button:disabled { opacity:.45; }
</style>
