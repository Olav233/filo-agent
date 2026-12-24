<script setup>
import { tr } from "../lib/i18n.js";
// The app's dropdown, in place of the native <select> (whose menu is drawn by macOS and
// looks nothing like the app's other menus).
// The list is a popover, so it sits in the top layer: above an open <dialog> and outside
// any scrolling or clipped container, which is why it is positioned by hand.
// The root carries the caller's class and sets the size; the trigger fills it.
import { computed, nextTick, onBeforeUnmount, ref } from "vue";
import Icon from "./Icon.vue";

const props = defineProps({
  modelValue: [String, Number, Array],
  multiple: Boolean, // modelValue is then a list, and the menu stays open while options are ticked
  options: { type: Array, default: () => [] }, // [{ value, label, short?, group?, disabled?, menu? }], `short` within the list
  menuTitle: String, // the heading above the groups whose options have `menu`: each of them opens a second menu
  summary: String, // what the trigger says instead of the picked options, when they are listed elsewhere
  placeholder: { type: String, default: "" }, // shown when no option matches modelValue
  disabled: Boolean,
  label: String, // accessible name when no <label for> points at the trigger
  id: String,
  size: { type: String, default: "md" }, // md 32px, sm 28px
});
const emit = defineEmits(["update:modelValue", "change"]);

// A long list to tick through can be searched.
const SEARCH_FROM = 12;
const query = ref("");
const searchable = computed(() => props.multiple && props.options.length > SEARCH_FROM);
const words = computed(() => searchable.value ? query.value.trim().toLowerCase().split(/\s+/).filter(Boolean) : []);
// A search looks into the second menus too, and lists what it finds in one place.
const shown = computed(() => words.value.length ? props.options.filter(o => words.value.every(word => `${o.group ?? ""} ${o.label}`.toLowerCase().includes(word)))
  : props.options.filter(o => !o.menu));
const menus = computed(() => {
  const groups = new Map();
  if (!words.value.length) for (const o of props.options) if (o.menu) groups.set(o.group, [...(groups.get(o.group) ?? []), o]);
  return [...groups].map(([name, options]) => ({ name, options, on: options.filter(isOn).length }));
});
const uid = `ui-select-${Math.random().toString(36).slice(2, 9)}`;
const trigger = ref(null), list = ref(null), open = ref(false), place = ref({});
const isOn = o => props.multiple ? props.modelValue.includes(o.value) : o.value === props.modelValue;
const current = computed(() => {
  if (!props.multiple) return props.options.find(isOn);
  // In the order they were ticked, which can carry meaning.
  const on = props.modelValue.map(value => props.options.find(o => o.value === value)).filter(Boolean);
  return on.length ? { label: on.map(o => o.label).join(tr('、')) } : undefined;
});
// Consecutive options with the same group share one heading.
const rows = computed(() => shown.value.map((o, i) => ({ ...o, heading: o.group && o.group !== shown.value[i - 1]?.group ? o.group : "" })));
const supportsPopover = typeof HTMLElement !== "undefined" && "showPopover" in HTMLElement.prototype;

function position() {
  const r = trigger.value.getBoundingClientRect();
  const below = innerHeight - r.bottom - 12, above = r.top - 12;
  const up = below < 180 && above > below;
  const room = Math.max(120, Math.min(320, up ? above : below));
  place.value = {
    left: `${Math.max(8, r.left)}px`, minWidth: `${r.width}px`, maxHeight: `${room}px`,
    ...(up ? { top: "auto", bottom: `${innerHeight - r.top + 4}px` } : { top: `${r.bottom + 4}px`, bottom: "auto" }),
  };
}
// Keep a wide list on screen once its real width is known. One with second menus also keeps room
// for the widest of them, so that they all open on the right.
const SUB_WIDTH = 260, GAP = 4;
function clampRight() {
  if (!list.value) return;
  const width = list.value.offsetWidth, room = innerWidth - 8 - (menus.value.length ? GAP + SUB_WIDTH : 0);
  if (parseFloat(place.value.left) + width > room) place.value = { ...place.value, left: `${Math.max(8, room - width)}px` };
}

// The second menu: beside its row, or over the first menu where the window is too narrow for both.
const sub = ref(null), subName = ref(null), subPlace = ref({});
const menu = computed(() => menus.value.find(item => item.name === subName.value));
let hovering;
async function openSub(name, focus = false) {
  clearTimeout(hovering);
  if (subName.value !== name) { subName.value = name; subPlace.value = {}; }
  await nextTick();
  if (!menu.value || !sub.value) return;
  if (supportsPopover && !sub.value.matches(":popover-open")) sub.value.showPopover();
  placeSub();
  if (focus) (sub.value.querySelector('[aria-selected="true"]:not(:disabled)') || sub.value.querySelector(".opt:not(:disabled)"))?.focus();
}
const rowOf = name => [...list.value?.querySelectorAll(".more") ?? []].find(row => row.dataset.menu === name);
function closeSub(restore = false) {
  clearTimeout(hovering);
  const row = restore ? rowOf(subName.value) : null;
  subName.value = null;
  row?.focus();
}
// Not at once, so the pointer can cross other rows on its way to the second menu.
function hover(name) {
  clearTimeout(hovering);
  if (name !== subName.value) hovering = setTimeout(() => name ? openSub(name) : closeSub(!!sub.value?.contains(document.activeElement)), 180);
}
function placeSub() {
  const row = rowOf(subName.value)?.getBoundingClientRect(), box = list.value.getBoundingClientRect();
  if (!row || !sub.value) return;
  const width = sub.value.offsetWidth, height = sub.value.offsetHeight; // not its rect, which grows while it opens
  subPlace.value = {
    left: `${Math.max(8, Math.min(box.right + GAP, innerWidth - 8 - width))}px`,
    top: `${Math.max(8, Math.min(row.top - 6, innerHeight - 8 - height))}px`, bottom: "auto",
  };
}

function onScroll(e) {
  if (e.target === list.value) return closeSub(!!sub.value?.contains(document.activeElement));
  if (list.value?.contains(e.target)) return;
  const r = trigger.value.getBoundingClientRect();
  // Ticking can change the page's height and so scroll it. The menu then follows the trigger.
  if (!props.multiple || r.bottom < 0 || r.top > innerHeight) return hide();
  position();
  nextTick(() => { clampRight(); nextTick(placeSub); });
}
function listen(on) {
  const fn = on ? addEventListener : removeEventListener;
  fn("scroll", onScroll, true);
  fn("resize", hide);
}

async function show() {
  if (props.disabled || open.value) return;
  position();
  query.value = "";
  open.value = true;
  if (supportsPopover) list.value.showPopover();
  listen(true);
  await nextTick();
  clampRight();
  (list.value.querySelector(".search") || list.value.querySelector('[aria-selected="true"]:not(:disabled)') || list.value.querySelector(".opt:not(:disabled)"))?.focus();
}
function hide(restore = false) {
  if (!open.value) return;
  open.value = false;
  closeSub();
  listen(false);
  if (supportsPopover && list.value?.matches(":popover-open")) list.value.hidePopover();
  if (restore) trigger.value?.focus();
}
// Light dismiss (a click elsewhere, Escape) closes the popover without us; follow it.
function onToggle(e) {
  if (e.newState === "closed" && open.value) {
    const inside = list.value?.contains(document.activeElement);
    hide(false);
    if (inside) trigger.value?.focus();
  }
}
// The trigger's pointerdown counts as "elsewhere" and closes the list before the click
// arrives; remember that so the click does not reopen it.
let closedByPress = false;
function onPress() { closedByPress = open.value; }
function onTriggerClick() {
  if (closedByPress || open.value) { closedByPress = false; hide(); return; }
  show();
}
function onTriggerKey(e) {
  if (["ArrowDown", "ArrowUp", "Enter", " "].includes(e.key)) { e.preventDefault(); show(); }
}
function pick(o) {
  if (o.disabled) return;
  if (props.multiple) {
    emit("update:modelValue", isOn(o) ? props.modelValue.filter(value => value !== o.value) : [...props.modelValue, o.value]);
    return;
  }
  hide(true);
  if (o.value !== props.modelValue) emit("update:modelValue", o.value);
  emit("change", o.value);
}
function onListKey(e) {
  const inner = !!sub.value?.contains(e.target);
  if (inner && ["Escape", "ArrowLeft"].includes(e.key)) { e.preventDefault(); e.stopPropagation(); closeSub(true); return; }
  if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); hide(true); return; }
  if (e.key === "ArrowRight" && e.target.dataset.menu) { e.preventDefault(); openSub(e.target.dataset.menu, true); return; }
  if (e.key === "Tab") { hide(true); return; }
  const box = inner ? sub.value : list.value;
  const items = [...box.querySelectorAll(".opt:not(:disabled)")].filter(item => item.closest(".ui-select-list") === box);
  const search = inner ? null : list.value.querySelector(".search");
  if (e.target === search && ["Home", "End"].includes(e.key)) return;
  if (!items.length) return;
  const at = items.indexOf(document.activeElement);
  if (e.key === "ArrowUp" && !at && search) { e.preventDefault(); return search.focus(); }
  let next;
  if (e.key === "ArrowDown") next = items[Math.min(items.length - 1, at + 1)];
  else if (e.key === "ArrowUp") next = items[Math.max(0, at - 1)];
  else if (e.key === "Home") next = items[0];
  else if (e.key === "End") next = items[items.length - 1];
  if (next) { e.preventDefault(); next.focus(); }
}
onBeforeUnmount(() => hide());
defineOptions({ inheritAttrs: false });
</script>

<template>
  <div class="ui-select" :class="[$attrs.class, size]" :style="$attrs.style">
    <button :id="id" ref="trigger" class="trigger" type="button" :disabled="disabled" aria-haspopup="listbox" :aria-expanded="open"
      :aria-controls="uid" :aria-label="label" @pointerdown="onPress" @click="onTriggerClick" @keydown="onTriggerKey">
      <span class="value" :class="{ placeholder: !current }">{{ current ? summary || current.label : placeholder }}</span>
      <Icon class="caret" name="chevron" :size="11" aria-hidden="true"/>
    </button>
    <div :id="uid" ref="list" class="ui-select-list" :class="{ fallback: !supportsPopover, shown: open }" :popover="supportsPopover ? 'auto' : undefined"
      role="listbox" :aria-multiselectable="multiple || undefined" :aria-label="label" :style="place" @toggle="onToggle" @keydown="onListKey">
      <input v-if="searchable" v-model="query" class="search" type="search" :placeholder="tr('搜索模型')" :aria-label="tr('搜索模型')"/>
      <template v-for="o in rows" :key="String(o.value)">
        <div v-if="o.heading" class="heading" role="presentation">{{ o.heading }}</div>
        <button class="opt" type="button" role="option" :aria-selected="isOn(o)" :disabled="o.disabled" @pointerenter="hover(null)" @click="pick(o)">
          <span>{{ o.short ?? o.label }}</span>
          <Icon v-if="isOn(o)" class="check" name="check" :size="13" aria-hidden="true"/>
        </button>
      </template>
      <template v-if="menus.length">
        <div v-if="menuTitle" class="heading" role="presentation">{{ menuTitle }}</div>
        <button v-for="m in menus" :key="m.name" class="opt more" type="button" role="option" aria-selected="false" aria-haspopup="listbox" :aria-expanded="subName === m.name" :data-menu="m.name"
          @pointerenter="hover(m.name)" @click="openSub(m.name, !$event.detail)">
          <span>{{ m.name }}</span><small v-if="m.on" :aria-label="tr('已选 {0} 个', m.on)">{{ m.on }}</small><Icon class="side" name="chevron" :size="11" aria-hidden="true"/>
        </button>
      </template>
      <div v-if="menu" :key="menu.name" ref="sub" class="ui-select-list sub" :class="{ fallback: !supportsPopover, shown: true }" :popover="supportsPopover ? 'manual' : undefined"
        role="listbox" :aria-multiselectable="multiple || undefined" :aria-label="menu.name" :style="subPlace" @pointerenter="hover(subName)">
        <button v-for="o in menu.options" :key="String(o.value)" class="opt" type="button" role="option" :aria-selected="isOn(o)" :disabled="o.disabled" :title="o.short ?? o.label" @click="pick(o)">
          <span>{{ o.short ?? o.label }}</span>
          <Icon v-if="isOn(o)" class="check" name="check" :size="13" aria-hidden="true"/>
        </button>
      </div>
      <p v-if="!rows.length && !menus.length" class="empty">{{ query ? tr('没有匹配的模型') : tr('没有可选项') }}</p>
    </div>
  </div>
</template>

<style scoped>
/* --select-bg and --select-line let a caller match the fields around it. */
.ui-select { display:inline-flex;min-width:0;max-width:100%;height:32px;vertical-align:middle; }
.ui-select.sm { height:28px; }
.trigger { display:flex;align-items:center;gap:6px;width:100%;height:100%;min-width:0;padding:0 9px 0 10px;border:1px solid var(--select-line, var(--line-strong));border-radius:8px;
  background:var(--select-bg, var(--bg-elev));color:var(--fg);font-size:12.5px;text-align:left; }
.sm .trigger { padding:0 8px 0 9px;border-radius:7px; }
.trigger:hover:not(:disabled) { border-color:color-mix(in srgb, var(--fg) 22%, var(--select-line, var(--line-strong))); }
.trigger:focus { outline:0; }
.trigger:focus-visible:not([aria-expanded=true]) { outline:2px solid var(--focus-ring);outline-offset:1px; }
.trigger[aria-expanded=true] { border-color:color-mix(in srgb, var(--fg) 22%, var(--select-line, var(--line-strong))); }
.trigger:disabled { opacity:.55; }
.value { flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap; }
.value.placeholder { color:var(--fg-3); }
.caret { flex:none;color:var(--fg-3);transform:rotate(90deg); }
.trigger[aria-expanded=true] .caret { transform:rotate(-90deg); }

.ui-select-list { position:fixed;inset:auto;margin:0;box-sizing:border-box;max-width:min(360px, calc(100vw - 16px));overflow-y:auto;padding:5px;
  border:1px solid var(--line-strong);border-radius:11px;background:var(--bg-elev);color:var(--fg);box-shadow:var(--shadow);font-size:12.5px; }
.ui-select-list.fallback { display:none;z-index:1000; }
.ui-select-list.fallback.shown { display:block; }
.search { position:sticky;top:0;z-index:1;display:block;box-sizing:border-box;width:100%;height:28px;margin-bottom:3px;padding:0 8px;border:1px solid var(--line);border-radius:7px;background:var(--bg-elev);color:var(--fg);font-size:12.5px;box-shadow:0 0 0 5px var(--bg-elev); } /* covers what scrolls past it */
.search:is(:focus,:focus-visible) { outline:none; } /* the caret shows it: the menu opens with the search focused */
.heading { padding:7px 9px 3px;font-size:11px;font-weight:600;color:var(--fg-3); }
.heading:not(:first-child, .search + .heading) { margin-top:3px;padding-top:8px;border-top:1px solid var(--line); }
.opt { display:flex;align-items:center;gap:10px;width:100%;min-height:30px;padding:5px 9px;border-radius:7px;text-align:left;color:var(--fg); }
.opt span { flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap; }
.opt[aria-selected=true] { background:var(--bg-soft);font-weight:550; }
.opt:hover:not(:disabled),.opt:focus-visible,.more[aria-expanded=true] { background:var(--bg-hover);outline:none; }
.opt:disabled { color:var(--fg-3); }
.check { flex:none;color:var(--fg); }
.more small { flex:none;color:var(--fg-2);font-size:12px;font-variant-numeric:tabular-nums; }
.side { flex:none;color:var(--fg-3); }
.sub { min-width:180px;max-width:min(260px, calc(100vw - 16px));max-height:min(320px, calc(100vh - 16px)); }
.empty { margin:0;padding:6px 9px;color:var(--fg-3);font-size:12px; }
</style>
