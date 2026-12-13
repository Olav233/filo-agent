<script setup>
import { computed, ref } from "vue";
import { tr } from "../lib/i18n.js";
// How the hub hands requirements over; the same setting as 设置 → 中控与派发 → 派发需求.
import ModePicker from "./ModePicker.vue";
import { preferences } from "../lib/preferences.js";
import { core, coreDesktop, coreSavePreferences, coreToast } from "../lib/coreDesktop.js";

const modes = computed(() => [
  { id: "auto", name: tr('自动派发'), hint: tr('有把握的需求直接交给项目，追问直接交给原需求；没把握时仍会先问你') },
  { id: "confirm", name: tr('每次确认'), hint: tr('每张需求卡都等你确认后再派发') },
]);
const saving = ref(false);
async function pick(mode) {
  if (!coreDesktop) { preferences.hubDispatch = mode; return; }
  if (saving.value || mode === core.settings.hubDispatch) return;
  saving.value = true;
  try { await coreSavePreferences({ hubDispatch:mode }); }
  catch (error) { coreToast(error?.message || String(error), "error"); }
  finally { saving.value = false; }
}
</script>

<template>
  <ModePicker :label="tr('派发需求')" :modes="modes" :value="coreDesktop ? core.settings.hubDispatch : preferences.hubDispatch" :pending="coreDesktop && saving" @pick="pick" />
</template>
