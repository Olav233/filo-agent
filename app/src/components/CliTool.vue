<script setup>
// One step of a worker shown as a terminal shows it (lib/cliView.js): what ran, then its output.
import { computed, ref, watch } from "vue";
import { tr } from "../lib/i18n.js";
import { cliStep } from "../lib/cliView.js";
import { patchRows } from "../lib/toolCards.js";
import { preferences } from "../lib/preferences.js";

const props = defineProps({ call: Object, settled: Boolean, coreResult: { type: Object, default: null }, cwd: { type: String, default: "" } });
const HEAD = { command: 3, output: 5, diff: 12 };
const open = ref(preferences.transcript === "detailed");
watch(() => preferences.transcript, mode => { open.value = mode === "detailed"; });

const live = computed(() => props.call.coreLive);
const status = computed(() => props.coreResult ? props.coreResult.isError ? "error" : "done" : live.value?.status === "skipped" || props.settled ? "skipped" : "running");
// What was refused, or a change that was not made, never happened.
const undone = computed(() => props.coreResult?.details?.declined || status.value === "error" && ["edit", "write"].includes(props.call.name));
const step = computed(() => cliStep(props.call, undone.value ? "skipped" : status.value, props.cwd));
const content = computed(() => (props.coreResult || live.value?.partial)?.content ?? []);
const text = computed(() => content.value.filter(block => block?.type === "text").map(block => block.text).join("\n").replace(/\s+$/, ""));
const images = computed(() => content.value.filter(block => block?.type === "image"));
const rows = computed(() => {
  const { patch, diff } = props.coreResult?.details ?? {}, source = patch || diff;
  if (typeof source !== "string" || !source || status.value === "error") return [];
  const found = patchRows(source);
  // A new file may come as its text alone.
  // Where lines are left out between two changes, a terminal puts dots.
  return found.some(row => row.c) ? found.filter(row => row.c !== "meta").flatMap((row, index) => row.c !== "hunk" ? [row] : index ? [{ t: "⋮", c: "hunk" }] : []) : found.map(({ t }) => ({ t: "+" + t, c: "add" }));
});
const stat = computed(() => rows.value.length ? { add: rows.value.filter(row => row.c === "add").length, del: rows.value.filter(row => row.c === "del").length } : null);
const command = computed(() => step.value.what.split("\n"));
const output = computed(() => rows.value.length ? [] : text.value ? text.value.split("\n") : []);
const cut = (lines, count) => open.value || lines.length <= count + 1 ? lines : lines.slice(0, count);
const shown = computed(() => ({ command: cut(command.value, HEAD.command), output: cut(output.value, HEAD.output), rows: cut(rows.value, HEAD.diff) }));
const hidden = computed(() => command.value.length - shown.value.command.length + output.value.length - shown.value.output.length + rows.value.length - shown.value.rows.length);
const long = computed(() => command.value.length > HEAD.command + 1 || output.value.length > HEAD.output + 1 || rows.value.length > HEAD.diff + 1);
</script>

<template>
  <div class="cli-tool selectable" :class="`is-${status}`">
    <div class="line"><span class="dot" aria-hidden="true">•</span><div class="what"><b>{{ step.verb }}</b> {{ shown.command.join("\n") }}<span v-if="stat" class="stat"><span class="paren"> (</span><i class="add">+{{ stat.add }}</i> <i class="del">−{{ stat.del }}</i><span class="paren">)</span></span></div></div>
    <div v-if="rows.length" class="diff"><span v-for="(row, index) in shown.rows" :key="index" :class="row.c"><template v-if="row.c === 'hunk'">{{ row.t }}</template><template v-else>{{ row.t[0] || " " }}&nbsp;{{ row.t.slice(1) }}</template></span></div>
    <div v-else-if="output.length" class="out"><span class="hook" aria-hidden="true">└</span><pre>{{ shown.output.join("\n") }}</pre></div>
    <div v-else-if="status === 'done' && ['bash', 'powershell'].includes(call.name) && !images.length" class="out"><span class="hook" aria-hidden="true">└</span><pre>(no output)</pre></div>
    <div v-if="status === 'skipped'" class="out"><span class="hook" aria-hidden="true">└</span><pre>{{ tr('未执行') }}</pre></div>
    <button v-if="long" class="more" type="button" :aria-expanded="open" @click="open = !open">{{ open ? tr('收起') : tr('… 还有 {0} 行', hidden) }}</button>
    <img v-for="(image, index) in images" :key="index" :src="`data:${image.mimeType};base64,${image.data}`" alt="" />
  </div>
</template>

<style scoped>
.cli-tool { margin:10px 0; }
.line, .out { display:flex; gap:1ch; }
.line > .dot, .hook { flex:none; }
.what { min-width:0; white-space:pre-wrap; overflow-wrap:anywhere; }
.what b { font-weight:700; }
.dot { color:var(--fg-3); }
.is-done .dot { color:var(--ok); }
.is-error .dot { color:var(--err); }
.is-running .dot { animation:blink 1.2s ease-in-out infinite; }
.out { padding-left:2ch; color:var(--fg-2); }
.out pre { min-width:0; margin:0; padding:0; background:none; font:inherit; white-space:pre-wrap; overflow-wrap:anywhere; }
.is-error .out { color:var(--err); }
/* Beside the conversation (ThreadPane.vue) there is no room for a margin of marks. */
.slim .cli-tool { margin:12px 0; }
.slim .line > .dot, .slim .hook { display:none; }
.slim .paren { visibility:hidden;margin-right:-1ch; }
.slim .paren:last-child { display:none; }
.slim .out { margin-top:3px;padding-left:14px; }
.slim .diff { margin:3px 0 0; }
.slim .more { margin-left:14px; }
.slim img { margin-left:0; }
.stat i { font-style:normal; }
.stat .add { color:var(--ok); }
.stat .del { color:var(--err); }
.diff { margin:2px 0 0 4ch; }
.diff span { display:block; padding:0 1ch; white-space:pre-wrap; overflow-wrap:anywhere; color:var(--fg-2); }
.diff .add { background:var(--add-bg); color:var(--fg); }
.diff .del { background:var(--del-bg); color:var(--fg); }
.diff .hunk { color:var(--fg-3); }
.more { margin-left:4ch; color:var(--fg-3); font:inherit; }
.more:is(:hover, :focus-visible) { color:var(--fg); text-decoration:underline; text-underline-offset:3px; }
img { display:block; max-width:min(100%, 480px); margin:6px 0 0 4ch; }
@keyframes blink { 50% { opacity:.25; } }
@media (prefers-reduced-motion: reduce) { .is-running .dot { animation:none; } }
</style>
