<script setup>
import { tr } from "../lib/i18n.js";
// Settings → 工作区与项目: the workspace folder, and per project the note the hub uses to
// pick it and whether it takes part in dispatching. Folders inside the workspace
// are registered in <workspace>/.filo/workspace.json (hub.rs) once they have a
// description; until then they are listed as 未注册, with a 注册 button. Opening this page aligns
// that file with the folders.
import { computed, onMounted, reactive, ref, watch } from "vue";
import { open } from "@tauri-apps/plugin-dialog";
import Icon from "./Icon.vue";
import { state, toast, addProjectFolder, alignWorkspace, regenerateNote, showWorkspaceProjects, forgetProjects, registerProjects, noteWorkspaceRoot } from "../lib/store.js";
import { forgetProject, readProjectContext, saveProjectContext, saveProjectNote, saveWorkspaceConfig, setProjectEnabled, workspaceConfig } from "../lib/pi.js";
import AgentModelSelect from "./AgentModelSelect.vue";
import NewProjects from "./NewProjects.vue";
import { agentModels, setProjectModel } from "../lib/agentModels.js";
import {
  core, coreAddProject, coreApplyProjects, coreChooseWorkspace, coreClearMissingProjects, coreDesktop,
  coreLoadSettings, coreModelKey, coreModelRef,
  coreProjectModelRef, coreProjectNoteBusy, coreReadProjectContext, coreRegenerateNote, coreRemoveProject, coreSaveProjectContext,
  coreSaveProjectNote, coreSaveRoleModel, coreSetProjectEnabled, coreToast,
} from "../lib/coreDesktop.js";

const config = ref(null);
const projects = ref([]);
const saving = ref(false);
const loadError = ref("");
function shortPath(p) {
  const home = coreDesktop ? core.settings.homeDir : state.home;
  return home && (p === home || p.startsWith(home + "/") || p.startsWith(home + "\\")) ? "~" + p.slice(home.length) : p;
}

async function load(force) {
  projects.value = await alignWorkspace({ force });
  config.value = await workspaceConfig();
  noteWorkspaceRoot(config.value.root);
}
onMounted(() => {
  if (coreDesktop) coreLoadSettings();
  else load(true).catch(e => { loadError.value = e?.message || String(e); });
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
// A project override only carries the model: the roles' thinking levels stay with the role settings.
const coreProjectModel = (project, role) => coreModelKey(coreProjectModelRef(project.id, role));
const coreModelBusy = reactive({});
const coreModelErrors = reactive({});
async function setCoreProjectModel(project, role, key) {
  const id = project.id;
  if (coreModelBusy[id]) return;
  coreModelBusy[id] = true;
  coreModelErrors[id] = "";
  try { await coreSaveRoleModel(role, { model:coreModelRef(key), thinking:null }, id); }
  catch (e) { coreModelErrors[id] = e?.message || String(e); }
  finally { coreModelBusy[id] = false; }
}

// Notes the app writes (lib/projectNotes.js) show up here.
if (!coreDesktop) watch(() => state.workspaceVersion, () => load(true).catch(() => {}));

/** Run a change that returns the new project list. */
async function apply(change) {
  saving.value = true;
  try {
    projects.value = await change();
    showWorkspaceProjects(projects.value);
    config.value = await workspaceConfig();
    noteWorkspaceRoot(config.value.root);
    return true;
  } catch (e) { toast(e?.message || String(e), "error"); return false; }
  finally { saving.value = false; }
}
const save = next => apply(() => saveWorkspaceConfig(next));

async function pick(defaultPath) {
  const dir = await open({ directory: true, defaultPath: defaultPath || undefined }).catch(e => { toast(String(e), "error"); return null; });
  return typeof dir === "string" ? dir : null;
}
async function chooseRoot() {
  const dir = await pick(config.value.root || state.home);
  if (dir) save({ ...config.value, root: dir });
}
async function addProject() {
  const dir = await pick(config.value.root || state.home);
  if (!dir) return;
  try { await addProjectFolder(dir); }
  catch (e) { toast(e?.message || String(e), "error"); }
}
const removeAdded = p => save({ ...config.value, added: config.value.added.filter(x => x !== p.path) });
const setIncluded = (p, on) => apply(() => setProjectEnabled(p.path, on));
const forget = async p => { if (await apply(() => forgetProject(p.path))) forgetProjects([p.path]); };
async function forgetAll() {
  const done = [];
  await apply(async () => {
    let list = projects.value;
    for (const p of missing.value) { list = await forgetProject(p.path); done.push(p.path); }
    return list;
  });
  forgetProjects(done);
}

function saveNote(p, field, value) {
  const next = field === "aliases" ? value.split(/[,，、]/).map(a => a.trim()).filter(Boolean) : value.trim();
  if (JSON.stringify(p[field]) === JSON.stringify(next)) return;
  const note = { description: p.description, aliases: p.aliases, [field]: next };
  apply(async () => {
    await saveProjectNote(p.path, note.description, note.aliases, "manual", true);
    return alignWorkspace({ force: true });
  });
}
const present = computed(() => projects.value.filter(p => !p.missing));
const missing = computed(() => projects.value.filter(p => p.missing));
const included = computed(() => present.value.filter(p => p.registered && !p.excluded).length);
const describing = p => state.describing.includes(p.path);
const roleModel = (p, role) => agentModels.projects[p.path]?.[role] || "";

// The list is a table: one line per project; a row opens to its note, aliases and models.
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
const shown = computed(() => {
  const q = query.value.trim().toLowerCase();
  if (!q) return present.value;
  return present.value.filter(p => [p.name, p.path, p.description, ...p.aliases].some(t => t?.toLowerCase().includes(q)));
});
const customModels = p => !!(roleModel(p, "lead") || roleModel(p, "worker"));

// The project map's notes (<project>/.filo/context.md, desktop/project-map.js): the lead's
// sections and 最近任务. The folder tree and commands are generated at each task start.
const maps = reactive({});
async function openMap(p) {
  const key = rowKey(p);
  if (maps[key]?.busy) return;
  const previous = maps[key];
  const editor = maps[key] = reactive({ text: "", saved: "", busy: true });
  try {
    const result = coreDesktop ? await coreReadProjectContext(p.id) : { text: await readProjectContext(p.path) };
    if (maps[key] !== editor) return;
    editor.text = editor.saved = result.text;
    editor.revision = result.revision;
  } catch (error) {
    if (maps[key] !== editor) return;
    if (previous) maps[key] = previous;
    else delete maps[key];
    (coreDesktop ? coreToast : toast)(error?.message || String(error), "error");
  } finally { editor.busy = false; }
}
function closeMap(p) {
  const key = rowKey(p);
  const editor = maps[key];
  if (coreDesktop && editor?.text !== editor?.saved) editor.hidden = true;
  else delete maps[key];
}
async function saveMap(p) {
  const m = maps[rowKey(p)];
  if (!m || m.busy) return;
  m.busy = true;
  m.error = "";
  try {
    if (coreDesktop) {
      const saved = await coreSaveProjectContext(p.id, m.text, m.revision);
      m.text = saved.text;
      m.revision = saved.revision;
    } else await saveProjectContext(p.path, m.text);
    m.saved = m.text;
    (coreDesktop ? coreToast : toast)(tr('项目地图已保存'));
  } catch (e) {
    m.error = tr(e?.message || String(e));
    if (!coreDesktop) toast(m.error, "error");
  } finally { m.busy = false; }
}
</script>

<template>
  <div class="workspace">
    <template v-if="coreDesktop">
      <div class="root">
        <Icon name="folder" :size="15"/><span class="root-label">{{ tr('工作区目录') }}</span>
        <span class="path selectable" :class="{ unset: !core.settings.workspaceRoot }" :title="core.settings.workspaceRoot">{{ shortPath(core.settings.workspaceRoot) || tr('未设置') }}</span>
        <span v-if="core.settings.workspaceRoot && !core.settings.workspaceAvailable" class="error">{{ tr('目录不可用') }}</span>
        <button class="btn" type="button" :disabled="workspaceBusy" @click="workspaceChange(coreChooseWorkspace)">{{ core.settings.workspaceRoot ? tr('更改') : tr('选择目录') }}</button>
      </div>
      <div class="root"><Icon name="hub" :size="15"/><span class="root-label">{{ tr('中控目录') }}</span><span class="path selectable" :title="core.settings.hubDir">{{ core.settings.hubDir || tr('未设置') }}</span></div>
      <div class="root"><Icon name="chat" :size="15"/><span class="root-label">{{ tr('对话目录') }}</span><span class="path selectable" :title="core.settings.chatDir">{{ core.settings.chatDir || tr('未设置') }}</span></div>
      <p v-if="loadError" class="error" role="alert">{{ loadError }}</p>
      <div class="list-head">
        <span>{{ tr('项目') }} {{ coreIncluded }}<template v-if="coreIncluded !== corePresent.length"> / {{ corePresent.length }}</template></span>
        <label v-if="corePresent.length >= FILTER_FROM || query" class="filter"><Icon name="search" :size="13"/><input v-model="query" type="search" :placeholder="tr('筛选项目')" :aria-label="tr('筛选项目')"/></label>
        <button class="btn" type="button" :disabled="workspaceBusy" @click="workspaceChange(coreAddProject)"><Icon name="folder-plus" :size="14"/>{{ core.workspaceAction?.command === 'preview_project_pick' ? tr('正在读取…') : tr('添加项目') }}</button>
      </div>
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
            <input class="check" type="checkbox" :checked="coreProjectEnabled(project)" :disabled="workspaceBusy" :aria-label="tr('{0} 参与派活', project.name)" :title="coreProjectEnabled(project) ? tr('参与派活') : tr('不参与派活')" @click.stop @change="setCoreIncluded(project, $event)" />
            <span class="name" :title="project.cwd"><span class="project-label"><strong>{{ project.name }}</strong><span v-if="project.added" class="tag">{{ tr('外部') }}</span></span><span class="path selectable">{{ shortPath(project.cwd) }}</span></span>
            <span class="desc" :class="{ placeholder: !coreProjectSummary(project) }" :title="coreProjectSummary(project)">{{ coreProjectNoteBusy(project.id) ? tr('正在生成…') : coreProjectSummary(project) || tr('暂无说明') }}</span>
            <button class="btn sm quiet" type="button" :disabled="workspaceBusy" :aria-label="project.added ? tr('从列表移除 {0}', project.name) : tr('取消登记 {0}', project.name)" @click.stop="removeCoreProject(project)">{{ project.added ? tr('从列表移除') : tr('取消登记') }}</button>
            <button class="icon-btn chev-btn" type="button" :aria-expanded="isOpen(project)" :aria-label="tr('{0} 的详情', project.name)" @click.stop="toggleRow(project)"><Icon class="chev" name="chevron" :size="12"/></button>
          </div>
          <div v-if="isOpen(project)" class="detail" :aria-busy="coreModelBusy[project.id] ? 'true' : undefined">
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
            <div class="field-row"><span>{{ tr('模型') }}</span>
              <div class="models">
                <label><span>{{ tr('项目主控') }}</span><AgentModelSelect :model-value="coreProjectModel(project, 'lead')" :fallback="tr('默认')" :label="tr('{0} 的项目主控模型', project.name)" :disabled="coreModelBusy[project.id]" @update:model-value="setCoreProjectModel(project, 'lead', $event)" /></label>
                <label><span>{{ tr('执行 agent') }}</span><AgentModelSelect :model-value="coreProjectModel(project, 'worker')" :fallback="tr('默认')" :label="tr('{0} 的执行 agent 模型', project.name)" :disabled="coreModelBusy[project.id]" @update:model-value="setCoreProjectModel(project, 'worker', $event)" /></label>
              </div>
            </div>
            <p v-if="coreModelErrors[project.id]" class="error" role="alert">{{ coreModelErrors[project.id] }}</p>
            <div class="field-row"><span>{{ tr('项目地图') }}</span>
              <div v-if="maps[project.id] && !maps[project.id].hidden" class="map">
                <textarea v-model="maps[project.id].text" rows="10" spellcheck="false" :disabled="maps[project.id].busy" :aria-label="tr('{0} 的项目地图', project.name)"
                  :placeholder="maps[project.id].busy ? tr('正在读取…') : tr('还没有内容。项目主控完成任务后会写入目录说明、约定和最近任务，也可以在这里手动写。')"></textarea>
                <p v-if="maps[project.id].error" class="error" role="alert">{{ maps[project.id].error }}</p>
                <div class="map-actions">
                  <button class="btn primary" type="button" :disabled="maps[project.id].busy || maps[project.id].text === maps[project.id].saved" @click="saveMap(project)">{{ tr('保存') }}</button>
                  <button class="btn" type="button" :disabled="maps[project.id].busy" @click="closeMap(project)">{{ tr('收起') }}</button>
                  <button v-if="maps[project.id].error" class="btn" type="button" @click="openMap(project)">{{ tr('放弃修改并重新读取') }}</button>
                  <span class="map-path">.filo/context.md</span>
                </div>
              </div>
              <div v-else><button class="btn" type="button" @click="maps[project.id] ? maps[project.id].hidden = false : openMap(project)">{{ tr('查看与编辑') }}</button></div>
            </div>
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
    </template>
    <p v-if="!coreDesktop && loadError" class="error" role="alert">{{ loadError }}</p>
    <template v-else-if="!coreDesktop && config">
      <div class="root">
        <Icon name="folder" :size="15"/>
        <span class="path selectable" :class="{ unset: !config.root }">{{ config.root ? shortPath(config.root) : tr('未设置') }}</span>
        <button class="btn" type="button" :disabled="saving" @click="chooseRoot">{{ config.root ? tr('更改') : tr('选择目录') }}</button>
      </div>

      <div class="list-head">
        <span>{{ tr('项目') }} {{ included }}<template v-if="included !== present.length"> / {{ present.length }}</template></span>
        <label v-if="present.length >= FILTER_FROM" class="filter"><Icon name="search" :size="13"/><input v-model="query" type="search" :placeholder="tr('筛选项目')" :aria-label="tr('筛选项目')"/></label>
        <button class="btn" type="button" :disabled="saving" @click="addProject"><Icon name="folder-plus" :size="14"/>{{ tr('添加项目') }}</button>
      </div>
      <NewProjects class="registration" />
      <p v-if="!present.length" class="empty">{{ config.root ? tr('这个目录下还没有文件夹，可以手动添加项目。') : tr('选择工作区目录，或手动添加项目。') }}</p>

      <section v-if="missing.length" class="missing" role="status">
        <div class="missing-head">
          <span>{{ missing.length }} {{ tr('个已登记的项目找不到文件夹') }}</span>
          <button v-if="missing.length > 1" class="btn" type="button" :disabled="saving" @click="forgetAll">{{ tr('全部清理') }}</button>
        </div>
        <ul>
          <li v-for="p in missing" :key="p.path">
            <strong>{{ p.name }}</strong>
            <span class="path selectable" :title="p.path">{{ shortPath(p.path) }}</span>
            <button class="btn" type="button" :disabled="saving" :aria-label="tr('清理 {0} 的登记', p.name)" @click="forget(p)">{{ tr('清理') }}</button>
          </li>
        </ul>
      </section>

      <div v-if="present.length" class="table" role="list" :aria-label="tr('项目')">
        <div class="thead" aria-hidden="true"><span>{{ tr('分派') }}</span><span>{{ tr('项目') }}</span><span>{{ tr('说明') }}</span><span></span><span></span></div>
        <p v-if="!shown.length" class="no-match">{{ tr('没有匹配的项目') }}</p>
        <div v-for="p in shown" :key="p.path" class="item" :class="{ off: p.excluded, open: isOpen(p) }" role="listitem">
          <div class="row" @click="toggleRow(p)">
            <input class="check" type="checkbox" :checked="p.registered && !p.excluded" :disabled="saving || !p.registered" :aria-label="tr('{0} 参与分派', p.name)" :title="!p.registered ? tr('注册后才能参与分派') : p.excluded ? tr('不参与分派') : tr('参与分派')"
              @click.stop @change="setIncluded(p, $event.target.checked)" />
            <span class="name" :title="p.path"><strong>{{ p.name }}</strong><span v-if="p.added" class="tag">{{ tr('外部') }}</span></span>
            <span class="desc" :class="{ placeholder: !p.description }" :title="p.description || ''">{{ describing(p) ? tr('正在生成…') : p.description || p.summary || tr('暂无说明') }}</span>
            <span class="status">
              <button v-if="!p.registered" class="btn primary sm" type="button" :disabled="describing(p)" @click.stop="registerProjects([p.path])">{{ describing(p) ? tr('正在注册…') : tr('注册') }}</button>
              <span v-else-if="customModels(p)" class="tag" :title="tr('为这个项目单独设置了模型')">{{ tr('自定模型') }}</span>
            </span>
            <button class="icon-btn chev-btn" type="button" :aria-expanded="isOpen(p)" :aria-label="tr('{0} 的详情', p.name)" @click.stop="toggleRow(p)"><Icon class="chev" name="chevron" :size="12"/></button>
          </div>
          <div v-if="isOpen(p)" class="detail">
            <div class="meta"><span class="path selectable" :title="p.path">{{ shortPath(p.path) }}</span>
              <span v-if="p.source === 'generated' && p.description" class="tag">{{ tr('自动生成') }}</span>
              <span class="meta-actions">
                <button v-if="p.registered" class="btn sm" type="button" :disabled="describing(p)" @click="regenerateNote(p)"><Icon name="refresh" :size="12" :class="{ spin: describing(p) }"/>{{ tr('重新生成说明') }}</button>
                <button v-if="p.added" class="btn sm quiet" type="button" :disabled="saving" @click="removeAdded(p)">{{ tr('从列表移除') }}</button>
              </span></div>
            <label class="field-row"><span>{{ tr('说明') }}</span>
              <textarea :value="p.description" rows="2" :placeholder="describing(p) ? tr('正在生成…') : p.summary || tr('说明')" maxlength="500" :aria-label="tr('{0} 的说明', p.name)" @change="saveNote(p, 'description', $event.target.value)"></textarea></label>
            <label class="field-row"><span>{{ tr('别名') }}</span>
              <input :value="p.aliases.join('，')" :placeholder="tr('用逗号分隔')" :aria-label="tr('{0} 的别名', p.name)" @change="saveNote(p, 'aliases', $event.target.value)" /></label>
            <div class="field-row"><span>{{ tr('模型') }}</span>
              <div class="models">
                <label><span>{{ tr('项目主控') }}</span><AgentModelSelect :model-value="roleModel(p, 'lead')" :fallback="tr('默认')" :label="tr('{0} 的项目主控模型', p.name)" @update:model-value="setProjectModel(p.path, 'lead', $event)" /></label>
                <label><span>{{ tr('执行 agent') }}</span><AgentModelSelect :model-value="roleModel(p, 'worker')" :fallback="tr('默认')" :label="tr('{0} 的执行 agent 模型', p.name)" @update:model-value="setProjectModel(p.path, 'worker', $event)" /></label>
              </div>
            </div>
            <div class="field-row"><span>{{ tr('项目地图') }}</span>
              <div v-if="maps[p.path]" class="map">
                <textarea v-model="maps[p.path].text" rows="10" spellcheck="false" :disabled="maps[p.path].busy" :aria-label="tr('{0} 的项目地图', p.name)"
                  :placeholder="maps[p.path].busy ? tr('正在读取…') : tr('还没有内容。项目主控完成任务后会写入目录说明、约定和最近任务，也可以在这里手动写。')"></textarea>
                <div class="map-actions">
                  <button class="btn primary" type="button" :disabled="maps[p.path].busy || maps[p.path].text === maps[p.path].saved" @click="saveMap(p)">{{ tr('保存') }}</button>
                  <button class="btn" type="button" @click="closeMap(p)">{{ tr('收起') }}</button>
                  <span class="map-path">.filo/context.md</span>
                </div>
              </div>
              <div v-else><button class="btn" type="button" @click="openMap(p)">{{ tr('查看与编辑') }}</button></div>
            </div>
          </div>
        </div>
      </div>
    </template>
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
.core-project-row { min-height:48px; }
.core-project-row .name { display:grid;grid-template-columns:minmax(0,1fr);gap:2px; }
.project-label { display:flex;align-items:center;gap:6px;min-width:0; }
.core-project-row .path { display:block;font-size:11.5px; }
.btn { display:inline-flex;align-items:center;gap:5px;height:26px;font-size:12px; }
.list-head { display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:12.5px;color:var(--fg-2); }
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
.check:checked::after { content:"";position:absolute;left:4.5px;top:1.5px;width:4px;height:8px;border:solid var(--bg-elev);border-width:0 1.8px 1.8px 0;transform:rotate(45deg); }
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
.detail { display:grid;gap:8px;padding:8px 12px 12px 48px;background:var(--bg-soft);border-top:1px solid var(--line); }
.meta { display:flex;align-items:center;gap:8px;min-width:0;min-height:24px; }
.meta-actions { display:flex;gap:6px;margin-left:auto;flex:none; }
.field-row { display:grid;grid-template-columns:56px minmax(0,1fr);align-items:start;gap:8px;font-size:12px;color:var(--fg-2); }
.field-row > span { padding-top:6px; }
.field-row textarea, .field-row input { min-width:0;width:100%;box-sizing:border-box;padding:5px 8px;border:1px solid var(--line);border-radius:7px;background:var(--bg-elev);color:var(--fg);font:inherit;font-size:12.5px;line-height:1.5;resize:vertical;user-select:text; }
.field-row textarea:focus, .field-row input:focus { outline:0;border-color:var(--focus-line); }
.models { display:grid;grid-template-columns:1fr 1fr;gap:6px; }
.models label { display:flex;align-items:center;gap:6px;min-width:0;font-size:12px;color:var(--fg-2); }
.models label span { flex:none; }
.map { display:grid;gap:6px;min-width:0; }
.map textarea { font:12px/1.55 var(--mono); }
.map-actions { display:flex;align-items:center;gap:6px;flex-wrap:wrap; }
.map-path { margin-left:auto;font:11px var(--mono);color:var(--fg-3); }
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
  .models { grid-template-columns:auto minmax(0,1fr); }
  .models label { display:contents; }
  .models label > span { align-self:center; }
  .detail { padding-left:12px; }
}
</style>
