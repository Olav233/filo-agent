// A loopback relay to DeepSeek for paid checks. The key stays in this process: it is read from
// DEEPSEEK_API_KEY and never printed, saved or handed to the caller. It answers one route, forces
// one model without thinking, and stops for good at the cost limit or after an hour.
//   DEEPSEEK_API_KEY=... node agent/tools/paid_relay.mjs [limit in yuan, default 2]
import { createServer } from "node:http";
import { pathToFileURL } from "node:url";

// Peak prices in yuan per million tokens (deepseek-flash, checked 2026-12-23). Off-peak is half.
const PRICE = { hit: 0.04, miss: 2, output: 8 };
const MODEL = "deepseek-flash", MAX_TOKENS = 4096;

export function cost({ prompt_tokens: input = 0, prompt_cache_hit_tokens: hit = 0, completion_tokens: output = 0 }) {
  return (hit * PRICE.hit + (input - hit) * PRICE.miss + output * PRICE.output) / 1e6;
}

export function relay({ key, limit, upstream = "https://api.deepseek.com", log = console.log }) {
  const total = { requests: 0, cost: 0, input: 0, cached: 0, output: 0, limit };
  const server = createServer(async (request, response) => {
    const send = (status, value) => response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));
    if (request.method === "GET" && request.url === "/status") return send(200, total);
    // A browser page always sends Origin; only local tools may spend.
    if (request.method !== "POST" || request.url !== "/v1/chat/completions" || request.headers.origin) return send(404, { error: { message: "not found" } });
    if (total.cost >= limit) return send(402, { error: { message: "cost limit reached" } });
    const stop = new AbortController();
    response.on("close", () => stop.abort());
    try {
      let raw = "";
      request.setEncoding("utf8");
      for await (const chunk of request) raw += chunk;
      const body = JSON.parse(raw);
      delete body.reasoning_effort;
      total.requests++;
      const result = await fetch(upstream + "/chat/completions", { method: "POST", redirect: "error", signal: stop.signal,
        headers: { "content-type": "application/json", authorization: "Bearer " + key },
        body: JSON.stringify({ ...body, model: MODEL, thinking: { type: "disabled" }, stream: true, stream_options: { include_usage: true },
          max_tokens: Math.min(body.max_tokens ?? MAX_TOKENS, MAX_TOKENS) }) });
      if (!result.ok) { log("upstream", result.status); return send(result.status, { error: { message: "upstream " + result.status } }); }
      response.writeHead(200, { "content-type": "text/event-stream" });
      const decoder = new TextDecoder();
      let line = "", usage;
      for await (const bytes of result.body) {
        response.write(bytes);
        const parts = (line + decoder.decode(bytes, { stream: true })).split("\n");
        line = parts.pop();
        for (const part of parts) if (part.startsWith("data:") && part.includes('"usage"')) usage = JSON.parse(part.slice(5)).usage ?? usage;
      }
      response.end();
      if (usage) {
        total.cost += cost(usage);
        total.input += usage.prompt_tokens ?? 0; total.cached += usage.prompt_cache_hit_tokens ?? 0; total.output += usage.completion_tokens ?? 0;
      }
      log(`${total.requests} requests, at most ${total.cost.toFixed(3)} of ${limit} yuan`);
    } catch (error) {
      if (!stop.signal.aborted) log("failed", error.name);
      if (response.headersSent) response.destroy(); else send(502, { error: { message: "relay failed" } });
    }
  });
  return { server, total };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const key = process.env.DEEPSEEK_API_KEY, limit = Number(process.argv[2] ?? 2);
  if (!key || !(limit > 0 && limit <= 10)) { console.error("Set DEEPSEEK_API_KEY. The limit is up to 10 yuan."); process.exit(1); }
  const { server } = relay({ key, limit });
  server.listen(4790, "127.0.0.1", () => console.log(`Ready on http://127.0.0.1:4790/v1, limit ${limit} yuan. Ctrl+C stops it.`));
  setTimeout(() => process.exit(0), 3600_000).unref();
}
