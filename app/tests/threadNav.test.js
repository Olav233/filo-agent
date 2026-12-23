import { expect, test } from "bun:test";
import { coreReportReply, navTurns, plain, reportPage, reportTargets, splitNextSteps } from "../src/lib/threadNav.js";
import { nextSteps } from "../../core/dispatch.js";

test("report links stay with each round, including identical reports in older history", () => {
  const report = (id, itemId, summary) => ({ _k: "msg-" + itemId, itemId, role: "user",
    content: [{ type:"text", text:"项目回报 " + id + "\nProject · Title\n\n" + summary }] });
  const card = (cardKey, extra = {}) => ({ id:"r", cardKey, summary:"Done", delivery:"submitted", ...extra });
  const targets = reportTargets([
    card("first"), card("missing", { reportItemId:"gone" }), card("second"),
    card("pending", { delivery:"pending" }), card("latest", { reportItemId:"last" }),
    card("other", { id:"s" }), card("unavailable", { delivery:"unavailable" }),
  ], [report("r","long","Done again"), report("s","s1","Done"), report("r","a","Done"),
    report("r","b","Done\n\n未加载的技能 notes"), report("r","last","Done")]);
  expect(Object.fromEntries(targets)).toEqual({ first:"msg-a", second:"msg-b", latest:"msg-last", other:"msg-s1" });
});

test("a reply filed by core reads as the user's own words", () => {
  const text = "回复需求 r1\nExample · Crab page\n> 已更新页面\n\n表格再宽一点\n\n> 引用别人的话";
  expect(coreReportReply(text)).toEqual({ id:"r1", label:"Example · Crab page", quote:"已更新页面", body:"表格再宽一点\n\n> 引用别人的话" });
  expect(navTurns([{ _k:1, role:"user", content:text }])[0].question).toStartWith("表格再宽一点");
  expect(coreReportReply("回复需求方的邮件")).toBeNull();
  // Words added to a round still running have no report to quote.
  expect(coreReportReply("回复需求 r1\nExample · Crab page\n\n标题不要动\n\n> 引用")).toEqual(
    { id:"r1", label:"Example · Crab page", quote:undefined, body:"标题不要动\n\n> 引用" });
});

test("one turn per question, with the start of its answer", () => {
  const turns = navTurns([
    { _k: 1, role: "user", content: "pi 官方就是用 **macOS** 的钥匙串的是吧" },
    { _k: 2, role: "assistant", content: [{ type: "thinking", thinking: "x" }, { type: "toolCall", name: "read" }] },
    { _k: 3, role: "assistant", content: [{ type: "text", text: "不是。默认保存在 `~/.pi/agent/auth.json`。\n\n```js\ncode()\n```\n更多见 [文档](https://x)" }] },
    { _k: 4, role: "user", content: "[项目回报] 需求 abc 已完成" },
    { _k: 5, role: "user", content: [{ type: "image" }] },
    { _k: 6, role: "user", content: "看看这个\n\n@src/a.js" },
  ]);
  expect(turns.map(t => t.key)).toEqual([1, 5, 6]);
  expect(turns[0]).toEqual({ key: 1, question: "pi 官方就是用 macOS 的钥匙串的是吧", answer: "不是。默认保存在 ~/.pi/agent/auth.json。 更多见 文档" });
  expect(turns[1].question).toBe("[图片]");
  expect(turns[2].question).toBe("看看这个");
  expect(plain("# 标题\n- 项 *粗*")).toBe("标题 项 粗");
});

test("the closing steps leave the report only when every one is offered as a button", () => {
  const report = "Built.\n\n### 下一步建议\n\n1. **补充来源**：便于[核对](a.md)。\n   先看表格。\n2. **加暗色模式**\n\n未加载的技能 x";
  expect(splitNextSteps(report, 2)).toEqual({ body:"Built.\n\n未加载的技能 x", steps:["便于[核对](a.md)。\n先看表格。", ""] });
  expect(splitNextSteps(report, 3)).toEqual({ body:report, steps:[] });
  expect(splitNextSteps(report, 0)).toEqual({ body:report, steps:[] });
  // The same list core reads its buttons from.
  expect(nextSteps(report).map(step => step.title)).toEqual(["补充来源", "加暗色模式"]);
});

test("a report opens the page its round wrote", () => {
  const file = (path, add = 1, del = 0) => ({ path, add, del });
  expect(reportPage([file("/p/a.css"), file("/p/about.html"), file("/p/index.html")]).path).toBe("/p/index.html");
  expect(reportPage([file("/p/index.html", 0, 9), file("/p/b.htm", null, null)]).path).toBe("/p/b.htm");
  expect(reportPage([file("/p/a.js")])).toBe(null);
  expect(reportPage(undefined)).toBe(null);
});
