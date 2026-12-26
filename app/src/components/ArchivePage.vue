<script setup>
// Everything put away, in place of the conversation: projects, then conversations.
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { threadName, tr } from "../lib/i18n.js";
import { windows } from "../lib/platform.js";
import { core, coreArchiveProject, coreArchiveSession, coreDeleteArchived, coreProjectArchived } from "../lib/coreDesktop.js";
import { folderName, placeName } from "../lib/threadPlace.js";
import Icon from "./Icon.vue";

const emit = defineEmits(["close"]);
const query = ref(""), page = ref(null);
onMounted(() => page.value?.focus({ preventScroll: true }));
const matches = text => text.toLowerCase().includes(query.value.trim().toLowerCase());
const all = computed(() => core.settings.archivedProjects.length + core.threads.filter(thread => thread.archived).length);
const projects = computed(() => core.settings.archivedProjects.filter(project => matches(`${project.name || ""} ${project.cwd || ""}`)));
const sessions = computed(() => core.threads.filter(thread => thread.archived && matches(`${thread.name || ""} ${thread.cwd || ""}`)));
const rows = computed(() => [
  ...projects.value.map(project => ({ key: `project:${project.id}`, icon: "folder", name: project.name || folderName(project.cwd), note: project.cwd || "", projectIds: [project.id], threadIds: [],
    restore: tr('恢复项目 '), remove: tr('删除项目 '), confirm: tr('确认删除项目 '),
    held: core.projectArchiveBusy.has(String(project.id)), run: () => coreArchiveProject(project.id, false) })),
  ...sessions.value.map(thread => ({ key: `core:${thread.threadId}`, icon: "chat", name: threadName(thread.name) || tr('未命名会话'), projectIds: [], threadIds: [thread.threadId],
    note: [placeName(thread), coreProjectArchived(thread) && tr('项目已归档')].filter(Boolean).join(" · "),
    restore: tr('恢复会话 '), remove: tr('删除会话 '), confirm: tr('确认删除会话 '),
    held: !thread.sessionRef || core.sessionBusy.has(thread.threadId) || coreProjectArchived(thread), run: () => coreArchiveSession(thread.threadId, false),
    kept: !thread.sessionRef || core.sessionBusy.has(thread.threadId) || ["starting", "running"].includes(thread.status) || core.openingIds.has(thread.threadId) })),
]);

// Deleting asks twice. The first click is bound to the very entries on screen; when they change it
// has to be asked again.
const armed = ref(null), deleting = ref(false);
let timer = null;
const signature = computed(() => rows.value.map(row => row.key).join("\n"));
function disarm() { armed.value = null; clearTimeout(timer); }
watch(signature, disarm);
onBeforeUnmount(disarm);
async function remove(key, targets) {
  if (deleting.value) return;
  if (armed.value !== key) {
    armed.value = key;
    clearTimeout(timer);
    timer = setTimeout(disarm, 4000);
    return;
  }
  disarm();
  deleting.value = true;
  try { await coreDeleteArchived(targets.flatMap(row => row.projectIds), targets.flatMap(row => row.threadIds)); }
  finally { deleting.value = false; }
}
function onEscape(event) {
  if (event.defaultPrevented) return;
  event.preventDefault();
  query.value ? query.value = "" : emit("close");
}
</script>

<template>
  <section ref="page" class="archive-page" tabindex="-1" :aria-label="tr('已归档')" @keydown.esc="onEscape">
    <header class="bar" :data-tauri-drag-region="windows ? undefined : ''">
      <slot name="lead" />
      <h1 :data-tauri-drag-region="windows ? undefined : ''">{{ tr('已归档') }}</h1>
      <button class="icon-btn" type="button" :title="tr('关闭')" :aria-label="tr('关闭')" @click="emit('close')"><Icon name="x" :size="15" /></button>
    </header>
    <div class="scroll">
      <div class="col">
        <div v-if="all > 1" class="tools">
          <label><Icon name="search" :size="14" /><input v-model="query" type="search" :placeholder="tr('搜索归档')" :aria-label="tr('搜索归档')" /></label>
          <button v-if="rows.length" class="round-btn all" type="button" :class="{ armed: armed === 'all' }" :disabled="deleting" @click="remove('all', rows)">{{ armed === 'all' ? tr('确认删除 {0} 项', rows.length) : tr('全部删除') }}</button>
        </div>
        <ul v-if="rows.length" class="card">
          <li v-for="row in rows" :key="row.key">
            <Icon :name="row.icon" :size="15" />
            <span class="name"><b>{{ row.name }}</b><small v-if="row.note" :title="row.note">{{ row.note }}</small></span>
            <button class="round-btn restore" type="button" :disabled="row.held" :aria-label="row.restore + row.name" @click="row.run()">{{ tr('恢复') }}</button>
            <button class="round-btn remove" type="button" :class="{ armed: armed === row.key }" :disabled="row.kept || deleting" :aria-label="(armed === row.key ? row.confirm : row.remove) + row.name" @click="remove(row.key, [row])">{{ armed === row.key ? tr('确认删除') : tr('删除') }}</button>
          </li>
        </ul>
        <p v-else class="empty">{{ query.trim() ? tr('没有匹配的归档') : tr('暂无归档') }}</p>
      </div>
    </div>
  </section>
</template>

<style scoped>
.archive-page { position:absolute;inset:0;z-index:21;display:grid;grid-template-rows:auto minmax(0,1fr);border-radius:inherit;background:var(--bg);outline:none; }
.bar { display:flex;align-items:center;gap:12px;height:var(--bar-height,46px);padding:0 12px 0 20px; }
h1 { flex:1;min-width:0;margin:0;font-size:14px;font-weight:600; }
.scroll { overflow:auto; }
.col { width:min(720px,100% - 40px);margin:0 auto;padding:14px 0 28px; }
.tools { display:flex;align-items:center;gap:8px;margin-bottom:12px; }
.tools label { flex:1;display:flex;align-items:center;gap:8px;min-width:0;height:32px;padding:0 10px;border-radius:8px;background:var(--bg-soft);color:var(--fg-3); }
input { flex:1;min-width:0;border:0;outline:0;background:none;color:var(--fg);font-size:13px;user-select:text; }
.card { margin:0;padding:0;list-style:none;border:1px solid var(--line);border-radius:14px;background:var(--bg-elev); }
li { display:flex;align-items:center;gap:8px;min-height:46px;padding:6px 12px 6px 16px; }
li + li { border-top:1px solid var(--line); }
li > svg { flex:none;margin-right:2px;color:var(--fg-3); }
.name { flex:1;min-width:0;display:grid;line-height:1.45; }
.name > * { overflow:hidden;text-overflow:ellipsis;white-space:nowrap; }
.name b { font-weight:400; }
.name small { color:var(--fg-3);font-size:12px; }
.round-btn { flex:none;min-height:26px;padding:0 9px;border-radius:7px;background:color-mix(in srgb,var(--fg) 6%,transparent);color:var(--fg-2);font-size:12.5px; }
.round-btn:hover:not(:disabled) { background:var(--bg-active);color:var(--fg); }
.round-btn:disabled { opacity:.5; }
.round-btn.remove:not(:hover, .armed) { background:none; }
.round-btn.armed, .round-btn.armed:hover:not(:disabled) { background:color-mix(in srgb,var(--err) 10%,transparent);color:var(--err); }
.empty { padding:10px 0;color:var(--fg-2);font-size:13.5px; }
</style>
