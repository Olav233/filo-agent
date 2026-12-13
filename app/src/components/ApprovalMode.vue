<script setup>
import { tr } from "../lib/i18n.js";
import { computed, ref } from "vue";
import ModePicker from "./ModePicker.vue";
import { preferences } from "../lib/preferences.js";
import { state, isHub, setApprovalMode } from "../lib/store.js";
import { core, coreDesktop, coreSavePreferences } from "../lib/coreDesktop.js";

const modes = computed(() => [
  { id: "plan", name: tr('只读规划'), hint: tr('只读代码和运行只读命令，先给出计划') },
  { id: "ask", name: tr('每步批准'), hint: tr('修改文件和执行命令前都会询问') },
  { id: "edits", name: tr('自动改文件'), hint: tr('直接修改文件，执行命令前询问') },
  { id: "full", name: tr('完全访问'), hint: coreDesktop ? tr('直接执行命令和修改文件，包括项目外的文件') : tr('沿用 pi 默认行为，Filo 不再弹工具批准卡，包括项目外文件操作') },
]);
// The hub itself runs no tools, so only a project session shows the change being applied.
const pending = computed(() => coreDesktop ? saving.value : !!(!isHub.value && state.running && state.approvalMode && state.approvalMode !== preferences.approval));
const saving = ref(false), error = ref("");
async function pick(mode) {
  if (!coreDesktop) return setApprovalMode(mode);
  if (saving.value || mode === core.settings.approvalMode) return;
  saving.value = true; error.value = "";
  try { await coreSavePreferences({ approvalMode:mode }); }
  catch (cause) { error.value = cause?.message || String(cause); }
  finally { saving.value = false; }
}
</script>

<template>
  <div v-if="coreDesktop" class="approval-control">
    <ModePicker :label="tr('批准模式')" :modes="modes" :value="core.settings.approvalMode" :pending="pending" @pick="pick" />
    <p v-if="error" class="approval-error" role="alert">{{ error }}</p>
  </div>
  <ModePicker v-else :label="tr('批准模式')" :modes="modes" :value="preferences.approval" :pending="pending" @pick="pick" />
</template>

<style scoped>
.approval-control { position:relative;flex:none; }
.approval-error { position:absolute;right:0;bottom:calc(100% + 8px);z-index:14;width:260px;margin:0;padding:8px 10px;border:1px solid var(--err);border-radius:9px;background:var(--bg-elev);box-shadow:var(--shadow);color:var(--err);font-size:12px;line-height:1.5;overflow-wrap:anywhere;user-select:text; }
</style>
