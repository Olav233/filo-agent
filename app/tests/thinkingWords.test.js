import { expect, test } from "bun:test";
import { THINKING_WORDS, nextThinkingIndex, thinkingWords } from "../src/lib/thinkingWords.js";

test("both languages offer the same number of distinct words", () => {
  expect(THINKING_WORDS.zh.length).toBe(THINKING_WORDS.en.length);
  for (const list of Object.values(THINKING_WORDS)) expect(new Set(list).size).toBe(list.length);
  expect(thinkingWords("en")).toBe(THINKING_WORDS.en);
  expect(thinkingWords("zh-CN")).toBe(THINKING_WORDS.zh);
});

test("the next word is random but never the previous one", () => {
  const count = THINKING_WORDS.zh.length;
  expect(nextThinkingIndex(-1, () => 0)).toBe(0);
  expect(nextThinkingIndex(-1, () => 0.9999)).toBe(count - 1);
  for (let previous = 0; previous < count; previous++) {
    const reachable = new Set();
    for (let step = 0; step < count - 1; step++) reachable.add(nextThinkingIndex(previous, () => step / (count - 1)));
    expect(reachable.has(previous)).toBe(false);
    expect(reachable.size).toBe(count - 1);
  }
});
