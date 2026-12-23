import { expect, test } from "bun:test";
import { desktopStream } from "../desktop-stream.js";

function fixture() {
  const sent = [], timers = new Set();
  const stream = desktopStream((method, params) => sent.push({method, params}), {
    schedule(fn, delay) { expect(delay).toBe(30); timers.add(fn); return fn; },
    cancel(fn) { timers.delete(fn); },
  });
  const tick = () => { for (const fn of [...timers]) { timers.delete(fn); fn(); } };
  const delta = fields => stream.emit("item/delta", {threadId:"t",turnId:"a",itemId:"m",...fields});
  return {stream,sent,tick,delta,timers};
}

test("desktop streaming is negotiated and preserves fields and event order", () => {
  const {stream,sent,tick,delta} = fixture();
  delta({text:"legacy"});
  expect(sent.shift().params.streamSeq).toBeUndefined();
  stream.subscribe(true);
  for (let i=0;i<1000;i++) delta({reasoning:"甲"});
  delta({text:"A"}); delta({text:"B"});
  expect(sent).toHaveLength(0);
  tick();
  expect(sent.shift().params).toMatchObject({reasoning:"甲".repeat(1000),text:"AB",streamSeq:1});
  delta({itemId:"tool",toolArgs:"{"}); delta({itemId:"tool",toolArgs:"}"});
  delta({threadId:"other",text:"separate"});
  stream.emit("item/completed",{});
  tick();
  expect(sent.map(e=>e.method)).toEqual(["item/delta","item/delta","item/completed"]);
  expect(sent[0].params.toolArgs).toBe("{}");
  expect(sent[1].params.text).toBe("separate");
});

test("a stalled renderer limits sends, then resumes with the exact suffix", () => {
  const {stream,sent,tick,delta,timers} = fixture();
  stream.subscribe(true);
  for (let i=0;i<200;i++) { delta({text:"x"}); tick(); }
  expect(sent).toHaveLength(2);
  expect(timers.size).toBe(0);
  stream.ack(999); tick();
  expect(sent).toHaveLength(2);
  stream.ack(2); tick();
  expect(sent.map(e=>e.params.text).join("")).toBe("x".repeat(200));
  stream.ack(1);
  delta({text:"new"}); tick();
  delta({text:"last"}); tick();
  stream.emit("turn/settled",{});
  expect(sent.slice(-2).map(e=>e.params.text || e.method)).toEqual(["last","turn/settled"]);
  stream.subscribe(true);
  delta({text:"resubscribed"}); tick();
  expect(sent.at(-1).params.text).toBe("resubscribed");
});
