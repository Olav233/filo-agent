<script setup>
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import { invoke } from "@tauri-apps/api/core";
import { coreConversation, coreOnScreen, coreReconnectMcp, coreToast } from "../lib/coreDesktop.js";
import { commandServers, loadCapabilities, serverStatus } from "../lib/coreCapabilities.js";
import { chooseMcpServer } from "../lib/mcpCommands.js";
import { tr } from "../lib/i18n.js";

const props = defineProps({ command: { type: Object, required: true } });
const emit = defineEmits(["close"]);
const { action, name, threadId, projectId } = props.command;
const here = coreConversation(() => threadId);
const panel = ref(null), rows = ref([]), auth = ref(new Map());
const busy = ref("loading"), error = ref(""), confirm = ref("");
const loginId = ref("");
let disposed = false;
const current = () => !disposed && coreOnScreen(threadId) && here.project?.id === projectId;
const target = server => ({ projectId, server });
const exposure = computed(() => ({
  direct: tr('直接提供'), deferred: tr('按需加载'), codemode: tr('代码调用'), hidden: tr('隐藏工具'),
}));
const labels = computed(() => ({ login: tr('账号授权'), logout: tr('退出登录'), reconnect: tr('重新连接') }));
const title = computed(() => action === "status" ? tr('MCP 服务器') : "MCP · " + labels.value[action]);
const canUse = (server, op) => server.enabled && server.status === "ready" && (op === "reconnect" || server.oauthAvailable);
function authLabel(server) {
  const value = auth.value.get(server.name);
  if (value === "authorized") return tr('已授权');
  if (value === "authorizing") return tr('正在授权…');
  if (value === "unavailable") return tr('无法读取授权状态');
  return value === "authorization_required" && server.connection !== "authorization_required" ? tr('需要授权') : "";
}
function describe(server) {
  return [server.transport, serverStatus(server), exposure.value[server.exposure] || tr('自动'),
    canUse(server, "login") && authLabel(server)].filter(Boolean).join(" · ");
}
function close() {
  if (!busy.value || busy.value === "loading") emit("close");
}
async function cancel() {
  if (!loginId.value) return close();
  try {
    await invoke("preview_mcp_oauth_cancel", { loginId: loginId.value });
  } catch (e) { error.value = e.message || String(e); }
}
async function run(server, op) {
  if (!current() || busy.value) return;
  error.value = "";
  if (op === "logout" && confirm.value !== server) {
    confirm.value = server;
    return;
  }
  confirm.value = "";
  busy.value = op;
  try {
    if (op === "reconnect") {
      const result = await coreReconnectMcp(threadId, projectId, server);
      if (result?.connection !== "connected") {
        throw new Error(result?.connection === "authorization_required" ? tr('需要授权') : tr('无法连接 MCP 服务器 {0}', server));
      }
      coreToast(server + " · " + serverStatus({ ...result, enabled: true }));
    } else if (op === "login") {
      loginId.value = crypto.randomUUID();
      await invoke("preview_mcp_oauth_login", { ...target(server), loginId: loginId.value });
      coreToast(server + " · " + tr('授权成功'));
    } else {
      await invoke("preview_mcp_oauth_logout", target(server));
      coreToast(server + " · " + tr('已退出登录'));
    }
    if (current()) emit("close");
  } catch (e) {
    if (current()) error.value = e.message || String(e);
  } finally {
    loginId.value = busy.value = "";
    await loadCapabilities();
  }
}
async function refresh(autoSelect = false) {
  busy.value = "loading";
  error.value = confirm.value = "";
  rows.value = [];
  try {
    const servers = await commandServers(threadId, projectId);
    if (!current()) return;
    const { choices, selected } = action === "status" ? { choices: servers } : chooseMcpServer(servers, action, name);
    if (!choices.length && action !== "status") {
      error.value = name ? tr('此项目无法使用 MCP 服务器 {0}', name)
        : action === "reconnect" ? tr('没有可重新连接的 MCP 服务器。') : tr('没有可授权的 MCP 服务器。');
      return;
    }
    const states = await Promise.all(choices.filter(s => canUse(s, "login")).map(async s => {
      try { return [s.name, await invoke("preview_mcp_oauth_status", target(s.name))]; }
      catch { return [s.name, "unavailable"]; }
    }));
    if (!current()) return;
    auth.value = new Map(states);
    rows.value = choices;
    if (selected && autoSelect) {
      busy.value = "";
      await run(selected.name, action);
    }
  } catch (e) { error.value = e.message || String(e); }
  finally { busy.value = ""; }
}
onMounted(() => {
  panel.value.showModal();
  refresh(true);
});
onBeforeUnmount(() => {
  disposed = true;
  panel.value?.close();
  if (loginId.value) invoke("preview_mcp_oauth_cancel", { loginId: loginId.value }).catch(() => {});
});
</script>

<template>
  <dialog ref="panel" class="mcp-command" :aria-label="title" @cancel.prevent="cancel" @keydown.stop>
    <header>
      <h3>{{ title }}</h3>
      <button type="button" class="btn" :disabled="!!busy && busy !== 'loading' && !loginId" @click="cancel">{{ loginId ? tr('取消授权') : tr('关闭') }}</button>
    </header>
    <p v-if="error" role="alert">{{ error }} <button type="button" class="btn" :disabled="!!busy" @click="refresh()">{{ tr('刷新 MCP 服务器') }}</button></p>
    <p v-if="busy" role="status">{{ busy === 'login' ? tr('正在授权…') : busy === 'reconnect' ? tr('正在重连…') : busy === 'logout' ? tr('正在退出…') : tr('正在读取…') }}</p>
    <p v-else-if="!error && !rows.length">{{ tr('没有已配置的 MCP 服务器。') }}</p>
    <div v-for="s in rows" :key="s.name" class="server">
      <div class="info"><strong>{{ s.name }}</strong><small>{{ describe(s) }}</small></div>
      <template v-if="confirm === s.name">
        <button type="button" class="btn" @click="confirm = ''">{{ tr('取消') }}</button>
        <button type="button" class="btn danger" @click="run(s.name, 'logout')">{{ tr('确认退出') }}</button>
      </template>
      <template v-else-if="!confirm">
        <button v-if="action !== 'status'" type="button" class="btn" :disabled="!!busy || (action === 'reconnect' && !here.ready)" @click="run(s.name, action)">{{ labels[action] }}</button>
        <template v-else>
          <button v-if="canUse(s, 'login')" type="button" class="btn" :disabled="!!busy" @click="run(s.name, 'login')">{{ auth.get(s.name) === 'authorized' ? tr('重新授权') : tr('账号授权') }}</button>
          <button v-if="auth.get(s.name) === 'authorized'" type="button" class="btn" :disabled="!!busy" @click="run(s.name, 'logout')">{{ tr('退出登录') }}</button>
          <button v-if="canUse(s, 'reconnect')" type="button" class="btn" :disabled="!!busy || !here.ready" @click="run(s.name, 'reconnect')">{{ tr('重新连接') }}</button>
        </template>
      </template>
    </div>
  </dialog>
</template>

<style scoped>
.mcp-command { width:min(540px,calc(100vw - 32px));max-height:80vh;padding:14px 18px;border:1px solid var(--line);border-radius:14px;background:var(--bg-elev);color:var(--fg);box-shadow:var(--shadow);margin:auto; }
.mcp-command::backdrop { background:rgba(0,0,0,.28); }
header,.server { display:flex;align-items:center;gap:8px;flex-wrap:wrap; }
header { justify-content:space-between;margin-bottom:10px; }
h3 { font-size:15px;margin:0; }
.server { padding:10px 0;border-top:1px solid var(--line);font-size:13px; }
.info { flex:1;min-width:140px;overflow-wrap:anywhere; }
small,p { color:var(--fg-3);font-size:12px;display:block;margin:4px 0 0; }
p { padding:6px 0;overflow-wrap:anywhere; }
[role="alert"] { color:var(--err); }
</style>
