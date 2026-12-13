import { expect, test } from "bun:test";
import { contextLevel } from "../src/lib/contextLevel.js";

const usage = (tokens, window) => ({ tokens, contextWindow: window, percent: tokens / window * 100 });

test("the ring turns amber and then red as the context nears pi's own compaction point", () => {
  // 200k window: pi compacts above 200000 - 16384 tokens, about 91.8%.
  expect(contextLevel(usage(100000, 200000)).tone).toBe("ok");
  expect(contextLevel(usage(140000, 200000)).tone).toBe("warn");
  expect(contextLevel(usage(170000, 200000)).tone).toBe("full");
  expect(Math.round(contextLevel(usage(1, 200000)).trigger)).toBe(92);
});

test("an early limit from Settings moves the thresholds", () => {
  expect(contextLevel(usage(60000, 100000), "70").tone).toBe("warn");
  expect(contextLevel(usage(64000, 100000), "70").tone).toBe("full");
});

test("no reading, no ring", () => {
  expect(contextLevel(null)).toBe(null);
  expect(contextLevel({ tokens: null, contextWindow: 200000, percent: null })).toBe(null);
});
