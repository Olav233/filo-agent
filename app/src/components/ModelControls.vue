<script setup>
import { tr } from "../lib/i18n.js";
import { computed, nextTick, onBeforeUnmount, ref, watch } from "vue";
import Icon from "./Icon.vue";
import RoundMark from "./RoundMark.vue";
import { vSegment } from "../lib/segment.js";
import { groupModels, isModelVisible } from "../lib/modelVisibility.js";
import { short } from "../lib/context.js";
import {
  CORE_CHAT_GPT_USAGE_URL, core, coreAgentCatalog, coreCatalogModel,
  coreChatGptAccountForThread, coreLevelsFor, coreLoadModelCatalog, coreModelChangeLocked, coreModelKey,
  coreModelProviderLabel, coreModelRef, coreSaveContextWindow, coreSavedContextWindow, coreSetThreadModel,
  coreSetThreadThinking, coreSharedRole, coreSharedModelRef, coreSharedThinking, coreThread,
  coreThreadModelName, coreThreadModelRef, coreThreadThinking, coreToast,
} from "../lib/coreDesktop.js";
import { openUrl } from "@tauri-apps/plugin-opener";

const props = defineProps({ threadId: String });
const emit = defineEmits(["settings"]);
const thread = computed(() => coreThread(props.threadId));
const levels = computed(() => ({ off: tr('已关闭'), minimal: tr('最低'), low: tr('低'), medium: tr('中'), high: tr('高'), xhigh: tr('极高'), max: tr('最大') }));
const root = ref(null);
const trigger = ref(null);
const search = ref(null);
const open = ref(false);
const query = ref("");
const changing = ref(false);
// Core identifies a model by provider and id, so the same id under another source stays another model.
const keyOf = m => coreModelKey(m);
const labelOf = provider => coreModelProviderLabel(provider);
// Only what the current catalog allows to show. A configured model that is hidden or no longer
// offered still shows in the trigger and is never added here as a new option.
const own = computed(() => coreAgentCatalog.value.filter(model => !model.external));
const available = computed(() => own.value.filter(isModelVisible));
const total = computed(() => own.value.length);
const current = computed(() => keyOf(coreThreadModelRef(thread.value)));
const chatGptSource = computed(() => coreChatGptAccountForThread(thread.value));
// Follow the next model on a draft or idle hub, and the actual model during a turn.
const title = computed(() => coreThreadModelName(thread.value) || tr('选择模型'));
const thinking = computed(() => coreThreadThinking(thread.value));
const levelOptions = computed(() => coreLevelsFor(coreCatalogModel(coreThreadModelRef(thread.value))));
const showLevel = computed(() => !!thinking.value && thinking.value !== "off");
const hasSearch = computed(() => available.value.length > 5);
const grouped = computed(() => {
  // The core provider label comes from the host, so the term filters here and the shared grouping
  // only orders the matches by provider.
  const term = query.value.trim().toLowerCase();
  const list = term ? available.value.filter(model => `${model.provider}/${model.id} ${labelOf(model.provider)} ${model.name || ""}`.toLowerCase().includes(term)) : available.value;
  return groupModels(list);
});
const manageLabel = computed(() => total.value ? tr('管理显示模型') : tr('配置供应商'));
// The hub and project sessions keep their choice as the role preference, so a model one already
// runs as a fallback is still worth a click while the preference says otherwise.
const hubRole = computed(() => !!coreSharedRole(thread.value));
const preferenceKey = computed(() => coreModelKey(coreSharedModelRef(thread.value)));
const coreLocked = computed(() => coreModelChangeLocked(thread.value));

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
    coreToast(message, "error");
  }
}
async function toggle(event) {
  if (open.value) return close();
  open.value = true;
  coreLoadModelCatalog(true);
  await nextTick();
  const item = root.value?.querySelector('.model-option[aria-pressed="true"]') || root.value?.querySelector(".model-option");
  (search.value || (item && !item.disabled ? item : root.value?.querySelector(".manage")))?.focus({ focusVisible: event?.detail === 0 });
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
watch(coreLocked, locked => { if (locked && open.value && !changing.value) close(); });
// A menu that belongs to another conversation closes with it, so a save still in flight cannot
// finish on top of the conversation the user moved to.
watch(() => props.threadId, () => close());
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
  if (coreLocked.value || changing.value) return;
  changing.value = true;
  try { await fn(value); } finally { changing.value = false; }
}
/** A model stays picked with the menu open; the thinking level is chosen next, which closes it. */
async function pickModel(key) {
  if (key !== current.value || (hubRole.value && key !== preferenceKey.value)) {
    // The request belongs to the thread that was on screen when it was clicked, so a slow answer
    // never lands on the conversation the user moved to meanwhile.
    const threadId = props.threadId;
    await change(() => coreSetThreadModel(threadId, coreModelRef(key)), key);
    if (props.threadId !== threadId) return close();
  }
  if (!open.value) return;
  if (levelOptions.value.length < 2) return close(true); // nothing left to choose
  await nextTick();
  // A draft may not have picked a level yet, so the first one is where the keyboard goes.
  (root.value?.querySelector('.thinking button[aria-pressed="true"]') || root.value?.querySelector(".thinking button"))?.focus();
}
const windowPresets = [1_000_000, 500_000, 400_000, 300_000];
// Context length tiers the current model allows, smallest first; "自动" follows the model.
// In core the cap is the provider catalog's own limit for the model the thread runs, or the one a
// draft picked, and the choice is keyed by the real provider and id.
const windowRef = computed(() => coreThreadModelRef(thread.value));
const windowCap = computed(() => coreCatalogModel(windowRef.value)?.contextWindow);
const windowTiers = computed(() => windowCap.value > 0 ? [...windowPresets].filter(t => t <= windowCap.value).sort((a, b) => a - b) : []);
const pickedWindow = computed(() => {
  const saved = coreSavedContextWindow(windowRef.value);
  return windowPresets.includes(saved) && saved <= windowCap.value ? saved : null;
});
const windowSaving = ref(false);
async function pickWindow(tokens) {
  if (windowSaving.value) return;
  const threadId = props.threadId;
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
  const threadId = props.threadId;
  if (level !== thinking.value || (hubRole.value && level !== coreSharedThinking(thread.value))) await change(() => coreSetThreadThinking(threadId, level));
  // Focus returns to this conversation's trigger only while it is still the one on screen.
  return close(props.threadId === threadId);
}
</script>

<template>
  <div ref="root" class="model-controls" @focusout="e => { if (e.relatedTarget && !root?.contains(e.relatedTarget)) close(); }">
    <button ref="trigger" type="button" class="model-trigger" aria-haspopup="dialog" aria-controls="model-settings" :aria-expanded="open"
      :aria-label="tr('模型设置：{0}', title)" :title="(chatGptSource ? tr('ChatGPT 套餐') + ' · ' + title : undefined)" :disabled="coreLocked" @click="toggle">
      <span class="model-name">{{ title }}</span>
      <span v-if="showLevel" class="level-label">{{ tr('思考 · {0}', levels[thinking] || thinking) }}</span>
      <Icon class="caret" name="chevron" :size="11" />
    </button>
    <section v-if="open" id="model-settings" class="picker" role="dialog" :aria-label="tr('模型设置')" @keydown="onKey">
      <input v-if="hasSearch" ref="search" v-model="query" type="search" class="field filter" :placeholder="tr('搜索模型或服务商')" :aria-label="tr('搜索模型或服务商')" />
      <div class="choices">
        <div v-for="[provider, list] in grouped" :key="provider" role="group" :aria-label="labelOf(provider)">
          <div v-if="grouped.size > 1" class="provider">{{ labelOf(provider) }}</div>
          <button v-for="m in list" :key="keyOf(m)" class="model-option" type="button" :aria-pressed="keyOf(m) === current" :disabled="changing || coreLocked" :title="`${m.provider}/${m.id}`"
            @click="pickModel(keyOf(m))">
            <span>{{ m.name || m.id }}</span><RoundMark v-if="keyOf(m) === current" state="done" />
          </button>
        </div>
        <div v-if="!grouped.size" class="empty">{{ query ? tr('没有匹配的模型') : total ? tr('所有可用模型均已隐藏') : tr('暂无可用模型') }}</div>
        <div v-if="chatGptSource" class="provider pair core-source"><span>{{ tr('ChatGPT 套餐') }}</span><button type="button" @click="manageUsage">{{ tr('管理用量') }}<span aria-hidden="true">↗</span></button></div>
      </div>
      <div v-if="windowTiers.length" class="thinking" role="group" :aria-label="tr('上下文长度')">
        <div class="provider pair"><span>{{ tr('上下文长度') }}</span><span class="limit">{{ tr('上限') }} {{ short(windowCap) }}</span></div>
        <div v-segment class="level-options">
          <button type="button" :aria-pressed="pickedWindow === null" :disabled="windowSaving" @click="pickWindow(null)">{{ tr('自动') }}</button>
          <button v-for="t in windowTiers" :key="t" type="button" :aria-pressed="pickedWindow === t" :disabled="windowSaving" @click="pickWindow(t)">{{ short(t) }}</button>
        </div>
      </div>
      <div v-if="levelOptions.length > 1" class="thinking" role="group" :aria-label="tr('思考等级')">
        <div class="provider">{{ tr('思考') }}</div>
        <div v-segment class="level-options">
          <button v-for="level in levelOptions" :key="level" type="button" :aria-pressed="thinking === level" :disabled="changing || coreLocked"
            @click="pickLevel(level)">{{ levels[level] || level }}</button>
        </div>
      </div>
      <button type="button" class="manage" @click="manage">{{ manageLabel }}<Icon name="chevron" :size="12"/></button>
    </section>
  </div>
</template>

<style scoped>
/* The menu opens above the whole composer, whose box it is placed against. */
.model-controls { min-width: 0; }
.model-trigger { display: flex; align-items: center; gap: 5px; height: 28px; max-width: 100%; padding: 0 8px; border-radius: 7px; color: var(--fg-2); font-size: 13px; transition: background-color .12s; }
.model-trigger:is(:not(:disabled):hover, [aria-expanded="true"]) { background: var(--bg-hover); color: var(--fg); }
.model-trigger:disabled { color: var(--fg-3); }
.model-name { min-width: 0; max-width: 185px; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
/* It gives way before the name does; the menu has it in full. */
.level-label { flex: 0 999 auto; min-width: 0; overflow: hidden; color: var(--fg-3); font-size: 12px; text-overflow: ellipsis; white-space: nowrap; }
.caret { flex: none; color: var(--fg-3); transform: rotate(90deg); }
.model-trigger[aria-expanded="true"] .caret { transform: rotate(-90deg); }
.picker { position: absolute; right: 0; bottom: calc(100% + 8px); z-index: 10; display: flex; flex-direction: column; width: 280px; max-height: min(400px, 56vh); padding: 6px; border: 1px solid var(--line-strong); border-radius: 16px; background: var(--bg-elev); box-shadow: var(--shadow-lift); }
.filter { flex: none; margin: 2px 0 6px; border-radius: 10px; font-size: 13px; }
.choices { min-height: 0; overflow-y: auto; }
.provider, .empty { padding: 6px 10px 3px; font-size: 12px; color: var(--fg-2); }
.model-option { display: flex; align-items: center; justify-content: space-between; gap: 12px; width: 100%; min-height: 34px; padding: 6px 10px; border-radius: 10px; font-size: 13.5px; font-weight: 600; line-height: 1.45; text-align: left; }
.model-option span { overflow-wrap: anywhere; }
.model-option:hover { background: var(--bg-hover); }
.level-options button:is(:hover, [aria-pressed="true"]) { color: var(--fg); }
.thinking { display: flex; flex: none; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 6px 10px; border-top: 1px solid var(--line); margin-top: 6px; padding: 9px 4px 3px 10px; }
.thinking .provider { padding: 0; font-size: 13px; }
.pair { display: flex; justify-content: space-between; }
.core-source { align-items:center;gap:8px;border-top:1px solid var(--line);margin-top:4px;padding-top:8px; }
.core-source button { display:inline-flex;gap:3px;flex:none;font-size:11.5px;color:var(--fg-2); }
.core-source button:hover { color:var(--fg);text-decoration:underline;text-underline-offset:3px; }
.limit { color: var(--fg-3); font-variant-numeric: tabular-nums; }
.level-options button { font-variant-numeric: tabular-nums; }
.manage { display:flex;align-items:center;justify-content:space-between;flex:none;padding:8px 8px 4px 10px;margin-top:6px;border-top:1px solid var(--line);font-size:12.5px;color:var(--fg-2); }
.manage:hover { color:var(--fg); }
.level-options { --seg-r: 7px; display: flex; flex-wrap: wrap; padding: 2px; border-radius: 9px; background: var(--bg-active); }
.level-options button { height: 24px; padding: 0 9px; border-radius: 7px; font-size: 12.5px; color: var(--fg-2); }
.model-controls button:focus-visible { outline: 2px solid var(--focus-ring); outline-offset: -2px; }
</style>
