<script setup>
import { computed } from "vue";

const props = defineProps({
  draft: { type: Object, required: true },
  busy: Boolean,
});
const emit = defineEmits(["confirm", "dismiss"]);
const constraints = computed(() => Array.isArray(props.draft.constraints)
  ? props.draft.constraints.join("\n")
  : props.draft.constraints || "");
const empty = computed(() => !String(props.draft.requirement || "").trim());
</script>

<template>
  <section class="requirement-card draft-card" aria-label="待确认需求" :aria-busy="busy">
    <header class="card-header">
      <span class="card-kind">待确认需求</span>
      <span class="project">{{ draft.project?.name || "未指定项目" }}</span>
    </header>
    <h3>{{ draft.title || "未命名需求" }}</h3>
    <dl class="requirement-details">
      <div><dt>需求</dt><dd :class="{ empty }">{{ empty ? "需求为空，无法派发" : draft.requirement }}</dd></div>
      <div v-if="constraints"><dt>约束</dt><dd>{{ constraints }}</dd></div>
      <div v-if="draft.project?.cwd"><dt>目录</dt><dd class="path">{{ draft.project.cwd }}</dd></div>
    </dl>
    <div class="card-actions">
      <button type="button" class="quiet-button" :disabled="busy" @click="emit('dismiss')">{{ busy ? "处理中…" : "撤回" }}</button>
      <span class="action-space" />
      <button type="button" class="confirm-button" :disabled="busy || empty" @click="emit('confirm')">{{ busy ? "正在派发…" : "确认派发" }}</button>
    </div>
  </section>
</template>

<style scoped>
.requirement-card { margin:14px 0 0 76px;padding:14px 16px;border:1px solid var(--line-strong);border-radius:13px;background:var(--bg-elev);box-shadow:var(--shadow); }
.card-header { display:flex;align-items:center;justify-content:space-between;gap:12px; }
.card-kind { color:var(--accent);font-size:11.5px;font-weight:600; }
.project { overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--fg-2);font-size:12px; }
h3 { margin:5px 0 11px;font-size:14px;font-weight:600;overflow-wrap:anywhere; }
.requirement-details { display:grid;gap:8px;margin:0; }
.requirement-details > div { display:grid;grid-template-columns:44px minmax(0,1fr);gap:10px; }
dt { color:var(--fg-3);font-size:12px; }
dd { margin:0;color:var(--fg-2);font-size:12.5px;line-height:1.65;overflow-wrap:anywhere;white-space:pre-wrap;user-select:text;-webkit-user-select:text; }
dd.empty { color:var(--err); }
dd.path { color:var(--fg-3);font-size:11.5px; }
.card-actions { display:flex;align-items:center;gap:8px;margin-top:13px; }
.action-space { flex:1; }
.quiet-button,.confirm-button { min-height:30px;padding:4px 11px;border-radius:7px;font-size:12.5px;font-weight:550; }
.quiet-button { border:1px solid var(--line);color:var(--fg-2); }
.quiet-button:hover { background:var(--bg-hover); }
.confirm-button { color:var(--bg);background:var(--fg); }
button:disabled { opacity:.45; }
</style>
