// Folding a finished turn's working steps into one row.
import { expect, test } from "bun:test";
import { durationText, finalReplies, foldPlan } from "../src/lib/steps.js";

let k = 0;
const user = (text, timestamp) => ({ _k: ++k, role: "user", content: text, timestamp });
const assistant = (blocks, extra = {}) => ({ _k: ++k, role: "assistant", content: blocks, ...extra });
const call = (id, name = "read") => ({ type: "toolCall", id, name, arguments: {} });

test("a finished turn folds its steps; the answer stays", () => {
  const q = user("改一下", 1000);
  const a1 = assistant([{ type: "thinking", thinking: "想想" }, { type: "text", text: "我先看文件" }, call("t1"), call("t2", "bash")], { timestamp: 2000 });
  const a2 = assistant([call("t3", "edit")], { timestamp: 5000 });
  const a3 = assistant([{ type: "text", text: "改好了" }], { timestamp: 134000 });
  const { turns, fold } = foldPlan([q, a1, a2, a3], { t2: { isError: true } });
  expect(turns.get(a1)).toEqual({ key: a1._k, tools: 3, thinking: 1, notes: 1, failed: 1, ms: 133000 });
  expect(fold.get(a1)).toEqual({ mode: "all", empty: true, turn: a1._k });
  expect(fold.get(a2).empty).toBe(true);
  expect(fold.get(a3)).toEqual({ mode: "steps", empty: false, turn: a1._k });
});

test("the turn still running is left open, earlier ones fold", () => {
  const first = [user("a", 1), assistant([call("x")]), assistant([{ type: "text", text: "done" }])];
  const running = [user("b", 2), assistant([call("y")])];
  const { turns } = foldPlan([...first, ...running], {}, { live: true });
  expect([...turns.keys()]).toEqual([first[1]]);
  expect(foldPlan([...first, ...running]).turns.size).toBe(2);
});

test("hub cards, errors and plain answers are not folded away", () => {
  const card = assistant([call("c", "propose_requirement")]);
  const error = assistant([call("r")], { stopReason: "error" });
  const answer = assistant([{ type: "text", text: "好的" }]);
  const { turns, fold } = foldPlan([user("q"), card, error, answer]);
  expect(fold.get(card).empty).toBe(false);
  expect(fold.get(error).empty).toBe(false);
  expect(turns.get(card).tools).toBe(1);
  // A turn with nothing but its answer has no fold row.
  expect(foldPlan([user("hi"), assistant([{ type: "text", text: "hello" }])]).turns.size).toBe(0);
});

test("durations read naturally", () => {
  expect(durationText(400)).toBe("");
  expect(durationText(42000)).toBe("42 秒");
  expect(durationText(133000)).toBe("2 分 13 秒");
  expect(durationText(120000)).toBe("2 分");
  expect(durationText(3_780_000)).toBe("1 小时 3 分");
});

test("compact mode groups running tools while keeping the current narration and previous answers", () => {
  const old = assistant([{type:"text",text:"Old answer"}],{stopReason:"stop"});
  const work = assistant([{type:"text",text:"Checking"},call("a"),call("b","bash")],{stopReason:"toolUse"});
  const asking = assistant([call("c","ask_user")],{stopReason:"toolUse"});
  const messages = [user("old"), old, user("new"),work,asking];
  const compact = foldPlan(messages,{}, {live:true,compact:true});
  expect(compact.turns.get(work)).toMatchObject({tools:3,live:true});
  expect(compact.fold.get(work).mode).toBe("steps");
  expect([...finalReplies(messages,true)]).toEqual([old]);
  const last = assistant([{type:"text",text:"Done"}],{stopReason:"stop"});
  expect([...finalReplies([...messages,last],true)]).toEqual([old]);
  expect([...finalReplies([...messages,last],false)]).toEqual([old,last]);
  expect([...finalReplies(messages,false)]).toEqual([old]);
});
