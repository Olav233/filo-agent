<script setup>
import { tr } from "../lib/i18n.js";
import { computed } from "vue";
import { preferences } from "../lib/preferences.js";
import { keepTool } from "../lib/steps.js";
import ThinkingBlock from "./ThinkingBlock.vue";
import ToolCard from "./ToolCard.vue";
import CliTool from "./CliTool.vue";
import RoundProgress from "./RoundProgress.vue";
import WorkSplit from "./WorkSplit.vue";
import MessageActions from "./MessageActions.vue";
import ChangeSummary from "./ChangeSummary.vue";
import { renderMarkdown } from "../lib/markdown.js";
import { openFile as previewFile, openImage, openOutside } from "../lib/preview.js";
import { ideaAnswer, isIdeaHandoff } from "../lib/makeReal.js";
import Icon from "./Icon.vue";
import { absolutePath, fileKind, splitAttachments } from "../lib/attachments.js";
import { splitPins, splitSkillBlock } from "../lib/pins.js";
import {
  core, coreActiveRequirements, coreCliAgent, coreOpenRelatedThread, coreFileChanges, coreProjectReport, coreRetryRequirement,
  coreToggleSuggestion,
} from "../lib/coreDesktop.js";
import { coreReportReply, reportPage, splitNextSteps } from "../lib/threadNav.js";
import { planPosition, planStates, retryableRound } from "../lib/coreActivity.js";

// fold: "steps" hides thinking and tool calls (a finished turn's answer), "all" also hides the
// notes between them (lib/steps.js); hub cards and errors always show.
const props = defineProps({ msg: Object, located: Boolean, finding: Boolean, showActions: Boolean, settled: Boolean, readonly: Boolean, retryable: Boolean, locked: Boolean, actable: Boolean, fold: { type: String, default: "" }, cwd: { type: String, default: "" } });
const emit = defineEmits(["fork", "edit", "retry", "real", "quote"]);

const blocks = computed(() => typeof props.msg.content === "string" ? [{ type: "text", text: props.msg.content }] : props.msg.content || []);
const rawText = computed(() => blocks.value.filter(b => b?.type === "text").map(b => b.text).join("\n"));
// A reply core has filed here: its quote is shown above the words the user typed.
const reportReply = computed(() => props.msg.role === "user" ? coreReportReply(rawText.value) : null);
// It was handed to a round already running, whose card has since moved on to a later message.
const joined = computed(() => {
  const row = reportReply.value && core.requirements.find(row => String(row.id) === reportReply.value.id);
  return !!row?.joinedItemIds?.includes(props.msg.itemId) &&
    ![row, ...(row.followUps ?? [])].some(round => round.anchorItemId === props.msg.itemId);
});
// 动手 on an answer in this conversation: the words for the model stay out, the answer is quoted.
const idea = computed(() => isIdeaHandoff(props.msg) ? ideaAnswer(rawText.value) : "");
const messageText = computed(() => idea.value ? tr('动手') : reportReply.value?.body ?? rawText.value);

const userImages = computed(() => blocks.value.filter(b => b?.type === "image"));
// Files attached from the composer travel as trailing @path lines; show them as tiles.
const userParts = computed(() => props.msg.role === "user" ? splitAttachments(messageText.value) : { body: messageText.value, paths: [] });
// Skills and MCP servers named for a project lead: leading /skill: and /mcp: tokens (hub), or the
// skill text it was expanded to from such a token (the lead's own session). Show them as chips.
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
const cwd = computed(() => props.cwd || "");
function openFile(path) {
  previewFile(absolutePath(path, cwd.value), { dir: path.endsWith("/") });
}

const userMath = computed(() => {
  if (props.msg.role !== "user" || !/[\\$]/.test(userText.value)) return "";
  const html = renderMarkdown(userText.value, true);
  return html.includes("<math ") ? html : "";
});
const answer = computed(() => messageText.value || (props.msg.stopReason === "error" ? props.msg.errorMessage : ""));
// Paths in a report are relative to that requirement's project (see FileRefs.vue).
// The report core records in this hub thread as a user item (coreDesktop.js) names its own
// requirement: linked to this hub, or to the hub a follow-up came from, it says which project the
// relative paths belong to. A report whose requirement is not known here stays the user's text.
const coreReport = computed(() => {
  if (props.msg.role !== "user") return null;
  const found = coreProjectReport(userText.value);
  if (!found) return null;
  const requirement = core.requirements.find(entry => String(entry.id) === found.id);
  if (!requirement) return null;
  const here = String(core.selectedId);
  const linked = String(requirement.hubThreadId) === here ||
    (Array.isArray(requirement.followUps) ? requirement.followUps : []).some(follow => String(follow.hubThreadId) === here);
  return linked ? { body: found.body, base: requirement.project?.cwd || null, requirement } : null;
});
const reportBase = computed(() => coreReport.value?.base ?? null);
// The requirement id in it is for the hub model; the reader sees the title.
const report = computed(() => coreReport.value?.body
  ?? (props.msg.role === "user" && /^\[项目回报\]/.test(userText.value || "")
    ? userText.value.replace(/^\[项目回报\] ?/gm, "").replace(/^需求 [a-z0-9]+(?=「)/gm, tr('需求')) : ""));
// A core report reads like a reply: its first line (project · title) becomes the label, and the
// changed-file list older reports carried is left to the requirement's card.
const reportParts = computed(() => {
  const text = report.value;
  if (!text || !coreReport.value) return { label: "", body: text };
  const [first, ...rest] = text.split(/\r?\n/);
  const body = rest.join("\n").replace(/\n*本次修改的文件（\d+ 个）：\n(?:- .*(?:\n|$))*/, "\n").trim();
  // The question itself stands right above its answer, so only the project is named.
  return { label: reportRound.value?.answer ? coreReport.value.requirement.project?.name || first.trim() : first.trim(), body };
});
// The round this report answers: the requirement's first, or one of its follow-ups.
const reportRound = computed(() => {
  const requirement = coreReport.value?.requirement, { itemId, round } = props.msg;
  if (!requirement || !itemId && !round) return null;
  const followUps = Array.isArray(requirement.followUps) ? requirement.followUps : [];
  const follow = followUps.find(entry => round ? round.endsWith(":follow:" + entry?.id) : entry?.reportItemId === itemId);
  if (!follow && (round ? !round.endsWith(":initial") : requirement.initialResult?.reportItemId !== itemId)) return null;
  const changes = follow ? follow.changedFiles : requirement.initialChanges ?? (followUps.length ? null : requirement.changedFiles);
  return { requirement, followUps, entry: follow ?? requirement.initialResult ?? requirement, changes: coreFileChanges(changes) ?? [],
    leadModel: follow ? follow.leadModel : requirement.initialLeadModel, answer: !!(follow ? follow.answer : requirement.initialAnswer) };
});
// The card of a round that is still running (lib/rounds.js).
const progress = computed(() => props.msg.round && !report.value ? coreActiveRequirements.value.find(card => card.cardKey === props.msg.round) : null);
const roundWorkers = computed(() => {
  const { requirement, followUps, entry } = reportRound.value;
  const followUpId = followUps.includes(entry) ? entry.id : undefined;
  return (requirement.workers || []).filter(worker => worker.followUpId === followUpId);
});
const outcome = computed(() => ({ failed: tr('失败'), stopped: tr('已停止'), interrupted: tr('已中断') })[reportRound.value?.entry.status]);
// Where a round that did not finish got to, which helps to decide on another try.
const stoppedAt = computed(() => {
  const round = reportRound.value;
  if (!outcome.value) return "";
  const steps = planStates({ status: round.entry.status, plan: round.followUps.includes(round.entry) ? round.entry.plan : round.requirement.plan });
  const at = planPosition(steps);
  return at < 0 ? "" : tr('停在第 {0}/{1} 步：{2}', at + 1, steps.length, steps[at].label);
});
const resultPage = computed(() => reportPage(reportRound.value?.changes));
const retryable = computed(() => !!reportRound.value && retryableRound(reportRound.value.requirement, reportRound.value.entry));
const fileName = path => path.split(/[/\\]/).pop();
// The steps it suggests. One stays adopted unless the round it started was cut short.
const suggestions = computed(() => {
  const round = reportRound.value, itemId = props.msg.itemId;
  // Core reads both from the filed report, which a busy hub takes a little later.
  return (itemId && round?.entry.nextSteps || []).map((step, index) => ({ ...step, index,
    delayed: core.delayedSuggestions.has(itemId + ":" + index),
    pending: core.pendingSuggestions.has(itemId + ":" + index),
    adopted: round.followUps.some(entry => entry.source?.itemId === itemId && entry.source.suggestion === index &&
      !["failed", "stopped", "interrupted"].includes(entry.status)) }));
});
// The list is shown once, as buttons with their reasons. A read-only view keeps the plain report.
const reportView = computed(() => splitNextSteps(reportParts.value.body, props.readonly ? 0 : suggestions.value.length));
// The second click of a double click must not take the first one back.
function pickSuggestion(event, step) {
  if (event.detail < 2) coreToggleSuggestion(props.msg.threadId, props.msg.itemId, step.index);
}
function quoteReport() {
  core.quotes.set(props.msg.threadId, { itemId: props.msg.itemId, label: reportParts.value.label });
  emit("quote");
}
// The label opens the project conversation (its lead) the report came from.
function openReportSource() {
  const requirement = coreReport.value?.requirement;
  if (requirement?.leadThreadId) coreOpenRelatedThread(requirement.leadThreadId, "lead", tr('主控 · {0}', requirement.title), requirement.id);
}
</script>

<template>
  <div v-if="report" class="report selectable" :class="{ located, answer: reportRound?.answer }" role="note" :aria-label="reportRound?.answer ? tr('回答') : tr('项目回报')" :data-base="reportBase">
    <div class="report-head"><Icon name="hub" :size="13"/><span v-if="outcome || !reportRound?.answer" :class="{ bad: outcome }">{{ outcome || tr('项目回报') }}</span><template v-if="reportParts.label"><span v-if="outcome || !reportRound?.answer" aria-hidden="true">·</span><button v-if="coreReport?.requirement?.leadThreadId" class="report-source link" type="button" :title="tr('打开项目会话')" @click="openReportSource">{{ reportParts.label }}</button><span v-else class="report-source">{{ reportParts.label }}</span></template>
      <span v-if="reportRound?.changes.length" class="report-open">
        <button v-if="resultPage" type="button" :title="resultPage.path" @click="openOutside(resultPage.path)"><Icon name="globe" :size="13"/>{{ tr('打开 ') }}{{ fileName(resultPage.path) }}</button>
        <button v-if="reportBase" type="button" :title="reportBase" @click="openOutside(reportBase)"><Icon name="folder" :size="13"/>{{ tr('打开文件夹') }}</button>
      </span></div>
    <div class="md" v-html="renderMarkdown(reportView.body)" />
    <p v-if="stoppedAt" class="stopped-at">{{ stoppedAt }}</p>
    <WorkSplit v-if="reportRound" class="work-split" :workers="roundWorkers" :lead-model="reportRound.leadModel" :requirement-id="reportRound.requirement.id" @lead="openReportSource" />
    <ChangeSummary v-if="reportRound?.changes.length" collapsed :files="reportRound.changes" :cwd="reportBase" />
    <section v-if="suggestions.length && !readonly" class="next" :aria-label="tr('下一步建议')">
      <h4>{{ tr('下一步建议') }}</h4>
      <ul>
        <li v-for="step in suggestions" :key="step.index">
          <button type="button" class="suggestion" :class="{ adopted: step.adopted, delayed: step.delayed }" :title="reportView.steps.length ? undefined : step.text"
            :disabled="step.adopted || step.pending" @click="pickSuggestion($event, step)">
            <Icon v-if="step.adopted" name="check" :size="12"/><span>{{ step.title }}</span><span v-if="step.adopted" class="sr">{{ tr('已采纳') }}</span>
            <b v-if="step.delayed">{{ tr('撤销') }}</b>
          </button>
          <div v-if="reportView.steps[step.index]" class="reason md" v-html="renderMarkdown(reportView.steps[step.index])" />
        </li>
      </ul>
    </section>
    <div v-if="coreReport && !readonly" class="report-actions">
      <button v-if="retryable" type="button" :disabled="core.pendingRequirementRetries.has(String(coreReport.requirement.id))" @click="coreRetryRequirement(coreReport.requirement.id)"><Icon name="refresh" :size="13"/>{{ tr('重试') }}</button>
      <button v-if="msg.itemId" type="button" class="quote" @click="quoteReport"><Icon name="reply" :size="13"/>{{ tr('引用') }}</button>
    </div>
  </div>

  <RoundProgress v-else-if="progress" :card="progress" :readonly="readonly" :class="{ located }" @quote="$emit('quote')" />

  <div v-else-if="msg.role === 'user' && !msg.round" class="user" :class="{ cli: coreCliAgent }">
    <div v-if="userImages.length || userMath || userText" class="bubble selectable">
      <div v-if="reportReply" class="quoted" :title="reportReply.quote"><Icon name="reply" :size="12"/><span>{{ reportReply.label }}</span></div>
      <div v-if="idea" class="quoted"><Icon name="reply" :size="12"/><span>{{ idea }}</span></div>
      <div v-if="userImages.length" class="imgs">
        <button v-for="(im, i) in userImages" :key="i" type="button" :aria-label="tr('放大图片')" @click="openImage(im)"><img :src="`data:${im.mimeType};base64,${im.data}`" alt="" /></button>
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
    <div v-if="joined" class="joined">{{ tr('已转给进行中的任务') }}</div>
    <MessageActions v-if="!idea && (messageText || userImages.length)" question :text="messageText" :images="userImages" :edit="!readonly && !reportReply" :locked="locked" @edit="$emit('edit', msg)" />
  </div>

  <div v-else-if="msg.role === 'assistant'" class="assistant" :class="{ cli: coreCliAgent }">
    <template v-for="(b, i) in blocks" :key="i">
      <ThinkingBlock v-if="b?.type === 'thinking' && b.thinking && (!fold || finding)"
        :hidden="!!fold" :text="b.thinking" :finding="finding"
        :streaming="!settled && (!msg.stopReason || msg.stopReason === 'pending')" />
      <div v-else-if="b?.type === 'text' && b.text && (fold !== 'all' || finding)" :hidden="fold === 'all'" class="md selectable" v-html="renderMarkdown(b.text)" />
      <template v-else-if="fold && b?.type === 'toolCall' && !keepTool(b, b.coreResult, preferences.transcript === 'compact')" />
      <CliTool v-else-if="b?.type === 'toolCall' && coreCliAgent" :call="b" :settled="settled" :core-result="b.coreResult" :cwd="cwd" />
      <ToolCard v-else-if="b && b.type === 'toolCall'" :call="b" :settled="settled" :core-result="b.coreResult" />
    </template>
    <div v-if="msg.stopReason === 'error'" class="error selectable">{{ msg.errorMessage || tr('请求失败') }}</div>
    <div v-else-if="msg.stopReason === 'aborted'" class="aborted">{{ tr('已中止') }}</div>
    <div v-else-if="msg.stopReason === 'length'" class="aborted">{{ tr('输出达到长度上限') }}</div>
    <slot />
    <!-- A failed answer with nothing to show still keeps its retry. -->
    <MessageActions v-if="showActions && fold !== 'all' && (answer || retryable)" :text="answer" :branch="!readonly && !!answer" :retry="retryable" :locked="locked"
      :real="actable && !readonly && msg.stopReason !== 'error'" @fork="$emit('fork', msg)" @retry="$emit('retry', msg)" @real="$emit('real', msg)" />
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
/* A project report is the hub's reply now (the hub model no longer restates it), so it reads like one. */
.report { margin:16px 0 8px;padding:13px 16px 14px;border:1px solid var(--line);border-radius:13px;
  background:var(--bg-elev);box-shadow:0 1px 2px rgb(0 0 0 / 4%),0 3px 10px rgb(0 0 0 / 3%);
  transition:border-color .25s, background-color .25s; }
.report.located { border-color:color-mix(in srgb,var(--accent) 55%,var(--line));
  background:color-mix(in srgb,var(--accent) 5%,var(--bg-elev)); }
/* The answer to a question reads like any other reply. */
.report.answer { padding:0;border-color:transparent;background:none;box-shadow:none; }
.report.answer.located { background:color-mix(in srgb,var(--accent) 5%,transparent); }
.report-head { display:flex;align-items:center;gap:6px;color:var(--fg-3);font-size:12px; }
.report-head > span { flex:none; }
.stopped-at { margin:6px 0 0;color:var(--fg-2);font-size:12.5px; }
.report-head .bad { color:var(--err); }
.joined { margin-top:5px;color:var(--fg-3);font-size:12px; }
.report-source { overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0; }
.report-source.link { padding:0;color:var(--fg-2);font:inherit;text-align:left;text-decoration:underline;text-decoration-color:color-mix(in srgb, currentColor 35%, transparent);text-underline-offset:3px; }
.report-source.link:hover { color:var(--accent);text-decoration-color:currentColor; }
.report > .md { margin-top:8px; }
.report-head .report-source { flex:0 1 auto; }
.report-open { display:flex;gap:6px;margin-left:auto; }
.report-actions { display:flex;flex-wrap:wrap;justify-content:flex-end;gap:6px;margin-top:12px; }
:is(.report-actions, .report-open, .next) button { display:inline-flex;align-items:center;gap:5px;max-width:100%;min-height:27px;padding:3px 10px;border:1px solid var(--line);border-radius:8px;color:var(--fg-2);font-size:12px;white-space:nowrap; }
.next button span { overflow:hidden;text-overflow:ellipsis; }
:is(.report-actions, .report-open, .next) button:is(:not(:disabled):hover, :focus-visible) { background:var(--bg-hover);color:var(--fg); }
.report-actions button:disabled, .next button:disabled { opacity:.55; }
.next { margin-top:14px; }
.next h4 { margin:0 0 6px;font-size:13px;font-weight:600; }
.next ul { display:grid;gap:8px;margin:0;padding:0;list-style:none; }
.next li { display:flex;flex-wrap:wrap;align-items:baseline;gap:4px 10px; }
.next .reason { flex:1 1 240px;min-width:0;color:var(--fg-2);font-size:12.5px; }
.next .reason :deep(p) { margin:0; }
.next .suggestion { position:relative;overflow:hidden;border-color:color-mix(in srgb,var(--accent) 35%,var(--line));color:var(--accent); }
.work-split { margin:10px 0; }
.next .suggestion.adopted { opacity:1;border-color:var(--line);color:var(--fg-3); }
/* Fills up until it is sent; clicking before that takes it back. */
.next .suggestion.delayed::before { content:"";position:absolute;inset:0;background:color-mix(in srgb,var(--accent) 14%,transparent);transform-origin:left;animation:fill 5s linear both; }
.next .suggestion b { position:relative;font-weight:600;text-decoration:underline;text-underline-offset:2px; }
@keyframes fill { from { transform:scaleX(0); } }
.sr { position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%); }
.quoted { display:flex;align-items:center;gap:5px;margin-bottom:4px;color:var(--fg-3);font-size:12px; }
.quoted span { overflow:hidden;text-overflow:ellipsis;white-space:nowrap; }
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
.imgs button { display:block;cursor:zoom-in; }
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
/* As a terminal has it: a prompt mark before what was asked, a dot before what was said. */
.user.cli { align-items:stretch; margin:18px 0; }
.user.cli .bubble { position:relative; max-width:none; padding:8px 12px 8px calc(12px + 2ch); border-radius:4px; }
.user.cli .bubble::before { content:"›"; position:absolute; left:12px; font-weight:700; }
.user.cli :is(.sent-pins, .sent-files) { justify-content:flex-start; max-width:none; }
.assistant.cli { margin:10px 0; }
.assistant.cli > .md { position:relative; margin:10px 0; padding-left:2ch; }
.assistant.cli > .md::before { content:"•"; position:absolute; left:0; top:0; color:var(--fg-3); }
.assistant.cli > .error { padding:0; background:none; font-size:inherit; }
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
