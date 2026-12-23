<script setup>
import { tr } from "../lib/i18n.js";
import { computed, nextTick, onMounted, onBeforeUnmount, ref, watch } from "vue";
import { Channel, invoke } from "@tauri-apps/api/core";
import { openUrl } from "@tauri-apps/plugin-opener";
import { state, navigationBusy, toast, updateProviders } from "../lib/store.js";
import Icon from "./Icon.vue";
import ProviderForm from "./ProviderForm.vue";
import { providerChoices, presetForProvider, supportsProviderLogin } from "../lib/providerPresets.js";
import { providerLogo } from "../lib/providerLogos.js";
import {
  CORE_CHAT_GPT_USAGE_URL, core, coreChatGptCancel, coreChatGptLogin, coreChatGptRefresh,
  coreChatGptSelect, coreChatGptSignOut, coreDesktop, coreDismissChatGptPlanConfirmation,
  coreLoadSettings,
} from "../lib/coreDesktop.js";

const docsUrl = "https://github.com/earendil-works/pi/blob/v1.7.0/packages/coding-agent/docs/providers.md";

// pi built-in providers come from the account sidecar; custom providers live in state.providers.
const rows = ref([]), action = ref(""), error = ref(""), confirming = ref(false), coreSaving = ref(false);
const prompt = ref(null), answer = ref(""), notice = ref(null), progress = ref(""), input = ref(null);
// The open row: { kind: "official" | "custom", id }. A custom row with id null is a new provider.
const expanded = ref(null);
const NEW_CORE_ACCOUNT = "chatgpt:new";
const NEW_CODEX_ACCOUNT = "chatgpt:codex-new";
const coreRowId = (accountId, route) => accountId ? `chatgpt:${accountId}` : route === "codex" ? NEW_CODEX_ACCOUNT : NEW_CORE_ACCOUNT;
const isNewAccount = id => id === NEW_CORE_ACCOUNT || id === NEW_CODEX_ACCOUNT;
const loginLabel = route => route === "codex" ? tr('Codex 方式') : tr('官方授权');
const coreAccounts = computed(() => core.settings.chatGpt?.accounts || []);
function accountName(account) {
  const email = account.email || account.id;
  const duplicate = coreAccounts.value.some(other => other.id !== account.id && other.route === account.route && other.email.toLowerCase() === account.email.toLowerCase());
  if (!duplicate) return email;
  const fragment = account.id.replace(/[^a-z0-9]/gi, "").slice(-6).toUpperCase() || account.id.slice(-6);
  return `${email} · #${fragment}`;
}
function coreAccountRow(account = null, route = account?.route || "official") {
  return {
    id:coreRowId(account?.id, route), route, coreAccountId:account?.id || null, coreAccount:account,
    name:account ? accountName(account) : route === "codex" ? "ChatGPT · Codex" : "ChatGPT", oauth:true, apiKey:false,
    stored:account ? "oauth" : null, configured:account?.status === "connected",
  };
}
const coreRows = computed(() => {
  const login = core.chatGptLogin;
  const id = login && !login.accountId ? coreRowId(null, login.route) : expanded.value?.id;
  const pending = isNewAccount(id) ? [coreAccountRow(null, id === NEW_CODEX_ACCOUNT ? "codex" : "official")] : [];
  return [...pending, ...coreAccounts.value.map(account => coreAccountRow(account))];
});
const providerRows = computed(() => coreDesktop ? coreRows.value : rows.value);
const hasSetup = p => coreDesktop ? !!p.coreAccount : !!(p.stored || p.configured);
const account = computed(() => expanded.value?.kind === "official" ? providerRows.value.find(p => p.id === expanded.value.id) : null);
const officialList = computed(() => providerRows.value.filter(p => hasSetup(p) || p.id === account.value?.id));
const preset = ref(null);
const candidates = computed(() => {
  if (coreDesktop) return [...(core.settings.chatGpt?.available && !core.chatGptLogin ? [coreAccountRow(), coreAccountRow(null, "codex")] : []), ...providerChoices];
  return rows.value.filter(p => !hasSetup(p));
});
function providerName(provider) {
  try { return new URL(provider.baseUrl).hostname || tr('自定义 API'); }
  catch { return tr('自定义 API'); }
}
const customList = computed(() => {
  if (!coreDesktop) return state.providers;
  return core.settings.providers.map(provider => ({
    ...provider, preset:presetForProvider(provider), name:provider.catalog?.name || providerName(provider),
    enabled:provider.catalog?.enabled !== false, models:provider.catalog?.models || [],
  }));
});
const creating = computed(() => expanded.value?.kind === "custom" && !expanded.value.id);
const isOpen = (kind, id) => expanded.value?.kind === kind && expanded.value.id === id;
const loading = computed(() => coreDesktop ? core.settingsLoading && !core.settingsLoaded : action.value === "list" && !rows.value.length);
const refreshing = computed(() => coreDesktop ? core.settingsLoading || action.value === "list" : action.value === "list");
const busy = computed(() => coreDesktop ? coreSaving.value || core.settingsLoading || !!action.value || !!core.chatGptLogin : !!action.value || navigationBusy.value);
const empty = computed(() => !officialList.value.length && !customList.value.length && !creating.value);
const initial = name => (name || "?").trim().slice(0, 1).toUpperCase();
const customKey = provider => provider.id;
const coreProviderSwitchReady = computed(() => !!core.settings.provider?.catalog?.enabled && core.settings.provider.catalog.models.some(model => model.enabled));
const rowButtons = new Map(), addTrigger = ref(null), emptyAdd = ref(null), addOrigin = ref("header");
const planAcknowledge = ref(null);
function setRowButton(el, id) { if (el) rowButtons.set(id, el); else rowButtons.delete(id); }
function providerSaved(id) { expanded.value = { kind:"custom", id }; }
function onProviderSaving(value) { if (coreDesktop) coreSaving.value = value; }

function accountMeta(p) {
  if (coreDesktop) {
    const account = p.coreAccount;
    if (!account) return { tone:"off", label:tr('未连接'), method:tr('账号授权') };
    if (account.status === "connected") return { tone:"ok", label:core.settings.chatGpt?.activeId === account.id ? tr('使用中') : tr('已连接'), method:tr('账号授权') };
    if (account.status === "needs-login") return { tone:"warn", label:tr('需要重新登录'), method:tr('账号授权') };
    if (account.status === "plan-disabled") return { tone:"warn", label:tr('套餐不可用'), method:tr('账号授权') };
    return { tone:"off", label:tr('不可用'), method:tr('账号授权') };
  }
  if (p.stored && !p.configured) return { tone:"warn", label:tr('待检查'), method:p.stored === "oauth" ? tr('账号授权') : tr('API 凭据') };
  if (p.stored === "oauth") return { tone:"ok", label:tr('已连接'), method:tr('账号授权') };
  if (p.stored) return { tone:"ok", label:tr('已连接'), method:tr('API 凭据') };
  if (p.configured) return { tone:"ok", label:tr('已连接'), method:tr('本机凭据') };
  return { tone:"off", label:tr('未连接'), method:"" };
}
function methods(p) {
  if (!coreDesktop) return [p.oauth && tr('账号授权'), p.apiKey && "API Key"].filter(Boolean).join(" / ") || tr('本机凭据');
  if (p.route) return p.route === "codex" ? tr('非官方接入 · 可查额度') : tr('官方授权');
  if (!p.method) return tr('账号授权');
  return !p.method.includes("OAuth") && supportsProviderLogin(p, core.settings.deviceLogins)
    ? tr('账号授权') + " / " + p.method : p.method;
}
const builtInLabel = () => coreDesktop ? tr('内置供应商') : tr('pi 内置');
function accountSubtitle(p) {
  if (!coreDesktop) return "";
  const method = loginLabel(p.route);
  if (!p.coreAccount) return `${tr('ChatGPT 套餐')} · ${method}`;
  const source = p.route === "codex" && p.coreAccount.catalogSource;
  const suffix = source === "builtin" ? tr('内置目录') : source === "cached" ? tr('缓存目录') : "";
  return [method, `${p.coreAccount.models.length} ${tr('个模型')}`, suffix].filter(Boolean).join(" · ");
}

function collapse() { expanded.value = null; confirming.value = false; }
async function closeEditor() {
  const current = expanded.value;
  collapse();
  if (!coreDesktop) return;
  await nextTick();
  const addButton = addOrigin.value === "empty" ? emptyAdd.value || addTrigger.value : addTrigger.value || emptyAdd.value;
  (current?.id ? rowButtons.get(current.id) : addButton)?.focus();
}
function toggle(kind, id) {
  if (coreDesktop && coreSaving.value) return;
  if (isOpen(kind, id)) return collapse();
  expanded.value = { kind, id };
  confirming.value = false;
  error.value = "";
}
watch(customList, list => {
  if (coreDesktop && coreSaving.value) return;
  if (expanded.value?.kind === "custom" && expanded.value.id && !list.some(p => customKey(p) === expanded.value.id)) collapse();
});
watch(coreAccounts, accounts => {
  if (!coreDesktop || expanded.value?.kind !== "official" || isNewAccount(expanded.value.id)) return;
  const accountId = expanded.value.id.slice("chatgpt:".length);
  if (!accounts.some(account => account.id === accountId)) collapse();
});
watch(() => core.chatGptLoginAttempt, attempt => {
  if (!coreDesktop || attempt?.status !== "completed" || !attempt.signedInAccountId) return;
  expanded.value = { kind:"official", id:coreRowId(attempt.signedInAccountId) };
});
watch(() => core.chatGptPlanConfirmation, async value => {
  if (value) { await nextTick(); planAcknowledge.value?.focus(); }
}, { immediate:true });

// Add menu
const menuOpen = ref(false), menuQuery = ref(""), menuRoot = ref(null), menuSearch = ref(null);
const menuCandidates = computed(() => {
  const term = menuQuery.value.trim().toLowerCase();
  return term ? candidates.value.filter(p => `${p.name} ${p.id} ${p.route ? methods(p) : ""}`.toLowerCase().includes(term)) : candidates.value;
});
function outside(e) { if (!menuRoot.value?.contains(e.target)) closeMenu(); }
async function openMenu(origin = "header") {
  addOrigin.value = origin;
  menuOpen.value = true; menuQuery.value = "";
  document.addEventListener("pointerdown", outside);
  await nextTick();
  (menuSearch.value || menuRoot.value?.querySelector(".menu-item:not(:disabled)"))?.focus();
}
function closeMenu(restore = false) {
  menuOpen.value = false;
  document.removeEventListener("pointerdown", outside);
  if (restore) {
    const trigger = coreDesktop && addOrigin.value === "empty"
      ? emptyAdd.value || addTrigger.value
      : addTrigger.value || menuRoot.value?.querySelector(".add-trigger");
    trigger?.focus();
  }
}
function onMenuKey(e) {
  if (!menuOpen.value || e.defaultPrevented || e.isComposing) return;
  if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); closeMenu(true); return; }
  if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
  const items = [...menuRoot.value.querySelectorAll(".menu-item:not(:disabled)")];
  if (!items.length) return;
  e.preventDefault();
  const at = items.indexOf(document.activeElement);
  items[at < 0 ? (e.key === "ArrowDown" ? 0 : items.length - 1) : (at + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length].focus();
}
function pickOfficial(id) {
  const item = coreDesktop && providerChoices.find(p => p.id === id);
  if (item) { pickCustom(item); return; }
  closeMenu();
  if (coreDesktop && isNewAccount(id)) {
    core.chatGptLoginError = "";
    core.chatGptNotice = "";
    error.value = "";
    confirming.value = false;
    expanded.value = { kind:"official", id };
    return;
  }
  toggle("official", id);
}
function pickCustom(item = null) { preset.value = item; closeMenu(); expanded.value = { kind:"custom", id:null }; confirming.value = false; }

// Built-in account jobs
let job, disposed = false;
function webUrl(value) {
  try {
    const url = new URL(value);
    if (url.protocol === "https:" || url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)) return url.href;
  } catch {}
}
async function open(value) {
  const url = webUrl(value);
  if (url) try { await openUrl(url); } catch { error.value = tr('无法打开浏览器，请复制下方地址。'); }
}
function clearStep() {
  prompt.value = notice.value = null;
  answer.value = progress.value = "";
}
function coreLoginFor(p) {
  const login = core.chatGptLogin;
  return !!login && (login.accountId || null) === (p.coreAccountId || null);
}
async function cancel() {
  if (coreDesktop) {
    const attempt = core.chatGptLogin;
    if (!attempt || attempt.cancelRequested) return;
    error.value = "";
    try { await coreChatGptCancel(attempt.attemptId); }
    catch (err) { error.value = err?.message || String(err); }
    return;
  }
  const current = job;
  if (!current) return;
  job = null;
  clearStep();
  try { await invoke("account_cancel", { id:current.id }); }
  finally {
    if (current.mutating) state.authenticating = false;
    if (!disposed) action.value = "";
  }
}
async function refresh() {
  error.value = "";
  if (coreDesktop) {
    if (busy.value) return;
    const accountIds = coreAccounts.value.filter(account => ["connected", "unavailable"].includes(account.status)).map(account => account.id);
    action.value = "list";
    try {
      const results = await Promise.allSettled(accountIds.map(accountId => coreChatGptRefresh(accountId)));
      await coreLoadSettings();
      const messages = [...new Set(results.filter(result => result.status === "rejected").map(result => result.reason?.message || String(result.reason)))];
      if (messages.length) error.value = messages.join("；");
    } finally { action.value = ""; }
    return;
  }
  try { await updateProviders(undefined, { network:false }); }
  catch (err) { toast(err.message || tr('模型列表刷新失败。'), "warning"); }
  await run("list");
}
async function performCore(key, operation) {
  if (busy.value) return;
  action.value = key; error.value = "";
  try { return await operation(); }
  catch (err) { error.value = err?.message || String(err); }
  finally { action.value = ""; }
}
const selectCore = accountId => performCore(`select:${accountId}`, () => coreChatGptSelect(accountId));
async function manageUsage() {
  error.value = "";
  try { await openUrl(CORE_CHAT_GPT_USAGE_URL); }
  catch { error.value = tr('无法打开用量管理页面。'); }
}
async function run(kind, method = "") {
  if (coreDesktop) {
    const accountId = account.value?.coreAccountId || null;
    if (kind === "login") {
      if (busy.value || !core.settings.chatGpt?.available) return;
      error.value = "";
      try { await coreChatGptLogin(accountId, account.value?.route); } catch { /* Core retains the error across settings views. */ }
    } else if (kind === "logout") {
      const result = await performCore("logout", () => coreChatGptSignOut(accountId));
      if (result) {
        collapse();
        await nextTick();
        if (document.activeElement === document.body) addTrigger.value?.focus();
      }
    }
    return;
  }
  if (job || disposed || (kind !== "list" && navigationBusy.value)) return;
  const current = { id:crypto.randomUUID(), mutating:kind !== "list", provider:account.value?.id || "" };
  job = current;
  if (current.mutating) state.authenticating = true;
  confirming.value = false;
  action.value = kind;
  error.value = "";
  clearStep();
  const events = new Channel();
  events.onmessage = async e => {
    if (job !== current || disposed) return;
    if (e.type === "notice") {
      if (["auth_url", "device_code"].includes(e.event.type) || (e.event.type === "info" && !notice.value?.url && !notice.value?.verificationUri)) notice.value = e.event;
      else progress.value = e.event.message;
      return;
    }
    if (e.type === "dismiss") {
      if (prompt.value?.id === e.id) { prompt.value = null; answer.value = ""; }
      return;
    }
    if (e.type === "prompt") {
      answer.value = "";
      prompt.value = { ...e.field, id:e.id };
      await nextTick(); input.value?.focus();
      return;
    }
    if (current.mutating) state.authenticating = false;
    clearStep();
    if (e.type === "done") {
      try { await updateProviders(undefined, { provider:current.provider, network:kind === "login" }); }
      catch (err) { toast(err.message || tr('请刷新模型列表。'), "warning"); }
    }
    if (disposed || job !== current) return;
    job = null; action.value = "";
    if (e.type === "providers") {
      rows.value = e.rows;
      state.officialProviderNames = Object.fromEntries(e.rows.map(p => [p.id, p.name]));
    } else if (e.type === "error") error.value = e.message;
    else if (e.type === "done") {
      if (kind === "logout") collapse();
      toast(kind === "logout" ? tr('已移除本机保存的凭据') : tr('已保存登录凭据'));
      run("list");
    }
  };
  try {
    await invoke("account_start", { id:current.id, action:kind, provider:current.provider, method, events });
    if (disposed || job !== current) await invoke("account_cancel", { id:current.id });
  } catch (err) {
    if (job === current) {
      if (current.mutating) state.authenticating = false;
      job = null; action.value = ""; error.value = String(err);
    }
  }
}
async function submit(value) {
  if (!job || !prompt.value) return;
  const id = job.id, promptId = prompt.value.id;
  prompt.value = null; answer.value = "";
  try { await invoke("account_reply", { id, promptId, value }); }
  catch { error.value = tr('提交失败，请取消后重试。'); }
}
onMounted(() => {
  if (coreDesktop) {
    coreLoadSettings();
    const attempt = core.chatGptLoginAttempt;
    if (core.chatGptLogin) expanded.value = { kind:"official", id:coreRowId(core.chatGptLogin.accountId, core.chatGptLogin.route) };
    else if (attempt?.status === "completed" && attempt.signedInAccountId) {
      expanded.value = { kind:"official", id:coreRowId(attempt.signedInAccountId) };
    } else if (attempt?.status === "failed") {
      expanded.value = { kind:"official", id:coreRowId(attempt.accountId, attempt.route) };
    }
  } else run("list");
});
onBeforeUnmount(() => { disposed = true; closeMenu(); if (!coreDesktop) cancel(); });
</script>

<template>
  <section class="providers" aria-labelledby="providers-heading">
    <div class="group-head">
      <h4 id="providers-heading">{{ tr('供应商') }}</h4>
      <button class="icon-btn" type="button" :aria-label="tr('刷新供应商与模型')" :title="tr('刷新')" :class="{ spinning:refreshing }" :aria-busy="refreshing" :disabled="busy" @click="refresh"><Icon name="refresh" :size="15"/></button>
      <div ref="menuRoot" class="add" @keydown="onMenuKey">
        <button ref="addTrigger" class="btn add-trigger" type="button" aria-haspopup="menu" :aria-expanded="menuOpen" :disabled="busy"
          @click="menuOpen ? closeMenu() : openMenu('header')"><Icon name="plus" :size="13"/>{{ tr('添加供应商') }}</button>
        <div v-if="menuOpen" class="menu" role="menu" :aria-label="tr('添加供应商')">
          <input v-if="candidates.length > 6" ref="menuSearch" v-model="menuQuery" class="input menu-search" type="search" :placeholder="tr('搜索内置供应商')" :aria-label="tr('搜索内置供应商')"/>
          <div class="menu-scroll">
            <div class="menu-label">{{ builtInLabel() }}</div>
            <button v-for="p in menuCandidates" :key="p.id" class="menu-item" type="button" role="menuitem" @click="pickOfficial(p.id)">
              <span v-if="providerLogo(p)" class="avatar sm logo" aria-hidden="true" v-html="providerLogo(p)"></span><span v-else class="avatar sm" aria-hidden="true">{{ initial(p.name) }}</span>
              <span class="menu-text"><span>{{ p.name }}</span><small>{{ methods(p) }}</small></span>
            </button>
            <p v-if="!menuCandidates.length" class="menu-empty">{{ menuQuery ? tr('没有匹配的供应商') : providerRows.length ? tr('内置供应商均已连接') : coreDesktop && core.settingsLoaded ? tr('当前不可用') : tr('正在读取…') }}</p>
          </div>
          <div class="menu-label sep">{{ tr('自定义') }}</div>
          <button class="menu-item" type="button" role="menuitem" :disabled="coreDesktop && busy" @click="pickCustom()">
            <span class="avatar sm custom" aria-hidden="true"><Icon name="plus" :size="12"/></span>
            <span class="menu-text"><span>{{ tr('兼容 API 服务') }}</span><small>{{ tr('OpenAI / Anthropic 接口格式') }}</small></span>
          </button>
        </div>
      </div>
    </div>

    <div v-if="loading" class="card placeholder" role="status">{{ tr('正在读取供应商…') }}</div>
    <div v-else-if="empty" class="empty">
      <span class="empty-icon" aria-hidden="true"><Icon name="model" :size="18"/></span>
      <strong>{{ tr('还没有可用的供应商') }}</strong>
      <p>{{ coreDesktop ? tr('登录内置供应商，或接入兼容 OpenAI / Anthropic 接口的服务。') : tr('登录 pi 内置供应商，或接入兼容 OpenAI / Anthropic 接口的服务。') }}</p>
      <button ref="emptyAdd" type="button" class="btn primary" :disabled="busy" @click.stop="openMenu('empty')"><Icon name="plus" :size="13"/>{{ tr('添加供应商') }}</button>
    </div>

    <ul v-else class="card list">
      <li v-if="creating" class="item open">
        <div class="row-head static">
          <span v-if="preset && providerLogo(preset)" class="avatar logo" aria-hidden="true" v-html="providerLogo(preset)"></span>
          <span v-else-if="preset" class="avatar" aria-hidden="true">{{ initial(preset.name) }}</span>
          <span v-else class="avatar custom" aria-hidden="true"><Icon name="plus" :size="14"/></span>
          <span class="who"><strong>{{ preset?.name || tr('新供应商') }}</strong><small>{{ preset ? tr('内置供应商') : tr('自定义 API') }}</small></span>
        </div>
        <div class="detail"><ProviderForm :key="preset?.id || 'custom'" :preset="preset" @saved="providerSaved" @close="closeEditor" @saving="onProviderSaving"/></div>
      </li>

      <li v-for="p in officialList" :key="'o:' + p.id" class="item" :class="{ open:isOpen('official', p.id) }">
        <button class="row-head" type="button" :aria-expanded="isOpen('official', p.id)" :disabled="coreDesktop ? busy && !isOpen('official', p.id) : !!action && !isOpen('official', p.id)" @click="toggle('official', p.id)">
          <span v-if="providerLogo(p)" class="avatar logo" aria-hidden="true" v-html="providerLogo(p)"></span><span v-else class="avatar" aria-hidden="true">{{ initial(p.name) }}</span>
          <span class="who"><strong>{{ p.name }}</strong><small v-if="coreDesktop">{{ accountSubtitle(p) }}</small><small v-else>{{ tr('pi 内置') }}<template v-if="accountMeta(p).method"> · {{ accountMeta(p).method }}</template></small></span>
          <span class="pill" :class="accountMeta(p).tone"><i/>{{ accountMeta(p).label }}</span>
          <Icon class="chev" name="chevron" :size="13"/>
        </button>
        <div v-if="isOpen('official', p.id)" class="detail">
          <template v-if="!coreLoginFor(p) && (coreDesktop || action !== 'login')">
            <div v-if="coreDesktop && core.chatGptPlanConfirmation?.accountId === p.coreAccountId" class="confirm" role="alertdialog" :aria-label="tr('ChatGPT 套餐已连接')">
              <span>{{ tr('模型请求会使用 ChatGPT 套餐额度。') }}</span>
              <button type="button" class="btn" @click="manageUsage">{{ tr('管理用量') }}<span aria-hidden="true">↗</span></button>
              <button ref="planAcknowledge" type="button" class="btn primary" @click="coreDismissChatGptPlanConfirmation">{{ tr('知道了') }}</button>
            </div>
            <div v-else-if="confirming" class="confirm" role="alertdialog" :aria-label="coreDesktop ? tr('确认退出') : tr('确认移除凭据')">
              <span>{{ coreDesktop ? tr('退出使用 {0}？', p.name) : tr('移除 {0} 保存在本机的凭据？', p.name) }}</span>
              <button type="button" class="btn" :disabled="busy" @click="confirming = false">{{ tr('保留') }}</button>
              <button type="button" class="btn danger" :disabled="busy" @click="run('logout')">{{ coreDesktop && action === 'logout' ? tr('处理中') : coreDesktop ? tr('确认退出') : tr('确认移除') }}</button>
            </div>
            <div v-else class="actions">
              <template v-if="coreDesktop">
                <button class="btn" :class="{ primary:p.coreAccount?.status !== 'connected' }" type="button" :disabled="!core.settings.chatGpt?.available || busy" @click="run('login','oauth')">{{ p.coreAccount?.status === 'connected' ? tr('重新授权') : p.route === 'codex' ? tr('用 Codex 登录') : tr('用 ChatGPT 登录') }}</button>
                <button v-if="p.coreAccount?.status === 'connected' && p.coreAccount.models.length && core.settings.chatGpt?.activeId !== p.coreAccountId" type="button" class="btn primary" :disabled="busy" @click="selectCore(p.coreAccountId)">{{ action === `select:${p.coreAccountId}` ? tr('处理中') : tr('使用此账号') }}</button>
                <button v-if="p.coreAccount?.status === 'connected' && core.settings.chatGpt?.activeId === p.coreAccountId && coreProviderSwitchReady" type="button" class="btn" :disabled="busy" @click="selectCore(null)">{{ action === 'select:null' ? tr('处理中') : tr('使用兼容 API') }}</button>
              </template>
              <template v-else>
                <button v-if="p.oauth" class="btn" :class="{ primary:!hasSetup(p) }" type="button" :disabled="navigationBusy || !!action" @click="run('login','oauth')">{{ p.stored === 'oauth' ? tr('重新授权') : tr('账号授权') }}</button>
                <button v-if="p.apiKey" class="btn" :class="{ primary:!hasSetup(p) && !p.oauth }" type="button" :disabled="navigationBusy || !!action" @click="run('login','api_key')">{{ p.stored === 'api_key' ? tr('更新 API Key') : tr('填写 API Key') }}</button>
              </template>
              <span class="grow"></span>
              <button v-if="coreDesktop ? p.coreAccount : p.stored" class="btn quiet logout" type="button" :disabled="busy" @click="confirming = true">{{ tr('退出登录') }}</button>
            </div>
            <p class="hint">
              <template v-if="coreDesktop">
                <template v-if="p.route === 'codex'">{{ tr('非官方接入，授权页显示 Codex。接口可能变更或受限。') }} </template>
                <template v-if="core.chatGptNotice">{{ core.chatGptNotice }} · </template>
                <button type="button" class="link" @click="manageUsage">{{ tr('管理用量') }}<span aria-hidden="true">↗</span></button>
              </template>
              <template v-else>
                <template v-if="p.external">{{ tr('也可设置环境变量') }} <code class="selectable">{{ p.external }}</code> · </template>
                <template v-else-if="!p.oauth && !p.apiKey">{{ tr('此供应商读取本机环境或云平台凭据 ·') }} </template>
                <button type="button" class="link" @click="open(docsUrl)">{{ tr('凭据说明') }}<span aria-hidden="true">↗</span></button>
              </template>
            </p>
          </template>

          <div v-else class="flow">
            <template v-if="coreDesktop">
              <p role="status" class="pending"><span class="spinner" aria-hidden="true"></span>{{ tr('正在打开系统浏览器并等待授权…') }}</p>
              <button type="button" class="btn quiet cancel" :disabled="core.chatGptLogin?.cancelRequested" @click="cancel">{{ core.chatGptLogin?.cancelRequested ? tr('取消中…') : tr('取消认证') }}</button>
            </template>
            <template v-else>
              <template v-if="notice">
                <p v-if="notice.instructions || notice.message">{{ notice.instructions || notice.message }}</p>
                <div v-if="webUrl(notice.url || notice.verificationUri)" class="link-row">
                  <button type="button" class="btn primary" @click="open(notice.url || notice.verificationUri)">{{ tr('在浏览器中授权') }}<span aria-hidden="true">↗</span></button>
                  <small class="selectable">{{ notice.url || notice.verificationUri }}</small>
                </div>
                <p v-if="notice.userCode" class="code-row">{{ tr('设备码') }} <code class="selectable">{{ notice.userCode }}</code></p>
                <button v-for="link in (notice.links || []).filter(l => webUrl(l.url))" :key="link.url" type="button" class="btn" @click="open(link.url)">{{ link.label || link.url }}</button>
              </template>
              <p v-if="progress" role="status">{{ progress }}</p>
              <form v-if="prompt" method="post" :aria-label="tr('供应商认证')" @submit.prevent="submit(answer)">
                <div v-if="prompt.type === 'select'" class="choices"><strong>{{ prompt.message }}</strong>
                  <button v-for="option in prompt.options" :key="option.id" type="button" class="btn choice" @click="submit(option.id)">{{ option.label }}<small v-if="option.description">{{ option.description }}</small></button>
                </div>
                <template v-else><label for="account-answer">{{ prompt.message }}</label>
                  <div class="answer">
                    <input id="account-answer" ref="input" v-model="answer" class="input" name="credential" :type="['secret','manual_code'].includes(prompt.type) ? 'password' : 'text'"
                      :placeholder="prompt.placeholder" autocomplete="off" autocorrect="off" autocapitalize="none" spellcheck="false"/>
                    <button type="submit" class="btn primary">{{ tr('继续') }}</button>
                  </div></template>
              </form>
              <p v-else-if="!notice && !progress" role="status" class="pending"><span class="spinner" aria-hidden="true"></span>{{ tr('正在连接') }} {{ p.name }}…</p>
              <button type="button" class="btn quiet cancel" @click="cancel">{{ tr('取消认证') }}</button>
            </template>
          </div>
        </div>
      </li>

      <li v-for="p in customList" :key="'c:' + customKey(p)" class="item" :class="{ open:isOpen('custom', customKey(p)) }">
        <button :ref="el => setRowButton(el, customKey(p))" class="row-head" type="button" :aria-expanded="isOpen('custom', customKey(p))" :disabled="coreDesktop ? coreSaving || !!core.chatGptLogin : !!action" @click="toggle('custom', customKey(p))">
          <span v-if="providerLogo(p, true)" class="avatar logo" aria-hidden="true" v-html="providerLogo(p, true)"></span><span v-else class="avatar" aria-hidden="true">{{ initial(p.name) }}</span>
          <span class="who"><strong>{{ p.name }}</strong><small>{{ p.deviceLogin ? tr('账号授权') + ' ·' : p.preset ? tr('内置供应商') + ' ·' : tr('自定义 API ·') }} {{ p.models.length }} {{ tr('个模型') }}<template v-if="coreDesktop && p.needsKey"> · {{ tr('待填写 API Key') }}</template><template v-if="coreDesktop && core.settings.activeProviderId === p.id && !core.settings.chatGpt?.activeId"> · {{ tr('默认') }}</template></small></span>
          <span class="pill" :class="p.enabled ? 'ok' : 'off'"><i/>{{ p.needsKey ? tr('未连接') : p.enabled ? tr('已启用') : tr('已停用') }}</span>
          <Icon class="chev" name="chevron" :size="13"/>
        </button>
        <div v-if="isOpen('custom', customKey(p))" class="detail"><ProviderForm :provider="p" :preset="p.preset" @saved="providerSaved" @close="closeEditor" @removed="closeEditor" @saving="onProviderSaving"/></div>
      </li>
    </ul>
    <p v-if="error || coreDesktop && core.chatGptLoginError" class="error" role="alert">{{ error || core.chatGptLoginError }}</p>
  </section>
</template>

<style scoped>
.providers { display:grid;gap:10px;min-width:0; }
.group-head { display:flex;align-items:center;gap:6px;min-height:30px; }
.group-head h4 { flex:1;margin:0;font-size:13.5px;font-weight:600; }
.spinning :deep(svg) { animation:spin .8s linear infinite; }
@keyframes spin { to { transform:rotate(360deg); } }
.btn { font-size:12.5px; }

/* Add menu */
.add { position:relative; }
.menu { position:absolute;right:0;top:calc(100% + 6px);z-index:20;display:flex;flex-direction:column;width:270px;max-height:min(380px, 60vh);padding:6px;border:1px solid var(--line-strong);border-radius:12px;background:var(--bg-elev);box-shadow:var(--shadow); }
.menu-search { flex:none;height:30px;margin-bottom:4px;font-size:12px; }
.menu-scroll { min-height:0;overflow-y:auto; }
.menu-label { padding:6px 8px 4px;font-size:11px;font-weight:600;color:var(--fg-3); }
.menu-label.sep { margin-top:4px;padding-top:8px;border-top:1px solid var(--line); }
.menu-item { display:flex;align-items:center;gap:10px;width:100%;padding:6px 8px;border-radius:8px;text-align:left; }
.menu-item:hover,.menu-item:focus-visible { background:var(--bg-hover);outline:none; }
.menu-text { display:grid;min-width:0;font-size:12.5px; }
.menu-text span { overflow:hidden;text-overflow:ellipsis;white-space:nowrap; }
.menu-text small { color:var(--fg-3);font-size:11px; }
.menu-empty { margin:0;padding:6px 8px;font-size:12px;color:var(--fg-3); }

/* List */
.card { border:1px solid var(--line);border-radius:12px;background:var(--bg-elev);overflow:hidden; }
.placeholder { padding:18px 16px;color:var(--fg-2);font-size:12.5px; }
.list { margin:0;padding:0;list-style:none; }
.item + .item { border-top:1px solid var(--line); }
.row-head { display:flex;align-items:center;gap:12px;width:100%;padding:11px 14px;text-align:left; }
button.row-head:hover:not(:disabled) { background:var(--bg-hover); }
button.row-head:focus-visible { outline:2px solid var(--focus-ring);outline-offset:-2px; }
button.row-head:disabled { opacity:.55; }
.avatar { flex:none;display:grid;place-items:center;width:32px;height:32px;border-radius:9px;background:var(--bg-soft);border:1px solid var(--line);color:var(--fg-2);font-weight:600;font-size:14px; }
.avatar.sm { width:24px;height:24px;border-radius:7px;font-size:11.5px; }
.avatar.custom { border-style:dashed;background:transparent; }
/* Brand marks sit on a light tile in both themes, as their colours are made for one. */
.avatar.logo { background:#fff;color:#111; }
.avatar.logo :deep(svg) { width:18px;height:18px; }
.avatar.sm.logo :deep(svg) { width:14px;height:14px; }
.who { flex:1;min-width:0;display:grid; }
.who strong { font-size:13.5px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap; }
.who small { font-size:12px;color:var(--fg-3); }
.pill { flex:none;display:inline-flex;align-items:center;gap:6px;padding:2px 9px;border-radius:20px;font-size:11.5px;color:var(--fg-2);background:var(--bg-soft); }
.pill i { width:6px;height:6px;border-radius:50%;background:var(--fg-3); }
.pill.ok { color:var(--ok);background:color-mix(in srgb, var(--ok) 11%, transparent); } .pill.ok i { background:var(--ok); }
.pill.warn { color:var(--warn);background:color-mix(in srgb, var(--warn) 13%, transparent); } .pill.warn i { background:var(--warn); }
.chev { flex:none;color:var(--fg-3);transition:transform .15s; }
.open .chev { transform:rotate(90deg); }
.open .row-head { background:var(--bg); }
.detail { padding:4px 16px 16px 58px;background:var(--bg); }
@media (max-width:780px) { .detail { padding-left:16px; } }

.actions,.confirm { display:flex;align-items:center;gap:8px;flex-wrap:wrap; }
.grow { flex:1; }
.logout:hover:not(:disabled) { color:var(--err);background:var(--err-bg); }
.confirm { padding:10px 12px;border-radius:9px;background:var(--err-bg);font-size:12.5px; }
.confirm span { flex:1;min-width:0; }
.hint { margin:10px 0 0;font-size:12px;color:var(--fg-3); }
.hint code { font:11.5px var(--mono);padding:1px 5px;border-radius:5px;background:var(--bg-soft);color:var(--fg-2); }
.link { display:inline-flex;gap:3px;color:var(--fg-2);font-size:12px; } .link:hover { color:var(--fg);text-decoration:underline;text-underline-offset:3px; }

.flow,.link-row { display:grid;gap:10px;justify-items:start; }
.link-row { gap:6px;max-width:100%; }
form,.choices { width:100%;display:grid;gap:6px; }
.answer { display:grid;grid-template-columns:minmax(0,1fr) max-content;gap:8px; }
.answer > .btn { height:auto;white-space:nowrap; }
.code-row { display:flex;align-items:center;gap:10px; }
.code-row code { font:600 15px var(--mono);letter-spacing:.08em;padding:3px 10px;border-radius:7px;background:var(--bg-elev);border:1px solid var(--line);color:var(--fg); }
.choice { justify-content:flex-start;text-align:start;white-space:normal;height:auto;padding:6px 12px;display:grid; }
.pending { display:flex;align-items:center;gap:8px; }
.spinner { width:12px;height:12px;border-radius:50%;border:2px solid var(--line-strong);border-top-color:var(--fg-2);animation:spin .8s linear infinite; }
.cancel { margin-left:-12px; }
p,label,small { font-size:12px;color:var(--fg-2); } p { margin:0; } small { overflow-wrap:anywhere;max-width:100%; }

.empty { display:grid;justify-items:center;gap:4px;padding:30px 20px 26px;text-align:center;border:1px dashed var(--line-strong);border-radius:12px;background:var(--bg); }
.empty-icon { display:grid;place-items:center;width:40px;height:40px;margin-bottom:6px;border-radius:11px;background:var(--bg-elev);border:1px solid var(--line);color:var(--fg-2);box-shadow:var(--shadow); }
.empty strong { font-size:13.5px;font-weight:600; }
.empty p { margin:0 0 10px; }
.error { margin:0;padding:8px 12px;border-radius:8px;background:var(--err-bg);color:var(--err); }
</style>
