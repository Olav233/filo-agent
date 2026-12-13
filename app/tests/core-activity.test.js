import { expect, test } from "bun:test";
import * as activity from "../src/lib/coreActivity.js";
import { earlyCompactionDue } from "../src/lib/coreActivity.js";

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

test("the optional desktop limit applies only to current, complete usage statistics", () => {
  for (const percent of [70, 80, 90]) {
    const at = tokens => ({ contextUsage: { tokens, contextWindow: 101 } });
    expect(earlyCompactionDue(String(percent), at(percent))).toBe(false);
    expect(earlyCompactionDue(String(percent), at(percent + 1))).toBe(true);
    expect(earlyCompactionDue("engine", at(101))).toBe(false);
    expect(earlyCompactionDue("70", null)).toBe(false);
    expect(earlyCompactionDue("80", at(NaN))).toBe(false);
    expect(earlyCompactionDue("80", { contextUsage: { tokens: 1, contextWindow: 0 } })).toBe(false);
  }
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
  expect(rows.get("hub")).toMatchObject({active:true,at:2,stage:{label:"1/2 已回报"}});
  expect(rows.get("lead").stage.label).toBe("执行");
  expect(rows.get("worker")?.waiting).toBeFalsy();
  const question={question:{role:"lead"},params:{threadId:"lead"}};
  rows=sessionActivity(threads,[sample],[question],tr);
  for(const id of ["hub","lead"])expect(rows.get(id)).toMatchObject({waiting:true,stage:{label:"待确认"}});
  const follow = {...sample,phase:"review",initialResult:{status:"done",phase:"plan"},
    followUps:[{hubThreadId:"follow",created:3,status:"running",phase:"review"}]};
  rows=sessionActivity(threads,[follow],[{draft:{hubThreadId:"pending"}}],tr);
  expect(rows.get("hub")).toMatchObject({active:false,stage:{label:"已回报"}});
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
