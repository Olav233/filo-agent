import { expect, test } from "bun:test";
import { render, summarize } from "../scripts/export-viewer/format.js";

test("session totals count model turns once and preserve separate cache buckets", () => {
  const first = { kind: "assistant", model: "a/one", calls: 2, input: 100, output: 9, read: 30, write: 10, cost: 0 };
  const second = { kind: "assistant", model: "b/two", input: 70, output: 4, cost: 1.125 };
  const trunk = [{ kind: "user" }, first, { kind: "tool" }, { kind: "tool" }, { kind: "compact" }];
  expect(summarize(trunk)).toMatchObject({ user: 1, assistant: 1, tool: 2, calls: 2, compact: 1, input: 100, output: 9, read: 30, write: 10, cost: 0, models: ["a/one"] });
  expect(summarize([...trunk, second])).toMatchObject({ input: 170, output: 13, cost: 1.125, models: ["a/one", "b/two"] });
  expect(summarize([second, second]).models).toEqual(["b/two"]);
});

test("offline replies render tables, nested lists, quotes and highlighted code", () => {
  const html = render("| X | Y |\n|---|---|\n| **ok** | 1 |\n\n> block\n\n- a\n  - b\n\n```rs\nlet count = 3;\n```");
  for (const part of ["<table>", "<strong>ok</strong>", "<blockquote>", "hljs-keyword"]) expect(html).toContain(part);
  expect(html.match(/<ul>/g)).toHaveLength(2);
});

test("exported messages do not activate markup, script links or remote images", () => {
  const html = render('<script>evil()</script>\n\n[bad](javascript:alert) ![remote](https://example.invalid/pixel) [ok](https://example.invalid/a)\n\n```bad"><img\n<unsafe>\n```');
  for (const part of ["<script", "<img", "javascript:", "<unsafe>"]) expect(html).not.toContain(part);
  expect(html).toContain("&lt;script&gt;");
  expect(html).toContain('href="https://example.invalid/a"');
  expect(html).toContain('rel="noopener noreferrer"');
});
