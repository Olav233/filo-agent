import { afterEach, expect, test } from "bun:test";
import { locale, systemLocale, threadName, unit } from "../src/lib/i18n.js";

afterEach(() => { locale.value = "zh-CN"; });

test("the system's first supported language is used, and English when there is none", () => {
  expect(systemLocale(["zh-CN"])).toBe("zh-CN");
  expect(systemLocale(["zh-TW", "en"])).toBe("zh-CN");
  expect(systemLocale(["en-GB", "zh-CN"])).toBe("en");
  expect(systemLocale(["fr-FR", "zh-CN", "en"])).toBe("zh-CN");
  expect(systemLocale(["fr-FR"])).toBe("en");
  expect(systemLocale([])).toBe("en");
});

test("only the prefix the core gives a thread is translated", () => {
  expect(threadName("需求 · 导出 CSV")).toBe("需求 · 导出 CSV");
  locale.value = "en";
  expect(threadName("需求 · 导出 CSV")).toBe("Task · 导出 CSV");
  expect(threadName("执行 · Add export")).toBe("Worker · Add export");
  expect(threadName("需求清单")).toBe("需求清单");
  expect(threadName(undefined)).toBeUndefined();
});

test("a count of one takes the singular in English", () => {
  expect(unit("个文件", 1)).toBe("个文件");
  locale.value = "en";
  expect([unit("个文件", 1), unit("个文件", 2), unit("个执行 agent", 1)]).toEqual(["file", "files", "worker"]);
});
