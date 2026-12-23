<script setup>
import { tr } from "../lib/i18n.js";
// A card the hub (中控) waits on: confirm which project gets a requirement,
// create a new project, or add to a requirement that is already handed out.
import { computed, nextTick, onMounted, ref } from "vue";
import Icon from "./Icon.vue";
import UiSelect from "./UiSelect.vue";
import SkillPicker from "./SkillPicker.vue";
import { state, answerHubCard, createHubProject, capabilitiesFor, loadHubCapabilities } from "../lib/store.js";
import { preferences, choices } from "../lib/preferences.js";
import { dispatch } from "../lib/dispatch.js";
import { catalogFor, loadCapabilities } from "../lib/coreCapabilities.js";
import { core, coreActiveDraftRequests, coreConfirmRequirement, coreDesktop, coreDismissRequirement, coreHubSource } from "../lib/coreDesktop.js";

const props = defineProps({ card: Object });
const c = computed(() => props.card);
const kind = computed(() => c.value.piDesktopHub);
const isNew = computed(() => kind.value === "new_project");
const isFollow = computed(() => kind.value === "follow_up");
const project = ref(coreDesktop ? c.value.project?.id || c.value.project?.path || "" : c.value.project?.path || "");
const requirement = ref(c.value.requirement || c.value.message || "");
const workerLimit = ref(coreDesktop ? core.settings.workerLimit : preferences.workerLimit);
const name = ref(c.value.name || "");
const description = ref(c.value.description || "");
const submitting = ref(false);
const busy = computed(() => submitting.value || (coreDesktop && core.pendingRequirementRequests.has(String(c.value.coreRequest?.id))));
const error = ref("");
const primary = ref(null);
const source = computed(() => coreDesktop ? coreHubSource(c.value.coreRequest) : "");
onMounted(() => nextTick(() => { if (!source.value) primary.value?.focus(); }));

// Skills and MCP servers the user named for the project lead; editable before the card goes out.
const skills = ref([...(c.value.skills || [])]);
const mcp = ref([...(c.value.mcp || [])]);
onMounted(() => { if (coreDesktop) loadCapabilities(); else loadHubCapabilities(); });
const leadPath = computed(() => isNew.value ? null : isFollow.value ? target.value?.project?.path || null : project.value || null);
const available = computed(() => coreDesktop ? catalogFor(isNew.value ? null : attachmentProject.value) : capabilitiesFor(leadPath.value));
const pinItems = computed(() => [
  ...skills.value.map(name => ({ kind: "skill", name, known: available.value.skills.some(s => s.name === name) })),
  ...mcp.value.map(name => ({ kind: "mcp", name, known: available.value.mcp.some(s => s.name === name && s.enabled !== false) })),
]);
const pickable = computed(() => [
  ...available.value.skills.map(s => ({ kind: "skill", name: s.name, description: s.description || "" })),
  ...available.value.mcp.filter(s => s.enabled !== false).map(s => ({ kind: "mcp", name: s.name, description: s.description || "" })),
]);
const pinList = kind => kind === "skill" ? skills.value : mcp.value;
const unpin = p => { const list = pinList(p.kind); list.splice(list.indexOf(p.name), 1); };
function togglePin(item) {
  const list = pinList(item.kind);
  if (list.includes(item.name)) unpin(item); else list.push(item.name);
}
const pins = () => ({ skills: [...skills.value], mcp: [...mcp.value] });

const files = computed(() => c.value.files || []);
const target = computed(() => {
  if (!isFollow.value) return null;
  if (coreDesktop) return core.requirements.find(requirement => String(requirement.id) === String(c.value.target)) || null;
  return dispatch.requirements[c.value.target] || null;
});
const chosen = computed(() => c.value.projects.find(p => p.path === project.value) || null);
const fileName = f => f.name || String(f.path || "").replace(/\/$/, "").split("/").pop() || (f.kind === "image" ? tr('图片') : tr('附件'));
const attachmentProject = computed(() => coreDesktop && isFollow.value ? c.value.project?.id || target.value?.project?.id || "" : project.value);
const fileRole = f => !coreDesktop ? f.role :
  f.requestedRole === "modify" && f.owner?.id === attachmentProject.value ? "modify" : "reference";
const missingFile = f => f.owner?.kind === "missing" || (coreDesktop && !f.path && f.owner?.kind !== "clipboard");
const warningRows = computed(() => [
  ...(c.value.warnings || []),
  ...(coreDesktop ? pinItems.value.filter(p => !p.known).map(p => p.kind === "skill"
    ? tr('此项目没有加载技能 {0}', p.name) : tr('此项目无法使用 MCP 服务器 {0}', p.name)) : []),
  ...(coreDesktop ? files.value.map(f => missingFile(f)
    ? tr('{0}：路径不存在', fileName(f))
    : f.requestedRole === "modify" && fileRole(f) !== "modify" ? tr('{0}：修改范围不在当前项目', fileName(f)) : "").filter(Boolean) : []),
]);
const owner = o => o?.kind === "project" ? (o.whole ? tr('{0}（整个项目）', o.name) : o.name) : o?.kind === "workspace" ? tr('workspace 内') : o?.kind === "external" ? tr('workspace 外') : o?.kind === "clipboard" ? tr('剪贴板') : tr('不存在');
const confidence = computed(() => ({ medium: tr('把握一般'), low: tr('把握不足') }));
const statusText = computed(() => ({ queued: tr('排队中'), starting: tr('启动中'), running: tr('进行中'), done: tr('已完成'), failed: tr('失败'), stopped: tr('已停止'), interrupted: tr('已中断') }));
const location = computed(() => c.value.root ? `${c.value.root.replace(/\/$/, "")}/${name.value.trim() || "…"}` : "");
const canStart = computed(() => !busy.value && !!requirement.value.trim() &&
  (isFollow.value ? !!target.value : isNew.value ? !!name.value.trim() : !!chosen.value));
const others = computed(() => {
  const candidates = [
    ...(c.value.candidates || []),
    ...(coreDesktop ? files.value.filter(f => f.owner?.kind === "project")
      .map(f => (c.value.projects || []).find(p => p.path === f.owner.id)).filter(Boolean) : []),
  ];
  return candidates.filter((p, i) => p.path !== project.value && candidates.findIndex(other => other.path === p.path) === i);
});
const heading = computed(() => c.value.steer ? tr('调整当前需求') : isFollow.value ? tr('追加到需求') : isNew.value ? tr('没有匹配的项目，新建一个？') : tr('需求卡'));
const primaryLabel = computed(() => busy.value ? (isNew.value ? tr('正在创建…') : tr('正在启动…')) : isFollow.value ? tr('发送') : isNew.value ? tr('创建并开始') : tr('开始'));
const moreCount = computed(() => coreDesktop ? coreActiveDraftRequests.value.length : state.hubCards.length);
const constraintText = computed(() => Array.isArray(c.value.constraints) ? c.value.constraints.join("\n") : c.value.constraints || "");

async function act(reply, work) {
  if (busy.value) return;
  submitting.value = true;
  error.value = "";
  try {
    if (work) await work();
    else if (coreDesktop) await coreDismissRequirement(props.card.coreRequest);
    else await answerHubCard(props.card, reply);
  }
  catch (e) { error.value = e?.message || String(e); }
  finally { submitting.value = false; }
}
const cancel = () => act({ action: "cancel" });
function start() {
  if (!canStart.value) return;
  const text = requirement.value.trim();
  if (coreDesktop) return act(null, () => coreConfirmRequirement(props.card.coreRequest, isFollow.value
    ? { requirement:text, pins:pins() }
    : isNew.value
      ? { newProject:{ name:name.value.trim(), description:description.value.trim() }, requirement:text, pins:pins(), workerLimit:workerLimit.value }
      : { projectId:chosen.value?.id, requirement:text, pins:pins(), workerLimit:workerLimit.value }));
  if (isFollow.value) return act({ action: "send", message: text, ...pins() });
  if (isNew.value) return act(null, () => createHubProject(props.card, { name: name.value.trim(), description: description.value.trim(), requirement: text, workerLimit: workerLimit.value, ...pins() }));
  return act({ action: "start", project: chosen.value, requirement: text, workerLimit: workerLimit.value, edited: text !== c.value.requirement, ...pins() });
}
function asNew() {
  if (coreDesktop) return act(null, () => coreConfirmRequirement(props.card.coreRequest, {
    requirement:requirement.value.trim(), asNew:true,
  }));
  return act({ action:"new" });
}
function useExisting(path) {
  const p = c.value.projects.find(x => x.path === path);
  if (!p) return;
  if (coreDesktop) return act(null, () => coreConfirmRequirement(props.card.coreRequest, {
    projectId: p.id, requirement: requirement.value.trim(), pins:pins(), workerLimit: workerLimit.value,
  }));
  act({ action: "start", project: p, requirement: requirement.value.trim(), workerLimit: workerLimit.value, edited: true, ...pins() });
}
</script>

<template>
  <div class="hub-card" role="alertdialog" :aria-label="heading" :aria-busy="busy" @keydown.meta.enter.prevent="start">
    <div class="head">
      <span class="icon" aria-hidden="true"><Icon :name="isNew ? 'folder-plus' : 'hub'" :size="14"/></span>
      <strong>{{ heading }}</strong>
      <span v-if="kind === 'requirement' && confidence[c.confidence]" class="badge">{{ confidence[c.confidence] }}</span>
      <span v-if="source" class="hub-source" :title="source">{{ source }}</span>
      <span v-if="moreCount > 1" class="more">{{ tr('还有 {0} 张', moreCount - 1) }}</span>
    </div>

    <div v-if="isFollow" class="row target">
      <label>{{ tr('需求') }}</label>
      <span v-if="target" class="target-text"><strong>{{ target.title }}</strong> · {{ target.project.name }} · {{ statusText[target.status] || target.status }}</span>
      <span v-else class="missing-target" role="alert">{{ tr('找不到需求') }} {{ c.target || tr('（没有编号）') }}</span>
    </div>
    <div v-else-if="!isNew" class="row project">
      <label for="hub-project">{{ tr('项目') }}</label>
      <UiSelect id="hub-project" v-model="project" class="choice" size="sm" :placeholder="tr('选择项目')" :disabled="busy"
        :options="c.projects.map(p => ({ value: p.path, label: p.name }))"/>
      <span v-if="c.reason" class="reason">{{ c.reason }}</span>
    </div>
    <template v-else>
      <div class="row"><label for="hub-name">{{ tr('名称') }}</label><input id="hub-name" v-model="name" maxlength="64" spellcheck="false" :disabled="busy" /><span class="where selectable">{{ location }}</span></div>
      <div class="row"><label for="hub-desc">{{ tr('说明') }}</label><input id="hub-desc" v-model="description" maxlength="500" :disabled="busy" /></div>
      <p v-if="c.reason" class="reason block">{{ c.reason }}</p>
    </template>

    <div class="row stack">
      <label for="hub-req">{{ isFollow ? tr('补充') : tr('需求') }}</label>
      <textarea id="hub-req" v-model="requirement" rows="3" :disabled="busy" />
    </div>
    <div v-if="coreDesktop && constraintText" class="row stack">
      <label for="hub-constraints">{{ tr('约束') }}</label>
      <textarea id="hub-constraints" :value="constraintText" rows="2" readonly />
    </div>

    <div v-if="pinItems.length || (coreDesktop && pickable.length)" class="row pins">
      <label>{{ tr('技能') }}</label>
      <span v-for="p in pinItems" :key="p.kind + p.name" class="pin" :class="[p.kind, { unknown: !p.known }]"
        :title="p.known ? (p.kind === 'skill' ? tr('项目主控会加载这个技能') : tr('项目主控会使用这个 MCP 服务器')) : (p.kind === 'skill' ? tr('这个项目里没有这个技能') : tr('这个项目里没有可用的这个 MCP 服务器'))">
        <template v-if="p.kind === 'mcp'">MCP · </template>{{ p.name }}
        <button type="button" :aria-label="tr('移除 ') + p.name" :disabled="busy" @click="unpin(p)"><Icon name="x" :size="10"/></button>
      </span>
      <SkillPicker v-if="coreDesktop && pickable.length" :items="pickable" :selected="pinItems.map(p => `${p.kind}:${p.name}`)" :disabled="busy" @toggle="togglePin"/>
    </div>

    <div v-if="!isFollow" class="row concurrency">
      <label for="hub-worker-limit">{{ tr('子 agent 并发上限') }}</label>
      <UiSelect id="hub-worker-limit" v-model="workerLimit" class="choice limit" size="sm" :disabled="busy"
        :options="choices.workerLimit.map(([value, label]) => ({ value, label }))"/>
    </div>
    <ul v-if="files.length" class="files" :aria-label="tr('附件')">
      <li v-for="f in files" :key="f.id || f.path" :title="f.path || f.name" :class="{ missing: missingFile(f) }">
        <Icon :name="f.owner?.dir ? 'folder' : 'file'" :size="13"/><span class="fname">{{ fileName(f) }}</span>
        <span class="role" :class="fileRole(f)">{{ fileRole(f) === 'modify' ? tr('修改') : tr('参考') }}</span><span class="owner">{{ owner(f.owner) }}</span>
      </li>
    </ul>
    <ul v-if="warningRows.length" class="warnings" role="alert"><li v-for="w in warningRows" :key="w">{{ w }}</li></ul>
    <div v-if="kind === 'requirement' && others.length" class="alts">
      <button v-for="p in others" :key="p.path" class="chip" type="button" :disabled="busy" @click="project = p.path">{{ tr('改为在 {0} 中处理', p.name) }}</button>
    </div>
    <p v-if="error" class="error" role="alert">{{ error }}</p>

    <div class="actions">
      <button class="btn quiet" type="button" :disabled="busy" @click="cancel">{{ tr('取消') }}</button>
      <span class="grow"/>
      <button v-if="isFollow" class="btn" type="button" :disabled="busy" @click="asNew">{{ tr('作为新需求') }}</button>
      <UiSelect v-if="isNew && c.projects.length" class="choice existing" size="sm" model-value="" :placeholder="tr('改用已有项目')" :label="tr('改用已有项目')" :disabled="busy || !requirement.trim()"
        :options="c.projects.map(p => ({ value: p.path, label: p.name }))" @change="useExisting"/>
      <button ref="primary" class="btn primary" type="button" :disabled="!canStart" @click="start">{{ primaryLabel }}</button>
    </div>
  </div>
</template>

<style scoped>
.hub-card { max-width:800px;margin:0 auto 8px;padding:12px 14px;border:1px solid var(--line-strong);border-radius:16px;background:var(--bg-elev);box-shadow:var(--shadow); }
.head { display:flex;align-items:center;gap:8px;font-size:13px; }
.hub-source { min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12px;color:var(--fg-2); }
.icon { display:grid;place-items:center;width:24px;height:24px;border-radius:7px;background:var(--bg-soft);color:var(--fg-2); }
.badge { padding:1px 7px;border-radius:99px;background:color-mix(in srgb, var(--warn) 16%, transparent);color:var(--warn);font-size:11.5px; }
.more { margin-left:auto;font-size:12px;color:var(--fg-3); }
.row { display:flex;align-items:center;gap:10px;margin-top:10px;font-size:13px;min-width:0; }
.row > label { flex:none;width:30px;color:var(--fg-2);font-size:12.5px; }
.row.concurrency > label { width:auto; }
.row.stack { align-items:flex-start; }
.row.stack > label { padding-top:7px; }
input, textarea { min-width:0;padding:5px 8px;border:1px solid var(--line);border-radius:8px;background:var(--bg);color:var(--fg);font:inherit;font-size:13px;user-select:text; }
input:focus, textarea:focus { outline:0;border-color:var(--focus-line); }
/* The confirm button takes focus on open so Enter starts; that focus needs no ring. */
.btn.primary:focus-visible { outline:0; }
/* Dropdowns match the card's inputs. */
.choice { --select-bg:var(--bg);--select-line:var(--line);height:30px; }
.project .choice { flex:none;width:220px; }
.limit { width:72px; }
.row input { flex:1; }
#hub-name { flex:0 1 220px; }
textarea { flex:1;resize:vertical;min-height:62px;max-height:220px;line-height:1.5; }
.reason, .where { min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--fg-2);font-size:12px; }
.reason.block { margin:8px 0 0 40px;white-space:normal; }
.files { list-style:none;margin:10px 0 0 40px;padding:0;display:flex;flex-wrap:wrap;gap:6px; }
.files li { display:flex;align-items:center;gap:5px;max-width:100%;padding:3px 8px;border:1px solid var(--line);border-radius:8px;font-size:12px;color:var(--fg-2); }
.files li.missing { text-decoration:line-through; }
.fname { color:var(--fg);overflow:hidden;text-overflow:ellipsis;white-space:nowrap; }
.role { padding:0 5px;border-radius:5px;background:var(--bg-hover); }
.role.modify { background:color-mix(in srgb, var(--accent) 15%, transparent);color:var(--accent); }
.warnings { margin:8px 0 0 40px;padding:0 0 0 16px;color:var(--warn);font-size:12px;line-height:1.6; }
.alts { display:flex;flex-wrap:wrap;gap:6px;margin:8px 0 0 40px; }
.row.pins { flex-wrap:wrap;gap:6px; }
.row.pins > label { margin-right:4px; }
.pin { display:inline-flex;align-items:center;gap:4px;padding:2px 4px 2px 8px;border-radius:99px;font-size:12px;color:var(--accent);background:color-mix(in srgb, var(--accent) 12%, transparent); }
.pin.mcp { color:var(--fg-2);background:var(--bg-hover); }
.pin.unknown { color:var(--warn);background:color-mix(in srgb, var(--warn) 14%, transparent); }
.pin button { display:grid;place-items:center;width:16px;height:16px;border-radius:50%;color:inherit; }
.pin button:hover { background:color-mix(in srgb, currentColor 18%, transparent); }
.chip { padding:3px 9px;border:1px dashed var(--line-strong);border-radius:99px;font-size:12px;color:var(--fg-2); }
.chip:hover { color:var(--fg);border-color:var(--focus-line); }
.error { margin:8px 0 0 40px;color:var(--err);font-size:12px; }
.target-text { min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--fg-2);font-size:12.5px; }
.target-text strong { color:var(--fg);font-weight:550; }
.missing-target { color:var(--warn);font-size:12.5px; }
.actions { display:flex;align-items:center;gap:8px;margin-top:12px; }
.grow { flex:1; }
.btn { font-size:12.5px; }
.existing { width:150px; }
@media (max-width: 560px) { .row > label { width:auto; } .reason.block, .files, .warnings, .alts, .error { margin-left:0; } .row.project { flex-wrap:wrap; } }
</style>
