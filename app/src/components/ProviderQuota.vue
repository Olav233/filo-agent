<script setup>
import { locale, tr } from "../lib/i18n.js";
import { computed, onBeforeUnmount, ref, watch } from "vue";
import { listen } from "@tauri-apps/api/event";
import { invoke } from "@tauri-apps/api/core";
import { core, coreActiveRole, coreActiveThread, coreDesktop, coreModelProviderLabel, coreThreadModelRef } from "../lib/coreDesktop.js";
import { state, providerLabel, sessionModel, retryQuota, navigationBusy } from "../lib/store.js";

const names = computed(() => ({ 300:tr('5 小时'), 1440:tr('日'), 10080:tr('周'), month:tr('月') }));
const number = new Intl.NumberFormat("zh-CN",{maximumFractionDigits:1});
const amount = new Intl.NumberFormat("zh-CN",{maximumFractionDigits:3});
const date = ms => new Date(ms).toLocaleString(locale.value,{month:"numeric",day:"numeric",hour:"2-digit",minute:"2-digit"});
// Rows older than this are hidden (quota.js polls an idle session every 15 minutes).
const KEEP = 30 * 60000;
const now = ref(Date.now()), details = ref(null);
// A worker runs on the model its lead gave it and stays read-only: its view shows only samples
// already taken (agent-protocol.md). A requirement's lead is talked to like a project session,
// so it queries and refreshes like one.
const coreManaged = computed(() => coreActiveRole.value === "worker");
// The quota of the model the conversation on screen uses: in a read-only preview, the
// model of its latest reply (reported by whichever process last used that model).
const live = ref(null);
const modelRef = computed(() => {
  if (!coreDesktop || core.connection !== "ready" || !core.settingsLoaded) return null;
  const thread = coreActiveThread.value;
  // A saved read-only thread without a model must not inherit the active default account.
  return coreManaged.value ? thread?.model : coreThreadModelRef(thread);
});
// A saved provider edit and a model change invalidate the displayed sample, including when
// the new provider has an identically named model. The proxy owns timestamps and polling limits.
const sampleKey = computed(() => {
  const m = modelRef.value;
  if (!m?.provider || !m.id) return "";
  const saved = core.settings.providers.find(p => p.id === m.provider);
  return JSON.stringify([m.provider, m.id, coreManaged.value, saved?.revision, saved?.catalog?.enabled, core.settings.chatGpt?.accounts.find(a => a.id === m.provider)?.status]);
});
let serial = 0, cacheSerial = 0;
async function readQuota(force = false, fromEvent = false) {
  const key = sampleKey.value;
  if (!key) return;
  const revision = fromEvent ? serial : ++serial;
  const cacheRevision = cacheSerial;
  const { provider, id } = modelRef.value;
  try {
    const result = await invoke("preview_provider_quota", { id: provider, modelId: id, force, cachedOnly: fromEvent || coreManaged.value });
    if (key !== sampleKey.value || revision !== serial) return;
    const valid = Array.isArray(result?.windows) && Array.isArray(result?.balances) && result.updatedAt;
    // A stream may report a fresh window while an older poll is still pending.
    if ((fromEvent || cacheRevision !== cacheSerial) && (!valid || result.updatedAt < live.value?.updatedAt)) return;
    if (fromEvent) cacheSerial++;
    live.value = valid ? { ...result, provider, modelId: id } : null;
  } catch {
    // A transient host error keeps the last known meters until their normal expiry.
  }
}
if (coreDesktop) {
  let disposed = false, unlisten;
  listen("filo-provider-quota-updated", () => readQuota(false, true)).then(stop => {
    if (disposed) stop();
    else unlisten = stop;
  }).catch(() => { /* Turn completion and periodic polling remain available. */ });
  watch(sampleKey, (key, _, cleanup) => {
    live.value = null;
    if (!key) return;
    readQuota();
    if (coreManaged.value) return;
    const timer = setInterval(() => readQuota(), 15 * 60_000);
    cleanup(() => clearInterval(timer));
  }, { immediate: true });
  watch(() => core.quotaRevision, () => readQuota());
  onBeforeUnmount(() => { disposed = true; serial++; unlisten?.(); });
}
const sample = computed(() => {
  if (coreDesktop) return live.value;
  if (state.preview) {
    const model = sessionModel(state.preview.messages);
    if (!model) return null;
    const exact = state.quotas[model.provider + "/" + model.id];
    if (exact) return exact;
    // Balances belong to the account, so another model of the same provider has the right one.
    const other = Object.values(state.quotas).filter(q => q.provider === model.provider && q.balances?.length).sort((a, b) => b.updatedAt - a.updatedAt)[0];
    return other ? { ...other, modelId: model.id, windows: [] } : null;
  }
  // Live: the newest report for this model from any process, so switching conversations or
  // starting a new pi does not blank the row while that process asks again.
  const model = state.model;
  return state.running && !state.exited && model ? state.quotas[model.provider + "/" + model.id] || null : null;
});
watch(sample, (q, previous, cleanup) => {
  now.value = Date.now();
  if (details.value && (q?.provider !== previous?.provider || q?.modelId !== previous?.modelId)) details.value.open = false;
  if (!q) return;
  const timer = setInterval(() => { now.value = Date.now(); }, 60000);
  cleanup(() => clearInterval(timer));
}, {immediate:true});
const windows = computed(() => {
  const q = sample.value;
  if (!q || now.value - q.updatedAt > KEEP) return [];
  return q.windows.filter(w => names.value[w.period ?? w.minutes] && Number.isFinite(w.percent) && w.percent >= 0 && w.percent <= 100 &&
    now.value - (w.updatedAt ?? q.updatedAt) <= KEEP && (!w.resetAt || w.resetAt > now.value)).sort((a,b) => (a.minutes ?? Infinity)-(b.minutes ?? Infinity));
});
const balances = computed(() => (sample.value?.balances || []).filter(b => now.value - b.updatedAt <= KEEP));
const issues = {
  "codex-unavailable":"暂时无法读取 Codex 额度，请重试或重新授权。",
  auth:"OpenCode Go 额度接口拒绝了当前 API Key（401）。请在模型设置中核对 Go 工作区的密钥。",
  forbidden:"当前密钥无权读取 OpenCode Go 订阅额度（403）。",
  unavailable:"暂时无法连接 OpenCode Go 额度服务。",
  "no-meters":"当前凭证未取得 OpenCode Go 的用量窗口。",
};
const issue = computed(() => (coreDesktop ? !coreManaged.value : !state.preview) && issues[sample.value?.issue]);
const retrying = ref(false);
async function retry() {
  retrying.value = true;
  try { if (coreDesktop) await readQuota(true); else await retryQuota(); } finally { retrying.value = false; }
}
const hasUsage = computed(() => !!issue.value || windows.value.length > 0 || balances.value.length > 0);
function outside(e) { if (!details.value?.contains(e.target) && details.value) details.value.open=false; }
function onToggle(e) {
  if (e.currentTarget.open) document.addEventListener("pointerdown",outside);
  else document.removeEventListener("pointerdown",outside);
}
watch(hasUsage, visible => { if (!visible) document.removeEventListener("pointerdown",outside); });
onBeforeUnmount(() => document.removeEventListener("pointerdown",outside));
</script>

<template>
  <details v-if="hasUsage" ref="details" class="quota" @toggle="onToggle" @keydown.esc.stop.prevent="details.open=false">
    <summary>
      <span v-if="issue">{{ tr('额度查询失败') }}</span>
      <span v-if="balances.length">{{ tr('账户余额') }}</span>
      <span v-for="b in balances" :key="b.currency">{{ b.total }} {{ tr(b.currency) }}</span>
      <span v-if="windows.length">{{ tr('剩余额度') }}</span>
      <span v-for="(w,i) in windows" :key="i">{{ names[w.period ?? w.minutes] }}{{ windows.some(other => other !== w && (other.period ?? other.minutes) === (w.period ?? w.minutes)) ? tr(w.unit) : '' }} {{ number.format(w.percent) }}%</span>
    </summary>
    <div class="quota-detail">
      <strong>{{ coreDesktop ? coreModelProviderLabel(sample.provider) : providerLabel(sample.provider) }}</strong>
      <div v-if="issue" class="quota-row">
        <small>{{ tr(issue) }}</small>
        <button type="button" class="link" :disabled="retrying || (!coreDesktop && navigationBusy)" @click="retry">{{ tr('重新查询') }}</button>
      </div>
      <div v-for="b in balances" :key="b.currency" class="quota-row">
        <span>{{ tr('账户余额') }}</span><b>{{ b.total }} {{ tr(b.currency) }}</b>
        <small v-if="b.toppedUp != null">{{ tr('充值余额') }} {{ b.toppedUp }} {{ tr(b.currency) }}</small>
        <small v-if="b.granted != null">{{ tr('赠送余额') }} {{ b.granted }} {{ tr(b.currency) }}</small>
        <small>{{ tr('更新于') }} {{ date(b.updatedAt) }}</small>
      </div>
      <div v-for="(w,i) in windows" :key="i" class="quota-row">
        <span>{{ names[w.period ?? w.minutes] }}{{ tr('额度') }}{{ w.unit ? ' · '+tr(w.unit) : '' }}</span><b>{{ number.format(w.percent) }}%</b>
        <small v-if="w.total != null">{{ tr('剩余') }} {{ amount.format(w.remaining) }} / {{ amount.format(w.total) }} {{ tr(w.unit) }}</small>
        <small v-if="w.resetAt">{{ date(w.resetAt) }} {{ tr('重置') }}</small>
      </div>
      <small v-if="windows.length">{{ tr('更新于') }} {{ date(Math.max(...windows.map(w => w.updatedAt ?? sample.updatedAt))) }}</small>
    </div>
  </details>
</template>

<style scoped>
.quota { position:relative;min-width:0; }
summary { display:flex;flex-wrap:wrap;gap:2px 6px;align-items:center;cursor:pointer;color:var(--fg-2);list-style:none;font-variant-numeric:tabular-nums; }
summary::-webkit-details-marker { display:none; }
summary:hover,.quota[open] summary { color:var(--fg); }
.quota-detail { position:absolute;z-index:12;right:0;bottom:calc(100% + 6px);width:min(230px,calc(100vw - 32px));max-height:45vh;overflow:auto;padding:12px;border:1px solid var(--line);border-radius:9px;background:var(--bg-elev);box-shadow:var(--shadow);color:var(--fg);white-space:normal; }
.quota-row { display:grid;grid-template-columns:1fr auto;gap:2px 8px;margin:7px 0; }
small { display:block;grid-column:1/-1;font-size:11px;color:var(--fg-2); }
</style>
