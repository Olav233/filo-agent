<script setup>
import { tr } from "../lib/i18n.js";
// The steps a project session published with update_plan (docs/decisions.md 2026-12-13),
// pinned above its composer. Same marks as a requirement's checklist on the hub card.
import { computed, ref } from "vue";
import Icon from "./Icon.vue";
import StepList from "./StepList.vue";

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
    <StepList v-if="open" class="list" :steps="steps" :label="tr('步骤')" />
  </section>
</template>

<style scoped>
.session-plan { margin:0 0 8px;padding:6px 10px;border:1px solid var(--line);border-radius:10px;background:var(--bg);font-size:12.5px; }
.head { display:flex;align-items:center;gap:5px;padding:2px 0;font-size:12px;color:var(--fg-2); }
.head:hover { color:var(--fg); }
.chev { transition:transform .15s; }
.head[aria-expanded="true"] .chev { transform:rotate(90deg); }
.list { margin-top:4px; }
</style>
