import { expect, test } from "bun:test";
import { ideaHandoff } from "../src/lib/makeReal.js";
import { beginAttachmentRead, draftKeyOf, loadingAttachments, newDraftKey, reusableDraft } from "../src/lib/drafts.js";
import { joinInlineFiles, splitAttachments } from "../src/lib/attachments.js";
import { attachedPaths } from "../src-tauri/desktop/hub.js";

const user = content => ({ role: "user", content });
const assistant = content => ({ role: "assistant", content });

test("a ten-turn idea carries the decisions preceding the selected answer in order", () => {
  const chat = [user("做成单文件，离线运行"), assistant("可以。")];
  for (let i = 2; i <= 10; i++) chat.push(user(`问题 ${i}`), assistant(`回答 ${i}`));
  const latest = ideaHandoff(chat, chat.at(-1), "/chat").text;
  expect(latest).toContain("做成单文件，离线运行");
  expect(latest).toEndWith("选中实现的回答：\n回答 10");
  const early = ideaHandoff(chat, chat[5], "/chat").text;
  expect(early).toContain("问题 2");
  expect(early).toEndWith("选中实现的回答：\n回答 3");
  expect(early).not.toContain("问题 4");
  expect(ideaHandoff(chat, assistant("stale"), "/chat")).toBeNull();
});

test("references and images retain their source turn without copying tool output or hidden thinking", () => {
  const image = { type: "image", data: "test", mimeType: "image/png" };
  const body = joinInlineFiles("参考这个文件和图", [{ path: "design brief.md", text: "file payload" }]);
  const selected = assistant([{ type: "thinking", thinking: "hidden" }, { type: "text", text: "采用图中的布局" }]);
  const chat = [user([{ type: "text", text: body }, image]), { role: "toolResult", content: "tool output" },
    selected, user([{ type: "image", data: "later" }])];
  const { text, images } = ideaHandoff(chat, selected, "/work");
  expect(splitAttachments(text).paths).toEqual(["/work/design brief.md"]);
  expect(attachedPaths(text)).toEqual(["/work/design brief.md"]);
  expect(images).toEqual([image]);
  expect(text).toContain("图片 1");
  for (const omitted of ["hidden", "tool output", "file payload"]) expect(text).not.toContain(omitted);
});

test("long discussions keep early user constraints and the end of the selected answer", () => {
  const chat = [user("离线运行"), assistant("x".repeat(50000)), user("选第二版"), assistant("y".repeat(18000) + "收尾")];
  const { text } = ideaHandoff(chat, chat[3], "/chat");
  expect(text).toContain("离线运行");
  expect(text).toContain("选第二版");
  expect(text).toContain("节选");
  expect(text).toEndWith("收尾");
  expect(text.length).toBeLessThan(32500);
});

test("an empty handoff and the hub folder's unsent draft have distinct keys", () => {
  const hub = { cwd: "/hub", messages: [], sessionId: "idea", ideaDraftSession: "idea" };
  expect(draftKeyOf(hub)).not.toBe(newDraftKey("/hub"));
  expect(draftKeyOf(hub)).toBe(draftKeyOf({ ...hub, messages: [user("idea")] }));
  expect(draftKeyOf({ ...hub, sessionId: "another" })).toBe(newDraftKey("/hub"));
});

test("New reuses only the idle composer of the same role and registered project", () => {
  const rows = [
    { role: "chat", threadId: "chat" },
    { role: "hub", threadId: "hub" },
    { role: "act", threadId: "a", projectId: "first", cwd: "/same" },
    { role: "act", threadId: "b", projectId: "second", cwd: "/same" },
  ];
  const idle = () => false;
  expect(reusableDraft(rows, "chat", null, "", idle)).toBe(rows[0]);
  expect(reusableDraft(rows, "hub", null, "chat", idle)).toBe(rows[1]);
  expect(reusableDraft(rows, "act", "first", "b", idle)).toBe(rows[2]);
  expect(reusableDraft(rows, "act", "third", "", idle)).toBeUndefined();
  expect(reusableDraft(rows, "act", "first", "a", id => id === "a")).toBeUndefined();
  // A failed first send may have restored the older draft after a new one was opened.
  rows.push({ role: "chat", threadId: "other" });
  expect(reusableDraft(rows, "chat", null, "chat", idle)).toBe(rows[0]);
  expect(reusableDraft(rows, "chat", null, "hub", idle)).toBe(rows[4]);
});

test("overlapping attachment reads block only the owning composer until both finish", () => {
  const first = beginAttachmentRead("draft-a");
  const second = beginAttachmentRead("draft-a");
  const other = beginAttachmentRead("draft-b");
  second();
  other();
  expect(loadingAttachments("draft-a")).toBeTrue();
  expect(loadingAttachments("draft-b")).toBeFalse();
  first();
  expect(loadingAttachments("draft-a")).toBeFalse();
});
