import { expect, test } from "bun:test";
import { toolBlock, toolEventItem, mergeToolSnapshot, patchRows } from "../src/lib/toolCards.js";

const snapshot = { id: "row", tool: "bash", input: { command: "example" }, running: true, output: "one", outputEnd: 3 };
const chunk = (text, outputEnd, previous) => toolEventItem("tool/progress", { itemId: "row", partial: { text }, outputEnd }, previous);

test("an older thread snapshot fills missing tool metadata and only the missing output prefix", () => {
  const tail = chunk("e二", 4);
  const joined = mergeToolSnapshot(snapshot, tail);
  expect(joined).toMatchObject({ tool: "bash", input: snapshot.input, output: "one二", outputEnd: 4 });
  expect(chunk("二", 4, joined).output).toBe("one二");
  expect(chunk("end", 100, joined).output).toBe("end");
  expect(chunk("x".repeat(60_000), 60003, snapshot).output.length).toBe(50 * 1024);
});

test("a rejection before execution retains the command and cannot be reopened by an older snapshot", () => {
  const result = { content: [{ type: "text", text: "denied" }] };
  const done = toolEventItem("tool/completed", { itemId: "row", tool:"bash", isError: true, result });
  const merged = mergeToolSnapshot(snapshot, done);
  expect(merged.running).toBeFalsy();
  expect(merged.output).toBeFalsy();
  expect(toolBlock(merged, "unique")).toMatchObject({ id: "unique", arguments: snapshot.input, coreResult: { ...result, isError: true } });
  expect(toolBlock({ ...snapshot, skipped:true }, "unique").coreLive.status).toBe("skipped");
  expect(toolBlock({ tool:"propose_requirement" }, "p")).toBeNull();
});

test("a file header and a changed line beginning with the same signs render differently", () => {
  const patch = "--- a\r\n+++ b\r\n@@ -1 +1 @@\r\n--- old\r\n+++ new\r\n";
  const rows = patchRows(patch);
  expect(rows.map(row => row.c)).toEqual(["meta", "meta", "hunk", "del", "add"]);
  expect(rows[4].t).toBe("+++ new");
  expect(patchRows("-1 old\n+1 new").map(row => row.c)).toEqual(["del", "add"]);
});
