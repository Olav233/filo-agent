<script setup>
import { computed, ref, watch } from "vue";
import { invoke } from "@tauri-apps/api/core";
import { coreActiveProject, coreToast } from "../lib/coreDesktop.js";
import { catalogFor, catalogs, loadCapabilities, serverStatus, setServer } from "../lib/coreCapabilities.js";
import { tr } from "../lib/i18n.js";
import UiSelect from "./UiSelect.vue";
import Icon from "./Icon.vue";

const scope = ref("");
const scopeOptions = computed(() => [{ value: "", label: tr('个人') },
  ...catalogs.projects.filter(p => p.trusted).map(p => ({ value: p.id, label: p.name }))]);
const servers = computed(() => catalogFor(scope.value).mcp);
const policies = computed(() => [
  { value: "direct", label: tr('直接提供') }, { value: "deferred", label: tr('按需加载') },
  { value: "codemode", label: tr('代码调用') }, { value: "hidden", label: tr('隐藏工具') },
]);
const busy = ref("");
const error = ref("");
const auth = ref({});
const pendingLogin = ref(null);
const signingOut = ref("");
const currentProject = coreActiveProject.value?.id;
if (currentProject && scopeOptions.value.some(p => p.value === currentProject)) scope.value = currentProject;
watch(scopeOptions, options => { if (!options.some(p => p.value === scope.value)) scope.value = ""; });
watch(scope, () => { signingOut.value = ""; error.value = ""; });
const target = server => ({ server, projectId: scope.value || null });
let revision = 0;
async function refreshAuth() {
  const id = ++revision;
  const result = {};
  await Promise.all(servers.value.filter(s => s.enabled && s.oauthAvailable).map(async s => {
    try { result[s.name] = await invoke("preview_mcp_oauth_status", target(s.name)); }
    catch { result[s.name] = "unavailable"; }
  }));
  if (revision === id) auth.value = result;
}
watch([servers, scope], refreshAuth, { immediate: true });
async function act(name, action) {
  if (busy.value) return;
  busy.value = name;
  error.value = signingOut.value = "";
  try { await action(); }
  catch (e) { error.value = e.message || String(e); }
  finally { busy.value = ""; }
}
function toggle(server, event) {
  const enabled = event.target.checked;
  event.target.checked = server.enabled;
  act(server.name, () => setServer(scope.value || null, server.name, { enabled }));
}
async function authorize(server, logout = false) {
  await act(server, async () => {
    try {
      if (logout) await invoke("preview_mcp_oauth_logout", target(server));
      else {
        const loginId = crypto.randomUUID();
        pendingLogin.value = { loginId, server };
        await invoke("preview_mcp_oauth_login", { ...target(server), loginId });
      }
      coreToast(logout ? tr('已退出登录') : tr('授权成功'));
      await loadCapabilities();
    } finally {
      pendingLogin.value = null;
      await refreshAuth();
    }
  });
}
async function cancelLogin() {
  try { await invoke("preview_mcp_oauth_cancel", { loginId: pendingLogin.value.loginId }); }
  catch (e) { error.value = e.message || String(e); }
}
</script>

<template>
  <div class="mcp">
    <div class="tools">
      <UiSelect v-model="scope" :label="tr('设置范围')" :options="scopeOptions" :disabled="!!busy" size="sm" />
      <button class="icon-btn" type="button" :aria-label="tr('刷新 MCP 服务器')" :disabled="!!busy || catalogs.loading" @click="loadCapabilities"><Icon name="refresh" :size="14"/></button>
    </div>
    <p v-if="error" class="error" role="alert">{{ error }}</p>
    <p v-if="!servers.length" class="empty">{{ catalogs.loading ? tr('正在读取…') : tr('没有已配置的 MCP 服务器。') }}</p>
    <div v-for="s in servers" :key="s.name" class="server">
      <div class="summary">
        <div class="info">
          <strong>{{ s.name }}</strong>
          <small>{{ [s.transport, serverStatus(s), s.description].filter(Boolean).join(" · ") }}</small>
        </div>
        <UiSelect :label="tr('{0} 的工具提供方式', s.name)" :disabled="!!busy || !s.enabled" :model-value="s.exposure || ''" size="sm"
          :placeholder="tr('自动')" :options="policies" @change="exposure => act(s.name, () => setServer(scope || null, s.name, { exposure }))"/>
        <input class="switch" type="checkbox" role="switch" :aria-label="tr('启用 {0}', s.name)" :checked="s.enabled" :disabled="!!busy" @change="toggle(s, $event)"/>
      </div>
      <div v-if="s.oauthAvailable && s.enabled" class="account">
        <button v-if="pendingLogin?.server === s.name" class="btn" type="button" @click="cancelLogin">{{ tr('取消授权') }}</button>
        <template v-else-if="signingOut === s.name">
          <button class="btn" type="button" @click="signingOut = ''">{{ tr('取消') }}</button>
          <button class="btn danger" type="button" @click="authorize(s.name, true)">{{ tr('确认退出') }}</button>
        </template>
        <template v-else>
          <span v-if="auth[s.name] === 'unavailable'">{{ tr('无法读取授权状态') }}</span>
          <button class="btn" type="button" :disabled="!!busy" @click="authorize(s.name)">{{ auth[s.name] === 'authorized' ? tr('重新授权') : tr('账号授权') }}</button>
          <button v-if="auth[s.name] === 'authorized'" class="btn" type="button" :disabled="!!busy" @click="signingOut = s.name">{{ tr('退出登录') }}</button>
        </template>
      </div>
    </div>
  </div>
</template>

<style scoped>
.mcp { border:1px solid var(--line); border-radius:12px; background:var(--bg); }
.summary,.tools,.account { display:flex; align-items:center; gap:10px; flex-wrap:wrap; }
.tools { justify-content:space-between; padding:7px 12px; }
.server { border-top:1px solid var(--line); padding:9px 12px; }
.info { flex:1; min-width:85px; overflow-wrap:anywhere; }
.info strong { font-size:13px; font-weight:550; }
.info small { display:block; font-size:11.5px; color:var(--fg-3); }
.account { justify-content:flex-end; font-size:12px; margin-top:6px; }
.empty,.error { font-size:12px; padding:0 12px 10px; color:var(--fg-3); margin:0; }
.error { color:var(--err); overflow-wrap:anywhere; }
</style>
