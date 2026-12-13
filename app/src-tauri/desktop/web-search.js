// Web search for chat and hub (中控) conversations, through Exa (https://exa.ai). The app turns it on
// in Settings and then starts those pi processes with PI_DESKTOP_WEB_SEARCH=exa and the user's key in EXA_API_KEY; without
// both, these tools are not registered. Queries and URLs go to Exa, which bills per request.
const API = "https://api.exa.ai";
const TIMEOUT_MS = 30_000;
const SEARCH_TEXT = 1200; // characters of page text per search result
const FETCH_TEXT = 12_000; // characters of a fetched page

export const WEB_TOOLS = ["web_search", "web_fetch"];
export const WEB_SEARCH = process.env.PI_DESKTOP_WEB_SEARCH === "exa" && !!process.env.EXA_API_KEY;

/** POST to Exa; errors come back as short Chinese messages the model can relay. */
export async function exa(path, body, { key = process.env.EXA_API_KEY, signal, fetchImpl = fetch, base = API } = {}) {
  const timeout = AbortSignal.timeout(TIMEOUT_MS);
  const res = await fetchImpl(`${base}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": key },
    body: JSON.stringify(body),
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  }).catch(e => { throw new Error(e?.name === "TimeoutError" ? "Exa 请求超时。" : `无法连接 Exa：${e?.message || e}`); });
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    const reason = { 401: "API key 无效", 402: "额度不足", 403: "没有权限", 429: "请求太频繁" }[res.status] || `HTTP ${res.status}`;
    throw new Error(`Exa 搜索失败：${reason}。${detail.slice(0, 200)}`);
  }
  return res.json();
}

const clip = (text, n) => { const t = String(text || "").replace(/\s+\n/g, "\n").trim(); return t.length > n ? t.slice(0, n) + "…" : t; };
const day = d => (typeof d === "string" ? d.slice(0, 10) : "");

/** Results as numbered text for the model. */
export function formatResults(results, { text = SEARCH_TEXT } = {}) {
  if (!results?.length) return "没有找到结果。";
  return results.map((r, i) => {
    const lines = [`[${i + 1}] ${r.title || r.url}`, `URL: ${r.url}`];
    if (day(r.publishedDate)) lines.push(`发布日期：${day(r.publishedDate)}`);
    const highlights = (r.highlights || []).filter(Boolean);
    if (highlights.length) lines.push(`要点：${highlights.map(h => clip(h, 400)).join(" … ")}`);
    if (r.text) lines.push(`正文摘录：${clip(r.text, text)}`);
    return lines.join("\n");
  }).join("\n\n");
}

export function installWebSearch(pi) {
  pi.registerTool({
    name: "web_search",
    label: "联网搜索",
    description: "用 Exa 搜索网页，返回标题、链接、发布日期和相关段落。需要最新信息、具体事实或出处时使用。",
    promptSnippet: "搜索网页，返回结果和相关段落",
    annotations: { readOnlyHint: true, openWorldHint: true },
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "搜索内容，写成描述想找的网页的一句话或关键词" },
        numResults: { type: "integer", minimum: 1, maximum: 10, description: "结果数，默认 5" },
      },
      required: ["query"],
    },
    async execute(_id, params, signal) {
      const query = String(params.query || "").trim();
      if (!query) throw new Error("搜索内容不能为空。");
      const numResults = Math.min(10, Math.max(1, Number(params.numResults) || 5));
      const data = await exa("/search", { query, numResults, type: "auto", contents: { highlights: true, text: { maxCharacters: SEARCH_TEXT } } }, { signal });
      const results = data.results || [];
      return {
        content: [{ type: "text", text: formatResults(results) }],
        details: { results: results.map(r => ({ title: r.title, url: r.url, publishedDate: r.publishedDate })) },
      };
    },
  });

  pi.registerTool({
    name: "web_fetch",
    label: "读取网页",
    description: "用 Exa 读取一个网页的正文。用户给了链接，或搜索结果需要看全文时使用。",
    promptSnippet: "读取一个网页的正文",
    annotations: { readOnlyHint: true, openWorldHint: true },
    parameters: {
      type: "object",
      properties: { url: { type: "string", description: "网页地址，http 或 https" } },
      required: ["url"],
    },
    async execute(_id, params, signal) {
      const url = String(params.url || "").trim();
      if (!/^https?:\/\//i.test(url)) throw new Error("只能读取 http 或 https 网页。");
      const data = await exa("/contents", { urls: [url], text: { maxCharacters: FETCH_TEXT } }, { signal });
      const failed = (data.statuses || []).find(s => s.status === "error");
      const page = data.results?.[0];
      if (!page?.text) throw new Error(`读取失败：${failed?.error?.tag || "没有拿到正文"}。`);
      return {
        content: [{ type: "text", text: `${page.title || url}\nURL: ${page.url || url}\n\n${clip(page.text, FETCH_TEXT)}` }],
        details: { results: [{ title: page.title, url: page.url || url }] },
      };
    },
  });
}
