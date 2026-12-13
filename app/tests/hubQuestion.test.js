// The hub's multiple-choice question (ask_user) and how a 动手 handoff stays out of sight.
import { expect, test } from "bun:test";
import { questionCard, answerText } from "../src-tauri/desktop/hub.js";
import { IDEA_HEAD, ideaHandoff, isIdeaHandoff, handoffPreview } from "../src/lib/makeReal.js";
import { foldPlan } from "../src/lib/steps.js";

test("a question card keeps up to five distinct options and leaves 其他 to the app", () => {
  const card = questionCard({ question: " 接下来做什么？ ", options: [{ label: "做原型", description: "生成页面" }, "写文档", { label: "写文档" }, { label: "其他" }, { label: "" }] });
  expect(card).toEqual({ piDesktopHub: "question", question: "接下来做什么？", multiple: false, options: [{ label: "做原型", description: "生成页面", recommended: false }, { label: "写文档", description: "", recommended: false }] });
});

test("checkbox questions keep every recommendation; a single choice keeps only the first", () => {
  const options = [{ label: "qsort", recommended: true }, { label: "冒泡" }, { label: "基数", recommended: true }];
  expect(questionCard({ question: "实现哪种？", multiple: true, options }).options.map(o => o.recommended)).toEqual([true, false, true]);
  expect(questionCard({ question: "实现哪种？", options }).options.map(o => o.recommended)).toEqual([true, false, false]);
});

test("the hub learns the choice, a written answer, or a skip", () => {
  expect(answerText(JSON.stringify({ action: "answer", choice: "做原型" }))).toStartWith("用户选择了「做原型」");
  expect(answerText(JSON.stringify({ action: "answer", note: "先改登录页" }))).toStartWith("用户的回答：先改登录页");
  expect(answerText(JSON.stringify({ action: "answer", choices: ["qsort", "基数排序"] }))).toStartWith("用户选择了「qsort」「基数排序」，都要做");
  expect(answerText(JSON.stringify({ action: "answer", choices: ["qsort"], note: "用 C99" }))).toBe("用户选择了「qsort」。补充：用 C99。按这个决定继续：需求清楚了就提出需求卡，不要重复提问。");
  expect(answerText(JSON.stringify({ action: "skip" }))).toStartWith("用户跳过了这个问题");
  expect(answerText(undefined)).toStartWith("用户关闭了问题");
});

test("the handoff message is recognised and kept out of the session list title", () => {
  const messages = [{ role: "user", content: "做个登录页" }, { role: "assistant", content: [{ type: "text", text: "可以这样做" }] }];
  const { text } = ideaHandoff(messages, messages[1], "/c");
  expect(isIdeaHandoff({ role: "user", content: [{ type: "text", text }] })).toBe(true);
  expect(isIdeaHandoff({ role: "user", content: "做个登录页" })).toBe(false);
  expect(handoffPreview(IDEA_HEAD + " 用户： 做个登录页")).toBe("做个登录页");
  expect(handoffPreview("普通标题")).toBe("普通标题");
});

test("an answered question stays visible when a turn's steps fold", () => {
  const call = { type: "toolCall", id: "q1", name: "ask_user", arguments: { question: "做什么？" } };
  const messages = [{ role: "user", content: "x", _k: 1 }, { role: "assistant", content: [call], _k: 2 }, { role: "assistant", content: [{ type: "text", text: "好的" }], _k: 3 }];
  const { fold } = foldPlan(messages, { q1: { role: "toolResult", content: [] } });
  expect(fold.get(messages[1])?.empty).not.toBe(true);
});
