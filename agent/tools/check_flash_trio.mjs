// Node 24, offline. Only generated SQL and the original checker run in temporary directories.
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {mkdtempSync,readFileSync,rmSync,writeFileSync} from "node:fs";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {horizon} from "./horizon_cases.mjs";
import {strict,stats,runtime,settled,costUnits} from "./full_rules.mjs";
import {localAcceptance} from "./full_comparison.mjs";

const root=new URL("../../",import.meta.url);
const input=process.argv.slice(2).find(arg=>!arg.startsWith("--"));
const raw=readFileSync(input||new URL("docs/learning/l4-flash-trio-1218.json",root),"utf8");
assert(!/\/Users\/|127\.0\.0\.1:|\/private\/tmp\/|\/var\/folders\/|Authorization|Bearer |apiKey|providerSecret|requestHeaders|file:\/\/|sk-[A-Za-z0-9]{16}/i.test(raw));
const {frozen,free,runs,timeline}=JSON.parse(raw);
const engines=["filo","pi","zcode"],windows=[262144,500000],seeds=[1,5],rounds=[1,2];
const sum=(rows,fn)=>rows.reduce((a,v)=>a+fn(v),0);
const sha=b=>createHash("sha256").update(b).digest("hex");
const cash=s=>costUnits(s)*s.rate/1e8;
const count=(a,f)=>a.filter(f).length;
const key=r=>[r.window,r.variant,r.round].join("-");
assert.deepEqual([frozen.model,frozen.temperature,frozen.thinking,frozen.maxTokens,frozen.requests,frozen.limit],
  ["deepseek-flash",0,"disabled",4096,160,15]);
for(const [file,hash] of Object.entries(frozen.hashes)){
  if(file.startsWith("agent/tools/") || (process.argv.includes("--runtime") && file.includes("/")))
    assert.equal(sha(readFileSync(new URL(file,root))),hash,file);
}
for(const seed of seeds){
  const t=horizon(seed).projectCases[0];
  assert.equal(sha(JSON.stringify(t.replaySteps)),frozen.hashes["mock"+seed+".json"]);
}
for(const engine of engines)for(const w of windows)for(const v of seeds){
  const c=frozen.control["ctrl-1-"+engine+"-"+w+"-"+v];
  assert.deepEqual([c.steps,c.checks,c.calls,c.window],[16,7257,68,w]);
  for(const r of rounds)assert.equal(count(runs,a=>a.engine===engine&&key(a)===[w,v,r].join("-")),1);
}
assert.equal(runs.length,24);
assert(free.smoke.correct&&free.smoke.pass);
const local=localAcceptance(free.L0);
assert.deepEqual(local,free.accepted);
for(const delay of [0,300])for(const e of ["pi","filo"]){
  const rows=free.L0[delay][e],q=rows.flatMap(r=>r.quality);
  assert(q.length===34&&q.every(strict)&&sum(q,x=>x.checks||0)===5406);
  const a=runtime(rows);
  assert.equal(a.requests,102);
  local[delay][e]={start:a.start,local:a.perSessionLocal};
}
function verify(r){
  const study=horizon(r.variant),t=study.projectCases[0],n=r.answers.length;
  const dir=mkdtempSync(join(tmpdir(),"trio-check-"));
  assert.equal(r.confirmedWindow,r.window);
  assert(n<=16&&(r.error||n===16));
  assert(r.answers.every(a=>a.trim()));
  if(r.reason==="limit"){
    assert(r.code===1&&r.samples.length===frozen.requests&&r.samples.at(-1).turn===n+1);
    assert.deepEqual(r.errors,["ValueError"]);
  }else if(r.reason==="complete"){
    assert(r.code===0 && !r.error && r.samples.at(-1).turn===16 && !r.errors.length);
  }else assert(r.code!==0 && r.error);
  assert([r.quality,r.turnMs,r.snapshots].every(a=>a.length===n));
  assert(r.samples.length<=160&&r.samples.length>0);
  assert(r.durationMs>=sum(r.turnMs,x=>x)-16);
  if(r.engine==="zcode"){
    assert.equal(r.checkedBudgets,r.samples.length+Number(r.reason==="limit"));
    assert.equal(r.budgets.length,n);
    for(const b of r.budgets){
      assert.equal(b.input,r.window-4096);
      assert.equal(b.requests,count(r.samples,s=>s.turn===b.turn));
    }
  }
  for(const [i,s] of r.samples.entries()){
    assert(s.model===frozen.model && s.reasoning===0 && s.rate===2);
    assert(s.turn>=1&&s.turn<=16&&s.turn>=(r.samples[i-1]?.turn??1));
    assert(s.ms>0&&s.output>=0&&s.output<=4096&&s.cacheRead>=0&&s.uncachedInput>=0);
    assert.equal(s.cacheRead+s.uncachedInput,s.input);
    assert(s.startMs+s.ms<=r.durationMs+1);
  }
  try{
    for(const [file,body] of Object.entries(t.initial))writeFileSync(join(dir,file),body);
    for(const [i,answer] of r.answers.entries()){
      const files=r.snapshots[i];
      assert(Object.keys(files).every(f=>t.writable.includes(f)&&f.endsWith(".sql")));
      if(study.readOnly(t,i))assert.deepEqual(files,{});
      else for(const file of t.writable)writeFileSync(join(dir,file),files[file]??t.initial[file]);
      const actual=study.measureTurn(t,i,answer,dir);
      assert(!actual.unavailable);
      assert.deepEqual(actual,r.quality[i],[r.engine,key(r),i+1].join("/"));
    }
  }finally{rmSync(dir,{recursive:true,force:true})}
  const steps=t.inputs.map((prompt,i)=>{
    const a=r.samples.filter(s=>s.turn===i+1),q=r.quality[i];
    return {turn:i+1,sql:!study.readOnly(t,i),stage:q?.stage??t.stages[i-2]??study.reference.names[i],
      delivered:!!r.answers[i]?.trim(),strict:strict(q),content:!!q?.correct,format:q?.exactJson,
      ms:r.turnMs[i]??null,requests:a.length,cost:sum(a,cash),peak:Math.max(0,...a.map(s=>s.input))};
  });
  return {...r,steps,delivered:count(steps,s=>s.delivered),correct:count(steps,s=>s.strict),cost:sum(r.samples,cash)};
}
const data=runs.map(verify);
function group(rows){
  const s=rows.flatMap(r=>r.samples),steps=rows.flatMap(r=>r.steps),ok=count(steps,t=>t.strict),
    total=sum(rows,r=>r.durationMs)/1000,cost=sum(s,cash),sent=count(steps,t=>t.delivered);
  const roundOne=rows.filter(r=>r.round===1);
  let both=0,flip=0;
  for(const a of roundOne){
    const b=rows.find(r=>r.window===a.window&&r.variant===a.variant&&r.round===2);
    a.steps.forEach((v,i)=>{both+=Number(v.strict&&b.steps[i].strict);flip+=Number(v.strict!==b.steps[i].strict)});
  }
  return {n:rows.length,plan:steps.length,sent,ok,content:count(steps,t=>t.content),both,flip,
    full:count(rows,r=>r.delivered===16),sql:count(steps,t=>t.sql&&t.strict),sqlSent:count(steps,t=>t.sql&&t.delivered),
    formatOnly:count(steps,t=>t.content&&!t.strict),checks:sum(rows,r=>sum(r.quality,q=>q.checks||0)),
    violations:sum(rows,r=>r.violations)+sum(s,t=>count(t.actions,a=>a.blocked)),
    tools:sum(s,t=>t.actions.length),cap:count(rows,r=>r.samples.length===160&&r.delivered<16),
    sec:total,secPerOK:ok?total/ok:null,secPerSent:sent?total/sent:null,session:stats(rows.map(x=>x.durationMs/1000)),
    transfer:stats(s.map(x=>x.ms)),transferSec:sum(s,t=>t.ms)/1000,peak:Math.max(...s.map(t=>t.input)),
    requests:s.length,input:sum(s,t=>t.input),output:sum(s,t=>t.output),miss:sum(s,t=>t.uncachedInput),
    cost,first:sum(rows,r=>cash(r.samples[0])),failed:sum(rows.filter(r=>r.delivered<16),r=>r.cost),
    perOK:ok?cost/ok:null};
}
function paired(rows,a,b){
  const pairs=rows.filter(r=>r.engine===a).map(r=>[r,rows.find(x=>x.engine===b&&key(x)===key(r))]);
  let state=0x21cde401;
  const sample=(groups,f)=>{
    const ar=Array.from({length:10000},()=>f(groups.flatMap(()=>{
      state=(Math.imul(state,1664525)+1013904223)>>>0;
      return groups[Math.floor(groups.length*state/2**32)];
    }))).sort((x,y)=>x-y);
    return [f(pairs),ar[249],ar[9749]];
  };
  const tasks=[...new Set(pairs.map(([r])=>r.variant))].map(v=>pairs.filter(([r])=>r.variant===v));
  const ratio=k=>rs=>sum(rs,t=>t[0][k])/sum(rs,t=>t[1][k]);
  const stable=rs=>sum(rs,([x,y])=>{
    if(x.round!==1)return 0;
    const second=rs.find(([u])=>u.round===2&&u.window===x.window&&u.variant===x.variant);
    const both=(r,i)=>count(r.steps,s=>s.strict&&second[i].steps[s.turn-1].strict);
    return both(x,0)-both(y,1);
  });
  return {delta:sample(tasks,rs=>sum(rs,([x,y])=>x.correct-y.correct)),stable:sample(tasks,stable),
    fee:sample(pairs.map(p=>[p]),ratio("cost")),time:sample(pairs.map(p=>[p]),ratio("durationMs"))};
}
function summarize(rows){
  const common=rows.filter(r=>r.engine==="filo").flatMap(ref=>{
    const peers=engines.map(e=>rows.find(r=>r.engine===e&&key(r)===key(ref)));
    return ref.steps.flatMap((_,i)=>peers.every(r=>r.steps[i].delivered)?[peers.map(r=>r.steps[i])]:[]);
  });
  return {groups:Object.fromEntries(engines.map(e=>[e,group(rows.filter(r=>r.engine===e))])),
    common:engines.map((engine,i)=>({engine,n:common.length,ok:count(common,p=>p[i].strict),
      sec:sum(common,p=>p[i].ms)/1000,cost:sum(common,p=>p[i].cost)})),
    pairs:{fp:paired(rows,"filo","pi"),fz:paired(rows,"filo","zcode"),pz:paired(rows,"pi","zcode")}};
}
const report={local,all:summarize(data),cost:sum(data,r=>r.cost),settled:settled(timeline),delta:timeline.at(-1)?.delta};
for(const w of windows)report[w]=summarize(data.filter(r=>r.window===w));
for(const v of seeds)report["seed"+v]=summarize(data.filter(r=>r.variant===v));
assert(report.cost<=frozen.limit);
assert(timeline.length && timeline[0].delta===0 && timeline.every(t=>Number.isFinite(t.delta)));
report.sessions=data.map(({engine,window,variant,round,steps,delivered,correct,cost,durationMs,samples,error})=>
  ({engine,window,variant,round,steps,delivered,correct,cost,durationMs,requests:samples.length,error}));
if(process.argv.includes("--json"))console.log(JSON.stringify(report));
else {
  console.table(windows.flatMap(w=>engines.map(engine=>{
    const {sent,ok,full,peak,requests,sec,cost}=report[w].groups[engine];
    return {window:w,engine,sent,ok,full,peak,requests,sec,cost:cost.toFixed(6)};
  })));
  console.log("CNY",report.cost.toFixed(8),"balance delta",report.delta,"settled",report.settled);
}
