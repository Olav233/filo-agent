<script setup>
import { tr } from "../lib/i18n.js";
import { computed } from "vue";
import { preferences } from "../lib/preferences.js";
import { keepTool } from "../lib/steps.js";
import ToolCard from "./ToolCard.vue";
import RequirementProgress from "./RequirementProgress.vue";
import MessageActions from "./MessageActions.vue";
import { renderMarkdown } from "../lib/markdown.js";
import { openPath } from "@tauri-apps/plugin-opener";
import Icon from "./Icon.vue";
import { isChat, latestRequirementCard, makeItReal, state, toast, toolResults } from "../lib/store.js";
import { dispatch } from "../lib/dispatch.js";
import { absolutePath, fileKind, splitAttachments } from "../lib/attachments.js";
import { splitPins, splitSkillBlock } from "../../src-tauri/desktop/pins.js";
import { core, coreDesktop, coreProjectReport, coreToast } from "../lib/coreDesktop.js";

// fold: "steps" hides thinking and tool calls (a finished turn's answer), "all" also hides the
// notes between them (lib/steps.js); hub cards and errors always show.
const props = defineProps({ msg: Object, finding: Boolean, showActions: Boolean, settled: Boolean, readonly: Boolean, retryable: Boolean, locked: Boolean, chat: Boolean, fold: { type: String, default: "" }, cwd: { type: String, default: "" } });
defineEmits(["fork", "edit", "retry", "real"]);

const blocks = computed(() => typeof props.msg.content === "string" ? [{ type: "text", text: props.msg.content }] : props.msg.content || []);
const messageText = computed(() => blocks.value.filter(b => b?.type === "text").map(b => b.text).join("\n"));

const userImages = computed(() => blocks.value.filter(b => b?.type === "image"));
// Files attached from the composer travel as trailing @path lines; show them as tiles.
const userParts = computed(() => props.msg.role === "user" ? splitAttachments(messageText.value) : { body: messageText.value, paths: [] });
// Skills and MCP servers named for a project lead: leading /skill: and /mcp: tokens (hub), or the
// skill text pi expanded from such a token (the lead's own session). Show them as chips.
const userNamed = computed(() => {
  if (props.msg.role !== "user") return { body: userParts.value.body, items: [] };
  const expanded = splitSkillBlock(userParts.value.body);
  const { body, skills, mcp } = splitPins(expanded.body);
  const items = [
    ...(expanded.skill ? [{ kind: "skill", name: expanded.skill.name, path: expanded.skill.path }] : []),
    ...skills.map(name => ({ kind: "skill", name })), ...mcp.map(name => ({ kind: "mcp", name })),
  ];
  return { body, items };
});
const userText = computed(() => userNamed.value.body);
const userFiles = computed(() => userParts.value.paths.map(p => ({ path: p, ...fileKind(p, p.endsWith("/")) })));
const cwd = computed(() => props.cwd || state.preview?.cwd || state.cwd);
function openFile(path) {
  openPath(absolutePath(path, cwd.value)).catch(e => (coreDesktop ? coreToast : toast)(tr('无法打开：{0}', e?.message || e), "error"));
}

const userMath = computed(() => {
  if (props.msg.role !== "user" || !/[\\$]/.test(userText.value)) return "";
  const html = renderMarkdown(userText.value, true);
  return html.includes("<math ") ? html : "";
});
const answer = computed(() => messageText.value || (props.msg.stopReason === "error" ? props.msg.errorMessage : ""));
// Reports the app sends to the hub when a project lead finishes (see lib/dispatch.js).
// A confirmed hub card (requirement or new project) becomes the requirement's progress card.
// A follow-up the user confirmed (追加到需求) gets one too, so its progress shows where it was sent.
function dispatched(call) {
  if (!["propose_requirement", "propose_new_project", "follow_up_requirement"].includes(call.name)) return null;
  let reply = null;
  try { reply = JSON.parse(toolResults.value[call.id]?.details?.reply || "null"); } catch {}
  if (call.name === "follow_up_requirement") return reply?.id && reply.action === "sent" ? { ...reply, requirement: call.arguments?.message || "", follow: true } : null;
  return reply?.id && ["start","create","failed"].includes(reply.action) ? reply : null;
}
// Paths in a report are relative to that requirement's project (see FileRefs.vue).
// The report core records in this hub thread as a user item (coreDesktop.js) names its own
// requirement: linked to this hub, or to the hub a follow-up came from, it says which project the
// relative paths belong to. A report whose requirement is not known here stays the user's text.
const coreReport = computed(() => {
  if (!coreDesktop || props.msg.role !== "user") return null;
  const found = coreProjectReport(userText.value);
  if (!found) return null;
  const requirement = core.requirements.find(entry => String(entry.id) === found.id);
  if (!requirement) return null;
  const here = String(core.selectedId);
  const linked = String(requirement.hubThreadId) === here ||
    (Array.isArray(requirement.followUps) ? requirement.followUps : []).some(follow => String(follow.hubThreadId) === here);
  return linked ? { body: found.body, base: requirement.project?.cwd || null } : null;
});
const reportBase = computed(() => coreReport.value?.base
  ?? dispatch.requirements[/^\[项目回报\] ?需求 ([a-z0-9]+)/.exec(userText.value || "")?.[1]]?.project?.path
  ?? null);
// The requirement id in it is for the hub model; the reader sees the title.
const report = computed(() => coreReport.value?.body
  ?? (props.msg.role === "user" && /^\[项目回报\]/.test(userText.value || "")
    ? userText.value.replace(/^\[项目回报\] ?/gm, "").replace(/^需求 [a-z0-9]+(?=「)/gm, tr('需求')) : ""));
</script>

<template>
  <div v-if="report" class="report selectable" role="note" :aria-label="tr('项目回报')" :data-base="reportBase">
    <div class="report-head"><Icon name="hub" :size="13"/>{{ tr('项目回报') }}</div>
    <div class="md" v-html="renderMarkdown(report)" />
  </div>

  <div v-else-if="msg.role === 'user'" class="user">
    <div v-if="userImages.length || userMath || userText" class="bubble selectable">
      <div v-if="userImages.length" class="imgs">
        <img v-for="(im, i) in userImages" :key="i" :src="`data:${im.mimeType};base64,${im.data}`" alt="" />
      </div>
      <div v-if="userMath" class="md" v-html="userMath" />
      <div v-else-if="userText" class="text">{{ userText }}</div>
    </div>
    <div v-if="userNamed.items.length" class="sent-pins">
      <span v-for="p in userNamed.items" :key="p.kind + p.name" class="sent-pin" :class="p.kind" :title="p.path || ''">
        <Icon :name="p.kind === 'skill' ? 'tool' : 'hub'" :size="12"/>{{ p.kind === 'skill' ? tr('技能') : 'MCP' }} · {{ p.name }}
      </span>
    </div>
    <div v-if="userFiles.length" class="sent-files">
      <button v-for="(f, i) in userFiles" :key="i + f.path" class="sent-file" type="button" :title="tr('打开 ') + f.path" @click="openFile(f.path)">
        <span class="ficon" :style="{ '--c': f.color }" aria-hidden="true"><Icon :name="f.dir ? 'folder' : 'file'" :size="15"/><b v-if="f.ext">{{ f.ext }}</b></span>
        <span class="fmeta"><span>{{ f.name }}</span><small>{{ f.label }}</small></span>
      </button>
    </div>
    <MessageActions v-if="messageText || userImages.length" question :text="messageText" :images="userImages" :edit="!readonly" :locked="locked" @edit="$emit('edit', msg)" />
  </div>

  <div v-else-if="msg.role === 'assistant'" class="assistant">
    <template v-for="(b, i) in blocks" :key="i">
      <details v-if="b?.type === 'thinking' && b.thinking && (!fold || finding)" class="thinking"
        :hidden="!!fold" :open="['thinking', 'detailed'].includes(preferences.transcript)">
        <summary>{{ tr('思考') }}</summary>
        <div class="md selectable" v-html="renderMarkdown(b.thinking)" />
      </details>
      <div v-else-if="b?.type === 'text' && b.text && (fold !== 'all' || finding)" :hidden="fold === 'all'" class="md selectable" v-html="renderMarkdown(b.text)" />
      <template v-else-if="fold && b?.type === 'toolCall' && !keepTool(b, b.coreResult || toolResults[b.id], preferences.transcript === 'compact')" />
      <RequirementProgress v-else-if="b && b.type === 'toolCall' && dispatched(b)" :id="dispatched(b).id" :project="dispatched(b).project" :requirement="dispatched(b).requirement" :follow="!!dispatched(b).follow" :compact="latestRequirementCard[dispatched(b).id] !== undefined && latestRequirementCard[dispatched(b).id] !== b.id" />
      <ToolCard v-else-if="b && b.type === 'toolCall'" :call="b" :settled="settled" :core-result="b.coreResult" />
    </template>
    <div v-if="msg.stopReason === 'error'" class="error selectable">{{ msg.errorMessage || tr('请求失败') }}</div>
    <div v-else-if="msg.stopReason === 'aborted'" class="aborted">{{ tr('已中止') }}</div>
    <div v-else-if="msg.stopReason === 'length'" class="aborted">{{ tr('输出达到长度上限') }}</div>
    <slot />
    <!-- A failed answer with nothing to show still keeps its retry. -->
    <MessageActions v-if="showActions && fold !== 'all' && (answer || retryable)" :text="answer" :branch="!readonly && !!answer" :retry="retryable" :locked="locked"
      :real="(coreDesktop ? chat : isChat) && !readonly && msg.stopReason !== 'error'" @fork="$emit('fork', msg)" @retry="$emit('retry', msg)" @real="coreDesktop ? $emit('real', msg) : makeItReal(msg)" />
  </div>

  <div v-else-if="msg.role === 'bashExecution'" class="assistant">
    <div class="shell selectable">
      <div class="cmdline">$ {{ msg.command }}<span v-if="msg.excludeFromContext" class="excluded">{{ tr('未加入上下文') }}</span><span v-if="msg.exitCode" class="excluded">{{ tr('退出码') }} {{ msg.exitCode }}</span></div>
      <pre>{{ msg.output }}</pre>
    </div>
  </div>

  <div v-else-if="msg.role === 'compactionSummary'" class="divider">{{ tr('上下文已压缩') }}</div>
  <div v-else-if="msg.role === 'branchSummary'" class="divider">{{ tr('分支摘要') }}</div>
  <div v-else-if="msg.role === 'custom' && msg.display" class="notice selectable">{{ messageText }}</div>
</template>

<style scoped>
.report { margin:4px 0 16px;padding:10px 14px;border:1px solid var(--line);border-left:3px solid var(--accent);border-radius:10px;background:var(--bg-soft, var(--bg-elev));font-size:13px; }
.report-head { display:flex;align-items:center;gap:6px;margin-bottom:4px;color:var(--fg-2);font-size:12px;font-weight:600; }
.sent-pins { display:flex;flex-wrap:wrap;justify-content:flex-end;gap:6px;max-width:85%;margin-top:6px; }
.sent-pin { display:inline-flex;align-items:center;gap:5px;padding:3px 9px;border-radius:99px;font-size:12px;color:var(--accent);background:color-mix(in srgb, var(--accent) 12%, transparent); }
.sent-pin.mcp { color:var(--fg-2);background:var(--bg-soft); }
.sent-files { display:flex;flex-wrap:wrap;justify-content:flex-end;gap:6px;max-width:85%;margin-top:6px; }
.sent-file { display:flex;align-items:center;gap:8px;max-width:220px;padding:6px 12px 6px 7px;border:1px solid var(--line);border-radius:10px;background:var(--bg-elev);text-align:left; }
.sent-file:hover { background:var(--bg-hover); }
.sent-file .ficon { position:relative;flex:none;display:grid;place-items:center;width:30px;height:32px;border-radius:7px;background:color-mix(in srgb, var(--c) 14%, var(--bg-elev));color:var(--c); }
.sent-file .ficon b { position:absolute;bottom:-3px;right:-5px;padding:0 3px;border-radius:4px;background:var(--c);color:#fff;font:700 8px/12px var(--sans);max-width:30px;overflow:hidden; }
.sent-file .fmeta { display:grid;min-width:0;line-height:1.3; }
.sent-file .fmeta span { font-size:12.5px;font-weight:550;overflow:hidden;text-overflow:ellipsis;white-space:nowrap; }
.sent-file .fmeta small { font-size:11px;color:var(--fg-3); }
.excluded { margin-left: 10px; font-size: 11px; color: var(--fg-3); font-family: var(--sans); }
.user {
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  margin: 22px 0 14px;
}
.bubble {
  max-width: 82%;
  padding: 9px 14px;
  border-radius: 16px;
  background: var(--bg-soft);
}
.text {
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.imgs {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin: 2px 0 6px;
}
.imgs img {
  max-height: 160px;
  max-width: 240px;
  border-radius: 8px;
}
.assistant {
  margin: 8px 0;
}
.assistant > .md {
  margin: 6px 0 10px;
}
.thinking {
  margin: 6px 0;
  color: var(--fg-3);
  font-size: 13px;
}
.thinking summary {
  cursor: default;
  width: fit-content;
  list-style: none;
  padding: 2px 0;
  font-size: 12.5px;
}
.thinking summary::before {
  content: "▸ ";
}
.thinking[open] summary::before {
  content: "▾ ";
}
.thinking .md {
  padding: 4px 0 4px 12px;
  border-left: 2px solid var(--line);
}
.error {
  margin: 8px 0;
  padding: 9px 12px;
  border-radius: var(--radius);
  background: var(--err-bg);
  color: var(--err);
  font-size: 13px;
  white-space: pre-wrap;
}
.aborted {
  font-size: 12px;
  color: var(--fg-3);
  margin: 4px 0;
}
.shell {
  border: 1px solid var(--line);
  border-radius: var(--radius);
  background: var(--code-bg);
  overflow: hidden;
}
.cmdline {
  padding: 7px 14px;
  font: 12px var(--mono);
  color: var(--fg-2);
  border-bottom: 1px solid var(--line);
}
.shell pre {
  max-height: 360px;
  white-space: pre-wrap;
  font-size: var(--output-code-size, 12px);
}
.divider {
  display: flex;
  align-items: center;
  gap: 12px;
  margin: 20px 0;
  font-size: 12px;
  color: var(--fg-3);
}
.divider::before,
.divider::after {
  content: "";
  flex: 1;
  border-top: 1px solid var(--line);
}
.notice {
  margin: 8px 0;
  font-size: 13px;
  color: var(--fg-2);
  white-space: pre-wrap;
}
</style>
