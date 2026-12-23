<script setup>
import { tr } from "../lib/i18n.js";
// Ticks the models that may run worker agents, for every project or for one with a list of its own.
// WorkerModels shows them below, with their tags.
import { computed, ref } from "vue";
import AgentModelSelect from "./AgentModelSelect.vue";
import { coreModelKey, coreModelRef, coreRoleModel, coreSaveWorkerModels, coreWorkerModels, maxWorkerModels } from "../lib/coreDesktop.js";

const props = defineProps({ projectId: String });
const emit = defineEmits(["error"]);
const saved = computed(() => coreWorkerModels(props.projectId).list);
// What is ticked, until every save it takes is done. Ticking goes on meanwhile.
const wanted = ref(null);
const keys = computed(() => wanted.value ?? saved.value.map(entry => coreModelKey(entry.model)));
// With nothing ticked, workers run on what the role followed before there was a list.
const fallback = computed(() => props.projectId ? tr('不指定') : coreRoleModel("worker")?.name || tr('跟随当前会话'));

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
        { model: coreModelRef(key), thinking: null, tags: [], note: "" }), props.projectId);
    }
  } catch (error) { emit("error", error?.message || String(error)); }
  finally { wanted.value = null; }
}
</script>

<template>
  <AgentModelSelect multiple :max="maxWorkerModels" :model-value="keys" :label="tr('执行 Agent 可用模型')" :fallback="fallback" @update:model-value="pick" />
</template>
