<script setup>
// The conversation of a worker or a lead beside the one that sent it out. It looks the way it does on
// its own page (App.vue), without the actions of a message. A lead can be talked to right here; a
// worker belongs to its lead and is for reading.
import { computed, onBeforeUnmount, reactive, ref, watch } from "vue";
import { tr } from "../lib/i18n.js";
import { core, coreCliHead, coreProjectArchived, coreThreadCli, coreThreadMessages, coreUnwatchThread, coreWatchThread } from "../lib/coreDesktop.js";
import { unshownTurnError, useTranscript } from "../lib/transcript.js";
import { preferences } from "../lib/preferences.js";
import AgentRequestCard from "./AgentRequestCard.vue";
import ApprovalCard from "./ApprovalCard.vue";
import ChangeSummary from "./ChangeSummary.vue";
import CliHead from "./CliHead.vue";
import CliWorking from "./CliWorking.vue";
import CollarLoader from "./CollarLoader.vue";
import Composer from "./Composer.vue";
import MessageView from "./MessageView.vue";
import StepsFold from "./StepsFold.vue";
import ThinkingLabel from "./ThinkingLabel.vue";
import TurnTail from "./TurnTail.vue";

// asked: { question, approval, more } waiting for the user in this conversation.
const props = defineProps({ threadId: { type: String, required: true }, asked: Object });
defineEmits(["settings"]);
const thread = computed(() => core.threads.find(entry => entry.threadId === props.threadId) ?? null);
const running = computed(() => ["starting", "running"].includes(thread.value?.status));
const messages = computed(() => coreThreadMessages(props.threadId).filter(m => m.role !== "system" && m.role !== "toolResult"));
const writable = computed(() => thread.value?.role === "lead" && !thread.value.archived && !coreProjectArchived(thread.value));
const dropping = ref(false);
const agent = computed(() => coreThreadCli(thread.value));
const cli = computed(() => coreCliHead(thread.value, messages.value));
const error = ref("");
async function open() {
  error.value = "";
  try { await coreWatchThread(props.threadId); }
  catch (reason) { error.value = reason?.message || String(reason); }
}
// A task card knows its lead a moment before that conversation exists, longer while the task is queued.
const awaited = computed(() => !thread.value && core.requirements.find(entry => String(entry.leadThreadId) === props.threadId && ["queued", "starting", "running"].includes(entry.status)) || null);
watch(() => [!awaited.value, !!thread.value].join(), () => { if (!awaited.value) open(); }, { immediate: true });
onBeforeUnmount(() => coreUnwatchThread(props.threadId));

const transcript = useTranscript(messages, running, () => ({ compact: preferences.transcript === "compact", fold: preferences.steps !== "open" }));
// Finished turns start folded. A terminal shows everything.
const switched = reactive(new Set());
const turnOpen = key => !!agent.value || switched.has(key);
const toggleTurn = key => { if (!switched.delete(key)) switched.add(key); };
const foldOf = (group, m) => { const fold = group.plan.value.fold.get(m); return fold && !turnOpen(fold.turn) ? fold : null; };
const turnError = computed(() => unshownTurnError(core.turnErrors.get(props.threadId), messages.value));
const waiting = computed(() => {
  const last = messages.value.at(-1);
  return running.value && !(last?.role === "assistant" && (last.content || []).some(block => block?.type === "text" && block.text));
});

// It follows what is being written until the reader scrolls away from the end.
const scroller = ref(null), inner = ref(null);
let follow = true;
// The last scroll event can come after the card was put away.
const onScroll = () => { const el = scroller.value; if (el) follow = el.scrollHeight - el.scrollTop - el.clientHeight < 40; };
function toEnd() {
  follow = true;
  if (scroller.value) scroller.value.scrollTop = scroller.value.scrollHeight;
}
watch(inner, (element, _, cleanup) => {
  if (!element) return;
  const sizes = new ResizeObserver(() => { if (follow && scroller.value) scroller.value.scrollTop = scroller.value.scrollHeight; });
  sizes.observe(element);
  sizes.observe(scroller.value);
  cleanup(() => sizes.disconnect());
}, { flush: "post" });
</script>

<template>
  <div class="side-thread" :class="{ writes: writable, dropping }">
  <div ref="scroller" class="thread-pane" :class="{ terminal: cli, slim: cli }" tabindex="0" :data-base="thread?.cwd" @scroll.passive="onScroll">
    <div ref="inner" class="thread" :aria-busy="core.openingIds.has(threadId)">
      <div v-if="error" class="note" role="alert"><p>{{ error }}</p><button class="btn" type="button" @click="open">{{ tr('重试') }}</button></div>
      <p v-else-if="awaited || !messages.length && core.openingIds.has(threadId)" class="note" role="status">{{ awaited?.status === 'queued' ? tr('排队中') : tr('正在读取会话…') }}</p>
      <CliHead v-if="cli" v-bind="cli" slim />
      <template v-for="group in transcript.groups" :key="group.key">
        <template v-for="m in group.messages" :key="m._k">
          <StepsFold v-if="!agent && group.plan.value.turns.get(m)" :summary="group.plan.value.turns.get(m)" :open="turnOpen(group.plan.value.turns.get(m).key)" @toggle="toggleTurn(group.plan.value.turns.get(m).key)" />
          <MessageView v-if="!foldOf(group, m)?.empty || m.fileChanges?.length" :hidden="foldOf(group, m)?.empty && !m.fileChanges?.length" :msg="m" :cli="!!agent" readonly
            :show-actions="!agent && group.plan.value.actions.has(m)" :settled="!running" :cwd="thread?.cwd || ''" :fold="foldOf(group, m)?.mode || ''">
            <ChangeSummary v-if="m.fileChanges?.length" :files="m.fileChanges" :cwd="thread?.cwd || ''" />
          </MessageView>
        </template>
      </template>
      <TurnTail :shell="core.shells.get(threadId)" :error="turnError" />
      <CliWorking v-if="cli && running" :since="cli.since" />
      <div v-else-if="waiting" class="waiting"><CollarLoader /><ThinkingLabel /></div>
    </div>
  </div>
  <div v-if="asked?.question || asked?.approval" class="asks">
    <AgentRequestCard v-if="asked.question" :key="asked.question.key" :request="asked.question" />
    <ApprovalCard v-if="asked.approval" :key="String(asked.approval.id)" :request="asked.approval" :more="asked.more" />
  </div>
  <Composer v-if="writable" class="box-here" :thread-id="threadId" @settings="$emit('settings', $event)" @drag="dropping = $event" @sent="toEnd" />
  </div>
</template>

<style scoped>
.side-thread { display:flex;flex-direction:column;min-width:0;min-height:0; }
.thread-pane { flex:1;min-width:0;min-height:0;overflow:auto;outline:none; }
/* Its foot stands level with the page's composer. */
.box-here { flex:none;padding:0 12px 19px; }
.asks { flex:none;max-height:60%;overflow:auto;padding:0 12px; }
.asks:last-child { padding-bottom:12px; }
.dropping { outline:2px dashed color-mix(in srgb,var(--accent) 60%,transparent);outline-offset:-8px;border-radius:14px; }
.thread { padding:16px 20px 28px;font-size:14px; }
.thread > :deep(.user:first-child) { margin-top:0; }
.note { display:grid;justify-items:center;gap:12px;margin:0;padding:48px 12px;color:var(--fg-3);text-align:center; }
.note p { margin:0;color:var(--fg-2);overflow-wrap:anywhere; }
.waiting { display:flex;align-items:center;gap:8px; }
/* A terminal in a narrow column: plain lines, without the marks its own page has. */
.slim .thread { padding:4px 20px 20px;font-size:12.5px;line-height:1.6; }
.slim :deep(.user.cli) { margin:0; }
.slim :deep(.user.cli .bubble) { padding:8px 12px;border-radius:6px; }
.slim :deep(:is(.user.cli .bubble, .assistant.cli > .md)::before) { content:none; }
.slim :deep(.assistant.cli) { margin:12px 0; }
.slim :deep(.assistant.cli > .md) { margin:12px 0;padding-left:0; }
</style>
