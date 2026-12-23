<script setup>
import { tr } from "../lib/i18n.js";
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { presetModels, nativeFormats, resolveProviderUrl, supportsProviderLogin, isCopilotEndpoint } from "../lib/providerPresets.js";
import { hasOnlineModels, serviceOf, updateModels } from "../lib/modelCatalog.js";
import Icon from "./Icon.vue";
import UiSelect from "./UiSelect.vue";
import { state, navigationBusy, updateProviders, testProviderModel, toast } from "../lib/store.js";
import { saveProvider, deleteProvider } from "../lib/pi.js";
import {
  core, coreDesktop, coreAuthorizeProvider, coreCancelProviderLogin, coreOnlineModels, coreRemoveProvider, coreSaveProvider, coreSelectProvider, coreSignOutProvider, coreTestProviderModel, coreToast,
} from "../lib/coreDesktop.js";

// Presets and custom services use the same revision-checked save path.
const props = defineProps({ preset: Object, provider: { type: Object, default: null } });
const emit = defineEmits(["saved", "removed", "close", "saving"]);

const formats = [
  ["openai-completions", "OpenAI Chat Completions"],
  ["openai-responses", "OpenAI Responses"],
  ["anthropic-messages", "Anthropic Messages"],
  ...(coreDesktop ? Object.entries(nativeFormats) : []),
];
const form = ref(null), apiKey = ref(""), reveal = ref(false), error = ref(""), confirming = ref(false);
const nameField = ref(null), testing = ref(""), testResult = ref(null), saving = ref(false);
const editor = ref(null), advanced = ref(false);
const builtIn = computed(() => coreDesktop && !!props.preset);
const details = computed(() => !builtIn.value || advanced.value);
const reconnecting = computed(() => builtIn.value && props.provider?.needsKey);
const canSignOut = computed(() => coreDesktop && props.provider?.hasKey && (builtIn.value || props.provider.deviceLogin));
const signingOut = computed(() => confirming.value === "credentials");
const routeOptions = computed(() => !props.provider && props.preset?.routes?.length > 1 ? props.preset.routes : []);
const routeId = ref(props.preset?.mixed ? "auto" : props.preset?.id);
const route = computed(() => routeOptions.value.find(p => p.id === routeId.value) || props.preset);
const routeChoices = computed(() => [
  ...(props.preset?.mixed ? [{ value:"auto", label:tr('自动（全部模型）') }] : []),
  ...routeOptions.value.map(p => ({ value:p.id, label:p.variant })),
]);
const mixed = computed(() => coreDesktop && form.value.models.some(m => !!m.api));
const canLogin = computed(() => coreDesktop && supportsProviderLogin(form.value, core.settings.deviceLogins));
const attempt = ref(null);
async function cancelLogin() {
  const current = attempt.value;
  if (!current) return;
  try { await coreCancelProviderLogin(current); }
  catch (e) { if (!disposed) error.value = tr(e?.message || String(e)); }
}
const query = ref(""), pageSize = ref(12);
const cloudAccount = ref(""), gateway = ref("");
const project = ref(""), location = ref("global"), resource = ref("");
const azure = computed(() => coreDesktop && form.value.api.startsWith("azure-openai-"));
const vertex = computed(() => coreDesktop && form.value.api === "google-vertex");
const aws = computed(() => coreDesktop && form.value.api === "bedrock-converse-stream");
const awsAuth = ref("token"), awsAccess = ref(""), awsSecret = ref(""), awsSession = ref("");
function resetSecrets() {
  awsAccess.value = ""; awsSecret.value = ""; awsSession.value = "";
  apiKey.value = ""; reveal.value = false;
}
watch(() => form.value?.api, (api, previous) => {
  if (coreDesktop && previous && api !== previous) { resetSecrets(); awsAuth.value = "token"; }
});
watch(awsAuth, resetSecrets);
function credential() {
  if (!aws.value || awsAuth.value !== "iam") return coreDesktop ? apiKey.value.trim() : apiKey.value;
  if (!awsAccess.value && !awsSecret.value && !awsSession.value) return "";
  return JSON.stringify({ accessKeyId:awsAccess.value.trim(), secretAccessKey:awsSecret.value.trim(),
    ...(awsSession.value.trim() ? {sessionToken:awsSession.value.trim()} : {}) });
}
const filtered = computed(() => {
  const term = query.value.trim().toLowerCase();
  return form.value.models.map((m,i) => ({m,i})).filter(({m}) => !term || [m.id,m.name].some(s => s.toLowerCase().includes(term)));
});
const visible = computed(() => coreDesktop ? filtered.value.slice(0,pageSize.value) : filtered.value);
watch(query, () => { pageSize.value = 12; });
function addModel() {
  query.value = "";
  if (coreDesktop && form.value.models.length >= 12) form.value.models.unshift(freshModel());
  else form.value.models.push(freshModel());
}
function resolvedBase() {
  return resolveProviderUrl(form.value.baseUrl, { cloudAccount:cloudAccount.value, gateway:gateway.value,
    project:project.value, location:location.value, resource:resource.value });
}
const freshModel = () => ({ uid:crypto.randomUUID(), id:"", name:"", enabled:true, contextWindow:128000, maxTokens:8192, vision:false, reasoning:false });
const stored = computed(() => coreDesktop ? (props.provider ? form.value : null) : state.providers.find(p => p.id === form.value?.id));
function payload() {
  if (!form.value) return null;
  const { hasKey, ...provider } = form.value;
  return { ...provider, models:provider.models.map(({ uid, ...model }) => model) };
}
const original = ref("");
// Keep the revision and the route the user started editing, even after a discovery refresh.
const baseline = ref(null);
const stale = computed(() => coreDesktop && props.provider && baseline.value?.revision !== props.provider.revision);
const useAsDefault = computed(() => coreDesktop && props.provider && !props.provider.needsKey && form.value.enabled && form.value.models.some(m => m.enabled) &&
  (core.settings.activeProviderId !== props.provider.id || !!core.settings.chatGpt?.activeId));
const configDirty = computed(() => !!form.value && JSON.stringify(payload()) !== original.value);
const dirty = computed(() => !!form.value && (credential() !== "" || configDirty.value));
const changedPreset = computed(() => builtIn.value && (props.provider ? coreRouteChanged.value :
  form.value.api !== route.value.api || form.value.baseUrl.trim().replace(/\/+$/, "") !== route.value.baseUrl));
watch(() => form.value?.baseUrl, (url, previous) => {
  if (builtIn.value && previous && url !== previous) resetSecrets();
});
// preview_provider_save retains the old key only when both route fields are unchanged.
const coreRouteChanged = computed(() => !!props.provider &&
  (form.value.baseUrl.trim() !== (baseline.value.baseUrl || "") || form.value.api !== baseline.value.api));
const missingCredential = computed(() => builtIn.value && form.value.enabled &&
  (!stored.value?.hasKey || coreRouteChanged.value || props.provider?.needsKey) && !credential());
const keyLabel = computed(() => vertex.value ? tr('服务账号 JSON 或访问令牌') :
  coreDesktop && isCopilotEndpoint(form.value.baseUrl) ? 'Copilot API Token' : 'API Key');
const coreKeyPlaceholder = computed(() => {
  if (props.provider?.needsKey) return tr('请输入 {0}', keyLabel.value);
  if (!props.provider?.hasKey) return builtIn.value ? tr('请输入 {0}', keyLabel.value) : tr('无需认证的服务可留空');
  if (props.provider.deviceLogin && !coreRouteChanged.value) return canLogin.value
    ? tr('已授权，填写 API 凭据会替换账号授权') : tr('当前版本未配置设备登录，请填写 API 凭据');
  return coreRouteChanged.value
    ? tr('Base URL 或 API 格式已变更，原密钥不会保留；需要认证时请输入新密钥')
    : tr('已保存，留空则保留原密钥');
});
function editCore(provider) {
  baseline.value = provider;
  resetSecrets(); awsAuth.value = provider?.awsIam ? "iam" : "token"; confirming.value = false; error.value = ""; testResult.value = null;
  const preset = !provider && route.value;
  const models = provider ? (provider.catalog?.models || []) : preset ? presetModels(preset) : [freshModel()];
  form.value = {
    id:provider?.id || crypto.randomUUID(),
    name:provider?.catalog?.name || preset?.name || "", enabled:!provider || (builtIn.value && provider.needsKey) || provider.catalog?.enabled !== false,
    baseUrl:provider?.baseUrl || preset?.baseUrl || "", api:provider?.api || preset?.api || formats[0][0], hasKey:Boolean(provider?.hasKey),
    models:models.map(model => ({ ...model, uid:crypto.randomUUID() })),
  };
  original.value = JSON.stringify(payload());
  online.value = null;
  if (preset) void fetchModels();
}
// Adding a built-in provider starts from the bundled list and brings it up to date at once. For a
// saved one the user asks, sees what changes, and saves it.
const online = ref(null);
const service = computed(() => {
  const id = coreDesktop && (props.preset?.service || serviceOf(props.provider));
  return hasOnlineModels(id) ? id : "";
});
function fetchModels() {
  if (!service.value || online.value?.busy) return;
  const target = form.value, state = { busy:true, note:"", failed:false };
  online.value = state;
  const own = () => !disposed && form.value === target;
  state.done = coreOnlineModels(service.value).then(list => {
    if (!own()) return;
    const clean = !configDirty.value;
    const { models, added, removed } = updateModels({
      service:service.value, api:target.api, baseUrl:target.baseUrl.trim().replace(/\/+$/, ""), models:target.models,
      mixed:props.provider ? target.models.some(m => m.api) : !!props.preset?.mixed && routeId.value === "auto",
    }, list);
    target.models = models.map(model => model.uid ? model : { ...model, uid:crypto.randomUUID() });
    if (!props.provider) { if (clean) original.value = JSON.stringify(payload()); return; }
    const names = added.slice(0, 3).map(model => model.name).join(tr('、'));
    online.value.note = [
      added.length > 3 ? tr('新增 {0} 等 {1} 个', names, added.length) : added.length && tr('新增 {0}', names),
      removed.length && tr('移除已下线的 {0} 个', removed.length),
    ].filter(Boolean).join(tr('，')) + (added.length || removed.length ? tr('，保存后生效') : tr('已是最新'));
  }).catch(e => {
    if (own()) Object.assign(online.value, { failed:true, note:props.provider ? tr(e?.message || String(e)) : tr('没能获取最新模型，先用内置列表') });
  }).finally(() => { if (own()) online.value.busy = false; });
}
function changeRoute(id) {
  if (props.provider || id === routeId.value || !routeChoices.value.some(p => p.value === id)) return;
  routeId.value = id;
  query.value = "";
  editCore(null);
}
function corePayload() {
  const models = form.value.models.map(({ uid, deployment, ...model }) =>
    azure.value && deployment?.trim() ? { ...model, deployment:deployment.trim() } : model);
  const enabled = models.filter(model => model.enabled);
  const role = field => {
    const persisted = baseline.value ? baseline.value[field] : route.value?.defaultModel;
    return enabled.some(model => model.id === persisted) ? persisted : enabled[0]?.id || "";
  };
  const hubModel = role("hubModel");
  const preferred = enabled.find(model => model.id === hubModel) || enabled[0];
  return {
    baseUrl:resolvedBase(), api:form.value.api,
    hubModel, leadModel:role("leadModel"), workerModel:role("workerModel"),
    contextWindow:preferred?.contextWindow || props.provider?.contextWindow || 128000,
    maxTokens:preferred?.maxTokens || props.provider?.maxTokens || 8192,
    catalog:{ name:form.value.name.trim(), enabled:form.value.enabled, models },
    ...(baseline.value ? { expectedId:baseline.value.id, expectedRevision:baseline.value.revision } : { create:true }),
  };
}
function edit(p) {
  apiKey.value = ""; reveal.value = false; confirming.value = false; error.value = ""; testResult.value = null;
  form.value = { ...p, models:p.models.map(m => ({ ...m, uid:crypto.randomUUID() })) };
  original.value = JSON.stringify(payload());
}
if (coreDesktop) editCore(props.provider);
else edit(props.provider || { id:crypto.randomUUID(), revision:0, name:"", enabled:true, baseUrl:"", api:formats[0][0], models:[freshModel()] });
let disposed = false;
onMounted(() => {
  if (coreDesktop || !props.provider) nextTick(() => {
    const target = builtIn.value ? editor.value?.querySelector('.fields input:not([disabled])') : nameField.value;
    target?.focus();
  });
});
onBeforeUnmount(() => {
  disposed = true;
  if (attempt.value) void cancelLogin();
  if (coreDesktop && saving.value) { saving.value = false; emit("saving", false); }
});
// Pick up a refreshed copy from disk unless the user has unsaved edits.
watch(() => props.provider?.revision, () => { if (!coreDesktop && props.provider && !dirty.value) edit(props.provider); });
watch(() => props.provider?.revision, () => {
  if (coreDesktop && !dirty.value && !confirming.value && !saving.value) editCore(props.provider);
});

async function selectDefault() {
  if (!useAsDefault.value || dirty.value || stale.value || saving.value) return;
  saving.value = true;
  error.value = "";
  emit("saving", true);
  try {
    await coreSelectProvider(props.provider.id);
    coreToast(tr('已将 {0} 设为默认供应商', form.value.name));
  } catch (e) { error.value = tr(e?.message || String(e)); }
  finally { saving.value = false; if (!disposed) emit("saving", false); }
}

function closeCore() {
  if (saving.value || core.settingsLoading) return;
  editCore(props.provider);
  emit("close");
}
async function save(authorize = false) {
  if (confirming.value) return;
  if (coreDesktop) {
    if (saving.value || core.settingsLoading || stale.value || (!authorize && missingCredential.value)) return;
    error.value = ""; saving.value = true; emit("saving", true);
    try {
      await online.value?.done;
      if (disposed) return;
      if (authorize) attempt.value = { id:crypto.randomUUID(), started:false, cancelled:false };
      const result = authorize
        ? await coreAuthorizeProvider(corePayload(), attempt.value)
        : await coreSaveProvider(corePayload(), credential());
      resetSecrets();
      const provider = core.settings.providers.find(p => p.id === result.savedProviderId);
      coreToast(tr('供应商已保存'));
      if (disposed || !provider) return;
      editCore(provider);
      emit("saved", provider?.id);
    } catch (e) {
      if (!disposed) error.value = attempt.value?.cancelled ? tr('授权已取消。') : tr(e?.message || String(e));
    } finally { attempt.value = null; saving.value = false; if (!disposed) emit("saving", false); }
    return;
  }
  if (navigationBusy.value) return;
  error.value = ""; saving.value = true;
  const data = payload();
  try {
    await updateProviders(() => saveProvider(data, apiKey.value));
    const next = state.providers.find(p => p.id === data.id);
    if (next) edit(next);
    toast(tr('供应商已保存'));
    emit("saved", data.id);
  } catch (e) {
    const latest = state.providers.find(p => p.id === data.id);
    if (latest && latest.revision !== data.revision) edit(latest);
    error.value = e.message || String(e);
  } finally { saving.value = false; }
}
async function remove() {
  if (coreDesktop) {
    if (!props.provider?.id || saving.value || stale.value || !confirming.value || testing.value) return;
    error.value = ""; saving.value = true; emit("saving", true);
    try {
      if (signingOut.value) {
        if (!canSignOut.value || dirty.value) return;
        await coreSignOutProvider(baseline.value.id, baseline.value.revision);
        resetSecrets();
        coreToast(tr('已移除本机保存的凭据'));
        if (!disposed) emit("close");
        return;
      }
      await coreRemoveProvider(baseline.value.id, baseline.value.revision);
      coreToast(tr('供应商已移除'));
      if (!disposed) emit("removed", props.provider.id);
    } catch (e) { if (!disposed) error.value = tr(e?.message || String(e)); }
    finally { saving.value = false; if (!disposed) emit("saving", false); }
    return;
  }
  const p = stored.value;
  try {
    await updateProviders(() => deleteProvider(p.id, p.revision));
    toast(tr('供应商已移除'));
    emit("removed", p.id);
  } catch (e) { error.value = e.message || String(e); }
}
async function test(model) {
  testing.value = model.id; testResult.value = null;
  try {
    if (coreDesktop) await coreTestProviderModel(props.provider.id, model.id);
    else await testProviderModel(form.value.id, model.id);
    testResult.value = { id:model.id, text:tr('连接成功') };
  } catch (e) { testResult.value = { id:model.id, text:tr(e?.message || String(e)), failed:true }; }
  finally { testing.value = ""; }
}
</script>

<template>
  <form ref="editor" class="provider-form" :aria-label="tr('供应商配置')" :aria-busy="coreDesktop && (saving || core.settingsLoading)" @submit.prevent="save()">
    <div v-if="attempt" class="auth-pending" role="status">
      <span v-if="attempt.code">{{ tr('在 {0} 输入验证码', attempt.code.host) }} <strong class="device-code mono">{{ attempt.code.userCode }}</strong></span>
      <span v-else>{{ tr('请在浏览器中完成授权') }}</span>
      <button class="btn" type="button" :disabled="attempt.cancelled" @click="cancelLogin">{{ tr('取消授权') }}</button>
    </div>
    <fieldset :disabled="coreDesktop ? saving || core.settingsLoading : navigationBusy || saving">
      <label v-if="details || !form.enabled || builtIn && provider && !provider.catalog?.enabled && !reconnecting" class="enable"><input v-model="form.enabled" class="switch" type="checkbox" role="switch"/>{{ tr('启用此供应商') }}</label>

      <div class="fields" :class="{ quick:!details }">
        <label v-if="details">{{ tr('名称') }}<input ref="nameField" v-model="form.name" class="input" name="providerName" required :placeholder="tr('例如 DeepSeek')"/></label>
        <label v-if="routeOptions.length && (details || aws)">{{ aws ? tr('区域') : tr('API 格式') }}
          <UiSelect :model-value="routeId" class="api" :disabled="configDirty" :label="aws ? tr('区域') : tr('API 格式')"
            :options="routeChoices" @update:model-value="changeRoute"/>
        </label>
        <label v-else-if="details && mixed">{{ tr('API 格式') }}<input class="input" readonly :value="tr('自动（按模型）')"/></label>
        <label v-else-if="details">{{ tr('API 格式') }}<UiSelect v-model="form.api" class="api" :label="tr('API 格式')" :options="formats.map(([value, label]) => ({ value, label }))"/></label>
        <label v-if="props.preset && form.baseUrl.includes('{CLOUDFLARE_ACCOUNT_ID}')">Cloudflare Account ID<input v-model.trim="cloudAccount" class="input mono" pattern="[A-Za-z0-9_\-]+" required autocomplete="off"/></label>
        <label v-if="props.preset && form.baseUrl.includes('{CLOUDFLARE_GATEWAY_ID}')">Cloudflare Gateway ID<input v-model.trim="gateway" class="input mono" pattern="[A-Za-z0-9_\-]+" required autocomplete="off"/></label>
        <label v-if="form.baseUrl.includes('{AZURE_RESOURCE}')">{{ tr('Azure 资源名称') }}<input v-model.trim="resource" class="input mono" name="resource" pattern="[a-zA-Z0-9\-]+" required autocomplete="off"/></label>
        <label v-if="form.baseUrl.includes('{PROJECT}')">Google Cloud Project ID<input v-model.trim="project" name="project" class="input mono" pattern="[a-zA-Z0-9\-]+" required autocomplete="off"/></label>
        <label v-if="form.baseUrl.includes('{LOCATION}')">{{ tr('区域') }}<input v-model.trim="location" name="location" class="input mono" pattern="[a-z0-9\-]+" required autocomplete="off"/></label>
        <label v-if="details" class="full">Base URL<input v-model.trim="form.baseUrl" class="input mono" name="baseUrl" :readonly="mixed" :type="form.baseUrl.includes('{') ? 'text' : 'url'" required autocomplete="off" spellcheck="false" placeholder="https://api.example.com/v1"/></label>
        <div v-if="canLogin && !attempt" class="full login-choice">
          <button type="button" class="btn" :disabled="stale || !!apiKey.trim() || !form.enabled"
            @click="event => { if (event.currentTarget.form.reportValidity()) save(true); }">{{ stored?.hasKey ? tr('重新授权并保存') : tr('账号授权并保存') }}</button>
        </div>
        <label v-if="aws" class="full">{{ tr('认证方式') }}<UiSelect v-model="awsAuth" :label="tr('认证方式')" :options="[{ value:'token',label:'API Key' },{ value:'iam',label:'AWS IAM · SigV4' }]"/></label>
        <template v-if="aws && awsAuth === 'iam'">
          <label>AWS Access Key ID<input v-model="awsAccess" type="password" class="input mono" name="accessKeyId" autocomplete="new-password" :required="!stored?.hasKey || !!credential()" :placeholder="coreKeyPlaceholder"/></label>
          <label>AWS Secret Access Key<input v-model="awsSecret" type="password" class="input mono" name="secretAccessKey" autocomplete="new-password" :required="!stored?.hasKey || !!credential()"/></label>
          <label class="full">AWS Session Token<input v-model="awsSession" type="password" class="input mono" name="sessionToken" autocomplete="new-password" :placeholder="tr('使用临时凭据时填写')"/></label>
        </template>
        <label v-else class="full"><span v-if="details || provider || vertex || aws">{{ keyLabel }}</span>
          <span class="key-field"><input v-model="apiKey" class="input mono" name="apiKey" :aria-label="keyLabel" :type="reveal ? 'text' : 'password'" autocomplete="new-password" spellcheck="false"
            :placeholder="coreDesktop ? coreKeyPlaceholder : stored?.hasKey ? tr('已保存，留空则保留原密钥') : tr('无需认证的服务可留空')"/>
            <button type="button" :disabled="!apiKey" :aria-pressed="reveal" :aria-label="reveal ? tr('隐藏输入的密钥') : tr('显示输入的密钥')" @click="reveal = !reveal">{{ reveal ? tr('隐藏') : tr('显示') }}</button></span>
        </label>
      </div>

      <button v-if="builtIn && advanced" type="button" class="advanced" :aria-expanded="advanced" :disabled="changedPreset" @click="advanced = false">
        <Icon name="chevron" :size="12"/>{{ tr('高级设置') }}
      </button>
      <div v-if="details || service" class="models-head">
        <h5>{{ tr('模型') }} <span>{{ form.models.length }}</span></h5>
        <span v-if="online?.busy || online?.note" class="online" :class="{ failed:online.failed }" role="status">{{ online.busy ? tr('正在获取最新模型…') : online.note }}</span>
        <span v-else class="grow"></span>
        <button v-if="service && (provider || online?.failed)" class="btn quiet" type="button" :disabled="online?.busy || stale" @click="fetchModels"><Icon name="refresh" :size="12"/>{{ online?.failed ? tr('重试') : tr('更新模型列表') }}</button>
        <button v-if="details" class="btn quiet" type="button" @click="addModel"><Icon name="plus" :size="12"/>{{ tr('添加模型') }}</button>
      </div>
      <template v-if="details">
        <input v-if="coreDesktop && (form.models.length > 12 || query)" v-model="query" class="input catalog-filter" type="search" :placeholder="tr('筛选此供应商的模型')" :aria-label="tr('筛选此供应商的模型')"/>
        <p v-if="query && !filtered.length">{{ tr('没有匹配的模型') }}</p>
        <div v-for="{m,i} in visible" :key="m.uid" class="model" :class="{ off:!m.enabled }">
          <div class="model-top">
            <input v-model="m.enabled" class="switch" type="checkbox" role="switch" :aria-label="tr('启用模型 ') + (m.id || i + 1)"/>
            <input v-model.trim="m.id" class="input mono model-id" name="modelId" required spellcheck="false" :placeholder="tr('模型 ID，例如 deepseek-chat')" :aria-label="tr('模型 ') + (i + 1) + tr(' 的 ID')"/>
            <button class="icon-btn" type="button" :disabled="form.models.length === 1" :aria-label="tr('移除模型 ') + (m.id || i + 1)" :title="tr('移除模型')" @click="form.models.splice(i,1)"><Icon name="x" :size="14"/></button>
          </div>
          <div class="fields compact">
            <label v-if="azure">{{ tr('部署名称') }}<input v-model.trim="m.deployment" class="input mono" name="deployment" :placeholder="m.id" maxlength="256"/></label>
            <label>{{ tr('显示名称') }}<input v-model="m.name" class="input" name="modelName" :placeholder="tr('默认使用模型 ID')"/></label>
            <label>{{ tr('上下文窗口（Token）') }}<input v-model.number="m.contextWindow" class="input" name="contextWindow" type="number" min="1" step="1" required/></label>
            <label>{{ tr('最大输出（Token）') }}<input v-model.number="m.maxTokens" class="input" name="maxTokens" type="number" min="1" step="1" :max="m.contextWindow" required/></label>
          </div>
          <div class="model-foot">
            <label class="check"><input v-model="m.vision" type="checkbox" name="vision"/>{{ tr('图片输入') }}</label>
            <label class="check"><input v-model="m.reasoning" type="checkbox" name="reasoning"/>{{ tr('推理模型') }}</label>
            <small v-if="mixed">{{ formats.find(([api]) => api === (m.api || form.api))?.[1] }}</small>
            <span class="grow"></span>
            <span v-if="testResult?.id === m.id && !dirty" role="status" class="result" :class="{ failed:testResult.failed }">{{ testResult.text }}</span>
            <button v-if="stored" type="button" class="btn quiet small" :title="tr('发送一条独立的简短测试请求')"
              :disabled="dirty || !form.enabled || !m.enabled || (coreDesktop ? core.settingsLoading || !props.provider?.id : !state.running) || !!testing" @click="test(m)">{{ testing === m.id ? tr('测试中…') : tr('测试连接') }}</button>
          </div>
        </div>

        <button v-if="coreDesktop && visible.length < filtered.length" type="button" class="btn quiet more-models" @click="pageSize += 24">{{ tr('显示更多模型（{0} / {1}）', visible.length, filtered.length) }}</button>
      </template>
      <p v-if="stale" class="error" role="alert">{{ tr('配置已改变，请刷新后重试。') }} <button type="button" class="btn" @click="editCore(props.provider)">{{ tr('放弃修改并重新读取') }}</button></p>
      <p v-else-if="error" class="error" role="alert">{{ error }}</p>
      <div v-if="confirming && stored" class="confirm" role="alertdialog" :aria-label="signingOut ? tr('确认移除凭据') : tr('确认删除供应商')">
        <span>{{ signingOut ? tr('移除 {0} 的本机凭据并停用？将保留模型设置。', baseline.catalog.name) : tr('删除「{0}」及其保存的密钥？', stored.name) }}</span>
        <button class="btn" type="button" @click="confirming = false">{{ tr('保留') }}</button>
        <button class="btn danger" type="button" :disabled="coreDesktop && (!props.provider?.id || stale || !!testing || (signingOut && dirty))" @click="remove">{{ signingOut ? tr('确认移除') : tr('确认删除') }}</button>
      </div>
      <div v-else class="footer">
        <button v-if="builtIn && !advanced" type="button" class="advanced" aria-expanded="false" @click="advanced = true">
          <Icon name="chevron" :size="12"/>{{ tr('高级设置') }}
        </button>
        <button v-if="canSignOut" type="button" class="btn quiet delete" :disabled="stale || dirty || !!testing" @click="confirming = 'credentials'">{{ provider.deviceLogin ? tr('退出登录') : tr('移除凭据') }}</button>
        <button v-if="stored && (details || !canSignOut)" type="button" class="btn quiet delete" :disabled="coreDesktop && (!props.provider?.id || stale || !!testing)" @click="confirming = 'provider'">{{ tr('删除供应商') }}</button>
        <span class="grow"></span>
        <button v-if="useAsDefault" type="button" class="btn" :disabled="dirty || stale || !!testing" @click="selectDefault">{{ tr('设为默认') }}</button>
        <button type="button" class="btn" @click="coreDesktop ? closeCore() : emit('close')">{{ dirty || !stored ? tr('取消') : tr('收起') }}</button>
        <button class="btn primary" type="submit" :disabled="stale || missingCredential || (!dirty && !!stored)">{{ saving ? tr('保存中…') : tr('保存') }}</button>
      </div>
    </fieldset>
  </form>
</template>

<style scoped>
.provider-form { container-type:inline-size; }
.advanced { display:inline-flex;align-items:center;gap:5px;padding:5px 0;color:var(--fg-2);font-size:12px; }
.advanced:hover { color:var(--fg); }
.advanced[aria-expanded=true] { margin-top:10px; }
.advanced:disabled { opacity:.55; }
.advanced[aria-expanded=true] :deep(svg) { transform:rotate(90deg); }
.device-code { user-select:all;-webkit-user-select:all;white-space:normal;overflow-wrap:anywhere;letter-spacing:.06em; }
.auth-pending { display:flex;gap:12px;align-items:center;justify-content:space-between;flex-wrap:wrap;font-size:13px; }
.catalog-filter,.more-models { width:100%; margin:5px 0 8px; }
fieldset { min-width:0;border:0;margin:0;padding:0; }
.enable,.check { display:inline-flex;align-items:center;gap:8px;font-size:12.5px;color:var(--fg); }
.check { gap:6px;color:var(--fg-2); } .check input { margin:0;accent-color:var(--accent); }
.fields { display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px 14px;margin:14px 0 0; }
.fields.quick { margin-top:4px; }
.fields.quick .login-choice { order:1; }
.fields.compact { grid-template-columns:repeat(3,minmax(0,1fr));gap:10px;margin:10px 0 0; }
@container (max-width:460px) { .fields.compact { grid-template-columns:1fr 1fr; } .fields.compact label:first-child { grid-column:1 / -1; } }
.fields label { display:grid;gap:5px;min-width:0;color:var(--fg-2);font-size:12px; }
.full { grid-column:1 / -1; }
.mono { font-family:var(--mono);font-size:12px; }
.key-field { display:flex;align-items:center;position:relative; } .key-field .input { padding-right:48px; }
.key-field button { position:absolute;right:8px;font-size:11.5px;color:var(--fg-2); } .key-field button:disabled { opacity:.4; }

.models-head { display:flex;flex-wrap:wrap;align-items:center;gap:4px 8px;margin:20px 0 8px;padding-top:16px;border-top:1px solid var(--line); }
h5 { margin:0;font-size:13px;font-weight:600; }
h5 span { margin-left:4px;padding:0 6px;border-radius:9px;background:var(--bg-soft);color:var(--fg-2);font-size:11px;font-weight:500; }
.models-head .btn { flex:none;height:26px;padding:0 8px;font-size:12px; }
.online { flex:1 1 180px;min-width:0;color:var(--fg-3);font-size:12px;overflow-wrap:anywhere; }
.online.failed { color:var(--err); }
.model { padding:10px 12px;border:1px solid var(--line);border-radius:10px;background:var(--bg-elev); }
.model + .model { margin-top:8px; }
.model.off .fields,.model.off .model-id { opacity:.55; }
.model-top { display:flex;align-items:center;gap:10px; }
.model-top .input { flex:1;font-weight:550; }
.model-foot { display:flex;align-items:center;gap:14px;flex-wrap:wrap;margin-top:10px; }
.grow { flex:1; }
.result { font-size:12px;color:var(--ok); } .result.failed { color:var(--err);overflow-wrap:anywhere; }
.btn.small { height:26px;padding:0 8px;font-size:12px; }

.footer,.confirm { display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-top:16px; }
.btn { font-size:12.5px; }
.advanced + .delete,.delete + .delete { margin-left:0; }
.delete { color:var(--err);margin-left:-10px; } .delete:hover:not(:disabled) { color:var(--err);background:var(--err-bg); }
.confirm { padding:10px 12px;border-radius:9px;background:var(--err-bg);font-size:12.5px; }
.confirm span { flex:1;min-width:0; }
.error { margin:14px 0 0;padding:8px 12px;border-radius:8px;background:var(--err-bg);color:var(--err);font-size:12px; }
</style>
