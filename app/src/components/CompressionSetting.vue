<script setup>
import { tr } from "../lib/i18n.js";
// Settings → 上下文 → 桌面提前压缩. Auto compaction itself is always on (lib/store.js keepAutoCompactOn).
import { state, navigationBusy } from "../lib/store.js";
import { choices, preferences } from "../lib/preferences.js";
import UiSelect from "./UiSelect.vue";
import { core, coreDesktop } from "../lib/coreDesktop.js";
</script>
<template>
  <UiSelect v-model="preferences.earlyLimit" class="limit" size="sm" :label="tr('桌面提前压缩阈值')" :disabled="coreDesktop ? core.connection !== 'ready' : state.autoCompact !== true || !state.running || !!state.exited || navigationBusy"
    :options="choices.earlyLimit.map(([value, label]) => ({ value, label: tr(label) }))"/>
</template>
<style scoped>
.limit { width: 110px; }
:disabled { opacity: .5; }
</style>
