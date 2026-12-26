<script setup>
import { computed, defineAsyncComponent, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import Icon from "./Icon.vue";
import { tr } from "../lib/i18n.js";
import { windows } from "../lib/platform.js";
import { core, coreRunning, coreSelectThread, coreToast } from "../lib/coreDesktop.js";
import ThreadPane from "./ThreadPane.vue";
import { renderMarkdown } from "../lib/markdown.js";
import { escapeHtml, highlight } from "../lib/syntax.js";
import { closePreview, closeTab, openOutside, preview, readPreview } from "../lib/preview.js";

const PdfView = defineAsyncComponent(() => import("./PdfView.vue"));
// Colouring a very long file would hold up the window; it shows plain.
const HIGHLIGHT_LIMIT = 300_000;
// asked: what the conversation shown waits for (App.vue).
defineProps({ asked: Object });
defineEmits(["settings"]);
const tab = computed(() => preview.tabs.find(entry => entry.key === preview.active) ?? null);
const file = ref(null); // { key, kind, text?, src?, truncated? } as last read
const error = ref("");
const loading = ref(false);
const full = ref(false); // an image at its own size rather than fitted
const source = ref(false); // Markdown as written
const body = ref(null);
const pdf = ref(null);
const places = new Map(); // where each tab was scrolled to

let ticket = 0;
async function load(jump) {
  const shown = tab.value, own = ++ticket;
  if (!shown) return;
  if (shown.kind === "thread") { file.value = null; error.value = ""; loading.value = false; return; }
  if (file.value?.key !== shown.key) { file.value = null; full.value = false; source.value = false; }
  error.value = "";
  if (shown.src) file.value = { key: shown.key, kind: "image", src: shown.src };
  else if (shown.kind === "pdf") {
    if (file.value) pdf.value?.reload();
    else file.value = { key: shown.key, kind: "pdf" };
  } else {
    loading.value = !file.value;
    try {
      const read = await readPreview(shown.path);
      if (own !== ticket) return;
      const next = { key: shown.key, ...read, ...(read.kind === "image" && { src: `data:${read.mimeType};base64,${read.data}` }) };
      if (file.value?.text !== next.text || file.value?.src !== next.src) file.value = next;
    } catch (e) {
      if (own !== ticket) return;
      file.value = null;
      error.value = e?.message || String(e);
    } finally { if (own === ticket) loading.value = false; }
  }
  await nextTick();
  if (own !== ticket || !body.value) return;
  if (jump && line.value) toLine();
  else if (jump) body.value.scrollTop = places.get(shown.key) ?? 0;
}
watch(() => [preview.active, preview.asked], ([key], [before] = []) => {
  if (before && before !== key && body.value) places.set(before, body.value.scrollTop);
  load(true);
}, { immediate: true });
// The agent may just have changed the file, or another app while the window was away.
watch(coreRunning, running => { if (!running) load(false); });
const refresh = () => load(false);
onMounted(() => addEventListener("focus", refresh));
onBeforeUnmount(() => removeEventListener("focus", refresh));

// On its own page it has the title bar and the way back to its lead.
function openThreadPage() {
  const { key, threadId } = tab.value;
  coreSelectThread(threadId);
  closeTab(key);
}
// The same conversation is not shown twice.
watch(() => core.selectedId, id => closeTab("thread:" + id));
// A deleted conversation takes its tab along. One that is only about to exist keeps it.
watch(() => preview.tabs.filter(entry => entry.threadId && core.threads.some(thread => thread.threadId === entry.threadId)).map(entry => entry.key),
  (now, before) => before.forEach(key => { if (!now.includes(key)) closeTab(key); }));

const markdown = computed(() => tab.value?.kind === "markdown" && !source.value && file.value?.kind === "text");
const folder = computed(() => tab.value?.path?.replace(/[/\\][^/\\]*$/, "") || "/");
const lines = computed(() => file.value?.kind === "text" ? file.value.text.replace(/\n$/, "").split("\n").length : 0);
const line = computed(() => tab.value?.line && !markdown.value ? Math.min(tab.value.line, lines.value) : 0);
const numbers = computed(() => Array.from({ length: lines.value }, (_, i) => i + 1).join("\n"));
const LANGUAGES = { htm: "html", h: "c", hpp: "cpp", cc: "cpp", jsonl: "json", bash: "bash", toml: "yaml", mts: "ts", cts: "ts", cjs: "js", plist: "xml" };
const code = computed(() => {
  const text = file.value?.text ?? "";
  if (text.length > HIGHLIGHT_LIMIT) return escapeHtml(text);
  const ext = /\.([^./\\]+)$/.exec(tab.value?.path || "")?.[1].toLowerCase();
  return highlight(text, LANGUAGES[ext] ?? ext);
});
function toLine() {
  const mark = body.value.querySelector(".line-mark");
  if (mark) body.value.scrollTop = Math.max(0, mark.offsetTop - body.value.clientHeight / 3);
}
const reveal = () => revealItemInDir(tab.value.path).catch(e => coreToast(tr("无法打开：{0}", e?.message || e), "error"));
const name = path => path.split(/[/\\]/).filter(Boolean).pop() || "/";
</script>

<template>
  <section class="preview surface" :aria-label="tab?.kind !== 'thread' ? tr('文件预览') : tab.role === 'lead' ? tr('项目主控的会话') : tr('执行 agent 的会话')">
    <header class="bar" :data-tauri-drag-region="windows ? undefined : ''">
      <h2 v-if="preview.tabs.length === 1" :title="tab?.path || tab?.name" :data-tauri-drag-region="windows ? undefined : ''">{{ tab?.name }}</h2>
      <div v-else class="tabs" role="tablist" :aria-label="tr('打开的内容')">
        <div v-for="entry in preview.tabs" :key="entry.key" class="tab" :class="{ on: entry.key === preview.active }">
          <button type="button" role="tab" :aria-selected="entry.key === preview.active" :title="entry.path || entry.name"
            @click="preview.active = entry.key" @auxclick.middle="closeTab(entry.key)"><Icon v-if="entry.kind === 'thread'" :name="entry.role === 'lead' ? 'hub' : 'terminal'" :size="12" />{{ entry.name }}</button>
          <button type="button" class="x" :aria-label="tr('关闭 {0}', entry.name)" @click="closeTab(entry.key)"><Icon name="x" :size="11" /></button>
        </div>
      </div>
      <button v-if="tab?.kind === 'thread'" :disabled="!core.threads.some(thread => thread.threadId === tab.threadId)" class="icon-btn" type="button" :title="tr('打开完整会话')" :aria-label="tr('打开完整会话')" @click="openThreadPage"><Icon name="expand" :size="15" /></button>
      <button v-if="tab?.kind === 'markdown'" class="icon-btn" type="button" :aria-pressed="source" :title="tr('查看源码')" :aria-label="tr('查看源码')" @click="source = !source"><Icon name="code" :size="15" /></button>
      <button v-if="tab?.path" class="icon-btn" type="button" :title="tr('在 Finder 中显示')" :aria-label="tr('在 Finder 中显示')" @click="reveal"><Icon name="folder" :size="15" /></button>
      <button v-if="tab?.path" class="icon-btn" type="button" :title="tr('用其他应用打开')" :aria-label="tr('用其他应用打开')" @click="openOutside(tab.path)"><Icon name="export" :size="15" /></button>
      <button class="icon-btn" type="button" :title="tr('关闭')" :aria-label="tr('关闭')" @click="closePreview"><Icon name="x" :size="15" /></button>
    </header>
    <ThreadPane v-if="tab?.kind === 'thread'" :key="tab.key" :thread-id="tab.threadId" :asked="asked" @settings="$emit('settings', $event)" />
    <PdfView v-else-if="tab?.kind === 'pdf' && !error" ref="pdf" :key="tab.key" :path="tab.path" @error="error = $event" />
    <div v-else ref="body" class="body" :class="{ image: file?.kind === 'image', full }" tabindex="0">
      <div v-if="error" class="failed" role="alert">
        <p>{{ error }}</p>
        <button v-if="tab?.path" class="btn" type="button" @click="openOutside(tab.path)">{{ tr('用其他应用打开') }}</button>
      </div>
      <p v-else-if="loading" class="loading" role="status">{{ tr('正在读取 {0}…', name(tab?.name || '')) }}</p>
      <button v-else-if="file?.kind === 'image'" class="picture" type="button" :aria-label="full ? tr('适应窗口') : tr('原始大小')" @click="full = !full"><img :src="file.src" :alt="tab?.name" /></button>
      <div v-else-if="markdown" class="md selectable" :data-base="folder" v-html="renderMarkdown(file.text)" />
      <div v-else-if="file?.kind === 'text'" class="source">
        <pre class="numbers" aria-hidden="true">{{ numbers }}</pre>
        <pre class="selectable"><code v-html="code" /></pre>
        <i v-if="line" class="line-mark" :style="{ '--line': line - 1 }" />
      </div>
    </div>
    <p v-if="file?.truncated && !error" class="cut">{{ tr('文件超过 1 MB，只显示开头部分。') }}</p>
  </section>
</template>

<style scoped>
.preview { grid-area:preview;display:grid;grid-template:auto minmax(0,1fr) auto / minmax(0,1fr);min-width:0;min-height:0;overflow:hidden; }
.bar { display:flex;align-items:center;gap:2px;height:var(--bar-height,46px);padding:0 12px 0 8px; }
h2 { flex:1;min-width:0;margin:0;padding-left:12px;overflow:hidden;font-size:14px;font-weight:600;text-overflow:ellipsis;white-space:nowrap; }
.bar .icon-btn { flex:none; }
.bar .icon-btn[aria-pressed=true] { color:var(--accent); }
.tabs { display:flex;flex:1;min-width:0;gap:2px;overflow-x:auto;scrollbar-width:none; }
.tabs::-webkit-scrollbar { display:none; }
.tab { display:flex;align-items:center;flex:0 1 auto;min-width:64px;max-width:200px;height:28px;border-radius:7px;color:var(--fg-2);font-size:12.5px; }
.tab > button:first-child > svg { margin-right:5px;vertical-align:-2px; }
.tab > button:first-child { flex:1;min-width:0;padding:0 2px 0 8px;height:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;text-align:left; }
.tab:hover { background:var(--bg-hover); } .tab.on { background:var(--bg-active);color:var(--fg);font-weight:550; }
.x { display:grid;place-items:center;flex:none;width:18px;height:18px;margin-right:3px;border-radius:5px;color:var(--fg-3);opacity:0; }
.tab:hover .x,.tab.on .x,.x:focus-visible { opacity:1; } .x:hover { background:var(--bg-hover);color:var(--fg); }
.body { position:relative;min-width:0;overflow:auto;outline:none; }
.md { padding:18px 22px 32px; }
.source { position:relative;display:flex;min-width:max-content;padding:10px 0 24px;font:12px/19px var(--mono); }
.source pre { margin:0;font:inherit;tab-size:2; } .source code { font:inherit; } .source .selectable { padding:0 18px 0 12px; }
.numbers { position:sticky;left:0;z-index:1;padding:0 10px 0 14px;background:var(--bg);color:var(--fg-3);text-align:right;user-select:none; }
.line-mark { position:absolute;left:0;right:0;top:calc(10px + var(--line) * 19px);height:19px;background:color-mix(in srgb,var(--fg) 9%,transparent);pointer-events:none; }
.body.image { display:grid;place-items:center;padding:14px; }
.picture { display:grid;max-width:100%;max-height:100%;min-height:0;cursor:zoom-in; } .full .picture { max-width:none;max-height:none;cursor:zoom-out; }
.picture img { display:block;max-width:100%;max-height:calc(100vh - 80px);border-radius:6px;object-fit:contain; } .full .picture img { max-width:none;max-height:none; }
.failed { display:grid;justify-items:center;gap:12px;padding:64px 24px;color:var(--fg-2);text-align:center; }
.loading { padding:48px 24px;color:var(--fg-3);text-align:center; }
.cut { margin:0;padding:7px 14px;border-top:1px solid var(--line);background:var(--bg-elev);color:var(--fg-2);font-size:12px; }
</style>
