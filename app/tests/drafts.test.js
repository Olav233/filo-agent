import { expect, test } from "bun:test";
import { beginAttachmentRead, loadingAttachments, reusableDraft } from "../src/lib/drafts.js";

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
