<script setup>
// What a terminal agent opens with: its mark, then its name, version, model and folder.
// slim: beside the conversation, where the mark and one line under it do.
import { computed } from "vue";
import { wordmark } from "../lib/wordmark.js";

const props = defineProps({ name: String, mark: { type: Object, default: null }, version: String, model: String, cwd: String, slim: Boolean });
const art = computed(() => props.mark && wordmark(props.mark.word));
</script>

<template>
  <div class="cli-head" :class="{ slim }" :style="mark && { '--mark': mark.color }">
    <svg v-if="art" class="mark" :viewBox="`0 0 ${art.width} ${art.height}`" aria-hidden="true">
      <defs><linearGradient id="cli-mark" gradientUnits="userSpaceOnUse" x1="0" y1="0" :x2="art.width" y2="0"><stop class="from" offset="0" /><stop class="to" offset="1" /></linearGradient></defs>
      <path :d="art.blocks" fill="url(#cli-mark)" /><path :d="art.lines" fill="none" stroke="url(#cli-mark)" />
    </svg>
    <p v-if="slim" class="where selectable"><strong v-if="!art">{{ name }}</strong>{{ model }}<span>{{ cwd }}</span></p>
    <div v-else class="box selectable">
      <div><strong><span aria-hidden="true">&gt;_</span> {{ name }}</strong><span v-if="version" class="version"> (v{{ version }})</span></div>
      <dl><dt>model:</dt><dd>{{ model }}</dd><dt>directory:</dt><dd>{{ cwd }}</dd></dl>
    </div>
  </div>
</template>

<style scoped>
/* The colours are mixed with the theme's own text colour, so one per agent does for light and dark. */
.cli-head { --from:color-mix(in oklab, var(--mark, var(--fg)) 78%, var(--fg)); --to:color-mix(in oklab, var(--mark, var(--fg)) 94%, var(--fg)); display:flex; flex-wrap:wrap; align-items:center; gap:12px 20px; margin-bottom:20px; }
.mark { flex:none; height:6.4em; max-width:100%; }
.mark path[stroke] { stroke-width:1.3; }
.from { stop-color:var(--from); }
.to { stop-color:var(--to); }
.slim { --from:var(--mark, var(--fg)); --to:var(--from); display:block; margin-bottom:14px; }
.slim .mark { display:block; height:58px; }
.where { display:flex; flex-wrap:wrap; gap:0 2ch; margin:8px 0 0; color:var(--fg-3); overflow-wrap:anywhere; }
.box { flex:0 1 auto; min-width:0; padding:8px 14px; border:1px solid var(--line-strong); }
strong { color:var(--from); }
.version, dl { color:var(--fg-2); }
dl { display:grid; grid-template-columns:auto minmax(0, 1fr); gap:0 1ch; margin:8px 0 0; }
dt { color:var(--fg-3); }
dd { margin:0; overflow-wrap:anywhere; }
</style>
