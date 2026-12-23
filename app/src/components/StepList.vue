<script setup>
import { tr } from "../lib/i18n.js";
// A round's checklist. detail says what is being done right now, next to the step at `at`.
import Icon from "./Icon.vue";

defineProps({ steps: Array, label: String, at: { type: Number, default: -1 }, detail: String, wait: Boolean });
</script>

<template>
  <ol class="steps" :aria-label="label">
    <li v-for="(s, i) in steps" :key="s.key" :class="s.state" :aria-current="s.state === 'now' ? 'step' : undefined">
      <span class="mark" aria-hidden="true"><Icon v-if="s.state === 'done'" name="check" :size="10"/><Icon v-else-if="s.state === 'fail'" name="x" :size="10"/></span>
      <span class="label" :title="s.label">{{ s.label }}</span>
      <span class="sr">{{ { done: tr('已完成'), now: tr('进行中'), next: tr('未开始'), fail: tr('失败'), halt: tr('已停止') }[s.state] }}</span>
      <span v-if="i === at && detail" class="detail" :class="{ wait }" :title="detail">{{ detail }}</span>
    </li>
  </ol>
</template>

<style scoped>
/* The checklist: a ring per step; the current one turns and its name shimmers, so a running
   task visibly moves. */
.steps { display:grid;gap:1px;list-style:none;margin:0;padding:0;font-size:12.5px; }
.steps li { display:flex;align-items:center;gap:9px;min-width:0;min-height:24px;color:var(--fg-3);transition:color var(--t) ease-out; }
.label { min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap; }
.sr { position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%); }
.mark { flex:none;display:grid;place-items:center;box-sizing:border-box;width:14px;height:14px;border-radius:50%;border:1.5px dashed var(--line-strong);color:#fff; }
/* Not started: eight even dashes, so the ring closes at any size (a dashed border leaves a gap). */
.steps .next .mark { position:relative;border:0; }
.steps .next .mark::before { content:"";position:absolute;inset:0;border-radius:50%;
  background:repeating-conic-gradient(from -13deg, color-mix(in srgb, var(--fg-3) 75%, transparent) 0 26deg, transparent 26deg 45deg);
  -webkit-mask:radial-gradient(farthest-side, transparent calc(100% - 1.5px), #000 calc(100% - 1.4px));mask:radial-gradient(farthest-side, transparent calc(100% - 1.5px), #000 calc(100% - 1.4px)); }
.steps .done { color:var(--fg-2); }
.steps .done .mark { border:0;background:var(--ok); }
.steps .now { color:var(--fg);font-weight:550; }
.steps .now .mark { border:1.5px solid color-mix(in srgb, var(--accent) 22%, transparent);border-top-color:var(--accent);animation:turn .8s linear infinite; }
.steps .now .label { color:transparent;background:linear-gradient(90deg, var(--fg) 0 35%, color-mix(in srgb, var(--fg) 35%, var(--bg)) 50%, var(--fg) 65% 100%);
  background-size:250% 100%;-webkit-background-clip:text;background-clip:text;animation:shimmer 1.8s linear infinite; }
.steps .fail { color:var(--err);font-weight:550; }
.steps .fail .mark { border:0;background:var(--err); }
.steps .halt { color:var(--fg-2); }
.steps .halt .mark { border:1.5px solid var(--fg-3); }
@keyframes shimmer { from { background-position:100% 0; } to { background-position:-150% 0; } }
@keyframes turn { to { transform:rotate(360deg); } }
.detail { flex:0 4 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--fg-3);font-weight:400; }
.detail.wait { flex-shrink:0;color:var(--accent); }
@media (prefers-reduced-motion: reduce) { .steps .now .mark { animation:none; } .steps .now .label { animation:none;color:var(--fg);background:none; } }
</style>
