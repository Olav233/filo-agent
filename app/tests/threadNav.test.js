import { expect, test } from "bun:test";
import { navTurns, plain } from "../src/lib/threadNav.js";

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
