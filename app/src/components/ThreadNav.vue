<script setup>
import { tr } from "../lib/i18n.js";
// A rail of ticks on the left of a long conversation, one per question you asked.
// Hover (or focus) a tick for the question and the start of its answer; click to
// jump there. The tick of the part on screen is the long dark one.
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";

const props = defineProps({
  turns: Array, // [{ key, question, answer }]
  scroller: Object, // the scrolling element of the transcript
  min: { type: Number, default: 5 },
});

const emit = defineEmits(["navigate"]);
const current = ref(-1);
const hover = ref(-1);
const tip = ref(null); // { top, left }
const rail = ref(null);
const room = ref(true); // enough space left of the text for the rail

const shown = computed(() => props.turns.length >= props.min && room.value);
const node = key => props.scroller?.querySelector(`[data-msg="${key}"]`);

function update() {
  const el = props.scroller;
  if (!el || !props.turns.length) return;
  const top = el.getBoundingClientRect().top + el.clientHeight / 3;
  let at = 0;
  const indexes = new Map(props.turns.map((turn, index) => [String(turn.key), index]));
  for (const n of el.querySelectorAll("[data-msg]")) {
    const index = indexes.get(n.dataset.msg);
    if (index === undefined) continue;
    if (n.getBoundingClientRect().top > top) break;
    at = index;
  }
  // At the very bottom the last question is the one being read.
  if (el.scrollHeight - el.scrollTop - el.clientHeight < 4) at = props.turns.length - 1;
  current.value = at;
  const thread = el.firstElementChild;
  room.value = !thread || thread.getBoundingClientRect().left - el.getBoundingClientRect().left >= 44;
}
let frame = 0;
const schedule = () => { cancelAnimationFrame(frame); frame = requestAnimationFrame(update); };

function go(i) {
  const n = node(props.turns[i]?.key);
  if (!n || !props.scroller) return;
  emit("navigate");
  // A smooth scroll would cross hundreds of estimated rows, continually changing its target.
  const instant = !!n.closest(".turn-window") || matchMedia("(prefers-reduced-motion: reduce)").matches;
  const offset = n.getBoundingClientRect().top - props.scroller.getBoundingClientRect().top;
  props.scroller.scrollTo({ top: props.scroller.scrollTop + offset - 16, behavior: instant ? "instant" : "smooth" });
}

function show(i, e) {
  hover.value = i;
  const r = e.currentTarget.getBoundingClientRect();
  const box = rail.value?.getBoundingClientRect();
  tip.value = { left: (box?.right ?? r.right) + 10, top: Math.max(56, Math.min(r.top - 18, innerHeight - 140)) };
}
function hide() { hover.value = -1; tip.value = null; }

let resize = null;
watch(() => props.scroller, (el, old) => {
  old?.removeEventListener("scroll", schedule);
  el?.addEventListener("scroll", schedule, { passive: true });
  resize?.disconnect();
  if (el) {
    resize = new ResizeObserver(schedule);
    resize.observe(el);
    if (el.firstElementChild) resize.observe(el.firstElementChild); // the text column: its width decides the room
  }
  schedule();
}, { immediate: true });
watch(() => props.turns.length, () => nextTick(schedule));
onMounted(schedule);
onBeforeUnmount(() => { props.scroller?.removeEventListener("scroll", schedule); resize?.disconnect(); cancelAnimationFrame(frame); });
</script>

<template>
  <nav v-if="shown" ref="rail" class="thread-nav" :aria-label="tr('对话定位')" @mouseleave="hide">
    <button v-for="(t, i) in turns" :key="t.key" type="button" class="tick" :class="{ on: i === current, hover: i === hover }"
      :aria-label="tr('第 {0} 轮：{1}', i + 1, t.question)" :aria-current="i === current ? 'location' : undefined"
      @mouseenter="show(i, $event)" @focus="show(i, $event)" @blur="hide" @click="go(i)"><i /></button>
  </nav>
  <div v-if="shown && tip && turns[hover]" class="nav-tip" role="tooltip" :style="{ left: tip.left + 'px', top: tip.top + 'px' }">
    <strong>{{ turns[hover].question }}</strong>
    <p v-if="turns[hover].answer">{{ turns[hover].answer }}</p>
  </div>
</template>

<style scoped>
.thread-nav { position:absolute;left:10px;top:50%;transform:translateY(-50%);z-index:5;display:flex;flex-direction:column;max-height:62%;overflow-y:auto;scrollbar-width:none;padding:4px 2px; }
.thread-nav::-webkit-scrollbar { display:none; }
.tick { flex:none;display:flex;align-items:center;width:32px;height:10px;padding:0 4px;border-radius:3px; }
.tick i { display:block;width:11px;height:2px;border-radius:1px;background:var(--line-strong);transition:width .12s,background-color .12s; }
.tick.hover i,.tick:focus-visible i { width:17px;background:var(--fg-2); }
.tick.on i { width:24px;background:var(--fg); }
.tick:focus-visible { outline:2px solid var(--focus-ring);outline-offset:0; }
.nav-tip { position:fixed;z-index:40;width:min(340px, 46vw);padding:10px 14px;border:1px solid var(--line-strong);border-radius:12px;background:var(--bg-elev);box-shadow:var(--shadow);pointer-events:none; }
.nav-tip strong { display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:13.5px;font-weight:500;color:var(--fg); }
.nav-tip p { margin:6px 0 0;font-size:12.5px;line-height:1.55;color:var(--fg-3);display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;overflow:hidden; }
@media (prefers-reduced-motion: reduce) { .tick i { transition:none; } }
</style>
