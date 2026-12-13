<script setup lang="ts">
import { tr } from "../lib/i18n.js";
// The live preview of the window computer use is working in: a borderless card the
// host pins to the top-right of the main window (window_monitor.rs). The window is
// transparent; the card and its shadow are drawn here, inside a margin.
import { onBeforeUnmount, onMounted, ref, shallowRef } from "vue";
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";

type Frame = { image: string; width:number; height:number; cursor: {x:number; y:number} | null; name: string; title: string };
const frame = shallowRef<Frame | null>(null);
const error = ref("");
let timer: ReturnType<typeof setTimeout>;
let alive = true;
async function refresh() {
  try {
    const value = await invoke<Frame | null>("cua_monitor_frame");
    if (!alive) return;
    frame.value = value;
    error.value = "";
  } catch (e) {
    if (alive) { frame.value = null; error.value = String(e); }
  } finally { if (alive) timer = setTimeout(refresh, document.hidden ? 1200 : 450); }
}
const close = () => getCurrentWindow().close();
onMounted(() => { document.documentElement.classList.add("monitor-window"); refresh(); });
onBeforeUnmount(() => { alive = false; clearTimeout(timer); });
</script>

<template>
  <main class="card">
    <header data-tauri-drag-region>
      <span class="title" data-tauri-drag-region>{{ frame ? [frame.name, frame.title].filter(Boolean).join(" · ") : tr('电脑操作') }}</span>
      <button type="button" class="close" :aria-label="tr('关闭预览')" :title="tr('关闭')" @click="close">
        <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true"><path d="M3 3l6 6M9 3l-6 6" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>
      </button>
    </header>
    <div class="preview">
      <div v-if="frame" class="shot" :style="{ aspectRatio: String(frame.width / frame.height), width: `min(100cqw, ${100 * frame.width / frame.height}cqh)` }">
        <img :src="frame.image" :alt="tr('当前任务窗口的实时预览')" />
        <span v-if="frame.cursor" class="agent-pointer" aria-hidden="true" :style="{ left: (100 * frame.cursor.x) + '%', top: (100 * frame.cursor.y) + '%' }">Filo</span>
      </div>
      <span v-else class="status" role="status">{{ error || tr('等待任务打开应用窗口') }}</span>
    </div>
  </main>
</template>

<style>
html.monitor-window, html.monitor-window body { background: transparent; }
</style>

<style scoped>
/* 12px of transparent margin around the card leaves room for its shadow. */
.card { box-sizing: border-box; position: absolute; inset: 12px; display: flex; flex-direction: column; overflow: hidden;
  border: 1px solid var(--line-strong); border-radius: 14px; background: var(--bg-elev);
  box-shadow: 0 2px 6px rgba(0,0,0,.08), 0 8px 24px rgba(0,0,0,.14); }
header { flex: none; display: flex; align-items: center; gap: 6px; height: 30px; padding: 0 6px 0 12px; cursor: default; }
.title { flex: 1; min-width: 0; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; font-size: 12px; font-weight: 500; color: var(--fg-2); }
.close { flex: none; display: grid; place-items: center; width: 22px; height: 22px; border-radius: 6px; color: var(--fg-3); opacity: 0; transition: opacity .12s; }
.card:hover .close, .close:focus-visible { opacity: 1; }
.close:hover { background: var(--bg-hover); color: var(--fg); }
.preview { min-height: 0; flex: 1; container-type: size; display: grid; place-items: center; margin: 0 8px 8px; }
.shot { position: relative; overflow: hidden; border-radius: 8px; box-shadow: 0 0 0 1px var(--line); }
.status { padding: 0 12px; text-align: center; font-size: 12px; color: var(--fg-3); }
.agent-pointer { position: absolute; pointer-events: none; border-radius: 4px; padding: 1px 5px; color: white; background: #a34725; font: 600 10px system-ui; transform: translate(4px, 6px); }
.agent-pointer::before { content: ""; position: absolute; left: -4px; top: -6px; border-left: 4px solid #a34725; border-bottom: 6px solid transparent; }
img { display: block; width: 100%; height: 100%; min-height: 0; object-fit: contain; }
@media (hover: none) { .close { opacity: 1; } }
@media (prefers-reduced-motion: reduce) { .close { transition: none; } }
</style>
