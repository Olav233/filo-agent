<script setup>
import { tr } from "../lib/i18n.js";
// A round's checklist. detail says what is being done right now, next to the step at `at`.
import Icon from "./Icon.vue";

defineProps({ steps: Array, label: String, at: { type: Number, default: -1 }, detail: String, wait: Boolean });
</script>

<template>
  <ol class="steps" :aria-label="label">
    <li v-for="(s, i) in steps" :key="s.key" :class="s.state" :aria-current="s.state === 'now' ? 'step' : undefined">
      <span class="mark" aria-hidden="true"><Icon v-if="s.state === 'done'" name="check" :size="13"/><Icon v-else-if="s.state === 'fail'" name="x" :size="12"/></span>
      <span class="label" :title="s.label">{{ s.label }}</span>
      <span class="sr">{{ { done: tr('已完成'), now: tr('进行中'), next: tr('未开始'), fail: tr('失败'), halt: tr('已停止') }[s.state] }}</span>
      <span v-if="i === at && detail" class="detail" :class="{ wait }" :title="detail">{{ detail }}</span>
    </li>
  </ol>
</template>

<style scoped>
/* A tick, a turning ring, a small dot: the one ring in the list is the step being worked on. */
.steps { display:grid;gap:1px;list-style:none;margin:0;padding:0;font-size:13px; }
.steps li { display:flex;align-items:center;gap:9px;min-width:0;min-height:26px;color:var(--fg-3);transition:color var(--t) ease-out; }
.label { min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap; }
.sr { position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%); }
.mark { flex:none;display:grid;place-items:center;box-sizing:border-box;width:15px;height:15px;border-radius:50%; }
.mark :deep(svg) { stroke-width:2.6; }
.steps .next .mark::after { content:"";width:5px;height:5px;border-radius:50%;background:color-mix(in srgb,var(--fg) 20%,var(--bg-elev)); }
.steps .done { color:var(--fg-2); }
.steps .done .mark { color:var(--fg-3); }
.steps .now { color:var(--fg);font-weight:500; }
.steps .now .mark { width:13px;height:13px;margin:1px;border:1.5px solid color-mix(in srgb, var(--accent) 16%, transparent);border-top-color:var(--accent);animation:turn .9s linear infinite; }
.steps .fail { color:var(--err);font-weight:550; }
.steps .fail .mark { color:var(--err); }
.steps .halt { color:var(--fg-2); }
.steps .halt .mark::after { content:"";width:7px;height:7px;border-radius:2px;background:var(--fg-3); }
@keyframes turn { to { transform:rotate(360deg); } }
.detail { flex:0 4 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--fg-3);font-weight:400; }
.detail.wait { flex-shrink:0;color:var(--accent); }
@media (prefers-reduced-motion: reduce) { .steps .now .mark { animation:none; } }
</style>
