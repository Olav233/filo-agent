import { expect, test } from "bun:test";
import { installQuota, quotaEndpoint, quotaFromBody, quotaFromHeaders, queryQuota } from "../src-tauri/desktop/quota.js";
import { installProviders } from "../src-tauri/desktop/providers.js";

test("classify Codex windows by duration, including a weekly-only primary window", () => {
  const windows = quotaFromBody("codex", { rate_limit:{primary_window:{limit_window_seconds:604800,used_percent:28,reset_at:1900000000},secondary_window:null} });
  expect(windows.map(w => [w.minutes,w.percent,w.resetAt])).toEqual([[10080,72,1900000000000]]);
  expect(quotaFromBody("codex",{rate_limit:{primary_window:{used_percent:0}}})).toEqual([]);
});
test("report only known periods and denominators, keeping zero remaining", () => {
  expect(quotaFromBody("zai",{data:{limits:[
    {type:"TOKENS_LIMIT",unit:3,number:5,percentage:100},{type:"CREDIT_LIMIT",unit:6,number:1,percentage:0},
    {type:"TIME_LIMIT",unit:5,number:1,percentage:70}
  ]}}).map(w=>[w.minutes,w.percent])).toEqual([[300,0],[10080,100]]);
  expect(quotaFromBody("openrouter",{data:{limit:10,limit_remaining:0,limit_reset:"daily"}})[0].remaining).toBe(0);
  expect(quotaFromBody("openrouter",{data:{limit:null,limit_remaining:null,limit_reset:null,usage_daily:1000}})).toEqual([]);
  expect(quotaFromBody("kimi",{limits:[{window:{duration:300,timeUnit:"TIME_UNIT_MINUTE"},detail:{remaining:"12",limit:"100"}}],usages:{limit_5h:{used_ratio:0},limit_7d:{used_ratio:0.4}}}).map(w=>w.percent)).toEqual([12,60]);
});
test("subscription headers and daily caps never turn per-minute limits into days", () => {
  const model={baseUrl:"https://api.groq.com/openai/v1"};
  const headers={"x-ratelimit-limit-requests":"100","x-ratelimit-remaining-requests":"80","x-ratelimit-limit-tokens":"1000","x-ratelimit-remaining-tokens":"30"};
  expect(quotaFromHeaders(model,headers).map(w=>[w.unit,w.percent])).toEqual([["请求",80]]);
  expect(quotaFromHeaders({baseUrl:"https://example.test"},headers)).toEqual([]);
  expect(quotaFromHeaders(model,{"anthropic-ratelimit-unified-5h-utilization":".32","anthropic-ratelimit-unified-7d-utilization":""}).map(w=>w.percent)).toEqual([68]);
  expect(quotaFromBody("anthropic",{five_hour:{utilization:32},seven_day:{utilization:null}}).map(w=>w.percent)).toEqual([68]);
});
test("active queries stay pinned to the matching service and only return numeric quota", async () => {
  const model={provider:"openrouter",id:"fixture",baseUrl:"https://openrouter.ai/api/v1"};
  const registry={isUsingOAuth:()=>false,getApiKeyAndHeaders:async()=>({ok:true,apiKey:"TEST_ONLY"})};
  let calls=0;
  async function request(url,options) {
    ++calls;
    expect(url).toBe("https://openrouter.ai/api/v1/key"); expect(options.redirect).toBe("error");
    expect(options.headers.Authorization).toBe("Bearer TEST_ONLY");
    return Response.json({data:{limit:80,limit_remaining:20,limit_reset:"weekly",label:"EXCLUDED"}});
  }
  expect((await queryQuota(model,registry,undefined,request))[0].percent).toBe(25);
  expect(await queryQuota({...model,baseUrl:"https://proxy.example.test"},registry,undefined,request)).toEqual([]);
  expect(await queryQuota(model,{...registry,getApiKeyAndHeaders:async()=>({ok:true,apiKey:"TEST_ONLY",baseUrl:"https://other.test"})},undefined,request)).toEqual([]);
  expect(quotaEndpoint({provider:"anthropic",baseUrl:"https://api.anthropic.com"},false)).toBeNull();
  expect(calls).toBe(1);
});
test("a response for a different active model cannot set the quota; raw headers stay private", () => {
  const events={}, sent=[];
  installQuota({on:(name,cb)=>events[name]=cb});
  const makeCtx=id=>({model:{provider:"local",id,baseUrl:"http://localhost:1"},sessionManager:{getSessionId:()=>"test"},modelRegistry:{isUsingOAuth:()=>false},ui:{setStatus:(_,v)=>sent.push(JSON.parse(v))}});
  const a=makeCtx("A"), b=makeCtx("B");
  events.session_start({},a);
  events.model_select({model:b.model},b);
  const headers={"x-codex-primary-window-minutes":"300","x-codex-primary-used-percent":"42","set-cookie":"DO_NOT_FORWARD"};
  events.after_provider_response({headers},a);expect(sent.at(-1).windows).toEqual([]);
  events.after_provider_response({headers},b);expect(sent.at(-1).windows[0].percent).toBe(58);
  events.after_provider_response({headers:{"x-codex-secondary-window-minutes":"10080","x-codex-secondary-used-percent":"80"}},b);
  expect(sent.at(-1).windows.map(w=>[w.minutes,w.percent])).toEqual([[300,58],[10080,20]]);
  expect(JSON.stringify(sent)).not.toContain("DO_NOT_FORWARD");
  events.session_shutdown();
});

test("DeepSeek reads exact account balances only from its official host", async () => {
  const model = {provider:"pi-desktop-demo", id:"example", baseUrl:"https://api.deepseek.com/anthropic"};
  const registry = {isUsingOAuth:()=>false, getApiKeyAndHeaders:async()=>({ok:true, headers:{"x-api-key":"TEST_ONLY"}})};
  let calls = 0;
  async function request(url, options) {
    calls++;
    expect(url).toBe("https://api.deepseek.com/user/balance");
    expect(options.method).toBe("GET");
    expect(options.redirect).toBe("error");
    expect(options.headers.Authorization).toBe("Bearer TEST_ONLY");
    return Response.json({is_available:false, balance_infos:[
      {currency:"CNY",total_balance:"0.00",topped_up_balance:"0.00",granted_balance:"0.00"},
      {currency:"USD",total_balance:"-0.000001"},
      {currency:"USD",total_balance:null}, {currency:"EUR",total_balance:"20"}
    ]});
  }
  expect(await queryQuota(model,registry,undefined,request)).toEqual([
    {currency:"CNY",total:"0.00",toppedUp:"0.00",granted:"0.00"},
    {currency:"USD",total:"-0.000001",toppedUp:null,granted:null},
  ]);
  const builtin = {...model, provider:"deepseek", baseUrl:"https://api.deepseek.com/v1/"};
  expect(quotaEndpoint(builtin,false)?.url).toBe("https://api.deepseek.com/user/balance");
  expect(await queryQuota({...builtin,baseUrl:"https://gateway.example/v1"},registry,undefined,request)).toEqual([]);
  expect(await queryQuota(builtin,registry,undefined,async()=>new Response(null,{status:401}))).toEqual([]);
  expect(calls).toBe(1);
});

test("a new process skips the query while the app heard the quota recently", async () => {
  const model = {provider:"deepseek", id:"deepseek-chat", baseUrl:"https://api.deepseek.com/v1"};
  const ctx = {model, sessionManager:{getSessionId:()=>"s"}, ui:{setStatus(){}},
    modelRegistry:{isUsingOAuth:()=>false, getApiKeyAndHeaders:async()=>({ok:true, headers:{"x-api-key":"TEST_ONLY"}})}};
  const realFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => { calls++; return Response.json({balance_infos:[{currency:"CNY",total_balance:"1.00"}]}); };
  const start = seen => {
    if (seen) process.env.PI_DESKTOP_QUOTA_SEEN = JSON.stringify(seen); else delete process.env.PI_DESKTOP_QUOTA_SEEN;
    const events = {};
    installQuota({on:(name,cb)=>events[name]=cb});
    events.session_start({},ctx);
    return events;
  };
  try {
    let events = start({"deepseek/deepseek-chat": Date.now() - 60000});
    await Bun.sleep(10); events.agent_end(); await Bun.sleep(10);
    expect(calls).toBe(0);
    events.session_shutdown();
    events = start({"deepseek/deepseek-chat": Date.now() - 10 * 60000});
    await Bun.sleep(10);
    expect(calls).toBe(1);
    events.session_shutdown();
  } finally {
    globalThis.fetch = realFetch;
    delete process.env.PI_DESKTOP_QUOTA_SEEN;
  }
});

test("OpenCode Go meters use the actual billing date across built-in and legacy API bases", async () => {
  const reset = "2027-02-01T00:00:00Z";
  const body = {usage:{
    rolling:{status:"ok",percent:30,resetsAt:reset}, weekly:{status:"rate-limited",percent:100},
    monthly:{status:"ok",percent:0,resetsAt:reset},
  }};
  const token = "TEST_ONLY";
  for (const path of ["/inference/go/anthropic","/inference/go/google/v1beta","/inference/go/openai/v1","/zen/go/v1/"]) {
    const model = {provider:"custom-id",id:"fixture",baseUrl:"https://opencode.ai"+path};
    const registry = {isUsingOAuth:()=>false,getApiKeyAndHeaders:async()=>({ok:true,headers:{"x-api-key":token}})};
    const rows = await queryQuota(model,registry,undefined,async(url,options) => {
      expect(url).toBe("https://opencode.ai/inference/go/v1/usage");
      expect(options.headers.Authorization).toBe("Bearer "+token);
      expect(options.redirect).toBe("error");
      return Response.json(body);
    });
    expect(rows.map(w => [w.period ?? w.minutes,w.percent])).toEqual([[300,70],[10080,0],["month",100]]);
    expect(rows[2].resetAt).toBe(Date.parse(reset));
  }
  for (const baseUrl of ["https://opencode.ai/inference/openai/v1","https://opencode.ai/zen/v1","https://opencode.ai.evil.test/inference/go","http://opencode.ai/inference/go","https://opencode.ai/inference/go?x=1"]) {
    expect(quotaEndpoint({baseUrl},false)).toBeNull();
  }
  expect(quotaFromBody("opencode-go",{usage:{weekly:{percent:null},monthly:{percent:107}}})).toEqual([]);
  expect(quotaFromBody("openrouter",{data:{limit:10,limit_remaining:3,limit_reset:"monthly"}})[0]).toMatchObject({period:"month",percent:30});
});

test("subscription meters distinguish remaining from used, unlimited, unavailable and unrelated models", () => {
  const text = {model_name:"MiniMax-M*",start_time:1000000000000,end_time:1000018000000,
    current_interval_total_count:1500,current_interval_usage_count:225,current_weekly_total_count:500,current_weekly_usage_count:0};
  const parse = extra => quotaFromBody("minimax",{base_resp:{status_code:0},model_remains:[
    { ...text,model_name:"image-01",current_interval_usage_count:1500 },{...text,...extra}
  ]},"MiniMax-M3");
  expect(parse({}).map(w=>[w.minutes,w.percent])).toEqual([[300,15],[10080,0]]);
  expect(parse({current_interval_remaining_percent:85,current_weekly_status:3}).map(w=>w.percent)).toEqual([85]);
  expect(parse({model_name:"video"})).toEqual([]);
  expect(quotaFromBody("synthetic",{subscription:{limit:100,requests:25}})[0].remaining).toBe(75);
  expect(quotaFromBody("synthetic",{rollingFiveHourLimit:{max:50,remaining:0},weeklyTokenLimit:{percentRemaining:81}}).map(w=>w.percent)).toEqual([0,81]);
  const nano={active:true,limits:{dailyInputTokens:120,weeklyInputTokens:1000,dailyImages:10},dailyInputTokens:{remaining:0},weeklyInputTokens:{remaining:300},dailyImages:{remaining:null,degraded:true}};
  expect(quotaFromBody("nanogpt",nano).map(w=>[w.minutes,w.remaining])).toEqual([[1440,0],[10080,300]]);
  expect(quotaFromBody("nanogpt",{...nano,active:false})).toEqual([]);
});

test("Copilot monthly response headers distinguish zero remaining from unlimited or missing entitlement", () => {
  const model={baseUrl:"https://api.individual.githubcopilot.com"};
  const headers={"x-quota-snapshot-premium_models":"ent=1500&rem=0&rst=2027-01-01T00:00:00Z"};
  expect(quotaFromHeaders(model,headers)).toEqual([{period:"month",percent:0,unit:"",resetAt:Date.parse("2027-01-01T00:00:00Z")}]);
  for(const header of ["ent=-1&rem=100","ent=0&rem=0","ent=100","ent=100&rem="]){
    expect(quotaFromHeaders(model,{"x-quota-snapshot-chat":header})).toEqual([]);
  }
  expect(quotaFromHeaders({baseUrl:"https://other.test"},headers)).toEqual([]);
});

test("official wallets return only the intended units and exact available amounts", async () => {
  const fixtures=[
    ["https://api.moonshot.cn/v1","/v1/users/me/balance",{data:{available_balance:0,cash_balance:-1,voucher_balance:0}},[["CNY","0"]]],
    ["https://api.moonshot.ai/v1","/v1/users/me/balance",{data:{available_balance:4.32}},[["USD","4.32"]]],
    ["https://api.minimax.io/anthropic","/account/query_balance",{base_resp:{status_code:0},available_amount:"10.0010"},[["","10.0010"]]],
    ["https://ai-gateway.vercel.sh/typesafe/v1","/v1/credits",{balance:"0.000010",total_used:"9000"},[["USD","0.000010"]]],
    ["https://api.venice.ai/api/v1","/api/v1/api_keys/rate_limits",{data:{balances:{USD:0,DIEM:12.5}}},[["USD","0"],["DIEM","12.5"]]],
    ["https://api.novita.ai/v3/openai","/openapi/v1/billing/balance/detail",{availableBalance:"10010",cashBalance:"5",creditLimit:"90000"},[["USD","1.0010"]]],
    ["https://api.poe.com/v1","/usage/current_balance",{current_point_balance:42},[["积分","42"]]],
  ];
  for (const [baseUrl,path,body,expected] of fixtures){
    const rows=await queryQuota({baseUrl,id:"m"},{isUsingOAuth:()=>false,getApiKeyAndHeaders:async()=>({ok:true,apiKey:"sk-api-fixture"})},undefined,async(url,options)=>{
      expect(url).toBe(new URL(baseUrl).origin+path);expect(options.method).toBe("GET");expect(options.redirect).toBe("error");
      return Response.json({...body,ignored:"PRIVATE_FIXTURE"});
    });
    expect(rows.map(r=>[r.currency,r.total])).toEqual(expected);
    expect(JSON.stringify(rows)).not.toContain("PRIVATE_FIXTURE");
  }
});

test("NanoGPT wallet and subscription are independent and stay on the configured official origin", async () => {
  const registry={isUsingOAuth:()=>false,getApiKeyAndHeaders:async()=>({ok:true,apiKey:"test"})};
  for(const failed of ["usage","wallet",null]){
    const rows=await queryQuota({baseUrl:"https://api.nano-gpt.com/api/v1"},registry,undefined,async(url,o)=>{
      expect(new URL(url).origin).toBe("https://api.nano-gpt.com");
      if(url.endsWith("/api/check-balance")){
        expect(o.method).toBe("POST");expect(o.headers["x-api-key"]).toBe("test");
        if(failed==="wallet")throw Error("transient");
        return Response.json({usd_balance:"0",nano_balance:"0.002",nanoDepositAddress:"PRIVATE_FIXTURE"});
      }
      expect(o.method).toBe("GET");expect(o.headers.Authorization).toBe("Bearer test");
      if(failed==="usage")throw Error("transient");
      return Response.json({active:true,limits:{dailyInputTokens:100},dailyInputTokens:{remaining:10}});
    });
    expect(rows.filter(r=>r.currency).length).toBe(failed==="wallet"?0:2);
    expect(rows.some(r=>r.percent===10)).toBe(failed!=="usage");
    expect(JSON.stringify(rows)).not.toContain("PRIVATE_FIXTURE");
  }
});

test("the session publishes the monthly meter then suppresses a superseded account response", async () => {
  const events={}, reports=[];
  installQuota({on:(name,callback)=>{events[name]=callback;}});
  const registry={isUsingOAuth:()=>false,getApiKeyAndHeaders:async()=>({ok:true,apiKey:"fixture"})};
  const ctx = id => ({model:{provider:"opencode-go",baseUrl:"https://opencode.ai/inference/go/openai/v1",id},
    modelRegistry:registry,sessionManager:{getSessionId:()=>"fixture"},ui:{setStatus:(_,s)=>reports.push(JSON.parse(s))}});
  const original = globalThis.fetch;
  let resolveFirst, calls=0;
  globalThis.fetch = async () => {
    if (++calls === 1) return new Promise(resolve=>{resolveFirst=resolve;});
    return Response.json({usage:{monthly:{percent:64,resetsAt:"2027-01-05T00:00:00Z"}}});
  };
  try {
    events.session_start({},ctx("old"));
    await Bun.sleep(5);
    const next=ctx("new");events.model_select({model:next.model},next);
    await Bun.sleep(5);
    resolveFirst(Response.json({usage:{monthly:{percent:1}}}));
    await Bun.sleep(5);
    expect(reports.at(-1)).toMatchObject({modelId:"new",confirmed:true,windows:[{period:"month",percent:36}]});
  } finally { events.session_shutdown(); globalThis.fetch=original; }
});

test("OpenCode Go publishes actionable 401/403 failures and manual retry can recover immediately", async () => {
  const events={}, sent=[];
  const retry=installQuota({on:(name,cb)=>{events[name]=cb;}});
  const ctx={model:{provider:"opencode-go",id:"kimi-k3.1-pro",baseUrl:"https://opencode.ai/inference/go/openai/v1"},
    sessionManager:{getSessionId:()=>"fixture"},ui:{setStatus:(_,value)=>sent.push(JSON.parse(value))},
    modelRegistry:{isUsingOAuth:()=>false,getApiKeyAndHeaders:async()=>({ok:true,apiKey:"fixture"})}};
  const original=globalThis.fetch;
  let code=401;
  try {
    globalThis.fetch=async()=>code===200 ? Response.json({usage:{rolling:{percent:40}}}) : Response.json({error:{message:"PRIVATE"}},{status:code});
    events.session_start({},ctx);await Bun.sleep(10);
    expect(sent.at(-1)).toMatchObject({confirmed:true,issue:"auth",windows:[]});
    code=403;await retry(ctx,true);expect(sent.at(-1).issue).toBe("forbidden");
    code=200;await retry(ctx,true);expect(sent.at(-1)).toMatchObject({issue:null,windows:[{minutes:300,percent:60}]});
    expect(JSON.stringify(sent)).not.toContain("PRIVATE");
  } finally { events.session_shutdown();globalThis.fetch=original; }
});

test("provider refresh acknowledges the new catalog and invalidates the active model's quota timestamp", async () => {
  const commands = {}, events = {}, statuses = {};
  const pi = { on: (name, cb) => { events[name] = cb; }, registerCommand: (name, cmd) => { commands[name] = cmd; } };
  const env = process.env.PI_DESKTOP_QUOTA_SEEN;
  process.env.PI_DESKTOP_QUOTA_SEEN = JSON.stringify({ "deepseek/deepseek-chat": Date.now() });
  const refresh = installQuota(pi);
  if (env === undefined) delete process.env.PI_DESKTOP_QUOTA_SEEN;
  else process.env.PI_DESKTOP_QUOTA_SEEN = env;
  installProviders(pi, refresh);
  let queries = 0;
  const original = globalThis.fetch;
  globalThis.fetch = async () => {
    queries++;
    return Response.json({ is_available: true, balance_infos: [{ currency: "CNY", total_balance: "5.00" }] });
  };
  const ctx = {
    model: { provider: "deepseek", id: "deepseek-chat", baseUrl: "https://api.deepseek.com/v1" },
    sessionManager: { getSessionId: () => "fixture" },
    ui: { setStatus: (key, value) => { statuses[key] = value; } },
    modelRegistry: { isUsingOAuth: () => false, getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "fixture" }) },
  };
  try {
    events.session_start({}, ctx);
    expect(queries).toBe(0);
    await commands["pi-desktop-reload-providers"].handler(JSON.stringify({ token: "ready" }), ctx);
    expect(statuses["pi.desktop.catalog"]).toBe("ready");
    await Bun.sleep(5);
    expect(queries).toBe(1);
    expect(JSON.parse(statuses["pi.desktop.quota"]).balances).toHaveLength(1);
  } finally { events.session_shutdown(); globalThis.fetch = original; }
});
