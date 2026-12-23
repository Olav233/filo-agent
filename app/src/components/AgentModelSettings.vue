<script setup>
import { tr } from "../lib/i18n.js";
// Settings → 模型 → 各角色的默认模型: model and thinking level for the hub, project leads and worker agents.
import { computed, reactive } from "vue";
import AgentModelSelect from "./AgentModelSelect.vue";
import UiSelect from "./UiSelect.vue";
import WorkerModelPicker from "./WorkerModelPicker.vue";
import { state, setHubPreference } from "../lib/store.js";
import { agentModels, roles, thinkingLabels, levelsFor, modelKey } from "../lib/agentModels.js";
import { core, coreActiveThread, coreAgentCatalog, coreCatalogModel, coreDesktop, coreFallbackModelRef, coreLevelsFor, coreModelKey, coreModelRef,
  coreRoleModel, coreRoleModelRef, coreRoleSelection, coreRoleThinking, coreSaveFallbackModel, coreSaveRoleModel, coreWorkerModels } from "../lib/coreDesktop.js";

const modelOf = key => (key ? state.models.find(m => modelKey(m) === key) : state.model) || null;
const levels = computed(() => Object.fromEntries(roles.map(([role]) => [role, levelsFor(modelOf(agentModels[role].model))])));
const when = computed(() => ({ lead: tr('项目会话和派出需求时生效'), worker: tr('派出子任务时生效') }));
function setRole(role, field, value) {
  if (role === "hub") void setHubPreference({ [field]: value });
  else agentModels[role][field] = value;
}
function setFallback(value) { if (!coreDesktop) agentModels.fallback = value; }

// Core roles show the saved preference, or the source's old model while none is saved. A role
// that follows the session takes its thinking levels from the session's own model.
const coreModel = role => coreModelKey(coreRoleModelRef(role));
const coreThinking = role => coreRoleThinking(role) || "";
const coreLevels = computed(() => Object.fromEntries(roles.map(([role]) => {
  const entry = coreRoleModel(role) || coreCatalogModel(coreActiveThread.value?.model);
  return [role, coreLevelsFor(entry)];
})));
// Workers take several models, each with a level of its own in the list below.
const picked = role => coreDesktop && role === "worker" && coreWorkerModels().list.length > 0;
const coreFallback = computed(() => coreModelKey(coreFallbackModelRef()));
const busy = reactive({ hub:false, lead:false, worker:false, fallback:false });
const errors = reactive({ hub:"", lead:"", worker:"", fallback:"" });
// A save goes through the core settings queue and is read back from the snapshot it returns, so
// a failure leaves the saved value on screen and reports next to the row that was changed.
async function saveCore(key, change) {
  if (busy[key]) return;
  busy[key] = true;
  errors[key] = "";
  try { await change(); }
  catch (error) { errors[key] = error?.message || String(error); }
  finally { busy[key] = false; }
}
const setCoreModel = (role, key) => saveCore(role, () => coreSaveRoleModel(role, coreRoleSelection(role, { model:coreModelRef(key) })));
const setCoreThinking = (role, level) => saveCore(role, () => coreSaveRoleModel(role, coreRoleSelection(role, { thinking:level || null })));
const setCoreFallback = key => saveCore("fallback", () => coreSaveFallbackModel(coreModelRef(key)));
</script>

<template>
  <div class="roles">
    <p v-if="coreDesktop ? !core.modelCatalogLoading && !coreAgentCatalog.length : !state.models.length" class="note">{{ coreDesktop ? tr('暂无可用模型') : tr('模型列表在 pi 启动后可用。') }}</p>
    <template v-for="[role, name] in roles" :key="role">
      <div class="role" :aria-busy="busy[role] ? 'true' : undefined">
        <div class="name"><strong>{{ tr(name) }}</strong><small v-if="when[role]">{{ when[role] }}</small></div>
        <WorkerModelPicker v-if="coreDesktop && role === 'worker'" :class="{ wide:picked(role) }" @error="errors.worker = $event" />
        <AgentModelSelect v-else :model-value="coreDesktop ? coreModel(role) : agentModels[role].model" :label="tr('{0}的模型', tr(name))"
          :disabled="coreDesktop && busy[role]"
          @update:model-value="coreDesktop ? setCoreModel(role, $event) : setRole(role, 'model', $event)" />
        <UiSelect v-if="!picked(role)" :model-value="coreDesktop ? coreThinking(role) : agentModels[role].thinking" class="think" size="sm" :label="tr('{0}的思考等级', tr(name))"
          :disabled="coreDesktop && busy[role]"
          @update:model-value="coreDesktop ? setCoreThinking(role, $event) : setRole(role, 'thinking', $event)"
          :options="[{ value: '', label: tr('思考 · 跟随当前') }, ...(coreDesktop ? coreLevels[role] : levels[role]).map(l => ({ value: l, label: tr('思考 · {0}', tr(l === 'off' ? '已关闭' : thinkingLabels[l] || l)) }))]"/>
      </div>
      <p v-if="coreDesktop && errors[role]" class="note error" role="alert">{{ errors[role] }}</p>
    </template>
    <div class="role fallback" :aria-busy="busy.fallback ? 'true' : undefined">
      <div class="name"><strong>{{ tr('兜底模型') }}</strong><small>{{ tr('首选模型不可用时使用') }}</small></div>
      <AgentModelSelect :model-value="coreDesktop ? coreFallback : agentModels.fallback" :label="tr('兜底模型')" :fallback="tr('未设置')"
        :disabled="coreDesktop && busy.fallback" @update:model-value="coreDesktop ? setCoreFallback($event) : setFallback($event)"/>
    </div>
    <p v-if="coreDesktop && errors.fallback" class="note error" role="alert">{{ errors.fallback }}</p>
  </div>
</template>

<style scoped>
.roles { display:flex;flex-direction:column;gap:6px;min-width:0; }
.role { display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1.4fr) minmax(0,.9fr);gap:8px;align-items:center;padding:8px 10px;border:1px solid var(--line);border-radius:9px; }
.name { display:flex;flex-direction:column;min-width:0;font-size:13px;line-height:1.35; }
.name strong { font-weight:600; }
.name small { color:var(--fg-3);font-size:11.5px; }
.think { width:100%; }
.wide { grid-column:span 2; }
.note { margin:0;font-size:12px;color:var(--fg-2); }
.note.error { color:var(--err);overflow-wrap:anywhere; }
@media (max-width: 640px) { .role { grid-template-columns:1fr; } .wide { grid-column:auto; } }
</style>
