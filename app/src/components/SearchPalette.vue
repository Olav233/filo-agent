<script setup>
// ⌘K: core's search over titles and messages, above everything else. Arrow keys move, Enter opens.
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { threadName, tr } from "../lib/i18n.js";
import { core, coreOpenThread, coreProjectArchived, coreSearchSidebar, coreSelectThread, coreSidebarThreads, coreVisibleThreads } from "../lib/coreDesktop.js";
import { ago, isConversation, placeName } from "../lib/threadPlace.js";
import Icon from "./Icon.vue";

const emit = defineEmits(["close", "open"]);
const input = ref(null), list = ref(null);
const query = ref(""), hits = ref([]), searching = ref(false), error = ref(""), at = ref(0);
const term = computed(() => query.value.trim());
const back = document.activeElement;
onMounted(() => input.value?.focus());
let alive = true;
onBeforeUnmount(() => { alive = false; if (back?.isConnected) back.focus?.({ preventScroll: true }); });

// What core can answer differently for the same words: the threads there are, their names and
// whether they are archived. Streaming, busy flags and usage leave it alone.
const searchable = computed(() => JSON.stringify(coreVisibleThreads.value.filter(thread => !thread.local)
  .map(thread => [thread.threadId, thread.role || "", thread.name || "", !!thread.archived, coreProjectArchived(thread), thread.projectId ?? null])));
let asked = 0;
watch([term, searchable], ([words], [before], clean) => {
  if (words !== before) { hits.value = []; at.value = 0; }
  error.value = "";
  searching.value = !!words;
  if (!words) return;
  const own = ++asked;
  const current = () => alive && own === asked && words === term.value;
  const timer = setTimeout(async () => {
    try { const rows = await coreSearchSidebar(words); if (current()) hits.value = rows; }
    catch (reason) { if (current()) error.value = reason?.message || String(reason); }
    finally { if (current()) searching.value = false; }
  }, 200);
  clean(() => clearTimeout(timer));
});
// Rows are read from the live list, so a late answer cannot bring back what was deleted meanwhile.
const threadOf = id => coreVisibleThreads.value.find(thread => !thread.local && thread.threadId === id);
const recent = computed(() => coreSidebarThreads.value.filter(thread => !thread.local && isConversation(thread))
  .sort((a, b) => (b.modified || 0) - (a.modified || 0)).slice(0, 7).map(thread => ({ thread, text: "" })));
const found = computed(() => hits.value.map(({ threadId, matchedText }) => ({ thread: threadOf(threadId), text: matchedText })).filter(row => row.thread));
const rows = computed(() => (term.value ? found.value : recent.value).map(({ thread, text }) => {
  const name = threadName(thread.name) || tr('未命名会话');
  return { thread, name, text: text.trim() === name ? "" : text, place: projectsOf(thread) || placeName(thread), when: Number.isFinite(thread.modified) ? ago(thread.modified) : "" };
}));
watch(() => rows.value.length, length => { at.value = Math.min(at.value, Math.max(0, length - 1)); });
/** The projects a conversation sent work to, or the one it does the work in. */
function projectsOf(thread) {
  const names = core.requirements.filter(row => [row.hubThreadId, row.leadThreadId, ...(row.followUps ?? []).map(follow => follow.hubThreadId)].includes(thread.threadId)).map(row => row.project?.name).filter(Boolean);
  return [...new Set(names)].join(tr('、'));
}
function move(step) {
  if (!rows.value.length) return;
  at.value = (at.value + step + rows.value.length) % rows.value.length;
  nextTick(() => list.value?.querySelector("[aria-selected=true]")?.scrollIntoView({ block: "nearest" }));
}
let picking = 0;
async function pick(row) {
  if (!row) return;
  const own = ++picking, { threadId, role } = row.thread;
  coreSelectThread(threadId);
  if (core.selectedId !== threadId) return;
  if (role === "hub") core.currentProjectsOnly = true;
  emit("open");
  // A failed open keeps the results, so that the same one can be asked for again.
  try { await coreOpenThread(threadId); } catch { return; }
  if (alive && own === picking && core.selectedId === threadId) emit("close");
}
function onKey(event) {
  if (event.isComposing) return;
  const act = { ArrowDown: () => move(1), ArrowUp: () => move(-1), Enter: () => pick(rows.value[at.value]), Escape: () => emit("close"), Tab: () => {} }[event.key];
  if (!act) return;
  event.preventDefault();
  event.stopPropagation();
  act();
}
</script>

<template>
  <div class="finder-back" @pointerdown.self="emit('close')">
    <div class="finder" role="dialog" aria-modal="true" :aria-label="tr('搜索对话')" @keydown="onKey">
      <label><Icon name="search" :size="16" /><input ref="input" v-model="query" type="text" role="combobox" aria-expanded="true" aria-controls="finder-list" :aria-activedescendant="rows.length ? 'finder-' + at : undefined"
        :placeholder="tr('搜索对话')" :aria-label="tr('搜索对话')" /></label>
      <div v-if="rows.length" id="finder-list" ref="list" class="rows" role="listbox" :aria-label="tr('搜索结果')">
        <button v-for="(row, index) in rows" :id="'finder-' + index" :key="row.thread.threadId" type="button" class="row" role="option" tabindex="-1" :aria-selected="index === at" @pointermove="at = index" @click="pick(row)">
          <span class="words"><span>{{ row.name }}</span><small v-if="row.text">{{ row.text }}</small></span>
          <span class="place">{{ row.place || row.when }}</span>
        </button>
      </div>
      <p v-else-if="error" class="empty" role="alert">{{ error }}</p>
      <p v-else-if="term" class="empty" role="status">{{ searching ? tr('正在搜索…') : tr('没有找到会话，试试其他关键词。') }}</p>
    </div>
  </div>
</template>

<style scoped>
.finder-back { position:absolute;inset:0;z-index:50;display:grid;justify-items:center;align-items:start;padding:14vh 16px 0;background:rgb(0 0 0 / 16%);animation:finder-dim .14s ease-out; }
.finder { width:min(520px,100%);padding:6px;border-radius:16px;background:var(--bg-elev);box-shadow:0 0 0 1px var(--line-strong),var(--shadow-lift);animation:finder-in .2s var(--ease-out); }
label { display:flex;align-items:center;gap:10px;padding:8px 10px 12px;color:var(--fg-3); }
input { flex:1;min-width:0;padding:0;border:0;outline:0;background:none;color:var(--fg);font-size:15px;user-select:text; }
.rows { max-height:min(380px,52vh);overflow-y:auto;scrollbar-width:none; }
.row { display:flex;align-items:center;gap:12px;width:100%;min-height:38px;padding:6px 10px;border-radius:8px;font-size:13.5px;text-align:left; }
.row[aria-selected="true"] { background:var(--bg-hover); }
.words { flex:1;min-width:0;display:grid;line-height:1.45; }
.words > * { overflow:hidden;text-overflow:ellipsis;white-space:nowrap; }
.words small { color:var(--fg-2);font-size:12px; }
.place { flex:0 1 auto;max-width:40%;overflow:hidden;color:var(--fg-3);font-size:12px;text-overflow:ellipsis;white-space:nowrap; }
.empty { margin:0;padding:10px;color:var(--fg-2);font-size:13.5px; }
@keyframes finder-dim { from { opacity:0; } }
@keyframes finder-in { from { transform:translateY(-8px) scale(.98); } }
@media (prefers-reduced-motion: reduce) { .finder-back, .finder { animation:none; } }
</style>
