const running = row => ["starting", "running", "queued"].includes(row?.status);
const needsAnswer = request => !request.waiting || request.waiting === "answer";

// A lead can serve several hubs. A worker belongs to just one round.
export function requirementHubId(thread, requirements, preferred) {
  if (!thread?.threadId) return null;
  if (thread.role === "hub") return thread.threadId;
  if (thread.role === "lead") {
    const row = requirements.find(r => r.leadThreadId === thread.threadId);
    if (preferred && row?.followUps?.some(f => f.hubThreadId === preferred)) return preferred;
    return row?.hubThreadId ?? null;
  }
  if (thread.role === "worker") {
    for (const row of requirements) {
      const worker = row.workers?.find(w => w.threadId === thread.threadId);
      if (!worker) continue;
      if (!worker.followUpId) return row.hubThreadId ?? null;
      return row.followUps?.find(f => f.id === worker.followUpId)?.hubThreadId ?? null;
    }
  }
  return null;
}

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

/** How long a requirement round ran, or has run so far: "45 秒", "3 分 12 秒", "12 分", "1 小时 5 分".
 *  Empty without a start, or when a round ended without a recorded end. */
export function elapsedLabel(start, end, now, tr) {
  const from = Number(start);
  const to = end == null ? Number(now) : Number(end);
  if (!Number.isFinite(from) || !Number.isFinite(to) || from <= 0) return "";
  const seconds = Math.max(0, Math.floor((to - from) / 1000));
  if (seconds < 60) return tr('{0} 秒', seconds);
  const minutes = Math.floor(seconds / 60);
  if (minutes < 10) return tr('{0} 分 {1} 秒', minutes, seconds % 60);
  if (minutes < 60) return tr('{0} 分', minutes);
  return tr('{0} 小时 {1} 分', Math.floor(minutes / 60), minutes % 60);
}

export function requirementWait(row, requests) {
  if (!running(row) || row.status === "queued") return null;
  const ids = new Set([row.leadThreadId, ...(row.workers ?? []).map(w => w.threadId)]);
  const related = requests.filter(r => ids.has(r.params?.threadId) && (r.method === "tool/permission" || r.question));
  return related.find(needsAnswer) || related[0] || null;
}

/** The lead's own steps (update_plan) with how each one stands: done, now, next, and for a round
 *  that was cut short fail or halt. */
export function planStates(round) {
  const current = running(round) ? "now" : ({ done: "done", failed: "fail" })[round?.status] ?? "halt";
  return (round?.plan ?? []).map((step, i) => ({ key: `p${i}`, label: step.title,
    state: step.status === "done" ? "done" : step.status === "pending" ? "next" : current }));
}

/** Where the work stands in its steps: the one being done, else the first still ahead. -1 once all are done. */
export const planPosition = steps => {
  const at = steps.findIndex(step => ["now", "fail", "halt"].includes(step.state));
  return at < 0 ? steps.findIndex(step => step.state === "next") : at;
};

// withSteps: the line stands next to the current step, so it adds only what that does not say.
export function requirementStatusLine(row, requests, requirements, tr, now, withSteps = false) {
  if (!running(row)) return "";
  if (row.status === "queued") return tr('排队中');
  const request = requirementWait(row, requests);
  if (request?.waiting === "file-lock") return lockLabel(request.lock, requirements, tr) || tr('等待文件锁');
  if (request?.waiting === "command-limit") return tr('等待命令名额');
  if (request) return tr('等待你确认');
  const quiet = Math.floor((now - row.lastEventAt) / 60000);
  const base = withSteps ? row.activity?.tool === "update_plan" ? "" : operationLabel(row.activity, tr)
    : operationLabel(row.activity, tr) || (row.status === "starting" ? tr('正在启动')
    : row.phase === "review" ? tr('正在验收') : row.phase === "exec" ? tr('执行') : row.answer ? tr('正在回答') : tr('正在分析需求'));
  return row.lastEventAt && quiet >= 3 ? tr('{0}{1} 分钟没有新动作', base ? base + " · " : "", quiet) : base;
}

function stageFor(list, active, waiting, tr) {
  if (active && waiting) return { label:tr('待确认'), tone:"active" };
  const done = list.filter(r => r.status === "done").length;
  if (active) {
    const row = list[0];
    const label = list.length > 1 ? `${done}/${list.length}`
      : row.status === "queued" ? tr('排队中') : row.phase === "review" ? tr('验收')
      : row.phase === "exec" ? tr('执行') : tr('分析');
    return { label, tone:"active" };
  }
  const tone = list.length === 1 ? list[0].status : list.some(r => r.status === "failed") ? "failed"
    : list.some(r => r.status === "interrupted") ? "interrupted"
    : done === list.length ? "done" : "stopped";
  return { label:({done:tr('已完成'),failed:tr('没做完'),interrupted:tr('中断')})[tone] || tr('停止'), tone };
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

const UNFINISHED = new Set(["failed", "interrupted", "stopped"]);

/** The short name of a round that was saved without one: the first clause of the user's words that
 *  says something. New rounds bring a title (core/dispatch.js). */
export function roundTitle(round, fallback = "") {
  if (round.title) return round.title;
  const line = String(round.requirement || "").trim().split("\n", 1)[0];
  return line.split(/[，。；：！？,;!?]+/).map(clause => clause.trim()).find(clause => [...clause].length >= 4) || line || fallback;
}

/** Whether a round is the last of its requirement and ended without finishing. */
export function retryableRound(requirement, round) {
  const last = requirement?.followUps?.at?.(-1) ?? requirement?.initialResult ?? requirement;
  return Boolean(round) && round === last && UNFINISHED.has(round.status) && !running(requirement);
}

/** One row per requirement, in the order they were handed out. `head`, its latest round, stands for
 *  it. `rounds` are all of them, oldest first, each with a name of its own. A retry takes the place
 *  of the try before it, as it does in the conversation (lib/rounds.js). */
export function requirementRows(cards) {
  const byId = new Map();
  for (const card of cards) {
    const id = String(card.id);
    if (!byId.has(id)) byId.set(id, []);
    byId.get(id).push(card);
  }
  return [...byId].map(([id, all]) => {
    const head = all.find(card => !card.compact) ?? all.at(-1);
    const title = head.requirementTitle || head.title || "", rounds = [];
    for (const card of all) {
      const before = card.retry && rounds.pop();
      rounds.push({ card, title: before ? before.title : rounds.length && card.title || title });
    }
    return { id, head, title, rounds };
  });
}

/** Whether a round is held up until the user answers something. */
export const needsUser = (round, requests) => {
  const request = requirementWait(round, requests);
  return !!request && needsAnswer(request);
};

/** A command or a change inside the project: what it is says enough to decide on the spot. A page or
 *  an app in the browser, leaving the sandbox and changes elsewhere need the whole question. */
export function plainPermission(request) {
  if (request?.method !== "tool/permission" || request.browser || request.params?.outside) return false;
  const entry = request.params?.scope ?? request.scope;
  return !(typeof entry === "string" ? entry : entry?.scope);
}
/** The command a permission is for, else the files, else the tool. */
export function permissionSubject({ params = {}, targets } = {}) {
  const { input, kind, paths, tool } = params, command = typeof input === "string" ? input : input?.command;
  if (typeof command === "string" && command) return command;
  const files = paths?.length ? paths : input?.path ? [input.path] : ["files", "file", "edit", "write", "read"].includes(kind) && targets?.length ? targets : [];
  return files.length ? files.join("\n") : [tool, input && Object.keys(input).length ? JSON.stringify(input) : ""].filter(Boolean).join(" ");
}

/** The round that stands for a requirement now: the one at work, else the last. */
export function currentRound(requirement) {
  const follow = requirement.followUps ?? [], first = requirement.initialResult;
  const rounds = [{ ...requirement, ...(first ?? {}), title: requirement.title, hubThreadId: requirement.hubThreadId, cardKey: `${requirement.id}:initial`, finished: first?.finished ?? (follow.length ? null : requirement.finishedAt) },
  ...follow.map(round => ({ ...round, title: roundTitle(round, requirement.title), cardKey: `${requirement.id}:follow:${round.id}`, finished: round.finished ?? (round === follow.at(-1) ? requirement.finishedAt : null) }))];
  return rounds.find(round => running(round) && round.status !== "queued") ?? rounds.at(-1);
}

const NOTICES = { wait: 0, failed: 1, done: 2 }, NOTICE_DAYS = 3 * 86400000;
/** What other conversations have to say: a round that waits for a yes, or one that ended unseen.
 *  What needs the user comes first, then what is newest. here: the thread in front. seen: card keys
 *  already looked at. since: nothing older than this is news. */
export function otherNotices({ requirements, requests, threads, here, seen, since, now }) {
  const open = new Set(threads.filter(thread => !thread.archived && !thread.projectArchived).map(thread => thread.threadId));
  const from = Math.max(since || 0, now - NOTICE_DAYS), list = [];
  for (const requirement of requirements) {
    const round = currentRound(requirement), hubId = round.hubThreadId;
    if (!open.has(hubId) || [hubId, requirement.leadThreadId, ...(requirement.workers ?? []).map(worker => worker.threadId)].includes(here)) continue;
    const base = { id: String(requirement.id), hubId, cardKey: round.cardKey, project: requirement.project?.name || "", title: round.title || "" };
    if (running(round)) {
      const request = needsUser({ ...requirement, status: round.status }, requests) && requirementWait({ ...requirement, status: round.status }, requests);
      if (plainPermission(request)) list.push({ ...base, kind: "wait", request, body: permissionSubject(request), at: time(round.created ?? round.createdAt) });
      continue;
    }
    const at = time(round.finished), kind = ({ done: "done", failed: "failed", interrupted: "failed" })[round.status];
    if (!kind || seen.has(round.cardKey) || at <= from) continue;
    const why = kind === "failed" && String(round.summary || "").split("\n").map(line => line.replace(/^[#>*\s-]+|\*\*|`/g, "").trim()).find(Boolean);
    list.push({ ...base, kind, at, body: why || base.title, retry: kind === "failed" && retryableRound(requirement, round.cardKey.endsWith(":initial") ? requirement.initialResult ?? requirement : requirement.followUps.at(-1)) });
  }
  return list.sort((a, b) => NOTICES[a.kind] - NOTICES[b.kind] || b.at - a.at);
}

const TALLY = ["wait", "running", "failed", "interrupted", "stopped", "done"];
/** How the requirements of a conversation stand: [[state, how many]], what needs the user
 *  first, then what is still open. */
export function requirementTally(cards, requests) {
  const counts = new Map();
  for (const { head } of requirementRows(cards)) {
    const state = needsUser(head, requests) ? "wait" : running(head) ? "running" : head.status;
    counts.set(state, (counts.get(state) ?? 0) + 1);
  }
  return TALLY.filter(state => counts.has(state)).map(state => [state, counts.get(state)]);
}

const time = value => (typeof value === "number" ? value : Date.parse(value)) || 0;
/** When a project of the conversation last moved: work handed out, begun or ended, or a message in
 *  its lead's own session. Only looking at it changes none of these. */
export function projectActivityAt(cards, threads) {
  const leads = new Set(cards.map(card => card.leadThreadId));
  return Math.max(0, ...cards.flatMap(card => [card.created, card.started, card.ended].map(time)),
    ...threads.filter(thread => leads.has(thread.threadId)).map(thread => time(thread.modified)));
}

const RECENT_PROJECTS = 3, OLD_AFTER = 3 * 86400000;
/** The keys of the projects to tuck away: idle for three days and not among the latest three.
 *  projects: [{ key, at, keep }], keep for one that runs, needs the user or is open. */
export function olderProjects(projects, now) {
  const latest = new Set([...projects].sort((a, b) => b.at - a.at).slice(0, RECENT_PROJECTS));
  return new Set(projects.filter(project => !project.keep && !latest.has(project) && now - project.at > OLD_AFTER).map(project => project.key));
}
