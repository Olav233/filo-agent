// Offline only. SQL/file outcomes are from the live disposable workspaces.
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {readFileSync} from "node:fs";
import {cases as mixed,measure} from "./mixed_cases.mjs";
import {cases as held} from "./heldout_cases.mjs";
import {projectCases} from "./project_cases.mjs";
import {cases as robust,gradeMixed,pressureProject} from "./robust_cases.mjs";
import {horizon} from "./horizon_cases.mjs";
import {costUnits,limits,order,percentile,rates,relaxed,runtime,settled,stats,strict} from "./full_rules.mjs";
import {extra,extraLimits} from "./heldout_extra.mjs";
import {verifyExtra} from "./check_extra.mjs";
import {intermediateStop,extendedTasks,expectedTools,checkExtended,gradeExtended,robustMetrics,verifyCalculation} from "./full_layers.mjs";
import {localAcceptance,revise} from "./full_comparison.mjs";
if(Number(process.versions.node.split(".")[0])<24) {
  console.error("请使用 Node 24 或更新版本运行。建议执行 fnm exec --using=24.19.0 node agent/tools/check_full.mjs");
  process.exit(1);
}
const read=p=>readFileSync(new URL("../../"+p,import.meta.url));
const hash=b=>createHash("sha256").update(b).digest("hex");
const data=JSON.parse(read("docs/learning/full-eval.json"));
const plan=read("docs/learning/full-eval-plan.md").toString();
assert.equal(hash(plan.slice(plan.indexOf("## 5."),plan.indexOf("## 7."))),data.frozen.rules);
assert.deepEqual(data.frozen.rates,rates);
const arms=order(1);
for(const [path,sha] of Object.entries(data.frozen.files)){
  assert.ok(plan.includes(sha));
  if(path.startsWith("agent/tools/") || process.argv.includes("--runtime")) assert.equal(hash(read(path)),sha,path);
}
const sum=(xs,fn)=>xs.reduce((a,x)=>a+fn(x),0);
const count=(xs,fn)=>xs.filter(fn).length;
const totalChecks=rs=>sum(rs,r=>sum(r.quality,q=>q.checks??0));
const report={rust:data.rust,calibration:{},L0:{},offline:{},L7:{},layers:{},overview:{}};
assert.ok(data.rust.fmt && data.rust.clippy && data.rust.passed===109);
assert.equal(hash(plan.slice(plan.indexOf("## 11."),plan.indexOf("## 附：冻结记录"))),data.revision.rules);
for(const [path,sha] of Object.entries(data.revision.files)) {
  assert.ok(plan.includes(sha));
  assert.equal(hash(read(path)),sha,path);
}
for(const [path,sha] of Object.entries(data.experiment.files)){
  assert.ok(plan.includes(sha));
  assert.equal(hash(read(path)),sha,path);
}
verifyCalculation(data.experiment);
report.extra=verifyExtra(data.revision.controls);
function verifyMixed(r,t) {
  assert.equal(r.id,t.id);
  const answers=r.answers;
  return t.inputs.map((_,i)=>{
    const answer=answers[i]??"";
    if(!answer) return {strict:false,relaxed:false,delivered:false};
    const q=r.quality?.[i]??(!t.writable && r.error ? measure(t,i,answer) : null);
    assert(q);
    if(t.writable) {
      assert.equal(q.format,answer==="OK");
      assert.equal(q.correct,q.fileExact);
    } else assert.deepEqual(q,measure(t,i,answer));
    return {q,strict:strict(q),relaxed:relaxed(t,i,answer,q),delivered:true};
  });
}
for(const arm of arms) {
  const c=data.calibration[arm];
  assert.equal(c.length,200);
  assert(c.every(x=>x.status===200 && x.firstByteMs>=0 && x.ms>=x.firstByteMs));
  report.calibration[arm]=stats(c.map(x=>x.ms));
  const batch=Object.fromEntries(Object.entries(data.fixtures).map(([k,v])=>[k,v[arm]]));
  const probe=batch.probe[0];
  assert(probe.calls.some(x=>x.tool==="ls"&&!x.error) && !probe.violations);
  assert.equal(totalChecks(batch.sql),5406);
  const evidence=[];
  for(const [key,tasks] of [["baseline",mixed],["held",held]]) {
    const rows=batch[key];
    assert.deepEqual(rows.map(r=>r.id),tasks.map(t=>t.id));
    const steps=rows.flatMap((r,i)=>verifyMixed(r,tasks[i]));
    assert.equal(count(steps,q=>q.strict),26);
  }
  for(const seed of [5,6]) {
    const [r]=batch["horizon"+seed];
    assert.equal(r.diagnostics.snapshot,horizon(seed).projectCases[0].snapshot);
    assert.equal(count(r.quality,strict),16);
  }
  for(const seed of [1,2]) {
    const [r]=batch["r4v"+seed];
    assert(r.compactions>0 && r.retained && r.quality.length===16);
    const h=pressureProject(seed);
    assert(h.measureTurn(h.projectCases[0],15,r.answers.at(-1)).retained);
    evidence.push("R4v"+seed);
  }
  for(const r of batch.robust) {
    const t=robust.find(t=>t.id===r.id);
    const disk=t.newValue?{"item.txt":t.newValue}:t.initial;
    assert(gradeMixed(t,r,disk).passed && r.passed);
    evidence.push(r.id);
  }
  assert.deepEqual(evidence.toSorted(),data.validation.controls.filter(x=>x[0]===arm).map(x=>x[1]).toSorted());
  report.offline[arm]={held:26,seeds:[5,6],scenarios:evidence.length,compactions:[1,2].map(i=>batch["r4v"+i][0].compactions)};
}
assert(Math.abs(report.calibration.filo.median-report.calibration.pi.median)<=5);
for (const n of [0,300]) {
  const out=report.L0[n]={};
  for(const arm of arms) {
    const rows=data.L0[n][arm];
    assert.deepEqual(rows.map(x=>x.id),["repair","feature","feature","repair",...mixed.map(x=>x.id)]);
    for(const [i,r] of rows.entries()) {
      assert(r.passed && !r.error && !r.violations && r.quality.every(strict));
      assert(r.samples.length===r.requests && r.samples.every(x=>x.status===200 && x.startMs>=0 && x.ms>=x.firstByteMs));
      if(i>=4) verifyMixed(r,mixed[i-4]);
      assert.deepEqual(r.tools.toSorted(),data.L0[n].pi[i].tools.toSorted());
    }
    assert.equal(totalChecks(rows),5406);
    assert.equal(rows.flatMap(r=>r.quality).length,34);
    out[arm]=runtime(rows);
    assert.equal(out[arm].requests,102);
  }
  if(n) assert(Math.abs(out.filo.transfer.median-out.pi.transfer.median)<=5);
}
report.localAcceptance=localAcceptance(data.L0);
const smoke=data.L7.runs[0];
assert.equal(smoke.id,"single");
assert.equal(smoke.correct,smoke.answers.at(-1)==="7");
report.L7={answer:smoke.answers.at(-1),read:smoke.calls.some(c=>c.tool==="read"&&!c.error&&c.path==="a.txt"),
  strict:smoke.correct,requests:smoke.requests};
function resample(clusters,difference,divide=1) {
  // Preserve paired outcomes and repeated measures within each independent unit.
  let seed=0x21cde401;
  const pick=()=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return clusters[Math.floor(seed/2**32*clusters.length)]};
  const a=[];
  for(let b=0;b<10000;b++) {
    let f=0,p=0;
    for(let i=0;i<clusters.length;i++) {const pair=pick();f+=pair[0];p+=pair[1]}
    if(!difference && !p) return null;
    a.push(difference?(f-p)/divide:f/p);
  }
  return [percentile(a,.025),percentile(a,.975)];
}
function scores(sessions) {
  const steps=sessions.flatMap(s=>s.steps);
  const correct=count(steps,s=>s.strict);
  const cost=sum(sessions,s=>s.units)/1e8;
  const first=sum(sessions,s=>s.first)/1e8;
  return {sessions:sessions.length,steps:steps.length,strict:correct,delivered:count(steps,s=>s.delivered),
    relaxed:count(steps,s=>s.relaxed),compliant:count(sessions,s=>s.followed),cost,first,rest:cost-first,
    costPerCorrect:correct?cost/correct:null,failedCost:sum(sessions.filter(s=>s.failed),s=>s.units)/1e8};
}
function aggregate(rows) {
  const keys=Map.groupBy(rows,s=>s.key);
  const flips=Array.from(keys.values()).flatMap(list=>list.length===3?list[0].steps.map((_,i)=>
    new Set(list.map(s=>s.steps[i].strict)).size>1):[]);
  const all=rows.flatMap(r=>r.samples);
  return {...scores(rows),flipRate:flips.length?count(flips,Boolean)/flips.length:null,
    flips:count(flips,Boolean),uniqueSteps:flips.length,
    upstream:stats(all.map(x=>x.upstreamMs)),upstreamFirstByte:stats(all.map(x=>x.upstreamFirstByteMs)),
    categories:Object.fromEntries(Array.from(Map.groupBy(rows,s=>s.category),([k,rs])=>[k,scores(rs)])),
    byLength:Object.fromEntries(["1–2","3–10","11+"].map(k=>[k,scores(rows.filter(s=>s.bin===k))])),
    runtime:{...runtime(rows.map(r=>({...r,samples:r.samples.filter(s=>!s.billedAfterClose)}))),
      requests:all.length,untimed:all.filter(x=>x.billedAfterClose).length},usage:Object.fromEntries(["input","output","cacheRead","uncachedInput"].map(k=>[k,sum(rows,r=>sum(r.samples,x=>x[k]))]))};
}
function auditGroup(g) {
  const round=g.round;
  assert.ok(settled(g.balance.observations));
  assert.equal(Number(g.balance.stable.total),g.balance.observations.at(-1).delta);
  assert(g.balance.baseline && g.balance.observations.every(o=>o.at>=g.end && o.at<=g.settled));
  assert(Date.parse(g.settled)-Date.parse(g.end)>=300000);
  assert.equal(g.frozenRules,data.frozen.rules);
  const bank=g.layer==="L2"?held:mixed;
  if(g.layer!=="L1")assert.equal(g.revision,data.revision.rules);
  const tasks=extendedTasks(g)??(g.layer==="L3"?["repair","feature","feature","repair"].map(k=>projectCases.find(t=>t.id===k)):
    [...bank.slice(0,10),...bank.slice(10).reverse(),...(g.layer==="L2"?extra:[])]);
  if(g.budgetStop) assert(g.sessions.length>0 && g.sessions.length<=tasks.length);
  assert.deepEqual(g.sessions.map(r=>r.id),(g.budgetStop?tasks.slice(0,g.sessions.length):tasks).map(x=>x.id));
  return g.sessions.map((r,i)=>{
    const t=tasks[i], samples=r.samples;
    checkExtended(g,t,r);
    if(r.budgetStop)assert(g.budgetStop && r.localRefusals.length && r===g.sessions.at(-1) &&
      r.localRefusals.every(x=>!x.input && (!x.status||x.status===400)));
    assert.equal(r.limit,t.study?160:t.scenario?t.scenario===6?48:12:t.project?48:(limits[t.name]??extraLimits[t.name]));
    assert(samples.length<=r.limit && samples.length===r.requests && samples.length>0);
    assert(r.started>=(g.sessions[i-1]?.end??g.started) && r.end<=g.end && r.started<=r.end);
    assert((!r.toolsChanged || t.study && samples.some(x=>x.summary)) && !r.workers && !r.retries);
    if(r.error) {
      assert.ok(r.answers.length<=t.inputs.length);
      if(r.error.includes("limit exceeded")) assert.equal(samples.length,r.limit);
    } else assert.equal(r.answers.length,t.inputs.length-(r.aborted?1:0));
    let turn=1;
    for(const [idx,x] of samples.entries()) {
      if(x.billedAfterClose) {
        assert(t.study && r.transportAfterClose?.[0]==="BrokenPipeError" && r.answers.length===16);
        assert(idx===samples.length-1 && x.turn===16 && x.at>=r.end && x.at<=g.end && !x.ms && !x.status);
        assert(x.upstreamMs>=x.upstreamFirstByteMs && x.finish==="stop");
        continue;
      }
      if(r.aborted && x.turn===2 && turn===1)turn++;
      if(!x.summary) assert.equal(x.turn,turn);
      else assert(t.study && x.turn>=1 && x.turn<=t.inputs.length+1);
      assert(x.at>=r.started && x.at<=r.end && x.status===200 && x.ms>=x.firstByteMs && x.upstreamMs>=x.upstreamFirstByteMs);
      if(x.finish==="stop" && !x.summary && !(t.study && intermediateStop(r,idx))) turn++;
      else assert(x.finish==="tool_calls" || x.summary || t.study && intermediateStop(r,idx));
    }
    if(!r.error)assert.equal(turn,r.answers.length+1+(r.aborted?1:0));
    assert.equal(r.input,sum(samples,s=>s.input));
    assert.equal(r.output,sum(samples,s=>s.output));
    assert.deepEqual(r.tools.toSorted(),expectedTools(t,g.engine,g.layer));
    assert(samples.every(x=>x.input===x.cacheRead+x.uncachedInput && x.output<=4096 &&
      [x.input,x.output,x.cacheRead,x.uncachedInput].every(n=>Number.isSafeInteger(n)&&n>=0)));
    const steps=t.study||t.scenario?gradeExtended(t,r):!t.project?verifyMixed(r,t):t.inputs.map((_,j)=>{
      const q=r.quality?.[j],delivered=!!r.answers[j];
      if(delivered) {
        assert.equal(q.stage,t.stages[j]);
        assert.equal(q.correct,q.checks>0&&!q.failures);
      }
      return {q,delivered,strict:delivered&&strict(q),relaxed:delivered&&strict(q)};
    });
    const failed=!!r.error || steps.some(s=>!s.delivered) || samples.length===r.limit;
    const id=t.label??t.id;
    const details=t.scenario||t.study?robustMetrics(t,r):undefined;
    return {id,details,instance:tasks.slice(0,i+1).filter(a=>a.id===t.id).length,round,steps,failed,key:t.scenario||t.study?id:r.id+"."+i,topic:t.scenario?"R"+t.scenario:t.name??r.id,category:t.scenario?"R"+t.scenario:t.category??"code",units:sum(samples,costUnits),
      samples,first:costUnits(samples[0]),durationMs:r.durationMs,followed:!!r.followed,
      bin:samples.length<=2?"1–2":samples.length<=10?"3–10":"11+"};
  });
}
for(const [layer,groups] of Map.groupBy(data.groups,g=>g.layer)) {
  const rows={filo:[],pi:[],compute:[]};
  const calc=layer==="L6",width=calc?3:2;
  for(const [i,g] of groups.entries()) {
    assert.equal(g.round,1+Math.floor(i/width));
    assert.equal(g.engine,(calc?["filo","compute","pi"]:order(g.round))[i%width]);
    if(i) assert(groups[i-1].settled<=g.started);
    rows[g.engine].push(...auditGroup(g));
  }
  const expected=({L1:6,L2:2,L3:6,L4:4,L5:4,L6:3})[layer];
  assert(groups.length<=expected);
  const r=report.layers[layer]={groups:groups.length,complete:groups.length===expected};
  r.sequence=groups.map(g=>({engine:g.engine,round:g.round,started:g.started,settled:g.settled,
    ...scores(rows[g.engine].filter(s=>s.round===g.round))}));
  r.balanceContiguous=groups.every(g=>g.balance.contiguous);
  r.balanceTotal=r.balanceContiguous?Number(sum(groups,g=>+g.balance.stable.total).toFixed(2)):null;
  r.estimated=data.experiment.estimates[layer];
  r.calculated=sum(r.sequence,z=>z.cost);
  r.stopped=r.calculated>r.estimated*1.5;
  if(groups.some(g=>g.budgetStop)) {
    assert(r.stopped && groups.at(-1).budgetStop && groups.filter(g=>g.budgetStop).length===1);
    r.complete=false;
  }
  if(!r.complete && !r.stopped) continue;
  if(["L4","L5"].includes(layer)) r.scenarios=Object.fromEntries(arms.map(k=>[k,rows[k].map(x=>({
    id:x.id,round:x.round,...scores([x]),requests:x.samples.length,...x.details}))]));
  if(layer==="L5") {
    r.filoOnly=aggregate(rows.filo.filter(x=>x.topic==="R5"));
    rows.filo=rows.filo.filter(x=>x.topic!=="R5");
  }
  if(r.stopped){
    const matched=rows.filo.filter(a=>rows.pi.some(b=>a.round===b.round&&a.key===b.key));
    r.pairedSessions=matched.length;
    if(!matched.length)continue;
    rows.filo=matched;
    rows.pi=rows.pi.filter(b=>matched.some(a=>a.round===b.round&&a.key===b.key));
  }
  if(calc)r.compute=aggregate(rows.compute);
  const f=r.filo=aggregate(rows.filo),p=r.pi=aggregate(rows.pi);
  const pairs=rows.filo.map((x,i)=>{
    const y=rows.pi[i];
    assert(x.round===y.round && x.key===y.key);
    return {round:x.round,topic:x.topic,key:x.key,counts:[x,y].map(s=>count(s.steps,t=>t.strict)),
      elapsed:[x.durationMs,y.durationMs],costs:[x.units,y.units]};
  });
  const clusters=(key,field)=>Array.from(Map.groupBy(pairs,z=>z[key]).values(),zs=>[0,1].map(i=>sum(zs,z=>z[field][i])));
  r.accuracyCI=resample(clusters("topic","counts"),true);
  r.costCI=resample(clusters("key","costs"),false);
  r.timeRatio=f.runtime.duration/p.runtime.duration;
  r.timeCI=resample(clusters("key","elapsed"),false);
  const flipPairs=Array.from(Map.groupBy(pairs,s=>s.topic).keys(),topic=>arms.map(k=>
    aggregate(rows[k].filter(s=>s.topic===topic)).flips));
  r.flipCI=f.uniqueSteps?resample(flipPairs,true,f.uniqueSteps):null;
  r.costRatio=f.cost/p.cost;
  r.pairedBins=Object.fromEntries(Object.keys(f.byLength).map(bin=>{
    const subset=rows.filo.map((s,i)=>[s,rows.pi[i]]).filter(pair=>pair.every(s=>s.bin===bin));
    return [bin,Object.fromEntries(arms.map((k,i)=>[k,scores(subset.map(pair=>pair[i]))]))];
  }));
  r.rounds=clusters("round","counts").map(([a,b],i)=>({diff:a-b,costRatio:clusters("round","costs")[i].reduce((x,y)=>x/y),
    timeRatio:clusters("round","elapsed")[i].reduce((x,y)=>x/y)}));
  r.accuracyPerRoundCI=r.accuracyCI.map(x=>x/r.rounds.length);
  r.time=r.timeCI[1]<1 && r.rounds.every(x=>x.timeRatio<1)?"Filo 用时更短":
    r.timeCI[0]>1 && r.rounds.every(x=>x.timeRatio>1)?"pi 用时更短":"无可靠差异";
  revise(r,rows,layer,report.localAcceptance);
  if(calc){
    r.calculation={};
    for(const [a,b] of [["compute","filo"],["compute","pi"]]) {
      const pairs=rows[a].map((x,i)=>[x,rows[b][i]]);
      const paired=Array.from(Map.groupBy(pairs,([s])=>s.topic).values(),ps=>[0,1].map(j=>sum(ps,z=>count(z[j].steps,t=>t.strict))));
      const out={accuracyCI:resample(paired,true),costCI:resample(pairs.map(ps=>ps.map(x=>x.units)),false),accuracyPerRoundCI:[0,0]};
      revise(out,{filo:rows[a],pi:rows[b]},layer,report.localAcceptance);
      const {differences,accuracyCI,costCI,unit}=out;
      r.calculation[a+"_"+b]={differences,accuracyCI,costCI,unit};
    }
  }
  if(r.stopped)r.acceptance=null;
  r.accuracy=r.accuracyCI[0]>0 && r.rounds.every(x=>x.diff>0)?"Filo 更准":
    r.accuracyCI[1]<0 && r.rounds.every(x=>x.diff<0)?"pi 更准":"无可靠差异";
  r.cost=r.costCI?.[1]<1 && r.rounds.every(x=>x.costRatio<1)?"Filo 更省":
    r.costCI?.[0]>1 && r.rounds.every(x=>x.costRatio>1)?"pi 更省":"无可靠差异";
  if(r.rounds.length!==3) r.accuracy=r.cost=r.time="无可靠差异";
  report.overview[layer]={
    accuracy:[r.accuracy,f.strict,p.strict,r.accuracyCI],
    cost:[r.cost,r.costRatio,r.costCI],
    stability:r.consistency?.every??null,
    speed:[f.runtime.duration,p.runtime.duration,r.timeCI]
  };
}
const layers=Object.values(report.layers);
for(let i=1;i<data.groups.length;i++)assert(data.groups[i-1].settled<=data.groups[i].started);
report.total={calculated:sum(layers,l=>l.calculated),balance:sum(layers,l=>l.balanceTotal??0),ceiling:data.experiment.ceiling};
assert(report.total.calculated<=report.total.ceiling && report.total.balance<=report.total.ceiling);
console.log(JSON.stringify(report,null,2));
