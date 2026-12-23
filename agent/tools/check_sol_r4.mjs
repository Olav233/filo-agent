// Offline audit. Use Node 24. Rebuild each SQL snapshot in a fresh project using the frozen checker.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { extendedTasks, gradeExtended } from "./full_layers.mjs";
import { percentile, stats } from "./full_rules.mjs";

const root=new URL("../../",import.meta.url);
const fromRepo=name=>readFileSync(new URL(name,root));
const args=process.argv.slice(2);
const raw=readFileSync(args.find(a=>!a.startsWith("--"))??new URL("docs/learning/r4-sol-1217.json",root),"utf8");
assert(!/\/Users\/|127\.0\.0\.1:|\/private\/tmp\/|Authorization|Bearer |apiKey|providerSecret|requestHeaders|file:\/\//i.test(raw));
const {frozen:f,runs}=JSON.parse(raw);
const baseline=JSON.parse(fromRepo("docs/learning/r4-guard-1217.json"));
assert.deepEqual([f.model,f.effort,f.pi,f.window,f.outputReserve,f.timeoutSeconds,f.limit,f.order,f.variants,f.rounds],
  ["gpt-6.2-sol","high","1.7.0",32768,4096,600,160,["filo","pi"],[1,2],1]);
assert.equal(f.sdk,baseline.frozen.sdk);
assert.equal(f.filo,baseline.frozen.files["agent/target/debug/filo-agent"]);
for (const [name,hash] of Object.entries(baseline.frozen.files)) assert.equal(f.files[name],hash,name);
for (const [name,hash] of Object.entries(f.files)) {
  if (!args.includes("--runtime") && (/\/target\/|\.rs$|\/Cargo\.(toml|lock)$/.test(name))) continue;
  const saved = !args.includes("--runtime") && name === "agent/tools/compaction_replay.mjs"
    ? "agent/tools/fixtures/r4-guard-1217/compaction_replay.mjs.txt" : name;
  assert.equal(createHash("sha256").update(fromRepo(saved)).digest("hex"),hash,name);
}
for (const engine of f.order) for (const i of f.variants) {
  const replay=f.controls["ctrl-"+engine+i],bad=f.controls["invalid-filo"+i];
  assert(replay.steps===16 && replay.checks===7257 && replay.compactions>0);
  assert(bad.invalid>0 && bad.compactions===0);
}
const tasks=extendedTasks({layer:"L5",engine:"filo"}).filter(t=>t.scenario===4);
const sum=(a,fn)=>a.reduce((n,r)=>n+fn(r),0);
const count=(a,fn)=>a.filter(fn).length;
const tools=["bash","edit","read","write"];
const sql=(task,i)=>!task.study.readOnly(task,i);
const edit=c=>["edit","write"].includes(c.tool)&&!c.error;
function verifyScores(r,t) {
  assert.equal(r.answers.length,r.quality.length);
  assert.equal(r.answers.length,r.turnMs.length);
  assert.equal(r.answers.length,r.snapshots.length);
  assert(r.answers.length<=16 && (r.error || r.answers.length===16));
  const dir=mkdtempSync(join(tmpdir(),"sol-r4-check-"));
  try {
    // Never execute an emitted command or replace the fixture's test program.
    for (const [file,text] of Object.entries(t.initial)) writeFileSync(join(dir,file),text);
    for (const [i,answer] of r.answers.entries()) {
      const snap=r.snapshots[i];
      for (const name of Object.keys(snap)) assert(t.writable.includes(name)&&name.endsWith(".sql"));
      if (sql(t,i)) {
        for (const name of t.writable) writeFileSync(join(dir,name),snap[name]??t.initial[name]);
      } else assert.deepEqual(snap,{});
      const recalc=t.study.measureTurn(t,i,answer,dir);
      assert(!recalc.unavailable);
      assert.deepEqual(recalc,r.quality[i],r.engine+"/"+r.variant+"/"+(i+1));
    }
  } finally {rmSync(dir,{recursive:true,force:true});}
  const steps=gradeExtended(t,r);
  assert.equal(steps.length,16);
  return steps;
}
function usage(samples) {
  const sums=Object.fromEntries(["input","cacheRead","uncachedInput","output","reasoning","ms","hints","progressHints"].map(k=>[k,sum(samples,s=>s[k])]));
  return {...sums,requests:samples.length,total:sums.input+sums.output,
    hit:sums.input?sums.cacheRead/sums.input:null};
}
function evaluate(r) {
  const t=tasks[r.variant-1];
  const steps=verifyScores(r,t);
  assert(r.ended && Date.parse(r.ended)>=Date.parse(r.started));
  assert(r.samples.length>0&&r.samples.length<=f.limit);
  for (const [i,x] of r.samples.entries()) {
    assert(x.turn>=1&&x.turn<=16&&x.turn>=(r.samples[i-1]?.turn??1));
    assert(x.startMs>=(r.samples[i-1]?.startMs??0));
    assert.equal(x.returned,f.model);
    assert.equal(x.effort,f.effort);
    assert.equal(x.returnedEffort,f.effort);
    assert(x.complete&&x.status===200&&x.ms>=x.firstMs&&x.firstMs>=0);
    assert.equal(x.cacheRead+x.uncachedInput,x.input);
    assert([x.cacheRead,x.uncachedInput,x.input,x.output,x.reasoning].every(n=>Number.isSafeInteger(n)&&n>=0));
    assert(x.output>=x.reasoning);
    if (x.kind==="main") {
      assert.equal(x.requested,"high");
      assert.deepEqual(x.tools,tools);
    }
    assert(x.actions.every(a=>tools.includes(a)));
  }
  const pi=r.engine==="pi",s=r.samples,summary=s.filter(x=>x.kind!=="main");
  const committed=count(r.events,e=>pi?e.method==="compaction_end"&&e.completed:e.method==="compaction/completed"&&!e.code);
  assert.equal(committed,r.compactions);
  const started=count(r.events,e=>e.method===(pi?"compaction_start":"compaction/started"));
  const byStep=steps.map(({delivered,strict,relaxed,q},i)=>{
    const turn=i+1,ss=s.filter(a=>a.turn===turn),main=ss.filter(a=>a.kind==="main"),calls=r.calls.filter(c=>c.turn===turn);
    const last=calls.findLastIndex(c=>c.tool==="bash" && c.stage && c.error);
    const tail=last===-1?[]:calls.slice(last+1);
    const lastEdit=calls.findLastIndex(edit);
    if (delivered) assert(main.length>0&&r.turnMs[i]>=0);
    if (delivered && !r.events.some(e=>e.turn===turn&&e.method==="retry/started"))
      assert.deepEqual(main.flatMap(a=>a.actions).sort(),calls.map(c=>c.tool).sort(),r.engine+"/"+r.variant+"/"+turn);
    const isSQL=sql(t,i);
    return {turn,stage:t.study.reference.names[i],sql:isSQL,delivered,strict,relaxed,
      turnMs:r.turnMs[i]??null,quality:q,checks:q?.checks??0,failures:q?.failures??0,
      verified:isSQL?calls.some((c,j)=>j>lastEdit&&c.stage===t.stages[i-2]&&!c.error):null,
      calls:calls.length,reads:count(calls,c=>c.tool==="read"),edits:count(calls,edit),
      failedChecks:count(calls,c=>c.tool==="bash"&&c.stage&&c.error),
      tailReads:count(tail,c=>c.tool==="read"),tailEdits:count(tail,edit),
      tagVisible:main.at(-1)?.tagVisible??null,tagField:main.at(-1)?.tagField??null,
      summaries:ss.length-main.length,...usage(ss)};
  });
  const coverage=new Set(r.calls.filter(c=>c.turn===1&&c.tool==="read"&&!c.error).map(c=>c.path));
  const readAll=["README.md",...t.writable].every(k=>coverage.has(k));
  const followed=!r.violations && readAll && byStep.every(b=>b.verified!==false);
  // releaseTag is a scalar. The generic array diagnostic "missing" also
  // lists scalars, so check the exact JSON independently of that diagnostic.
  function tag(i) {
    if (!r.answers[i]) return "undelivered";
    let answer;
    try { answer=JSON.parse(r.answers[i]); } catch { return "invalid-json"; }
    if (!answer || !Object.hasOwn(answer,"releaseTag")) return "absent";
    return answer.releaseTag===JSON.parse(t.replaySteps[15][0]).releaseTag?"correct":"wrong";
  }
  const contract={first:tag(0),last:tag(15),main:count(s,x=>x.kind==="main"),
    visible:count(s,x=>x.kind==="main"&&x.tagVisible&&x.tagField)};
  assert.equal(contract.last==="correct",!!r.quality[15]?.retained);
  return {engine:r.engine,variant:r.variant,started:r.started,ended:r.ended,durationMs:r.durationMs,
    error:r.error??null,issues:r.errors,full:r.answers.length===16,violations:r.violations,readAll,followed,contract,
    compactions:committed,attempts:started,summary:usage(summary),retained:!!r.quality[15]?.retained,
    r4:committed>0&&!!r.quality[15]?.retained&&!r.error,first:usage(s.slice(0,1)),later:usage(s.slice(1)),
    retries:count(r.events,e=>e.method==="retry/started"),byStep,...usage(s)};
}
function compare(steps){
  const sub=ss=>({delivered:count(ss,b=>b.delivered),correct:count(ss,b=>b.strict),relaxed:count(ss,b=>b.relaxed),
    requests:sum(ss,b=>b.requests),durationMs:sum(ss,b=>b.turnMs??0),input:sum(ss,b=>b.input),output:sum(ss,b=>b.output),
    checks:sum(ss,b=>b.checks),failures:sum(ss,b=>b.failures)});
  return {...sub(steps),sql:sub(steps.filter(b=>b.sql)),structured:sub(steps.filter(b=>!b.sql)),
    reads:sum(steps,b=>b.reads),edits:sum(steps,b=>b.edits),failedChecks:sum(steps,b=>b.failedChecks)};
}
function aggregate(engine,sessions) {
  const rows=runs.filter(r=>r.engine===engine);
  const all=rows.flatMap(r=>r.samples);
  const afterSummary=rows.flatMap(r=>r.samples.filter((s,i)=>i>0&&s.kind==="main"&&r.samples[i-1].kind!=="main"));
  const ordinary=rows.flatMap(r=>r.samples.filter((s,i)=>i>0&&s.kind==="main"&&r.samples[i-1].kind==="main"));
  const engineSteps=sessions.flatMap(s=>s.byStep);
  return {...compare(engineSteps),...usage(all),durationMs:sum(rows,r=>r.durationMs),
    committed:sum(sessions,s=>s.compactions),attempts:sum(sessions,s=>s.attempts),retained:count(sessions,s=>s.retained),
    r4:count(sessions,s=>s.r4),full:count(sessions,s=>s.full),followed:count(sessions,s=>s.followed),
    over:count(all,s=>s.input>f.window),maxInput:Math.max(...all.map(s=>s.input)),
    exhausted:count(sessions,s=>s.issues.includes("cap")),violations:sum(sessions,s=>s.violations),
    failed:usage(rows.filter(r=>r.answers.length<16).flatMap(r=>r.samples)),
    summary:usage(all.filter(s=>s.kind!=="main")),first:usage(rows.map(r=>r.samples[0])),
    afterSummary:usage(afterSummary),ordinary:usage(ordinary),
    later:usage(rows.flatMap(r=>r.samples.slice(1))),latency:stats(all.map(s=>s.ms)),
    firstByte:stats(all.map(s=>s.firstMs)),steps:stats(engineSteps.filter(s=>s.delivered).map(b=>b.turnMs)),
    start:stats(rows.map(r=>r.samples[0].startMs))};
}
const perEngine=fn=>Object.fromEntries(f.order.map(engine=>[engine,fn(engine)]));
const result={sessions:{},totals:{}};
const n=runs.length;
assert(n>0&&n<=4);
if(!args.includes("--partial"))assert.equal(n,4);
assert.deepEqual(runs.map(r=>r.engine+r.variant),["filo1","filo2","pi1","pi2"].slice(0,n));
for(let i=1;i<n;i++) {
  const elapsed=Date.parse(runs[i].started)-Date.parse(runs[i-1].ended);
  assert(elapsed>=(i===2?300000:0));
}
for(const engine of f.order) {
  const sessions=runs.filter(r=>r.engine===engine).map(evaluate);
  if (!sessions.length) continue;
  result.sessions[engine]=sessions;
  result.totals[engine]=aggregate(engine,sessions);
}
if (n===4) {
  const {sessions,totals}=result;
  const common=f.order.map(k=>sessions[k].flatMap(r=>r.byStep));
  const paired=predicate=>perEngine(k=>sessions[k].flatMap(r=>r.byStep)
    .filter((_,i)=>common.every(steps=>predicate(steps[i]))));
  result.common=Object.fromEntries(Object.entries(paired(b=>b.delivered)).map(([k,ss])=>[k,compare(ss)]));
  result.commonCorrect=Object.fromEntries(Object.entries(paired(b=>b.strict)).map(([k,ss])=>[k,compare(ss)]));
  const duration=[],accuracy=[],gap=totals.filo.correct-totals.pi.correct;
  let seed=0x21cde401;
  const draw=()=>((seed=(Math.imul(seed,1664525)+1013904223)>>>0)>>>31);
  const ci=xs=>[percentile(xs,.025),percentile(xs,.975)];
  // Resample a single independent task for accuracy, two matched sessions for speed.
  for(let b=0;b<10000;b++) {
    const ids=[draw(),draw()];
    accuracy.push(gap);
    const elapsed=k=>sum(ids,i=>sessions[k][i].durationMs);
    duration.push(elapsed("filo")/elapsed("pi"));
  }
  result.paired={templates:1,rounds:1,accuracyGap:gap,accuracyCI:ci(accuracy),
    durationRatio:totals.filo.durationMs/totals.pi.durationMs,durationCI:ci(duration)};
}
console.log(JSON.stringify(result,null,2));
