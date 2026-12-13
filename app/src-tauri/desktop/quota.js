// Only these normalized fields cross the RPC boundary. Provider credentials,
// response bodies and arbitrary HTTP headers stay inside the engine.
const supported = new Set([300, 1440, 10080]);
const periodMinutes = { daily:1440, weekly:10080, monthly:"month" };
// A subscription month follows its billing date and has no fixed duration.
const periodFields = period => period === "month" ? {period:"month"} : {minutes:period};
function number(value) {
  if (typeof value !== "number" && (typeof value !== "string" || !value.trim())) return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : null;
}
function resetTime(v) {
  const n = number(v);
  const ms = n != null ? (n < 1e12 ? n * 1000 : n) : typeof v === "string" ? Date.parse(v) : NaN;
  return Number.isFinite(ms) && ms > 0 && ms <= 8.64e15 ? ms : null;
}
function usedWindow(minutes, used, reset, unit = "") {
  const p = number(used);
  if ((!supported.has(minutes) && minutes !== "month") || p == null) return null;
  return { ...periodFields(minutes), percent:Math.max(0,100 - p), resetAt:resetTime(reset), unit };
}
function balance(minutes, remaining, total, reset, unit) {
  const left = number(remaining), limit = number(total);
  if (left == null || !limit || left > limit || (!supported.has(minutes) && minutes !== "month")) return null;
  return { ...periodFields(minutes), percent:left / limit * 100, remaining:left, total:limit, resetAt:resetTime(reset), unit };
}
function codexWindows(rate, apiResponse) {
  return ["primary","secondary"].map(slot => {
    const w = rate?.[apiResponse ? slot + "_window" : slot];
    if (!w) return null;
    const minutes = apiResponse ? number(w.limit_window_seconds) / 60 : number(w.window_minutes);
    return usedWindow(minutes, w.used_percent, w.reset_at);
  }).filter(Boolean);
}

// Keep the decimal strings from the billing service, including sub-cent balances.
function money(value) {
  return typeof value === "string" && /^-?\d+(?:\.\d+)?$/.test(value) ? value : null;
}

function deepseekBalances(body) {
  const rows = [];
  for (const info of Array.isArray(body?.balance_infos) ? body.balance_infos : []) {
    if (!["CNY", "USD"].includes(info?.currency)) continue;
    const total = money(info.total_balance);
    if (total !== null) rows.push({ currency: info.currency, total,
      granted: money(info.granted_balance), toppedUp: money(info.topped_up_balance) });
  }
  return rows;
}

function amount(value) {
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return money(value);
}
function accountBalance(currency, value, granted, toppedUp) {
  const total = amount(value);
  return total === null ? [] : [{currency,total,granted:amount(granted),toppedUp:amount(toppedUp)}];
}

// Novita returns integer strings in ten-thousandths of a US dollar.
function novitaDollars(value) {
  if (typeof value !== "string" || !/^-?\d+$/.test(value)) return null;
  const digits = value.replace(/^-/, "").padStart(5,"0");
  return (value.startsWith("-") ? "-" : "") + digits.slice(0,-4) + "." + digits.slice(-4);
}

// MiniMax's official CLI treats legacy *_usage_count as remaining when the
// explicit remaining percentage is absent. Match only this model's bucket.
function minimaxWindows(body, modelId) {
  if (body.base_resp?.status_code !== 0 || !Array.isArray(body.model_remains)) return [];
  const id = (modelId || "").toLowerCase();
  const buckets = body.model_remains.filter(b => typeof b?.model_name === "string");
  const bucket = buckets.find(b => b.model_name.toLowerCase() === id)
    || buckets.find(b => b.model_name.endsWith("*") && id.startsWith(b.model_name.slice(0,-1).toLowerCase()))
    || buckets.find(b => b.model_name === "general");
  if (!bucket) return [];
  const duration = (bucket.end_time - bucket.start_time) / 60000;
  return [["interval",duration,bucket.end_time],["weekly",10080,bucket.weekly_end_time]].map(([name,minutes,end]) => {
    const prefix = "current_" + name;
    if (bucket[prefix+"_status"] === 3 || !supported.has(minutes)) return null;
    const percent = number(bucket[prefix+"_remaining_percent"]);
    if (percent != null) return percent <= 100 ? {minutes,percent,resetAt:resetTime(end),unit:""} : null;
    return balance(minutes,bucket[prefix+"_usage_count"],bucket[prefix+"_total_count"],end,"");
  }).filter(Boolean);
}

export function quotaFromBody(kind, body, modelId) {
  if (!body || typeof body !== "object") return [];
  if (kind === "opencode-go") return [["rolling",300],["weekly",10080],["monthly","month"]].map(([name,period]) => {
    const meter = body.usage?.[name];
    const used = number(meter?.percent);
    return used != null && used <= 100 ? usedWindow(period,used,meter.resetsAt) : null;
  }).filter(Boolean);
  if (kind === "minimax") return minimaxWindows(body,modelId);
  if (kind === "synthetic") {
    const {subscription,rollingFiveHourLimit,weeklyTokenLimit} = body;
    const weekly = number(weeklyTokenLimit?.percentRemaining);
    const used = number(subscription?.requests), limit = number(subscription?.limit);
    return [
      balance(300,rollingFiveHourLimit?.remaining,rollingFiveHourLimit?.max,null,"请求")
        || (used != null && limit != null && balance(300,Math.max(0, limit-used),limit,subscription.renewsAt,"请求")),
      weekly != null && usedWindow(10080,100-weekly,null,"积分"),
    ].filter(Boolean);
  }
  if (kind === "nanogpt") {
    if (body.active !== true || body.degraded === true) return [];
    return [["dailyInputTokens",1440,"Token"],["weeklyInputTokens",10080,"Token"],["dailyImages",1440,"图片"]].map(([field,minutes,unit]) => {
      const w = body[field];
      return !w?.degraded && balance(minutes,w?.remaining,body.limits?.[field],w?.resetAt,unit);
    }).filter(Boolean);
  }
  if (kind === "codex") return codexWindows(body.rate_limit, true);
  if (kind === "anthropic") return [[300,body.five_hour],[10080,body.seven_day]]
    .map(([m,w]) => usedWindow(m,w?.utilization,w?.resets_at)).filter(Boolean);
  if (kind === "zai" && Array.isArray(body.data?.limits)) {
    return body.data.limits.filter(w => ["TOKENS_LIMIT","CREDIT_LIMIT"].includes(w?.type)).map(w => {
      const duration = number(w.number);
      const minutes = w.unit === 3 ? duration * 60 : w.unit === 6 && duration === 1 ? 10080 : null;
      const unit = w.type === "CREDIT_LIMIT" ? "积分" : "";
      return usedWindow(minutes,w.percentage,w.nextResetTime,unit);
    }).filter(Boolean);
  }
  if (kind === "kimi") {
    const detailed = (Array.isArray(body.limits) ? body.limits : []).map(w => {
      const scale = { TIME_UNIT_MINUTE:1, TIME_UNIT_HOUR:60, TIME_UNIT_DAY:1440 }[w?.window?.timeUnit];
      return balance(scale * number(w?.window?.duration),w?.detail?.remaining,w?.detail?.limit,w?.detail?.resetTime,"");
    }).filter(Boolean);
    for (const [name,minutes] of [["limit_5h",300],["limit_7d",10080]]) {
      const row = body.usages?.[name];
      const ratio = number(row?.used_ratio ?? row?.usedRatio);
      if (ratio != null && ratio <= 1 && !detailed.some(w => w.minutes === minutes))
        detailed.push(usedWindow(minutes,ratio*100,row.reset_time ?? row.resetTime));
    }
    return detailed;
  }
  if (kind === "openrouter") {
    const key = body.data, budget = key?.effective_budget;
    const effective = balance(periodMinutes[budget?.reset_interval],budget?.remaining_usd,budget?.limit_usd,budget?.resets_at,"USD");
    const own = balance(periodMinutes[key?.limit_reset],key?.limit_remaining,key?.limit,null,"USD");
    return [effective, own && (!effective || (own.period ?? own.minutes) !== (effective.period ?? effective.minutes)) ? own : null].filter(Boolean);
  }
  return [];
}

function originOf(url) { try { return new URL(url).origin; } catch { return ""; } }
export function quotaEndpoint(model, oauth) {
  let u;
  try { u = new URL(model.baseUrl); } catch { return null; }
  if (u.protocol !== "https:" || u.username || u.password || u.search || u.hash) return null;
  const base = u.pathname.replace(/\/+$/, "");
  if (u.origin === "https://opencode.ai" && /^\/(?:inference|zen)\/go(?:\/(?:v1|anthropic(?:\/v1)?|google\/v1beta|openai\/v1|systemone\/v1))?$/.test(base))
    return {kind:"opencode-go",url:u.origin+"/inference/go/v1/usage"};
  if (["https://api.minimax.io","https://api.minimax.cn","https://api.minimaxi.com"].includes(u.origin) && ["","/v1","/anthropic","/anthropic/v1"].includes(base))
    return {kind:"minimax",url:u.origin+"/v1/token_plan/remains"};
  if (["https://api.moonshot.cn","https://api.moonshot.ai"].includes(u.origin) && ["","/v1"].includes(base))
    return {kind:"moonshot",url:u.origin+"/v1/users/me/balance"};
  if (u.origin === "https://ai-gateway.vercel.sh" && ["","/v1","/typesafe/v1"].includes(base))
    return {kind:"vercel",url:u.origin+"/v1/credits"};
  if (u.origin === "https://api.synthetic.new" && ["","/v1","/openai/v1","/anthropic","/anthropic/v1"].includes(base))
    return {kind:"synthetic",url:u.origin+"/v2/quotas"};
  if (["https://api.nano-gpt.com","https://nano-gpt.com"].includes(u.origin) && ["/api","/api/v1","/v1"].includes(base))
    return {kind:"nanogpt",url:u.origin+"/api/subscription/v1/usage"};
  if (u.origin === "https://api.novita.ai" && ["/v3/openai","/openai","/openai/v1"].includes(base))
    return {kind:"novita",url:u.origin+"/openapi/v1/billing/balance/detail"};
  if (u.origin === "https://api.poe.com" && ["","/v1"].includes(base))
    return {kind:"poe",url:u.origin+"/usage/current_balance"};
  if (u.origin === "https://api.venice.ai" && base === "/api/v1")
    return {kind:"venice",url:u.origin+"/api/v1/api_keys/rate_limits"};
  if (u.origin === "https://api.deepseek.com" && ["", "/v1", "/beta", "/anthropic"].includes(base))
    return {kind:"deepseek", url:u.origin + "/user/balance"};
  if (u.origin === "https://chatgpt.com" && base === "/backend-api" && model.provider === "openai-codex" && oauth)
    return {kind:"codex", url:u.origin + "/backend-api/wham/usage"};
  if (u.origin === "https://api.anthropic.com" && ["","/v1"].includes(base) && model.provider === "anthropic" && oauth)
    return {kind:"anthropic", url:u.origin + "/api/oauth/usage"};
  if (["https://api.z.ai","https://open.bigmodel.cn"].includes(u.origin) && ["/api/coding/paas/v4","/api/anthropic"].includes(base))
    return {kind:"zai", url:u.origin + "/api/monitor/usage/quota/limit"};
  if (u.origin === "https://openrouter.ai" && base === "/api/v1") return {kind:"openrouter",url:u.origin+"/api/v1/key"};
  if (["https://api.kimi.com","https://api.kimi.ai"].includes(u.origin) && base === "/coding/v1")
    return {kind:"kimi",url:u.origin+"/coding/v1/usages"};
  return null;
}

export function quotaFromHeaders(model, headers) {
  const out = [];
  // Copilot sends its authoritative remaining percentage in a query-string header.
  const copilot = ["api.githubcopilot.com","api.individual.githubcopilot.com","api.business.githubcopilot.com","api.enterprise.githubcopilot.com"];
  if (copilot.some(host => originOf(model.baseUrl) === "https://" + host)) {
    for (const key of ["premium_models","premium_interactions","chat"]) {
      if (!headers["x-quota-snapshot-"+key]) continue;
      const fields = new URLSearchParams(headers["x-quota-snapshot-"+key]);
      const percent = number(fields.get("rem"));
      if (number(fields.get("ent")) > 0 && percent != null && percent <= 100) {
        out.push({period:"month",percent,resetAt:resetTime(fields.get("rst")),unit:""});
        break;
      }
    }
  }
  for (const slot of ["primary","secondary"]) {
    const p = "x-codex-" + slot;
    out.push(usedWindow(number(headers[p+"-window-minutes"]),headers[p+"-used-percent"],headers[p+"-reset-at"]));
  }
  for (const [id,minutes] of [["5h",300],["7d",10080]]) {
    const p = "anthropic-ratelimit-unified-" + id;
    const used = number(headers[p+"-utilization"]);
    if (used != null && used <= 1) out.push(usedWindow(minutes,used*100,headers[p+"-reset"]));
  }
  // Groq documents its unqualified requests header as RPD; other services
  // frequently use the same header for a per-minute limit.
  if (originOf(model.baseUrl) === "https://api.groq.com") {
    out.push(balance(1440,headers["x-ratelimit-remaining-requests"],headers["x-ratelimit-limit-requests"],null,"请求"));
  }
  for (const [key,unit] of [["requests","请求"],["tokens","Token"]]) {
    out.push(balance(1440,headers["x-ratelimit-remaining-"+key+"-day"],headers["x-ratelimit-limit-"+key+"-day"],null,unit));
  }
  return out.filter(Boolean);
}

export async function queryQuota(model, registry, signal, request = fetch) {
  const target = quotaEndpoint(model,registry.isUsingOAuth(model));
  if (!target) return [];
  const auth = await registry.getApiKeyAndHeaders(model);
  if (!auth.ok || (auth.baseUrl && originOf(auth.baseUrl) !== originOf(target.url))) return [];
  const supplied = new Headers(auth.headers);
  const bearer = supplied.get("authorization")?.match(/^Bearer (.+)$/i)?.[1] ||
    (target.kind === "opencode-go" && supplied.get("x-goog-api-key")) ||
    (["deepseek","opencode-go","minimax","moonshot","nanogpt","synthetic"].includes(target.kind) && supplied.get("x-api-key")) || auth.apiKey;
  if (!bearer || bearer === "pi-no-key") return [];
  const headers = { Accept:"application/json", Authorization:target.kind === "zai" ? bearer : "Bearer " + bearer };
  if (target.kind === "anthropic") headers["anthropic-beta"] = "oauth-2025-04-20";
  if (target.kind === "codex") {
    let account = supplied.get("chatgpt-account-id");
    if (!account) {
      try { account = JSON.parse(Buffer.from(bearer.split(".")[1], "base64url").toString())["https://api.openai.com/auth"]?.chatgpt_account_id; } catch {}
    }
    if (typeof account === "string" && account) headers["ChatGPT-Account-Id"] = account;
  }
  async function read(url, options) {
    const response = await request(url,{method:"GET",headers,signal,redirect:"error",...options});
    if (response.status === 401 || response.status === 403) {
      if (target.kind === "opencode-go") throw Object.assign(new Error("Quota authorization failed"), {status:response.status});
      return {};
    }
    if (!response.ok) throw new Error("Quota service unavailable");
    return await response.json() || {};
  }
  if (target.kind === "nanogpt") {
    // Independent meters: a subscription outage must not hide a valid cash balance.
    const [usage,wallet] = await Promise.allSettled([
      read(target.url), read(new URL("/api/check-balance",target.url).href,{method:"POST",headers:{Accept:"application/json","x-api-key":bearer}}),
    ]);
    if (usage.status === "rejected" && wallet.status === "rejected") throw usage.reason;
    return [...quotaFromBody("nanogpt",usage.value),...accountBalance("USD",wallet.value?.usd_balance),...accountBalance("XNO",wallet.value?.nano_balance)];
  }
  if (target.kind === "minimax" && bearer.startsWith("sk-api-")) {
    const body = await read(new URL("/account/query_balance",target.url).href);
    // The official CLI displays available_amount as supplied, without assuming a currency.
    return body.base_resp?.status_code === 0 ? accountBalance("",body.available_amount,body.voucher_balance,body.cash_balance) : [];
  }
  const body = await read(target.url);
  switch (target.kind) {
    case "deepseek": return deepseekBalances(body);
    case "moonshot": return body.status === false ? [] : accountBalance(new URL(target.url).hostname === "api.moonshot.cn" ? "CNY" : "USD",
      body.data?.available_balance, body.data?.voucher_balance, body.data?.cash_balance);
    case "novita": return accountBalance("USD",novitaDollars(body.availableBalance),null,novitaDollars(body.cashBalance));
    case "vercel": return accountBalance("USD",body.balance);
    case "poe": return accountBalance("积分",body.current_point_balance);
    case "venice": return ["USD","DIEM"].flatMap(unit => accountBalance(unit,body.data?.balances?.[unit]));
    default: return quotaFromBody(target.kind,body,model.id);
  }
}

// Quota queries are a nicety: ask only when what we have is older than FRESH (response headers
// keep it fresh for free on most services), and poll an idle session every POLL.
const FRESH = 5 * 60000, POLL = 15 * 60000, KEEP = 30 * 60000;

/** When the app last heard each model's quota (PI_DESKTOP_QUOTA_SEEN, "provider/modelId" -> ms). */
export function quotaSeen(text = process.env.PI_DESKTOP_QUOTA_SEEN) {
  try {
    const seen = JSON.parse(text || "{}");
    return seen && typeof seen === "object" && !Array.isArray(seen) ? seen : {};
  } catch { return {}; }
}

export function installQuota(pi) {
  const cache = new Map();
  const seen = quotaSeen();
  let current, timer, controller, revision = 0, evidence = 0;
  function stop() {
    ++revision;
    controller?.abort();
    controller = null;
    clearInterval(timer);
    current = null;
  }
  function publish(confirmed = false) {
    const {model,ctx,entry} = current;
    ctx.ui.setStatus("pi.desktop.quota",JSON.stringify({provider:model.provider, modelId:model.id,
      sessionId:ctx.sessionManager.getSessionId(), confirmed, issue:entry.issue, updatedAt:entry.updatedAt, windows:entry.windows, balances:entry.balances}));
  }
  function record(windows, partial = false) {
    const entry = current.entry;
    const now = Date.now();
    const rows = new Map();
    const key = w => JSON.stringify([w.period ?? w.minutes, w.unit]);
    if (partial) {
      for (const w of entry.windows) {
        if (now - w.updatedAt < KEEP && (!w.resetAt || w.resetAt > now)) rows.set(key(w),w);
      }
    }
    for (const w of windows) rows.set(key(w), {...w, updatedAt:now});
    entry.windows = [...rows.values()];
    entry.updatedAt = now;
    publish(true);
  }
  async function refresh(force = false) {
    if (!current?.target || controller || (!force && (Date.now()-current.entry.lastAttempt < 60000 || Date.now()-current.entry.updatedAt < FRESH))) return;
    current.entry.lastAttempt = Date.now();
    const generation = revision, previousEvidence = evidence, {model,ctx,entry} = current;
    controller = new AbortController();
    try {
      const rows = await queryQuota(model,ctx.modelRegistry,AbortSignal.any([controller.signal,AbortSignal.timeout(6500)]));
      if (generation !== revision) return;
      entry.issue = current.target.kind === "opencode-go" && !rows.length ? "no-meters" : null;
      entry.balances = rows.filter(r => r.currency !== undefined).map(r => ({...r,updatedAt:Date.now()}));
      const windows = rows.filter(r => r.percent !== undefined);
      const balanceOnly = ["deepseek","moonshot","novita","poe","vercel","venice"].includes(current.target.kind);
      if (!balanceOnly && previousEvidence === evidence) {
        record(windows);
      } else {
        entry.updatedAt = Date.now();
        publish(true);
      }
    } catch (error) {
      if (generation === revision && current.target.kind === "opencode-go") {
        entry.issue = error.status === 401 ? "auth" : error.status === 403 ? "forbidden" : "unavailable";
        if (error.status === 401 || error.status === 403) entry.windows = [];
        entry.updatedAt = Date.now();
        publish(true);
      }
    }
    finally { if (generation === revision) controller = null; }
  }
  function activate(model,ctx) {
    stop();
    if (!model) return;
    const key = JSON.stringify([model.provider,model.id,model.baseUrl]);
    // A new process starts from when the app last heard this model's quota, not from zero.
    const heard = Number(seen[model.provider + "/" + model.id]);
    const entry = cache.get(key) || {lastAttempt:0, updatedAt:Number.isFinite(heard) && heard <= Date.now() ? heard : 0, windows:[], balances:[]};
    cache.set(key,entry);
    const target = process.env.PI_OFFLINE === "1" ? null : quotaEndpoint(model,ctx.modelRegistry.isUsingOAuth(model));
    current = {model,ctx,entry,target};
    publish();
    if (!target) return;
    void refresh();
    timer = setInterval(refresh, POLL);
    timer.unref?.();
  }
  function observed(windows) {
    if (windows.length) { ++evidence; record(windows,true); }
  }
  pi.on("session_start", (_,ctx) => activate(ctx.model,ctx));
  pi.on("session_shutdown", stop);
  pi.on("model_select",(event,ctx) => activate(event.model,ctx));
  pi.on("after_provider_response",(event,ctx) => {
    if (current && ctx.model?.api !== "pi-virtual" && ctx.model?.provider === current.model.provider && ctx.model.id === current.model.id)
      observed(quotaFromHeaders(current.model,event.headers || {}));
  });
  pi.on("provider_stream_event",event => {
    if (current && event.provider === current.model.provider && event.model === current.model.id && event.data?.type === "codex.rate_limits")
      observed(codexWindows(event.data.rate_limits,false));
  });
  pi.on("agent_end", () => {
    if (timer) void refresh();
  });
  return (ctx, retry = false) => {
    if (retry && current?.model.provider === ctx.model?.provider && current?.model.id === ctx.model?.id) return refresh(true);
    cache.clear();
    if (ctx.model) delete seen[ctx.model.provider + "/" + ctx.model.id];
    activate(ctx.model,ctx);
  };
}
