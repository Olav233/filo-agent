// Joint L4 audit for the explicitly authorized supplementary PTC group.
// Run with node agent/tools/check_sol_windows.mjs --ptc [--runtime] [--json].
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { strict, runtime, stats, percentile } from "./full_rules.mjs";
import { localAcceptance } from "./full_comparison.mjs";

const hash=x=>createHash("sha256").update(x).digest("hex");
const sum=(a,fn)=>a.reduce((n,x)=>n+fn(x),0);
const count=(a,fn)=>a.filter(fn).length;
const byArm=fn=>Object.fromEntries(["ptc","filo","pi"].map(e=>[e,fn(e)]));
const key=r=>[r.window,r.variant,r.round].join("/");
const declared=["bash","edit","read","run_code","session_history","write"];

function verifyControls(free,old){
  for (const w of [262144,500000]) for (const seed of [1,5]) {
    const id=["ctrl",1,"ptc",w,seed].join("-");
    assert.deepEqual(free.controls[id],{steps:16,checks:7257,requests:69,window:w,scripts:3,children:13,compactions:0});
  }
  const l0={};
  for (const delay of [0,300]){
    const rs=free.L0[delay], pi=old.L0[delay].pi;
    const q=rs.flatMap(r=>r.quality);
    assert.equal(q.length,34);
    assert(q.every(strict) && rs.every(r=>r.passed&&!r.violations));
    assert.equal(sum(q,x=>x.checks??0),5406);
    assert.equal(runtime(rs).requests,102);
    assert.deepEqual(rs.map(r=>r.id),pi.map(r=>r.id));
    assert.deepEqual(rs.map(r=>r.tools.toSorted()),pi.map(r=>[...r.tools,"run_code","session_history"].sort()));
    l0[delay]={filo:rs,pi};
  }
  assert(Math.abs(runtime(l0[300].filo).transfer.median-runtime(l0[300].pi).transfer.median)<=5);
  assert.deepEqual(localAcceptance(l0),free.accepted);
  return Object.fromEntries([0,300].map(delay=>[delay,{...free.accepted[delay],...runtime(l0[delay].filo)}]));
}

function programs(r,session){
  const parents=r.calls.filter(c=>c.tool==="run_code");
  const ids=new Map(parents.map(c=>[c.program,c]));
  assert.equal(ids.size,parents.length);
  for(const c of r.calls){
    assert(declared.includes(c.tool));
    assert(Number.isSafeInteger(c.bytes)&&c.bytes>=0);
    if(c.child) {
      assert.notEqual(c.tool,"run_code");
      assert.equal(ids.get(c.program)?.turn,c.turn);
    } else if(c.tool==="run_code") {
      assert(Number.isSafeInteger(c.program)&&c.program>0 && Array.isArray(c.methods));
      assert(c.methods.every(m=>/^(state|results|tools|calc)\.[a-zA-Z]+$/.test(m)));
    } else assert.equal(c.program,undefined);
  }
  for (const step of session.steps) {
    const calls=r.calls.filter(c=>c.turn===step.turn);
    const scripts=calls.filter(c=>c.tool==="run_code");
    const children=calls.filter(c=>c.child);
    const scriptSamples=r.samples.filter(x=>x.turn===step.turn && x.actions?.includes("run_code"));
    const mentions=kind=>count(scripts,x=>x.methods.some(m=>m.startsWith(kind+".")));
    Object.assign(step,{
      scripts:scripts.length,scriptFailures:count(scripts,x=>x.error),scriptRequests:scriptSamples.length,
      childCalls:children.length,childReads:count(children,c=>c.tool==="read"&&!c.error),
      childEdits:count(children,c=>["edit","write"].includes(c.tool)&&!c.error),
      childBash:count(children,c=>c.tool==="bash"),childHistory:count(children,c=>c.tool==="session_history"),
      scriptBytes:sum(scripts,c=>c.bytes),childBytes:sum(children,c=>c.bytes),
      stateMentions:mentions("state"),resultsMentions:mentions("results"),calcMentions:mentions("calc"),
    });
  }
}

function summarize(sessions,raw){
  const steps=sessions.flatMap(r=>r.steps);
  const samples=sessions.flatMap(s=>raw.get(s).samples);
  const known=samples.filter(x=>x.complete);
  const totals=Object.fromEntries(["durationMs","correct","delivered","requests","input","cacheRead",
    "uncachedInput","output","reasoning","total","commits","denied","ms"].map(k=>[k,sum(sessions,x=>x[k])]));
  if(sessions.some(s=>s.ms===null)) totals.ms=null;
  const stepTotals=Object.fromEntries(["reads","reread","afterWrite","calls","edits","checks","failures",
    "summaries","scripts","scriptFailures","scriptRequests","childCalls","childReads","childEdits","childBash",
    "childHistory","scriptBytes","childBytes","stateMentions","resultsMentions","calcMentions"]
    .map(k=>[k,sum(steps,x=>x[k]??0)]));
  const n=sessions.length;
  const successful=sum(sessions,r=>Number(r.delivered===16));
  return {...totals,...stepTotals,n,full:successful,unmetered:samples.length-known.length,
    strictSQL:count(steps,x=>x.sql&&x.strict),strictJSON:count(steps,x=>!x.sql&&x.strict),
    scriptedSteps:count(steps,x=>x.scripts>0),scriptedSessions:count(sessions,x=>x.steps.some(q=>q.scripts)),
    followed:count(sessions,x=>x.followed),hit:totals.input?totals.cacheRead/totals.input:null,
    peak:Math.max(0,...known.map(x=>x.input)),latency:stats(samples.map(x=>x.ms).filter(Number.isFinite)),
    firstByte:stats(samples.map(x=>x.firstMs)),meanInput:known.length?totals.input/known.length:null};
}

// Pair on (window, seed, round). Keep identical slots across all three arms.
function matched(sessions,raw) {
  const slots=[...Map.groupBy(sessions,key).values()];
  const complete=slots.filter(rs=>rs.every(r=>r.delivered===16 && !r.unmetered));
  const pick=(rs,engine)=>rs.find(x=>x.engine===engine);
  const joint=slots.flatMap(rs=>rs[0].steps.map((_,i)=>byArm(e=>pick(rs,e).steps[i])));
  const common=joint.filter(g=>Object.values(g).every(s=>s.delivered));
  const correct=byArm(e=>count(common,g=>g[e].strict));
  const totals=byArm(e=>summarize(complete.map(rs=>pick(rs,e)),raw));
  const keys=["durationMs","total","uncachedInput","input","output","requests"];
  function relative(engine) {
    if (!complete.length) return null;
    const pairs=complete.map(rs=>[pick(rs,"ptc"),pick(rs,engine)]);
    let state=0x21cde401;
    const draws=Object.fromEntries(keys.map(k=>[k,[]]));
    for(let j=0;j<10000;j++){
      const rows=pairs.map(()=>{
        state=(Math.imul(state,1664525)+1013904223)>>>0;
        return pairs[Math.floor(state/2**32*pairs.length)];
      });
      for(const k of keys)draws[k].push(sum(rows,p=>p[0][k])/sum(rows,p=>p[1][k]));
    }
    return Object.fromEntries(keys.map(k=>[k,{ratio:totals.ptc[k]/totals[engine][k],
      ci:[percentile(draws[k],.025),percentile(draws[k],.975)]}]));
  }
  return {common:common.length,correct,keys:complete.map(rs=>key(rs[0])),totals,vsFilo:relative("filo"),vsPi:relative("pi")};
}

export function comparePtc({extra,baseline,digest,plan,sessions,runs,verify,compare}){
  const contents=readFileSync(extra,"utf8");
  assert(!/\/Users\/|127\.0\.0\.1:|\/private\/tmp\/|\/var\/folders\/|Authorization|Bearer |apiKey|providerSecret|requestHeaders|file:\/\//i.test(contents));
  const {frozen:f,runs:rows,free,sqlReadProbe:probe}=JSON.parse(contents);
  assert.equal(probe.script,digest("agent/tools/fixtures/l4-sol-ptc-1218/ptc_sql_reads.py.txt"));
  assert.deepEqual(probe.results.map(p=>p.batch),[36,18,12,6]);
  for(const p of probe.results){
    assert.equal(p.scripts.length*p.batch,36);
    assert(p.scripts.every(s=>s.reads===p.batch&&!s.instructionLimit));
  }
  assert.equal(hash(baseline),f.baseline);
  const old=JSON.parse(baseline);
  for (const k of ["files","pi","provider","model","effort","host","timeoutSeconds","outputReserve","limit"])
    assert.deepEqual(f[k],old.frozen[k],k);
  assert.equal(f.driver,digest("agent/tools/fixtures/l4-sol-ptc-1218/sol_l4_session.mjs.txt"));
  assert.equal(f.toolset,"compute");
  assert.deepEqual(f.tools,declared);
  assert.equal(f.free,hash(JSON.stringify(free)));
  const local=verifyControls(free,old.free);
  const expected=plan.filter(t=>t.engine==="filo").map(t=>({...t,engine:"ptc"}));
  assert.deepEqual(f.runs,expected);
  assert.equal(rows.length,expected.length);
  assert(Date.parse(rows[0].started)-Date.parse(runs.at(-1).ended)>=300000);
  const ptc=rows.map((row,i)=>{
    const result=verify(row,i,rows,expected,declared);
    programs(row,result);
    return result;
  });
  const all=[...sessions,...ptc], source=[...runs,...rows], raw=new Map(all.map((s,i)=>[s,source[i]]));
  const pair=(a,e)=>{
    const groups=["ptc",e].map(arm=>a.filter(r=>r.engine===arm));
    const {a:left,b:right,...rest}=compare(groups,key,all,source);
    return {ptc:left,baseline:right,...rest};
  };
  const headline={},matchedByWindow={};
  for(const w of ["all",262144,500000]){
    const active=all.filter(s=>w==="all"||s.window===w);
    matchedByWindow[w]=matched(active,raw);
    headline[w]=Object.fromEntries(["all",1,5].map(v=>{
      const list=active.filter(s=>v==="all"||s.variant===v);
      return [v,{filo:pair(list,"filo"),pi:pair(list,"pi")}];
    }));
  }
  const summary=byArm(e=>summarize(all.filter(x=>x.engine===e),raw));
  return {sessions:all,ptcLocal:local,headline,matched:matchedByWindow,summary};
}
