<script setup>
import { tr } from "../lib/i18n.js";
// Settings → 工作区与项目: the workspace folder, and per project the note the hub uses to
// pick it and whether it takes part in dispatching. Folders inside the workspace
// are registered in <workspace>/.filo/workspace.json (hub.rs) once they have a
// description; until then they are listed as 未注册, with a 注册 button. Opening this page aligns
// that file with the folders.
import { computed, onMounted, reactive, ref } from "vue";
import { open } from "@tauri-apps/plugin-dialog";
import Icon from "./Icon.vue";
import NewProjects from "./NewProjects.vue";
import {
  core, coreAddProject, coreApplyProjects, coreChooseWorkspace, coreClearMissingProjects, coreLoadSettings,
  coreProjectNoteBusy, coreRegenerateNote, coreRemoveProject, coreSaveProjectNote, coreSetProjectEnabled, coreToast,
} from "../lib/coreDesktop.js";

const projects = ref([]);
const saving = ref(false);
const loadError = ref("");
function shortPath(p) {
  const home = core.settings.homeDir;
  return home && (p === home || p.startsWith(home + "/") || p.startsWith(home + "\\")) ? "~" + p.slice(home.length) : p;
}

onMounted(() => {
  coreLoadSettings();
});

const workspaceBusy = computed(() => saving.value || !!core.workspaceAction);
const corePresent = computed(() => core.settings.projects.filter(project => !project.missing));
const coreIncluded = computed(() => corePresent.value.filter(project => project.enabled !== false).length);
const coreMissing = computed(() => core.settings.projects.filter(project => project.missing));
const ignored = computed(() => core.settings.pendingProjects.filter(project => project.ignored));
async function workspaceChange(change) {
  if (workspaceBusy.value) return;
  saving.value = true;
  loadError.value = "";
  try { await change(); }
  catch (error) { loadError.value = error?.message || String(error); }
  finally { saving.value = false; }
}
const clearMissing = projects => workspaceChange(() => coreClearMissingProjects(projects.map(p => p.id)));
const removeCoreProject = project => workspaceChange(() => coreRemoveProject(project.id));

// Keep an editor's value across discovery polls and automatic generation. Save only the changed
// field, so a slow description save cannot restore an earlier list of aliases or vice versa.
const notes = reactive({});
function editNote(project, field, text) {
  const draft = notes[project.id] ??= {};
  draft[field] = { text };
}
function noteText(project, field) {
  return notes[project.id]?.[field]?.text ?? (field === "aliases" ? project.aliases.join("，") : project.description);
}
async function saveCoreNote(project, field) {
  const draft = notes[project.id]?.[field];
  if (!draft || draft.busy) return;
  const value = field === "aliases" ? draft.text.split(/[,，、]/).map(s => s.trim()).filter(Boolean) : draft.text.trim();
  draft.busy = true;
  draft.error = "";
  try {
    await coreSaveProjectNote(project.id, { [field]: value });
    if (notes[project.id][field] === draft) delete notes[project.id][field];
  } catch (error) {
    draft.error = error?.message || String(error);
    coreToast(draft.error, "error");
  } finally { draft.busy = false; }
}
const noteFields = ["description", "aliases"];
const failedFields = project => noteFields.filter(field => notes[project.id]?.[field]?.error);

const coreProjectEnabled = project => project.enabled !== false;
async function setCoreIncluded(project, event) {
  const enabled = event.target.checked;
  if (workspaceBusy.value) {
    event.target.checked = coreProjectEnabled(project);
    return;
  }
  saving.value = true; loadError.value = "";
  try { await coreSetProjectEnabled(project.id, enabled); }
  catch (e) {
    event.target.checked = coreProjectEnabled(project);
    loadError.value = e?.message || String(e);
  } finally { saving.value = false; }
}
const coreProjectSummary = project => [
  project.description,
  project.aliases?.length ? `${tr('别名')}：${project.aliases.join("，")}` : "",
].filter(Boolean).join(" · ");
const coreProjectMatches = project => {
  const q = query.value.trim().toLowerCase();
  return !q || [project.name, project.cwd, project.description, ...(project.aliases || [])]
    .some(text => text?.toLowerCase().includes(q));
};
const coreShownProjects = computed(() => corePresent.value.filter(coreProjectMatches));




const missing = computed(() => projects.value.filter(p => p.missing));

// The list is a table: one line per project; a row opens to its note and aliases.
const openRows = ref(new Set());
const rowKey = p => p.path ?? p.id;
const isOpen = p => openRows.value.has(rowKey(p));
function toggleRow(p) {
  const next = new Set(openRows.value);
  if (!next.delete(rowKey(p))) next.add(rowKey(p));
  openRows.value = next;
}
const query = ref("");
const FILTER_FROM = 7; // the filter shows once the list is long enough to need it

</script>

<template>
  <div class="workspace">
      <div class="root">
        <Icon name="folder" :size="15"/><span class="root-label">{{ tr('工作区目录') }}</span>
        <span class="path selectable" :class="{ unset: !core.settings.workspaceRoot }" :title="core.settings.workspaceRoot">{{ shortPath(core.settings.workspaceRoot) || tr('未设置') }}</span>
        <span v-if="core.settings.workspaceRoot && !core.settings.workspaceAvailable" class="error">{{ tr('目录不可用') }}</span>
        <button class="btn" type="button" :disabled="workspaceBusy" @click="workspaceChange(coreChooseWorkspace)">{{ core.settings.workspaceRoot ? tr('更改') : tr('选择目录') }}</button>
      </div>
      <p v-if="loadError" class="error" role="alert">{{ loadError }}</p>
      <div class="list-head">
        <span>{{ tr('项目') }} {{ coreIncluded }}<template v-if="coreIncluded !== corePresent.length"> / {{ corePresent.length }}</template></span>
        <label v-if="corePresent.length >= FILTER_FROM || query" class="filter"><Icon name="search" :size="13"/><input v-model="query" type="search" :placeholder="tr('筛选项目')" :aria-label="tr('筛选项目')"/></label>
        <button class="btn" type="button" :disabled="workspaceBusy" @click="workspaceChange(coreAddProject)"><Icon name="folder-plus" :size="14"/>{{ core.workspaceAction?.command === 'preview_project_pick' ? tr('正在读取…') : tr('添加项目') }}</button>
      </div>
      <p v-if="corePresent.length" class="hint">{{ tr('取消勾选即停用项目：不再接收派活，也不能发消息，已有对话仍可查看。') }}</p>
      <NewProjects class="registration" expanded />
      <section v-if="coreMissing.length" class="missing" role="status">
        <div class="missing-head">
          <span>{{ coreMissing.length }} {{ tr('个已登记的项目找不到文件夹') }}</span>
          <button v-if="coreMissing.length > 1" class="btn" type="button" :disabled="workspaceBusy" @click="clearMissing(coreMissing)">{{ tr('全部清理') }}</button>
        </div>
        <ul>
          <li v-for="project in coreMissing" :key="project.id">
            <strong>{{ project.name }}</strong>
            <span class="path selectable" :title="project.cwd">{{ shortPath(project.cwd) }}</span>
            <button class="btn" type="button" :disabled="workspaceBusy" :aria-label="tr('清理 {0} 的登记', project.name)" @click="clearMissing([project])">{{ tr('清理') }}</button>
          </li>
        </ul>
      </section>
      <p v-if="!core.settings.projects.length && !core.settings.pendingProjects.length" class="empty">{{ core.settings.workspaceRoot ? tr('这个目录下还没有文件夹，可以手动添加项目。') : tr('选择工作区目录，或手动添加项目。') }}</p>
      <div v-if="corePresent.length" class="table core-table" role="list" :aria-label="tr('项目')">
        <div v-for="project in coreShownProjects" :key="project.id" class="item" :class="{ off: !coreProjectEnabled(project), open: isOpen(project) }" role="listitem">
          <div class="row core-project-row" @click="toggleRow(project)">
            <input class="check" type="checkbox" :checked="coreProjectEnabled(project)" :disabled="workspaceBusy" :aria-label="tr('启用 {0}', project.name)" :title="coreProjectEnabled(project) ? tr('停用项目') : tr('启用项目')" @click.stop @change="setCoreIncluded(project, $event)" />
            <span class="name" :title="project.cwd"><span class="project-label"><strong>{{ project.name }}</strong><span v-if="project.added" class="tag">{{ tr('外部') }}</span><span v-if="!coreProjectEnabled(project)" class="tag">{{ tr('已停用') }}</span></span><span class="path selectable">{{ shortPath(project.cwd) }}</span></span>
            <span class="desc" :class="{ placeholder: !coreProjectSummary(project) }" :title="coreProjectSummary(project)">{{ coreProjectNoteBusy(project.id) ? tr('正在生成…') : coreProjectSummary(project) || tr('暂无说明') }}</span>
            <button class="btn sm quiet" type="button" :disabled="workspaceBusy" :aria-label="project.added ? tr('从列表移除 {0}', project.name) : tr('取消登记 {0}', project.name)" @click.stop="removeCoreProject(project)">{{ project.added ? tr('从列表移除') : tr('取消登记') }}</button>
            <button class="icon-btn chev-btn" type="button" :aria-expanded="isOpen(project)" :aria-label="tr('{0} 的详情', project.name)" @click.stop="toggleRow(project)"><Icon class="chev" name="chevron" :size="12"/></button>
          </div>
          <div v-if="isOpen(project)" class="detail">
            <div class="meta">
              <span v-if="project.source === 'generated' && project.description" class="tag">{{ tr('自动生成') }}</span>
              <span class="meta-actions">
                <button class="btn sm" type="button" :disabled="coreProjectNoteBusy(project.id) || !core.settings.modelReady || !!failedFields(project).length" @click="coreRegenerateNote(project)"><Icon name="refresh" :size="12" :class="{ spin: coreProjectNoteBusy(project.id) }"/>{{ tr('重新生成说明') }}</button>
              </span>
            </div>
            <label class="field-row"><span>{{ tr('说明') }}</span>
              <textarea :value="noteText(project, 'description')" rows="2" maxlength="500" :placeholder="tr('说明')" :aria-label="tr('{0} 的说明', project.name)" @input="editNote(project, 'description', $event.target.value)" @change="saveCoreNote(project, 'description')"></textarea>
            </label>
            <label class="field-row"><span>{{ tr('别名') }}</span>
              <input :value="noteText(project, 'aliases')" :placeholder="tr('用逗号分隔')" :aria-label="tr('{0} 的别名', project.name)" @input="editNote(project, 'aliases', $event.target.value)" @change="saveCoreNote(project, 'aliases')" />
            </label>
            <p v-for="field in failedFields(project)" :key="field" class="error" role="alert">
              {{ field === 'aliases' ? tr('别名') : tr('说明') }} · {{ notes[project.id][field].error }}
              <button class="btn sm" type="button" @click="saveCoreNote(project, field)">{{ tr('重试') }}</button>
            </p>
          </div>
        </div>
        <p v-if="query.trim() && !coreShownProjects.length" class="no-match">{{ tr('没有匹配的项目') }}</p>
      </div>
      <details v-if="ignored.length" class="ignored">
        <summary>{{ tr('已忽略') }} · {{ ignored.length }}</summary>
        <div v-for="p in ignored" :key="p.cwd" class="meta">
          <span class="path selectable" :title="p.cwd">{{ p.name }}</span>
          <button class="btn sm" type="button" :disabled="workspaceBusy" :aria-label="tr('注册 {0}', p.name)" @click="workspaceChange(() => coreApplyProjects([p.cwd], 'register'))">{{ tr('注册') }}</button>
        </div>
      </details>
  </div>
</template>

<style scoped>
.workspace { display:flex;flex-direction:column;gap:12px;min-width:0; }
.root { display:flex;align-items:center;gap:8px;padding:9px 10px;border:1px solid var(--line);border-radius:9px;color:var(--fg-2); }
.path { min-width:0;flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12.5px;color:var(--fg-2); }
.root .path { color:var(--fg); }
.root-label { flex:none;color:var(--fg-2);font-size:12.5px; }
.path.unset { color:var(--fg-3); }
.ignored { font-size:12.5px;color:var(--fg-2); }
.ignored summary { cursor:pointer; }
.ignored .meta { padding:5px 0 0 12px; }
.table.core-table { --cols:28px minmax(110px,1fr) minmax(0,2.2fr) auto 26px; }
.row.core-project-row { min-height:48px;padding-block:6px; }
.core-project-row .name { display:grid;grid-template-columns:minmax(0,1fr);gap:2px; }
.project-label { display:flex;align-items:center;gap:6px;min-width:0; }
.core-project-row .path { display:block;font-size:11.5px; }
.btn { display:inline-flex;align-items:center;gap:5px;height:26px;font-size:12px; }
.list-head { display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:12.5px;color:var(--fg-2); }
.hint { margin:-6px 0 0;color:var(--fg-3);font-size:12px;line-height:1.55; }
.empty, .error { font-size:12px;color:var(--fg-2);margin:0; }
.error { color:var(--err); }
/* Project table: five columns shared by the header and every row. */
.table { --cols:28px minmax(110px,1fr) minmax(0,2.2fr) 72px 26px; border:1px solid var(--line);border-radius:10px;overflow:hidden;background:var(--bg); }
.thead, .row { display:grid;grid-template-columns:var(--cols);align-items:center;gap:10px;padding:0 10px; }
.thead { height:30px;border-bottom:1px solid var(--line);font-size:11.5px;color:var(--fg-3); }
.thead span:first-child { justify-self:center; }
.item + .item { border-top:1px solid var(--line); }
.row { min-height:40px;cursor:default;font-size:13px; }
/* Dispatch checkbox: a rounded square in the soft ink switches use, centred in its column. */
.check { appearance:none;-webkit-appearance:none;position:relative;justify-self:center;width:16px;height:16px;margin:0;border:1.5px solid var(--line-strong);border-radius:5px;background:var(--bg-elev);
  transition:background-color .15s, border-color .15s; }
.check:hover:not(:disabled) { border-color:color-mix(in srgb, var(--fg) 40%, transparent); }
.check:checked { border-color:var(--switch-on);background:var(--switch-on); }
/* Turned, the mark hangs below its box by a third of its width, so `top` lifts it to the middle. */
.check:checked::after { content:"";position:absolute;left:4px;top:.25px;box-sizing:border-box;width:5px;height:9px;border:solid var(--bg-elev);border-width:0 1.75px 1.75px 0;transform:rotate(45deg); }
.check:disabled { opacity:.45; }
.check:focus-visible { outline:2px solid var(--focus-ring);outline-offset:2px; }
.row:hover { background:var(--bg-hover); }
.item.open > .row { background:var(--bg-soft); }
.name { display:flex;align-items:center;gap:6px;min-width:0; }
.name strong { overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:600; }
.desc { min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12.5px;color:var(--fg-2); }
.desc.placeholder { color:var(--fg-3); }
.status { display:flex;justify-content:flex-end; }
.btn.sm { height:24px;padding:0 9px;font-size:11.5px; }
.chev-btn { width:24px;height:24px; }
.chev { color:var(--fg-3);transition:transform .15s; }
.item.open .chev { transform:rotate(90deg); }
.item.off .name, .item.off .desc { opacity:.5; }
.detail .tag { padding:0;background:none; }
.detail { display:grid;gap:8px;padding:8px 12px 12px 48px;background:var(--bg-soft);border-top:1px solid var(--line); }
.meta { display:flex;align-items:center;gap:8px;min-width:0;min-height:24px; }
.meta-actions { display:flex;gap:6px;margin-left:auto;flex:none; }
.field-row { display:grid;grid-template-columns:56px minmax(0,1fr);align-items:start;gap:8px;font-size:12px;color:var(--fg-2); }
.field-row > span { padding-top:6px; }
.field-row textarea, .field-row input { min-width:0;width:100%;box-sizing:border-box;padding:5px 8px;border:1px solid var(--line);border-radius:7px;background:var(--bg-elev);color:var(--fg);font:inherit;font-size:12.5px;line-height:1.5;resize:vertical;user-select:text; }
.field-row textarea:focus, .field-row input:focus { outline:0;border-color:var(--focus-line); }
.btn.quiet:hover { color:var(--err); }
.no-match { margin:0;padding:12px;font-size:12px;color:var(--fg-3); }
.filter { display:flex;align-items:center;gap:6px;margin-left:auto;margin-right:8px;padding:0 8px;height:26px;border:1px solid var(--line);border-radius:7px;background:var(--bg-elev);color:var(--fg-3); }
.filter input { width:140px;border:0;outline:0;background:transparent;font:inherit;font-size:12px;color:var(--fg);user-select:text; }
.filter:focus-within { border-color:var(--focus-line); }
.tag { flex:none;padding:0 6px;border-radius:5px;background:var(--bg-soft);color:var(--fg-3);font-size:11px;line-height:18px; }
.spin { animation:spin 1s linear infinite; }
@keyframes spin { to { transform:rotate(360deg); } }
@media (prefers-reduced-motion: reduce) { .spin { animation:none; } }
.missing { padding:9px 10px;border:1px solid color-mix(in srgb, var(--warn) 45%, var(--line));border-radius:9px;background:color-mix(in srgb, var(--warn) 7%, transparent);font-size:12.5px; }
.missing-head { display:flex;align-items:center;justify-content:space-between;gap:8px;color:var(--fg); }
.missing ul { list-style:none;margin:6px 0 0;padding:0;display:flex;flex-direction:column;gap:4px; }
.missing li { display:flex;align-items:center;gap:8px;min-width:0; }
.missing li strong { flex:none;font-weight:600; }
@media (max-width: 640px) {
  .list-head { flex-wrap:wrap; }
  .table { --cols:28px minmax(0,1fr) 72px 26px; }
  .table.core-table { --cols:28px minmax(0,1fr) auto 26px; }
  .thead span:nth-child(3), .row .desc { display:none; }
  .detail { padding-left:12px; }
}
</style>
