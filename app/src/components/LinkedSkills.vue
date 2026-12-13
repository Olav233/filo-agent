<script setup>
import { tr } from "../lib/i18n.js";
// Which other tools' skills project sessions load (src-tauri/src/capabilities.rs links them).
import { computed, onMounted, ref } from "vue";
import Icon from "./Icon.vue";
import { linkedSkillSources, setLinkedSkillSource } from "../lib/pi.js";
import { loadHubCapabilities, toast } from "../lib/store.js";

import { coreDesktop, coreToast } from "../lib/coreDesktop.js";
import { catalogs, loadCapabilities, setSkillSource } from "../lib/coreCapabilities.js";

const legacy = ref([]);
const sources = computed(() => coreDesktop ? catalogs.sources : legacy.value);
const saving = ref("");
const loading = ref(true);

onMounted(async () => {
  try { if (coreDesktop) await loadCapabilities(); else legacy.value = await linkedSkillSources(); }
  catch (e) { toast(String(e), "error"); }
  finally { loading.value = false; }
});

async function toggle(source, event) {
  const enabled = event.target.checked;
  event.target.checked = source.enabled;
  if (saving.value) return;
  saving.value = source.id;
  try {
    if (coreDesktop) return await setSkillSource(source.id, enabled);
    legacy.value = await setLinkedSkillSource(source.id, enabled);
    // The hub's / menu lists the linked skills too.
    loadHubCapabilities({ force: true });
  } catch (e) { (coreDesktop ? coreToast : toast)(String(e), "error"); }
  finally { saving.value = ""; }
}
const home = dir => dir.replace(/^\/Users\/[^/]+/, "~");
</script>

<template>
  <div class="sources">
    <p v-if="loading" class="empty">{{ tr('正在读取…') }}</p>
    <p v-else-if="coreDesktop && catalogs.error" class="empty" role="alert">{{ catalogs.error }} <button type="button" class="btn" @click="loadCapabilities">{{ tr('重试') }}</button></p>
    <label v-for="s in sources" :key="s.id" class="source" :class="{ off: !s.exists }">
      <span class="text">
        <strong>{{ s.name }}</strong>
        <small>{{ home(s.dir) }}<template v-if="!s.exists"> {{ tr('· 没有这个文件夹') }}</template><template v-else-if="s.enabled"> {{ tr('· 已引入') }} {{ s.linked }} {{ tr('个') }}</template></small>
      </span>
      <Icon v-if="saving === s.id" class="spin" name="refresh" :size="13" aria-hidden="true"/>
      <input class="switch" type="checkbox" role="switch" :aria-label="tr('引入 {0} 的技能', s.name)" :checked="s.enabled"
        :disabled="!!saving || !s.exists" :aria-busy="saving === s.id || undefined" @change="toggle(s, $event)"/>
    </label>
  </div>
</template>

<style scoped>
.sources { border:1px solid var(--line); border-radius:12px; background:var(--bg); overflow:hidden; }
.source { display:flex; align-items:center; gap:10px; min-height:48px; padding:8px 12px; }
.source + .source { border-top:1px solid var(--line); }
.source.off { color:var(--fg-3); }
.text { flex:1; min-width:0; display:grid; }
.text strong { font-size:13px; font-weight:550; }
.text small { overflow:hidden; white-space:nowrap; text-overflow:ellipsis; padding:0; font-size:11.5px; color:var(--fg-3); }
.empty { padding:12px; margin:0; font-size:12px; color:var(--fg-3); }
.spin { color:var(--fg-3); animation:spin 1s linear infinite; }
@keyframes spin { to { transform:rotate(360deg); } }
@media (prefers-reduced-motion: reduce) { .spin { animation:none; } }
</style>
