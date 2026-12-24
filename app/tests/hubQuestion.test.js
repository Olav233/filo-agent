// How a 动手 handoff stays out of sight, and an answered question in view.
import { expect, test } from "bun:test";
import { IDEA_HEAD, isIdeaHandoff, handoffPreview } from "../src/lib/makeReal.js";
import { foldPlan } from "../src/lib/steps.js";

test("the handoff message is recognised and kept out of the session list title", () => {
  const text = IDEA_HEAD + "\n\n用户：\n做个登录页\n\n选中实现的回答：\n可以这样做";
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
