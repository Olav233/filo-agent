<script setup>
import { tr } from "../lib/i18n.js";
// Settings → 分工与派发: the model and thinking level of one role, or the fallback model.
// Workers have a list of models instead (WorkerModels). While it is empty, `thinking-only` sets
// the level they run with.
import { computed, ref } from "vue";
import AgentModelSelect from "./AgentModelSelect.vue";
import UiSelect from "./UiSelect.vue";
import { roles, thinkingLabels } from "../lib/agentModels.js";
import {
  core, coreActiveThread, coreAgentCatalog, coreCatalogModel, coreFallbackModelRef, coreLevelsFor, coreModelKey, coreModelRef,
  coreRoleModel, coreRoleModelRef, coreRoleSelection, coreRoleThinking, coreSaveFallbackModel, coreSaveRoleModel,
} from "../lib/coreDesktop.js";

const props = defineProps({ role: { type: String, required: true }, thinkingOnly: Boolean });
const isFallback = computed(() => props.role === "fallback");
const name = computed(() => tr(roles.find(([id]) => id === props.role)?.[1] ?? "兜底模型"));
// The saved preference, or the source's old model while none is saved. A role that follows the
// session takes its thinking levels from the session's own model.
const model = computed(() => coreModelKey(isFallback.value ? coreFallbackModelRef() : coreRoleModelRef(props.role)));
const levels = computed(() => coreLevelsFor(coreRoleModel(props.role) || coreCatalogModel(coreActiveThread.value?.model)));
const busy = ref(false), error = ref("");
// A save goes through the core settings queue and is read back from the snapshot it returns, so
// a failure leaves the saved value on screen and reports next to the row that was changed.
async function save(change) {
  if (busy.value) return;
  busy.value = true;
  error.value = "";
  try { await change(); }
  catch (reason) { error.value = reason?.message || String(reason); }
  finally { busy.value = false; }
}
const setModel = key => save(() => isFallback.value ? coreSaveFallbackModel(coreModelRef(key))
  : coreSaveRoleModel(props.role, coreRoleSelection(props.role, { model: coreModelRef(key) })));
const setThinking = level => save(() => coreSaveRoleModel(props.role, coreRoleSelection(props.role, { thinking: level || null })));
</script>

<template>
  <div class="role" :aria-busy="busy ? 'true' : undefined">
    <AgentModelSelect v-if="!thinkingOnly" :model-value="model" :label="isFallback ? name : tr('{0}的模型', name)" :fallback="isFallback ? '未设置' : undefined"
      :disabled="busy" @update:model-value="setModel" />
    <UiSelect v-if="!isFallback" class="think" size="sm" :model-value="coreRoleThinking(role) || ''" :label="tr('{0}的思考等级', name)" :disabled="busy" @update:model-value="setThinking"
      :options="[{ value: '', label: role === 'worker' ? tr('思考 · 跟随主控') : tr('思考 · 默认') }, ...levels.map(l => ({ value: l, label: tr('思考 · {0}', tr(l === 'off' ? '已关闭' : thinkingLabels[l] || l)) }))]" />
    <p v-if="role === 'hub' && !core.modelCatalogLoading && !coreAgentCatalog.length" class="note">{{ tr('暂无可用模型') }}</p>
    <p v-if="error" class="error" role="alert">{{ error }}</p>
  </div>
</template>

<style scoped>
/* The same two columns for every role, so models and levels line up. */
.role { display:grid;grid-template-columns:minmax(0,1.5fr) minmax(0,1fr);gap:8px;min-width:0; }
.think { width:100%; }
.role:has(> .think:first-child) { grid-template-columns:minmax(0,1fr); }
.note, .error { grid-column:1 / -1;margin:0;color:var(--fg-2);font-size:12px;overflow-wrap:anywhere; }
.error { color:var(--err); }
</style>
