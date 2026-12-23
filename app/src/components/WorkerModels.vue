<script setup>
import { tr } from "../lib/i18n.js";
// What the ticked worker models are for (WorkerModelPicker), for every project or for one with a
// list of its own. Tags and a note tell the project lead which work each one gets. Order counts:
// the first also does the work that fits none of them, and wins when two fit equally well.
// Any other model with neither tags nor a note is used only when the user names it.
import { computed, nextTick, ref, watch } from "vue";
import Icon from "./Icon.vue";
import UiSelect from "./UiSelect.vue";
import WorkerModelPicker from "./WorkerModelPicker.vue";
import { thinkingLabels } from "../lib/agentModels.js";
import { coreCatalogModel, coreLevelsFor, coreModelKey, coreModelRef, coreSaveWorkerModels, coreWorkerModels, coreWorkerTags } from "../lib/coreDesktop.js";

const props = defineProps({ projectId: String });
const root = ref(null), busy = ref(false), error = ref("");
const saved = computed(() => coreWorkerModels(props.projectId));
const editable = computed(() => !props.projectId || saved.value.own);
const nameOf = model => coreCatalogModel(model)?.name || model.id;
const thinkingName = level => tr('思考 · {0}', tr(level === "off" ? "已关闭" : thinkingLabels[level] || level));
const tagNames = entry => coreWorkerTags.filter(tag => entry.tags.includes(tag.id));

// Every change saves the whole list. A failure leaves the last saved one on screen.
async function save(list) {
  if (busy.value) return false;
  busy.value = true;
  error.value = "";
  try { await coreSaveWorkerModels(list, props.projectId); return true; }
  catch (reason) { error.value = reason?.message || String(reason); return false; }
  finally { busy.value = false; }
}
const focus = selector => nextTick(() => {
  const target = root.value?.querySelector(selector);
  target?.focus();
  // Its buttons too, when the form opens at the bottom of the page.
  target?.closest(".edit")?.scrollIntoView({ block: "nearest" });
});
async function moveUp(key) {
  const list = [...saved.value.list], at = list.findIndex(entry => coreModelKey(entry.model) === key);
  [list[at - 1], list[at]] = [list[at], list[at - 1]];
  if (await save(list)) void focus(`[data-model='${CSS.escape(key)}'] ${at > 1 ? ".up" : ".pencil"}`);
}

// One entry is edited at a time, in the place of its row. `key` is its model.
const draft = ref(null);
const rows = computed(() => saved.value.list.map(entry => ({ ...entry, key: coreModelKey(entry.model) })));
const levels = computed(() => coreLevelsFor(coreCatalogModel(coreModelRef(draft.value?.key))));
function edit({ key, thinking, tags, note }) {
  error.value = "";
  draft.value = { key, thinking: thinking || "", tags: [...tags], note, deleting: false };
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
async function apply() {
  const { key, thinking, tags, note } = draft.value;
  if (await save(saved.value.list.map(old => coreModelKey(old.model) === key ? { model: old.model, thinking: thinking || null, tags, note } : old))) close();
}
async function remove() {
  const { key } = draft.value;
  if (await save(saved.value.list.filter(entry => coreModelKey(entry.model) !== key))) draft.value = null;
}
const leaving = ref(false);
async function follow() { if (await save(null)) { leaving.value = false; draft.value = null; void focus(".own"); } }
async function separate() { if (await save(saved.value.list)) void focus(".picker button"); }
</script>

<template>
  <div ref="root" class="models" :aria-busy="busy ? 'true' : undefined">
    <div v-if="projectId && editable" class="picker"><span>{{ tr('模型') }}</span><WorkerModelPicker :project-id="projectId" @error="error = $event" /></div>
    <template v-for="(entry, index) in rows" :key="entry.key">
      <form v-if="draft && draft.key === entry.key" class="edit" @submit.prevent="apply" @keydown.esc.prevent="close">
        <div class="pick">
          <strong>{{ nameOf(entry.model) }}</strong>
          <UiSelect class="think" size="sm" :model-value="draft.thinking" :label="tr('思考等级')" :disabled="busy || !levels.length" @update:model-value="draft.thinking = $event"
            :options="[{ value: '', label: tr('思考 · 跟随当前') }, ...levels.map(level => ({ value: level, label: thinkingName(level) }))]" />
        </div>
        <div class="tags" role="group" :aria-label="tr('适合的工作')">
          <button v-for="tag in coreWorkerTags" :key="tag.id" type="button" class="choice" :aria-pressed="draft.tags.includes(tag.id)" :title="tr(tag.when)" :disabled="busy" @click="toggle(tag.id)">{{ tr(tag.name) }}</button>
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
          <div class="name"><strong>{{ nameOf(entry.model) }}</strong><span v-if="!index" class="default" :title="tr('不符合任何标签的工作也由它来做')">{{ tr('默认') }}</span><small v-if="entry.thinking">{{ thinkingName(entry.thinking) }}</small></div>
          <div v-if="entry.tags.length || entry.note" class="fit"><span v-for="tag in tagNames(entry)" :key="tag.id" class="tag" :title="tr(tag.when)">{{ tr(tag.name) }}</span><span v-if="entry.note" class="note">{{ entry.note }}</span></div>
          <div v-else class="fit none">{{ index ? tr('仅在点名时使用') : tr('做其他派出的工作') }}</div>
        </div>
        <template v-if="editable">
          <button v-if="index" type="button" class="icon-btn up" :disabled="busy" :aria-label="tr('上移 {0}', nameOf(entry.model))" :title="index === 1 ? tr('上移，设为默认模型') : tr('上移，标签重叠时优先用前面的')" @click="moveUp(entry.key)"><Icon name="arrow-up" :size="13"/></button>
          <button v-if="!entry.tags.length && !entry.note" type="button" class="btn sm quiet pencil" :disabled="busy" :aria-label="tr('给 {0} 贴标签', nameOf(entry.model))" @click="edit(entry)">{{ tr('贴标签') }}</button>
          <button v-else type="button" class="icon-btn pencil" :disabled="busy" :aria-label="tr('编辑{0}', nameOf(entry.model))" :title="tr('编辑{0}', nameOf(entry.model))" @click="edit(entry)"><Icon name="pencil" :size="13"/></button>
        </template>
      </div>
    </template>
    <p v-if="!rows.length && !(projectId && editable)" class="empty">{{ projectId ? tr('全局名单还是空的') : tr('先在上方的「执行 agent」里选择模型') }}</p>
    <p v-if="error && !draft" class="error" role="alert">{{ error }}</p>
    <div v-if="leaving" class="actions foot">
      <span class="ask">{{ tr('改用全局名单并删除这个项目的名单？') }}</span>
      <button type="button" class="btn sm" :disabled="busy" @click="leaving = false">{{ tr('取消') }}</button>
      <button type="button" class="btn sm danger" :disabled="busy" @click="follow">{{ tr('改用全局') }}</button>
    </div>
    <div v-else-if="projectId" class="foot">
      <button v-if="editable" class="add" type="button" :disabled="busy" @click="leaving = true">{{ tr('改用全局名单') }}</button>
      <button v-else class="add own" type="button" :disabled="busy" @click="separate"><Icon name="pencil" :size="12"/>{{ tr('为这个项目单独设置') }}</button>
    </div>
  </div>
</template>

<style scoped>
.models { min-width:0;border:1px solid var(--line);border-radius:9px;background:var(--bg); }
.picker { display:grid;grid-template-columns:auto minmax(0,1fr);align-items:center;gap:10px;padding:8px 10px;font-size:12.5px;color:var(--fg-2); }
.models > * + :is(.model, .edit, .foot) { border-top:1px solid var(--line); }
.model { display:flex;align-items:center;gap:2px;min-height:48px;padding:7px 6px 7px 10px; }
.model .btn { font-size:12.5px; }
.about { flex:1;display:grid;gap:4px;min-width:0; }
.name { display:flex;align-items:baseline;gap:8px;min-width:0;font-size:13px;line-height:1.35; }
.name strong { min-width:0;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap; }
.name small { flex:none;color:var(--fg-3);font-size:11.5px; }
.default { flex:none;align-self:center;padding:0 5px;border:1px solid var(--line-strong);border-radius:5px;color:var(--fg-2);font-size:11px;line-height:16px; }
.fit { display:flex;flex-wrap:wrap;align-items:center;gap:4px;min-width:0;font-size:12px;line-height:1.4; }
.fit.none { color:var(--fg-3); }
.tag { padding:0 6px;border-radius:5px;background:var(--bg-soft);color:var(--fg-2);font-size:11.5px;line-height:18px; }
.note { min-width:0;color:var(--fg-2);overflow-wrap:anywhere; }
.tag + .note { margin-left:2px; }
.edit { display:grid;gap:8px;padding:10px;scroll-margin-bottom:16px; }
.pick { display:grid;grid-template-columns:minmax(0,1.6fr) minmax(0,1fr);align-items:center;gap:8px; }
.pick strong { min-width:0;font-size:13px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap; }
.think { width:100%; }
.tags { display:flex;flex-wrap:wrap;gap:6px; }
.choice { height:26px;padding:0 10px;border:1px solid var(--line);border-radius:7px;color:var(--fg-2);font-size:12.5px; }
.choice:is(:not(:disabled):hover,:focus-visible) { background:var(--bg-hover);color:var(--fg); }
.choice[aria-pressed="true"] { border-color:var(--accent);background:var(--accent-soft, var(--bg-soft));color:var(--fg);font-weight:600; }
.actions { display:flex;flex-wrap:wrap;align-items:center;justify-content:flex-end;gap:6px; }
.actions.foot { padding:7px 10px; }
.delete, .ask { margin-right:auto; }
.ask { font-size:12.5px; }
.foot:not(.actions) { display:flex; }
.add { flex:1;display:flex;align-items:center;gap:6px;min-width:0;min-height:38px;padding:0 10px;border-radius:0 0 8px 8px;color:var(--fg-2);font-size:12.5px; }
.add:is(:not(:disabled):hover,:focus-visible) { background:var(--bg-hover);color:var(--fg); }
.empty { margin:0;padding:10px;color:var(--fg-3);font-size:12.5px; }
.error { margin:0;padding:0 10px 8px;color:var(--err);font-size:12px;overflow-wrap:anywhere; }
.edit .error { padding:0; }
@media (max-width: 640px) { .pick { grid-template-columns:minmax(0,1fr); } }
</style>
