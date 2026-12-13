<script setup>
import { tr } from "../lib/i18n.js";
// A requirement the hub handed out, shown in the hub transcript where its card
// was confirmed: the project lead's state, its worker agents, view and stop.
import { computed, onBeforeUnmount, ref } from "vue";
import Icon from "./Icon.vue";
import ChangeSummary from "./ChangeSummary.vue";
import { openSession } from "../lib/store.js";
import { dispatch, stopRequirement } from "../lib/dispatch.js";
import { core, coreDesktop, coreOpenRelatedThread, coreStopRequirement, coreThreadShowsReport } from "../lib/coreDesktop.js";
import { operationLabel, requirementStatusLine, requirementWait } from "../lib/coreActivity.js";

// compact: a later card in this conversation (a follow-up) carries the details.
const props = defineProps({ id: String, project: Object, requirement: String, follow: Boolean, compact: Boolean, coreRequirement: Object });

const r = computed(() => coreDesktop ? props.coreRequirement || null : dispatch.requirements[props.id] || null);
const statusText = computed(() => ({ queued: tr('排队中'), starting: tr('启动中'), running: tr('进行中'), done: tr('已回报'), failed: tr('失败'), stopped: tr('已停止'), interrupted: tr('已中断') }));
const isActive = s => s === "starting" || s === "running" || s === "queued";
const active = computed(() => isActive(r.value?.status));
const status = computed(() => r.value?.status || "unknown");
const name = computed(() => r.value?.project.name || props.project?.name || "");
const title = computed(() => r.value?.title || String(props.requirement || "").split("\n")[0]);
const workers = computed(() => r.value?.workers || []);
const doneCount = computed(() => workers.value.filter(w => w.status === "done").length);
const opened = ref(null); // null: follow the state (open while running)
const showWorkers = computed(() => opened.value ?? active.value);
const firstLine = t => String(t || "").trim().split("\n")[0];

// What it is doing now; a request waiting for the user, or a long quiet spell, is said plainly.
const now = ref(Date.now());
const clock = setInterval(() => { now.value = Date.now(); }, 30000);
onBeforeUnmount(() => clearInterval(clock));
const waiting = computed(() => coreDesktop ? !!requirementWait(r.value, core.requests) : !!r.value && dispatch.requests.some(q => q.requirementId === r.value.id));
const workerStatus = worker => isActive(worker.status) && worker.activity
  ? coreDesktop ? operationLabel(worker.activity, tr) : worker.activity
  : statusText.value[worker.status] || worker.status;
const activityLine = computed(() => {
  if (!active.value) return "";
  if (coreDesktop) return requirementStatusLine(r.value, core.requests, core.requirements, tr, now.value);
  if (waiting.value) return tr('等待你确认');
  // Another requirement holds a file this one wants to change (fileLocks.js): quiet on purpose.
  const lock = r.value.lockWait?.[0];
  if (lock) return tr('等待「{0}」改完 {1}', lock.title, lock.path);
  const quiet = Math.floor((now.value - (r.value.lastEventAt || now.value)) / 60000);
  const base = r.value.activity || "";
  return quiet >= 3 ? tr('{0}{1} 分钟没有新动作', base ? base + " · " : "", quiet) : base;
});

// The checklist: the lead's own steps (update_plan) when it published them, else the stages.
// States: done, now (in progress), next (not started), fail, halt (stopped while on it).
const steps = computed(() => {
  const plan = r.value?.plan;
  if (!plan?.length) return stages.value;
  const running = active.value, status = r.value.status;
  return plan.map((s, i) => ({ key: `p${i}`, label: s.title,
    state: s.status === "done" ? "done" : s.status === "pending" ? "next"
      : running ? "now" : status === "done" ? "done" : status === "failed" ? "fail" : "halt" }));
});
// The stages so far: 分析 → 执行 → 验收 (only when workers were sent) → the result.
// While it runs, the steps still ahead are shown too; once it ended, only those it reached.
const stages = computed(() => {
  const x = r.value;
  if (!x) return [];
  const order = ["plan", "exec", "review"];
  const at = Math.max(0, order.indexOf(x.phase || "plan"));
  const names = { plan: tr('分析'), exec: tr('执行'), review: tr('验收') };
  const running = active.value;
  const shown = order.filter((p, i) => i <= at || (running && (p === "exec" || (p === "review" && workers.value.length))));
  const list = shown.map(p => {
    const i = order.indexOf(p);
    const state = i < at ? "done" : i > at ? "next" : running ? "now" : x.status === "done" ? "done" : x.status === "failed" ? "fail" : "halt";
    return { key: p, label: names[p], state };
  });
  const end = { done: tr('已回报'), failed: tr('失败'), stopped: tr('停止'), interrupted: tr('中断') }[x.status];
  list.push(running ? { key: "end", label: tr('回报'), state: "next" } : x.status === "done" ? { key: "end", label: end, state: "done" } : { key: "end", label: end || "", state: x.status === "failed" ? "fail" : "halt" });
  return list.filter(s => s.label);
});

const canView = computed(() => coreDesktop ? !!r.value?.leadThreadId : !!r.value?.sessionFile);
const stopping = computed(() => coreDesktop && core.pendingRequirementStops.has(String(r.value?.id)));
const reportText = computed(() => typeof r.value?.summary === "string"
  ? r.value.summary
  : r.value?.summary == null ? "" : JSON.stringify(r.value.summary, null, 2));
const deliveryText = computed(() => ({ pending: tr('回报待提交'), submitted: tr('主控已回报'), unavailable: tr('主控回报不可用') }[r.value?.delivery] || ""));
// Core reports what each card changed on its own; a pi requirement keeps its own list.
const changedFiles = computed(() => (coreDesktop ? r.value?.changes : r.value?.files) || []);
const projectCwd = computed(() => (coreDesktop ? r.value?.project?.cwd : r.value?.project?.path) || "");
// The very same summary already reached this thread as its own project report: the card would
// only show it a second time.
const reportShown = computed(() => coreDesktop && !!r.value && coreThreadShowsReport(r.value.id, reportText.value));
const kindText = kind => coreDesktop
  ? ({ modify: tr('修改'), research: tr('调研'), review: tr('验收') }[kind] || tr('调研'))
  : kind === 'modify' ? tr('修改') : tr('调研');
function view() {
  if (coreDesktop) {
    if (r.value?.leadThreadId) coreOpenRelatedThread(r.value.leadThreadId, "lead", tr('主控 · {0}', r.value.title), r.value.id);
    return;
  }
  if (!r.value?.sessionFile) return;
  openSession({ path: r.value.sessionFile, cwd: r.value.project.path, name: tr('需求 · {0}', r.value.title), id: r.value.sessionId });
}
function viewWorker(w) {
  if (coreDesktop) {
    if (w.threadId) coreOpenRelatedThread(w.threadId, "worker", tr('执行 · {0}', w.title || firstLine(w.task)), r.value.id);
    return;
  }
  if (w.sessionFile) openSession({ path: w.sessionFile, cwd: r.value.project.path, name: tr('执行 · {0}', w.title || firstLine(w.task)), id: `${r.value.sessionId}-w${w.n}` });
}
function stop() {
  if (coreDesktop) coreStopRequirement(r.value.id).catch(() => {});
  else stopRequirement(r.value.id);
}
</script>

<template>
  <section class="req" :class="status" :aria-label="tr('需求：{0}', title)">
    <div class="head">
      <span class="ico" aria-hidden="true"><Icon name="hub" :size="14"/></span>
      <span class="what"><strong>{{ name }}</strong><span v-if="follow" class="follow">{{ tr('追加') }}</span><span class="title" :title="follow ? requirement : r?.requirement || requirement">{{ title }}</span></span>
      <span class="state"><span class="dot" aria-hidden="true"/>{{ r ? statusText[status] || status : tr('已派发') }}<span v-if="coreDesktop && deliveryText" class="delivery-state"> · {{ deliveryText }}</span></span>
    </div>
    <template v-if="!compact">
    <ol v-if="steps.length" class="steps" :aria-label="r?.plan?.length ? tr('步骤') : tr('阶段')">
      <li v-for="s in steps" :key="s.key" :class="s.state" :aria-current="s.state === 'now' ? 'step' : undefined">
        <span class="mark" aria-hidden="true"><Icon v-if="s.state === 'done'" name="check" :size="10"/><Icon v-else-if="s.state === 'fail'" name="x" :size="10"/></span>
        <span class="label">{{ s.label }}</span>
        <span class="sr">{{ { done: tr('已完成'), now: tr('进行中'), next: tr('未开始'), fail: tr('失败'), halt: tr('已停止') }[s.state] }}</span>
      </li>
    </ol>
    <Transition name="line" mode="out-in">
      <p v-if="activityLine" :key="activityLine" class="line" :class="{ wait: waiting }">{{ activityLine }}</p>
      <p v-else-if="status === 'failed' && r.error" key="error" class="line err selectable">{{ r.error }}</p>
    </Transition>

    <template v-if="workers.length">
      <button class="toggle" type="button" :aria-expanded="showWorkers" @click="opened = !showWorkers">
        <Icon class="chev" name="chevron" :size="11"/>{{ tr('执行 agent') }} {{ doneCount }}/{{ workers.length }}
      </button>
      <ul v-if="showWorkers" class="workers">
        <li v-for="w in workers" :key="coreDesktop ? w.threadId : w.n" :class="w.status">
          <button type="button" :disabled="coreDesktop ? !w.threadId : !w.sessionFile" :title="w.model ? tr('{0}\n模型：{1}', w.task || w.title, w.model) : w.task || w.title" :aria-label="tr('查看执行 agent {0} 的会话', coreDesktop ? w.title : w.n)" @click="viewWorker(w)">
            <span class="dot" aria-hidden="true"/>
            <span class="kind">{{ kindText(w.kind) }}</span>
            <span class="task">{{ w.title || firstLine(w.task) }}</span>
            <span class="wstate">{{ workerStatus(w) }}</span>
          </button>
        </li>
      </ul>
    </template>

    <ChangeSummary v-if="changedFiles.length" class="files" :files="changedFiles" :cwd="projectCwd" />

    <div v-if="coreDesktop && reportText && !reportShown" class="report selectable">
      <strong>{{ tr('主控回报') }}</strong><p>{{ reportText }}</p>
    </div>
    <p v-else-if="coreDesktop && r?.delivery === 'unavailable'" class="report-unavailable">{{ tr('主控回报不可用') }}</p>

    <div v-if="r" class="actions">
      <button class="btn" type="button" :disabled="!canView" @click="view"><Icon name="eye" :size="13"/>{{ tr('查看项目会话') }}</button>
      <button v-if="active" class="btn quiet" type="button" :disabled="stopping" @click="stop">{{ stopping ? tr('正在停止…') : tr('停止') }}</button>
    </div>
    </template>
  </section>
</template>

<style scoped>
.req { position:relative;margin:8px 0;padding:10px 12px;border:1px solid var(--line);border-radius:var(--radius);background:var(--bg-elev);font-size:13px; }
.head { display:flex;align-items:center;gap:8px;min-width:0; }
.ico { flex:none;display:grid;place-items:center;width:24px;height:24px;border-radius:7px;background:var(--bg-soft);color:var(--fg-2); }
.what { display:flex;gap:7px;flex:1;min-width:0; }
.what strong { flex:none;font-weight:600; }
.title { overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--fg-2); }
.state { flex:none;display:flex;align-items:center;gap:6px;font-size:12px;color:var(--fg-2); }
.dot { flex:none;width:7px;height:7px;border-radius:50%;background:var(--fg-3); }
:is(.running,.starting,.queued) > .head .dot, li:is(.running,.starting) .dot { background:var(--accent);animation:pulse 1.4s ease-in-out infinite; }
li.queued .dot { background:var(--fg-3); }
.done > .head .dot, li.done .dot { background:var(--ok); }
:is(.failed,.interrupted) > .head .dot, li.failed .dot { background:var(--err); }
.follow { flex:none;padding:0 5px;border-radius:4px;background:var(--bg-soft);color:var(--fg-2);font-size:11px;line-height:18px; }
/* The checklist: a ring per step; the current one turns and its name shimmers, so a running
   task visibly moves. */
.steps { display:grid;gap:1px;list-style:none;margin:9px 0 0 32px;padding:6px 10px;border:1px solid var(--line);border-radius:10px;background:var(--bg);font-size:12.5px; }
.steps li { display:flex;align-items:center;gap:9px;min-width:0;min-height:24px;color:var(--fg-3);transition:color var(--t) ease-out; }
.label { min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap; }
.sr { position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%); }
.mark { flex:none;display:grid;place-items:center;box-sizing:border-box;width:14px;height:14px;border-radius:50%;border:1.5px dashed var(--line-strong);color:#fff; }
/* Not started: eight even dashes, so the ring closes at any size (a dashed border leaves a gap). */
.steps .next .mark { position:relative;border:0; }
.steps .next .mark::before { content:"";position:absolute;inset:0;border-radius:50%;
  background:repeating-conic-gradient(from -13deg, color-mix(in srgb, var(--fg-3) 75%, transparent) 0 26deg, transparent 26deg 45deg);
  -webkit-mask:radial-gradient(farthest-side, transparent calc(100% - 1.5px), #000 calc(100% - 1.4px));mask:radial-gradient(farthest-side, transparent calc(100% - 1.5px), #000 calc(100% - 1.4px)); }
.steps .done { color:var(--fg-2); }
.steps .done .mark { border:0;background:var(--ok); }
.steps .now { color:var(--fg);font-weight:550; }
.steps .now .mark { border:1.5px solid color-mix(in srgb, var(--accent) 22%, transparent);border-top-color:var(--accent);animation:turn .8s linear infinite; }
.steps .now .label { color:transparent;background:linear-gradient(90deg, var(--fg) 0 35%, color-mix(in srgb, var(--fg) 35%, var(--bg)) 50%, var(--fg) 65% 100%);
  background-size:250% 100%;-webkit-background-clip:text;background-clip:text;animation:shimmer 1.8s linear infinite; }
.steps .fail { color:var(--err);font-weight:550; }
.steps .fail .mark { border:0;background:var(--err); }
.steps .halt { color:var(--fg-2); }
.steps .halt .mark { border:1.5px solid var(--fg-3); }
@keyframes shimmer { from { background-position:100% 0; } to { background-position:-150% 0; } }
@keyframes turn { to { transform:rotate(360deg); } }
.line-enter-active { transition:opacity var(--t) ease-out, transform var(--t) var(--ease-out); }
.line-leave-active { transition:opacity var(--t-fast) ease-in; }
.line-enter-from { opacity:0;transform:translateY(3px); }
.line-leave-to { opacity:0; }
.line { margin:6px 0 0 32px;font-size:12.5px;color:var(--fg-2);overflow:hidden;text-overflow:ellipsis;white-space:nowrap; }
.line.err { color:var(--err);white-space:pre-wrap; }
.line.wait { color:var(--accent); }
.toggle { display:flex;align-items:center;gap:5px;margin:6px 0 0 28px;padding:2px 4px;border-radius:5px;font-size:12px;color:var(--fg-2); }
.toggle:hover { color:var(--fg);background:var(--bg-hover); }
.chev { transition:transform .15s; }
.toggle[aria-expanded="true"] .chev { transform:rotate(90deg); }
.workers { list-style:none;margin:2px 0 0 28px;padding:0; }
.workers button { display:flex;align-items:center;gap:8px;width:100%;min-width:0;padding:4px 6px;border-radius:6px;text-align:left;font-size:12.5px; }
.workers button:not(:disabled):hover { background:var(--bg-hover); }
.workers button:disabled { cursor:default; }
.kind { flex:none;padding:0 5px;border-radius:4px;background:var(--bg-soft);color:var(--fg-2);font-size:11px;line-height:17px; }
li.queued .kind, li.queued .task { opacity:.7; }
.task { flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap; }
.wstate { flex:none;max-width:45%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--fg-3);font-size:12px; }
.files { margin:8px 0 0 32px; }
.actions { display:flex;gap:8px;margin:8px 0 0 32px; }
.actions .btn { display:inline-flex;align-items:center;gap:5px;font-size:12.5px; }
.delivery-state { color:var(--fg-3); }
.report { margin:10px 0 0 32px;padding:9px 11px;border-radius:8px;background:var(--bg-soft); }
.report strong { color:var(--fg-2);font-size:11.5px;font-weight:600; }
.report p { margin:5px 0 0;font-size:12.5px;line-height:1.65;white-space:pre-wrap;overflow-wrap:anywhere; }
.report-unavailable { margin:9px 0 0 32px;color:var(--fg-3);font-size:12px; }
.btn.quiet:hover { color:var(--err); }
@keyframes pulse { 50% { opacity:.35; } }
@media (prefers-reduced-motion: reduce) {
  .dot, .steps .now .mark { animation:none !important; }
  .steps .now .label { animation:none;color:var(--fg);background:none; }
}
</style>
