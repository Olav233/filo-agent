<script setup>
import { computed } from "vue";
import { locale } from "../lib/i18n.js";
import { pickThinkingIndex, thinkingWords } from "../lib/thinkingWords.js";

// One word per appearance: the loader mounts this each time the model starts thinking.
const index = pickThinkingIndex();
const word = computed(() => thinkingWords(locale.value)[index]);
</script>

<template>
  <!-- The loader beside it already announces the status; this is decoration. -->
  <span class="thinking-word" aria-hidden="true">{{ word }}<span class="dots"><i>.</i><i>.</i><i>.</i></span></span>
</template>

<style scoped>
.thinking-word {
  font: 12.5px/1 var(--mono);
  color: var(--fg-3);
  white-space: nowrap;
}
.dots i {
  font-style: normal;
  display: inline-block;
  animation: hop 1.2s ease-in-out infinite;
}
.dots i:nth-child(2) { animation-delay: .15s; }
.dots i:nth-child(3) { animation-delay: .3s; }
@keyframes hop {
  0%, 60%, 100% { transform: none; opacity: .35; }
  30% { transform: translateY(-3px); opacity: 1; }
}
@media (prefers-reduced-motion: reduce) {
  .dots i { animation: none; opacity: .6; }
}
</style>
