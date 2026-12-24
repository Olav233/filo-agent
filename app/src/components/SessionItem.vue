<script setup>
import { threadName, tr } from "../lib/i18n.js";
import { computed, nextTick, onBeforeUnmount, ref, watch } from "vue";
import Icon from "./Icon.vue";
import { handoffPreview } from "../lib/makeReal.js";
import { core, coreArchiveSession, coreDeleteSession, coreRenameSession, coreSessionActivity } from "../lib/coreDesktop.js";

const props = defineProps({ s: Object, snippet: String, meta: String });
const emit = defineEmits(["open", "changed"]);
const label = computed(() => threadName(props.s.name) || handoffPreview(props.s.preview) || tr('未命名会话'));
const current = computed(() => props.s.threadId === core.selectedId);
const activity = computed(() => coreSessionActivity.value.get(props.s.threadId));
const running = computed(() => !!activity.value?.active || !!props.s.shellBusy || ["starting", "running"].includes(props.s.status));
// Waiting on the user: a question, card, approval or dialog in the open session, or a project lead asking.
const waiting = computed(() => !!activity.value?.waiting);
const unread = computed(() => !running.value && (!!props.s.unread));
// Only what needs attention carries a tag: a task that runs, or one that ended unseen.
const stage = computed(() => {
  return activity.value?.stage;
});
const manageable = computed(() => !!props.s.sessionRef && !props.s.local);
const operationBusy = computed(() => core.sessionBusy.has(props.s.threadId));
const renameDisabled = computed(() => !manageable.value || operationBusy.value || running.value || core.openingIds.has(props.s.threadId));
const archiveDisabled = computed(() => !manageable.value || operationBusy.value);
const deleteDisabled = computed(() => !manageable.value || operationBusy.value || running.value || core.openingIds.has(props.s.threadId));

const root = ref(null), field = ref(null), moreButton = ref(null), menuPanel = ref(null);
const menu = ref(false), confirming = ref(false), renaming = ref(false), draft = ref("");
let returnFocus = null, renameThreadId = "", renameSelectionId = "";
const menuItems = () => [...(menuPanel.value?.querySelectorAll('[role="menuitem"]') || [])].filter(item => !item.disabled);
function outside(e) { if (!root.value?.contains(e.target)) closeMenu(); }
function openMenu(e, initial = "first") {
  if (menu.value) return;
  returnFocus = e?.currentTarget || moreButton.value;
  menu.value = true; confirming.value = false;
  document.addEventListener("pointerdown", outside);
  document.addEventListener("focusin", outside);
  if (e?.type === "contextmenu" && e.detail !== 0) returnFocus?.focus({ preventScroll:true });
  if (e?.detail === 0) nextTick(() => (initial === "last" ? menuItems().at(-1) : menuItems()[0])?.focus({ preventScroll:true }));
}
function contextMenu(e) { if (manageable.value) openMenu(e); }
function openFromKeyboard(e) {
  const initial = e?.key === "ArrowUp" ? "last" : "first";
  if (!menu.value) openMenu({ currentTarget:moreButton.value, detail:0 }, initial);
  else nextTick(() => (initial === "last" ? menuItems().at(-1) : menuItems()[0])?.focus({ preventScroll:true }));
}
function closeMenu(restore = false) {
  const target = returnFocus;
  menu.value = false; confirming.value = false;
  document.removeEventListener("pointerdown", outside);
  document.removeEventListener("focusin", outside);
  returnFocus = null;
  if (restore) nextTick(() => target?.isConnected && target.focus({ preventScroll:true }));
}
function menuKeydown(e) {
  if (!menu.value) return;
  if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); closeMenu(true); return; }
  if (e.key === "Tab") { returnFocus?.focus({ preventScroll:true }); closeMenu(); return; }
  if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) return;
  const items = menuItems();
  if (!items.length) return;
  e.preventDefault();
  const current = items.indexOf(document.activeElement);
  const index = e.key === "Home" ? 0 : e.key === "End" ? items.length - 1
    : (current + (e.key === "ArrowUp" ? -1 : 1) + items.length) % items.length;
  items[index].focus({ preventScroll:true });
}
function hoverMenuItem(e) {
  const item = e.target.closest('[role="menuitem"]');
  if (item && menuPanel.value?.contains(item) && !item.disabled) item.focus({ preventScroll:true });
}
onBeforeUnmount(closeMenu);
async function startRename() {
  if (renameDisabled.value) return;
  renameThreadId = props.s.threadId || "";
  renameSelectionId = core.selectedId;
  closeMenu();
  draft.value = props.s.name || props.s.preview || "";
  renaming.value = true;
  await nextTick();
  field.value?.focus(); field.value?.select();
}
let saving = false;
async function commitRename() {
  if (!renaming.value || saving) return;
  if (props.s.threadId !== renameThreadId || core.selectedId !== renameSelectionId) { renaming.value = false; return; }
  const name = draft.value.trim();
  if (!name || name === props.s.name) { renaming.value = false; return; }
  saving = true;
  try {
    const changed = await coreRenameSession(renameThreadId, name);
    if (changed) emit("changed");
  } finally { saving = false; renaming.value = false; }
}
function cancelRename(restore = false) {
  if (saving) return;
  const same = props.s.threadId === renameThreadId && core.selectedId === renameSelectionId;
  renaming.value = false;
  if (restore && same) nextTick(() => {
    const target = moreButton.value || root.value?.querySelector("button.item");
    target?.focus({ preventScroll:true });
  });
}
watch(() => core.selectedId, id => {
  if (renaming.value && id !== renameSelectionId) renaming.value = false;
});
async function archive() {
  if (archiveDisabled.value) return;
  closeMenu();
  const changed = await coreArchiveSession(props.s.threadId, true);
  if (changed) emit("changed");
}
async function trash() {
  if (deleteDisabled.value) return;
  if (!confirming.value) { confirming.value = true; return; }
  closeMenu();
  const changed = await coreDeleteSession(props.s.threadId);
  if (changed) emit("changed");
}
</script>

<template>
  <div ref="root" class="session-row" :class="{ menu }" @keydown="menuKeydown">
    <div v-if="renaming" class="item renaming">
      <input ref="field" v-model="draft" class="rename" :aria-label="tr('会话名称')" maxlength="120"
        @keydown.enter.prevent="commitRename" @keydown.esc.prevent.stop="cancelRename(true)" @blur="commitRename"/>
    </div>
    <button v-else type="button" class="item" :class="{ on: current }"
      :title="s.cwd" @click="emit('open', s)" @contextmenu.prevent="contextMenu">
      <span class="title"><i v-if="waiting" class="ask" :title="tr('需要你的输入')" :aria-label="tr('需要你的输入')"/><i v-else-if="running" class="live" :title="tr('正在运行')" :aria-label="tr('正在运行')"/><i v-else-if="unread" class="unread" :title="tr('有新结果')" :aria-label="tr('有新结果')"/><b v-if="stage" class="tag" :class="stage.tone">{{ stage.label }}</b>{{ label }}</span>
      <span v-if="snippet" class="snippet">{{ snippet }}</span>
      <span class="time">{{ meta }}</span>
    </button>
    <button v-if="!renaming && manageable" ref="moreButton" class="icon-btn more" type="button" :aria-label="tr('会话操作：') + label" aria-haspopup="menu" :aria-expanded="menu"
      :disabled="false" @keydown.down.prevent.stop="openFromKeyboard" @keydown.up.prevent.stop="openFromKeyboard" @click="menu ? closeMenu() : openMenu($event)"><Icon name="more" :size="14"/></button>
    <div v-if="menu" ref="menuPanel" class="row-menu" role="menu" :aria-label="tr('会话操作：') + label" @pointermove="hoverMenuItem">
      <button type="button" role="menuitem" :disabled="renameDisabled" @click="startRename"><Icon name="pencil" :size="13"/>{{ tr('重命名') }}</button>
      <button type="button" role="menuitem" :disabled="archiveDisabled" @click="archive"><Icon name="archive" :size="13"/>{{ tr('归档') }}</button>
      <button type="button" role="menuitem" class="danger" :disabled="deleteDisabled" @click="trash"><Icon name="trash" :size="13"/>{{ confirming ? tr('确认删除') : tr('删除') }}</button>
    </div>
  </div>
</template>

<style scoped>
.session-row { position:relative;display:flex;align-items:center;min-width:0; }
.item { flex:1;min-width:0;display:flex;flex-direction:column;gap:2px;width:100%;margin-bottom:2px;padding:7px 10px;border-radius:9px;text-align:left; }
.item:hover { background:var(--bg-hover); }
.item.on { background:var(--bg-active); }
.title,.snippet,.time { max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap; }
/* The title clips its overflow, so leave room for the waiting dot's ring without moving the text. */
.title { font-size:13px;margin-left:-3px;padding-left:3px; }
.snippet { font-size:12px;color:var(--fg-2); }
.time { color:var(--fg-3);font:11px var(--sans); }
.tag { display:inline-block;margin-right:6px;padding:0 5px;border-radius:4px;background:color-mix(in srgb, var(--accent) 14%, transparent);color:var(--accent);font:600 10.5px/16px var(--sans);vertical-align:1px; }
.tag:is(.done) { background:color-mix(in srgb, var(--ok) 14%, transparent);color:var(--ok); }
.tag:is(.failed) { background:color-mix(in srgb, var(--err) 12%, transparent);color:var(--err); }
.tag:is(.stopped,.interrupted) { background:var(--bg-soft);color:var(--fg-2); }
.ask { background:var(--warn);box-shadow:0 0 0 2.5px color-mix(in srgb, var(--warn) 22%, transparent); }
.ask,.live,.unread { display:inline-block;width:7px;height:7px;margin-right:6px;border-radius:50%;vertical-align:1px; }
.live { background:var(--accent);animation:blink 1s ease-in-out infinite; }
.unread { background:var(--err); }
@keyframes blink { 50% { opacity:.15; } }
@media (prefers-reduced-motion: reduce) { .live { animation:none; } }
.renaming { padding:4px 6px; }
.rename { width:100%;height:26px;padding:0 7px;border:1px solid var(--focus-line);border-radius:6px;background:var(--bg-elev);color:var(--fg);font-size:13px;outline:none;user-select:text; }
.more { opacity:0;flex:none;width:22px;height:24px; }
.session-row:is(:hover,:focus-within,.menu) .more { opacity:1; }
@media (hover:none) { .more { opacity:1; } }
.row-menu { position:absolute;right:0;top:calc(100% - 2px);z-index:20;display:grid;min-width:150px;padding:4px;border:1px solid var(--line-strong);border-radius:10px;background:var(--bg-elev);box-shadow:var(--shadow); }
.row-menu button { display:flex;align-items:center;gap:8px;padding:6px 9px;border-radius:7px;font-size:12.5px;text-align:left; }
.row-menu button:hover:not(:disabled) { background:var(--bg-hover); }
.row-menu button:disabled { opacity:.5; }
.row-menu .danger { color:var(--err); }
</style>
