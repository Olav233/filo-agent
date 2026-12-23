<script setup>
import { tr } from "../lib/i18n.js";
// Pick skills and MCP servers for a project lead: a searchable list where each row toggles,
// so several can be chosen without reopening. Positioned like UiSelect (a top-layer popover).
import { computed, nextTick, onBeforeUnmount, ref } from "vue";
import Icon from "./Icon.vue";

const props = defineProps({
  items: { type: Array, default: () => [] }, // [{ kind: "skill" | "mcp", name, description? }]
  selected: { type: Array, default: () => [] }, // ["skill:name", "mcp:name"]
  disabled: Boolean,
});
const emit = defineEmits(["toggle"]);

const uid = `skill-picker-${Math.random().toString(36).slice(2, 9)}`;
const trigger = ref(null), panel = ref(null), search = ref(null);
const open = ref(false), query = ref(""), place = ref({});
const supportsPopover = typeof HTMLElement !== "undefined" && "showPopover" in HTMLElement.prototype;
const key = item => `${item.kind}:${item.name}`;
const chosen = computed(() => new Set(props.selected));
const rows = computed(() => {
  const needle = query.value.trim().toLowerCase();
  const shown = props.items.filter(item => !needle
    || item.name.toLowerCase().includes(needle)
    || (item.description || "").toLowerCase().includes(needle));
  return ["skill", "mcp"].flatMap(kind => {
    const group = shown.filter(item => item.kind === kind);
    return group.length ? [{ heading: kind === "skill" ? tr('技能') : "MCP", items: group }] : [];
  });
});

function position() {
  const r = trigger.value.getBoundingClientRect();
  const below = innerHeight - r.bottom - 12, above = r.top - 12;
  const up = below < 240 && above > below;
  const room = Math.max(160, Math.min(360, up ? above : below));
  const left = Math.max(8, Math.min(r.left, innerWidth - 8 - 340));
  place.value = { left: `${left}px`, maxHeight: `${room}px`,
    ...(up ? { top: "auto", bottom: `${innerHeight - r.top + 4}px` } : { top: `${r.bottom + 4}px`, bottom: "auto" }) };
}
// The list stays open while several are picked, and a pick can make the conversation scroll:
// follow the button, and close only once it has left the screen.
function onScroll(e) {
  if (panel.value?.contains(e.target) || !trigger.value) return;
  const r = trigger.value.getBoundingClientRect();
  if (r.bottom < 0 || r.top > innerHeight) hide();
  else position();
}
function listen(on) {
  const fn = on ? addEventListener : removeEventListener;
  fn("scroll", onScroll, true);
  fn("resize", hide);
}
async function show() {
  if (props.disabled || open.value) return;
  query.value = "";
  position();
  open.value = true;
  if (supportsPopover) panel.value.showPopover();
  listen(true);
  await nextTick();
  search.value?.focus();
}
function hide(restore = false) {
  if (!open.value) return;
  open.value = false;
  listen(false);
  if (supportsPopover && panel.value?.matches(":popover-open")) panel.value.hidePopover();
  if (restore) trigger.value?.focus();
}
function onToggle(e) {
  if (e.newState === "closed" && open.value) {
    const inside = panel.value?.contains(document.activeElement);
    hide(false);
    if (inside) trigger.value?.focus();
  }
}
let closedByPress = false;
function onPress() { closedByPress = open.value; }
function onTriggerClick() {
  if (closedByPress || open.value) { closedByPress = false; hide(); return; }
  show();
}
function onKey(e) {
  if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); hide(true); return; }
  if (e.key === "Tab") { hide(true); return; }
  const options = [...panel.value.querySelectorAll(".opt")];
  if (!options.length || !["ArrowDown", "ArrowUp", "Enter"].includes(e.key)) return;
  const at = options.indexOf(document.activeElement);
  if (e.key === "Enter") {
    // Enter in the search box picks the first match.
    if (at < 0 && document.activeElement === search.value) { e.preventDefault(); options[0].click(); }
    return;
  }
  e.preventDefault();
  if (e.key === "ArrowDown") options[Math.min(options.length - 1, at + 1)].focus();
  else if (at <= 0) search.value?.focus();
  else options[at - 1].focus();
}
onBeforeUnmount(() => hide());
</script>

<template>
  <button ref="trigger" class="add" type="button" :disabled="disabled" aria-haspopup="dialog" :aria-expanded="open" :aria-controls="uid"
    @pointerdown="onPress" @click="onTriggerClick">
    <Icon name="plus" :size="11"/>{{ tr('添加') }}
  </button>
  <div :id="uid" ref="panel" class="picker" :class="{ fallback: !supportsPopover, shown: open }" :popover="supportsPopover ? 'auto' : undefined"
    role="dialog" :aria-label="tr('添加技能或 MCP')" :style="place" @toggle="onToggle" @keydown="onKey">
    <input ref="search" v-model="query" type="search" class="filter" :placeholder="tr('搜索技能或 MCP')" :aria-label="tr('搜索技能或 MCP')" />
    <div class="list" role="listbox" aria-multiselectable="true" :aria-label="tr('技能或 MCP')">
      <template v-for="group in rows" :key="group.heading">
        <div class="heading" role="presentation">{{ group.heading }}</div>
        <button v-for="item in group.items" :key="key(item)" class="opt" type="button" role="option"
          :aria-selected="chosen.has(key(item))" @click="emit('toggle', item)">
          <span class="box" aria-hidden="true"><Icon v-if="chosen.has(key(item))" name="check" :size="11"/></span>
          <span class="text"><strong>{{ item.name }}</strong><small v-if="item.description">{{ item.description }}</small></span>
        </button>
      </template>
      <p v-if="!rows.length" class="empty">{{ query.trim() ? tr('没有匹配的技能或 MCP') : tr('没有可选项') }}</p>
    </div>
  </div>
</template>

<style scoped>
.add { display:inline-flex;align-items:center;gap:4px;height:24px;padding:0 9px;border:1px dashed var(--line-strong);border-radius:99px;
  font-size:12px;color:var(--fg-2); }
.add:hover:not(:disabled), .add[aria-expanded=true] { color:var(--fg);border-color:var(--focus-line); }
.add:disabled { opacity:.55; }
/* No display here: a closed popover relies on the browser's own display:none. */
.picker { position:fixed;inset:auto;margin:0;box-sizing:border-box;width:min(340px, calc(100vw - 16px));flex-direction:column;
  padding:6px;border:1px solid var(--line-strong);border-radius:11px;background:var(--bg-elev);color:var(--fg);box-shadow:var(--shadow);font-size:12.5px; }
.picker:popover-open { display:flex; }
.picker.fallback { display:none;z-index:1000; }
.picker.fallback.shown { display:flex; }
.filter { flex:none;margin-bottom:4px;padding:6px 9px;border:1px solid var(--line);border-radius:8px;background:var(--bg);color:var(--fg);font:inherit;font-size:12.5px; }
.filter:focus { outline:0;border-color:var(--focus-line); }
.list { min-height:0;overflow-y:auto; }
.heading { padding:7px 9px 3px;font-size:11px;font-weight:600;color:var(--fg-3); }
.heading:not(:first-child) { margin-top:3px;padding-top:8px;border-top:1px solid var(--line); }
.opt { display:flex;align-items:flex-start;gap:9px;width:100%;padding:6px 9px;border-radius:7px;text-align:left;color:var(--fg); }
.opt:hover, .opt:focus-visible { background:var(--bg-hover);outline:none; }
.box { flex:none;display:grid;place-items:center;width:15px;height:15px;margin-top:1px;border:1px solid var(--line-strong);border-radius:4px;color:var(--bg-elev); }
.opt[aria-selected=true] .box { border-color:var(--fg);background:var(--fg); }
.text { display:grid;gap:1px;min-width:0; }
.text strong { font-weight:550;overflow:hidden;text-overflow:ellipsis;white-space:nowrap; }
.text small { color:var(--fg-3);font-size:11.5px;line-height:1.4;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden; }
.empty { margin:0;padding:8px 9px;color:var(--fg-3);font-size:12px; }
</style>
