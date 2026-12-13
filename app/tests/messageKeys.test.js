import { expect, test } from "bun:test";
import { keepKeys } from "../src/lib/messageKeys.js";

const msg = (k, role, timestamp, text) => ({ role, timestamp, content: [{ type: "text", text }], _k: k });

test("a reread conversation keeps its message keys and unchanged objects", () => {
  const before = [msg(1, "user", 10, "hi"), msg(2, "assistant", 11, "hello")];
  const after = keepKeys(before, [msg(7, "user", 10, "hi"), msg(8, "assistant", 11, "hello there")]);
  expect(after[0]).toBe(before[0]);
  expect(after[1]._k).toBe(2);
  expect(after[1].content[0].text).toBe("hello there");
});

test("messages that are new or different get their fresh keys", () => {
  const before = [msg(1, "user", 10, "hi")];
  const after = keepKeys(before, [msg(7, "user", 99, "hi"), msg(8, "assistant", 100, "new")]);
  expect(after.map(m => m._k)).toEqual([7, 8]);
});
