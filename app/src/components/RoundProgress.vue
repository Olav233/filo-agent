<script>
import { reactive } from "vue";
// Kept here because a card far off screen is taken out of the page.
const unfolded = reactive(new Set());
</script>

<script setup>
import { tr } from "../lib/i18n.js";
// A round that is still running, in the place its report will take (MessageView.vue).
import { computed, onBeforeUnmount, ref } from "vue";
import Icon from "./Icon.vue";
import StepList from "./StepList.vue";
import WorkSplit from "./WorkSplit.vue";
import { core, coreOpenRelatedThread, coreStopRequirement } from "../lib/coreDesktop.js";
import { elapsedLabel, planPosition, planStates, requirementStatusLine, requirementWait } from "../lib/coreActivity.js";

const props = defineProps({ card: Object, readonly: Boolean });
const emit = defineEmits(["quote"]);
const now = ref(Date.now());
const clock = setInterval(() => { now.value = Date.now(); }, 1000);
onBeforeUnmount(() => clearInterval(clock));

const status = computed(() => ({ queued: tr('排队中'), starting: tr('启动中'), running: tr('进行中') }[props.card.status]));
// A question is being answered: it says so, and becomes a task card once the lead starts to work.
const state = computed(() => props.card.answer && props.card.status !== "queued" ? tr('正在回答') : status.value);
const label = computed(() => props.card.answer ? props.card.project?.name || "" : [props.card.project?.name, props.card.title].filter(Boolean).join(" · "));
const elapsed = computed(() => props.card.status === "queued" ? "" : elapsedLabel(props.card.started, null, now.value, tr));
const waiting = computed(() => !!requirementWait(props.card, core.requests));
const steps = computed(() => props.card.status === "queued" ? [] : planStates(props.card));
const at = computed(() => planPosition(steps.value));
const count = computed(() => `${at.value < 0 ? steps.value.length : at.value + 1}/${steps.value.length}`);
const activity = computed(() => props.card.status === "queued" ? "" : requirementStatusLine(props.card, core.requests, core.requirements, tr, now.value, steps.value.length > 0));
const open = computed(() => unfolded.has(props.card.cardKey));
const toggle = () => open.value ? unfolded.delete(props.card.cardKey) : unfolded.add(props.card.cardKey);
const stopping = computed(() => core.pendingRequirementStops.has(String(props.card.id)));
// The composer's next message goes straight to this round (coreSend).
function addWords() {
  core.quotes.set(core.selectedId, { requirementId: String(props.card.id), label: label.value });
  emit("quote");
}
function openSession() {
  if (props.card.leadThreadId) coreOpenRelatedThread(props.card.leadThreadId, "lead", tr('主控 · {0}', props.card.requirementTitle), props.card.id);
}
</script>

<template>
  <div class="report progress" :class="{ answer: card.answer }" role="note" :aria-label="`${state} · ${label}`">
    <span class="dot" :class="card.status" aria-hidden="true" />
    <span class="state">{{ state }}</span>
    <button class="label" type="button" :title="tr('打开项目会话')" @click="openSession">{{ label }}</button>
    <span class="elapsed">{{ elapsed }}</span>
    <button v-if="card.status === 'running' && !readonly" class="act add" type="button" :disabled="stopping" @click="addWords">{{ tr('补充') }}</button>
    <!-- Stopping ends the whole requirement, so a round waiting behind another does not offer it. -->
    <button v-if="card.status !== 'queued'" class="act stop" type="button" :disabled="stopping" @click="coreStopRequirement(card.id).catch(() => {})">{{ stopping ? tr('正在停止…') : tr('停止') }}</button>
    <template v-if="steps.length">
      <button class="fold" :class="{ open }" type="button" :aria-expanded="open" :aria-label="open ? tr('步骤') : undefined" @click="toggle">
        <template v-if="!open">
          <span class="count">{{ count }}</span>
          <span class="step">{{ steps.at(at).label }}</span>
          <span v-if="activity" class="activity" :class="{ wait: waiting }">{{ activity }}</span>
        </template>
        <Icon class="chev" name="chevron" :size="12" />
      </button>
      <StepList v-if="open" class="list" :steps="steps" :label="tr('步骤')" :at="at < 0 ? steps.length - 1 : at" :detail="activity" :wait="waiting" />
    </template>
    <span v-else-if="activity" class="activity alone" :class="{ wait: waiting }">{{ activity }}</span>
    <WorkSplit class="split" :workers="card.workers" :lead-model="card.leadModel" :requirement-id="card.id" @lead="openSession" />
  </div>
</template>

<style scoped>
.progress { display:grid;grid-template-columns:auto auto minmax(0,1fr) auto auto auto;align-items:center;gap:3px 8px;margin:16px 0 8px;padding:9px 10px 9px 16px;
  border:1px solid var(--line);border-radius:13px;background:var(--bg-elev);color:var(--fg-2);font-size:12.5px;
  transition:border-color .25s,background-color .25s; }
.progress.located { border-color:color-mix(in srgb,var(--accent) 55%,var(--line));background:color-mix(in srgb,var(--accent) 5%,var(--bg-elev)); }
.progress.answer { padding-left:0;border-color:transparent;background:none; }
.dot { width:7px;height:7px;border-radius:50%;background:var(--accent);animation:pulse 1.4s ease-in-out infinite; }
.dot.queued { background:var(--fg-3);animation:none; }
@keyframes pulse { 50% { opacity:.35; } }
.state { color:var(--fg); }
.label { justify-self:start;max-width:100%;padding:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--fg-2);font:inherit;text-align:left;
  text-decoration:underline;text-decoration-color:color-mix(in srgb,currentColor 35%,transparent);text-underline-offset:3px; }
.label:hover { color:var(--accent);text-decoration-color:currentColor; }
.elapsed { color:var(--fg-3);font-variant-numeric:tabular-nums; }
.act { min-height:27px;padding:3px 10px;border:1px solid var(--line);border-radius:8px;color:var(--fg-2);font-size:12px; }
.act:is(:not(:disabled):hover,:focus-visible) { background:var(--bg-hover);color:var(--fg); }
.act:disabled { opacity:.55; }
.fold { grid-area:2 / 2 / auto / -1;display:flex;align-items:center;gap:8px;min-width:0;min-height:26px;margin:0 -4px;padding:0 4px;border-radius:6px;color:var(--fg-2);font:inherit;text-align:left; }
.fold:is(:hover,:focus-visible) { background:var(--bg-hover); }
.fold.open { z-index:1;place-self:start end; }
.count { flex:none;color:var(--fg-3);font-variant-numeric:tabular-nums; }
.step { flex:0 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap; }
.fold .activity { flex:0 4 auto;min-width:0; }
.fold .activity.wait { flex-shrink:0; }
.chev { flex:none;margin-left:auto;color:var(--fg-3);transition:transform .15s ease-out; }
.fold.open .chev { transform:rotate(90deg); }
.list { grid-area:2 / 2 / auto / -1;padding-right:28px; }
.activity.alone { grid-column:2 / -1; }
.split { grid-column:2 / -1;margin:3px 0 2px; }
@media (prefers-reduced-motion: reduce) { .dot { animation:none; } .chev { transition:none; } }
.activity { overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--fg-3); }
.activity.wait { color:var(--accent); }
</style>
