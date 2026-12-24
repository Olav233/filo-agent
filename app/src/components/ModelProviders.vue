<script setup>
import { tr } from "../lib/i18n.js";
import { computed, nextTick, onMounted, onBeforeUnmount, ref, watch } from "vue";
import { openUrl } from "@tauri-apps/plugin-opener";
import Icon from "./Icon.vue";
import ProviderForm from "./ProviderForm.vue";
import { providerChoices, presetForProvider, supportsProviderLogin } from "../lib/providerPresets.js";
import { providerLogo } from "../lib/providerLogos.js";
import {
  CORE_CHAT_GPT_USAGE_URL, core, coreChatGptCancel, coreChatGptLogin, coreChatGptRefresh, coreChatGptSelect,
  coreChatGptSignOut, coreDismissChatGptPlanConfirmation, coreLoadSettings,
} from "../lib/coreDesktop.js";


const action = ref(""), error = ref(""), confirming = ref(false), coreSaving = ref(false);
const input = ref(null);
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
const providerRows = computed(() => coreRows.value);
const hasSetup = p => !!p.coreAccount;
const account = computed(() => expanded.value?.kind === "official" ? providerRows.value.find(p => p.id === expanded.value.id) : null);
const officialList = computed(() => providerRows.value.filter(p => hasSetup(p) || p.id === account.value?.id));
const preset = ref(null);
const candidates = computed(() => {
  return [...(core.settings.chatGpt?.available && !core.chatGptLogin ? [coreAccountRow(), coreAccountRow(null, "codex")] : []), ...providerChoices];
});
function providerName(provider) {
  try { return new URL(provider.baseUrl).hostname || tr('自定义 API'); }
  catch { return tr('自定义 API'); }
}
const customList = computed(() => {
  return core.settings.providers.map(provider => ({
    ...provider, preset:presetForProvider(provider), name:provider.catalog?.name || providerName(provider),
    enabled:provider.catalog?.enabled !== false, models:provider.catalog?.models || [],
  }));
});
const creating = computed(() => expanded.value?.kind === "custom" && !expanded.value.id);
const isOpen = (kind, id) => expanded.value?.kind === kind && expanded.value.id === id;
const loading = computed(() => core.settingsLoading && !core.settingsLoaded);
const refreshing = computed(() => core.settingsLoading || action.value === "list");
const busy = computed(() => coreSaving.value || core.settingsLoading || !!action.value || !!core.chatGptLogin);
const empty = computed(() => !officialList.value.length && !customList.value.length && !creating.value);
const initial = name => (name || "?").trim().slice(0, 1).toUpperCase();
const customKey = provider => provider.id;
const coreProviderSwitchReady = computed(() => !!core.settings.provider?.catalog?.enabled && core.settings.provider.catalog.models.some(model => model.enabled));
const rowButtons = new Map(), addTrigger = ref(null), emptyAdd = ref(null), addOrigin = ref("header");
const planAcknowledge = ref(null);
function setRowButton(el, id) { if (el) rowButtons.set(id, el); else rowButtons.delete(id); }
function providerSaved(id) { expanded.value = { kind:"custom", id }; }
function onProviderSaving(value) { coreSaving.value = value; }

function accountMeta(p) {
  const account = p.coreAccount;
  if (!account) return { tone:"off", label:tr('未连接'), method:tr('账号授权') };
  if (account.status === "connected") return { tone:"ok", label:core.settings.chatGpt?.activeId === account.id ? tr('使用中') : tr('已连接'), method:tr('账号授权') };
  if (account.status === "needs-login") return { tone:"warn", label:tr('需要重新登录'), method:tr('账号授权') };
  if (account.status === "plan-disabled") return { tone:"warn", label:tr('套餐不可用'), method:tr('账号授权') };
  return { tone:"off", label:tr('不可用'), method:tr('账号授权') };
}
function methods(p) {
  if (p.route) return p.route === "codex" ? tr('非官方接入 · 可查额度') : tr('官方授权');
  if (!p.method) return tr('账号授权');
  return !p.method.includes("OAuth") && supportsProviderLogin(p, core.settings.deviceLogins)
    ? tr('账号授权') + " / " + p.method : p.method;
}
const builtInLabel = () => tr('内置供应商');
function accountSubtitle(p) {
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
  await nextTick();
  const addButton = addOrigin.value === "empty" ? emptyAdd.value || addTrigger.value : addTrigger.value || emptyAdd.value;
  (current?.id ? rowButtons.get(current.id) : addButton)?.focus();
}
function toggle(kind, id) {
  if (coreSaving.value) return;
  if (isOpen(kind, id)) return collapse();
  expanded.value = { kind, id };
  confirming.value = false;
  error.value = "";
}
watch(customList, list => {
  if (coreSaving.value) return;
  if (expanded.value?.kind === "custom" && expanded.value.id && !list.some(p => customKey(p) === expanded.value.id)) collapse();
});
watch(coreAccounts, accounts => {
  if (expanded.value?.kind !== "official" || isNewAccount(expanded.value.id)) return;
  const accountId = expanded.value.id.slice("chatgpt:".length);
  if (!accounts.some(account => account.id === accountId)) collapse();
});
watch(() => core.chatGptLoginAttempt, attempt => {
  if (attempt?.status !== "completed" || !attempt.signedInAccountId) return;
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
    const trigger = addOrigin.value === "empty"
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
  const item = providerChoices.find(p => p.id === id);
  if (item) { pickCustom(item); return; }
  closeMenu();
  if (isNewAccount(id)) {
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
let disposed = false;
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
function coreLoginFor(p) {
  const login = core.chatGptLogin;
  return !!login && (login.accountId || null) === (p.coreAccountId || null);
}
async function cancel() {
  const attempt = core.chatGptLogin;
  if (!attempt || attempt.cancelRequested) return;
  error.value = "";
  try { await coreChatGptCancel(attempt.attemptId); }
  catch (err) { error.value = err?.message || String(err); }
}
async function refresh() {
  error.value = "";
  if (busy.value) return;
  const accountIds = coreAccounts.value.filter(account => ["connected", "unavailable"].includes(account.status)).map(account => account.id);
  action.value = "list";
  try {
    const results = await Promise.allSettled(accountIds.map(accountId => coreChatGptRefresh(accountId)));
    await coreLoadSettings();
    const messages = [...new Set(results.filter(result => result.status === "rejected").map(result => result.reason?.message || String(result.reason)))];
    if (messages.length) error.value = messages.join("；");
  } finally { action.value = ""; }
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
}
onMounted(() => {
  coreLoadSettings();
  const attempt = core.chatGptLoginAttempt;
  if (core.chatGptLogin) expanded.value = { kind:"official", id:coreRowId(core.chatGptLogin.accountId, core.chatGptLogin.route) };
  else if (attempt?.status === "completed" && attempt.signedInAccountId) {
    expanded.value = { kind:"official", id:coreRowId(attempt.signedInAccountId) };
  } else if (attempt?.status === "failed") {
    expanded.value = { kind:"official", id:coreRowId(attempt.accountId, attempt.route) };
  }
});
onBeforeUnmount(() => { disposed = true; closeMenu();  });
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
            <p v-if="!menuCandidates.length" class="menu-empty">{{ menuQuery ? tr('没有匹配的供应商') : providerRows.length ? tr('内置供应商均已连接') : core.settingsLoaded ? tr('当前不可用') : tr('正在读取…') }}</p>
          </div>
          <div class="menu-label sep">{{ tr('自定义') }}</div>
          <button class="menu-item" type="button" role="menuitem" :disabled="busy" @click="pickCustom()">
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
      <p>{{ tr('登录内置供应商，或接入兼容 OpenAI / Anthropic 接口的服务。') }}</p>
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
        <button class="row-head" type="button" :aria-expanded="isOpen('official', p.id)" :disabled="busy && !isOpen('official', p.id)" @click="toggle('official', p.id)">
          <span v-if="providerLogo(p)" class="avatar logo" aria-hidden="true" v-html="providerLogo(p)"></span><span v-else class="avatar" aria-hidden="true">{{ initial(p.name) }}</span>
          <span class="who"><strong>{{ p.name }}</strong><small>{{ accountSubtitle(p) }}</small></span>
          <span class="pill" :class="accountMeta(p).tone"><i/>{{ accountMeta(p).label }}</span>
          <Icon class="chev" name="chevron" :size="13"/>
        </button>
        <div v-if="isOpen('official', p.id)" class="detail">
          <template v-if="!coreLoginFor(p)">
            <div v-if="core.chatGptPlanConfirmation?.accountId === p.coreAccountId" class="confirm" role="alertdialog" :aria-label="tr('ChatGPT 套餐已连接')">
              <span>{{ tr('模型请求会使用 ChatGPT 套餐额度。') }}</span>
              <button type="button" class="btn" @click="manageUsage">{{ tr('管理用量') }}<span aria-hidden="true">↗</span></button>
              <button ref="planAcknowledge" type="button" class="btn primary" @click="coreDismissChatGptPlanConfirmation">{{ tr('知道了') }}</button>
            </div>
            <div v-else-if="confirming" class="confirm" role="alertdialog" :aria-label="tr('确认退出')">
              <span>{{ tr('退出使用 {0}？', p.name) }}</span>
              <button type="button" class="btn" :disabled="busy" @click="confirming = false">{{ tr('保留') }}</button>
              <button type="button" class="btn danger" :disabled="busy" @click="run('logout')">{{ action === 'logout' ? tr('处理中') : tr('确认退出') }}</button>
            </div>
            <div v-else class="actions">
                <button class="btn" :class="{ primary:p.coreAccount?.status !== 'connected' }" type="button" :disabled="!core.settings.chatGpt?.available || busy" @click="run('login','oauth')">{{ p.coreAccount?.status === 'connected' ? tr('重新授权') : p.route === 'codex' ? tr('用 Codex 登录') : tr('用 ChatGPT 登录') }}</button>
                <button v-if="p.coreAccount?.status === 'connected' && p.coreAccount.models.length && core.settings.chatGpt?.activeId !== p.coreAccountId" type="button" class="btn primary" :disabled="busy" @click="selectCore(p.coreAccountId)">{{ action === `select:${p.coreAccountId}` ? tr('处理中') : tr('使用此账号') }}</button>
                <button v-if="p.coreAccount?.status === 'connected' && core.settings.chatGpt?.activeId === p.coreAccountId && coreProviderSwitchReady" type="button" class="btn" :disabled="busy" @click="selectCore(null)">{{ action === 'select:null' ? tr('处理中') : tr('使用兼容 API') }}</button>
              <span class="grow"></span>
              <button v-if="p.coreAccount" class="btn quiet logout" type="button" :disabled="busy" @click="confirming = true">{{ tr('退出登录') }}</button>
            </div>
            <p class="hint">
                <template v-if="p.route === 'codex'">{{ tr('非官方接入，授权页显示 Codex。接口可能变更或受限。') }} </template>
                <template v-if="core.chatGptNotice">{{ core.chatGptNotice }} · </template>
                <button type="button" class="link" @click="manageUsage">{{ tr('管理用量') }}<span aria-hidden="true">↗</span></button>
            </p>
          </template>

          <div v-else class="flow">
              <p role="status" class="pending"><span class="spinner" aria-hidden="true"></span>{{ tr('正在打开系统浏览器并等待授权…') }}</p>
              <button type="button" class="btn quiet cancel" :disabled="core.chatGptLogin?.cancelRequested" @click="cancel">{{ core.chatGptLogin?.cancelRequested ? tr('取消中…') : tr('取消认证') }}</button>
          </div>
        </div>
      </li>

      <li v-for="p in customList" :key="'c:' + customKey(p)" class="item" :class="{ open:isOpen('custom', customKey(p)) }">
        <button :ref="el => setRowButton(el, customKey(p))" class="row-head" type="button" :aria-expanded="isOpen('custom', customKey(p))" :disabled="coreSaving || !!core.chatGptLogin" @click="toggle('custom', customKey(p))">
          <span v-if="providerLogo(p, true)" class="avatar logo" aria-hidden="true" v-html="providerLogo(p, true)"></span><span v-else class="avatar" aria-hidden="true">{{ initial(p.name) }}</span>
          <span class="who"><strong>{{ p.name }}</strong><small>{{ p.deviceLogin ? tr('账号授权') + ' ·' : p.preset ? tr('内置供应商') + ' ·' : tr('自定义 API ·') }} {{ p.models.length }} {{ tr('个模型') }}<template v-if="p.needsKey"> · {{ tr('待填写 API Key') }}</template><template v-if="core.settings.activeProviderId === p.id && !core.settings.chatGpt?.activeId"> · {{ tr('默认') }}</template></small></span>
          <span class="pill" :class="p.enabled ? 'ok' : 'off'"><i/>{{ p.needsKey ? tr('未连接') : p.enabled ? tr('已启用') : tr('已停用') }}</span>
          <Icon class="chev" name="chevron" :size="13"/>
        </button>
        <div v-if="isOpen('custom', customKey(p))" class="detail"><ProviderForm :provider="p" :preset="p.preset" @saved="providerSaved" @close="closeEditor" @removed="closeEditor" @saving="onProviderSaving"/></div>
      </li>
    </ul>
    <p v-if="error || core.chatGptLoginError" class="error" role="alert">{{ error || core.chatGptLoginError }}</p>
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
