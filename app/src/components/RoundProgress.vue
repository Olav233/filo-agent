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
import RoundGate from "./RoundGate.vue";
import RoundMark from "./RoundMark.vue";
import StepDots from "./StepDots.vue";
import StepList from "./StepList.vue";
import WorkSplit from "./WorkSplit.vue";
import { core, coreStopRequirement } from "../lib/coreDesktop.js";
import { toggleThread } from "../lib/preview.js";
import { elapsedLabel, needsUser, plainPermission, planPosition, planStates, requirementStatusLine, requirementWait } from "../lib/coreActivity.js";

const props = defineProps({ card: Object, readonly: Boolean });
const emit = defineEmits(["quote"]);
const now = ref(Date.now());
const clock = setInterval(() => { now.value = Date.now(); }, 1000);
onBeforeUnmount(() => clearInterval(clock));

const status = computed(() => ({ queued: tr('排队中'), starting: tr('启动中'), running: tr('进行中') }[props.card.status]));
const label = computed(() => [props.card.project?.name, props.card.title].filter(Boolean).join(" · "));
const elapsed = computed(() => props.card.status === "queued" ? "" : elapsedLabel(props.card.started, null, now.value, tr));
const waiting = computed(() => !!requirementWait(props.card, core.requests));
const asks = computed(() => needsUser(props.card, core.requests));
// A command or a change that waits for a yes is decided right here.
const permission = computed(() => {
  const request = asks.value && requirementWait(props.card, core.requests);
  return plainPermission(request) ? request : null;
});
// Next to the step only what is out of the ordinary; the rest is in the list behind it.
const quiet = computed(() => props.card.lastEventAt && now.value - props.card.lastEventAt >= 180000);
// The mark says that it runs; anything else is worth a word.
const said = computed(() => props.card.status !== "running" ? status.value : "");
const steps = computed(() => props.card.status === "queued" ? [] : planStates(props.card));
const at = computed(() => planPosition(steps.value));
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
  toggleThread(props.card.leadThreadId, props.card.requirementTitle, props.card.id, "lead");
}
</script>

<template>
  <div class="report progress" role="note" :aria-label="`${asks ? tr('等待你确认') : status} · ${label}`">
    <RoundMark :state="asks ? 'wait' : card.status === 'queued' ? 'queued' : 'running'" :live="!steps.length && !asks && card.status !== 'queued'" />
    <button class="round-title" type="button" :title="`${label}\n${tr('打开项目会话')}`" @click="openSession"><b>{{ card.project?.name }}</b>{{ card.title }}</button>
    <span v-if="said" class="state">{{ said }}</span>
    <span class="elapsed">{{ elapsed }}</span>
    <span class="acts">
      <button v-if="card.status === 'running' && !readonly" class="round-btn add" type="button" :disabled="stopping" @click="addWords">{{ tr('补充') }}</button>
      <!-- Stopping ends the whole requirement, so a round waiting behind another does not offer it. -->
      <button v-if="card.status !== 'queued'" class="round-btn stop" type="button" :disabled="stopping" @click="coreStopRequirement(card.id).catch(() => {})">{{ stopping ? tr('正在停止…') : tr('停止') }}</button>
    </span>
    <div v-if="steps.length" class="steps-line">
      <button class="fold" type="button" :aria-expanded="open" :title="tr('步骤')" @click="toggle">
        <StepDots :steps="steps" :wait="asks" />
        <!-- With the list open the step is named there. -->
        <Transition name="step" mode="out-in"><span :key="open ? 'list' : at" class="step">{{ open ? tr('第 {0} 步，共 {1} 步', at < 0 ? steps.length : at + 1, steps.length) : steps.at(at).label }}</span></Transition>
        <span v-if="activity && !open && !asks && (waiting || quiet)" class="activity" :class="{ wait: waiting }">{{ activity }}</span>
        <Icon class="chev" name="chevron" :size="12" />
      </button>
      <StepList v-if="open" class="list" :steps="steps" :label="tr('步骤')" :at="at < 0 ? steps.length - 1 : at" :detail="activity" :wait="waiting" />
    </div>
    <span v-else-if="activity && !asks" class="activity alone" :class="{ wait: waiting }">{{ activity }}</span>
    <RoundGate v-if="permission && !readonly" class="gate" :key="String(permission.id)" :request="permission" />
    <span v-else-if="asks" class="activity alone asks">{{ activity }}</span>
    <WorkSplit class="split" :workers="card.workers" :lead-model="card.leadModel" :requirement-id="card.id" :lead-thread-id="card.leadThreadId" @lead="openSession" />
  </div>
</template>

<style scoped>
/* Head and body line up with a finished round (MessageView.vue), so a card does not jump when it ends. */
.progress { display:flex;flex-wrap:wrap;align-items:flex-start;gap:2px 11px;color:var(--fg-2);font-size:13px; }
.state, .elapsed { flex:none;line-height:28px;color:var(--fg-3);font-size:12.5px;font-variant-numeric:tabular-nums; }
.acts { display:flex;flex:none;gap:6px; }
.steps-line, .activity.alone, .gate, .split { flex:1 0 calc(100% - 28px);min-width:0;margin-left:28px; }
.activity.alone, .gate, .split { max-width:calc(100% - 28px); }
.fold { display:flex;align-items:center;gap:12px;max-width:100%;min-height:26px;color:var(--fg-2);font:inherit;text-align:left; }
.fold:hover { color:var(--fg); }
.step { flex:0 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap; }
.step-enter-active { transition:opacity .2s ease-out,transform .2s var(--ease-out); }
.step-leave-active { transition:opacity .1s ease-in; }
.step-enter-from { opacity:0;transform:translateY(4px); }
.step-leave-to { opacity:0; }
.fold .activity { flex:0 4 auto;min-width:0; }
.fold .activity.wait { flex-shrink:0; }
.chev { flex:none;color:var(--fg-3);transition:transform .15s ease-out; }
.fold[aria-expanded="true"] .chev { transform:rotate(90deg); }
.list { padding:6px 0 2px; }
.split { margin-top:4px; }
.activity { overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--fg-3);font-size:12.5px;line-height:26px; }
.activity.wait { color:var(--accent); }
.activity.asks { color:var(--warn); }
@media (prefers-reduced-motion: reduce) { .chev, .step-enter-active, .step-leave-active { transition:none; } }
</style>
