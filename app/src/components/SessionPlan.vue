<script setup>
import { tr } from "../lib/i18n.js";
// The steps a project session published with update_plan (docs/decisions.md 2026-12-13),
// pinned above its composer. Same marks as a requirement's checklist on the hub card.
import { computed, ref } from "vue";
import Icon from "./Icon.vue";

const props = defineProps({ plan: { type: Array, required: true }, running: Boolean });
const open = ref(true);
const steps = computed(() => props.plan.map((step, index) => ({ key: index, label: step.title,
  state: step.status === "done" ? "done" : step.status === "pending" ? "next" : props.running ? "now" : "halt" })));
const done = computed(() => steps.value.filter(step => step.state === "done").length);
</script>

<template>
  <section class="session-plan">
    <button class="head" type="button" :aria-expanded="open" @click="open = !open">
      <Icon class="chev" name="chevron" :size="10" />{{ tr('步骤') }} {{ done }}/{{ steps.length }}
    </button>
    <ol v-if="open" class="steps" :aria-label="tr('步骤')">
      <li v-for="s in steps" :key="s.key" :class="s.state" :aria-current="s.state === 'now' ? 'step' : undefined">
        <span class="mark" aria-hidden="true"><Icon v-if="s.state === 'done'" name="check" :size="10" /></span>
        <span class="label">{{ s.label }}</span>
        <span class="sr">{{ { done: tr('已完成'), now: tr('进行中'), next: tr('未开始'), halt: tr('已停止') }[s.state] }}</span>
      </li>
    </ol>
  </section>
</template>

<style scoped>
.session-plan { margin:0 0 8px;padding:6px 10px;border:1px solid var(--line);border-radius:10px;background:var(--bg);font-size:12.5px; }
.head { display:flex;align-items:center;gap:5px;padding:2px 0;font-size:12px;color:var(--fg-2); }
.head:hover { color:var(--fg); }
.chev { transition:transform .15s; }
.head[aria-expanded="true"] .chev { transform:rotate(90deg); }
.steps { display:grid;gap:1px;list-style:none;margin:4px 0 0;padding:0; }
.steps li { display:flex;align-items:center;gap:9px;min-width:0;min-height:24px;color:var(--fg-3); }
.label { min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap; }
.sr { position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%); }
.mark { flex:none;display:grid;place-items:center;box-sizing:border-box;width:14px;height:14px;border-radius:50%;border:1.5px dashed var(--line-strong);color:#fff; }
.steps .next .mark { position:relative;border:0; }
.steps .next .mark::before { content:"";position:absolute;inset:0;border-radius:50%;
  background:repeating-conic-gradient(from -13deg, color-mix(in srgb, var(--fg-3) 75%, transparent) 0 26deg, transparent 26deg 45deg);
  -webkit-mask:radial-gradient(farthest-side, transparent calc(100% - 1.5px), #000 calc(100% - 1.4px));mask:radial-gradient(farthest-side, transparent calc(100% - 1.5px), #000 calc(100% - 1.4px)); }
.steps .done { color:var(--fg-2); }
.steps .done .mark { border:0;background:var(--ok); }
.steps .now { color:var(--fg);font-weight:550; }
.steps .now .mark { border:1.5px solid color-mix(in srgb, var(--accent) 22%, transparent);border-top-color:var(--accent);animation:turn .8s linear infinite; }
.steps .halt { color:var(--fg-2); }
.steps .halt .mark { border:1.5px solid var(--fg-3); }
@keyframes turn { to { transform:rotate(360deg); } }
@media (prefers-reduced-motion: reduce) { .steps .now .mark { animation:none; } }
</style>
