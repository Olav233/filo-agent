<script setup>
import { computed, onBeforeUnmount, ref, watch } from "vue";
import { tr } from "../lib/i18n.js";
import { preferences } from "../lib/preferences.js";

const props = defineProps({ text: String, streaming: Boolean, finding: Boolean });
const preferred = computed(() => ["thinking", "detailed"].includes(preferences.transcript));
const opened = ref(preferred.value);
const mounted = ref(opened.value);
let release;
watch(preferred, value => { opened.value = value; });
watch(opened, value => {
  clearTimeout(release);
  if (value) mounted.value = true;
  else release = setTimeout(() => { mounted.value = false; }, 300);
});
onBeforeUnmount(() => clearTimeout(release));

// Do not split or parse the entire growing transcript for a one-line preview.
const preview = computed(() => {
  if (opened.value || !props.streaming || props.finding) return "";
  const text = props.text.trimEnd();
  const start = Math.max(text.lastIndexOf("\n"), text.lastIndexOf("\r")) + 1;
  return text.slice(start, start + 160).trim();
});
</script>

<template>
  <details class="thinking" :open="opened" @toggle="opened = $event.target.open">
    <summary>{{ tr("思考") }}<span v-if="preview" class="find-skip">{{ preview }}</span></summary>
    <div v-if="mounted || finding" class="thinking-body selectable">{{ text }}</div>
  </details>
</template>

<style scoped>
.thinking { margin: 6px 0; color: var(--fg-3); font-size: 13px; }
summary {
  display: flex;
  align-items: baseline;
  width: fit-content;
  max-width: 100%;
  cursor: pointer;
  list-style: none;
  padding: 2px 0;
  white-space: nowrap;
  font-size: 12.5px;
}
summary::-webkit-details-marker { display: none; }
summary::before { content: "▸"; margin-right: 4px; }
details[open] summary::before { content: "▾"; }
summary span { margin-left: 10px; overflow: hidden; text-overflow: ellipsis; }
.thinking-body {
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  padding: 4px 0 4px 12px;
  border-left: 2px solid var(--line);
}
</style>
