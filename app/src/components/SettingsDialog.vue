<script setup>
import { windows } from "../lib/platform.js";
import { tr } from "../lib/i18n.js";
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { preferences, choices } from "../lib/preferences.js";
import { browser, setBrowserEnabled } from "../lib/browserSettings.js";
import CompressionSetting from "./CompressionSetting.vue";
import TokenActivity from "./TokenActivity.vue";
import { openUrl, revealItemInDir } from "@tauri-apps/plugin-opener";
import { requestComputerUseScreen, openWindowMonitor, requestComputerUseAccessibility, saveComputerUse } from "../lib/computerUse.js";
import Icon from "./Icon.vue";
import { vSegment } from "../lib/segment.js";
import ModelVisibility from "./ModelVisibility.vue";
import ModelProviders from "./ModelProviders.vue";
import WorkspaceSettings from "./WorkspaceSettings.vue";
import AgentModelSettings from "./AgentModelSettings.vue";
import ExternalAgents from "./ExternalAgents.vue";
import WorkerModels from "./WorkerModels.vue";
import LinkedSkills from "./LinkedSkills.vue";
import BrowserSettings from "./BrowserSettings.vue";
import McpServers from "./McpServers.vue";
import { coreCommands } from "../lib/coreCapabilities.js";
import {
  core, coreActiveThread, coreLoadComputerUse, coreLoadSettings, coreSavePreferences, coreToast,
} from "../lib/coreDesktop.js";

// Settings fill the window in place of the workspace: a dialog would cover the title bar
// and stop the window from being dragged. The top strips stay drag regions.
const props = defineProps({ initialSection: { type: String, default: "appearance" } });
const emit = defineEmits(["close"]);
const sections = computed(() => [
  { id: "appearance", name: tr('外观'), icon: "appearance", group: "general", rows: [
    { id: "language", title: tr('界面语言'), keywords: tr('语言 中文 英文 英语 language English') },
    { id: "theme", title: tr('主题'), keywords: tr('颜色 跟随系统 浅色 深色') },
    { id: "textSize", title: tr('对话正文字号'), keywords: tr('字体 大小') },
    { id: "codeSize", title: tr('代码与工具输出字号'), keywords: tr('代码块 命令 终端 字体 大小') },
  ] },
  { id: "chat", name: tr('对话与输入'), icon: "chat", group: "general", rows: [
    { id: "transcript", title: tr('对话记录视图'), help: tr('简略模式将进行中的思考与工具调用收成一行，点击可展开。'), keywords: tr('工具 思考 详细 折叠') },
    { id: "steps", title: tr('已完成任务的过程'), help: tr('任务完成后，思考、工具调用和中间说明收成一行，点开可查看。'), keywords: tr('折叠 收起 展开 工具调用 思考 过程 步骤') },
    { id: "sendKey", title: tr('发送快捷键'), keywords: tr('Enter 回车 换行 键盘') },
    { id: "notify", title: tr('系统通知'), help: windows ? tr('窗口在后台时，任务完成、出错或需要确认会发送系统通知。') : tr('窗口在后台时，任务完成、出错或需要确认会发送通知，并在程序坞图标上计数。'), keywords: tr('通知 提醒 完成 出错 确认 程序坞 角标 Dock') },
  ] },
  { id: "usage", name: tr('使用统计'), icon: "usage", group: "general", rows: [
    { id: "tokenActivity", keywords: 'Token ' + tr('activity 统计 用量 热力图 活动 日历 峰值 连续') },
  ] },
  { id: "models", name: tr('模型供应商'), icon: "model", group: "connect", rows: [
    { id: "providers", title: tr('供应商'), keywords: tr('内置 第三方 账号 登录 认证 OAuth 浏览器 设备码 密钥 环境变量 API Key 自定义模型 服务商 模型列表 Base URL 接口 OpenAI Codex Anthropic Copilot DeepSeek Qwen') },
    { id: "visibility", title: tr('模型菜单'), keywords: tr('模型显示 选择器 菜单 展示 隐藏 筛选 供应商 可用模型') },
  ] },
  { id: "agents", name: tr('编码 agent'), icon: "terminal", group: "connect", rows: [
    { id: "externalAgents", help: tr('派给它们的活使用你在各家的账号和额度。'), keywords: 'Codex Claude Code OpenCode pi omp Qwen Kimi MiniMax ' + tr('外部 执行 agent 安装 登录 检测') },
  ] },
  // Who does the work with which model, in the order a requirement passes them, then the rules.
  { id: "hub", name: tr('分工与派发'), icon: "hub", group: "act", rows: [
    { id: "hubModel", role: "hub", part: tr('模型'), title: tr('中控'), help: tr('接收你的需求，交给合适的项目'), keywords: tr('默认模型 思考 推理 等级') },
    { id: "leadModel", role: "lead", part: tr('模型'), title: tr('项目主控'), help: tr('处理项目里的对话，把需求拆开派给执行 agent'), keywords: tr('默认模型 思考 推理 等级') },
    { id: "workerModels", part: tr('模型'), title: tr('执行 agent'), help: tr('完成派来的工作，每项按标签或说明选模型'), keywords: tr('标签 前端 后端 测试 写作 调研 难活 日常 分工 子代理 模型') },
    { id: "fallbackModel", role: "fallback", part: tr('模型'), title: tr('兜底模型'), help: tr('以上模型不可用时使用'), keywords: tr('默认模型 思考 推理 等级') },
    { id: "hubDispatch", part: tr('规则'), title: tr('派发需求'), help: tr('自动派发时，没把握或要新建项目的需求仍会先问你。'), keywords: tr('中控 派发 确认 自动 需求卡 追问 新需求 旧需求') },
    { id: "workerLimit", part: tr('规则'), title: tr('每个需求同时运行的执行 agent'), help: tr('需求开始前可以单独调整。'), keywords: tr('子代理 并行 同时 数量 排队') },
    { id: "approval", part: tr('规则'), title: tr('批准模式'), help: (core.settings.approvalMode === 'full' ? tr('直接执行命令和修改文件，包括项目外的文件') : tr('用于动手会话、项目主控和修改型执行 Agent。切换后从下一次工具调用起生效。')), keywords: tr('权限 批准 确认 只读 计划 plan 安全 命令 自动') },
  ] },
  { id: "workspace", name: tr('工作区与项目'), icon: "folder", group: "act", rows: [
    { id: "workspace", keywords: tr('workspace 与项目 工作区目录 项目列表 说明 别名 参与分派 排除 添加 注册 清理 项目主控 执行 agent') },
  ] },
  { id: "abilities", name: tr('浏览器与电脑操作'), icon: "globe", group: "abilities", rows: [
    { id: "browser", title: tr('浏览器操控'), help: tr('动手会话、项目主控和执行 agent 可以操作一个独立的浏览器，用来打开和检查网页。它不读取你日常浏览器的数据。网页内容和截图会发送给所选模型。'), keywords: tr('浏览器 网页 验证 登录 下载 Chrome Edge Brave Chromium browser CDP') },
    { id: "computerUse", title: "Computer Use", help: tr('项目会话和项目主控可以在后台查看并操作你指定的应用。窗口内容和截图会发送给所选模型。'), keywords: tr('电脑操作 Computer Use Cua Driver 截图 鼠标 键盘 桌面 辅助功能 屏幕录制 权限 窗口预览') },
  ] },
  { id: "commands", name: tr('命令与技能'), icon: "tool", group: "abilities", rows: [
    { id: "linkedSkills", title: tr('引入其他工具的技能'), help: tr('项目会话、项目主控和执行 agent 会加载所选工具的技能，重名的只引入一次。每个技能的说明都会写进系统提示词，引入越多，占用的上下文越多。对之后启动的会话生效。'), keywords: tr('Codex Claude Code 技能 skill 导入 引入 软链接 来源 去重 上下文') },
    ...[{ id: "mcp", title: tr('MCP 服务器'), keywords: "MCP OAuth stdio HTTP " + tr('连接 授权 工具') }],
    { id: "actCommands", title: tr('可用技能'), keywords: tr('技能 skill 扩展 插件 提示模板 斜杠 命令') },
  ] },
]);
const savingComputerUse = ref(false);
const preferenceSaving = ref(""), preferenceError = ref(""), preferenceErrorId = ref("");
const CORE_PREFERENCE_FIELD = { approval:"approvalMode", workerLimit:"workerLimit", hubDispatch:"hubDispatch" };
function saveCorePreference(id, value, event) {
  const field = CORE_PREFERENCE_FIELD[id];
  // Native radios check themselves before change fires. Restore the effective core value while
  // the patch is in flight; a successful host snapshot or a later retry will update it again.
  for (const input of event?.currentTarget?.closest(".options")?.querySelectorAll("input[type=radio]") || []) {
    input.checked = input.value === String(core.settings[field]);
  }
  const next = id === "workerLimit" ? Number(value) : value;
  if (next !== core.settings[field]) return savePreference(id, () => coreSavePreferences({ [field]:next }));
}
async function savePreference(id, save) {
  if (preferenceSaving.value) return;
  preferenceSaving.value = id; preferenceError.value = ""; preferenceErrorId.value = id;
  try { await save(); }
  catch (error) { preferenceError.value = error?.message || String(error); }
  finally { preferenceSaving.value = ""; }
}
const missingPermissions = ref([]);
const computerUse = computed(() => core.settings);
const notify = (text, kind = "info") => coreToast(text, kind);
// Both grants, each with its state. Shown once a check ran or while it is on.
// macOS asks for two grants; Windows has none to show, so its card holds only the window preview.
const permissionRows = computed(() => windows ? [] : [
  { id: "accessibility", name: tr('辅助功能'), icon: "tool", pane: "Privacy_Accessibility", path: computerUse.value.computerUseProvider, request: requestComputerUseAccessibility },
  { id: "screenRecording", name: tr('屏幕录制'), icon: "eye", pane: "Privacy_ScreenCapture", path: computerUse.value.computerUseScreenOwner, request: requestComputerUseScreen },
].map(row => ({ ...row, granted: !missingPermissions.value.includes(row.id) })));
const showPermissions = computed(() => computerUse.value.computerUseEnabled || missingPermissions.value.length > 0);
const run = action => action().catch(e => notify(String(e), "error"));
const openPane = row => run(() => openUrl("x-apple.systempreferences:com.apple.preference.security?" + row.pane));
const bundleName = path => path?.split("/").pop() || tr('当前应用');
async function changeComputerUse(enabled) {
  if (savingComputerUse.value) return;
  savingComputerUse.value = true;
  try {
    const missing = await saveComputerUse(enabled);
    missingPermissions.value = missing;
    computerUse.value.computerUseEnabled = enabled && missing.length === 0;
  } catch (error) {
    notify(String(error), "error");
  } finally { savingComputerUse.value = false; }
}
// Rows whose switch sits at the right of the title; their details span the row below it.
const SWITCH_IDS = { browser: "browser-switch", computerUse: "computer-use-switch" };
watch([() => browser.settings?.enabled, () => computerUse.value.computerUseEnabled], (next, old) => {
  const thread = coreActiveThread.value;
  if (thread?.role === "act" && !thread.local && next.some((on, i) => on && old[i] === false)) {
    notify(tr("新启用的电脑或浏览器操作可在新项目会话中使用。"));
  }
});
function toggleBrowser(event) {
  const enabled = event.target.checked;
  event.target.checked = !!browser.settings?.enabled;
  setBrowserEnabled(enabled);
}
function toggleComputerUse(event) {
  const enabled = event.target.checked;
  event.target.checked = computerUse.value.computerUseEnabled;
  changeComputerUse(enabled);
}
const main = ref(null);
const searchInput = ref(null);
// Section ids from before the regroup, still used by callers (the context panel opens "context").
const MOVED = { "model-visibility": "models", context: "models", computer: "abilities" };
const groupNames = computed(() => ({ general: tr('通用'), connect: tr('接入'), act: tr('动手'), abilities: tr('能力') }));
const section = ref(MOVED[props.initialSection] || props.initialSection);
const search = ref("");
const term = computed(() => search.value.trim().toLowerCase());
const matches = text => text.toLowerCase().includes(term.value);
const commandLabel = c => "/" + c.name;
const commandTypes = computed(() => ({ extension: tr('扩展'), prompt: tr('提示模板'), skill: tr('技能') }));
const modeCommands = computed(() => ({ actCommands: coreCommands.value }));
/** A command row's list, narrowed by the search unless the search matches the row itself. */
function visibleCommands(id) {
  const group = sections.value.find(s => s.id === "commands");
  const row = group.rows.find(r => r.id === id);
  const all = modeCommands.value[id] || [];
  if (!term.value || matches(group.name + row.title + row.keywords)) return all;
  return all.filter(c => matches([c.name, c.description, commandTypes.value[c.source], c.source].join(" ")));
}
const shown = computed(() => {
  if (!term.value) return sections.value.filter(s => s.id === section.value);
  return sections.value.map(s => ({ ...s, rows: s.rows.filter(r =>
    matches([groupNames.value[s.group], s.name, r.part, r.title, r.keywords, r.help, ...(choices[r.id] || []).map(([, label]) => tr(label))].join(" ")) ||
    (r.id in modeCommands.value && visibleCommands(r.id).length > 0)) })).filter(s => s.rows.length);
});

// A disabled or removed control can leave focus on the body, outside the settings page.
function onUnfocusedKey(e) {
  if (e.target === document.body) onKey(e);
}
onBeforeUnmount(() => document.removeEventListener("keydown", onUnfocusedKey));
onMounted(() => {
  document.addEventListener("keydown", onUnfocusedKey);
  coreLoadComputerUse();
  if (props.initialSection === "model-visibility") main.value.querySelector("#visibility-heading")?.focus();
  else searchInput.value?.focus();
  // The context panel's link lands on the compression row, now at the end of 模型.
  if (props.initialSection === "context") nextTick(() => main.value?.querySelector("#setting-limit")?.scrollIntoView({ block: "center" }));
});
// Escape clears the search first, then leaves settings. Menus and fields that handle it
// themselves stop it before it gets here.
function onKey(e) {
  if (e.key !== "Escape" || e.defaultPrevented || e.isComposing) return;
  e.preventDefault();
  if (search.value) { search.value = ""; return; }
  emit("close");
}
function selectSection(id) {
  search.value = "";
  section.value = id;
  nextTick(() => main.value?.scrollTo(0, 0));
}
async function openWorkerModels() {
  selectSection("hub");
  await nextTick();
  const row = document.getElementById("setting-workerModels")?.closest(".row");
  row?.scrollIntoView({ block: "center" });
  row?.querySelector(".picker button")?.focus({ preventScroll: true });
}
async function copyCommand(c) {
  try { await navigator.clipboard.writeText(commandLabel(c)); notify(tr('命令已复制')); }
  catch { notify(tr('无法复制命令'), "error"); }
}
</script>

<template>
  <div class="settings-page" role="region" :aria-label="tr('设置')" @keydown="onKey">
      <nav :aria-label="tr('设置分类')">
        <div v-if="!windows" class="drag" data-tauri-drag-region></div>
        <button type="button" class="back" @click="emit('close')"><Icon name="back" :size="15"/>{{ tr('返回工作区') }}</button>
        <label class="search"><Icon name="search" :size="14"/><input ref="searchInput" v-model="search" type="search" :aria-label="tr('搜索设置')" :placeholder="tr('搜索设置')" @input="main?.scrollTo(0, 0)"/></label>
        <template v-for="(s, i) in sections" :key="s.id">
          <div v-if="s.group !== sections[i - 1]?.group" class="nav-group">{{ groupNames[s.group] }}</div>
          <button type="button" class="nav-item" :aria-current="!term && section === s.id ? 'page' : undefined" @click="selectSection(s.id)">
            <Icon :name="s.icon" :size="16"/>{{ s.name }}
          </button>
        </template>
      </nav>
      <div class="pane surface">
      <div v-if="!windows" class="drag" data-tauri-drag-region></div>
      <div ref="main" class="settings-content"><div class="inner">
        <div v-if="core.settingsLoading && !core.settingsLoaded" class="settings-load" role="status">{{ tr('正在读取…') }}</div>
        <div v-if="core.settingsError" class="settings-load error" role="alert"><span>{{ core.settingsError }}</span><button class="btn" type="button" @click="coreLoadSettings">{{ tr('重试') }}</button></div>
        <div v-if="term" class="results-title" role="status">{{ shown.length ? tr('搜索结果') : tr('没有匹配的设置或命令') }}</div>
        <section v-for="s in shown" :key="s.id">
          <div class="section-heading">
            <h3>{{ s.name }}</h3>
          </div>
          <template v-for="(r, i) in s.rows" :key="r.id">
          <h4 v-if="r.part && r.part !== s.rows[i - 1]?.part" class="part">{{ r.part }}</h4>
          <div class="row" :class="{ picks: r.role, stacked: ['tokenActivity','actCommands','linkedSkills','mcp','providers','visibility','workspace','workerModels','externalAgents'].includes(r.id), toggled: r.id in SWITCH_IDS, group: ['providers','visibility'].includes(r.id) }">
            <div v-if="(r.title || r.help) && !['providers','visibility','workerModels'].includes(r.id)" class="row-text">
              <component :is="r.part ? 'h5' : 'h4'" v-if="r.title" :id="'setting-' + r.id"><label v-if="r.id in SWITCH_IDS" :for="SWITCH_IDS[r.id]">{{ r.title }}</label><template v-else>{{ r.title }}</template></component>
              <p v-if="r.help">{{ r.help }}</p>
              <p v-else-if="r.id === 'sendKey'">{{ preferences.sendKey === 'command' ? tr('Enter 换行，⌘ Enter 发送。') : tr('Shift Enter 换行。') }}</p>
            </div>
            <template v-if="['approval','workerLimit','hubDispatch'].includes(r.id)">
              <div v-segment class="options" role="group" :aria-labelledby="'setting-' + r.id" :aria-busy="preferenceSaving === r.id">
                <label v-for="[value, label] in choices[r.id]" :key="value"><input type="radio" :name="r.id" :value="value" :checked="core.settings[CORE_PREFERENCE_FIELD[r.id]] === value" :disabled="!!preferenceSaving" @change="saveCorePreference(r.id, value, $event)"/><span>{{ tr(label) }}</span></label>
              </div>
              <p v-if="preferenceError && preferenceErrorId === r.id" class="unavailable error" role="alert">{{ preferenceError }}</p>
            </template>
            <template v-else-if="choices[r.id]">
              <div v-segment class="options" role="group" :aria-labelledby="'setting-' + r.id">
                <label v-for="[value, label] in choices[r.id]" :key="value"><input v-model="preferences[r.id]" type="radio" :name="r.id" :value="value"/><span>{{ tr(label) }}</span></label>
              </div>
            </template>
            <template v-else-if="r.id === 'computerUse'">
              <span class="switch-wrap">
                <Icon v-if="savingComputerUse" class="spin" name="refresh" :size="13" aria-hidden="true"/>
                <input id="computer-use-switch" class="switch" type="checkbox" role="switch" :aria-labelledby="'setting-' + r.id" :checked="computerUse.computerUseEnabled" :aria-busy="savingComputerUse || undefined"
                  :disabled="savingComputerUse || (!!computerUse.computerUseError && !computerUse.computerUseEnabled)" @change="toggleComputerUse" />
              </span>
              <div v-if="computerUse.computerUseError && !computerUse.computerUseEnabled" class="cu-note" role="alert"><Icon name="shield" :size="14"/>{{ tr(computerUse.computerUseError) }}</div>
              <div v-else-if="showPermissions" class="cu-card">
                <div v-for="p in permissionRows" :key="p.id" class="cu-perm">
                  <span class="cu-icon" :class="{ ok: p.granted }"><Icon :name="p.icon" :size="15"/></span>
                  <div class="cu-text">
                    <strong>{{ p.name }}</strong>
                    <small :title="p.path || ''">{{ bundleName(p.path) }}</small>
                  </div>
                  <span class="cu-state" :class="p.granted ? 'ok' : 'missing'"><Icon v-if="p.granted" name="check" :size="11"/>{{ p.granted ? tr('已授权') : tr('未授权') }}</span>
                  <template v-if="!p.granted">
                    <button type="button" class="btn primary cu-btn" @click="run(p.request)">{{ tr('请求授权') }}</button>
                    <button type="button" class="icon-btn" :aria-label="tr('在系统设置中打开') + p.name" :title="tr('打开系统设置')" @click="openPane(p)"><Icon name="settings" :size="14"/></button>
                    <button v-if="p.path" type="button" class="icon-btn" :aria-label="tr('在 Finder 中显示 ') + bundleName(p.path)" :title="tr('在 Finder 中显示')" @click="run(() => revealItemInDir(p.path))"><Icon name="folder" :size="14"/></button>
                  </template>
                </div>
                <div v-if="computerUse.computerUseEnabled" class="cu-foot">
                  <span>{{ tr('窗口预览') }}</span>
                  <button type="button" class="btn cu-btn" @click="run(openWindowMonitor)">{{ tr('打开') }}</button>
                </div>
                <div v-else class="cu-foot">
                  <span>{{ tr('系统允许后点「重新检测」。没有弹窗时，在系统设置的列表里移除旧条目，再把应用重新加进去。') }}<template v-if="computerUse.computerUseAdhoc"> {{ tr('当前是临时签名版本，重新构建后授权会失效。') }}</template></span>
                  <button type="button" class="btn cu-btn" :disabled="savingComputerUse" @click="changeComputerUse(true)">{{ tr('重新检测') }}</button>
                </div>
              </div>
            </template>
            <template v-else-if="r.id === 'browser'">
              <span class="switch-wrap">
                <input id="browser-switch" class="switch" type="checkbox" role="switch" :aria-labelledby="'setting-' + r.id" :checked="!!browser.settings?.enabled"
                  :disabled="browser.busy || browser.choosingProfile || !browser.settings" @change="toggleBrowser" />
              </span>
              <BrowserSettings/>
            </template>
            <ModelVisibility v-else-if="r.id === 'visibility'"/>
            <template v-else-if="r.id === 'providers'"><ModelProviders/></template>
            <WorkspaceSettings v-else-if="r.id === 'workspace'"/>
            <AgentModelSettings v-else-if="r.role" :role="r.role"/>
            <WorkerModels v-else-if="r.id === 'workerModels'"><h5 :id="'setting-' + r.id">{{ r.title }}</h5><p>{{ r.help }}</p></WorkerModels>
            <ExternalAgents v-else-if="r.id === 'externalAgents'" @pick="openWorkerModels"/>
            <LinkedSkills v-else-if="r.id === 'linkedSkills'"/>
            <McpServers v-else-if="r.id === 'mcp'"/>
            <CompressionSetting v-else-if="r.id === 'limit'"/>
            <TokenActivity v-else-if="r.id === 'tokenActivity'"/>
            <div v-else-if="r.id in modeCommands">
              <p v-if="!visibleCommands(r.id).length" class="commands-empty">{{ tr('暂无可用技能或命令。') }}</p>
              <div v-for="c in visibleCommands(r.id)" :key="c.name" class="command">
                <div><code>{{ commandLabel(c) }}</code><small>{{ commandTypes[c.source] || c.source }}</small><p v-if="c.description">{{ c.description }}</p></div>
                <button type="button" class="btn" :aria-label="tr('复制 ') + commandLabel(c)" @click="copyCommand(c)">{{ tr('复制') }}</button>
              </div>
            </div>
          </div>
          </template>
        </section>
      </div></div>
      </div>
  </div>
</template>

<style scoped>
.section-heading { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; }
.settings-load { display:flex;align-items:center;justify-content:space-between;gap:12px;margin-bottom:12px;padding:8px 11px;border-radius:8px;background:var(--bg-soft);color:var(--fg-2);font-size:12px; }
.settings-load.error { color:var(--err); }
.settings-load .btn { flex:none;height:25px;font-size:12px; }
.unavailable { margin:0;color:var(--fg-3);font-size:12px; }
.unavailable.error { color:var(--err);overflow-wrap:anywhere; }
.row.toggled > :not(.row-text):not(.switch-wrap) { grid-column:1 / -1; }
.row.toggled > .row-text { align-self:start; }
.row.toggled > .switch-wrap { align-self:start; margin-top:1px; }
/* Headings keep the browser's default margins elsewhere; here the switch lines up with the title. */
.row.toggled h4 { margin:0; }
.row.toggled .row-text p { margin-bottom:0; }
.switch-wrap { display:flex; align-items:center; gap:8px; color:var(--fg-3); }
.spin { animation:spin 1s linear infinite; }
@keyframes spin { to { transform:rotate(360deg); } }
.cu-note { display:flex; align-items:flex-start; gap:8px; padding:10px 12px; border-radius:10px; background:color-mix(in srgb, var(--warn) 10%, transparent); color:var(--fg); font-size:12.5px; line-height:1.5; }
.cu-note :deep(svg) { flex:none; margin-top:2px; color:var(--warn); }
.cu-card { border:1px solid var(--line); border-radius:12px; background:var(--bg); overflow:hidden; animation:rise-in var(--t) var(--ease-out); }
.cu-perm { display:flex; align-items:center; gap:10px; min-height:52px; padding:8px 10px 8px 12px; }
.cu-perm + .cu-perm { border-top:1px solid var(--line); }
.cu-icon { flex:none; display:grid; place-items:center; width:28px; height:28px; border-radius:8px; background:color-mix(in srgb, var(--warn) 13%, transparent); color:var(--warn); transition:background-color var(--t), color var(--t); }
.cu-icon.ok { background:color-mix(in srgb, var(--ok) 12%, transparent); color:var(--ok); }
.cu-text { flex:1; min-width:0; display:grid; }
.cu-text strong { font-size:13px; font-weight:550; }
.cu-text small { overflow:hidden; white-space:nowrap; text-overflow:ellipsis; padding:0; font-size:11.5px; color:var(--fg-3); }
.cu-state { flex:none; display:inline-flex; align-items:center; gap:3px; height:20px; padding:0 7px; border-radius:10px; font-size:11.5px; font-weight:500; }
.cu-state.ok { color:var(--ok); background:color-mix(in srgb, var(--ok) 10%, transparent); }
.cu-state.missing { color:var(--warn); background:color-mix(in srgb, var(--warn) 12%, transparent); }
.cu-btn { flex:none; height:26px; padding:0 10px; font-size:12px; }
.cu-foot { display:flex; align-items:center; gap:12px; padding:10px 12px; border-top:1px solid var(--line); background:var(--bg-elev); font-size:12px; line-height:1.5; color:var(--fg-2); }
.cu-foot span { flex:1; min-width:0; }
@media (prefers-reduced-motion: reduce) { .spin { animation:none; } }
.settings-page { position:absolute; inset:0; z-index:40; display:grid; grid-template-columns:max(var(--sidebar-width, 220px), 210px) minmax(0,1fr); color:var(--fg); background:var(--bg-side); }
.drag { flex:none; height:46px; }
nav { display:flex; flex-direction:column; min-height:0; overflow-y:auto; padding:0 10px 14px; }
.back { display:flex; align-items:center; gap:8px; width:100%; margin-bottom:10px; padding:7px 10px; border-radius:8px; font-size:13px; color:var(--fg-2); text-align:left; }
.back:hover { background:var(--bg-hover); color:var(--fg); }
.back:focus-visible { outline:2px solid var(--focus-ring); outline-offset:-2px; }
.search { display:flex; align-items:center; gap:7px; padding:6px 9px; border:1px solid var(--line); border-radius:8px; background:var(--bg-elev); margin-bottom:12px; color:var(--fg-2); }
.search input:lang(en):placeholder-shown::-webkit-search-cancel-button { display:none; }
.search:focus-within { border-color:var(--line-strong); }
.search input { width:100%; min-width:0; background:transparent; border:0; outline:0; font-size:12.5px; user-select:text; }
.nav-group { flex:none; padding:14px 10px 4px; font-size:11.5px; font-weight:600; color:var(--fg-3); }
.nav-item { flex:none; display:flex; align-items:center; gap:9px; width:100%; padding:8px 10px; border-radius:8px; font-size:13px; text-align:left; color:var(--fg-2); }
.nav-item:hover { background:var(--bg-hover); }
.nav-item[aria-current] { background:var(--bg-active); color:var(--fg); font-weight:600; }
/* The same card as the conversation. */
.pane { display:flex; flex-direction:column; min-width:0; min-height:0; overflow:hidden; }
.pane > .drag { height:34px; }
.settings-content { flex:1; min-height:0; overflow:auto; padding:4px 40px 48px; }
.inner { max-width:880px; margin:0 auto; }
h3 { font-size:24px; line-height:1.3; margin-bottom:10px; font-weight:650; }
section + section { margin-top:25px; }
.results-title { font-size:12px; color:var(--fg-2); margin-bottom:16px; }
.row { display:grid; grid-template-columns:minmax(0,1fr) auto; gap:14px; align-items:center; padding:17px 0; border-bottom:1px solid var(--line); }
.row-text { min-width:0; }
h4, h5 { font-size:13.5px; font-weight:550; }
.part { margin:28px 0 0; font-size:16px; font-weight:650; }
.section-heading + .part { margin-top:14px; }
h5 { margin:0; }
h5 + p { margin:4px 0 0; }
/* Shared by every row that picks a model. What is right of the model box leaves room for the
   second menu of the worker models (UiSelect SUB_WIDTH). */
.settings-page { --pick-row:min(256px,38%) minmax(0,1fr);--pick-boxes:minmax(0,1.1fr) minmax(0,1fr); }
.row.picks { grid-template-columns:var(--pick-row); }
p { color:var(--fg-2); font-size:12px; line-height:1.55; margin-top:4px; }
.row.stacked { grid-template-columns:minmax(0,1fr); gap:9px; }
.row.group { padding:14px 0 10px; border-bottom:0; }
.row.group + .row.group { margin-top:12px; }
.options { display:flex; border:1px solid var(--line); border-radius:7px; padding:2px; gap:2px; background:var(--bg-soft); }
.options label { position:relative; min-width:30px; flex:1 0 auto; text-align:center; }
@media (max-width:900px) { .row:has(.options) { grid-template-columns:minmax(0,1fr); } .options { justify-self:start; flex-wrap:wrap; max-width:100%; } }
.options input { position:absolute; opacity:0; inset:0; width:100%; height:100%; margin:0; }
.options span { display:block; padding:3px 7px; color:var(--fg-2); font-size:12px; border-radius:5px; }
input:checked + span { color:var(--fg); }
input:focus-visible + span { outline:2px solid var(--focus-ring); }
small { color:var(--fg-2); }
.command { display:flex; justify-content:space-between; align-items:center; gap:12px; padding:8px 0; }
.command + .command { border-top:1px solid var(--line); }
.commands-empty { margin:0;color:var(--fg-3);font-size:12.5px; }
.command div { min-width:0; overflow-wrap:anywhere; }
code { font:12px var(--mono); user-select:text; }
small { font-size:11px; padding-left:6px; }
.command button { flex:none; height:25px; font-size:12px; }
@media(max-width:780px) { .row.picks { grid-template-columns:minmax(0,1fr); } .settings-page { grid-template-columns:170px minmax(0,1fr); } .settings-content { padding:4px 18px 32px; } .row { gap:10px; } }
</style>
