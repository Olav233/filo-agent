<script setup>
import { tr } from "../lib/i18n.js";
import { choices, preferences } from "../lib/preferences.js";
import UiSelect from "./UiSelect.vue";
import { core } from "../lib/coreDesktop.js";
</script>
<template>
  <UiSelect v-model="preferences.earlyLimit" class="limit" size="sm" :label="tr('桌面提前压缩阈值')" :disabled="core.connection !== 'ready'"
    :options="choices.earlyLimit.map(([value, label]) => ({ value, label: tr(label) }))"/>
</template>
<style scoped>
.limit { width: 110px; }
:disabled { opacity: .5; }
</style>
