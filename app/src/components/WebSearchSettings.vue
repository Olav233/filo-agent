<script setup>
import { tr } from "../lib/i18n.js";
// The Exa API key under 设置 → 联网搜索; the row's switch lives in SettingsDialog.vue.
// The key goes to the app once and never comes back; only its last characters show.
// The same switch sits in the chat and hub composers; both read and write the same snapshot.
import { computed, onMounted, ref } from "vue";
import { openUrl } from "@tauri-apps/plugin-opener";
import Icon from "./Icon.vue";
import { core, coreDesktop, coreSaveWebSearch } from "../lib/coreDesktop.js";
import { loadWebSearch, saveWebSearch, webSearch } from "../lib/store.js";

const settings = computed(() => coreDesktop ? core.settings.webSearch : webSearch);
const saving = computed(() => coreDesktop ? core.webSearchSaving : webSearch.saving);
const save = fields => coreDesktop ? coreSaveWebSearch(fields) : saveWebSearch(fields);
const key = ref("");
const editing = ref(false);

onMounted(() => { if (!coreDesktop) loadWebSearch(); });

async function saveKey() {
  const value = key.value.trim();
  if (!value) return;
  // A first key turns search on: that is why it was entered.
  if (await save({ apiKey: value, enabled: settings.value.hasKey ? settings.value.enabled : true })) { key.value = ""; editing.value = false; }
}
async function removeKey() {
  if (await save({ apiKey: "" })) editing.value = false;
}
</script>

<template>
  <div class="card">
    <form v-if="!settings.hasKey || editing" class="item" @submit.prevent="saveKey">
      <span class="tile"><Icon name="search" :size="15"/></span>
      <input v-model="key" class="key" type="password" autocomplete="off" spellcheck="false" placeholder="Exa API key" aria-label="Exa API key" :disabled="saving" />
      <button v-if="editing" class="btn sm" type="button" :disabled="saving" @click="editing = false; key = ''">{{ tr('取消') }}</button>
      <button class="btn sm primary" type="submit" :disabled="saving || !key.trim()">{{ tr('保存') }}</button>
    </form>
    <div v-else class="item">
      <span class="tile"><Icon name="search" :size="15"/></span>
      <div class="text">
        <strong>Exa API key</strong>
        <small>••••{{ settings.keyHint }}</small>
      </div>
      <button class="btn sm" type="button" :disabled="saving" @click="editing = true">{{ tr('更换') }}</button>
      <button class="icon-btn" type="button" :disabled="saving" :aria-label="tr('删除 key')" :title="tr('删除 key')" @click="removeKey"><Icon name="trash" :size="14"/></button>
    </div>
    <div v-if="!settings.hasKey" class="foot">{{ tr('在') }} <a href="https://dashboard.exa.ai/api-keys" @click.prevent="openUrl('https://dashboard.exa.ai/api-keys')">{{ tr('Exa 控制台') }}</a> {{ tr('创建 API key。') }}</div>
  </div>
</template>

<style scoped>
.card { border:1px solid var(--line); border-radius:12px; background:var(--bg); overflow:hidden; }
.item { display:flex; align-items:center; gap:10px; min-height:52px; padding:8px 10px 8px 12px; }
.tile { flex:none; display:grid; place-items:center; width:28px; height:28px; border-radius:8px; background:var(--bg-soft); color:var(--fg-2); }
.text { flex:1; min-width:0; display:grid; }
.text strong { font-size:13px; font-weight:550; }
.text small { font-size:11.5px; color:var(--fg-3); font-variant-numeric:tabular-nums; }
.key { flex:1; min-width:0; height:28px; padding:0 8px; border:1px solid var(--line); border-radius:7px; background:var(--bg-elev); color:var(--fg); font:12px var(--mono); user-select:text; }
.key:focus { outline:0; border-color:var(--focus-line); }
.btn.sm { flex:none; height:26px; padding:0 10px; font-size:12px; }
.foot { padding:8px 12px; border-top:1px solid var(--line); background:var(--bg-elev); font-size:12px; line-height:1.5; color:var(--fg-2); }
.foot a { color:var(--accent); }
</style>
