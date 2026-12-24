<script setup>
// The last line of a terminal at work, with the time this round has taken.
import { computed, onBeforeUnmount, ref } from "vue";

const props = defineProps({ since: { type: Number, default: 0 } });
const now = ref(Date.now()), timer = setInterval(() => { now.value = Date.now(); }, 1000);
onBeforeUnmount(() => clearInterval(timer));
const took = computed(() => {
  const s = props.since ? Math.max(0, Math.floor((now.value - props.since) / 1000)) : 0;
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s`;
});
</script>

<template><div class="working"><span class="dot" aria-hidden="true">•</span> <b>Working</b><span v-if="since"> ({{ took }})</span></div></template>

<style scoped>
.working { margin:14px 0 4px; color:var(--fg-3); }
b { color:var(--fg); }
.dot { animation:blink 1.2s ease-in-out infinite; }
@keyframes blink { 50% { opacity:.25; } }
@media (prefers-reduced-motion: reduce) { .dot { animation:none; } }
</style>
