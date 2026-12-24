<script setup>
import { tr } from "../lib/i18n.js";
// A model picker for dispatcher roles: "" follows a fallback (shown in the first option).
import { computed } from "vue";
import { groupModels, isModelVisible } from "../lib/modelVisibility.js";
import { coreAgentCatalog, coreExternalAgent, coreModelKey, coreModelProviderLabel, coreModelRef } from "../lib/coreDesktop.js";
import UiSelect from "./UiSelect.vue";

const props = defineProps({
  modelValue:[String, Array],
  multiple:{ type:Boolean, default:false },
  max:{ type:Number, default:Infinity },
  fallback:{ type:String, default:"跟随当前会话" },
  label:String,
  summary:String,
  disabled:{ type:Boolean, default:false },
  allowEmpty:{ type:Boolean, default:true },
});
defineEmits(["update:modelValue"]);

// A model is identified by provider and id, so the same id under another provider stays another
// model; in core the host's own provider value is what a save sends back.
const available = computed(() => coreAgentCatalog.value.filter(model => model.external ? props.multiple : isModelVisible(model)));
const groups = computed(() => [...groupModels(available.value)]);
const valueOf = model => coreModelKey(model);
const labelOf = provider => coreModelProviderLabel(provider);
// Under the heading of its agent a model does not repeat the agent's name.
const shortOf = (model, agent) => model.external && model.name.startsWith(agent + " · ") ? model.name.slice(agent.length + 3) : undefined;
// A configured model that is hidden or no longer offered stays selectable so the setting is visible.
const missing = computed(() => (props.multiple ? props.modelValue : [props.modelValue]).map(absent).filter(Boolean));
function absent(key) {
  if (!key || available.value.some(m => valueOf(m) === key)) return null;
  const model = coreAgentCatalog.value.find(m => coreModelKey(m) === key);
  const ref = coreModelRef(key);
  const agent = coreExternalAgent(ref);
  return { key, name:model ? tr('{0}（已隐藏）', model.name || model.id) : tr('{0}（当前不可用）', agent ? `${agent.name} · ${ref.id}` : ref ? `${ref.provider}/${ref.id}` : key) };
}
const full = computed(() => props.multiple && props.modelValue.length >= props.max);
const options = computed(() => [
  ...(props.allowEmpty && !props.multiple ? [{ value:"", label:tr(props.fallback) }] : []),
  ...missing.value.map(({ key, name }) => ({ value:key, label:name })),
  ...groups.value.flatMap(([provider, list]) => list.map(m => ({ value:valueOf(m), label:m.name || m.id, short:shortOf(m, labelOf(provider)), group:labelOf(provider), menu:!!m.external }))),
].map(o => full.value && !props.modelValue.includes(o.value) ? { ...o, disabled:true } : o));
</script>

<template>
  <UiSelect class="model-select" size="sm" :multiple="multiple" :placeholder="multiple ? tr(fallback) : ''" :model-value="modelValue" :label="label" :summary="summary" :menu-title="tr('编码 agent')" :options="options" :disabled="disabled" @update:model-value="$emit('update:modelValue', $event)"/>
</template>

<style scoped>
.model-select { width:100%; }
</style>
