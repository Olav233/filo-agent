<script setup>
// Details under 设置 → 浏览器操控. The switch sits on the row itself (SettingsDialog.vue);
// this card appears while the switch is on, or while Chrome for Testing is downloading.
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from "vue";
import { tr } from "../lib/i18n.js";
import Icon from "./Icon.vue";
import UiSelect from "./UiSelect.vue";
import {
  SOURCES, browser as b, loadBrowser, setBrowserEnabled, cancelProfileChoice, chooseBrowser, openBrowser, clearBrowserData, deleteDownloadedBrowser,
  downloadBrowser, cancelBrowserDownload, stopBrowserPolling, installLocation,
} from "../lib/browserSettings.js";

const confirming = ref(""); // "clear" | "delete"
onMounted(loadBrowser);
const profile = ref("fresh");
const freshOption = ref(null);
watch(() => b.choosingProfile, async choosing => {
  if (!choosing) return;
  profile.value = "fresh";
  await nextTick();
  freshOption.value?.focus({ preventScroll: true });
  freshOption.value?.closest("fieldset")?.scrollIntoView({ block: "nearest" });
});
onUnmounted(() => {
  stopBrowserPolling();
  if (b.choosingProfile) cancelProfileChoice();
});

const s = computed(() => b.settings);
const shown = computed(() => !!s.value && (s.value.enabled || !!b.download?.active));
const current = computed(() => s.value?.browsers.find(x => x.path === s.value.selected) || s.value?.browsers[0]);
// The downloaded Chrome for Testing gets its delete button on its own row when it is the one in use.
const usingDownload = computed(() => current.value?.name === "Chrome for Testing");
// Same-named installs (e.g. /Applications and ~/Applications) are told apart by where they live.
const options = computed(() => (s.value?.browsers || []).map(x => ({
  value: x.path,
  label: s.value.browsers.filter(y => y.name === x.name).length > 1 ? `${x.name} · ${installLocation(x.path)}` : x.name,
})));
const mb = n => Math.round((n || 0) / 1048576);
const sourceOptions = SOURCES.map(([value, label]) => ({ value, label }));
const percent = computed(() => b.download?.total ? Math.min(100, b.download.received / b.download.total * 100) : 0);

async function confirm(action) {
  confirming.value = "";
  await action();
}
</script>

<template>
  <fieldset v-if="b.choosingProfile" class="card profile-choice" :disabled="b.busy" @keydown.esc.stop.prevent="cancelProfileChoice">
    <legend>{{ tr('选择浏览器配置') }}</legend>
    <label><input ref="freshOption" v-model="profile" type="radio" name="browser-profile" value="fresh" />{{ tr('使用新配置') }}</label>
    <label><input v-model="profile" type="radio" name="browser-profile" value="legacy" />{{ tr('沿用旧版 Filo 的登录状态') }}</label>
    <p>{{ tr('沿用后，Filo 可以访问旧版专用浏览器中已登录的网站。') }}</p>
    <div class="actions">
      <button type="button" class="btn sm" @click="cancelProfileChoice">{{ tr('取消') }}</button>
      <button type="button" class="btn sm primary" @click="setBrowserEnabled(true, profile)">{{ tr('启用浏览器') }}</button>
    </div>
  </fieldset>
  <div v-else-if="shown" class="card">
    <template v-if="s.browsers.length">
      <div class="item">
        <span class="tile"><Icon name="globe" :size="15"/></span>
        <div class="text">
          <strong>{{ current.name }}</strong>
          <small v-if="usingDownload">{{ tr('已下载，只供 Filo 使用') }}</small>
          <small v-else :title="current.path">{{ installLocation(current.path) }}</small>
        </div>
        <template v-if="usingDownload">
          <template v-if="confirming === 'delete'">
            <button type="button" class="btn sm" @click="confirming = ''">{{ tr('取消') }}</button>
            <button type="button" class="btn sm danger" :disabled="b.busy" @click="confirm(deleteDownloadedBrowser)">{{ tr('删除') }}</button>
          </template>
          <button v-else type="button" class="icon-btn" :disabled="b.busy" :aria-label="tr('删除已下载的浏览器')" :title="tr('删除已下载的浏览器')" @click="confirming = 'delete'"><Icon name="trash" :size="14"/></button>
        </template>
        <UiSelect v-if="options.length > 1" class="pick" size="sm" :label="tr('使用的浏览器')" :model-value="s.selected || current.path"
          :options="options" :disabled="b.busy" @update:model-value="chooseBrowser" />
      </div>
      <div v-if="b.download?.installed && !usingDownload" class="item">
        <span class="tile"><Icon name="arrow-down" :size="15"/></span>
        <div class="text">
          <strong>Chrome for Testing</strong>
          <small>{{ tr('已下载，只供 Filo 使用') }}</small>
        </div>
        <template v-if="confirming === 'delete'">
          <button type="button" class="btn sm" @click="confirming = ''">{{ tr('取消') }}</button>
          <button type="button" class="btn sm danger" :disabled="b.busy" @click="confirm(deleteDownloadedBrowser)">{{ tr('删除') }}</button>
        </template>
        <button v-else type="button" class="icon-btn" :disabled="b.busy" :aria-label="tr('删除已下载的浏览器')" :title="tr('删除已下载的浏览器')" @click="confirming = 'delete'"><Icon name="trash" :size="14"/></button>
      </div>
      <div class="foot">
        <template v-if="confirming === 'clear'">
          <span class="msg" role="alert">{{ s.profileChoice === 'legacy' ? tr('这会同时清除旧版 Filo 专用浏览器的登录状态。') : tr('清除后，所有网站的登录状态都会丢失。') }}</span>
          <button type="button" class="btn sm" @click="confirming = ''">{{ tr('取消') }}</button>
          <button type="button" class="btn sm danger" :disabled="b.busy" @click="confirm(clearBrowserData)">{{ tr('清除') }}</button>
        </template>
        <template v-else>
          <span class="msg">{{ s.profileChoice === 'legacy' ? tr('正在使用旧版 Filo 的浏览器配置。') : tr('需要登录的网站，先在这个浏览器里登录一次，之后会保持登录。') }}</span>
          <button type="button" class="btn sm" :disabled="b.busy || !s.profile" @click="confirming = 'clear'">{{ tr('清除数据') }}</button>
          <button type="button" class="btn sm" :disabled="b.busy" @click="openBrowser">{{ tr('打开浏览器') }}</button>
        </template>
      </div>
    </template>

    <template v-else>
      <div class="item">
        <span class="tile warn"><Icon name="globe" :size="15"/></span>
        <div class="text wrap">
          <strong>{{ tr('没有找到可用的浏览器') }}</strong>
          <small v-if="b.download">{{ tr('需要 Chrome、Edge、Brave 或 Chromium。也可以下载 Chrome for Testing，只供 Filo 使用。') }}</small>
          <small v-else>{{ tr('需要 Edge 或 Chrome。') }}</small>
        </div>
      </div>
      <div v-if="b.download" class="foot">
        <template v-if="b.download.active">
          <div class="progress" role="progressbar" :aria-label="tr('下载进度')" aria-valuemin="0" aria-valuemax="100" :aria-valuenow="Math.round(percent)">
            <i :style="{ width: percent + '%' }"></i>
          </div>
          <span class="count">{{ mb(b.download.received) }} / {{ mb(b.download.total) }} MB</span>
          <button type="button" class="btn sm" @click="cancelBrowserDownload">{{ tr('取消') }}</button>
        </template>
        <template v-else>
          <span class="source">{{ tr('下载源') }}</span>
          <UiSelect v-model="b.source" class="pick" size="sm" :label="tr('下载源')" :options="sourceOptions" :disabled="b.busy" />
          <span class="grow"></span>
          <button type="button" class="btn sm primary" :disabled="b.busy" @click="downloadBrowser">{{ tr('下载（约 {0} MB）', mb(b.download.total)) }}</button>
        </template>
      </div>
    </template>
  </div>
  <p v-if="b.error" class="error" role="alert"><Icon name="shield" :size="14"/>{{ tr(b.error) }}</p>
</template>

<style scoped>
fieldset.profile-choice { scroll-margin:12px; min-width:0; margin:10px 0 0; padding:10px 12px; font-size:13px; }
.profile-choice legend { padding:0 4px; font-weight:550; }
.profile-choice label { display:flex; align-items:center; gap:8px; padding:5px 0; cursor:pointer; }
.profile-choice input { margin:0; accent-color:var(--accent); }
.profile-choice p { margin:2px 0 10px 21px; font-size:12px; line-height:1.5; color:var(--fg-2); }
.profile-choice .actions { display:flex; gap:8px; justify-content:flex-end; flex-wrap:wrap; }
.card { border:1px solid var(--line); border-radius:12px; background:var(--bg); overflow:hidden; animation:rise-in var(--t) var(--ease-out); }
.item { display:flex; align-items:center; gap:10px; min-height:52px; padding:8px 10px 8px 12px; }
.item + .item { border-top:1px solid var(--line); }
.tile { flex:none; display:grid; place-items:center; width:28px; height:28px; border-radius:8px; background:var(--bg-soft); color:var(--fg-2); }
.tile.warn { background:color-mix(in srgb, var(--warn) 13%, transparent); color:var(--warn); }
.text { flex:1; min-width:0; display:grid; }
.text strong { font-size:13px; font-weight:550; }
.text small { overflow:hidden; white-space:nowrap; text-overflow:ellipsis; font-size:11.5px; color:var(--fg-3); }
.text.wrap small { white-space:normal; line-height:1.5; }
.pick { flex:none; width:180px; }
.foot { display:flex; align-items:center; gap:8px; min-height:44px; padding:8px 10px 8px 12px; border-top:1px solid var(--line); background:var(--bg-elev); font-size:12px; line-height:1.5; color:var(--fg-2); }
.foot .msg { flex:1; min-width:0; }
.foot .source { flex:none; }
.foot .grow { flex:1; }
.btn.sm { flex:none; height:26px; padding:0 10px; font-size:12px; }
.progress { flex:1; height:6px; border-radius:3px; background:var(--bg-soft); overflow:hidden; }
.progress i { display:block; height:100%; border-radius:inherit; background:var(--accent); transition:width .3s var(--ease-out); }
.count { flex:none; font-variant-numeric:tabular-nums; color:var(--fg-3); }
.error { display:flex; align-items:flex-start; gap:8px; margin:0; padding:10px 12px; border-radius:10px; background:color-mix(in srgb, var(--warn) 10%, transparent); color:var(--fg); font-size:12.5px; line-height:1.5; }
.error :deep(svg) { flex:none; margin-top:2px; color:var(--warn); }
@media (max-width:640px) { .foot { flex-wrap:wrap; } .pick { width:150px; } }
</style>
