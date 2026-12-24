// What a 动手 handoff carries from a chat into the hub.
import { expect, test } from "bun:test";
import { IDEA_HEAD, ideaHandoff } from "../idea-handoff.js";
import { sourceReferences } from "../hub-attachments.js";

let next = 0;
const user = (...input) => ({ id: `u${++next}`, kind: "user", input: input.map(part => typeof part === "string" ? { type: "text", text: part } : part) });
const assistant = (text, extra) => ({ id: `a${++next}`, kind: "assistant", text, ...extra });
const textOf = input => input.filter(part => part.type === "text").map(part => part.text).join("\n");

test("a ten-turn idea carries the decisions preceding the selected answer in order", () => {
  const chat = [user("做成单文件，离线运行"), assistant("可以。")];
  for (let i = 2; i <= 10; i++) chat.push(user(`问题 ${i}`), assistant(`回答 ${i}`));
  const latest = textOf(ideaHandoff(chat, chat.at(-1).id, "/chat"));
  expect(latest).toStartWith(IDEA_HEAD);
  expect(latest).toContain("做成单文件，离线运行");
  expect(latest).toEndWith("选中实现的回答：\n回答 10");
  const early = textOf(ideaHandoff(chat, chat[5].id, "/chat"));
  expect(early).toContain("问题 2");
  expect(early).toEndWith("选中实现的回答：\n回答 3");
  expect(early).not.toContain("问题 4");
  expect(ideaHandoff(chat, "stale", "/chat")).toBeNull();
  const failed = assistant("半截", { stopReason: "error" });
  expect(ideaHandoff([...chat, failed], failed.id, "/chat")).toBeNull();
});

test("references and images keep their source turn; tool output and later images stay out", () => {
  const image = { type: "image", data: "test", mimeType: "image/png" };
  const selected = assistant("采用图中的布局");
  const chat = [user("参考这个文件和图\n\n@\"design brief.md\"", image), { id: "t1", kind: "tool", text: "tool output" },
    selected, user({ type: "image", data: "later" })];
  const input = ideaHandoff(chat, selected.id, "/work");
  const text = textOf(input);
  expect(sourceReferences(text).paths).toEqual(["/work/design brief.md"]);
  expect(input.filter(part => part.type === "image")).toEqual([image]);
  expect(text).toContain("图片 1");
  expect(text).not.toContain("tool output");
});

test("long discussions keep early user constraints and the end of the selected answer", () => {
  const chat = [user("离线运行"), assistant("x".repeat(50000)), user("选第二版"), assistant("y".repeat(18000) + "收尾")];
  const text = textOf(ideaHandoff(chat, chat[3].id, "/chat"));
  for (const kept of ["离线运行", "选第二版", "节选"]) expect(text).toContain(kept);
  expect(text).toEndWith("收尾");
  expect(text.length).toBeLessThan(32500);
});
