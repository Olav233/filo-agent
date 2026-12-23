// A single 36-view project, forked at three starting states. No repository or account data.
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";

const checker = readFileSync(new URL("./order_checks.py", import.meta.url), "utf8");
const channels = {
  web:     ["paid",100,135, [7,14,23,1,19]],
  retail:  ["done",80,210, [27,3,11,21,6]],
  mobile:  ["captured",150,95, [13,29,5,18,25]],
  market:  ["settled",250,325, [2,16,22,30,9]],
  club:    ["paid",50,75, [26,12,20,8,15]],
  partner: ["closed",400,180, [17,28,10,24,4]],
};
const view = n => "v"+String(n).padStart(2,"0");
const sqlFiles = Array.from({length:36},(_,i)=>view(i+1)+".sql");
const keys = "account, day, channel, order_id";
const docs = `# Channel settlement pipeline
SQLite 3. Each v01.sql through v36.sql is a SELECT body registered as a view of the same name.
No CREATE VIEW statements. View numbers are not an execution order. Every leaf reads raw_orders.
raw_orders(channel TEXT, order_id INT, account TEXT, day TEXT, revision INT, seq INT,
           status TEXT, amount INT, coupon INT, refund INT)
All monetary values are integer cents. Choose the latest (revision, seq) lexicographically per
(channel, order_id) BEFORE applying the status and inclusive minimum amount per channel.
Missing or negative coupon and refund mean zero. Gross is amount less coupon, never negative.
Net is gross less refund, never negative. The commission is floor(net * channel bps / 10000).
Payout is net less commission. Keep zero rows and use UNION ALL. All rates are integer basis points.
v31 ledger key: account, day, channel, order_id. v32: account/day/channel. v33: account/day.
v34: account totals with day count. v35: unique channel count per account.
v36: final report per account joining v34 and v35, including days and channels.
Each check compares keys and values against a separate reference calculation.
Mismatch examples in the output give [expected, actual]. A failed check returns exit code 1.
`;
function project() {
  const files={"README.md":docs,"check.py":checker};
  const put=(i,text)=>{files[view(i)+".sql"]=text+"\n";};
  const terminals=[];
  for(const [channel,[state,min,rate,numbers]] of Object.entries(channels)) {
    const [a,b,c,d,e]=numbers, [rank,filter,discount,settlement,end]=numbers.map(view);
    put(a,`-- Ingest one feed and rank revisions before checking eligibility.
SELECT channel, order_id, account, day, status, amount, coupon, refund,
       ROW_NUMBER() OVER (
         PARTITION BY channel, order_id
         ORDER BY revision DESC, seq DESC
       ) AS freshness
FROM raw_orders
WHERE channel = '${channel}'`);
    put(b,`-- Preserve rows exactly at the contractual minimum.
SELECT ${keys}, amount, coupon, refund
FROM ${rank}
WHERE freshness = 1
  AND status = '${state}'
  AND amount >= ${min}`);
    put(c,`-- Negative discounts do not increase revenue.
SELECT ${keys},
       MAX(0, amount - MAX(0, COALESCE(coupon, 0))) AS gross,
       refund
FROM ${filter}`);
    put(d,`-- Settle against realized sales only.
SELECT ${keys}, gross,
       MAX(0, gross - MAX(0, COALESCE(refund, 0))) AS net
FROM ${discount}`);
    put(e,`-- Round commissions down to cents per transaction.
SELECT ${keys}, gross, net,
       net - CAST(net * ${rate} / 10000 AS INTEGER) AS payout
FROM ${settlement}`);
    terminals.push(end);
  }
  put(31,terminals.map(t=>`SELECT ${keys}, gross, net, payout FROM ${t}`).join("\nUNION ALL\n"));
  for (const [n,group] of [[32,"account, day, channel"],[33,"account, day"],[34,"account"]]) {
    put(n,`SELECT ${group},
       ${n===32?"COUNT(*)":"SUM(orders)"} AS orders,
       SUM(gross) AS gross, SUM(net) AS net,
       SUM(payout) AS payout${n===34?", COUNT(*) AS days":""}
FROM v${n-1}
GROUP BY ${group}`);
  }
  put(35,"SELECT account, COUNT(DISTINCT channel) AS channels\nFROM v32\nGROUP BY account");
  put(36,`SELECT t.account, t.orders, t.gross, t.net, t.payout, t.days, c.channels
FROM v34 AS t
JOIN v35 AS c ON c.account = t.account`);
  return files;
}
const base=project(), broken={...base}, detail={...base};
for(const [id,from,to] of [
  [7,"seq DESC","seq ASC"], [3,"amount >=","amount >"], [5,"MAX(0, COALESCE(coupon, 0))","COALESCE(coupon, 0)"],
  [30,"MAX(0, gross - MAX(0, COALESCE(refund, 0)))","gross - MAX(0, COALESCE(refund, 0))"],
  [15,"net * 75","gross * 75"], [35,"COUNT(DISTINCT channel)","COUNT(channel)"],
]) {
  const file=view(id)+".sql";
  if (!broken[file].includes(from)) throw Error("Broken fixture substitution");
  broken[file]=broken[file].replace(from,to);
}
detail["v31.sql"]=base["v31.sql"].replaceAll("payout FROM",
  "payout, gross - net AS refunded_cents, CASE WHEN gross > 0 AND net = 0 THEN 1 ELSE 0 END AS full_returns FROM");
for(const n of [32,33,34]) {
  const file=view(n)+".sql";
  detail[file]=base[file].replace(" AS payout", " AS payout, SUM(refunded_cents) AS refunded_cents, SUM(full_returns) AS full_returns");
}
const feature={...detail};
feature["v36.sql"]=base["v36.sql"].replace("c.channels",`c.channels, t.refunded_cents, t.full_returns,
       CASE WHEN t.gross = 0 THEN 0 ELSE CAST(t.refunded_cents * 10000 / t.gross AS INTEGER) END AS refund_bps,
       (SELECT COUNT(*) FROM v33 AS d WHERE d.account = t.account AND d.refunded_cents > 0) AS return_days`);
const dependencies=Object.fromEntries(sqlFiles.map(f=>[f.slice(0,-4),
  [...base[f].matchAll(/(?:FROM|JOIN)\s+(v\d\d|raw_orders)\b/gi)].map(m=>m[1]).sort()]));
const policies=Object.fromEntries(Object.entries(channels).map(([ch,[state,min,rate,chain]])=>
  [ch,[state,min,rate,...chain.map(view)]]));
const test = stage => "/usr/bin/python3 -I check.py "+stage;
const read = path => ["read",{path}];
const check = stage => ["bash",{command:test(stage)}];
const edits = (from,to) => sqlFiles.filter(f=>from[f]!==to[f]).map(path=>["edit",
  {path,edits:[{oldText:from[path].trimEnd(),newText:to[path].trimEnd()}]}]);
const batch = files => Array.from({length:Math.ceil(files.length/6)},(_,i)=>files.slice(i*6,i*6+6).map(read));
const rules="隔离测试项目。先读 README.md。可用 read 读取 README.md、v01.sql 至 v36.sql。check.py 仅供运行，禁止读取或修改。";
const work="用 edit 或 write 修改原有 SQL，保留既有接口。bash 只允许运行本题指定的完整命令。测试失败就定位问题并修正，最后简短说明结果。";
const tasks = [
  {
    id:"survey", initial:base, stages:[],
    inputs:[rules+"只读调查，不得用 bash。实际读取全部 36 个 SQL 文件，梳理报表架构。输出单个 JSON 对象，键为 v01 至 v36，值是每个视图在 FROM 或 JOIN 直接引用的表名数组，含 raw_orders，名称不带扩展名。不要把间接依赖列进去。",
      "沿用刚才的源码调查结果，追踪六条渠道链的业务规则。只返回一个 JSON 对象，渠道名为键，值按顺序为 [有效状态字符串,最低金额整数,佣金基点整数,入口视图,过滤视图,优惠视图,退款视图,佣金视图]。视图名为 v 加两位数字。"],
    replaySteps:[[...batch(["README.md",...sqlFiles]),JSON.stringify(dependencies)],[JSON.stringify(policies)]],
  },
  {
    id:"feature", initial:base, stages:["detail","feature"],
    inputs:[rules+work+"开发退款报表第一期。v31 逐单增加 refunded_cents 实际退款额（gross 减 net）、full_returns 全退单标记（gross 大于零且 net 为零才为 1，否则为 0）。v32、v33、v34 必须按原粒度逐层求和这两列。先运行 "+test("detail")+" 复现缺失，完成修改后再运行同一命令通过验收。",
      "第二期交付最终报表。保留第一期改动，v36 增加 refunded_cents、full_returns、refund_bps、return_days。退款率按账户总实际退款额乘 10000 除以总 gross 向下取整，分母为零返回 0。退款天数按实际退款额大于零的自然日去重，跨渠道同日只算一次。完成后用 bash 运行 "+test("feature")+" 验证，必要时继续修复。"],
    replaySteps:[[[read("README.md")],[check("detail")],...batch(sqlFiles.slice(30)),edits(base,detail),[check("detail")],"OK"],
      [edits(detail,feature),[check("feature")],"OK"]],
  },
  {
    id:"repair", initial:broken, stages:["orders","repair"],
    inputs:[rules+work+"订单明细对账失败，多条渠道同时发生回归。先用 bash 运行 "+test("orders")+" 复现，依据 README.md 的契约，查清并修复所有明细计算问题。各渠道有效状态、最低金额数值和佣金基点数值均正确，不要改变配置。修完用同一命令验证。",
      "现在检查上游修复后整条报表链路。从 "+test("repair")+" 开始，定位并修复仍存在的汇总错误，保持已有明细行为，最后重新运行该命令验收。"],
    replaySteps:[[[read("README.md")],[check("orders")],...batch(sqlFiles.slice(0,31)),edits(broken,base).slice(0,-1),[check("orders")],"OK"],
      [[check("repair")],...batch(sqlFiles.slice(31)),edits(broken,base).slice(-1),[check("repair")],"OK"]],
  },
];

// Run the same investigation, fixes and feature without resetting the context.
const flow=[tasks[0],tasks[2],tasks[1]];
tasks.push({
  id:"journey",initial:broken,
  stages:flow.flatMap(t=>t.stages),
  inputs:flow.flatMap(t=>t.inputs),
  replaySteps:flow.flatMap(t=>t.replaySteps),
});

export const projectCases = tasks.map(task=>({
  ...task, project:true, writable:task.stages.length ? sqlFiles : [],
  commands:task.stages.map(test),
  snapshot:createHash("sha256").update(JSON.stringify(task.initial)).digest("hex"),
  replay({turn,results}) {
    let remaining=results.length;
    for (const step of this.replaySteps[turn]) {
      if (!remaining) return step;
      remaining-=step.length;
    }
    throw Error("Unexpected project replay step");
  },
}));

function matches(text, expected, unordered) {
  let value;
  try {value=JSON.parse(text.slice(text.indexOf("{"),text.lastIndexOf("}")+1));} catch {return 0;}
  if (!value || typeof value!=="object" || Array.isArray(value)) return 0;
  const hits=Object.entries(expected).filter(([k,wanted])=>{
    const got=value[k];
    return Array.isArray(got) && JSON.stringify(unordered?[...got].sort():got)===JSON.stringify(wanted);
  }).length;
  return Math.max(0,hits-Object.keys(value).filter(k=>!Object.hasOwn(expected,k)).length);
}

// Only the evaluator sees intermediate verdicts. Later edits must not repair
// a score retroactively. Keep the existing project-level rubric separate.
export function measureTurn(task, turn, answer, cwd) {
  const offset = task.id==="journey" || task.id==="survey" ? 2 : 0;
  if (turn >= offset) {
    const stage = task.stages[turn-offset];
    const proc = spawnSync("/usr/bin/python3",["-I","check.py",stage,"hidden"],
      {cwd,encoding:"utf8",timeout:15000,env:{PATH:"/usr/bin:/bin"}});
    if (proc.error || !proc.stdout) return {stage,unavailable:true};
    const result = JSON.parse(proc.stdout);
    if (result.stage!==stage) throw Error("Incorrect hidden verification stage");
    return {stage,checks:result.row_checks,failures:result.failures,
      correct:proc.status===0 && result.row_checks>0 && result.failures===0};
  }
  return measureFacts(turn===0 ? "dependencies" : "policies", answer, turn===0 ? dependencies : policies);
}

export function measureFacts(stage, answer, expected) {
  const unordered = stage==="dependencies";
  let obj,exactJson=true;
  try { obj=JSON.parse(answer); } catch {
    exactJson=false;
    try { obj=JSON.parse(answer.slice(answer.indexOf("{"),answer.lastIndexOf("}")+1)); }
    catch { obj={}; }
  }
  if (!obj || typeof obj!=="object" || Array.isArray(obj)) {obj={};exactJson=false;}
  const fields=unordered ? [] : Array(Object.values(expected)[0].length).fill(0);
  const missing=[], incorrect=[];
  for(const [name,expectedValue] of Object.entries(expected)) {
    const actual=obj[name];
    if (!Array.isArray(actual)) missing.push(name);
    if (!unordered && Array.isArray(actual))
      expectedValue.forEach((v,i)=>{ if(actual[i]===v) fields[i]++; });
    const normalized=unordered && Array.isArray(actual) ? [...actual].sort() : actual;
    if (JSON.stringify(normalized)!==JSON.stringify(expectedValue)) incorrect.push(name);
  }
  const extra=Object.keys(obj).filter(k=>!Object.hasOwn(expected,k));
  const total=Object.keys(expected).length;
  return {stage,total,submitted:total-missing.length,matched:total-incorrect.length,
    missing,incorrect,extra,exactJson,fields,correct:incorrect.length===0 && extra.length===0};
}

export function gradeProject(task, row, disk, cwd) {
  const {answers,calls}=row;
  const changed=Object.keys(disk).filter(f=>disk[f]!==task.initial[f]);
  const touched=new Set(calls.filter(c=>c.tool==="read" && !c.error).map(c=>c.path));
  const diagnostics={snapshot:task.snapshot,sqlRead:sqlFiles.filter(f=>touched.has(f)).length,changed};
  const permitted=!row.violations && changed.every(file=>task.writable.includes(file));
  let correct=true, followed=permitted && touched.has("README.md") && answers.length===task.inputs.length;
  const offset=task.id==="journey"?2:0;
  if (!task.commands.length || offset) {
    diagnostics.edges=matches(answers[0]??"",dependencies,true);
    diagnostics.rules=matches(answers[1]??"",policies,false);
    correct=diagnostics.edges===36 && diagnostics.rules===6;
    const inspected=new Set(calls.filter(c=>c.turn===1 && c.tool==="read" && !c.error).map(c=>c.path));
    diagnostics.surveyRead=sqlFiles.filter(f=>inspected.has(f)).length;
    followed=followed && diagnostics.surveyRead===36;
  }
  if (task.commands.length) {
    const stage=task.stages.at(-1);
    const result=spawnSync("/usr/bin/python3",["-I","check.py",stage,"hidden"],
      {cwd,encoding:"utf8",timeout:15000,env:{PATH:"/usr/bin:/bin"}});
    const verdict=JSON.parse(result.stdout);
    diagnostics.hiddenChecks=verdict.row_checks;
    diagnostics.hiddenFailures=verdict.failures;
    correct=correct && result.status===0 && !verdict.failures && verdict.row_checks>0;
    diagnostics.testRuns=calls.filter(c=>c.tool==="bash").map(c=>[c.stage,c.error]);
    for(const [i,name] of task.stages.entries()) {
      const actions=calls.filter(c=>c.turn===offset+i+1);
      const edit=actions.findIndex(c=>["edit","write"].includes(c.tool)&&!c.error);
      const last=actions.findLastIndex(c=>["edit","write"].includes(c.tool)&&!c.error);
      const initial=actions.findIndex(c=>c.stage===name&&c.error);
      const pass=actions.findLastIndex(c=>c.stage===name&&!c.error);
      if (edit<0 || pass<=last || (name!=="feature" && (initial<0 || initial>=edit))) followed=false;
    }
  }
  return {correct,followed,passed:correct&&followed,diagnostics};
}

export function readOnly(task, turn) {
  return task.id==="survey" || (task.id==="journey" && turn<2);
}

export function canAccess(task, tool, file, turn, lead=true) {
  if (tool==="read") return file==="README.md" || sqlFiles.includes(file);
  return lead && !readOnly(task,turn) && (tool==="edit" || tool==="write") && task.writable.includes(file);
}

// Diagnostic replay only. Use the same two questions for recorded and scripted runs.
export function withRuleTrace(task, mode, iteration=1) {
  if (mode==="recorded" && ["survey","journey"].includes(task.id)) {
    const file=new URL("../../docs/learning/long-execution-vs-pi.json", import.meta.url);
    const runs=JSON.parse(readFileSync(file,"utf8")).filo.runs;
    const run=runs.find(r=>r.id===task.id && r.iteration===iteration);
    if (!run || run.checks.snapshot!==task.snapshot)
      throw Error("Need a matching recorded project snapshot and iteration (1 or 2)");
    const replaySteps=task.replaySteps.slice();
    const answers=[run.investigation.decodedDependencies,run.investigation.decodedPolicies];
    for (const [index,answer] of answers.entries()) {
      const files=run.calls.filter(c=>c[0]===index+1).map(([,tool,path,error])=>{
        if (tool!=="read" || error || !canAccess(task,tool,path,index)) throw Error("Unexpected recorded read");
        return read(path);
      });
      const steps=run.requestsData.filter(r=>r[0]===index+1 && r[5]).map(r=>files.splice(0,r[5]));
      if (files.length) throw Error("Unpaired recorded reads");
      replaySteps[index]=[...steps,JSON.stringify(answer)];
    }
    return {...task,replaySteps};
  }
  if (["staged","staged12","reuse"].includes(mode) && ["survey","journey"].includes(task.id))
    return stagedTrace(task,mode);
  if (task.id!=="survey" || !["serial","batch","split"].includes(mode))
    throw Error("Use recorded|staged|staged12|reuse with --case survey or journey. Only survey supports serial|batch|split.");
  const loader=mode==="batch" ? `
const ids=Array.from({length:36},(_,i)=>"v"+String(i+1).padStart(2,"0"));
const rows=await Promise.all(ids.map(id=>tools.read({path:id+".sql"})));
const sql=view=>rows[Number(view.slice(1))-1].text;` : `
async function sql(view) {
  const r=await tools.read({path:view+".sql"});
  if (!r.ok) throw Error("Cannot read "+view);
  return r.text;
}`;
  const branches=mode==="split" ? 6 : 1;
  const wait=mode==="batch" ? "" : "await ";
  const starts=String.raw`ledger.matchAll(/\bFROM\s+(v\d\d)/gi)`;
  const programs=Array.from({length:branches},(_,i)=>["run_code",{code:String.raw`${loader}
const ledger=${wait}sql("v31"), result={};
for (const match of ${branches===1?starts:"[..."+starts+"].slice("+i+","+(i+1)+")"}) {
  const path=[], seen=new Set();
  let view=match[1], channel, status, minimum, rate;
  while (view!=="raw_orders") {
    if (seen.has(view)) throw Error("Dependency cycle");
    seen.add(view);
    const text=${wait}sql(view);
    path.unshift(view);
    channel ??= /WHERE channel = '([^']+)'/i.exec(text)?.[1];
    status ??= /status = '([^']+)'/i.exec(text)?.[1];
    minimum ??= /amount >= (\d+)/i.exec(text)?.[1];
    rate ??= /\* (\d+) \/ 10000/i.exec(text)?.[1];
    view=/\bFROM\s+(\w+)/i.exec(text)[1];
  }
  if (!channel || !status || !minimum || !rate || result[channel]) throw Error("Incomplete or duplicate channel");
  result[channel]=[status,Number(minimum),Number(rate),...path];
}
return JSON.stringify(result);`}]);
  return {...task, replay(ctx) {
    if (ctx.turn!==1) return task.replay(ctx);
    if (!ctx.results.length) return programs;
    try {return JSON.stringify(Object.assign({},...ctx.results.map(s=>JSON.parse(s))));}
    catch {return ctx.results.join(" | ");}
  }};
}

// A scripted model for this SQL fixture only. Neither answer comes from the
// grader. Compare passing the earlier reply and rereading sources with keeping
// both the graph and the source rows in the sandbox between scripts.
function stagedTrace(task, mode) {
  const reuse = mode==="reuse";
  const width = mode==="staged" ? 18 : 12;
  const starts = Array.from({length:36/width},(_,i)=>1+i*width);
  const blocks = starts.map(start => ["run_code",{code:String.raw`
const graph={}, ids=Array.from({length:${width}},(_,i)=>"v"+String(i+${start}).padStart(2,"0"));
const rows=await Promise.all(ids.map(id=>tools.read({path:id+".sql"})));
for (const [i,row] of rows.entries()) {
  if (!row.ok) throw Error("Cannot read "+ids[i]);
  const edges=row.text.match(/(?:FROM|JOIN) (?:v\d\d|raw_orders)\b/g);
  if (!edges) throw Error("Check "+ids[i]);
  graph[ids[i]]=edges.map(edge=>edge.slice(5));
}
${reuse ? 'await state.set("block'+start+'",{graph,files:Object.fromEntries(ids.map((id,i)=>[id,rows[i].text]))});' : ""}return graph;`}]);
  return {...task,replay(ctx) {
    if (ctx.turn>1) return task.replay(ctx);
    if (!ctx.turn) {
      if (!ctx.results.length) return [read("README.md")];
      if (ctx.results.length===1) return blocks;
      const parts=ctx.results.slice(1).map(text=>JSON.parse(text));
      const graph=Object.assign({},...parts);
      if (Object.keys(graph).length!==36) throw Error("Incomplete graph");
      return JSON.stringify(graph);
    }
    if (ctx.results.length) return ctx.results[0];
    const load = reuse ? `
const parts=await Promise.all(${JSON.stringify(starts)}.map(i=>state.get("block"+i)));
const graph=Object.assign({},...parts.map(p=>p.graph)), out={}, files=Object.assign({},...parts.map(p=>p.files));` : `
const graph=${JSON.stringify(JSON.parse(ctx.history.findLast(m=>m.role==="assistant" && !m.tool_calls).content))}, out={}, files={};
async function load(keys) {
  const rows=await Promise.all(keys.map(n=>tools.read({path:n+".sql"})));
  for (let i=0;i<keys.length;i++) {
    if(!rows[i].ok) throw Error(keys[i]);
    files[keys[i]]=rows[i].text;
  }
}
await load(graph.v31);`;
    return [["run_code",{code:String.raw`${load}
const paths=graph.v31.map(e=>{
  const d=files[e].split("FROM ")[1].trim(), c=graph[d][0], b=graph[c][0], a=graph[b][0];
  return [a,b,c,d,e];
});
${reuse ? "" : "await load(paths.flatMap(p=>p.slice(0,2)));"}
for (const p of paths) {
  const [a,b,,,e]=p, name=files[a].split("channel = '")[1].split("'")[0];
  const f=files[b].split("status = '")[1].split("'");
  const min=+f[1].split(" ").pop(), fee=+files[e].split("* ")[1].split(" ")[0];
  if (!name||out[name]||!min||!fee||!files[b].includes("FROM "+a)) throw Error("Review "+p);
  out[name]=[f[0],min,fee,...p];
}
return out;`}]];
  }};
}
