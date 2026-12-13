<script setup>
// A small icon button that opens a menu of actions, used by the sidebar's project rows and its
// sort control. Keyboard and dismissal follow the session row menu: arrows move, Esc returns
// focus, a click or focus outside closes it.
import { nextTick, onBeforeUnmount, ref } from "vue";
import Icon from "./Icon.vue";

const props = defineProps({
  icon: { type: String, default: "more" },
  label: { type: String, required: true },
  // { label, icon?, checked?, disabled?, danger?, run }; checked makes the menu a set of choices.
  items: { type: Array, default: () => [] },
});
const root = ref(null), panel = ref(null), button = ref(null);
const open = ref(false);
const enabled = () => [...(panel.value?.querySelectorAll("[role^=menuitem]") || [])].filter(item => !item.disabled);
function outside(e) { if (!root.value?.contains(e.target)) close(); }
function show(focusFirst) {
  if (open.value) return;
  open.value = true;
  document.addEventListener("pointerdown", outside);
  document.addEventListener("focusin", outside);
  if (focusFirst) nextTick(() => (enabled().find(item => item.getAttribute("aria-checked") === "true") || enabled()[0])?.focus({ preventScroll: true }));
}
function close(restore = false) {
  open.value = false;
  document.removeEventListener("pointerdown", outside);
  document.removeEventListener("focusin", outside);
  if (restore) nextTick(() => button.value?.focus({ preventScroll: true }));
}
function toggle(e) { open.value ? close() : show(e.detail === 0); }
function keydown(e) {
  if (!open.value) {
    if (["ArrowDown", "ArrowUp"].includes(e.key) && e.target === button.value) { e.preventDefault(); show(true); }
    return;
  }
  if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); close(true); return; }
  if (e.key === "Tab") { close(); return; }
  if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) return;
  const items = enabled();
  if (!items.length) return;
  e.preventDefault();
  const at = items.indexOf(document.activeElement);
  const next = e.key === "Home" ? 0 : e.key === "End" ? items.length - 1
    : (at + (e.key === "ArrowUp" ? -1 : 1) + items.length) % items.length;
  items[next].focus({ preventScroll: true });
}
function hover(e) {
  const item = e.target.closest("[role^=menuitem]");
  if (item && !item.disabled) item.focus({ preventScroll: true });
}
function pick(item) {
  if (item.disabled) return;
  close(true);
  item.run?.();
}
onBeforeUnmount(() => close());
</script>

<template>
  <div ref="root" class="menu-button" :class="{ open }" @keydown="keydown">
    <button ref="button" class="icon-btn trigger" type="button" :title="label" :aria-label="label" aria-haspopup="menu" :aria-expanded="open"
      @click.stop="toggle"><Icon :name="icon" :size="14" /></button>
    <div v-if="open" ref="panel" class="menu" role="menu" :aria-label="label" @pointermove="hover">
      <button v-for="item in items" :key="item.label" type="button" :role="item.checked === undefined ? 'menuitem' : 'menuitemradio'"
        :aria-checked="item.checked === undefined ? undefined : item.checked" :class="{ danger: item.danger }" :disabled="item.disabled"
        @click.stop="pick(item)">
        <Icon v-if="item.icon" :name="item.icon" :size="13" /><span>{{ item.label }}</span>
        <Icon v-if="item.checked" class="tick" name="check" :size="13" />
      </button>
    </div>
  </div>
</template>

<style scoped>
.menu-button { position: relative; flex: none; display: flex; }
.trigger { width: 24px; height: 24px; }
.menu { position: absolute; right: 0; top: calc(100% + 2px); z-index: 20; display: grid; min-width: 150px; padding: 4px; border: 1px solid var(--line-strong); border-radius: 10px; background: var(--bg-elev); box-shadow: var(--shadow); }
.menu button { display: flex; align-items: center; gap: 8px; padding: 6px 9px; border-radius: 7px; font-size: 12.5px; font-weight: 400; color: var(--fg); text-align: left; white-space: nowrap; }
.menu button:is(:hover, :focus-visible):not(:disabled) { background: var(--bg-hover); outline: none; }
.menu button:disabled { opacity: .5; }
.menu .danger { color: var(--err); }
.menu .tick { margin-left: auto; }
</style>
