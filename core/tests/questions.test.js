// The question card a model asks for, and what it is told about the user's answer.
import { expect, test } from "bun:test";
import { prepareQuestion, questionResult } from "../questions.js";

const ask = (args, role = "hub") => prepareQuestion(args, role);
const told = (question, reply) => questionResult(question, reply).content.at(-1).text;

test("a hub question keeps up to five distinct options and leaves 其他 to the app", () => {
  const card = ask({ question: " 接下来做什么？ ", options: [{ label: "做原型", description: "生成页面" }, "写文档",
    { label: "写文档" }, { label: "其他" }, { label: "" }] });
  expect(card).toEqual({ role: "hub", text: "接下来做什么？", multiple: false, options: [
    { label: "做原型", description: "生成页面", recommended: false }, { label: "写文档", description: "", recommended: false }] });
  expect(ask({ question: "选", options: ["1", "2", "3", "4", "5", "6"] }).options).toHaveLength(5);
  expect(() => ask({ question: "选", options: ["唯一", "其他"] })).toThrow("至少两个");
});

test("checkbox questions keep every recommendation; a single choice keeps only the first", () => {
  const options = [{ label: "qsort", recommended: true }, { label: "冒泡" }, { label: "基数", recommended: true }];
  const recommended = multiple => ask({ question: "实现哪种？", multiple, options }).options.map(option => option.recommended);
  expect(recommended(true)).toEqual([true, false, true]);
  expect(recommended(false)).toEqual([true, false, false]);
});

test("the hub learns the choice, a written answer, or a skip", () => {
  const single = ask({ question: "做什么？", options: ["做原型", "写文档"] });
  const multiple = ask({ question: "实现哪种？", multiple: true, options: ["qsort", "基数排序", "冒泡"] });
  expect(told(single, { action: "answer", choice: "做原型" })).toStartWith("用户选择了「做原型」");
  expect(told(single, { action: "answer", note: "先改登录页" })).toStartWith("用户回答：先改登录页");
  expect(told(multiple, { action: "answer", choices: ["qsort", "基数排序"] })).toStartWith("用户选择了「qsort」、「基数排序」");
  expect(told(multiple, { action: "answer", choices: ["qsort"], note: "用 C99" })).toContain("补充：用 C99");
  expect(told(single, { action: "skip" })).toStartWith("用户跳过了这个问题");
  for (const reply of [undefined, { action: "answer" }, { action: "answer", choice: "没有的选项" }, { action: "answer", choices: ["做原型"] }]) {
    expect(() => questionResult(single, reply)).toThrow("不符");
  }
});
