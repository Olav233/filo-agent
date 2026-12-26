<script setup>
import { tr } from "../lib/i18n.js";
import { computed, ref, watch } from "vue";
import { preferences } from "../lib/preferences.js";
import { keepTool } from "../lib/steps.js";
import ThinkingBlock from "./ThinkingBlock.vue";
import ToolCard from "./ToolCard.vue";
import CliTool from "./CliTool.vue";
import RoundMark from "./RoundMark.vue";
import RoundProgress from "./RoundProgress.vue";
import StepDots from "./StepDots.vue";
import WorkSplit from "./WorkSplit.vue";
import MessageActions from "./MessageActions.vue";
import ChangeSummary from "./ChangeSummary.vue";
import { renderMarkdown } from "../lib/markdown.js";
import { openFile as previewFile, openImage, openOutside, toggleThread } from "../lib/preview.js";
import { ideaAnswer, isIdeaHandoff } from "../lib/makeReal.js";
import Icon from "./Icon.vue";
import { absolutePath, fileKind, splitAttachments } from "../lib/attachments.js";
import { splitPins, splitSkillBlock } from "../lib/pins.js";
import {
  core, coreActiveRequirements, coreFileChanges, coreProjectReport, coreRetryRequirement,
  coreToggleSuggestion,
} from "../lib/coreDesktop.js";
import { coreReportReply, reportPage, splitNextSteps } from "../lib/threadNav.js";
import { elapsedLabel, planPosition, planStates, retryableRound } from "../lib/coreActivity.js";

// fold: "steps" hides thinking and tool calls (a finished turn's answer), "all" also hides the
// notes between them (lib/steps.js); hub cards and errors always show.
// cli: shown as a terminal shows it, for a worker another agent runs (lib/cliView.js).
// board: where this card stands among the ones right around it (lib/rounds.js).
const props = defineProps({ msg: Object, board: { type: String, default: "" }, located: Boolean, finding: Boolean, showActions: Boolean, settled: Boolean, readonly: Boolean, retryable: Boolean, locked: Boolean, actable: Boolean, cli: Boolean, fold: { type: String, default: "" }, cwd: { type: String, default: "" } });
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
  return { label: first.trim(), body };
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
const mark = computed(() => ({ failed: "failed", interrupted: "failed", stopped: "stopped" })[reportRound.value?.entry.status] ?? "done");
// The project and what was asked, apart so the project stands out.
const reportTitle = computed(() => {
  const { label } = reportParts.value, name = coreReport.value?.requirement.project?.name;
  return name && label.startsWith(name + " · ") ? { name, rest: label.slice(name.length + 3) } : { name: "", rest: label };
});
const took = computed(() => {
  const round = reportRound.value;
  if (!round) return "";
  const key = `${round.requirement.id}:${round.followUps.includes(round.entry) ? "follow:" + round.entry.id : "initial"}`;
  const card = coreActiveRequirements.value.find(entry => entry.cardKey === key);
  return card ? elapsedLabel(card.started, card.ended ?? NaN, 0, tr) : "";
});
// Where a round that did not finish got to, which helps to decide on another try.
const stoppedAt = computed(() => {
  const round = reportRound.value;
  if (!outcome.value) return null;
  const steps = planStates({ status: round.entry.status, plan: round.followUps.includes(round.entry) ? round.entry.plan : round.requirement.plan });
  const at = planPosition(steps);
  return at < 0 ? null : { steps, text: tr('停在：{0}', steps[at].label) };
});
// Its report just took the place of the running card, in front of the user.
const landed = ref(false);
watch(progress, (now, before) => { landed.value = !!before && !now; });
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
  if (requirement) toggleThread(requirement.leadThreadId, requirement.title, requirement.id, "lead");
}
</script>

<template>
  <div v-if="report" class="report selectable" :class="[board, { located, bad: mark === 'failed' }]" role="note" :aria-label="reportRound?.answer ? tr('回答') : tr('项目回报')" :data-base="reportBase">
    <div class="report-head">
      <RoundMark :state="mark" :landed="landed" />
      <button v-if="coreReport?.requirement?.leadThreadId" class="round-title" type="button" :title="`${reportParts.label}\n${tr('打开项目会话')}`" @click="openReportSource"><b v-if="reportTitle.name">{{ reportTitle.name }}</b>{{ reportTitle.rest }}</button>
      <span v-else class="round-title">{{ reportParts.label || tr('项目回报') }}</span>
      <!-- The mark already says that it failed. -->
      <span v-if="outcome && mark !== 'failed'" class="outcome">{{ outcome }}</span>
      <span v-if="took" class="took">{{ took }}</span>
      <span v-if="coreReport" class="acts">
        <button v-if="retryable && !readonly" class="round-btn strong" type="button" :disabled="core.pendingRequirementRetries.has(String(coreReport.requirement.id))" @click="coreRetryRequirement(coreReport.requirement.id)">{{ tr('重试') }}</button>
        <button v-if="msg.itemId && !readonly" class="icon-btn quote" type="button" :title="tr('引用')" :aria-label="tr('引用')" @click="quoteReport"><Icon name="reply" :size="15"/></button>
      </span>
    </div>
    <div class="report-body">
      <div class="md" v-html="renderMarkdown(reportView.body)" />
      <p v-if="stoppedAt" class="stopped-at"><StepDots :steps="stoppedAt.steps" />{{ stoppedAt.text }}</p>
      <div v-if="reportRound" class="facts">
        <WorkSplit :workers="roundWorkers" :lead-model="reportRound.leadModel" :requirement-id="reportRound.requirement.id" :lead-thread-id="reportRound.requirement.leadThreadId" @lead="openReportSource" />
        <ChangeSummary v-if="reportRound.changes.length" inline collapsed :files="reportRound.changes" :cwd="reportBase" />
        <!-- Next to the files it is one of, so the title keeps its line. -->
        <button v-if="resultPage" class="round-btn" type="button" :title="resultPage.path" @click="openOutside(resultPage.path)"><Icon name="globe" :size="13"/><span>{{ tr('打开 ') }}{{ fileName(resultPage.path) }}</span></button>
      </div>
      <section v-if="suggestions.length && !readonly" class="next" :aria-label="tr('下一步建议')">
        <ul>
          <li v-for="step in suggestions" :key="step.index">
            <button type="button" class="round-btn suggestion" :class="{ adopted: step.adopted, delayed: step.delayed }" :title="step.text"
              :disabled="step.adopted || step.pending" @click="pickSuggestion($event, step)">
              <Icon v-if="step.adopted" name="check" :size="12"/><span>{{ step.title }}</span><span v-if="step.adopted" class="sr">{{ tr('已采纳') }}</span>
              <b v-if="step.delayed">{{ tr('撤销') }}</b>
            </button>
          </li>
        </ul>
      </section>
    </div>
  </div>

  <RoundProgress v-else-if="progress" :card="progress" :readonly="readonly" :class="[board, { located }]" @quote="$emit('quote')" />

  <div v-else-if="msg.role === 'user' && !msg.round" class="user" :class="{ cli }">
    <div class="said">
      <div v-if="userImages.length || userMath || userText" class="bubble selectable">
        <div v-if="reportReply" class="quoted" :title="reportReply.quote"><Icon name="reply" :size="12"/><span>{{ reportReply.label }}</span></div>
        <div v-if="idea" class="quoted"><Icon name="reply" :size="12"/><span>{{ idea }}</span></div>
        <div v-if="userImages.length" class="imgs">
          <button v-for="(im, i) in userImages" :key="i" type="button" :aria-label="tr('放大图片')" @click="openImage(im)"><img :src="`data:${im.mimeType};base64,${im.data}`" alt="" /></button>
        </div>
        <div v-if="userMath" class="md" v-html="userMath" />
        <div v-else-if="userText" class="text">{{ userText }}</div>
      </div>
      <MessageActions v-if="!cli && !idea && (messageText || userImages.length)" question :text="messageText" :images="userImages" :edit="!readonly && !reportReply" :locked="locked" @edit="$emit('edit', msg)" />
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
  </div>

  <div v-else-if="msg.role === 'assistant'" class="assistant" :class="{ cli, closed: showActions && !cli }">
    <template v-for="(b, i) in blocks" :key="i">
      <ThinkingBlock v-if="b?.type === 'thinking' && b.thinking && (!fold || finding)"
        :hidden="!!fold" :text="b.thinking" :finding="finding"
        :streaming="!settled && (!msg.stopReason || msg.stopReason === 'pending')" />
      <div v-else-if="b?.type === 'text' && b.text && (fold !== 'all' || finding)" :hidden="fold === 'all'" class="md selectable" v-html="renderMarkdown(b.text)" />
      <template v-else-if="fold && b?.type === 'toolCall' && !keepTool(b, b.coreResult, preferences.transcript === 'compact')" />
      <CliTool v-else-if="b?.type === 'toolCall' && cli" :call="b" :settled="settled" :core-result="b.coreResult" :cwd="cwd" />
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
.report { margin:14px 0 8px;padding:14px 14px 14px 16px;border:1px solid var(--line);border-radius:14px;
  background:var(--bg-elev);box-shadow:0 1px 2px rgb(0 0 0 / 3%);
  transition:border-color .25s, background-color .42s; }
/* Tasks sent out together share one board, so they line up and can be compared at a glance. */
.report:is(.middle, .last) { margin-top:0;border-top:0;border-top-left-radius:0;border-top-right-radius:0; }
.report:is(.first, .middle) { margin-bottom:0;border-bottom-left-radius:0;border-bottom-right-radius:0; }
.report.located { background:color-mix(in srgb,var(--fg) 5%,var(--bg-elev)); }
.report-head { display:flex;align-items:flex-start;gap:11px;min-height:28px;color:var(--fg-3); }
.report-head > .took, .outcome { flex:none;line-height:28px;font-size:12.5px;font-variant-numeric:tabular-nums; }
.outcome { color:var(--fg-2); }
.outcome.failed { color:var(--err); }
.report-head .acts { display:flex;flex:none;align-items:center;gap:6px;min-width:0; }
.report-head .icon-btn { width:28px;height:28px; }
/* The mark and the times stay on the first line of a title that takes several. */
.report :deep(.round-mark) { margin-top:5.5px; }
.report-head .round-btn { margin-top:1px; }
.report :deep(.round-title) { flex:1 1 0;min-width:0;padding:4px 0;overflow-wrap:anywhere;line-height:20px;color:var(--fg);font:inherit;font-size:14px;text-align:left; }
.report :deep(.round-title b) { margin-right:9px;font-weight:600; }
.report :deep(button.round-title:hover) { text-decoration:underline;text-decoration-color:color-mix(in srgb,currentColor 35%,transparent);text-underline-offset:3px; }
.report :deep(.round-btn) { display:inline-flex;align-items:center;gap:5px;max-width:100%;min-height:26px;padding:0 9px;border-radius:7px;background:color-mix(in srgb,var(--fg) 6%,transparent);color:var(--fg-2);font-size:12.5px;white-space:nowrap;transition:background-color var(--t-fast) ease-out,color var(--t-fast) ease-out; }
.report :deep(.round-btn span) { overflow:hidden;text-overflow:ellipsis; }
.report :deep(.round-btn:is(:not(:disabled):hover, :focus-visible)) { background:color-mix(in srgb,var(--fg) 11%,transparent);color:var(--fg); }
.report :deep(.round-btn:disabled) { opacity:.55; }
.report .round-btn.strong, .report .round-btn.strong:not(:disabled):hover { background:var(--fg);color:var(--bg);font-weight:600; }
.report-body { padding-left:28px; }
.stopped-at { display:flex;align-items:center;gap:10px;min-height:26px;margin:4px 0 0;color:var(--fg-2);font-size:12.5px; }
.facts { display:flex;flex-wrap:wrap;align-items:center;gap:2px 14px; }
.report-body > .md + .facts:has(> *) { margin-top:6px; }
/* What went wrong, as the tool printed it. */
.bad .report-body :deep(.code), .bad .report-body :deep(pre) { border-color:transparent;background:var(--err-bg); }
.joined { margin-top:5px;color:var(--fg-3);font-size:12px; }
.next { margin-top:10px; }
.next ul { display:flex;flex-wrap:wrap;gap:6px;margin:0;padding:0;list-style:none; }
.next li { min-width:0;max-width:100%; }
.next .suggestion { position:relative;overflow:hidden; }
.next .suggestion.adopted { opacity:1;background:none;color:var(--fg-3); }
/* Fills up until it is sent; clicking before that takes it back. */
.next .suggestion.delayed::before { content:"";position:absolute;inset:0;background:color-mix(in srgb,var(--fg) 9%,transparent);transform-origin:left;animation:fill 5s linear both; }
.next .suggestion b { position:relative;font-weight:600;text-decoration:underline;text-underline-offset:2px; }
@keyframes fill { from { transform:scaleX(0); } }
@media (prefers-reduced-motion: reduce) { .report { transition:none; } }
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
  margin: 36px 0 20px;
}
/* The buttons stand in the room left of the bubble and show when the message is pointed at. */
.said { display:flex;flex-direction:row-reverse;align-items:flex-end;gap:6px;width:100%; }
.user.cli .said { display:block; }
.bubble {
  max-width: 86%;
  min-width: 0;
  padding: 9px 14px;
  border-radius: 16px 16px 5px 16px;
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
/* One short paragraph has its buttons right after it; anything longer has them below. */
.closed { display:flex;flex-wrap:wrap;align-items:flex-end;column-gap:6px; }
.closed > * { flex:1 0 100%;min-width:0;max-width:100%; }
.closed > .md:has(> p:only-child):has(+ .message-actions) { flex:0 1 auto;margin-bottom:6px; }
.closed > .md:has(> p:only-child) + .message-actions { flex:none;margin-bottom:5px; }
.closed:has(+ .report) { margin-bottom:0; }
.closed:has(+ .report) > :is(.md, .message-actions):is(:last-child, :nth-last-child(2)) { margin-bottom:0; }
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
