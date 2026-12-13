// Chat web search through Exa (src-tauri/desktop/web-search.js), with a fake fetch.
import { expect, test } from "bun:test";
import { exa, formatResults } from "../src-tauri/desktop/web-search.js";

const reply = (status, body) => async () => new Response(typeof body === "string" ? body : JSON.stringify(body), { status });

test("requests carry the key and the JSON body", async () => {
  let seen;
  const fetchImpl = async (url, init) => { seen = { url, init }; return new Response(JSON.stringify({ results: [] })); };
  await exa("/search", { query: "pi agent" }, { key: "k-123", fetchImpl });
  expect(seen.url).toBe("https://api.exa.ai/search");
  expect(seen.init.method).toBe("POST");
  expect(seen.init.headers["x-api-key"]).toBe("k-123");
  expect(JSON.parse(seen.init.body)).toEqual({ query: "pi agent" });
});

test("errors are short and say what went wrong", async () => {
  await expect(exa("/search", {}, { key: "k", fetchImpl: reply(401, "invalid key") })).rejects.toThrow("API key 无效");
  await expect(exa("/search", {}, { key: "k", fetchImpl: reply(429, "") })).rejects.toThrow("请求太频繁");
  await expect(exa("/search", {}, { key: "k", fetchImpl: async () => { throw new TypeError("offline"); } })).rejects.toThrow("无法连接 Exa");
});

test("results read as numbered sources with dates, highlights and clipped text", () => {
  const text = formatResults([
    { title: "Pi 1.8 released", url: "https://example.com/a", publishedDate: "2026-11-02T00:00:00.000Z", highlights: ["MCP codemode is the default."], text: "x".repeat(2000) },
    { url: "https://example.com/b" },
  ]);
  expect(text).toContain("[1] Pi 1.8 released\nURL: https://example.com/a\n发布日期：2026-11-02\n要点：MCP codemode is the default.");
  expect(text).toContain("正文摘录：" + "x".repeat(1200) + "…");
  expect(text).toContain("[2] https://example.com/b");
  expect(formatResults([])).toBe("没有找到结果。");
});
