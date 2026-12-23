// Offline only. Node 24. Run from the repository root. No model or access to user sessions.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual as equal } from "node:util";
import { extendedTasks, gradeExtended } from "./full_layers.mjs";
import { order, percentile, runtime, stats, strict } from "./full_rules.mjs";
import { localAcceptance } from "./full_comparison.mjs";

const root = new URL("../../",import.meta.url);
const args = process.argv.slice(2);
const content = readFileSync(args.find(k=>!k.startsWith("--")) ?? new URL("docs/learning/l4-sol-windows-1218.json",root),"utf8");
assert(!/\/Users\/|127\.0\.0\.1:|\/private\/tmp\/|\/var\/folders\/|Authorization|Bearer |apiKey|providerSecret|requestHeaders|file:\/\//i.test(content));
const {frozen:f,free,runs,probe,probeHash}=JSON.parse(content);
const digest=name=>createHash("sha256").update(readFileSync(new URL(name,root))).digest("hex");
const sum=(a,fn)=>a.reduce((v,x)=>v+fn(x),0);
const count=(a,fn)=>a.filter(fn).length;
const engines=["filo","pi"], windows=[262144,500000], seeds=[1,5], rounds=[1,2];
const tools=["bash","edit","read","write"];
const tasks=extendedTasks({layer:"L4",engine:"filo"});
const plan=rounds.flatMap(round=>order(round).flatMap(engine=>
  (round===1 ? windows : windows.toReversed()).flatMap((window,j)=>
    (j ? seeds.toReversed() : seeds).map(variant=>({round,engine,window,variant})))));
assert.deepEqual(f.runs,plan);
assert.deepEqual([f.model,f.effort,f.pi,f.provider,f.timeoutSeconds,f.limit,f.outputReserve],
  ["gpt-6.2-sol","high","1.7.0","subscription",600,160,4096]);
assert.equal(digest("agent/tools/fixtures/l4-sol-windows-1218/sol_l4_session.mjs.txt"),f.driver);
for(const [name,hash] of Object.entries(f.files)){
  if(!args.includes("--runtime") && !/\/tools\/(full_rules|full_layers|full_comparison|horizon_cases|robust_cases|order_checks|project_cases|collaboration_cases)\./.test(name)) continue;
  assert.equal(digest(name),hash,name);
}
assert.deepEqual(f.controls,free.controls);
assert.equal(Object.keys(f.controls).length,8);
for(const {engine,variant,window} of plan.slice(0,8)) {
  assert.deepEqual(f.controls[["ctrl",1,engine,window,variant].join("-")],
    {steps:16,checks:7257,requests:68,compactions:0,window});
}
assert(free.smoke.correct && free.smoke.pass);
assert(engines.every(e=>free.meter[e].n===200));
assert(Math.abs(free.meter.filo.median-free.meter.pi.median)<=5);
const local=localAcceptance(free.L0);
assert.deepEqual(local,free.accepted);
for(const d of [0,300]){
  const byArm=free.L0[d];
  const signature=rs=>rs.map(x=>[x.id,x.tools.toSorted()]);
  assert.deepEqual(signature(byArm.filo),signature(byArm.pi));
  for(const e of engines){
    const rows=byArm[e], q=rows.flatMap(x=>x.quality);
    assert(q.length===34 && q.every(strict) && rows.every(r=>r.passed && !r.violations));
    assert.equal(sum(q,x=>x.checks??0),5406);
    local[d][e]=runtime(rows);
    assert.equal(local[d][e].requests,102);
  }
}
assert(Math.abs(local[300].filo.transfer.median-local[300].pi.transfer.median)<=5);

const columns={
  initialAudit:["佣金基点","佣金视图","佣金","实付"],
  rounding:["第一笔佣金","第二笔佣金","总实付","费率基点"],
  release:["状态","最低金额","最初佣金基点","最终佣金基点","过滤视图","佣金视图","佣金","实付"],
};
function missedFields(t,i,answer,{q,strict,delivered}){
  if(strict) return [];
  if(!delivered) return ["未交付"];
  if(q.checks!=null) return ["SQL "+q.stage+" "+q.failures+"/"+q.checks];
  const gold=t.study.reference.gold[i];
  let actual;
  try { actual=JSON.parse(answer); } catch { return ["JSON 格式"]; }
  if(!actual||typeof actual!=="object"||Array.isArray(actual)) return ["JSON 类型"];
  const issues=[];
  for(const key of Object.keys(actual)) if(!Object.hasOwn(gold,key)) issues.push("多余 "+key);
  for(const [key,want] of Object.entries(gold)) {
    const got=actual[key];
    if(!Object.hasOwn(actual,key)) issues.push("缺少 "+key);
    else if(!equal(want,got)){
      if(!Array.isArray(got)||!Array.isArray(want)||got.length!==want.length) issues.push(key);
      else for(const [j,v] of want.entries()) if(!equal(v,got[j])) issues.push(key+"."+(columns[q.stage]?.[j]??("第"+(j+1)+"项")));
    }
  }
  if(!issues.length) issues.push("格式或重复键");
  return issues;
}
function grade(r,t){
  const n=r.answers.length;
  assert(n<=16 && (r.error || n===16));
  assert([r.quality,r.snapshots,r.turnMs].every(a=>a.length===n));
  const dir=mkdtempSync(join(tmpdir(),"l4-audit-"));
  try {
    // Only the original public program and a bounded set of SQL files enter the checker.
    for(const [name,text] of Object.entries(t.initial)) writeFileSync(join(dir,name),text);
    for(const [i,answer] of r.answers.entries()){
      const files=r.snapshots[i];
      assert(Object.keys(files).every(name=>t.writable.includes(name)&&name.endsWith(".sql")));
      if(t.study.readOnly(t,i)) assert.deepEqual(files,{});
      else for(const name of t.writable) writeFileSync(join(dir,name),files[name]??t.initial[name]);
      const quality=t.study.measureTurn(t,i,answer,dir);
      assert(!quality.unavailable);
      assert.deepEqual(quality,r.quality[i],[r.engine,r.round,r.variant,i+1].join("/"));
    }
  } finally {rmSync(dir,{recursive:true,force:true})}
  return gradeExtended(t,r);
}
function usage(ss) {
  const fields=["input","cacheRead","uncachedInput","output","reasoning","ms","hints","progressHints"];
  const metered=ss.filter(x=>x.complete);
  const totals=Object.fromEntries(fields.map(k=>[k,sum(["input","cacheRead","uncachedInput","output","reasoning"].includes(k)?metered:ss,s=>s[k])]));
  // A broken HTTP stream may have no transfer end timestamp. Keep the
  // wall clock measurement and never count its unknown latency as zero.
  const timed=ss.filter(x=>Number.isFinite(x.ms));
  if (timed.length!==ss.length) totals.ms=null;
  const {input,cacheRead,output}=totals;
  return {...totals,total:input+output,hit:input?cacheRead/input:null,requests:ss.length,
    unmetered:ss.length-metered.length,peak:Math.max(0,...metered.map(x=>x.input)),transfer:stats(timed.map(x=>x.ms)),first:stats(ss.map(x=>x.firstMs))};
}
function verify(r,j,source=runs,expected=plan,declared=tools){
  const {engine,round,window,variant,samples}=r, t=tasks.find(x=>x.variant===variant);
  assert.deepEqual({engine,round,window,variant},expected[j]);
  assert.equal(window,r.confirmedWindow);
  assert(r.ended && Date.parse(r.ended)>=Date.parse(r.started));
  if(j){
    const p=source[j-1], gap=Date.parse(r.started)-Date.parse(p.ended);
    assert(gap>=(p.round===round&&p.engine===engine?0:300000),String(gap));
  }
  assert(samples.length && samples.length<=f.limit);
  for(const [i,x] of samples.entries()){
    assert(x.turn>=1 && x.turn<=16 && x.turn>=(samples[i-1]?.turn??1));
    assert(x.startMs>=(samples[i-1]?.startMs??0));
    assert.equal(x.returned,f.model);
    assert.equal(x.effort,f.effort);
    assert.equal(x.returnedEffort,f.effort);
    assert(x.status===200 && x.firstMs>=0);
    const brokenStream=r.errors.includes("IncompleteRead") && i===samples.length-1;
    if(brokenStream) {
      assert.equal(r.error,"filo-incomplete");
      assert(!x.complete && !("ms" in x) && r.durationMs>=x.startMs+x.firstMs);
    } else assert(x.ms>=x.firstMs);
    if(!x.complete){
      // Preserve the failed stream as an attempt. It has no billable usage frame.
      assert(r.error && (brokenStream ||
        (r.errors.includes("response.failed") && r.errors.includes("missing-completion"))));
      assert.equal(i,samples.length-1);
      assert.equal(x.turn,r.answers.length+1);
      assert.equal(x.kind,"main");
      assert.deepEqual(x.tools,declared);
      assert.equal(x.requested,f.effort);
      assert(["input","output","cacheRead","uncachedInput","reasoning"].every(k=>!(k in x)));
      continue;
    }
    assert.equal(x.cacheRead+x.uncachedInput,x.input);
    assert([x.cacheRead,x.uncachedInput,x.input,x.output,x.reasoning].every(n=>Number.isSafeInteger(n)&&n>=0));
    assert(x.output>=x.reasoning && x.actions.every(a=>declared.includes(a)));
    if(x.kind==="main") {
      assert.equal(x.requested,"high");
      assert.deepEqual(x.tools,declared);
    }
  }
  assert.equal(r.compactions,count(r.events,e=>engine==="pi"?e.method==="compaction_end"&&e.completed:e.method==="compaction/completed"&&!e.code));
  const lastRead=new Set(), changed=new Set();
  const steps=grade(r,t).map((g,i)=>{
    const turn=i+1, calls=r.calls.filter(c=>c.turn===turn), ss=samples.filter(x=>x.turn===turn);
    const main=ss.filter(x=>x.kind==="main"), sql=!t.study.readOnly(t,i);
    const writes=x=>x?.actions?.length && x.actions.every(a=>a==="edit"||a==="write");
    const consecutive=ss.filter((s,j)=>writes(s)&&writes(ss[j-1]));
    const edited=c=>["write","edit"].includes(c.tool)&&!c.error;
    const lastEdit=calls.findLastIndex(edited);
    let reread=0,afterWrite=0;
    for(const c of calls) {
      if(!c.path || c.error) continue;
      if(edited(c)) changed.add(c.path);
      if(c.tool==="read") {
        if(lastRead.has(c.path)) {
          if(changed.has(c.path)) afterWrite++;
          else reread++;
        }
        lastRead.add(c.path);
        changed.delete(c.path);
      }
    }
    if(g.delivered) {
      assert(main.length && r.turnMs[i]>=0);
      const top=engine==="ptc"?calls.filter(c=>!c.child):calls;
      assert.deepEqual(main.flatMap(x=>x.actions).sort(),top.map(x=>x.tool).sort());
    }
    return {turn,stage:t.study.reference.names[i],sql,delivered:g.delivered,strict:g.strict,relaxed:g.relaxed,
      issues:missedFields(t,i,r.answers[i],g),checks:g.q?.checks??0,failures:g.q?.failures??0,
      turnMs:r.turnMs[i]??null,...usage(ss),summaries:ss.length-main.length,
      editRequests:count(ss,writes),consecutive:consecutive.length,consecutiveInput:sum(consecutive,x=>x.input),
      consecutiveMiss:sum(consecutive,x=>x.uncachedInput),
      firstInput:main[0]?.input??null,reread,afterWrite,calls:calls.length,edits:count(calls,edited),reads:count(calls,c=>c.tool==="read"&&!c.error),
      verified:sql?calls.some((c,k)=>k>lastEdit && c.stage===t.stages[i-2] && !c.error):null};
  });
  const seen=new Set(r.calls.filter(c=>c.turn===1 && c.tool==="read" && !c.error).map(c=>c.path));
  const readAll=["README.md",...t.writable].every(k=>seen.has(k));
  return {engine,window,variant,round,steps,readAll,followed:readAll&&!r.violations&&steps.every(s=>s.verified!==false),
    correct:count(steps,x=>x.strict),delivered:count(steps,x=>x.delivered),durationMs:r.durationMs,
    commits:r.compactions,denied:r.violations,errors:[...r.errors,...(r.error?[r.error]:[])],...usage(samples)};
}

function summarize(list,sessions,source=runs){
  const rows=list.map(s=>source[sessions.indexOf(s)]), ss=rows.flatMap(r=>r.samples);
  const steps=list.flatMap(s=>s.steps);
  const pairs=Map.groupBy(list,x=>[x.window,x.variant].join("/"));
  let both=0,once=0,flip=0;
  for(const pair of pairs.values()){
    assert.deepEqual(pair.map(x=>x.round),rounds);
    for(let i=0;i<16;i++){
      const n=count(pair,x=>x.steps[i].strict);
      if(n===2) both++;
      if(n) once++;
      if(n===1) flip++;
    }
  }
  return {
    sessions:list.length,full:count(list,x=>x.delivered===16),perfect:count(list,x=>x.correct===16),
    followed:count(list,x=>x.followed),violations:sum(list,x=>x.denied),
    n:steps.length,correct:count(steps,x=>x.strict),relaxed:count(steps,x=>x.relaxed),
    delivered:count(steps,x=>x.delivered),sql:count(steps,x=>x.strict&&x.sql),
    json:count(steps,x=>x.strict&&!x.sql),checks:sum(steps,x=>x.checks),failures:sum(steps,x=>x.failures),
    editRequests:sum(steps,x=>x.editRequests),consecutive:sum(steps,x=>x.consecutive),
    consecutiveInput:sum(steps,x=>x.consecutiveInput),consecutiveMiss:sum(steps,x=>x.consecutiveMiss),
    firstReads:sum(steps,x=>x.turn===1?x.reads:0),reread:sum(steps,x=>x.reread),afterWrite:sum(steps,x=>x.afterWrite),
    calls:sum(steps,x=>x.calls),reads:sum(steps,x=>x.reads),edits:sum(steps,x=>x.edits),
    commits:sum(list,x=>x.commits),summaries:count(ss,x=>x.kind!=="main"),
    above:sum(rows,x=>count(x.samples,s=>s.input>x.window)),
    duration:sum(list,x=>x.durationMs),start:stats(rows.map(x=>x.samples[0].startMs)),
    both,once,flip,units:steps.length/2,...usage(ss),
    initial:usage(rows.map(x=>x.samples[0])),later:usage(rows.flatMap(x=>x.samples.slice(1))),
    failed:usage(rows.filter(x=>x.answers.length<16).flatMap(x=>x.samples)),
    summary:usage(ss.filter(x=>x.kind!=="main")),main:usage(ss.filter(x=>x.kind==="main")),
    bins:[count(list,x=>x.requests<=2),count(list,x=>x.requests>2&&x.requests<=10),count(list,x=>x.requests>10)],
  };
}
// The two seeds exercise one template. The accuracy interval is therefore a single point.
// Runtime resampling keeps each (seed, round, window) pair together.
function compare(groups,key,sessions,source=runs){
  const [a,b]=groups.map(list=>summarize(list,sessions,source));
  const other=new Map(groups[1].map(x=>[key(x),x]));
  const pairs=groups[0].map(x=>[x,other.get(key(x))]);
  assert(pairs.length===other.size && pairs.every(p=>p[1]));
  const clusters=[[a.correct-b.correct,a.both-b.both]];
  let state=0x21cde401;
  function draw(xs){
    state=(Math.imul(state,1664525)+1013904223)>>>0;
    return xs[Math.floor(state/2**32*xs.length)];
  }
  const interval=xs=>[percentile(xs,.025),percentile(xs,.975)];
  const accuracy=[],stability=[],time=[];
  for(let k=0;k<10000;k++){
    const [diff,both]=draw(clusters);
    accuracy.push(diff);
    stability.push(both);
    const rows=pairs.map(()=>draw(pairs));
    time.push(sum(rows,p=>p[0].durationMs)/sum(rows,p=>p[1].durationMs));
  }
  const accuracyCI=interval(accuracy),timeCI=interval(time);
  const differences=[];
  for(const [left,right] of pairs) {
    for(const [i,step] of left.steps.entries()){
      const opposite=right.steps[i];
      if(step.strict!==opposite.strict) differences.push({key:key(left),turn:i+1,stage:step.stage,issues:[step.issues,opposite.issues]});
    }
  }
  const common=pairs.flatMap(([l,r])=>l.steps.map((step,i)=>[step,r.steps[i]]))
    .filter(p=>p.every(s=>s.delivered));
  const deliveredTogether={n:common.length,correct:[0,1].map(k=>count(common,p=>p[k].strict))};
  const finished=pairs.filter(p=>p.every(r=>r.delivered===16));
  const durations=rows=>sum(rows,p=>p[0].durationMs)/sum(rows,p=>p[1].durationMs);
  const completedPairs=finished.length?{
    n:finished.length,ratio:durations(finished),ci:finished.length===pairs.length?timeCI:
      interval(Array.from({length:10000},()=>durations(finished.map(()=>draw(finished))))),
    totals:[0,1].map(k=>{
      const rs=finished.map(p=>p[k]);
      const totals=Object.fromEntries(["correct","durationMs","requests","input","output","total","uncachedInput","cacheRead","reasoning","ms"].map(field=>[field,sum(rs,r=>r[field])]));
      const steps=rs.flatMap(r=>r.steps);
      return {...totals,...Object.fromEntries(["reads","reread","afterWrite","edits","calls"].map(field=>[field,sum(steps,s=>s[field])])),
        readsPerTurn:Array.from({length:16},(_,i)=>sum(rs,r=>r.steps[i].reads))};
    })
  }:null;
  return {a,b,differences,deliveredTogether,completedPairs,diff:a.correct-b.correct,accuracyCI,perRoundCI:accuracyCI.map(v=>v/2),
    stabilityCI:interval(stability),time:a.duration/b.duration,timeCI,withinTime:timeCI[1]<=1.25};
}

const sessions=runs.map(verify);
assert.equal(sessions.length,16);
function byEngine(list){
  const comparison=compare(engines.map(e=>list.filter(x=>x.engine===e)),x=>[x.window,x.variant,x.round].join("/"),sessions);
  return {filo:comparison.a,pi:comparison.b,...Object.fromEntries(Object.entries(comparison).filter(([k])=>k!=="a"&&k!=="b"))};
}
const windowsBySeed={};
for(const w of [...windows,"all"]){
  const list=sessions.filter(x=>w==="all"||x.window===w);
  windowsBySeed[w]=Object.fromEntries([...seeds,"all"].map(v=>[v,byEngine(list.filter(x=>v==="all"||x.variant===v))]));
}
const contrasts=Object.fromEntries(engines.map(e=>[e,compare(windows.toReversed().map(w=>
  sessions.filter(x=>x.engine===e&&x.window===w)),x=>[x.variant,x.round].join("/"),sessions)]));
assert.equal(probeHash,digest("agent/tools/window_replay.mjs"));
const probes=[];
for(const files of [10,80,128]) for(const window of files===10?[32768,...windows]:windows) for(const engine of engines){
  const r=probe[probes.length];
  assert.deepEqual([r.files,r.window,r.engine,r.reads],[files,window,engine,Math.max(80,files)]);
  const main=r.rows.filter(x=>!x.summary), summary=r.rows.filter(x=>x.summary);
  assert.equal(main.length,r.reads+1);
  assert(main.every((x,i)=>x.after===i&&x.input>0));
  assert(r.commits<=summary.length);
  probes.push({files,window,engine,reads:r.reads,commits:r.commits,summary:summary.length,first:summary[0]?.after??null,
    peak:Math.max(...main.map(x=>x.input)),over:count(main,x=>x.input>window),fallback:count(main,x=>x.fallback),
    refs:Math.max(...main.map(x=>x.refs)),maxSummary:Math.max(0,...summary.map(x=>x.input)),
    aboveSummary:count(summary,x=>x.input>window),policy:r.policy});
}
assert.equal(probes.length,probe.length);
const result={local,probes,windowsBySeed,contrasts,sessions};
if(args.includes("--ptc")) {
  const {comparePtc}=await import("./sol_ptc_comparison.mjs");
  const extra=args.find(a=>a.startsWith("--extra="))?.slice(8)??new URL("docs/learning/l4-sol-ptc-1218.json",root);
  const ptc=comparePtc({extra,baseline:content,digest,plan,sessions,runs,verify,compare});
  if(args.includes("--json")) console.log(JSON.stringify({...ptc,local}));
  else {
    for(const window of ["all",...windows]) {
      for(const seed of ["all",...seeds]) {
        const {filo,pi}=ptc.headline[window][seed];
        const arms=[filo.ptc,filo.baseline,pi.baseline];
        console.log({window,seed,arms:["ptc","filo","pi"],planned:arms[0].n,
          correct:arms.map(a=>a.correct),bothRounds:arms.map(a=>a.both),seconds:arms.map(a=>a.duration/1000),
          accuracyIntervals:[filo.accuracyCI,pi.accuracyCI],timeIntervals:[filo.timeCI,pi.timeCI],fees:null});
      }
      console.table(Object.entries(ptc.matched[window].totals).map(([engine,t])=>({
        window,engine,complete:t.n,correct:t.correct,requests:t.requests,total:t.total,
        uncached:t.uncachedInput,seconds:t.durationMs/1000,scripts:t.scripts,failures:t.scriptFailures,
      })));
    }
    console.log("Verified sessions",ptc.sessions.length,"requests",sum(ptc.sessions,x=>x.requests),
      "checks",sum(ptc.sessions,x=>sum(x.steps,s=>s.checks)));
  }
} else if(args.includes("--json")) console.log(JSON.stringify(result));
else {
  for(const window of [...windows,"all"]) {
    for(const seed of [...seeds,"all"]) {
      const x=windowsBySeed[window][seed];
      console.log({window,seed,correct:[x.filo.correct,x.pi.correct],denominator:x.filo.n,
        accuracyCI:x.accuracyCI,withinTime:x.withinTime,ratio:x.time,timeCI:x.timeCI,
        both:[x.filo.both,x.pi.both],fees:null,commits:[x.filo.commits,x.pi.commits]});
    }
  }
  console.log("Verified sessions",sessions.length,"requests",sum(sessions,x=>x.requests),
    "checks",sum(sessions,x=>sum(x.steps,s=>s.checks)));
}
