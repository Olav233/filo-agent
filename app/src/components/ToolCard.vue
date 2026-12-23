<script setup>
import { tr } from "../lib/i18n.js";
import { computed, ref, watch } from "vue";
import { preferences } from "../lib/preferences.js";
import Icon from "./Icon.vue";
import { state, toolResults } from "../lib/store.js";
import { patchRows } from "../lib/toolCards.js";
import { highlight } from "../lib/markdown.js";

// coreResult is the result Core attaches to its own tool record; the pi branch keeps taking
// the result from toolResults.
const props = defineProps({ call: Object, settled: Boolean, coreResult: { type: Object, default: null } });

const MAX_LINES = 160;
const open = ref(preferences.transcript === "detailed");
watch(() => preferences.transcript, mode => { open.value = mode === "detailed"; });
const showAll = ref(false);

const args = computed(() => {
  const a = props.call.arguments;
  if (a && typeof a === "object" && !Array.isArray(a) && Object.keys(a).length) return a;
  try {
    const value = JSON.parse(props.call._raw || "{}");
    return value && typeof value === "object" && !Array.isArray(value) ? value : {};
  } catch {
    return {};
  }
});

const live = computed(() => props.call.coreLive ?? state.tools[props.call.id]);
const result = computed(() => props.coreResult || toolResults.value[props.call.id] || live.value?.result || live.value?.partial);
const coreTexts = computed(() => (props.coreResult?.content || []).filter((b) => b?.type === "text").map((b) => b.text || ""));
// Core's finished record is the question, then the answer or the skip note. The host sends them as
// two text blocks or merged into one with the one-line question on top.
const coreAsk = computed(() => {
  const texts = coreTexts.value;
  if (texts.length > 1) return { question: texts[0], answer: texts.slice(1).join("\n") };
  const cut = (texts[0] || "").indexOf("\n");
  return cut < 0 ? null : { question: texts[0].slice(0, cut), answer: texts[0].slice(cut + 1) };
});

const status = computed(() => {
  const r = props.coreResult || toolResults.value[props.call.id];
  if (r) return r.isError ? "error" : "done";
  if (live.value) return live.value.status;
  return props.settled ? "skipped" : "pending";
});

const icon = computed(() => ({ bash: "terminal", read: "file", edit: "pencil", write: "file", grep: "search", find: "search", web_search: "search", web_fetch: "file", ls: "folder", propose_requirement: "hub", propose_new_project: "folder-plus", follow_up_requirement: "hub", steer_requirement: "hub", requirement_status: "hub", stop_requirement: "hub", ask_user: "chat" })[props.call.name] || "tool");
const names = computed(() => ({ ask_user: tr('提问'), propose_requirement: tr('需求卡'), propose_new_project: tr('新建项目'), follow_up_requirement: tr('追加到需求'), steer_requirement: tr('调整当前需求'), requirement_status: tr('查询需求进度'), stop_requirement: tr('停止需求') }));

const summary = computed(() => {
  const a = args.value;
  switch (props.call.name) {
    case "bash":
      return a.command;
    case "read": {
      const range = a.offset || a.limit ? ` :${a.offset || 1}${a.limit ? `+${a.limit}` : ""}` : "";
      return (a.path || "") + range;
    }
    case "edit":
    case "write":
    case "ls":
      return a.path;
    case "grep":
    case "find":
      return [a.pattern, a.path].filter(Boolean).join("  ");
    case "propose_requirement":
      return [a.project, a.requirement].filter(Boolean).join(" · ");
    case "propose_new_project":
      return [a.name, a.requirement].filter(Boolean).join(" · ");
    case "steer_requirement":
    case "follow_up_requirement":
      return a.message;
    case "ask_user": {
      if (props.coreResult) {
        // Core's finished record is the question, then the answer or the skip note.
        const ask = coreAsk.value;
        return [ask?.question || a.question, ask?.answer].filter(Boolean).join(" → ");
      }
      let r = null;
      try { r = JSON.parse(result.value?.details?.reply); } catch {}
      const answer = r?.action === "answer" ? [...(r.choices || (r.choice ? [r.choice] : [])), r.note].filter(Boolean).join("、") : r?.action === "skip" ? tr('已跳过') : "";
      return [a.question, answer].filter(Boolean).join(" → ");
    }
    default: {
      const first = Object.values(a).find((v) => typeof v === "string");
      return first || "";
    }
  }
});

const outputText = computed(() => {
  const c = result.value?.content;
  if (!Array.isArray(c)) return "";
  return c.filter((b) => b.type === "text").map((b) => b.text).join("\n");
});

const images = computed(() => (result.value?.content || []).filter((b) => b.type === "image"));

const patch = computed(() => {
  const d = result.value?.details;
  if (typeof d?.patch === "string" && d.patch) return d.patch;
  if (typeof d?.diff === "string" && d.diff) return d.diff;
  return "";
});

const patchLines = computed(() => patchRows(patch.value));

// Older native sessions only have the requested replacements and a success message.
const preview = computed(() => {
  const a = args.value;
  if (props.call.name === "edit" && Array.isArray(a.edits)) {
    return a.edits.flatMap((e) => [...String(e?.oldText ?? "").split("\n").map((t) => ({ t: "-" + t, c: "del" })), ...String(e?.newText ?? "").split("\n").map((t) => ({ t: "+" + t, c: "add" }))]);
  }
  return null;
});

const writeContent = computed(() => (props.call.name === "write" && typeof args.value.content === "string" ? args.value.content : ""));

const otherArgs = computed(() => {
  if (["bash", "read", "edit", "write", "ls", "grep", "find"].includes(props.call.name)) return "";
  return JSON.stringify(args.value, null, 2);
});

const lines = computed(() => outputText.value.split("\n"));
const clipped = computed(() => !showAll.value && lines.value.length > MAX_LINES);
const shownOutput = computed(() => (clipped.value ? lines.value.slice(0, MAX_LINES).join("\n") : outputText.value));

const duration = computed(() => {
  const ms = live.value?.durationMs;
  if (ms == null) return "";
  return ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}s`;
});

const ext = computed(() => String(args.value.path || "").split(".").pop());
</script>

<template>
  <div class="tool" :class="[status, { open }]">
    <button class="head" type="button" :aria-expanded="open" @click="open = !open">
      <span class="ico"><Icon :name="icon" :size="14" /></span>
      <span class="name">{{ names[call.name] || call.name }}</span>
      <span class="sum">{{ summary }}</span>
      <span class="meta">{{ duration }}</span>
      <span class="state">
        <span v-if="status === 'running' || status === 'pending'" class="spinner" />
        <Icon v-else-if="status === 'done'" name="check" :size="14" />
        <Icon v-else-if="status === 'error'" name="x" :size="14" />
      </span>
      <Icon class="chev" name="chevron" :size="13" />
    </button>
    <div v-if="open" class="body selectable">
      <pre v-if="call.name === 'bash'" class="cmd"><code v-html="highlight(String(args.command || ''), 'bash')" /></pre>
      <pre v-if="otherArgs" class="args">{{ otherArgs }}</pre>

      <pre v-if="patch" class="diff"><span v-for="(l, i) in patchLines" :key="i" :class="l.c">{{ l.t }}
</span></pre>
      <pre v-else-if="preview && status !== 'error' && status !== 'skipped'" class="diff"><span v-for="(l, i) in preview" :key="i" :class="l.c">{{ l.t }}
</span></pre>
      <pre v-else-if="writeContent" class="out"><code v-html="highlight(writeContent, ext)" /></pre>

      <template v-if="outputText && !(patch && status === 'done')">
        <pre class="out" :class="{ err: status === 'error' }">{{ shownOutput }}</pre>
        <button v-if="clipped" class="more" type="button" @click="showAll = true">{{ tr('显示全部') }} {{ lines.length }} {{ tr('行') }}</button>
      </template>
      <img v-for="(im, i) in images" :key="i" class="shot" :src="`data:${im.mimeType};base64,${im.data}`" alt="" />
      <div v-if="status === 'skipped'" class="note">{{ tr('未执行') }}</div>
    </div>
  </div>
</template>

<style scoped>
.tool {
  border: 1px solid var(--line);
  border-radius: var(--radius);
  background: var(--bg-elev);
  margin: 6px 0;
  overflow: hidden;
}
.head {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  height: 34px;
  padding: 0 10px;
  text-align: left;
  font-size: 12.5px;
}
.head:hover {
  background: var(--bg-hover);
}
.ico {
  color: var(--fg-3);
  display: grid;
}
.name {
  font-weight: 600;
  color: var(--fg-2);
  flex: none;
}
.sum {
  flex: 1;
  min-width: 0;
  font-family: var(--mono);
  font-size: 12px;
  color: var(--fg-2);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.meta {
  color: var(--fg-3);
  font-size: 11.5px;
  flex: none;
}
.state {
  display: grid;
  place-items: center;
  width: 16px;
  flex: none;
}
.done .state {
  color: var(--ok);
}
.error .state {
  color: var(--err);
}
.chev {
  color: var(--fg-3);
  transition: transform 0.15s;
  flex: none;
}
.open .chev {
  transform: rotate(90deg);
}
.spinner {
  width: 12px;
  height: 12px;
  border: 1.6px solid var(--line-strong);
  border-top-color: var(--accent);
  border-radius: 50%;
  animation: spin 0.8s linear infinite;
}
.body {
  border-top: 1px solid var(--line);
  max-height: 520px;
  overflow: auto;
}
.body pre {
  font-size: var(--output-code-size, 12px);
  white-space: pre-wrap;
  word-break: break-word;
}
.body pre + pre {
  border-top: 1px solid var(--line);
}
.cmd {
  background: var(--code-bg);
}
.args {
  color: var(--fg-2);
}
.out.err {
  color: var(--err);
}
.diff {
  padding: 8px 0;
}
.diff span {
  display: block;
  padding: 0 14px;
}
.diff .add {
  background: var(--add-bg);
}
.diff .del {
  background: var(--del-bg);
}
.diff .hunk {
  color: var(--fg-3);
}
.diff .meta {
  color: var(--fg-3);
  font-weight: 600;
}
.more {
  display: block;
  width: 100%;
  padding: 6px;
  font-size: 12px;
  color: var(--accent);
  border-top: 1px solid var(--line);
}
.more:hover {
  background: var(--bg-hover);
}
.shot {
  display: block;
  max-width: 100%;
  padding: 10px 14px;
}
.note {
  padding: 8px 14px;
  font-size: 12px;
  color: var(--fg-3);
}
</style>
