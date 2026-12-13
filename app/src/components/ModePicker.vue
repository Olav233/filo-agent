<script setup>
import { tr } from "../lib/i18n.js";
// A compact mode menu in the composer toolbar: the current mode as a pill, the
// choices with a one-line hint each in a menu that opens upward.
import { computed, nextTick, onBeforeUnmount, ref } from "vue";
import Icon from "./Icon.vue";

const props = defineProps({
  label: String, // what the modes are, e.g. 批准模式
  modes: Array, // [{ id, name, hint }]
  value: String,
  pending: Boolean, // the choice is still being applied
});
const emit = defineEmits(["pick"]);
const root = ref(null);
const open = ref(false);
const current = computed(() => props.modes.find(m => m.id === props.value) || props.modes[props.modes.length - 1]);
// Where focus was before the menu opened (the composer's text box, say), so closing hands it back
// and the composer stays lifted throughout instead of dropping for a frame.
let returnTo = null;
// Between pressing a trigger and its click (a few frames) no menu is open yet; `holding` marks the
// picker meanwhile so the composer stays lifted when the press moves from one picker to the other.
const holding = ref(false);
function press() {
  holding.value = true;
  const release = () => {
    removeEventListener("pointerup", release, true);
    removeEventListener("pointercancel", release, true);
    setTimeout(() => { holding.value = false; }); // after the click that opens the menu
  };
  addEventListener("pointerup", release, true);
  addEventListener("pointercancel", release, true);
}
function outside(e) {
  if (root.value?.contains(e.target)) return;
  // Hand focus back unless the press lands somewhere that takes focus itself.
  const takesFocus = e.target instanceof Element && e.target.closest("input, textarea, select, [contenteditable]:not([contenteditable=false])");
  close(!takesFocus && !!returnTo);
}
async function toggle() {
  if (open.value) return close(true);
  const active = document.activeElement;
  returnTo = active && active !== document.body && !root.value?.contains(active) ? active : null;
  open.value = true;
  document.addEventListener("pointerdown", outside);
  await nextTick();
  (root.value?.querySelector('.mode[aria-checked="true"]:not(:disabled)') || root.value?.querySelector('.mode:not(:disabled)'))?.focus();
}
function close(restore = false) {
  open.value = false;
  document.removeEventListener("pointerdown", outside);
  const back = returnTo?.isConnected ? returnTo : root.value?.querySelector(".trigger");
  returnTo = null;
  if (restore) back?.focus();
}
function pick(id) { if (props.modes.find(mode => mode.id === id)?.disabled) return; emit("pick", id); close(true); }
function onKey(e) {
  if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); close(true); return; }
  if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
  const items = [...root.value.querySelectorAll(".mode:not(:disabled)")];
  const at = items.indexOf(document.activeElement);
  e.preventDefault();
  items[(at + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length]?.focus();
}
onBeforeUnmount(() => close());
</script>

<template>
  <div ref="root" class="mode-picker" :data-holding="holding || null" @keydown="onKey">
    <button class="trigger" type="button" aria-haspopup="menu" :aria-expanded="open" :title="`${label}：${current.name}`" @pointerdown="press" @mousedown.prevent @click="toggle">
      <span>{{ current.name }}</span>
      <i v-if="pending" class="sync" :aria-label="tr('正在应用')"/>
      <Icon class="caret" name="chevron" :size="11" aria-hidden="true"/>
    </button>
    <div v-if="open" class="menu" role="menu" :aria-label="label">
      <button v-for="m in modes" :key="m.id" class="mode" type="button" role="menuitemradio" :aria-checked="m.id === current.id" :disabled="m.disabled" @click="pick(m.id)">
        <b>{{ m.name }}</b>
        <Icon v-if="m.id === current.id" class="check" name="check" :size="14" aria-hidden="true"/>
        <small>{{ m.hint }}</small>
      </button>
    </div>
  </div>
</template>

<style scoped>
.mode-picker { position:relative;flex:none; }
.trigger { display:flex;align-items:center;gap:5px;height:28px;padding:0 7px;border-radius:7px;font-size:12.5px;font-weight:550;white-space:nowrap;color:var(--fg-2); }
.trigger:hover,.trigger[aria-expanded=true] { background:var(--bg-hover);color:var(--fg); }
.caret { flex:none;color:var(--fg-3);transform:rotate(90deg); }
.trigger[aria-expanded=true] .caret { transform:rotate(-90deg); }
.sync { width:6px;height:6px;border-radius:50%;background:currentColor;animation:pulse 1s infinite; }
@keyframes pulse { 50% { opacity:.3; } }
.menu { position:absolute;left:0;bottom:calc(100% + 8px);z-index:12;display:grid;gap:2px;width:260px;max-height:56vh;overflow-y:auto;padding:5px;border:1px solid var(--line-strong);border-radius:12px;background:var(--bg-elev);box-shadow:var(--shadow); }
.mode { display:grid;grid-template-columns:minmax(0,1fr) 14px;align-items:center;gap:2px 8px;padding:7px 10px;border-radius:7px;text-align:left; }
.mode[aria-checked=true] { background:var(--bg-soft); }
.mode:hover:not(:disabled) { background:var(--bg-hover); }
.mode:disabled { opacity:.45; }
.mode-picker button:focus-visible { outline:2px solid var(--focus-ring);outline-offset:-2px; }
.mode b { font-size:13px;font-weight:600;line-height:1.4; }
.mode small { grid-column:1/-1;font-size:11.5px;line-height:1.45;color:var(--fg-2); }
.check { justify-self:end;color:var(--fg); }
</style>
