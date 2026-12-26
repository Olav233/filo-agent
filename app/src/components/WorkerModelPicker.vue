<script setup>
import { tr, unit } from "../lib/i18n.js";
// Ticks the models that may run worker agents.
// WorkerModels shows them below, with their tags. Nothing else changes which models are ticked.
import { computed, onMounted, ref } from "vue";
import AgentModelSelect from "./AgentModelSelect.vue";
import { coreLoadExternalAgents, coreModelKey, coreModelRef, coreRoleModel, coreSaveWorkerModels, coreWorkerModels, maxWorkerModels } from "../lib/coreDesktop.js";

const emit = defineEmits(["error"]);
const saved = computed(() => coreWorkerModels());
// What is ticked, until every save it takes is done. Ticking goes on meanwhile.
const wanted = ref(null);
const keys = computed(() => wanted.value ?? saved.value.map(entry => coreModelKey(entry.model)));
// With nothing ticked, workers run on what the role followed before there was a list.
const fallback = computed(() => coreRoleModel("worker")?.name || tr('和项目主控相同'));

onMounted(() => coreLoadExternalAgents());

// Unticking a model by mistake must not cost its tags: they come back when it is ticked again.
const dropped = new Map();
async function pick(next) {
  const running = !!wanted.value;
  wanted.value = next;
  if (running) return;
  emit("error", "");
  try {
    for (let done; done !== wanted.value;) {
      done = wanted.value;
      const entries = new Map(saved.value.map(entry => [coreModelKey(entry.model), entry]));
      for (const [key, entry] of entries) if (!done.includes(key)) dropped.set(key, entry);
      await coreSaveWorkerModels(done.map(key => entries.get(key) ?? dropped.get(key) ??
        { model: coreModelRef(key), thinking: null, tags: [], note: "" }));
    }
  } catch (error) { emit("error", error?.message || String(error)); }
  finally { wanted.value = null; }
}
</script>

<template>
  <AgentModelSelect multiple :max="maxWorkerModels" :model-value="keys" :label="tr('执行 Agent 可用模型')" :fallback="fallback" :summary="unit('{0} 个模型', keys.length).replace('{0}', keys.length)" @update:model-value="pick" />
</template>
