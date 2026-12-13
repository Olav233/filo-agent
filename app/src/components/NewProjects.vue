<script setup>
import { tr } from "../lib/i18n.js";
// The registration prompt is shared by the conversation and workspace settings.
import { computed, ref } from "vue";
import Icon from "./Icon.vue";
import { state, registerProjects as registerLegacy, dismissNewProjects as dismissLegacy } from "../lib/store.js";

import { core, coreApplyProjects, coreDesktop, coreToast } from "../lib/coreDesktop.js";

const props = defineProps({ expanded: Boolean });
const MAX = 5;
const failed = ref(new Set());
const disabled = computed(() => coreDesktop && !!core.workspaceAction);
const candidates = computed(() => {
  if (!coreDesktop) return state.newProjects;
  const active = core.workspaceAction;
  return core.settings.pendingProjects.filter(p => !p.ignored && !p.settling).map(p => ({
    ...p, path: p.cwd,
    status: active?.action === "register" && active.paths.includes(p.cwd) ? "registering"
      : failed.value.has(p.cwd) ? "failed" : "ask",
  }));
});
const rows = computed(() => props.expanded ? candidates.value : candidates.value.slice(0, MAX));
const more = computed(() => candidates.value.length - rows.value.length);
const asking = computed(() => candidates.value.filter(p => p.status === "ask").map(p => p.path));

async function apply(paths, action) {
  if (!coreDesktop) return action === "register" ? registerLegacy(paths) : dismissLegacy(paths);
  if (disabled.value) return;
  try {
    await coreApplyProjects(paths, action);
    for (const path of paths) failed.value.delete(path);
  } catch (error) {
    if (action === "register") for (const path of paths) failed.value.add(path);
    coreToast(error?.message || String(error), "error");
  }
}
const registerProjects = paths => apply(paths, "register");
const dismissNewProjects = paths => apply(paths, "ignore");
</script>

<template>
  <section v-if="candidates.length" class="new-projects" role="region" :aria-label="tr('发现新项目')">
    <header>
      <span class="ico" aria-hidden="true"><Icon name="folder-plus" :size="14"/></span>
      <strong>{{ candidates.length > 1 ? tr('发现 {0} 个新项目，要注册吗？', candidates.length) : tr('发现新项目，要注册吗？') }}</strong>
    </header>
    <ul>
      <li v-for="p in rows" :key="p.path" :class="p.status">
        <Icon name="folder" :size="14"/>
        <span class="name" :title="p.path">{{ p.name }}<small v-if="coreDesktop && p.added"> · {{ p.path }}</small></span>
        <template v-if="p.status === 'registering'">
          <span class="state"><Icon class="spin" name="refresh" :size="12"/>{{ tr('正在注册') }}</span>
        </template>
        <template v-else-if="p.status === 'failed'">
          <span class="state err">{{ tr('注册失败') }}</span>
          <button class="btn" type="button" :disabled="disabled" @click="registerProjects([p.path])">{{ tr('重试') }}</button>
        </template>
        <template v-else>
          <button class="btn primary" type="button" :disabled="disabled" :aria-label="tr('注册 {0}', p.name)" @click="registerProjects([p.path])">{{ tr('注册') }}</button>
        </template>
        <button v-if="p.status !== 'registering'" class="icon-btn" type="button" :disabled="disabled" :aria-label="tr('忽略 {0}', p.name)" :title="tr('忽略')" @click="dismissNewProjects([p.path])"><Icon name="x" :size="13"/></button>
      </li>
    </ul>
    <p v-if="more" class="more">{{ tr('还有 {0} 个', more) }}</p>
    <footer v-if="asking.length > 1">
      <button class="btn quiet" type="button" :disabled="disabled" @click="dismissNewProjects(asking)">{{ tr('全部忽略') }}</button>
      <button class="btn primary" type="button" :disabled="disabled" @click="registerProjects(asking)">{{ tr('全部注册') }}</button>
    </footer>
  </section>
</template>

<style scoped>
.new-projects { width:288px;max-width:100%;padding:10px 12px;border:1px solid var(--line-strong);border-radius:12px;background:var(--bg-elev);box-shadow:var(--shadow);font-size:13px; }
.new-projects.registration { width:auto; margin-bottom:12px; }
header { display:flex;align-items:center;gap:8px; }
header strong { font-weight:600; }
.ico { flex:none;display:grid;place-items:center;width:24px;height:24px;border-radius:7px;background:color-mix(in srgb, var(--accent) 13%, transparent);color:var(--accent); }
ul { list-style:none;margin:8px 0 0;padding:0;display:flex;flex-direction:column;gap:4px; }
li { display:flex;align-items:center;gap:7px;min-width:0;min-height:28px;color:var(--fg-2); }
.name { flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--fg); }
.btn { height:24px;padding:0 9px;font-size:12px; }
.state { display:inline-flex;align-items:center;gap:5px;font-size:12px;color:var(--fg-2); }
.state.err { color:var(--err); }
.spin { animation:spin 1s linear infinite; }
@keyframes spin { to { transform:rotate(360deg); } }
@media (prefers-reduced-motion: reduce) { .spin { animation:none; } }
.more { margin:4px 0 0 21px;font-size:12px;color:var(--fg-3); }
footer { display:flex;justify-content:flex-end;gap:6px;margin-top:8px; }
</style>
