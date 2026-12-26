<script setup>
// What a round waits for, decided in its own card: the command or the files, then no or yes.
// Whatever needs more to judge (lib/coreActivity.js, plainPermission) asks above the composer.
import { computed, ref } from "vue";
import { tr } from "../lib/i18n.js";
import { core, coreAnswerPermission } from "../lib/coreDesktop.js";
import { permissionSubject } from "../lib/coreActivity.js";
import MenuButton from "./MenuButton.vue";

const props = defineProps({ request: Object });
const subject = computed(() => permissionSubject(props.request));
const blocked = computed(() => core.pendingPermissionAnswers.has(String(props.request.id)) || (props.request.waiting && props.request.waiting !== "answer"));
const error = ref("");
async function answer(decision, remember = false) {
  if (blocked.value) return;
  error.value = "";
  try { await coreAnswerPermission(props.request, decision, remember); }
  catch (reason) { error.value = reason?.message || String(reason); }
}
const session = computed(() => ({ commands: tr('本会话内命令都允许'), files: tr('本会话内改文件都允许'), tool: tr('本会话内允许此工具') })[props.request.grantScope?.kind]);
</script>

<template>
  <div class="round-gate" role="group" :aria-label="tr('等待你确认')" :aria-busy="!!blocked">
    <code class="selectable">{{ subject }}</code>
    <button class="round-btn deny" type="button" :disabled="!!blocked" @click="answer('deny')">{{ tr('拒绝') }}</button>
    <button class="round-btn strong allow" type="button" :disabled="!!blocked" @click="answer('allow')">{{ tr('批准') }}</button>
    <MenuButton v-if="session" class="session" :label="tr('更多')" :items="[{ label: session, icon: 'check', disabled: !!blocked, run: () => answer('allow', true) }]" />
    <p v-if="error" role="alert">{{ error }}</p>
  </div>
</template>

<style scoped>
.round-gate { display:flex;flex-wrap:wrap;align-items:center;gap:6px;margin-block:6px 4px;padding:7px 7px 7px 12px;border-radius:10px;background:color-mix(in srgb,var(--warn) 11%,var(--bg-elev));color:var(--fg); }
code { flex:1 1 160px;min-width:0;max-height:140px;overflow:auto;background:none;font:12.5px/1.6 var(--mono);white-space:pre-wrap;overflow-wrap:anywhere; }
.report .round-gate .deny:not(:hover) { background:none; }
.report .round-gate .allow, .report .round-gate .allow:not(:disabled):hover { background:var(--fg);color:var(--bg);font-weight:600; }
p { flex:1 0 100%;margin:0;color:var(--err);font-size:12px; }
</style>
