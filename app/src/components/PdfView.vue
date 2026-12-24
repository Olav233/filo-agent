<script setup>
// The pages of a PDF, drawn by pdf.js as they come near the view. Read-only: links, forms and
// scripts inside the document are not wired up.
import { nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from "vue";
import { tr } from "../lib/i18n.js";
import { openPdf } from "../lib/pdf.js";

const props = defineProps({ path: { type: String, required: true } });
const emit = defineEmits(["error"]);
const GAP = 12, ZOOMS = [.5, .75, 1, 1.25, 1.5, 2, 3];
// WebKit gives up on very large canvases; past this a page is drawn a little coarser.
const MAX_PIXELS = 16_000_000;

const root = ref(null);
const pages = shallowRef([]); // { number, width, height } in PDF points
const zoom = ref(1);
const fit = ref(0); // the width there is for a page
const current = ref(1);
const loading = ref(true);
let pdf = null, closed = false, seen = null, sized = null;
const drawn = new Map(); // page number → { cancel() }

const scaleOf = page => fit.value / page.width * zoom.value;
const box = page => ({ width: page.width * scaleOf(page) + "px", height: page.height * scaleOf(page) + "px" });

async function draw(element) {
  const number = Number(element.dataset.page), info = pages.value[number - 1];
  if (!info || !fit.value || drawn.has(number)) return;
  let task = null, layer = null, stopped = false;
  drawn.set(number, { cancel() { stopped = true; task?.cancel(); layer?.cancel(); element.replaceChildren(); } });
  try {
    const page = await pdf.document.getPage(number);
    if (stopped) return;
    const viewport = page.getViewport({ scale: scaleOf(info) });
    const area = viewport.width * viewport.height;
    const ratio = Math.min(devicePixelRatio || 1, Math.sqrt(MAX_PIXELS / area));
    const canvas = document.createElement("canvas");
    canvas.width = Math.floor(viewport.width * ratio);
    canvas.height = Math.floor(viewport.height * ratio);
    task = page.render({ canvas, viewport, transform: ratio === 1 ? null : [ratio, 0, 0, ratio, 0, 0] });
    await task.promise;
    if (stopped) return;
    const text = document.createElement("div");
    text.className = "pdf-text";
    text.style.setProperty("--total-scale-factor", viewport.scale);
    element.replaceChildren(canvas, text);
    layer = new pdf.TextLayer({ textContentSource: page.streamTextContent(), container: text, viewport });
    await layer.render();
  } catch (e) {
    // One broken page leaves the others readable.
    if (!stopped) console.warn("PDF page", number, e);
  }
}
function clear() { for (const page of drawn.values()) page.cancel(); drawn.clear(); }
function watchPages() {
  seen?.disconnect();
  clear();
  seen = new IntersectionObserver(entries => {
    for (const { target, isIntersecting } of entries) {
      const number = Number(target.dataset.page);
      if (isIntersecting) draw(target);
      else { drawn.get(number)?.cancel(); drawn.delete(number); }
    }
  }, { root: root.value, rootMargin: "800px 0px" });
  for (const element of root.value.querySelectorAll(".page")) seen.observe(element);
}
function onScroll() {
  const middle = root.value.scrollTop + root.value.clientHeight / 3;
  let page = 1;
  for (const element of root.value.querySelectorAll(".page")) { if (element.offsetTop > middle) break; page = Number(element.dataset.page); }
  current.value = page;
}
// The same place stays in view while the pages change size.
async function resized(change) {
  const before = root.value.scrollHeight, top = root.value.scrollTop;
  change();
  await nextTick();
  if (closed || !root.value) return;
  root.value.scrollTop = top * root.value.scrollHeight / before;
  watchPages();
}
function step(by) {
  const next = ZOOMS[ZOOMS.indexOf(zoom.value) + by];
  if (next) resized(() => { zoom.value = next; });
}

async function load() {
  try {
    const next = await openPdf(props.path, pdf?.mark);
    if (!next) return;
    if (closed) return next.close();
    const sizes = [];
    // The first page's size stands for the rest until each is known, so a long file opens at once.
    const first = (await next.document.getPage(1)).getViewport({ scale: 1 });
    for (let number = 1; number <= next.document.numPages; number++) sizes.push({ number, width: first.width, height: first.height });
    const top = pdf ? root.value.scrollTop : 0;
    clear();
    pdf?.close();
    pdf = next;
    pages.value = sizes;
    loading.value = false;
    await nextTick();
    if (closed) return;
    root.value.scrollTop = top;
    watchPages();
    measure(next, sizes);
  } catch (e) { if (!closed) emit("error", e?.message || String(e)); }
}
async function measure(own, sizes) {
  let changed = false;
  for (let number = 2; number <= Math.min(sizes.length, 500); number++) {
    if (closed || pdf !== own) return;
    const { width, height } = (await own.document.getPage(number)).getViewport({ scale: 1 });
    if (width !== sizes[number - 1].width || height !== sizes[number - 1].height) { sizes[number - 1] = { number, width, height }; changed = true; }
  }
  if (changed && !closed && pdf === own) resized(() => { pages.value = [...sizes]; });
}
defineExpose({ reload: load });
let settle = null;
onMounted(() => {
  fit.value = Math.max(80, root.value.clientWidth - GAP * 2);
  sized = new ResizeObserver(() => {
    clearTimeout(settle);
    settle = setTimeout(() => {
      const width = root.value ? Math.max(80, root.value.clientWidth - GAP * 2) : 0;
      if (width && Math.abs(width - fit.value) > 1) resized(() => { fit.value = width; });
    }, 80);
  });
  sized.observe(root.value);
  load();
});
onBeforeUnmount(() => { closed = true; clearTimeout(settle); seen?.disconnect(); sized?.disconnect(); clear(); pdf?.close(); });
</script>

<template>
  <div class="pdf">
    <div ref="root" class="pages" tabindex="0" @scroll.passive="onScroll">
      <p v-if="loading" class="loading" role="status">{{ tr('正在读取…') }}</p>
      <div v-for="page in pages" :key="page.number" class="page" :data-page="page.number" :style="box(page)" />
    </div>
    <div v-if="!loading" class="tools">
      <button type="button" :disabled="zoom === ZOOMS[0]" :aria-label="tr('缩小')" @click="step(-1)">−</button>
      <span>{{ current }} / {{ pages.length }}</span>
      <button type="button" :disabled="zoom === ZOOMS.at(-1)" :aria-label="tr('放大')" @click="step(1)">+</button>
    </div>
  </div>
</template>

<style scoped>
.pdf { position:relative;height:100%;min-height:0; }
.pages { position:relative;height:100%;overflow:auto;padding:12px;background:var(--bg-soft);outline:none; }
.page { position:relative;margin:0 auto 12px;background:#fff;box-shadow:0 1px 4px rgb(0 0 0 / 16%); }
.page :deep(canvas) { display:block;width:100%;height:100%; }
.loading { padding:48px 24px;color:var(--fg-3);text-align:center; }
.tools { position:absolute;right:16px;bottom:14px;display:flex;align-items:center;border:1px solid var(--line-strong);border-radius:8px;background:var(--bg-elev);box-shadow:0 2px 8px rgb(0 0 0 / 12%);font-size:12px;font-variant-numeric:tabular-nums; }
.tools button { width:28px;height:26px;font-size:15px;color:var(--fg-2); } .tools button:disabled { opacity:.35; } .tools button:hover:not(:disabled) { color:var(--fg); }
/* The invisible text over a page, which is what gets selected. Sizes come from pdf.js. */
.page :deep(.pdf-text) { position:absolute;inset:0;overflow:clip;line-height:1;text-align:initial;-webkit-text-size-adjust:none;transform-origin:0 0;--min-font-size:1;--text-scale-factor:calc(var(--total-scale-factor) * var(--min-font-size));--min-font-size-inv:calc(1 / var(--min-font-size)); }
.page :deep(.pdf-text span),.page :deep(.pdf-text br) { position:absolute;color:transparent;white-space:pre;cursor:text;transform-origin:0 0;user-select:text;-webkit-user-select:text; }
.page :deep(.pdf-text > :not(.markedContent)),.page :deep(.pdf-text .markedContent span:not(.markedContent)) { --font-height:0;--scale-x:1;--rotate:0deg;font-size:calc(var(--text-scale-factor) * var(--font-height));transform:rotate(var(--rotate)) scaleX(var(--scale-x)) scale(var(--min-font-size-inv)); }
.page :deep(.pdf-text .markedContent) { display:contents; }
.page :deep(.pdf-text ::selection) { background:color-mix(in srgb,var(--accent) 32%,transparent); }
</style>
