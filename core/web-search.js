import { RpcError } from "./rpc.js";

const SEARCH_LENGTH = 1200;
const PAGE_LENGTH = 12000;
export const WEB_SEARCH_ROLES = new Set(["hub", "chat", "act"]);
export const WEB_SEARCH_TOOLS = [
  {
    name: "web_search", label: "联网搜索",
    description: "搜索公开网页，返回标题、链接、发布日期和相关段落。需要最新信息或出处时使用。",
    parameters: { type: "object", required: ["query"], properties: {
      query: { type: "string", description: "搜索内容或关键词" },
      numResults: { type: "integer", minimum: 1, maximum: 10, description: "结果数，默认 5" },
    } },
  },
  {
    name: "web_fetch", label: "读取网页",
    description: "读取一个 HTTP 或 HTTPS 网页的正文。",
    parameters: { type: "object", required: ["url"], properties: { url: { type: "string" } } },
  },
].map(tool => ({ ...tool, promptSnippet: tool.description, promptGuidelines: [], readOnly: true, sequential: false }));

// Only the desktop proxy can opt a specific provider into paid project lookups.
export function projectSearchProviders(providers) {
  const routes = new Map();
  for (const provider of providers) {
    if (!provider.models.some(m => m.id === "deepseek-flash" && m.projectWebSearch === true)) continue;
    const url = URL.parse(provider.baseUrl);
    if (url?.protocol !== "http:" || url.hostname !== "127.0.0.1" || !url.port ||
        !/^\/providers\/[a-zA-Z0-9_-]+$/.test(url.pathname) || url.username || url.password ||
        url.search || url.hash || !provider.token) continue;
    routes.set(provider.id, { baseUrl: url.href + "/tools", token: provider.token,
      model: { provider: provider.id, id: "deepseek-flash" }, abort: new AbortController() });
  }
  return routes;
}

export function projectSearchTools(routes) {
  if (!routes.size) return [];
  const models = Array.from(routes.values(), route => route.model);
  return WEB_SEARCH_TOOLS.map(tool => {
    const description = tool.description + "按次计费，仅在需要时调用。仅发送公开关键词或网址，勿包含密钥或项目私有内容。";
    return { ...tool, models, description, promptSnippet: description };
  });
}

export function webSearchProxy(config) {
  if (config == null) return;
  const url = URL.parse(config.baseUrl);
  if (url?.protocol !== "http:" || url.hostname !== "127.0.0.1" || !url.port || url.pathname !== "/__filo_exa" ||
      url.username || url.password || url.search || url.hash ||
      typeof config.token !== "string" || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(config.token)) {
    throw new RpcError(-32602, "Invalid private web search configuration");
  }
  return { baseUrl: url.href, token: config.token };
}

function clip(value, length) {
  if (typeof value !== "string") return "";
  const text = value.trim();
  return text.length > length ? text.slice(0, length) + "…" : text;
}

function webUrl(value) {
  if (typeof value !== "string" || value.length > 4096) return;
  const url = URL.parse(value);
  if (url && ["http:", "https:"].includes(url.protocol) && !url.username && !url.password) return url.href;
}

function searchText(results, limit) {
  const pages = results.filter(result => webUrl(result?.url)).slice(0, limit);
  if (!pages.length) return "没有找到结果。";
  return pages.map((page, index) => {
    const lines = [`[${index + 1}] ${clip(page.title, 200) || page.url}`, `URL: ${webUrl(page.url)}`];
    if (typeof page.publishedDate === "string" && /^\d{4}-\d{2}-\d{2}/.test(page.publishedDate)) {
      lines.push(`发布日期：${page.publishedDate.slice(0, 10)}`);
    }
    const highlights = Array.isArray(page.highlights) ? page.highlights.slice(0, 3).map(value => clip(value, 400)).filter(Boolean) : [];
    const excerpt = clip(page.text, SEARCH_LENGTH);
    if (highlights.length) lines.push(`要点：${highlights.join(" … ")}`);
    if (excerpt) lines.push(`正文摘录：${excerpt}`);
    return lines.join("\n");
  }).join("\n\n");
}

export async function runWebSearch(config, name, args, signal) {
  if (!config) throw new RpcError(-32000, "联网搜索已关闭，请在设置中开启后重试。");
  const search = name === "web_search";
  const query = typeof args?.query === "string" ? args.query.trim() : "";
  const url = webUrl(args?.url);
  const numResults = args?.numResults ?? 5;
  if (search && (!query || query.length > 2000 || !Number.isInteger(numResults) || numResults < 1 || numResults > 10)) {
    throw new RpcError(-32602, "请填写 1 至 2000 字的搜索内容，结果数须为 1 至 10。");
  }
  if (!search && !url) throw new RpcError(-32602, "请输入完整的 HTTP 或 HTTPS 网页地址。");
  const deepseek = Boolean(config.model);
  const action = search ? "search" : deepseek ? "fetch" : "contents";
  const body = deepseek ? (search ? { query, count: numResults } : { url }) : search
    ? { query, numResults, type: "auto", contents: { highlights: true, text: { maxCharacters: SEARCH_LENGTH } } }
    : { urls: [url], text: { maxCharacters: PAGE_LENGTH } };
  let response;
  let results;
  try {
    response = await fetch(`${config.baseUrl}/${action}`, {
      method: "POST", redirect: "error", signal: AbortSignal.any([signal, config.abort.signal, AbortSignal.timeout(32000)]),
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${config.token}` },
      body: JSON.stringify(body),
    });
    if (response.ok) {
      const payload = await response.json();
      results = payload?.results;
      if (deepseek && search && Array.isArray(results)) {
        results = results.map(item => ({title:item?.title, url:item?.url, publishedDate:item?.date, text:item?.summary || item?.snippet}));
      } else if (deepseek && !search) {
        results = [{url, title:payload?.title, text:payload?.content}];
      }
    } else await response.body?.cancel();
  } catch {
    if (config.abort.signal.aborted) throw new RpcError(-32000, "联网设置已更新，请重试。");
    throw new RpcError(-32001, "暂时无法连接联网搜索服务，请重试。");
  }
  if (response.status === 401 || response.status === 403) throw new RpcError(-32000, deepseek ? "DeepSeek 联网授权失败，请检查模型凭据。" : "无法使用联网搜索，请检查设置中的 Exa API key。");
  if (response.status === 429) throw new RpcError(-32001, "联网请求过多，请稍后重试。");
  if (!Array.isArray(results)) throw new RpcError(-32001, "联网搜索未完成，请稍后重试。");
  if (search) return searchText(results, numResults);
  const page = results[0];
  const text = clip(page?.text, PAGE_LENGTH);
  if (!text) throw new RpcError(-32001, "读取失败：没有拿到网页正文。");
  const address = webUrl(page.url) ?? url;
  return `${clip(page.title, 200) || address}\nURL: ${address}\n\n${text}`;
}
