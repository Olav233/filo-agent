<script setup>
import { tr } from "../lib/i18n.js";
import { nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { findRanges } from "../lib/findText.js";
import Icon from "./Icon.vue";

const props = defineProps({ root: Object, session: String, running: Boolean });
const emit = defineEmits(["close", "active", "reveal"]);
const input = ref(null);
const query = ref("");
const count = ref(0);
const current = ref(-1);
const truncated = ref(false);
const supported = typeof CSS !== "undefined" && "highlights" in CSS && typeof Highlight === "function";
let ranges = [], timer;

function clear() {
  clearTimeout(timer);
  timer = undefined;
  if (supported) { CSS.highlights.delete("find"); CSS.highlights.delete("find-current"); }
  ranges = []; count.value = 0; current.value = -1; truncated.value = false;
}

function show(i, navigate = true, preserveFold = false) {
  if (!ranges.length) return;
  current.value = (i + ranges.length) % ranges.length;
  const range = ranges[current.value];
  CSS.highlights.set("find-current", new Highlight(range));
  const target = range.startContainer.parentElement;
  const folded = target.closest("[hidden]")?.closest("[data-msg]");
  if (!navigate && !(preserveFold && folded)) return;
  emit("reveal", folded?.dataset.msg);
  nextTick(() => {
    if (ranges[current.value] !== range || !target.isConnected) return;
    for (let el = target; el && el !== props.root; el = el.parentElement) {
      if (el.tagName === "DETAILS" && !el.open) el.open = true;
    }
    if (!navigate) return;
    // A paragraph or code block may be much taller than the viewport. Center the
    // first matched line in each scroll container, from the inside out.
    for (let el = target; el; el = el.parentElement) {
      if (el.scrollHeight > el.clientHeight || el.scrollWidth > el.clientWidth) {
        const rect = range.getClientRects()[0];
        if (!rect) break;
        const box = el.getBoundingClientRect();
        const style = getComputedStyle(el);
        if (["auto", "scroll"].includes(style.overflowX) && (rect.left < box.left || rect.right > box.right)) {
          el.scrollLeft += rect.left - box.left - Math.max(0, (el.clientWidth - rect.width) / 2);
        }
        if (["auto", "scroll"].includes(style.overflowY)) {
          el.scrollTop += rect.top - box.top - (el.clientHeight - rect.height) / 2;
        }
      }
      if (el === props.root.parentElement) break;
    }
  });
}

function collect(direction = 0, preserveFold = false) {
  const previous = current.value;
  const active = ranges[previous];
  clear();
  const term = query.value.trim();
  if (!term || !props.root || !supported) return;
  const matches = new Highlight();
  let index = -1;
  for (const range of findRanges(props.root, term)) {
    if (ranges.length === 2000) { truncated.value = true; break; }
    if (active && range.startContainer === active.startContainer && range.startOffset === active.startOffset) index = ranges.length;
    ranges.push(range);
    matches.add(range);
  }
  count.value = ranges.length;
  if (!count.value) return;
  CSS.highlights.set("find", matches);
  // Streaming can replace the text nodes. Refresh highlights without pulling the reader back.
  if (previous < 0) show(direction < 0 ? -1 : 0);
  else show((index < 0 ? Math.min(previous, ranges.length - 1) : index) + direction, !!direction, preserveFold);
}
function step(dir) {
  if (timer !== undefined || !ranges.length) collect(dir);
  else show(current.value + dir);
}

// A finished turn folds its intermediate messages. Keep the current hit visible
// without undoing a later manual collapse or jumping away from a reading position.
watch(() => props.running, running => {
  if (!running && ranges.length) collect(0, true);
}, { flush: "post" });

// Observe only the open search's transcript. A single item can receive many deltas.
watch([query, () => props.session, () => props.root], (_, __, cleanup) => {
  clear();
  const active = supported && !!query.value.trim();
  emit("active", active);
  if (!active || !props.root) return;
  const schedule = () => { timer ??= setTimeout(collect, 120); };
  const observer = new MutationObserver(schedule);
  observer.observe(props.root, { subtree: true, childList: true, characterData: true });
  cleanup(() => observer.disconnect());
  schedule();
});

function onKey(e) {
  if (e.isComposing || e.defaultPrevented) return;
  if (e.key === "Enter" && e.target === input.value) { e.preventDefault(); step(e.shiftKey ? -1 : 1); }
  else if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); emit("close"); }
}
function focus() { input.value?.focus(); input.value?.select(); }
onMounted(focus);
onBeforeUnmount(clear);
defineExpose({ focus });
</script>

<template>
  <div class="find" role="search" @keydown="onKey">
    <Icon name="search" :size="14"/>
    <input ref="input" v-model="query" type="search" :placeholder="tr('在对话中查找')" :aria-label="tr('在对话中查找')"/>
    <span class="count" role="status">{{ !supported ? tr('当前系统不支持') : query.trim() ? (count ? `${current + 1} / ${count}${truncated ? '+' : ''}` : tr('无结果')) : '' }}</span>
    <button class="icon-btn" type="button" :aria-label="tr('上一个')" :title="tr('上一个 (⇧↵)')" :disabled="!count" @click="step(-1)"><Icon name="chevron" :size="13" class="up"/></button>
    <button class="icon-btn" type="button" :aria-label="tr('下一个')" :title="tr('下一个 (↵)')" :disabled="!count" @click="step(1)"><Icon name="chevron" :size="13" class="down"/></button>
    <button class="icon-btn" type="button" :aria-label="tr('关闭查找')" :title="tr('关闭 (Esc)')" @click="emit('close')"><Icon name="x" :size="13"/></button>
  </div>
</template>

<style scoped>
/* Centered under the 34px title bar: clear of the header buttons and of the toasts at the top right. */
.find { position:absolute;top:calc(var(--bar-height,34px) + 8px);left:50%;translate:-50% 0;z-index:6;display:flex;align-items:center;gap:4px;width:min(360px, calc(100% - 32px));padding:4px 4px 4px 10px;border:1px solid var(--line-strong);border-radius:10px;background:var(--bg-elev);box-shadow:var(--shadow);color:var(--fg-3); }
input { flex:1;min-width:0;height:26px;border:0;outline:0;background:transparent;color:var(--fg);font-size:13px;user-select:text; }
.count { flex:none;font-size:11.5px;font-variant-numeric:tabular-nums; }
.icon-btn { width:26px;height:26px; }
.up { transform:rotate(-90deg); } .down { transform:rotate(90deg); }
</style>

<style>
::highlight(find) { background-color: color-mix(in srgb, #f5c542 45%, transparent); color: inherit; }
::highlight(find-current) { background-color: #f5a623; color: #1d1c1a; }
</style>
