<script setup>
import { computed, nextTick, ref, watch } from "vue";
import { openUrl } from "@tauri-apps/plugin-opener";
import { tr } from "../lib/i18n.js";
import Icon from "./Icon.vue";
import {
  CORE_CHAT_GPT_USAGE_URL, core, coreChatGptCancel, coreChatGptLogin,
  coreChatGptRefresh, coreChatGptSelect, coreChatGptSignOut, coreDismissChatGptPlanConfirmation, coreToast,
} from "../lib/coreDesktop.js";

const expanded = ref(null), confirming = ref(null), action = ref(""), error = ref("");
const planAcknowledge = ref(null);
watch(() => core.chatGptPlanConfirmation, async value => {
  if (value) { await nextTick(); planAcknowledge.value?.focus(); }
}, { immediate:true });
const chatGpt = computed(() => core.settings.chatGpt);
const accounts = computed(() => chatGpt.value?.accounts || []);
const available = computed(() => chatGpt.value?.available === true);
const login = computed(() => core.chatGptLogin);
const controlsBusy = computed(() => !!action.value || !!login.value || core.settingsLoading);

function accountName(account) {
  const email = account.email || account.id;
  const duplicate = accounts.value.some(other => other.id !== account.id && other.email.toLowerCase() === account.email.toLowerCase());
  if (!duplicate) return email;
  const fragment = account.id.replace(/[^a-z0-9]/gi, "").slice(-6).toUpperCase() || account.id.slice(-6);
  return `${email} · #${fragment}`;
}
function statusMeta(account) {
  if (account.status === "connected") {
    return chatGpt.value?.activeId === account.id ? { tone:"ok", label:tr('使用中') } : { tone:"ok", label:tr('已连接') };
  }
  if (account.status === "needs-login") return { tone:"warn", label:tr('需要重新登录') };
  if (account.status === "plan-disabled") return { tone:"warn", label:tr('套餐不可用') };
  return { tone:"off", label:tr('不可用') };
}
function toggle(id) {
  if (action.value) return;
  expanded.value = expanded.value === id ? null : id;
  confirming.value = null;
}
async function startLogin(accountId = null) {
  if (login.value || action.value || !available.value) return;
  error.value = "";
  const promise = coreChatGptLogin(accountId);
  try { await promise; }
  catch { /* The Core-held error remains visible even if this view is reopened. */ }
}
async function cancelLogin() {
  const attempt = login.value;
  if (!attempt || attempt.cancelRequested) return;
  error.value = "";
  try { await coreChatGptCancel(attempt.attemptId); }
  catch (err) { error.value = String(err); }
}
async function perform(key, operation) {
  if (action.value || login.value) return;
  action.value = key;
  error.value = "";
  try { return await operation(); }
  catch (err) { error.value = String(err); }
  finally { action.value = ""; }
}
const select = accountId => perform(`select:${accountId}`, () => coreChatGptSelect(accountId));
const refresh = accountId => perform(`refresh:${accountId}`, async () => {
  await coreChatGptRefresh(accountId);
  coreToast(tr('模型目录已刷新'));
});
async function signOut(accountId) {
  const result = await perform(`sign-out:${accountId}`, () => coreChatGptSignOut(accountId));
  if (result) confirming.value = null;
}
async function manageUsage() {
  error.value = "";
  try { await openUrl(CORE_CHAT_GPT_USAGE_URL); }
  catch { error.value = tr('无法打开用量管理页面。'); }
}
</script>

<template>
  <section class="chatgpt-accounts" aria-labelledby="chatgpt-accounts-heading">
    <div class="group-head">
      <h4 id="chatgpt-accounts-heading">{{ tr('ChatGPT 套餐') }}</h4>
      <span v-if="core.settingsLoaded && !available" class="availability">{{ tr('当前不可用') }}</span>
      <button class="btn add-account" type="button" :disabled="!available || controlsBusy" :aria-busy="!!login && !login.accountId" @click="startLogin(null)">
        <Icon name="plus" :size="13"/>{{ tr('用 ChatGPT 登录') }}
      </button>
    </div>

    <div v-if="login" class="card login-flow" aria-busy="true">
      <p role="status"><span class="spinner" aria-hidden="true"></span>{{ tr('正在打开系统浏览器并等待授权…') }}</p>
      <button type="button" class="btn quiet" :disabled="login.cancelRequested" @click="cancelLogin">{{ login.cancelRequested ? tr('取消中…') : tr('取消认证') }}</button>
    </div>

    <div v-if="core.chatGptPlanConfirmation" class="confirm plan-confirm" role="alertdialog" aria-labelledby="chatgpt-plan-confirmation">
      <span><strong id="chatgpt-plan-confirmation">{{ tr('ChatGPT 套餐已连接') }}</strong><small>{{ tr('模型请求会使用 ChatGPT 套餐额度。') }}</small></span>
      <button type="button" class="btn" @click="manageUsage">{{ tr('管理用量') }}<span aria-hidden="true">↗</span></button>
      <button ref="planAcknowledge" type="button" class="btn primary" autofocus @click="coreDismissChatGptPlanConfirmation">{{ tr('知道了') }}</button>
    </div>

    <p v-if="core.chatGptNotice" class="host-notice" role="status">{{ core.chatGptNotice }}</p>

    <ul v-if="accounts.length" class="card list">
      <li v-for="account in accounts" :key="account.id" class="item" :class="{ open:expanded === account.id }" :aria-busy="action.endsWith(account.id)">
        <button class="row-head" type="button" :aria-expanded="expanded === account.id" :disabled="!!action && expanded !== account.id" @click="toggle(account.id)">
          <span class="avatar" aria-hidden="true"><Icon name="model" :size="16"/></span>
          <span class="who"><strong>{{ accountName(account) }}</strong><small>{{ tr('ChatGPT 套餐') }} · {{ account.models.length }} {{ tr('个模型') }}</small></span>
          <span class="pill" :class="statusMeta(account).tone"><i/>{{ statusMeta(account).label }}</span>
          <Icon class="chev" name="chevron" :size="13"/>
        </button>
        <div v-if="expanded === account.id" class="detail">
          <div v-if="confirming === account.id" class="confirm" role="alertdialog" :aria-label="tr('确认退出')">
            <span>{{ tr('退出使用 {0}？', accountName(account)) }}</span>
            <button type="button" class="btn" :disabled="controlsBusy" @click="confirming = null">{{ tr('保留') }}</button>
            <button type="button" class="btn danger" :disabled="controlsBusy" @click="signOut(account.id)">{{ action === `sign-out:${account.id}` ? tr('处理中') : tr('确认退出') }}</button>
          </div>
          <div v-else class="actions">
            <button type="button" class="btn" :class="{ primary:account.status !== 'connected' }" :disabled="!available || controlsBusy" @click="startLogin(account.id)">{{ account.status === 'connected' ? tr('重新授权') : tr('账号授权') }}</button>
            <button v-if="account.status === 'connected' && account.models.length && chatGpt.activeId !== account.id" type="button" class="btn primary" :disabled="controlsBusy" @click="select(account.id)">{{ action === `select:${account.id}` ? tr('处理中') : tr('使用此账号') }}</button>
            <button v-if="account.status === 'connected' && chatGpt.activeId === account.id && core.settings.provider" type="button" class="btn" :disabled="controlsBusy" @click="select(null)">{{ action === 'select:null' ? tr('处理中') : tr('使用兼容 API') }}</button>
            <button v-if="['connected', 'unavailable'].includes(account.status)" type="button" class="btn" :disabled="controlsBusy" @click="refresh(account.id)">{{ action === `refresh:${account.id}` ? tr('刷新中…') : tr('刷新模型') }}</button>
            <button type="button" class="btn" @click="manageUsage">{{ tr('管理用量') }}<span aria-hidden="true">↗</span></button>
            <span class="grow"></span>
            <button type="button" class="btn quiet logout" :disabled="controlsBusy" @click="confirming = account.id">{{ tr('退出登录') }}</button>
          </div>
        </div>
      </li>
    </ul>
    <p v-if="error || core.chatGptLoginError" class="error" role="alert">{{ error || core.chatGptLoginError }}</p>
  </section>
</template>

<style scoped>
.chatgpt-accounts { display:grid;gap:10px;min-width:0; }
.group-head { display:flex;align-items:center;gap:8px;min-height:30px; }
.group-head h4 { flex:1;margin:0;font-size:13.5px;font-weight:600; }
.availability { color:var(--fg-3);font-size:11.5px; }
.btn { font-size:12.5px; }
.card { border:1px solid var(--line);border-radius:12px;background:var(--bg-elev);overflow:hidden; }
.list { margin:0;padding:0;list-style:none; }
.item + .item { border-top:1px solid var(--line); }
.row-head { display:flex;align-items:center;gap:12px;width:100%;padding:11px 14px;text-align:left; }
button.row-head:hover:not(:disabled) { background:var(--bg-hover); }
button.row-head:focus-visible { outline:2px solid var(--focus-ring);outline-offset:-2px; }
button.row-head:disabled { opacity:.55; }
.avatar { flex:none;display:grid;place-items:center;width:32px;height:32px;border-radius:9px;background:var(--bg-soft);border:1px solid var(--line);color:var(--fg-2); }
.who { flex:1;min-width:0;display:grid; }
.who strong { font-size:13.5px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap; }
.who small { font-size:12px;color:var(--fg-3); }
.pill { flex:none;display:inline-flex;align-items:center;gap:6px;padding:2px 9px;border-radius:20px;font-size:11.5px;color:var(--fg-2);background:var(--bg-soft); }
.pill i { width:6px;height:6px;border-radius:50%;background:var(--fg-3); }
.pill.ok { color:var(--ok);background:color-mix(in srgb, var(--ok) 11%, transparent); }
.pill.ok i { background:var(--ok); }
.pill.warn { color:var(--warn);background:color-mix(in srgb, var(--warn) 13%, transparent); }
.pill.warn i { background:var(--warn); }
.chev { flex:none;color:var(--fg-3);transition:transform .15s; }
.open .chev { transform:rotate(90deg); }
.open .row-head { background:var(--bg); }
.detail { padding:4px 16px 16px 58px;background:var(--bg); }
.actions,.confirm { display:flex;align-items:center;gap:8px;flex-wrap:wrap; }
.grow { flex:1; }
.logout:hover:not(:disabled) { color:var(--err);background:var(--err-bg); }
.confirm { padding:10px 12px;border-radius:9px;background:var(--err-bg);font-size:12.5px; }
.confirm > span { flex:1;min-width:0; }
.plan-confirm { border:1px solid var(--line);border-radius:12px;background:var(--bg-elev); }
.plan-confirm > span { display:grid;gap:3px; }
.plan-confirm strong { font-size:12.5px;font-weight:600; }
.plan-confirm small { color:var(--fg-2);font-size:12px; }
.host-notice { margin:0;padding:8px 12px;border-radius:8px;background:var(--bg-soft);color:var(--fg-2);font-size:12px;overflow-wrap:anywhere; }
.login-flow { display:flex;align-items:center;justify-content:space-between;gap:12px;padding:10px 12px; }
.login-flow p { display:flex;align-items:center;gap:8px;margin:0;font-size:12px;color:var(--fg-2); }
.spinner { flex:none;width:12px;height:12px;border-radius:50%;border:2px solid var(--line-strong);border-top-color:var(--fg-2);animation:spin .8s linear infinite; }
@keyframes spin { to { transform:rotate(360deg); } }
.error { margin:0;padding:8px 12px;border-radius:8px;background:var(--err-bg);color:var(--err);font-size:12px;overflow-wrap:anywhere; }
@media (max-width:780px) { .detail { padding-left:16px; } }
@media (prefers-reduced-motion:reduce) { .spinner { animation:none; } .chev { transition:none; } }
</style>
