// Re-score a captured, sanitized three-harness experiment. No model connection.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cases, measure } from "./mixed_cases.mjs";
import { projectCases, measureTurn } from "./project_cases.mjs";

const evidence = JSON.parse(readFileSync(new URL("../../docs/learning/sol-harness.json", import.meta.url)));
const arms = ["pi","filo","codex"];
const tasks = new Map([...cases,...projectCases].map(task=>[task.id,task]));
const groups = {code:"编程",text:"中文文本",data:"数据核算",logic:"约束排程",memory:"多轮库存",recovery:"故障恢复"};
const titles = {orders:"修复订单明细",repair:"修复汇总回归",detail:"开发逐单退款",feature:"交付退款报表"};
const order = [["repair",1],["feature",1],["feature",2],["repair",2],
  ...cases.filter(task=>task.variant===1).map(task=>[task.id,1]),
  ...cases.filter(task=>task.variant===2).reverse().map(task=>[task.id,2])];
const limits = {minutes:6,policy:9,notice:6,tickets:6,ledger:8,rates:8,plan:6,stock:16,backup:9,patch:10};

function sqlVerdict(task,i,t) {
  const dir=mkdtempSync(join(tmpdir(),"sol-verify-"));
  try {
    for(const key of Object.keys(t.evidence)) assert.ok(task.writable.includes(key));
    for(const [file,data] of Object.entries(task.initial))
      writeFileSync(join(dir,file), t.evidence[file] ?? data);
    return measureTurn(task,i,t.answer,dir);
  } finally {
    rmSync(dir,{recursive:true,force:true});
  }
}
function audit(s,arm,index) {
  assert.equal(s.which,arm);
  assert.equal(s.slot,index);
  assert.equal(s.denied,0);
  assert.deepEqual([s.id,s.rep],order[index]);
  const task=tasks.get(s.id);
  assert.equal(s.limit,task.project?48:limits[task.name]);
  assert.ok(s.samples.length<=s.limit);
  for(const u of s.samples){
    assert.equal(u.model,evidence.model);
    assert.equal(u.returned,evidence.model);
    assert.equal(u.effort,evidence.effort);
    assert.equal(u.returnedEffort,evidence.effort);
    assert.ok(u.status===200 && u.complete);
    assert.ok(Number.isSafeInteger(u.firstMs) && u.firstMs>=0);
    // Some clients end the last turn on response.completed before socket EOF.
    // The score uses the independently recorded turn timer, never EOF.
    if(u.modelMs===undefined) assert.equal(u,s.samples.at(-1));
    else assert.ok(Number.isSafeInteger(u.modelMs) && u.modelMs>=u.firstMs);
  }
  for(const c of s.calls) assert.ok(Number.isSafeInteger(c.count) && c.count>0);
  if(arm==="filo") {
    assert.equal(Object.values(s.scriptErrors).reduce((n,v)=>n+v,0),
      s.calls.filter(c=>c.tool==="run_code" && c.error).reduce((n,c)=>n+c.count,0));
    assert.equal(s.rounds.length,s.samples.length);
    for (const [i,r] of s.rounds.entries()) {
      assert.ok(Number.isSafeInteger(r.toolMs) && r.toolMs>=0);
      assert.ok(["lead","worker"].includes(r.role));
      if(i) assert.ok(s.rounds[i-1].atMs<=r.atMs);
    }
    assert.equal(s.rounds.filter(r=>r.failures?.includes("run_code")).length,
      Object.values(s.scriptErrors).reduce((n,v)=>n+v,0));
    if(s.rounds.some(r=>r.role==="worker")){
      assert.equal(s.slot,0);
      const start=s.rounds.findIndex(r=>r.background),stop=s.rounds.findIndex(r=>r.tools.includes("collect_worker"));
      assert.ok(start>=0 && start<stop && s.rounds[start].turn===s.rounds[stop].turn);
      // A worker starts its own turn counter. The sole delegation was in lead turn 1.
      assert.equal(s.rounds[start].turn,1);
      assert.ok(s.rounds.every(r=>r.role==="lead" || r.turn===1));
    }
  }
  if(s.error) {
    assert.ok(s.turns.length<task.inputs.length && s.failureMs>0);
    assert.deepEqual(s.issues,["max-requests"]);
    assert.equal(s.samples.length,s.limit);
  } else {
    assert.deepEqual(s.issues,[]);
    assert.equal(s.turns.length,task.inputs.length);
  }
  if(s.scriptOutputs) {
    assert.ok(s.error && s.id==="plan2" && !s.turns.length);
    assert.equal(s.scriptOutputs.length,s.samples.length);
    assert.deepEqual(s.scriptOutputs.at(-1),task.expected[0]);
  }
  const reconnect=(s.connectionFailures??[]).reduce((n,c)=>{
    assert.equal(c.status,502);
    assert.ok(c.ms>0);
    return n+c.ms;
  },0);
  return task.inputs.map((prompt,i)=>{
    const t=s.turns[i], stage=task.stages?.[i];
    const rounds=arm==="filo"?s.rounds.map((r,j)=>({...r,modelMs:s.samples[j].modelMs})).filter(r=>r.turn===i+1):undefined;
    const row={id:task.id,rep:s.rep,turn:i+1,group:task.category??"code",rounds,
      title:task.title??titles[stage],prompt,expected:stage??task.target??task.expected[i]};
    const extra=i===0?reconnect:0;
    if(!t) return {...row,delivered:false,correct:false,strict:false,answer:"",
      ms:i===s.turns.length?s.failureMs+extra:null,error:i===s.turns.length?"max-requests":"unstarted",
      calls:s.calls.filter(c=>c.turn===i+1),scriptOutputs:s.scriptOutputs};
    assert.ok(Number.isSafeInteger(t.ms)&&t.ms>0 && t.answer.trim());
    const q=task.project?sqlVerdict(task,i,t):measure(task,i,t.answer,t.evidence);
    assert.deepEqual(q,t.verdict,arm+"/"+task.id+"/"+(i+1));
    const calls=s.calls.filter(c=>c.turn===i+1).map(({tool,count,child,error})=>({tool,count,child,error}));
    return {...row,delivered:true,correct:q.correct,strict:q.correct && (q.format??true),
      answer:t.answer,ms:t.ms+extra,verdict:q,evidence:t.evidence,calls};
  });
}
function stats(rows) {
  const times=rows.filter(s=>s.delivered).map(s=>s.ms).sort((a,b)=>a-b);
  const n=times.length, mid=Math.floor(n/2);
  const sumMs=rows.reduce((a,s)=>a+(s.ms??0),0);
  return {steps:rows.length,delivered:n,correct:rows.filter(s=>s.correct).length,strict:rows.filter(s=>s.strict).length,
    sumMs,medianMs:n?(times[mid]+times[Math.floor((n-1)/2)])/2:null,
    p90Ms:n?times[Math.ceil(n*0.9)-1]:null,checks:rows.reduce((a,s)=>a+(s.verdict?.checks??0),0)};
}
assert.equal(evidence.model,"gpt-6.2-sol");
assert.equal(evidence.effort,"high");
assert.equal(createHash("sha256").update(readFileSync(new URL("sol_session.mjs",import.meta.url))).digest("hex"),
  evidence.runtime.sessionDriver);
for(const file of ["project_cases.mjs","mixed_cases.mjs","order_checks.py"]){
  const hash=createHash("sha256").update(readFileSync(new URL(file,import.meta.url))).digest("hex");
  assert.equal(hash,evidence.fixtures[file],file);
}
// Preserve the run affected by sleep, including its successful Codex answers.
// Never mix the clocks across a sleep interval or substitute a different case.
const {interrupted}=evidence;
assert.equal(interrupted.reason,"system-sleep");
assert.equal(interrupted.slot,3);
const steps={},allAttempts={};
for(const arm of arms){
  const sessions=evidence[arm];
  const paused=interrupted[arm];
  assert.equal(paused.slot,interrupted.slot);
  assert.deepEqual([paused.which,paused.id,paused.rep],[arm,"repair",2]);
  assert.ok(paused.started<interrupted.sleep && paused.ended>interrupted.wakeAfterSleep);
  assert.equal(paused.turns.length,arm==="codex"?2:0);
  for(const [i,t] of paused.turns.entries())
    assert.deepEqual(sqlVerdict(tasks.get(paused.id),i,t),t.verdict);
  if(arm!=="codex") assert.ok(paused.issues.length && paused.error);
  assert.deepEqual(sessions.map(s=>s.slot),order.map((_,i)=>i).filter(i=>i!==interrupted.slot));
  steps[arm]=sessions.flatMap(s=>audit(s,arm,s.slot));
  assert.equal(steps[arm].length,32);
  allAttempts[arm]={planned:34,delivered:steps[arm].filter(r=>r.delivered).length+paused.turns.length,
    correct:steps[arm].filter(r=>r.correct).length+paused.turns.filter(t=>t.verdict.correct).length};
}
const rows=steps.pi.map((s,i)=>{
  const {id,rep,turn,title,group,prompt,expected}=s;
  const row={id,rep,turn,title,group,prompt,expected};
  for(const arm of arms){
    const {answer,ms,delivered,correct,strict,verdict,evidence,calls,error,scriptOutputs,rounds}=steps[arm][i];
    row[arm]={answer,ms,delivered,correct,strict,verdict,evidence,calls,error,scriptOutputs,rounds};
  }
  row.shared=arms.every(k=>row[k].correct);
  row.first=row.shared?arms.filter(k=>arms.every(a=>row[k].ms<=row[a].ms)): [];
  return row;
});
function compare(set) {
  return Object.fromEntries(arms.map(arm=>[arm,{...stats(set.map(r=>r[arm])),
    fastest:set.filter(r=>r.first.includes(arm)).length}]));
}
const total=compare(rows), common=compare(rows.filter(r=>r.shared));
const byGroup=Object.fromEntries(Object.keys(groups).map(g=>[g,compare(rows.filter(r=>r.group===g))]));
function timing(sessions){
  const samples=sessions.flatMap(s=>s.samples);
  const elapsed=sessions.reduce((t,s)=>t+s.turns.reduce((a,b)=>a+b.ms,0)+(s.failureMs??0),0);
  const retry=sessions.flatMap(s=>s.connectionFailures??[]).reduce((n,c)=>n+c.ms,0);
  // EOF may be missing on the last response. Report only an observed lower bound.
  const streamed=samples.reduce((t,s)=>t+(s.modelMs??s.firstMs),0);
  return {sessions:sessions.length,steps:sessions.reduce((n,s)=>n+tasks.get(s.id).inputs.length,0),
    requests:samples.length,elapsedMs:elapsed+retry,retryMs:retry,
    firstChunkMs:samples.reduce((n,s)=>n+s.firstMs,0),
    incompleteTimers:samples.filter(s=>s.modelMs===undefined).length,
    observedRequestMs:streamed,residualCeilingMs:elapsed-streamed};
}
// Use the same subset for all arms, including for single-response cases.
const singleSlots=evidence.pi.filter((s,i)=>arms.every(k=>{
  const other=evidence[k][i];
  return other.calls.length===0 && other.samples.length===1;
})).map(s=>s.slot);
const numeric=s=>["data","logic","memory"].includes(tasks.get(s.id).category);
const latency=Object.fromEntries(arms.map(k=>{
  const sessions=evidence[k];
  const all=timing(sessions);
  assert.equal(all.elapsedMs,total[k].sumMs);
  return [k,{all,sql:timing(sessions.filter(s=>tasks.get(s.id).project)),
    withoutWorkerCase:timing(sessions.filter(s=>s.slot!==0)),
    numeric:timing(sessions.filter(numeric)),
    noTools:timing(sessions.filter(s=>singleSlots.includes(s.slot))),
    remaining:timing(sessions.filter(s=>!tasks.get(s.id).project && !numeric(s) && !singleSlots.includes(s.slot))),
    completeTimers:timing(sessions.filter(s=>s.samples.every(u=>u.modelMs!==undefined)))}];
}));
const rounds=rows.flatMap(r=>r.filo.rounds);
assert.equal(rounds.length,latency.filo.all.requests);
for(const k of arms) for(const field of ["steps","requests","elapsedMs"]){
  assert.equal(["sql","numeric","noTools","remaining"].reduce((a,g)=>a+latency[k][g][field],0),latency[k].all[field]);
}
const breakdown={};
for(const r of rounds){
  const key=r.role==="worker"?"worker":r.tools.length===0?"answer":
    r.tools.includes("run_code") && r.failures?.includes("run_code")?"scriptError":
      [...new Set(r.tools)].join("+");
  const entry=breakdown[key]??={rounds:0,requestMs:0,toolMs:0,incompleteTimers:0};
  entry.rounds++;
  entry.toolMs+=r.toolMs;
  if(r.modelMs===undefined) entry.incompleteTimers++;
  else entry.requestMs+=r.modelMs;
}
const report={model:evidence.model,effort:evidence.effort,versions:evidence.versions,groups,total,common,
  byGroup,allAttempts,latency,breakdown,rows};
if(process.argv.includes("--json")) console.log(JSON.stringify(report));
else {
  console.log("All planned steps, including the interrupted session");
  console.table(allAttempts);
  console.log("Comparable set excluding system sleep (ms)");
  console.table(total);
  console.log("All three correct (ms)");
  console.table(common);
  console.log("Matched groups (model responses and total ms)");
  console.table(["all","sql","numeric","noTools","remaining","withoutWorkerCase"].map(group=>({
    group,steps:latency.pi[group].steps,...Object.fromEntries(arms.map(k=>[k,
      [latency[k][group].requests,latency[k][group].elapsedMs].join(" / ")]))
  })));
  console.log("Filo rounds (ms). Worker times overlap the lead's wait.");
  console.table(breakdown);
}
