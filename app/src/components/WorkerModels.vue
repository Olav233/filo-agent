<script setup>
import { tr } from "../lib/i18n.js";
// What the ticked worker models are for (WorkerModelPicker), and the thinking level of each.
// Tags and a note tell the project lead which work each one gets. The first one
// also does the work that fits none of them, which shows as one more tag here, and wins when two
// fit equally well. Any other model with neither tags nor a note is used only when the user names it.
import { computed, nextTick, ref, watch } from "vue";
import Icon from "./Icon.vue";
import { cliMark } from "../lib/cliView.js";
import UiSelect from "./UiSelect.vue";
import AgentModelSettings from "./AgentModelSettings.vue";
import WorkerModelPicker from "./WorkerModelPicker.vue";
import { thinkingLabels } from "../lib/agentModels.js";
import { coreCatalogModel, coreExternalAgent, coreLevelsFor, coreLevelWith, coreModelKey, coreSaveWorkerModels, coreWorkerModels, coreWorkerTags, withOwnTags } from "../lib/coreDesktop.js";

const root = ref(null), busy = ref(false), error = ref("");
const saved = computed(() => coreWorkerModels());
const nameOf = model => coreCatalogModel(model)?.name || [coreExternalAgent(model)?.name, model.id].filter(Boolean).join(" · ");
const thinkingName = level => tr('思考 · {0}', tr(level === "off" ? "已关闭" : thinkingLabels[level] || level));
const tagNames = entry => coreWorkerTags.value.filter(tag => entry.tags.includes(tag.id));
const choices = computed(() => withOwnTags([...coreWorkerTags.value.map(tag => tag.id), ...draft.value.added]));

// Every change saves the whole list. A failure leaves the last saved one on screen.
async function save(list) {
  if (busy.value) return false;
  busy.value = true;
  error.value = "";
  try { await coreSaveWorkerModels(list); return true; }
  catch (reason) { error.value = reason?.message || String(reason); return false; }
  finally { busy.value = false; }
}
const focus = selector => nextTick(() => {
  const target = root.value?.querySelector(selector);
  target?.focus();
  // Its buttons too, when the form opens at the bottom of the page.
  target?.closest(".edit")?.scrollIntoView({ block: "nearest" });
});
// One entry is edited at a time, in the place of its row. `key` is its model.
const draft = ref(null);
const rows = computed(() => saved.value.map(entry => ({ ...entry, thinking: coreLevelWith(entry.model, entry.thinking), levels: coreLevelsFor(coreCatalogModel(entry.model)), key: coreModelKey(entry.model) })));
const fits = entry => entry.tags.length || entry.note;
// The first one does everything while no model has work of its own.
const restName = computed(() => rows.value.some(fits) ? tr('其他工作') : tr('所有工作'));
const setThinking = (key, level) => save(saved.value.map(entry => coreModelKey(entry.model) === key ? { ...entry, thinking: level || null } : entry));
function edit({ key, tags, note }, first) {
  error.value = "";
  draft.value = { key, tags: [...tags], note, first, rest: first, deleting: false, added: [], naming: null };
  void focus(".edit .choice");
}
function close() {
  const key = draft.value?.key;
  draft.value = null;
  error.value = "";
  if (key) void focus(`[data-model='${CSS.escape(key)}'] .pencil`);
}
// Its model was unticked while the form was open.
watch(rows, list => { if (draft.value && !list.some(entry => entry.key === draft.value.key)) draft.value = null; });
function toggle(id) {
  const { tags } = draft.value;
  draft.value.tags = tags.includes(id) ? tags.filter(tag => tag !== id) : [...tags, id];
}
// A name that is there already picks that tag.
function addTag(again) {
  const { naming, tags, added } = draft.value ?? {};
  if (naming == null) return;
  const name = naming.replace(/\s+/g, " ").trim();
  draft.value.naming = again && name ? "" : null;
  if (name) {
    const same = value => value.toLowerCase() === name.toLowerCase();
    const id = choices.value.find(tag => same(tag.id) || same(tag.name) || same(tag.label))?.id;
    if (!id) added.push(name);
    if (!tags.includes(id ?? name)) draft.value.tags = [...tags, id ?? name];
  }
  if (again) void focus(name ? ".new-tag input" : ".new-tag");
}
function nameTag() { draft.value.naming = ""; void focus(".new-tag input"); }
function dropName() { draft.value.naming = null; void focus(".new-tag"); }
async function apply() {
  addTag();
  const { key, tags, note, rest } = draft.value;
  const list = saved.value.map(old => coreModelKey(old.model) === key ? { ...old, tags, note } : old);
  const at = list.findIndex(entry => coreModelKey(entry.model) === key);
  if (rest) list.unshift(...list.splice(at, 1));
  if (await save(list)) close();
}
async function remove() {
  const { key } = draft.value;
  if (await save(saved.value.filter(entry => coreModelKey(entry.model) !== key))) draft.value = null;
}
</script>

<template>
  <div ref="root" class="models" :aria-busy="busy ? 'true' : undefined">
    <div class="head">
      <div><slot/></div>
      <div class="picker"><WorkerModelPicker @error="error = $event" /><AgentModelSettings v-if="!rows.length" role="worker" thinking-only /></div>
    </div>
    <div v-if="rows.length" class="list">
      <template v-for="(entry, index) in rows" :key="entry.key">
        <form v-if="draft && draft.key === entry.key" class="edit" @submit.prevent="apply" @keydown.esc.prevent="close">
          <strong>{{ nameOf(entry.model) }}</strong>
          <div class="tags" role="group" :aria-label="tr('适合的工作')">
            <button v-for="tag in choices" :key="tag.id" type="button" class="choice" :aria-pressed="draft.tags.includes(tag.id)" :title="tag.hint" :disabled="busy" @click="toggle(tag.id)">{{ tag.label }}</button>
            <button type="button" class="choice" :aria-pressed="draft.rest" :title="draft.first ? tr('要换模型，在另一个模型里选「其他工作」') : tr('不符合任何标签的工作也由它来做')" :disabled="busy || draft.first" @click="draft.rest = !draft.rest">{{ tr('其他工作') }}</button>
            <span v-if="draft.naming != null" class="new-tag"><input v-model="draft.naming" class="choice" maxlength="20" :placeholder="tr('标签名称')" :aria-label="tr('标签名称')" :disabled="busy"
              @keydown.enter="$event.isComposing || ($event.preventDefault(), addTag(true))" @keydown.esc.stop.prevent="dropName" @blur="addTag()" /></span>
            <button v-else type="button" class="choice new-tag" :disabled="busy" @click="nameTag"><Icon name="plus" :size="12"/>{{ tr('添加标签') }}</button>
          </div>
          <input v-model="draft.note" class="input" maxlength="200" :placeholder="tr('补充说明，例如：涉及数据库时优先用它')" :aria-label="tr('补充说明')" :disabled="busy" />
          <p v-if="error" class="error" role="alert">{{ error }}</p>
          <div v-if="draft.deleting" class="actions">
            <span class="ask">{{ tr('从名单移除这个模型？') }}</span>
            <button type="button" class="btn sm" :disabled="busy" @click="draft.deleting = false">{{ tr('取消') }}</button>
            <button type="button" class="btn sm danger" :disabled="busy" @click="remove">{{ tr('移除') }}</button>
          </div>
          <div v-else class="actions">
            <button type="button" class="btn sm quiet delete" :disabled="busy" @click="draft.deleting = true">{{ tr('移除') }}</button>
            <button type="button" class="btn sm" :disabled="busy" @click="close">{{ tr('取消') }}</button>
            <button type="submit" class="btn sm primary" :disabled="busy">{{ tr('保存') }}</button>
          </div>
        </form>
        <div v-else class="model" :data-model="entry.key">
          <div class="about">
            <strong><i v-if="coreExternalAgent(entry.model)" :style="{ '--mark': cliMark(coreExternalAgent(entry.model))?.color }" aria-hidden="true" />{{ nameOf(entry.model) }}</strong>
            <div v-if="!index || fits(entry)" class="fit"><span v-for="tag in tagNames(entry)" :key="tag.id" class="tag" :title="tag.hint">{{ tag.label }}</span><span v-if="!index" class="tag" :title="tr('不符合任何标签的工作也由它来做')">{{ restName }}</span><span v-if="entry.note" class="note">{{ entry.note }}</span></div>
            <div v-else class="fit none">{{ tr('你点名时才用') }}</div>
          </div>
          <UiSelect v-if="entry.levels.length" class="think" size="sm" :model-value="entry.thinking || ''" :label="tr('{0}的思考等级', nameOf(entry.model))" :disabled="busy" @update:model-value="setThinking(entry.key, $event)"
            :options="[{ value: '', label: tr('思考 · 跟随主控') }, ...entry.levels.map(level => ({ value: level, label: thinkingName(level) }))]" />
          <small v-else-if="entry.thinking">{{ thinkingName(entry.thinking) }}</small>
          <button type="button" class="icon-btn pencil" :disabled="busy" :aria-label="tr('编辑{0}', nameOf(entry.model))" :title="tr('编辑{0}', nameOf(entry.model))" @click="edit(entry, !index)"><Icon name="pencil" :size="13"/></button>
        </div>
      </template>
    </div>
    <p v-if="error && !draft" class="error" role="alert">{{ error }}</p>
  </div>
</template>

<style scoped>
.models { display:grid;gap:10px;min-width:0; }
/* The columns of the roles above and below it (SettingsDialog --pick-row). */
.head { display:grid;grid-template-columns:var(--pick-row);align-items:center;gap:14px; }
.head :slotted(h5) { margin:0;font-size:13.5px;font-weight:550; }
.head :slotted(p) { margin:4px 0 0;color:var(--fg-2);font-size:12px;line-height:1.55; }
.picker { display:grid;grid-template-columns:var(--pick-boxes);gap:8px; }
.list { min-width:0;border:1px solid var(--line);border-radius:9px;background:var(--bg); }
.list > * + * { border-top:1px solid var(--line); }
.model { display:flex;align-items:center;gap:10px;min-height:48px;padding:7px 6px 7px 12px; }
.model small { flex:none;color:var(--fg-2);font-size:12px; }
.about { flex:1;display:grid;gap:4px;min-width:0; }
.about strong { min-width:0;font-size:13px;font-weight:600;line-height:1.35;overflow:hidden;text-overflow:ellipsis;white-space:nowrap; }
.about i { display:inline-block;width:8px;height:8px;margin-right:7px;border-radius:2px;background:var(--mark, var(--fg-3)); }
.fit { display:flex;flex-wrap:wrap;align-items:center;gap:4px;min-width:0;font-size:12px;line-height:1.4; }
.fit.none { color:var(--fg-3); }
.tag { padding:0 6px;border-radius:5px;background:var(--bg-soft);color:var(--fg-2);font-size:11.5px;line-height:18px; }
.note { min-width:0;color:var(--fg-2);overflow-wrap:anywhere; }
.tag + .note { margin-left:2px; }
.edit { display:grid;gap:8px;padding:10px 12px;scroll-margin-bottom:16px; }
.edit strong { min-width:0;font-size:13px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap; }
.think { flex:none;width:148px; }
.tags { display:flex;flex-wrap:wrap;gap:6px; }
.choice { height:26px;padding:0 10px;border:1px solid var(--line);border-radius:7px;color:var(--fg-2);font-size:12.5px; }
button.new-tag { display:flex;align-items:center;gap:4px;border-style:dashed; }
.new-tag input { width:120px;background:var(--bg);color:var(--fg); }
.choice { max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap; }
button.choice:is(:not(:disabled):hover,:focus-visible) { background:var(--bg-hover);color:var(--fg); }
.choice[aria-pressed="true"] { border-color:var(--accent);background:var(--accent-soft, var(--bg-soft));color:var(--fg);font-weight:600; }
.actions { display:flex;flex-wrap:wrap;align-items:center;justify-content:flex-end;gap:6px; }
.delete, .ask { margin-right:auto; }
.ask { font-size:12.5px; }
.error { margin:0;color:var(--err);font-size:12px;overflow-wrap:anywhere; }
@media (max-width: 640px) { .think { width:112px; } }
@media (max-width: 780px) { .head { grid-template-columns:minmax(0,1fr);gap:10px; } }
</style>
