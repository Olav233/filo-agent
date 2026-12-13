<script setup>
import { tr } from "../lib/i18n.js";
// The row a finished turn's working steps fold into (lib/steps.js); click to show or hide them.
import { computed } from "vue";
import Icon from "./Icon.vue";
import { durationText } from "../lib/steps.js";

const props = defineProps({ summary: Object, open: Boolean });
defineEmits(["toggle"]);
const parts = computed(() => {
  const s = props.summary;
  return [
    s.tools ? tr('{0} 次工具调用', s.tools) : "",
    s.thinking ? tr('思考 {0} 次', s.thinking) : "",
    !s.tools && !s.thinking && s.notes ? tr('{0} 条过程说明', s.notes) : "",
  ].filter(Boolean);
});
const took = computed(() => durationText(props.summary.ms));
</script>

<template>
  <button class="steps-fold" type="button" :aria-expanded="open" @click="$emit('toggle')">
    <Icon class="chev" name="chevron" :size="11" />
    <span>{{ summary.live ? tr('处理中') : took ? tr('已处理 {0}', took) : tr('已处理') }}</span>
    <span v-for="p in parts" :key="p" class="part">{{ p }}</span>
    <span v-if="summary.failed" class="part failed">{{ summary.failed }} {{ tr('次失败') }}</span>
  </button>
</template>

<style scoped>
.steps-fold { display:flex; align-items:center; gap:6px; width:fit-content; max-width:100%; margin:8px 0 2px -4px; padding:3px 8px 3px 4px; border-radius:7px; font-size:12.5px; color:var(--fg-3); text-align:left; }
.steps-fold:hover { color:var(--fg-2); background:var(--bg-hover); }
.chev { flex:none; transition:transform var(--t-fast) var(--ease-out); }
.steps-fold[aria-expanded="true"] .chev { transform:rotate(90deg); }
.part::before { content:"·"; margin-right:6px; }
.failed { color:var(--warn); }
</style>
