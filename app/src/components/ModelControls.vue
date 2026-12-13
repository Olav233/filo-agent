<script setup>
import { tr } from "../lib/i18n.js";
import { computed, nextTick, onBeforeUnmount, ref, watch } from "vue";
import Icon from "./Icon.vue";
import { state, isHub, agentBusy, changingSession, navigationBusy, providerLabel, groupModels, visibleModels, isModelVisible, refreshAvailableModels, setModel, setThinking, toast,
  windowModel, windowPresets, savedWindow, saveContextWindow } from "../lib/store.js";
import { agentModels } from "../lib/agentModels.js";
import { short } from "../lib/context.js";
import { CORE_CHAT_GPT_USAGE_URL, core, coreActiveThread, coreActiveThinking, coreAgentCatalog, coreCatalogModel, coreChatGptAccountForThread, coreDesktop, coreLevelsFor,
  coreLoadModelCatalog, coreModelChangeLocked, coreModelKey, coreModelProviderLabel, coreModelRef, coreSaveContextWindow, coreSavedContextWindow,
  coreSetThreadModel, coreSetThreadThinking, coreSharedRole, coreSharedModelRef, coreSharedThinking, coreThreadModelName, coreThreadModelRef, coreToast } from "../lib/coreDesktop.js";
import { openUrl } from "@tauri-apps/plugin-opener";

const emit = defineEmits(["settings"]);
const levels = computed(() => ({ off: tr('已关闭'), minimal: tr('最低'), low: tr('低'), medium: tr('中'), high: tr('高'), xhigh: tr('极高'), max: tr('最大') }));
const root = ref(null);
const trigger = ref(null);
const search = ref(null);
const open = ref(false);
const query = ref("");
const changing = ref(false);
const unavailable = computed(() => !coreDesktop && (agentBusy.value || !state.running || !!state.exited));
// Core identifies a model by provider and id, so the same id under another source stays another model.
const keyOf = m => coreDesktop ? coreModelKey(m) : `${m.provider}/${m.id}`;
const labelOf = provider => coreDesktop ? coreModelProviderLabel(provider) : providerLabel(provider);
// Only what the current catalog allows to show. A configured model that is hidden or no longer
// offered still shows in the trigger and is never added here as a new option.
const available = computed(() => coreDesktop ? coreAgentCatalog.value.filter(isModelVisible) : visibleModels.value);
const total = computed(() => coreDesktop ? coreAgentCatalog.value.length : state.models.length);
const current = computed(() => coreDesktop ? keyOf(coreThreadModelRef(coreActiveThread.value)) : state.model ? keyOf(state.model) : "");
const chatGptSource = computed(() => coreChatGptAccountForThread(coreActiveThread.value));
// Follow the next model on a draft or idle hub, and the actual model during a turn.
const title = computed(() => {
  if (!coreDesktop) return state.model?.name || state.model?.id || tr('选择模型');
  return coreThreadModelName(coreActiveThread.value) || tr('选择模型');
});
const thinking = computed(() => coreDesktop ? coreActiveThinking.value : state.thinking);
const levelOptions = computed(() => coreDesktop ? coreLevelsFor(coreCatalogModel(coreThreadModelRef(coreActiveThread.value))) : state.thinkingLevels);
const showLevel = computed(() => coreDesktop ? !!thinking.value : state.thinkingLevels.length > 0);
const hasSearch = computed(() => available.value.length > 5);
const grouped = computed(() => {
  if (!coreDesktop) return groupModels(available.value, query.value);
  // The core provider label comes from the host, so the term filters here and the shared grouping
  // only orders the matches by provider.
  const term = query.value.trim().toLowerCase();
  const list = term ? available.value.filter(model => `${model.provider}/${model.id} ${labelOf(model.provider)} ${model.name || ""}`.toLowerCase().includes(term)) : available.value;
  return groupModels(list, "");
});
const manageLabel = computed(() => total.value ? tr('管理显示模型') : tr('配置供应商'));
// The hub and project sessions keep their choice as the role preference, so a model one already
// runs as a fallback is still worth a click while the preference says otherwise.
const hubRole = computed(() => coreDesktop ? !!coreSharedRole(coreActiveThread.value) : isHub.value);
const preferenceKey = computed(() => coreDesktop ? coreModelKey(coreSharedModelRef(coreActiveThread.value)) : agentModels.hub.model);
const coreLocked = computed(() => coreDesktop && coreModelChangeLocked(coreActiveThread.value));
const blocked = computed(() => coreDesktop ? coreLocked.value : navigationBusy.value || unavailable.value);

function close(restoreFocus = false) {
  open.value = false;
  query.value = "";
  if (restoreFocus) nextTick(() => trigger.value?.focus());
}
function manage() {
  close();
  trigger.value?.focus();
  emit("settings", total.value ? "model-visibility" : "models");
}
async function manageUsage() {
  try { await openUrl(CORE_CHAT_GPT_USAGE_URL); }
  catch {
    const message = tr('无法打开用量管理页面。');
    if (coreDesktop) coreToast(message, "error");
    else toast(message, "error");
  }
}
async function toggle() {
  if (changingSession.value) return;
  if (open.value) return close();
  open.value = true;
  if (coreDesktop) coreLoadModelCatalog(true);
  else refreshAvailableModels().catch(() => toast(tr('无法刷新当前可用模型。'), "warning"));
  await nextTick();
  const item = root.value?.querySelector('.model-option[aria-pressed="true"]') || root.value?.querySelector(".model-option");
  (search.value || (item && !item.disabled ? item : root.value?.querySelector(".dismiss")))?.focus();
}
function outside(e) {
  if (root.value && !root.value.contains(e.target)) close();
}
watch(open, visible => {
  if (visible) document.addEventListener("pointerdown", outside);
  else document.removeEventListener("pointerdown", outside);
});
// Close when the agent gets busy, but not for the picker's own model change: it stays open
// so the thinking level can be chosen next.
watch([unavailable, changingSession, coreLocked], ([busy, switching, locked]) => { if ((busy || switching || locked) && open.value && !changing.value) close(); });
// A menu that belongs to another conversation closes with it, so a save still in flight cannot
// finish on top of the conversation the user moved to.
watch(() => core.selectedId, () => close());
onBeforeUnmount(() => document.removeEventListener("pointerdown", outside));

function onKey(e) {
  if (e.key === "Escape") {
    e.preventDefault();
    e.stopPropagation();
    close(true);
    return;
  }
  if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
  if (e.target !== search.value && !e.target.closest(".model-option")) return;
  const items = Array.from(root.value.querySelectorAll(".model-option:not(:disabled)"));
  if (!items.length) return;
  e.preventDefault();
  const at = items.indexOf(e.target);
  const next = at < 0 ? (e.key === "ArrowDown" ? 0 : items.length - 1) : (at + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
  items[next].focus();
}
async function change(fn, value) {
  if (blocked.value || changing.value) return;
  changing.value = true;
  try { await fn(value); } finally { changing.value = false; }
}
/** A model stays picked with the menu open; the thinking level is chosen next, which closes it. */
async function pickModel(key) {
  if (key !== current.value || (hubRole.value && key !== preferenceKey.value)) {
    // The request belongs to the thread that was on screen when it was clicked, so a slow answer
    // never lands on the conversation the user moved to meanwhile.
    const threadId = core.selectedId;
    await change(coreDesktop ? () => coreSetThreadModel(threadId, coreModelRef(key)) : setModel, key);
    if (coreDesktop && core.selectedId !== threadId) return close();
  }
  if (!open.value) return;
  if (levelOptions.value.length < 2) return close(true); // nothing left to choose
  await nextTick();
  // A draft may not have picked a level yet, so the first one is where the keyboard goes.
  (root.value?.querySelector('.thinking button[aria-pressed="true"]') || (coreDesktop ? root.value?.querySelector(".thinking button") : null))?.focus();
}
// Context length tiers the current model allows, smallest first; "自动" follows the model or pi.
// In core the cap is the provider catalog's own limit for the model the thread runs, or the one a
// draft picked, and the choice is keyed by the real provider and id.
const windowRef = computed(() => coreDesktop ? coreThreadModelRef(coreActiveThread.value) : null);
const windowCap = computed(() => coreDesktop ? coreCatalogModel(windowRef.value)?.contextWindow : windowModel.value?.contextWindow);
const windowTiers = computed(() => windowCap.value > 0 ? [...windowPresets].filter(t => t <= windowCap.value).sort((a, b) => a - b) : []);
const pickedWindow = computed(() => {
  if (!coreDesktop) return savedWindow.value;
  const saved = coreSavedContextWindow(windowRef.value);
  return windowPresets.includes(saved) && saved <= windowCap.value ? saved : null;
});
const windowSaving = ref(false);
const windowBusy = computed(() => coreDesktop ? windowSaving.value : !state.running || !!state.exited || state.applyingWindow || state.changingModel);
async function pickWindow(tokens) {
  if (changingSession.value || windowBusy.value) return;
  if (!coreDesktop) {
    try { saveContextWindow(tokens); }
    catch (error) { toast(error.message || tr('无法保存上下文长度。'), "error"); }
    return;
  }
  const threadId = core.selectedId;
  const model = windowRef.value;
  if (!threadId || !model) return;
  if (tokens !== null && !windowTiers.value.includes(tokens)) {
    coreToast(tr('请选择当前模型支持的上下文档位。'), "error");
    return;
  }
  // The save belongs to the thread that was on screen, so a slow answer never reports on the
  // conversation the user moved to meanwhile, and nothing here takes the focus back.
  windowSaving.value = true;
  try { await coreSaveContextWindow(threadId, model, tokens); }
  finally { windowSaving.value = false; }
}
async function pickLevel(level) {
  if (coreDesktop) {
    const threadId = core.selectedId;
    if (level !== thinking.value || (hubRole.value && level !== coreSharedThinking(coreActiveThread.value))) await change(() => coreSetThreadThinking(threadId, level));
    // Focus returns to this conversation's trigger only while it is still the one on screen.
    return close(core.selectedId === threadId);
  }
  if (state.thinking !== level || (isHub.value && level !== agentModels.hub.thinking)) await change(setThinking, level);
  close(true);
}
</script>

<template>
  <div ref="root" class="model-controls" :inert="changingSession" @focusout="e => { if (e.relatedTarget && !root?.contains(e.relatedTarget)) close(); }">
    <button ref="trigger" type="button" class="model-trigger" aria-haspopup="dialog" aria-controls="model-settings" :aria-expanded="open"
      :aria-label="tr('模型设置：{0}', title)" :title="coreDesktop ? (chatGptSource ? tr('ChatGPT 套餐') + ' · ' + title : undefined) : state.model ? providerLabel(state.model.provider) + ' · ' + title : undefined" :disabled="unavailable || coreLocked" @click="toggle">
      <span class="model-name">{{ title }}</span>
      <span v-if="showLevel" class="level-label" :title="tr('思考等级：{0}', levels[thinking] || thinking)">{{ levels[thinking] || thinking }}</span>
      <Icon class="caret" name="chevron" :size="11" />
    </button>
    <section v-if="open" id="model-settings" class="picker" role="dialog" :aria-label="tr('模型设置')" @keydown="onKey">
      <div class="heading"><strong>{{ tr('选择模型') }}</strong><button class="icon-btn dismiss" type="button" :aria-label="tr('关闭模型设置')" @click="close(true)"><Icon name="x" :size="13" /></button></div>
      <input v-if="hasSearch" ref="search" v-model="query" type="search" class="field filter" :placeholder="tr('搜索模型或服务商')" :aria-label="tr('搜索模型或服务商')" />
      <div class="choices">
        <div v-for="[provider, list] in grouped" :key="provider" role="group" :aria-label="labelOf(provider)">
          <div class="provider">{{ labelOf(provider) }}</div>
          <button v-for="m in list" :key="keyOf(m)" class="model-option" type="button" :aria-pressed="keyOf(m) === current" :disabled="changing || blocked" :title="`${m.provider}/${m.id}`"
            @click="pickModel(keyOf(m))">
            <span>{{ m.name || m.id }}</span><Icon v-if="keyOf(m) === current" name="check" :size="14" />
          </button>
        </div>
        <div v-if="!grouped.size" class="empty">{{ query ? tr('没有匹配的模型') : total ? tr('所有可用模型均已隐藏') : tr('暂无可用模型') }}</div>
        <div v-if="coreDesktop && chatGptSource" class="provider pair core-source"><span>{{ tr('ChatGPT 套餐') }}</span><button type="button" @click="manageUsage">{{ tr('管理用量') }}<span aria-hidden="true">↗</span></button></div>
      </div>
      <div v-if="windowTiers.length" class="thinking" role="group" :aria-label="tr('上下文长度')">
        <div class="provider pair"><span>{{ tr('上下文长度') }}</span><span class="limit">{{ tr('上限') }} {{ short(windowCap) }}</span></div>
        <div class="level-options">
          <button type="button" :aria-pressed="pickedWindow === null" :disabled="windowBusy" @click="pickWindow(null)">{{ tr('自动') }}</button>
          <button v-for="t in windowTiers" :key="t" type="button" :aria-pressed="pickedWindow === t" :disabled="windowBusy" @click="pickWindow(t)">{{ short(t) }}</button>
        </div>
      </div>
      <div v-if="levelOptions.length" class="thinking" role="group" :aria-label="tr('思考等级')">
        <div class="provider">{{ tr('思考等级') }}</div>
        <div class="level-options">
          <button v-for="level in levelOptions" :key="level" type="button" :aria-pressed="thinking === level" :disabled="changing || blocked || levelOptions.length === 1"
            @click="pickLevel(level)">{{ levels[level] || level }}</button>
        </div>
      </div>
      <button type="button" class="manage" @click="manage">{{ manageLabel }}<Icon name="chevron" :size="12"/></button>
    </section>
  </div>
</template>

<style scoped>
.model-controls { position: relative; min-width: 0; }
.model-trigger { display: flex; align-items: center; gap: 7px; height: 28px; max-width: 100%; padding: 0 9px; border: 1px solid var(--line); border-radius: 8px; background: var(--bg); font-size: 12px;
  transition: box-shadow .2s var(--ease-out), transform .2s var(--ease-out), background-color .12s, border-color .12s; }
.model-trigger:not(:disabled):hover { background: var(--bg-soft); border-color: var(--line-strong); }
.model-trigger[aria-expanded="true"] { background: var(--bg-elev); border-color: var(--line-strong); box-shadow: var(--shadow-lift); transform: translateY(-1px); }
@media (prefers-reduced-motion: reduce) { .model-trigger { transition: none; } .model-trigger[aria-expanded="true"] { transform: none; } }
.model-trigger:disabled { color: var(--fg-3); }
.model-name { min-width: 0; max-width: 185px; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; font-weight: 550; }
.level-label { flex: none; border-left: 1px solid var(--line-strong); padding-left: 7px; color: var(--fg-2); }
.caret { flex: none; color: var(--fg-3); transform: rotate(90deg); }
.model-trigger[aria-expanded="true"] .caret { transform: rotate(-90deg); }
.picker { position: absolute; right: 0; bottom: calc(100% + 8px); z-index: 10; display: flex; flex-direction: column; width: 280px; max-height: min(360px, 56vh); padding: 8px; border: 1px solid var(--line-strong); border-radius: 13px; background: var(--bg-elev); box-shadow: var(--shadow); }
.heading { display: flex; justify-content: space-between; align-items: center; padding-left: 6px; font-size: 13px; }
.dismiss { width: 24px; height: 24px; }
.filter { flex: none; margin: 5px 0 2px; font-size: 12px; }
.choices { min-height: 0; overflow-y: auto; }
.provider, .empty { padding: 6px; font-size: 11.5px; color: var(--fg-2); }
.model-option { display: flex; align-items: center; justify-content: space-between; gap: 12px; width: 100%; padding: 5px 7px; border-radius: 6px; font-size: 13px; text-align: left; }
.model-option span { overflow-wrap: anywhere; }
.model-option svg { flex: none; }
.model-option:hover, .level-options button:hover { background: var(--bg-hover); }
.model-option[aria-pressed="true"], .level-options button[aria-pressed="true"] { background: var(--bg-soft); color: var(--fg); font-weight: 600; }
.thinking { flex: none; border-top: 1px solid var(--line); margin-top: 7px; padding-top: 2px; }
.pair { display: flex; justify-content: space-between; }
.core-source { align-items:center;gap:8px;border-top:1px solid var(--line);margin-top:4px;padding-top:8px; }
.core-source button { display:inline-flex;gap:3px;flex:none;font-size:11.5px;color:var(--fg-2); }
.core-source button:hover { color:var(--fg);text-decoration:underline;text-underline-offset:3px; }
.limit { color: var(--fg-3); font-variant-numeric: tabular-nums; }
.level-options button { font-variant-numeric: tabular-nums; }
.manage { display:flex;align-items:center;justify-content:space-between;flex:none;padding:7px 6px 3px;margin-top:5px;border-top:1px solid var(--line);font-size:12px;color:var(--fg-2); }
.manage:hover { color:var(--fg); }
.level-options { display: flex; flex-wrap: wrap; gap: 2px; }
.level-options button { padding: 3px 7px; border-radius: 6px; font-size: 12px; color: var(--fg-2); }
.model-controls button:focus-visible { outline: 2px solid var(--focus-ring); outline-offset: -2px; }
</style>
