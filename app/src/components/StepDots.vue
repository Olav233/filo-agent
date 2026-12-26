<script setup>
import { tr } from "../lib/i18n.js";
// Which step of its plan a round is on, one mark per step. It never says how far into the step the
// work is, because nobody knows how long one takes.
import { computed } from "vue";
import { planPosition } from "../lib/coreActivity.js";

// steps: planStates(). wait: held up until the user answers.
const props = defineProps({ steps: Array, wait: Boolean });
const at = computed(() => planPosition(props.steps));
// Between two steps the next one stands for the work.
const stateOf = (step, i) => i === at.value && step.state === "next" ? "now" : step.state;
</script>

<template>
  <span class="step-dots" :class="{ wait }" role="img" :aria-label="tr('第 {0} 步，共 {1} 步', at < 0 ? steps.length : at + 1, steps.length)">
    <i v-for="(step, i) in steps" :key="step.key" :class="[stateOf(step, i), { at: i === at }]" />
  </span>
</template>

<style scoped>
.step-dots { --step:var(--accent);flex:none;display:inline-flex;gap:5px; }
.step-dots.wait { --step:var(--warn); }
.step-dots:has(.halt) { --step:var(--fg-3); }
i { width:6px;height:6px;border-radius:3px;background:color-mix(in srgb,var(--fg) 13%,var(--bg-elev));transition:width .5s var(--ease-out),background-color .3s; }
.at { width:28px; }
.done { background:color-mix(in srgb,var(--step) 82%,var(--bg-elev)); }
:is(.now, .halt) { background:color-mix(in srgb,var(--step) 42%,var(--bg-elev)); }
.now { animation:breathe 1.8s ease-in-out infinite; }
.wait .now { animation:none; }
.fail { background:var(--err); }
@keyframes breathe { 50% { background:color-mix(in srgb,var(--step) 22%,var(--bg-elev)); } }
@media (prefers-reduced-motion: reduce) { i { animation:none;transition:none; } }
</style>
