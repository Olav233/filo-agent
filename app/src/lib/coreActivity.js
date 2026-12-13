// An optional, post-turn desktop action. The engine's soft and hard limits are independent.
export function earlyCompactionDue(setting, usage) {
  if (!["70", "80", "90"].includes(setting)) return false;
  const { tokens, contextWindow } = usage?.contextUsage || {};
  return Number.isFinite(tokens) && Number.isFinite(contextWindow) && contextWindow > 0 &&
    tokens >= Math.ceil(contextWindow * Number(setting) / 100);
}

const running = row => ["starting", "running", "queued"].includes(row?.status);
const needsAnswer = request => !request.waiting || request.waiting === "answer";

// Detached conversations only send metadata. Refresh their quota after a new settlement.
export function finishedBackgroundThread(previous, current) {
  return running(previous) && current?.unread === true && ["act", "chat"].includes(current.role) &&
    ["done", "failed", "error"].includes(current.status);
}

// A file or command slot wait is informational. It must never hide a decision that
// would let the current owner finish and release that very resource.
export function orderPermissions(requests) {
  const permissions = requests.filter(r => r.method === "tool/permission");
  return [...permissions.filter(needsAnswer), ...permissions.filter(r => !needsAnswer(r))];
}

export function lockLabel(lock, requirements, tr) {
  if (!lock?.path) return "";
  const title = requirements.find(row => row.id === lock.holderId)?.title || lock.title;
  return title ? tr('等待「{0}」改完 {1}', title, lock.path) : "";
}

export function operationLabel(activity, tr) {
  if (!activity) return "";
  const { tool, path, program, kind } = activity;
  switch (tool) {
    case "read": case "ls": return path ? tr('读取 {0}', path) : tr('读取文件');
    case "write": case "edit": return path ? tr('修改 {0}', path) : tr('修改文件');
    case "bash": return program ? tr('运行 {0}', program) : tr('执行命令');
    case "find": case "grep": return tr('搜索文件');
    case "run_worker": return kind === "modify" ? tr('派出修改任务') : tr('派出调研任务');
    case "run_code": return tr('运行脚本');
    case "ask_user": return tr('等待你回答');
    case "update_plan": return tr('更新步骤');
    case "update_project_map": return tr('更新项目地图');
    default: return tr('正在使用工具');
  }
}

export function requirementWait(row, requests) {
  if (!running(row) || row.status === "queued") return null;
  const ids = new Set([row.leadThreadId, ...(row.workers ?? []).map(w => w.threadId)]);
  const related = requests.filter(r => ids.has(r.params?.threadId) && (r.method === "tool/permission" || r.question));
  return related.find(needsAnswer) || related[0] || null;
}

export function requirementStatusLine(row, requests, requirements, tr, now) {
  if (!running(row)) return "";
  if (row.status === "queued") return tr('排队中');
  const request = requirementWait(row, requests);
  if (request?.waiting === "file-lock") return lockLabel(request.lock, requirements, tr) || tr('等待文件锁');
  if (request?.waiting === "command-limit") return tr('等待命令名额');
  if (request) return tr('等待你确认');
  const quiet = Math.floor((now - row.lastEventAt) / 60000);
  const base = operationLabel(row.activity, tr) || (row.status === "starting" ? tr('正在启动')
    : row.phase === "review" ? tr('正在验收') : row.phase === "exec" ? tr('执行') : tr('正在分析需求'));
  return row.lastEventAt && quiet >= 3 ? tr('{0}{1} 分钟没有新动作', base + " · ", quiet) : base;
}

function stageFor(list, active, waiting, tr) {
  if (active && waiting) return { label:tr('待确认'), tone:"active" };
  const done = list.filter(r => r.status === "done").length;
  if (active) {
    const row = list[0];
    const label = list.length > 1 ? tr('{0}/{1} 已回报', done, list.length)
      : row.status === "queued" ? tr('排队中') : row.phase === "review" ? tr('验收')
      : row.phase === "exec" ? tr('执行') : tr('分析');
    return { label, tone:"active" };
  }
  const tone = list.length === 1 ? list[0].status : list.some(r => r.status === "failed") ? "failed"
    : list.some(r => r.status === "interrupted") ? "interrupted"
    : done === list.length ? "done" : "stopped";
  return { label:({done:tr('已回报'),failed:tr('失败'),interrupted:tr('中断')})[tone] || tr('停止'), tone };
}

// Only confirmed opens acknowledge unread results. Keep the conversation's
// items, queue and shell out of the sidebar even when metadata is inline.
export function openedThreadSummary(previous, threadId, result) {
  const snapshot = result.thread || {};
  const row = { ...previous, threadId };
  for (const key of ["sessionRef", "status", "name", "role", "projectId", "requirementId", "cwd",
    "model", "thinking", "modified", "unread", "archived", "projectArchived", "shellBusy", "compacting"]) {
    const value = snapshot[key] ?? result[key];
    if (value != null) row[key] = value;
  }
  row.role ??= "chat";
  row.compacting ??= false;
  // These describe the current turn only. Missing fields retire the previous turn.
  for (const key of ["retry", "compactionMode", "modelFallback"]) row[key] = snapshot[key] ?? result[key] ?? null;
  return row;
}

// A hub may have sent follow-ups to a lead that belongs to another hub. Each
// conversation reflects only its own rounds, counting each requirement once.
export function sessionActivity(threads, requirements, requests, tr) {
  const unread = new Set(threads.filter(t => t.unread).map(t => t.threadId));
  const rows = new Map(), hubs = new Map();
  for (const request of requests) {
    const id = request.draft?.hubThreadId || request.params?.threadId;
    if (id && needsAnswer(request)) rows.set(id, { waiting:true });
  }
  const summarize = (id, list) => {
    if (!id) return;
    const active = list.some(running);
    const waiting = rows.has(id) || list.some(r => r.waiting);
    const marked = active || unread.has(id);
    const at = marked ? list.reduce((time, r) => Math.max(time, r.created || r.createdAt || 0), 1) : 0;
    rows.set(id, { active, waiting, at, stage:marked ? stageFor(list, active, waiting, tr) : null });
  };
  for (const row of requirements) {
    const waits = rows.has(row.leadThreadId) || row.workers?.some(w => rows.get(w.threadId)?.waiting);
    const follow = row.followUps || [];
    summarize(row.leadThreadId, [{ status:row.status, phase:row.phase,
      created:follow.at(-1)?.created ?? row.createdAt ?? row.created, waiting:waits }]);
    const rounds = new Map();
    for (const round of [row.initialResult ? { ...row.initialResult, hubThreadId:row.hubThreadId, created:row.createdAt || row.created } : row, ...follow]) {
      if (!round.hubThreadId) continue;
      const previous = rounds.get(round.hubThreadId);
      // A queued follow-up cannot replace a currently running round.
      if (round.status !== "queued" || !running(previous)) rounds.set(round.hubThreadId, round);
    }
    for (const [hub, round] of rounds) {
      if (!hubs.has(hub)) hubs.set(hub, []);
      hubs.get(hub).push({ status:round.status, phase:round.phase, created:round.createdAt || round.created,
        waiting:running(round) && round.status !== "queued" && waits });
    }
  }
  for (const [id, list] of hubs) summarize(id, list);
  for (const {threadId, status} of threads) {
    if (status !== "interrupted" || rows.get(threadId)?.active || rows.get(threadId)?.waiting) continue;
    rows.set(threadId, { active:false, waiting:false, at:rows.get(threadId)?.at || 0,
      stage:{ label:tr('中断'), tone:"interrupted" } });
  }
  return rows;
}
