<script setup>
import { tr } from "../lib/i18n.js";
// Title-bar popover listing the background agents (docs/dispatcher.md): every
// project lead the hub handed a requirement to, with its worker agents, the
// model each one runs, what it is doing and which files it changed.
import { computed, nextTick, onBeforeUnmount, ref, watch } from "vue";
import Icon from "./Icon.vue";
import ChangeSummary from "./ChangeSummary.vue";
import { state, openSession } from "../lib/store.js";
import { dispatch, stopRequirement } from "../lib/dispatch.js";
import { operationLabel, requirementStatusLine } from "../lib/coreActivity.js";
import { core, coreDesktop, coreFileChanges, coreOpenRelatedThread, coreSelectThread, coreStopRequirement, coreThreadModel } from "../lib/coreDesktop.js";

const statusText = computed(() => ({ queued: tr('排队中'), starting: tr('启动中'), running: tr('进行中'), done: tr('已完成'), failed: tr('失败'), stopped: tr('已停止'), interrupted: tr('已中断') }));
const isActive = s => s === "queued" || s === "starting" || s === "running";
const firstLine = t => String(t || "").trim().split("\n")[0];
const RECENT = 24 * 3600 * 1000;

const root = ref(null);
const trigger = ref(null);
const open = ref(false), stopError = ref("");
const coreRows = computed(() => core.requirements.map(requirement => {
  const lead = core.threads.find(thread => thread.threadId === requirement.leadThreadId);
  return {
    ...requirement,
    activity:requirementStatusLine(requirement, core.requests, core.requirements, tr, Date.now()),
    created:requirement.createdAt,
    finished:requirement.finishedAt,
    requirement:requirement.requirement || requirement.title,
    project:{ name:requirement.project?.name || "", path:requirement.project?.cwd || "", cwd:requirement.project?.cwd || "" },
    // The popover is the overview of everything this requirement changed, every round together.
    changes:coreFileChanges(requirement.changedFiles) || [],
    hubSession:requirement.hubThreadId,
    sessionFile:requirement.leadThreadId,
    sessionId:requirement.leadThreadId,
    model:lead ? coreThreadModel(lead) : "",
    workers:(requirement.workers || []).map((worker, index) => {
      const thread = core.threads.find(entry => entry.threadId === worker.threadId);
      return { ...worker, activity:operationLabel(worker.activity, tr), n:worker.n ?? index, sessionFile:thread?.threadId, model:thread ? coreThreadModel(thread) : "" };
    }),
  };
}));
const all = computed(() => (coreDesktop ? coreRows.value : Object.values(dispatch.requirements)).sort((a, b) => (b.created || 0) - (a.created || 0)));
// A core requirement keeps the attachments it was handed in `files`; what it changed is its own list.
const filesOf = r => (coreDesktop ? r.changes : r.files) || [];
const running = computed(() => all.value.filter(r => isActive(r.status)));
const recent = computed(() => all.value.filter(r => !isActive(r.status) && (r.finished || r.created) > Date.now() - RECENT).slice(0, 10));
// Processes running now: each active lead plus its running workers.
const agentCount = computed(() => running.value.reduce((n, r) => n + 1 + r.workers.filter(w => isActive(w.status) && w.status !== "queued").length, 0));
const visible = computed(() => all.value.length > 0);

function close(restore = false) {
  open.value = false;
  if (restore) nextTick(() => trigger.value?.focus());
}
function outside(e) { if (root.value && !root.value.contains(e.target)) close(); }
watch(open, on => on ? document.addEventListener("pointerdown", outside) : document.removeEventListener("pointerdown", outside));
onBeforeUnmount(() => document.removeEventListener("pointerdown", outside));

async function go(target) {
  close();
  await openSession(target);
}
const viewLead = r => {
  if (!r.sessionFile) return;
  if (coreDesktop) return coreOpenRelatedThread(r.leadThreadId, "lead", tr('主控 · {0}', r.title), r.id), close();
  go({ path: r.sessionFile, cwd: r.project.path, name: tr('需求 · {0}', r.title), id: r.sessionId });
};
const viewWorker = (r, w) => {
  if (!w.sessionFile) return;
  if (coreDesktop) return coreOpenRelatedThread(w.threadId, "worker", tr('执行 · {0}', w.title || firstLine(w.task)), r.id), close();
  go({ path: w.sessionFile, cwd: r.project.path, name: tr('执行 · {0}', w.title || firstLine(w.task)), id: `${r.sessionId}-w${w.n}` });
};
const viewHub = r => {
  if (coreDesktop) { if (r.hubThreadId) coreSelectThread(r.hubThreadId); close(); }
  else if (r.hubSession && state.hubDir) go({ path: r.hubSession, cwd: state.hubDir });
};
const kindLabel = kind => kind === 'modify' ? tr('修改') : kind === 'review' ? tr('验收') : tr('调研');
async function stop(r) {
  if (!coreDesktop) return stopRequirement(r.id);
  stopError.value = "";
  try { await coreStopRequirement(r.id); }
  catch (error) { stopError.value = error?.message || String(error); }
}
</script>

<template>
  <div v-if="visible" ref="root" class="agents" @keydown.esc.stop="close(true)">
    <button ref="trigger" class="icon-btn trigger" type="button" :title="tr('后台 agent')" :aria-label="tr('后台 agent')" aria-haspopup="dialog" :aria-expanded="open" @click="open = !open">
      <Icon name="hub" :size="16" />
      <span v-if="agentCount" class="badge" aria-hidden="true">{{ agentCount }}</span>
    </button>
    <div v-if="open" class="panel" role="dialog" :aria-label="tr('后台 agent')">
      <div class="top"><strong>{{ tr('后台 agent') }}</strong><span>{{ agentCount ? tr('{0} 个运行中', agentCount) : tr('没有运行中的 agent') }}</span></div>

      <template v-for="[label, list] in [[tr('运行中'), running], [tr('最近 24 小时'), recent]]" :key="label">
        <h4 v-if="list.length">{{ label }}</h4>
        <section v-for="r in list" :key="r.id" class="req" :class="r.status">
          <div class="head">
            <span class="dot" aria-hidden="true" />
            <strong>{{ r.project.name }}</strong>
            <span class="title" :title="r.requirement">{{ r.title }}</span>
            <span class="state">{{ statusText[r.status] || r.status }}</span>
          </div>
          <p v-if="isActive(r.status) && r.activity" class="line">{{ r.activity }}</p>
          <p v-else-if="r.status === 'failed' && r.error" class="line err selectable">{{ r.error }}</p>

          <ul class="rows">
            <li>
              <button type="button" :disabled="!r.sessionFile" @click="viewLead(r)">
                <span class="kind lead">{{ tr('主控') }}</span>
                <span class="task">{{ tr('项目主控') }}</span>
                <span class="model">{{ r.model }}</span>
              </button>
            </li>
            <li v-for="w in r.workers" :key="w.n" :class="w.status">
              <button type="button" :disabled="!w.sessionFile" :title="w.task" @click="viewWorker(r, w)">
                <span class="kind">{{ kindLabel(w.kind) }}</span>
                <span class="task">{{ w.title || firstLine(w.task) }}</span>
                <span class="wstate">{{ isActive(w.status) && w.activity ? w.activity : statusText[w.status] || w.status }}</span>
                <span class="model">{{ w.model }}</span>
              </button>
            </li>
          </ul>

          <ChangeSummary v-if="filesOf(r).length" class="files" :files="filesOf(r)" :cwd="r.project.path" />

          <div class="actions">
            <button v-if="r.hubSession && (coreDesktop || state.hubDir)" class="link" type="button" @click="viewHub(r)">{{ tr('中控对话') }}</button>
            <button v-if="isActive(r.status)" class="link danger" type="button" :disabled="coreDesktop && core.pendingRequirementStops.has(String(r.id))" @click="stop(r)">{{ tr('停止') }}</button>
          </div>
        </section>
      </template>
      <p v-if="stopError" class="line err selectable" role="alert">{{ stopError }}</p>
      <p v-if="!running.length && !recent.length" class="empty">{{ tr('最近 24 小时没有派出的需求。') }}</p>
    </div>
  </div>
</template>

<style scoped>
.agents { position:relative; }
.trigger { position:relative; }
.badge { position:absolute;top:1px;right:0;min-width:14px;height:14px;padding:0 3px;border-radius:7px;background:var(--accent);color:var(--accent-fg, #fff);font:600 10px/14px var(--sans);text-align:center; }
.panel { position:absolute;right:0;top:calc(100% + 4px);z-index:30;width:min(500px, calc(100vw - 32px));max-height:min(70vh, 620px);overflow:auto;padding:10px;border:1px solid var(--line-strong);border-radius:12px;background:var(--bg-elev);box-shadow:var(--shadow);font-size:13px; }
.top { display:flex;align-items:baseline;justify-content:space-between;gap:8px;padding:0 2px 6px; }
.top span { font-size:12px;color:var(--fg-3); }
h4 { margin:8px 2px 4px;font-size:11.5px;font-weight:600;color:var(--fg-3); }
.req { padding:8px 10px;border:1px solid var(--line);border-radius:10px;margin-bottom:6px; }
.head { display:flex;align-items:center;gap:7px;min-width:0; }
.head strong { flex:none;font-weight:600; }
.title { flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--fg-2); }
.state { flex:none;font-size:12px;color:var(--fg-2); }
.dot { flex:none;width:7px;height:7px;border-radius:50%;background:var(--fg-3); }
:is(.running,.starting,.queued) > .head .dot { background:var(--accent);animation:pulse 1.4s ease-in-out infinite; }
.done > .head .dot { background:var(--ok); }
:is(.failed,.interrupted) > .head .dot { background:var(--err); }
.line { margin:4px 0 0 14px;font-size:12px;color:var(--fg-2);overflow:hidden;text-overflow:ellipsis;white-space:nowrap; }
.line.err { color:var(--err);white-space:pre-wrap; }
.rows { list-style:none;margin:6px 0 0 8px;padding:0; }
.rows button { display:flex;align-items:center;gap:7px;width:100%;min-width:0;padding:3px 6px;border-radius:6px;text-align:left;font-size:12.5px; }
.rows button:not(:disabled):hover { background:var(--bg-hover); }
.kind { flex:none;padding:0 5px;border-radius:4px;background:var(--bg-soft);color:var(--fg-2);font-size:11px;line-height:17px; }
.kind.lead { background:color-mix(in srgb, var(--accent) 14%, transparent);color:var(--accent); }
.task { flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap; }
.wstate { flex:none;max-width:30%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--fg-3);font-size:12px; }
li:is(.running,.starting) .wstate { color:var(--accent); }
li.failed .wstate { color:var(--err); }
.model { flex:none;max-width:38%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--fg-3);font:11px var(--mono); }
.files { margin:6px 0 0 8px; }
.actions { display:flex;gap:12px;margin:6px 0 0 14px; }
.actions:empty { display:none; }
.link { font-size:12px;color:var(--accent); }
.link:hover { text-decoration:underline;text-underline-offset:2px; }
.link.danger { color:var(--fg-2); }
.link.danger:hover { color:var(--err); }
.empty { margin:6px 2px;font-size:12px;color:var(--fg-3); }
@keyframes pulse { 50% { opacity:.35; } }
@media (prefers-reduced-motion: reduce) { .dot { animation:none !important; } }
</style>
