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
  options: { type: Array, default: () => [] }, // [{ value, label, group?, disabled? }]
  placeholder: { type: String, default: "" }, // shown when no option matches modelValue
  disabled: Boolean,
  label: String, // accessible name when no <label for> points at the trigger
  id: String,
  size: { type: String, default: "md" }, // md 32px, sm 28px
});
const emit = defineEmits(["update:modelValue", "change"]);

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
const rows = computed(() => props.options.map((o, i) => ({ ...o, heading: o.group && o.group !== props.options[i - 1]?.group ? o.group : "" })));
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
// Keep a wide list on screen once its real width is known.
function clampRight() {
  const el = list.value, r = el?.getBoundingClientRect();
  if (r && r.right > innerWidth - 8) place.value = { ...place.value, left: `${Math.max(8, innerWidth - 8 - r.width)}px` };
}
function onScroll(e) {
  if (list.value?.contains(e.target)) return;
  const r = trigger.value.getBoundingClientRect();
  // Ticking can change the page's height and so scroll it. The menu then follows the trigger.
  if (!props.multiple || r.bottom < 0 || r.top > innerHeight) return hide();
  position();
  nextTick(clampRight);
}
function listen(on) {
  const fn = on ? addEventListener : removeEventListener;
  fn("scroll", onScroll, true);
  fn("resize", hide);
}

async function show() {
  if (props.disabled || open.value) return;
  position();
  open.value = true;
  if (supportsPopover) list.value.showPopover();
  listen(true);
  await nextTick();
  clampRight();
  (list.value.querySelector('[aria-selected="true"]:not(:disabled)') || list.value.querySelector(".opt:not(:disabled)"))?.focus();
}
function hide(restore = false) {
  if (!open.value) return;
  open.value = false;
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
  if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); hide(true); return; }
  if (e.key === "Tab") { hide(true); return; }
  const items = [...list.value.querySelectorAll(".opt:not(:disabled)")];
  if (!items.length) return;
  const at = items.indexOf(document.activeElement);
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
      <span class="value" :class="{ placeholder: !current }">{{ current ? current.label : placeholder }}</span>
      <Icon class="caret" name="chevron" :size="11" aria-hidden="true"/>
    </button>
    <div :id="uid" ref="list" class="ui-select-list" :class="{ fallback: !supportsPopover, shown: open }" :popover="supportsPopover ? 'auto' : undefined"
      role="listbox" :aria-multiselectable="multiple || undefined" :aria-label="label" :style="place" @toggle="onToggle" @keydown="onListKey">
      <template v-for="o in rows" :key="String(o.value)">
        <div v-if="o.heading" class="heading" role="presentation">{{ o.heading }}</div>
        <button class="opt" type="button" role="option" :aria-selected="isOn(o)" :disabled="o.disabled" @click="pick(o)">
          <span>{{ o.label }}</span>
          <Icon v-if="isOn(o)" class="check" name="check" :size="13" aria-hidden="true"/>
        </button>
      </template>
      <p v-if="!rows.length" class="empty">{{ tr('没有可选项') }}</p>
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
.heading { padding:7px 9px 3px;font-size:11px;font-weight:600;color:var(--fg-3); }
.heading:not(:first-child) { margin-top:3px;padding-top:8px;border-top:1px solid var(--line); }
.opt { display:flex;align-items:center;gap:10px;width:100%;min-height:30px;padding:5px 9px;border-radius:7px;text-align:left;color:var(--fg); }
.opt span { flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap; }
.opt[aria-selected=true] { background:var(--bg-soft);font-weight:550; }
.opt:hover:not(:disabled),.opt:focus-visible { background:var(--bg-hover);outline:none; }
.opt:disabled { color:var(--fg-3); }
.check { flex:none;color:var(--fg); }
.empty { margin:0;padding:6px 9px;color:var(--fg-3);font-size:12px; }
</style>
