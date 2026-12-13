<script setup>
import { tr } from "../lib/i18n.js";
import { computed, reactive, ref, watch } from "vue";
import Icon from "./Icon.vue";
import UiSelect from "./UiSelect.vue";
import { state, groupModels, isModelVisible, providerLabel, setModelsVisible, visibleModels as piVisibleModels } from "../lib/store.js";
import { core, coreDesktop, coreModelCatalog, coreModelProviderLabel } from "../lib/coreDesktop.js";

const provider = ref("");
const query = ref("");
const models = computed(() => coreDesktop ? coreModelCatalog.value : state.models);
const visibleModels = computed(() => coreDesktop ? models.value.filter(isModelVisible) : piVisibleModels.value);
const providers = computed(() => [...new Set(models.value.map(m => m.provider))]);
const label = id => coreDesktop ? coreModelProviderLabel(id) : providerLabel(id);
watch(providers, ids => { if (!ids.includes(provider.value)) provider.value = ""; });
const groups = computed(() => {
  const selected = provider.value ? models.value.filter(m => m.provider === provider.value) : models.value;
  if (!coreDesktop) return groupModels(selected, query.value);
  const term = query.value.trim().toLowerCase();
  const matching = term ? selected.filter(model => `${model.provider}/${model.id} ${label(model.provider)} ${model.name || ""}`.toLowerCase().includes(term)) : selected;
  return groupModels(matching, "");
});
const matching = computed(() => [...groups.value.values()].flat());
const filtered = computed(() => !!(query.value.trim() || provider.value));
const expanded = reactive(new Set());
const foldedMatches = reactive(new Set());
watch([query, provider], () => foldedMatches.clear());
const groupOpen = id => filtered.value ? !foldedMatches.has(id) : expanded.has(id);
function toggleGroup(id) {
  const overrides = filtered.value ? foldedMatches : expanded;
  if (overrides.has(id)) overrides.delete(id);
  else overrides.add(id);
}
const shownIn = list => list.filter(isModelVisible).length;
const allShown = computed(() => shownIn(matching.value) === matching.value.length);
</script>

<template>
  <section class="visibility" aria-labelledby="visibility-heading">
    <div class="group-head">
      <h4 id="visibility-heading" tabindex="-1">{{ tr('模型菜单') }}</h4>
      <span v-if="models.length" class="count">{{ tr('显示') }} <b>{{ visibleModels.length }}</b> / {{ models.length }}</span>
    </div>
    <div v-if="!models.length" class="card placeholder">{{ coreDesktop && core.settingsLoading && !core.settingsLoaded ? tr('正在读取…') : state.running || coreDesktop ? tr('连接供应商后，可在这里选择聊天模型菜单中显示哪些模型。') : tr('等待 pi 读取可用模型…') }}</div>
    <div v-else class="card">
      <div class="filters">
        <label class="search"><Icon name="search" :size="14"/><input v-model="query" type="search" :placeholder="tr('搜索模型')" :aria-label="tr('搜索可用模型')"/></label>
        <UiSelect v-if="providers.length > 1" v-model="provider" class="provider" :label="tr('按供应商筛选')"
          :options="[{ value: '', label: tr('全部供应商') }, ...providers.map(id => ({ value: id, label: label(id) }))]"/>
        <button v-if="matching.length" type="button" class="btn quiet bulk" @click="setModelsVisible(matching, !allShown)">
          {{ allShown ? (filtered ? tr('隐藏筛选结果') : tr('全部隐藏')) : (filtered ? tr('显示筛选结果') : tr('全部显示')) }}
        </button>
      </div>
      <div v-if="matching.length" class="models">
        <div v-for="[id, list] in groups" :key="id" class="group" role="group" :aria-label="label(id)">
          <div class="group-row">
            <h5>
              <button type="button" class="group-disclosure" :aria-expanded="groupOpen(id)" @click="toggleGroup(id)">
                <Icon class="caret" name="chevron" :size="12" aria-hidden="true"/>
                <span class="group-name">{{ label(id) }}</span>
                <span class="group-count">{{ shownIn(list) }} / {{ list.length }}</span>
              </button>
            </h5>
            <button v-if="list.length > 1" type="button" class="group-toggle" @click="setModelsVisible(list, shownIn(list) !== list.length)">
              {{ shownIn(list) === list.length ? tr('全部隐藏') : tr('全部显示') }}
            </button>
          </div>
          <template v-if="groupOpen(id)">
            <label v-for="m in list" :key="m.id" class="model" :class="{ hidden:!isModelVisible(m) }">
              <span class="name"><span>{{ m.name || m.id }}</span><small v-if="m.name && m.name !== m.id">{{ m.id }}</small></span>
              <input class="switch" type="checkbox" role="switch" :checked="isModelVisible(m)" :aria-label="tr('在模型菜单中显示 ') + (m.name || m.id)"
                @change="setModelsVisible([m], $event.target.checked)"/>
            </label>
          </template>
        </div>
      </div>
      <p v-else class="placeholder">{{ tr('没有匹配的模型') }}</p>
    </div>
  </section>
</template>

<style scoped>
.visibility { display:grid;gap:10px;min-width:0; }
.group-head { display:flex;align-items:center;gap:8px;min-height:30px; }
.group-head h4 { flex:1;margin:0;font-size:13.5px;font-weight:600;outline:none; }
.count { font-size:12px;color:var(--fg-3); } .count b { color:var(--fg);font-weight:600; }
.card { border:1px solid var(--line);border-radius:12px;background:var(--bg-elev);overflow:hidden; }
.placeholder { margin:0;padding:18px 16px;color:var(--fg-2);font-size:12.5px; }

.filters { display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:10px 12px;border-bottom:1px solid var(--line);background:var(--bg); }
.search { flex:1 1 160px;display:flex;align-items:center;gap:7px;min-width:0;height:30px;padding:0 9px;border:1px solid var(--line-strong);border-radius:8px;background:var(--bg-elev);color:var(--fg-3); }
.search:focus-within { border-color:var(--focus-line); }
.search input { flex:1;width:0;border:0;outline:0;background:transparent;color:var(--fg);font-size:12.5px; }
.provider { flex:none;width:170px;height:30px; }
.bulk { height:30px;padding:0 8px;font-size:12px; }

.models { max-height:300px;overflow:auto;overscroll-behavior:contain; }
.group + .group { border-top:1px solid var(--line); }
.group-row { position:sticky;top:0;z-index:1;display:flex;align-items:center;gap:8px;padding:3px 10px;background:var(--bg-elev); }
.group-row h5 { flex:1;min-width:0;margin:0; }
.group-disclosure { display:flex;align-items:center;gap:7px;width:100%;min-height:32px;padding:4px;border-radius:6px;text-align:left; }
.group-disclosure:hover { background:var(--bg-hover); }
.group-disclosure:focus-visible { outline:2px solid var(--focus-ring);outline-offset:-2px; }
.caret { flex:none;color:var(--fg-3); }
.group-disclosure[aria-expanded="true"] .caret { transform:rotate(90deg); }
.group-name { overflow-wrap:anywhere;font-size:12px;font-weight:600; }
.group-count { flex:none;font-size:11px;font-weight:400;color:var(--fg-3);font-variant-numeric:tabular-nums; }
.group-toggle { font-size:11.5px;color:var(--fg-3);padding:1px 6px;border-radius:5px; }
.group-toggle:hover { color:var(--fg);background:var(--bg-hover); }
.model { display:flex;align-items:center;gap:12px;min-height:38px;padding:5px 14px 5px 33px;cursor:pointer; }
.model:hover { background:var(--bg-hover); }
.name { flex:1;min-width:0;display:grid;font-size:12.5px; }
.name span { overflow-wrap:anywhere; }
.name small { font:11px var(--mono);color:var(--fg-3);overflow-wrap:anywhere; }
.model.hidden .name span { color:var(--fg-3); }
</style>
