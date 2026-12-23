// Dispatcher with scripted pi clients: per-role models, the files a requirement
// changed, and the report sent back to the hub. No real pi process is started.
import { expect, test } from "bun:test";

const store = new Map();
globalThis.localStorage = { getItem: k => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)), removeItem: k => store.delete(k) };

const { agentModels, agentSetting, setProjectModel, levelsFor } = await import("../src/lib/agentModels.js");
const { configure, dispatch, syncDispatchApproval, startRequirement, stopRequirement, followUp, requirementStage, attentionByProject, markSeen, hubSummary, autoAnswer, planFrom } = await import("../src/lib/dispatch.js");
const extension = "E:/Filo/desktop/desktop-actions.js";
configure({ desktopExtension: extension });

const PROJECT = { name: "backend", path: "/w/backend" };
const MODELS = {
  "lead-model": { provider: "p", id: "lead-model", name: "Lead" },
  "worker-model": { provider: "p", id: "worker-model", name: "Worker" },
  "proj-worker": { provider: "p", id: "proj-worker", name: "ProjWorker" },
};
const tick = () => new Promise(r => setTimeout(r, 0));

// A fake pi client: records commands, replays a script when the real task prompt arrives.
const clients = new Map();
function createClient(procId, onPrompt = script) {
  const listeners = new Set();
  const c = {
    procId, sent: [], model: null, thinking: "medium", responses: [],
    emit: rec => { for (const fn of listeners) fn(rec); },
    onRecord: fn => { listeners.add(fn); return () => listeners.delete(fn); },
    start: async () => {},
    dispose: async () => {},
    respond: async (id, fields) => { c.responses.push({ id, fields }); c.onRespond?.(id, fields); },
    async send(type, fields = {}) {
      c.sent.push([type, fields]);
      if (type === "set_model") { c.model = MODELS[fields.modelId]; return c.model; }
      if (type === "set_thinking_level") { c.thinking = fields.level; return {}; }
      if (type === "get_commands") return { commands: [
        { name: "pi-desktop-approval:project", source: "extension", sourceInfo: { path: "E:/project/other.js" } },
        { name: "pi-desktop-approval:desktop", source: "extension", sourceInfo: { path: extension.replaceAll("/", "\\") } },
      ] };
      if (type === "prompt" && fields.message.startsWith("/pi-desktop-approval:desktop ")) {
        c.emit({ type: "extension_ui_request", method: "setStatus", statusKey: "pi.desktop.approval", statusText: fields.message.split(" ")[1] });
      }
      if (type === "get_state") return { sessionFile: `/s/${procId}.jsonl`, model: c.model, thinkingLevel: c.thinking };
      if (type === "prompt" && !fields.message.startsWith("/")) setTimeout(() => onPrompt(c, fields.message), 0);
      return {};
    },
  };
  clients.set(procId, c);
  return c;
}

function script(c, message) {
  const tool = (id, name, args, result) => {
    c.emit({ type: "tool_execution_start", toolCallId: id, toolName: name, args });
    c.emit({ type: "tool_execution_end", toolCallId: id, toolName: name, result, isError: false });
  };
  const finish = text => {
    c.emit({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text }], stopReason: "stop" } });
    c.emit({ type: "agent_settled", aborted: false });
  };
  c.emit({ type: "agent_start" });
  if (c.procId.includes("/w")) {
    // Worker: writes a new file and edits one the lead already touched.
    tool("w1", "write", { path: "/w/backend/src/new.js", content: "a\nb\nc" }, { content: [], details:{fileChange:{stats:{add:3,del:0}}} });
    tool("w2", "edit", { path: "src/api.js", edits: [{ oldText: "x", newText: "y" }] }, { content: [], details: { patch: "--- a\n+++ b\n@@\n-x\n+y\n" } });
    c.emit({ type: "tool_execution_start", toolCallId: "w3", toolName: "edit", args: { path: "src/broken.js" } });
    c.emit({ type: "tool_execution_end", toolCallId: "w3", toolName: "edit", result: { content: [] }, isError: true });
    return finish("worker done");
  }
  // Lead: one edit, then hands a modify task to a worker and finishes after its result.
  tool("l1", "edit", { path: "src/api.js" }, { content: [], details: { patch: "--- a\n+++ b\n@@\n+one\n+two\n-old\n" } });
  tool("l2", "read", { path: "README.md" }, { content: [] });
  c.onRespond = () => finish("lead summary");
  c.emit({ type: "extension_ui_request", id: "d1", method: "editor",
    title: JSON.stringify({ piDesktopDispatch: 1, kind: "modify", title: "拆模块", task: "把 api 拆开" }) });
}

test("role settings: project overrides beat role defaults, thinking stays per role", () => {
  agentModels.lead = { model: "p/lead-model", thinking: "high" };
  agentModels.worker = { model: "p/worker-model", thinking: "" };
  setProjectModel("/w/other", "worker", "p/proj-worker");
  expect(agentSetting("lead", PROJECT.path)).toEqual({ model: "p/lead-model", thinking: "high", overridden: false });
  expect(agentSetting("worker", "/w/other")).toEqual({ model: "p/proj-worker", thinking: "", overridden: true });
  expect(agentSetting("hub", "/w/other").model).toBe("");
  expect(JSON.parse(store.get("pi.desktop.agentModels")).projects["/w/other"]).toEqual({ lead: "", worker: "p/proj-worker" });
  setProjectModel("/w/other", "worker", "");
  expect(JSON.parse(store.get("pi.desktop.agentModels")).projects).toEqual({});
  expect(levelsFor({ reasoning: false })).toEqual(["off"]);
  expect(levelsFor({ reasoning: true, thinkingLevelMap: { off: null, minimal: "low" } })).toEqual(["minimal", "low", "medium", "high"]);
});

test("lead and worker run their role's model; changed files and the report list them", async () => {
  const asked = [];
  const reports = [];
  configure({
    createClient,
    model: (role, cwd) => { asked.push([role, cwd]); const key = agentSetting(role, cwd).model.split("/")[1]; return MODELS[key] || null; },
    thinking: (role, cwd) => agentSetting(role, cwd).thinking || null,
    home: () => "/Users/me",
    onReport: (r, text) => reports.push(text),
    load: () => null, save: () => {},
  });
  const r = await startRequirement({ project: PROJECT, requirement: "导出订单", message: "需求：导出订单", title: "导出" });
  for (let i = 0; i < 20 && !reports.length; i++) await tick();

  expect(asked).toEqual([["lead", "/w/backend"], ["worker", "/w/backend"]]);
  const lead = clients.get(`lead-${r.id}`), worker = clients.get(`lead-${r.id}/w1`);
  expect(lead.sent.find(s => s[0] === "set_model")[1]).toEqual({ provider: "p", modelId: "lead-model" });
  expect(lead.sent.find(s => s[0] === "set_thinking_level")[1]).toEqual({ level: "high" });
  expect(worker.sent.find(s => s[0] === "set_model")[1]).toEqual({ provider: "p", modelId: "worker-model" });
  expect(worker.sent.some(s => s[0] === "set_thinking_level")).toBe(false);

  const req = dispatch.requirements[r.id];
  expect(req.status).toBe("done");
  expect(req.model).toBe("Lead · high");
  expect(req.workers[0].model).toBe("Worker · medium");
  // edit + worker edit merge on one path; failed edits and reads are ignored.
  expect(req.files).toEqual([
    { path: "/w/backend/src/api.js", add: 3, del: 2, by: ["项目主控", "执行 agent 1"] },
    { path: "/w/backend/src/new.js", add: 3, del: 0, by: ["执行 agent 1"] },
  ]);
  expect(reports).toHaveLength(1);
  expect(reports[0]).toContain("已回报。");
  expect(reports[0]).toContain("项目主控的汇总：\n\nlead summary");
  expect(reports[0]).toContain("本次修改的文件（2 个）：\n- src/api.js (+3 −2)\n- src/new.js (+3 −0)");
});

test("reading a Windows lead or hub report clears only the matching unread results", () => {
  const base = { project: PROJECT, workers: [], status: "done", unread: true };
  const rows = dispatch.requirements;
  rows.seen1 = { ...base, id: "seen1", sessionFile: null, hubSession: "C:/logs/hub.jsonl" };
  rows.seen2 = { ...base, id: "seen2", sessionFile: "C:/logs/lead2.jsonl", hubSession: "C:/logs/hub.jsonl" };
  rows.seen3 = { ...base, id: "seen3", sessionFile: "C:/other/lead2.jsonl", hubSession: "C:/other/hub.jsonl" };
  try {
    markSeen("C:/logs/worker.jsonl", "lead-seen1-w1");
    expect(rows.seen1.unread).toBe(true);
    markSeen("C:/logs/lead1.jsonl", "lead-seen1");
    expect(rows.seen1.unread).toBe(false);
    expect(rows.seen2.unread).toBe(true);
    const hub = String.raw`\\?\C:\Logs\hub.jsonl`;
    expect(hubSummary(hub).unread).toBe(true);
    markSeen(hub);
    expect(hubSummary(hub).unread).toBe(false);
    expect(rows.seen3.unread).toBe(true);
  } finally {
    for (const key of ["seen1", "seen2", "seen3"]) delete rows[key];
  }
});

test("the sidebar sees the stage, a finished requirement stays new until its row is clicked", async () => {
  for (const old of Object.values(dispatch.requirements)) markSeen(old.sessionFile); // the test above left one unseen
  const stages = [];
  let reported = 0;
  let ownEdit = "";
  configure({
    createClient, model: () => MODELS["lead-model"], thinking: () => null, home: () => "/Users/me",
    onActivity: r => { const l = requirementStage(r).label; if (stages.at(-1) !== l) stages.push(l); if (!r.workers.length && r.activity.startsWith("修改")) ownEdit = l; },
    onReport: () => { reported++; }, load: () => null, save: () => {},
  });
  const r = await startRequirement({ project: PROJECT, requirement: "导出订单", message: "需求：导出订单", title: "导出", hubSession: "/hub/a.jsonl" });
  stages.push(requirementStage(dispatch.requirements[r.id]).label);
  for (let i = 0; i < 20 && !reported; i++) await tick();
  // The lead reads, edits a file itself, hands work to a worker, then checks the result.
  expect(stages).toEqual(["分析", "执行", "验收"]);
  expect(ownEdit).toBe("执行"); // the lead's own edit, before any worker
  const req = dispatch.requirements[r.id];
  expect(requirementStage(req)).toEqual({ label: "已完成", tone: "done" });
  expect(hubSummary("/hub/a.jsonl")).toMatchObject({ label: "已完成", tone: "done", active: false, unread: true });
  expect(req.unread).toBe(true);
  expect(attentionByProject().get(PROJECT.path)).toEqual({ at: req.dispatched, active: false, unread: true });
  markSeen("/hub/a.jsonl"); // its report lands in the hub conversation: opening that covers it
  expect(req.unread).toBe(false);
  expect(attentionByProject().has(PROJECT.path)).toBe(false);

  // Even if its session is already on screen when it ends, it stays new until the row is clicked.
  const again = await startRequirement({ project: PROJECT, requirement: "再导出", message: "需求：再导出", title: "再导出" });
  for (let i = 0; i < 20 && reported < 2; i++) await tick();
  expect(dispatch.requirements[again.id].status).toBe("done");
  expect(dispatch.requirements[again.id].unread).toBe(true);
  markSeen(`/s/lead-${again.id}.jsonl`);
  expect(dispatch.requirements[again.id].unread).toBe(false);

  // A follow-up from another hub conversation: the lead starts over at 分析 and reports there.
  const before = dispatch.requirements[again.id].dispatched;
  await tick();
  await followUp(again.id, "再加一列", { hubSession: "/hub/other.jsonl" });
  const f = dispatch.requirements[again.id];
  expect(requirementStage(f).label).toBe("分析");
  expect(f.hubSession).toBe("/hub/other.jsonl");
  expect(f.dispatched).toBeGreaterThanOrEqual(before);
  for (let i = 0; i < 20 && reported < 3; i++) await tick();
  expect(f.status).toBe("done");
  expect(hubSummary("/hub/other.jsonl")).toMatchObject({ label: "已完成", unread: true });
});

test("read receipts use the lead ID and match Windows hub paths for older records", () => {
  const hub = String.raw`\\?\C:\Sessions\hub.jsonl`;
  const lead = { id: "receipt1", sessionFile: "/old/lead.jsonl", hubSession: hub, status: "done", unread: true, workers: [] };
  const other = { ...lead, id: "receipt2", sessionFile: "/other/lead.jsonl" };
  Object.assign(dispatch.requirements, { receipt1: lead, receipt2: other });
  try {
    markSeen("/new/lead.jsonl", "lead-receipt1-w1");
    expect(dispatch.requirements.receipt1.unread).toBe(true);
    markSeen("/new/lead.jsonl", "lead-receipt1");
    expect(dispatch.requirements.receipt1.unread).toBe(false);
    expect(dispatch.requirements.receipt2.unread).toBe(true);
    const file = "c:/sessions/./hub.jsonl";
    expect(hubSummary(file)?.unread).toBe(true);
    markSeen(file);
    expect(hubSummary(file)?.unread).toBe(false);
  } finally {
    delete dispatch.requirements.receipt1;
    delete dispatch.requirements.receipt2;
  }
});

test("a hub conversation sums up what it sent", () => {
  const base = { project: PROJECT, workers: [], files: [], hubSession: "/hub/b.jsonl" };
  const put = (id, extra) => { dispatch.requirements[id] = { id, ...base, ...extra }; };
  put("h1", { status: "running", phase: "plan", dispatched: 10 });
  expect(hubSummary("/hub/b.jsonl")).toEqual({ label: "分析", tone: "active", active: true, unread: false, at: 10 });
  put("h2", { status: "done", unread: true, dispatched: 30 });
  put("h3", { status: "running", phase: "review", dispatched: 20 });
  expect(hubSummary("/hub/b.jsonl")).toEqual({ label: "1/3 已完成", tone: "active", active: true, unread: true, at: 30 });
  Object.assign(dispatch.requirements.h1, { status: "done" });
  Object.assign(dispatch.requirements.h3, { status: "failed" });
  expect(hubSummary("/hub/b.jsonl")).toMatchObject({ label: "失败", tone: "failed", active: false });
  Object.assign(dispatch.requirements.h3, { status: "done" });
  expect(hubSummary("/hub/b.jsonl").label).toBe("已完成");
  expect(hubSummary("/hub/none.jsonl")).toBeNull();
  for (const id of ["h1", "h2", "h3"]) delete dispatch.requirements[id];
});

test("requirements in one project queue independently, refill slots and cancel queued workers", async () => {
  let snapshot;
  let approval = "ask";
  const modes = client => client.sent.filter(([type, f]) => type === "prompt" && f.message.startsWith("/pi-desktop-approval:desktop ")).map(([, f]) => f.message.split(" ")[1]);
  configure({
    approval: () => approval,
    createClient: id => createClient(id, () => {}),
    model: () => MODELS["lead-model"], load: () => null,
    save: value => { snapshot = value; }, onActivity: () => {}, onReport: () => {},
  });
  const start = workerLimit => startRequirement({ project: PROJECT, requirement: "检查", message: "检查", workerLimit });
  const a = await start(1);
  const b = await start(2);
  const worker = (r, n) => clients.get(`lead-${r.id}/w${n}`);
  const request = (r, id, kind) => clients.get(`lead-${r.id}`).emit({
    type: "extension_ui_request", id, method: "editor",
    title: JSON.stringify({ piDesktopDispatch: 1, kind, task: id }),
  });
  const statuses = r => r.workers.map(w => w.status);
  try {
    request(a, "a1", "modify");
    request(a, "a2", "readonly");
    request(b, "b1", "modify");
    request(b, "b2", "readonly");
    request(b, "b3", "readonly");
    await tick();
    expect(statuses(a)).toEqual(["running", "queued"]);
    expect(statuses(b)).toEqual(["queued", "running", "running"]);
    expect(worker(a, 2)).toBeUndefined();
    approval = "edits";
    await syncDispatchApproval();
    expect(modes(clients.get(`lead-${a.id}`))).toEqual(["ask", "edits"]);
    expect(modes(worker(a, 1))).toEqual(["ask", "edits"]);
    expect(modes(worker(b, 2))).toEqual(["plan"]);
    worker(a, 1).emit({ type: "agent_start" });
    worker(a, 1).emit({ type: "agent_settled" });
    await tick();
    expect(statuses(a)).toEqual(["done", "running"]);
    expect(statuses(b)).toEqual(["queued", "running", "running"]);
    worker(b, 2).emit({ type: "agent_start" });
    worker(b, 2).emit({ type: "agent_settled" });
    await tick();
    expect(statuses(b)).toEqual(["running", "done", "running"]);
    expect(modes(worker(b, 1))).toEqual(["edits"]);
    request(b, "b4", "readonly");
    await stopRequirement(b.id);
    await tick();
    expect(worker(b, 4)).toBeUndefined();
    expect(statuses(b)).toEqual(["stopped", "done", "stopped", "stopped"]);
    expect(snapshot[a.id].workerLimit).toBe(1);
    expect(snapshot[b.id].workerLimit).toBe(2);
  } finally {
    await stopRequirement(a.id);
    await stopRequirement(b.id);
    configure({ approval: () => "full", load: () => null });
  }
});

test("concurrent project leads and workers do not inherit desktop grants from old tasks", async () => {
  const starts = [];
  configure({
    createClient(id) {
      const client = createClient(id, () => {});
      client.start = async opts => { starts.push([id, opts]); };
      return client;
    },
    model: () => MODELS["lead-model"], load: () => null, onActivity: () => {}, onReport: () => {}, save: () => {},
  });
  const start = () => startRequirement({ project: PROJECT, requirement: "检查", message: "检查", computerUse: true });
  const tasks = await Promise.all([start(), start()]);
  try {
    clients.get(`lead-${tasks[0].id}`).emit({ type: "extension_ui_request", id: "w", method: "editor",
      title: JSON.stringify({ piDesktopDispatch: 1, kind: "readonly", task: "调研" }) });
    await tick();
    expect(starts.map(([, opts]) => opts.role)).toEqual(["lead", "lead", "worker"]);
    expect(starts.every(([, opts]) => !("computerUse" in opts))).toBe(true);
  } finally {
    for (const task of tasks) await stopRequirement(task.id);
  }
});

test("an agent's quota report reaches the app", async () => {
  const quotas = [];
  configure({
    createClient: id => createClient(id, c => {
      c.emit({ type: "extension_ui_request", id: "q1", method: "setStatus", statusKey: "pi.desktop.quota", statusText: '{"provider":"p","modelId":"lead-model"}' });
      c.emit({ type: "extension_ui_request", id: "q2", method: "setStatus", statusKey: "other", statusText: "x" });
      c.emit({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "done" }], stopReason: "stop" } });
      c.emit({ type: "agent_settled", aborted: false });
    }),
    model: () => MODELS["lead-model"], thinking: () => null, home: () => "/Users/me",
    onReport: () => {}, onQuota: text => quotas.push(text), load: () => null, save: () => {},
  });
  const r = await startRequirement({ project: PROJECT, requirement: "看余额", message: "需求：看余额", title: "余额" });
  for (let i = 0; i < 20 && dispatch.requirements[r.id].status !== "done"; i++) await tick();
  expect(quotas).toEqual(['{"provider":"p","modelId":"lead-model"}']);
});

test("auto dispatch answers only cards the user would not need to look at", () => {
  const opts = { mode: "auto", workerLimit: 3 };
  const card = { piDesktopHub: "requirement", project: { name: "backend", path: "/w/backend" }, confidence: "high", warnings: [], requirement: " 导出订单 " };
  expect(autoAnswer(card, opts)).toEqual({ action: "start", project: card.project, requirement: "导出订单", workerLimit: 3, auto: true });
  expect(autoAnswer(card, { ...opts, mode: "confirm" })).toBeNull();
  expect(autoAnswer({ ...card, confidence: "medium" }, opts)).toBeNull();
  expect(autoAnswer({ ...card, warnings: ["x.js 要修改，但它不属于 backend。"] }, opts)).toBeNull();
  expect(autoAnswer({ ...card, project: null }, opts)).toBeNull();
  expect(autoAnswer({ piDesktopHub: "new_project", name: "x", requirement: "y" }, opts)).toBeNull();
  dispatch.requirements.known = { id: "known" };
  expect(autoAnswer({ piDesktopHub: "follow_up", target: "known", message: "再加一列" }, opts)).toEqual({ action: "send", message: "再加一列", auto: true });
  expect(autoAnswer({ piDesktopHub: "follow_up", target: "gone", message: "再加一列" }, opts)).toBeNull();
  delete dispatch.requirements.known;
});

test("the lead's published steps reach the requirement and are kept", async () => {
  let saved = null;
  configure({
    createClient: id => createClient(id, c => {
      c.emit({ type: "tool_execution_start", toolCallId: "p1", toolName: "update_plan", args: { steps: [
        { title: "读取订单接口", status: "done" }, { title: "加导出按钮\n细节", status: "in_progress" }, { title: "验证", status: "weird" }, { title: " ", status: "pending" },
      ] } });
      c.emit({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "done" }], stopReason: "stop" } });
      c.emit({ type: "agent_settled", aborted: false });
    }),
    model: () => MODELS["lead-model"], thinking: () => null, home: () => "/Users/me",
    onReport: () => {}, load: () => null, save: all => { saved = all; },
  });
  const r = await startRequirement({ project: PROJECT, requirement: "导出订单", message: "需求：导出订单", title: "导出" });
  for (let i = 0; i < 20 && dispatch.requirements[r.id].status !== "done"; i++) await tick();
  const plan = [{ title: "读取订单接口", status: "done" }, { title: "加导出按钮", status: "in_progress" }, { title: "验证", status: "pending" }];
  expect(dispatch.requirements[r.id].plan).toEqual(plan);
  expect(dispatch.requirements[r.id].phase).toBe("exec");
  expect(saved[r.id].plan).toEqual(plan);
  expect(planFrom({ steps: "x" })).toEqual([]);
});

test("two requirements in one project: a file one is changing waits for the other to end", async () => {
  const activity = [];
  configure({
    createClient: id => createClient(id, () => {}),
    model: () => MODELS["lead-model"], load: () => null, save: () => {},
    onActivity: r => activity.push(r.lockWait), onReport: () => {},
  });
  const start = () => startRequirement({ project: PROJECT, requirement: "改", message: "改", title: "首页" });
  const a = await start(), b = await start();
  const lead = r => clients.get(`lead-${r.id}`);
  const lock = (r, id, op, file) => lead(r).emit({ type: "extension_ui_request", id, method: "input",
    title: JSON.stringify({ piDesktopLock: 1, op, path: `/w/backend/${file}` }) });
  const reply = (r, id) => lead(r).responses.filter(x => x.id === id).map(x => JSON.parse(x.fields.value));
  try {
    lock(a, "a1", "write", "src/app.js");
    await tick();
    expect(reply(a, "a1")).toEqual([{ ok: true }]);
    lock(b, "b1", "read", "src/app.js");
    lock(b, "b2", "write", "src/app.js");
    lock(b, "b3", "write", "src/other.js");
    await tick();
    expect(reply(b, "b1")).toEqual([{ lockedBy: `需求 ${a.id}「首页」` }]);
    expect(reply(b, "b2")).toEqual([]); // waiting
    expect(reply(b, "b3")).toEqual([{ ok: true }]);
    expect(b.lockWait).toEqual([{ path: "src/app.js", title: "首页" }]);
    expect(dispatch.requests.some(q => q.requirementId === b.id)).toBe(false); // not a question for the user

    lead(a).emit({ type: "agent_start" });
    lead(a).emit({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "done" }], stopReason: "stop" } });
    lead(a).emit({ type: "agent_settled", aborted: false });
    await tick();
    expect(a.status).toBe("done");
    expect(reply(b, "b2")).toEqual([{ ok: true, changed: `需求 ${a.id}「首页」` }]);
    expect(b.lockWait).toEqual([]);
  } finally {
    await stopRequirement(a.id);
    await stopRequirement(b.id);
  }
});
