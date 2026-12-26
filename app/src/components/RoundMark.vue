<script setup>
// How a round stands, in front of its title: queued, running, wait (for the user), done, failed or
// stopped. The words for it are next to it or in the card's label. live: nothing else in the card
// moves while it runs, so the dot does. landed: it ended just now, in front of the user.
import Icon from "./Icon.vue";
defineProps({ state: String, live: Boolean, landed: Boolean });
</script>

<template>
  <span class="round-mark" :class="[state, { live, landed }]" aria-hidden="true">
    <Icon v-if="state === 'wait'" name="warning" :size="17" />
    <Icon v-else-if="state === 'done'" name="check" :size="11" />
    <Icon v-else-if="state === 'failed'" name="x" :size="10" />
  </span>
</template>

<style scoped>
.round-mark { flex:none;display:grid;place-items:center;box-sizing:border-box;width:17px;height:17px;border:1.5px solid var(--line-strong);border-radius:50%;color:var(--bg-elev); }
.round-mark :deep(svg) { stroke-width:3.2; }
.queued { border-style:dashed; }
.running { border:0;background:color-mix(in srgb,var(--accent) 10%,transparent); }
.running::after { content:"";width:7px;height:7px;border-radius:50%;background:var(--accent); }
.live::after { animation:pulse 1.4s ease-in-out infinite; }
.stopped::after { content:"";width:6px;height:6px;border-radius:1.5px;background:var(--fg-3); }
.wait { border:0;border-radius:0;color:var(--warn); }
.wait :deep(svg) { stroke-width:2; }
.done { border:0;background:var(--accent); }
.failed { border:0;background:var(--err); }
.done.landed { animation:land .32s var(--ease-out); }
@keyframes pulse { 50% { opacity:.35; } }
@keyframes land { from { transform:scale(.4);opacity:0; } 60% { transform:scale(1.12); } }
@media (prefers-reduced-motion: reduce) { .live::after, .done.landed { animation:none; } }
</style>
