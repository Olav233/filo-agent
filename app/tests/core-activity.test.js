import { expect, test } from "bun:test";
import * as activity from "../src/lib/coreActivity.js";
import { currentRound, otherNotices, permissionSubject, requirementRows, retryableRound, roundTitle } from "../src/lib/coreActivity.js";

test("project navigation keeps the source hub and isolates unrelated conversations", () => {
  const rows = [{ id:"req", hubThreadId:"origin", leadThreadId:"lead",
    followUps:[{id:"f", hubThreadId:"follow"}],
    workers:[{threadId:"initial"}, {threadId:"later", followUpId:"f"}] }];
  const from = (role, threadId, preferred) => activity.requirementHubId({role, threadId}, rows, preferred);
  expect(from("hub", "other", "origin")).toBe("other");
  expect(from("lead", "lead", "follow")).toBe("follow");
  expect(from("lead", "lead", "other")).toBe("origin");
  expect(from("worker", "initial", "follow")).toBe("origin");
  expect(from("worker", "later", "origin")).toBe("follow");
  expect(from("worker", "independent", "origin")).toBeNull();
  expect(from("act", "manual", "origin")).toBeNull();
  expect(from("chat", "chat", "follow")).toBeNull();
  expect(activity.requirementHubId(null, rows, "origin")).toBeNull();
});

test("only a new background completion without a project report refreshes the quota", () => {
  const running = { status:"running" };
  const done = { status:"done", role:"act", unread:true };
  expect(activity.finishedBackgroundThread(running, done)).toBe(true);
  expect(activity.finishedBackgroundThread(running, { ...done, role:"chat", status:"failed" })).toBe(true);
  for (const current of [{ ...done, unread:false }, { ...done, role:"worker" }, { ...done, role:"lead" },
    { ...done, role:"hub" }, { ...done, status:"aborted" }]) {
    expect(activity.finishedBackgroundThread(running, current)).toBe(false);
  }
  expect(activity.finishedBackgroundThread(done, done)).toBe(false);
  expect(activity.finishedBackgroundThread(undefined, done)).toBe(false);
});

const tr = (template, ...args) => template.replace(/\{(\d+)\}/g, (_, i) => String(args[i]));
const sample = { id: "req", hubThreadId: "hub", leadThreadId: "lead", phase: "exec", status: "running",
  activity:{tool:"write",path:"one.txt"}, lastEventAt:1000, created:1, workers:[{ threadId:"worker", status:"running" }] };
const lock = { method:"tool/permission", params:{threadId:"worker"}, waiting:"file-lock",
  lock:{title:"Other",holderId:"other",path:"one.txt"} };
const user = { method:"tool/permission", params:{threadId:"lead"}, waiting:"answer" };
test("live activity gives decisions priority over waits and idle time", () => {
  const { requirementStatusLine, orderPermissions } = activity;
  expect(orderPermissions([lock,user])).toEqual([user,lock]);
  expect(requirementStatusLine(sample, [], [], tr, 180999)).toBe("修改 one.txt");
  expect(requirementStatusLine(sample, [], [], tr, 181000)).toBe("修改 one.txt · 3 分钟没有新动作");
  expect(requirementStatusLine(sample, [lock], [{id:"other",title:"Other job"}],tr,181000)).toBe("等待「Other job」改完 one.txt");
  expect(requirementStatusLine(sample, [lock,user], [],tr,181000)).toBe("等待你确认");
  expect(requirementStatusLine({...sample,status:"done"}, [lock],[],tr,181000)).toBe("");
  expect(requirementStatusLine({...sample,phase:"review",activity:null}, [],[],tr,1000)).toBe("正在验收");
});
test("sidebar mirrors the live round, pending decisions and reports across hubs", () => {
  const { sessionActivity } = activity;
  const other = {...sample,id:"two",leadThreadId:"lead2",workers:[],status:"done",created:2};
  const threads=[{threadId:"lead",unread:false},{threadId:"hub",unread:true}];
  let rows=sessionActivity(threads,[sample,other],[lock],tr);
  expect(rows.get("hub")).toMatchObject({active:true,at:2,stage:{label:"1/2"}});
  expect(rows.get("lead").stage.label).toBe("执行");
  expect(rows.get("worker")?.waiting).toBeFalsy();
  const question={question:{role:"lead"},params:{threadId:"lead"}};
  rows=sessionActivity(threads,[sample],[question],tr);
  for(const id of ["hub","lead"])expect(rows.get(id)).toMatchObject({waiting:true,stage:{label:"待确认"}});
  const follow = {...sample,phase:"review",initialResult:{status:"done",phase:"plan"},
    followUps:[{hubThreadId:"follow",created:3,status:"running",phase:"review"}]};
  rows=sessionActivity(threads,[follow],[{draft:{hubThreadId:"pending"}}],tr);
  expect(rows.get("hub")).toMatchObject({active:false,stage:{label:"已完成"}});
  expect(rows.get("follow")).toMatchObject({active:true,at:3,stage:{label:"验收"}});
  expect(rows.get("pending")?.waiting).toBe(true);
  expect(sessionActivity(threads, [{...sample,status:"done"}], [],tr).get("lead")?.stage).toBeFalsy();
});

test("an interrupted conversation remains visible even without an active requirement", () => {
  const threads = [{threadId:"hub", status:"done", unread:true}, {threadId:"act", status:"interrupted"}];
  const rows = activity.sessionActivity(threads, [{...sample,status:"done"},{...sample,id:"other",status:"interrupted"}], [], tr);
  expect(rows.get("hub").stage).toEqual({label:"中断", tone:"interrupted"});
  expect(rows.get("act")).toMatchObject({active:false, waiting:false, stage:{label:"中断", tone:"interrupted"}});
  expect(activity.sessionActivity([{threadId:"act", status:"running"}], [], [], tr).get("act")?.stage).toBeFalsy();
});

test("opening a thread acknowledges only the returned read state and keeps queued input out of the sidebar", () => {
  const before = {threadId:"lead", name:"Lab", role:"lead", unread:true, status:"interrupted",
    sessionRef:"lead.jsonl", projectId:"p", modelFallback:{reason:"last turn"}, retry:{attempt:1}};
  const snapshot = {threadId:"lead", unread:false, opened:false, modified:52, items:[{text:"result"}],
    queue:{steering:[{input:[{text:"draft"}]}]}, shell:null};
  const after = activity.openedThreadSummary(before, "lead", snapshot);
  expect(after).toMatchObject({threadId:"lead", unread:false, modified:52, role:"lead",
    projectId:"p", name:"Lab", status:"interrupted", modelFallback:null, retry:null});
  for (const key of ["queue","items","shell","opened"]) expect(after).not.toHaveProperty(key);
  expect(before.unread).toBe(true);
  expect(activity.openedThreadSummary(before, "lead", {thread:{unread:false}}).unread).toBe(false);
  expect(activity.openedThreadSummary(before, "lead", {}).unread).toBe(true);
});

test("a requirement round says how long it ran, or has run so far", () => {
  const tr = (text, ...values) => text.replace(/\{(\d+)\}/g, (_, i) => String(values[i]));
  const start = 1_000_000;
  expect(activity.elapsedLabel(start, start + 45_000, 0, tr)).toBe("45 秒");
  expect(activity.elapsedLabel(start, start + 192_000, 0, tr)).toBe("3 分 12 秒");
  expect(activity.elapsedLabel(start, start + 12 * 60_000 + 5_000, 0, tr)).toBe("12 分");
  expect(activity.elapsedLabel(start, start + 65 * 60_000, 0, tr)).toBe("1 小时 5 分");
  // Still running: measured up to now.
  expect(activity.elapsedLabel(start, null, start + 30_000, tr)).toBe("30 秒");
  // No start, or a clock that went backwards.
  expect(activity.elapsedLabel(undefined, null, start, tr)).toBe("");
  expect(activity.elapsedLabel(start, start - 5_000, 0, tr)).toBe("0 秒");
});

test("one row stands for a requirement: its latest round heads it, and all of them are named in order", () => {
  const card = (id, key, status, compact = true) => ({ id, cardKey:key, status, compact, title:key, requirementTitle:"T" + id });
  const rows = requirementRows([card(1,"a","failed"), card(2,"x","done",false), card(1,"b","done"), card(1,"c","running",false), card(1,"d","queued")]);
  expect(rows.map(row => [row.id, row.title, row.head.cardKey, row.rounds.map(round => [round.card.cardKey, round.title])]))
    .toEqual([["1","T1","c",[["a","T1"],["b","b"],["c","c"],["d","d"]]], ["2","T2","x",[["x","T2"]]]]);
  // A retry replaces the try before it and keeps that round's name and number.
  const [retried] = requirementRows([card(1,"a","done"), card(1,"b","failed"), { ...card(1,"c","running",false), retry:true }]);
  expect(retried.rounds.map(round => [round.card.cardKey, round.title])).toEqual([["a","T1"],["c","b"]]);
  const [first] = requirementRows([card(1,"a","failed"), { ...card(1,"b","running",false), retry:true }]);
  expect(first.rounds.map(round => [round.card.cardKey, round.title])).toEqual([["b","T1"]]);
});

test("the title bar counts requirements, not rounds, and what needs the user comes first", () => {
  const card = (id, status, more) => ({ id, cardKey:id + status, status, compact:false, title:id, leadThreadId:"lead" + id, workers:[], ...more });
  const cards = [card("a","done"), card("b","running"), card("c","failed",{compact:true}), card("c","running"), card("d","running"), card("e","done",{answer:true})];
  const ask = { ...user, params:{ threadId:"leadd" } };
  expect(activity.requirementTally(cards, [])).toEqual([["running",3],["done",2]]);
  expect(activity.requirementTally(cards, [ask])).toEqual([["wait",1],["running",2],["done",2]]);
  expect(activity.requirementTally([], [])).toEqual([]);
});

test("only the last round of an idle requirement that did not finish can be retried", () => {
  const failed = { status:"failed" }, done = { status:"done" };
  expect(retryableRound({ status:"failed", initialResult:failed }, failed)).toBe(true);
  expect(retryableRound({ status:"done", initialResult:failed, followUps:[done] }, failed)).toBe(false);
  expect(retryableRound({ status:"done", initialResult:failed, followUps:[done] }, done)).toBe(false);
  expect(retryableRound({ status:"interrupted", followUps:[failed] }, failed)).toBe(true);
  expect(retryableRound({ status:"running", followUps:[failed] }, failed)).toBe(false);
  expect(retryableRound(null, null)).toBe(false);
});

test("a round saved without a title is named by the first clause that says something", () => {
  expect(roundTitle({ title:"补来源", requirement:"x" })).toBe("补来源");
  expect(roundTitle({ requirement:"好，再检查一次链接，谢谢\n第二行" })).toBe("再检查一次链接");
  expect(roundTitle({ requirement:"继续" }, "网页")).toBe("继续");
  expect(roundTitle({}, "网页")).toBe("网页");
});

test("a round's steps say where it is, and where it stopped", () => {
  const { planPosition, planStates, requirementStatusLine } = activity;
  const plan = ["done","in_progress","pending"].map((status,i) => ({ title:"S"+(i+1), status }));
  const at = (status, steps = plan) => { const list = planStates({ status, plan:steps }); return [list.map(s => s.state).join(" "), planPosition(list)]; };
  expect(at("running")).toEqual(["done now next", 1]);
  expect(at("failed")).toEqual(["done fail next", 1]);
  expect(at("stopped")).toEqual(["done halt next", 1]);
  expect(at("interrupted")).toEqual(["done halt next", 1]);
  expect(at("done")).toEqual(["done done next", 2]);
  // Between two steps the next one stands for the work; nothing is left once all are done.
  expect(at("running", [plan[0], plan[2]])).toEqual(["done next", 1]);
  expect(at("running", [plan[0]])).toEqual(["done", -1]);
  expect(at("running", null)).toEqual(["", -1]);

  // Beside a step the line leaves out the stage and the bookkeeping, never a wait or a quiet spell.
  const line = (more, now = 1000) => requirementStatusLine({ ...sample, lastEventAt:1000, activity:null, ...more }, [], [], tr, now, true);
  expect(line({})).toBe("");
  expect(line({ activity:{ tool:"update_plan" } })).toBe("");
  expect(line({ activity:{ tool:"edit", path:"one.txt" } })).toBe("修改 one.txt");
  expect(line({}, 181000)).toBe("3 分钟没有新动作");
  expect(requirementStatusLine(sample, [user], [], tr, 1000, true)).toBe("等待你确认");
});

test("projects idle for three days step back, never the latest three or one that needs the user", () => {
  const { olderProjects, projectActivityAt } = activity;
  const day = 86400000, now = 100 * day;
  const project = (key, days, keep = false) => ({ key, at: now - days * day, keep });
  const older = projects => [...olderProjects(projects, now)];
  expect(older([project("a", 9), project("b", 1), project("c", 4), project("d", 2), project("e", 0)])).toEqual(["a", "c"]);
  expect(older([project("a", 9, true), project("b", 1), project("c", 4), project("d", 2), project("e", 0)])).toEqual(["c"]);
  // Back after weeks, the conversation still shows what it worked on last.
  expect(older([project("a", 30), project("b", 21), project("c", 20), project("d", 40)])).toEqual(["d"]);
  expect(older([project("a", 30), project("b", 21), project("c", 20)])).toEqual([]);
  expect(older([project("a", 3), project("b", 1), project("c", 1), project("d", 1)])).toEqual([]);

  const cards = [{ leadThreadId: "l", created: 10, started: 20, ended: 30 }, { leadThreadId: "l", created: 40, started: null, ended: NaN }];
  expect(projectActivityAt(cards, [])).toBe(40);
  expect(projectActivityAt(cards, [{ threadId: "l", modified: 90 }, { threadId: "other", modified: 99 }])).toBe(90);
  expect(projectActivityAt(cards, [{ threadId: "l", modified: "1970-01-01T00:00:01.000Z" }])).toBe(1000);
});

test("news from other conversations: what needs the user first, then what ended unseen", () => {
  const threads = ["h1", "h2", "h3", "h4", "gone"].map(threadId => ({ threadId, archived: threadId === "gone" }));
  const row = (id, hubThreadId, extra) => ({ id, hubThreadId, leadThreadId: "lead-" + id, title: "T" + id, project: { name: "P" + id }, createdAt: 100, ...extra });
  const requirements = [
    row("a", "h1", { status: "done", finishedAt: 900, summary: "ok" }),
    row("b", "h2", { status: "failed", finishedAt: 800, summary: "**额度**用完\nmore" }),
    row("c", "h3", { status: "running" }),
    row("d", "h4", { status: "done", finishedAt: 40 }),
    row("e", "gone", { status: "done", finishedAt: 900 }),
    row("f", "h4", { status: "stopped", finishedAt: 900 }),
  ];
  const request = { id: 7, method: "tool/permission", params: { threadId: "lead-c", tool: "bash", input: { command: "npm test" } } };
  const news = (over = {}) => otherNotices({ requirements, requests: [request], threads, here: "x", seen: new Set(), since: 50, now: 1000, ...over });
  expect(news().map(n => [n.kind, n.cardKey, n.body, !!n.retry])).toEqual([["wait", "c:initial", "npm test", false], ["failed", "b:initial", "额度用完", true], ["done", "a:initial", "Ta", false]]);
  // The conversation in front, its project conversation and what was looked at stay out.
  expect(news({ here: "h1" }).map(n => n.id)).toEqual(["c", "b"]);
  expect(news({ here: "lead-c" }).map(n => n.id)).toEqual(["b", "a"]);
  expect(news({ seen: new Set(["b:initial"]) }).map(n => n.id)).toEqual(["c", "a"]);
  // What takes more to judge is asked above the composer, with everything it needs.
  for (const more of [{ params: { ...request.params, scope: "outside" } }, { params: { ...request.params, outside: true } }, { browser: { action: "click" } }])
    expect(news({ requests: [{ ...request, ...more }] }).map(n => n.id)).toEqual(["b", "a"]);
});

test("a requirement is stood for by the round at work, not by one queued behind it", () => {
  const row = { id: "r", title: "First", hubThreadId: "h1", status: "running", initialResult: { status: "done", finished: 5 }, followUps: [
    { id: 1, hubThreadId: "h2", status: "running", title: "Second" }, { id: 2, hubThreadId: "h1", status: "queued", title: "Third" }] };
  expect(currentRound(row)).toMatchObject({ cardKey: "r:follow:1", hubThreadId: "h2", title: "Second" });
  expect(currentRound({ ...row, followUps: [] })).toMatchObject({ cardKey: "r:initial", title: "First", finished: 5 });
});

test("a permission names its command, else its files", () => {
  expect(permissionSubject({ params: { tool: "bash", input: { command: "ls" } } })).toBe("ls");
  expect(permissionSubject({ params: { tool: "edit", kind: "files", paths: ["a.js", "b.js"] } })).toBe("a.js\nb.js");
  expect(permissionSubject({ params: { tool: "write", kind: "files", input: { path: "c.js" } } })).toBe("c.js");
  expect(permissionSubject({ params: { tool: "mcp__x__y", input: { q: 1 } } })).toBe('mcp__x__y {"q":1}');
});
