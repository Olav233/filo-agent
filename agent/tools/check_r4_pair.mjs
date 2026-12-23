// Verify the fresh pair independently of the earlier single-arm retest.
// All calculations below use saved usage. No network or model access.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { costUnits as idleUnits, percentile, runtime, settled, stats, strict, rates } from "./full_rules.mjs";
import { localAcceptance } from "./full_comparison.mjs";
import { extendedTasks, gradeExtended } from "./full_layers.mjs";

assert(Number(process.versions.node.split(".")[0]) >= 24, "Use Node 24 or newer");
const read = (path) => readFileSync(new URL("../../" + path, import.meta.url));
const sync = process.argv.includes("--sync");
const guard = process.argv.includes("--guard");
assert(!(sync && guard), "Select a single R4 run");
const blocking = sync || guard;
const defaultFile = guard ? "r4-guard-1217" : sync ? "r4-pair-1217" : "r4-pair-1216";
const file = process.argv[2] && !process.argv[2].startsWith("--")
  ? readFileSync(process.argv[2]) : read("docs/learning/" + defaultFile + ".json");
const { frozen, groups, tests } = JSON.parse(file);
const old = JSON.parse(read("docs/learning/full-eval.json"));
const prior = JSON.parse(read("docs/learning/r4-retest-1216.json"));
const hash = (b) => createHash("sha256").update(b).digest("hex");
assert.equal(frozen.files["agent/target/debug/filo-agent"],
  guard ? "aa601e9506528dc547dd77252a33cb7ea3ea521feb321edbada0f42113f2a50f" :
  sync ? "ee578387cf75b77dba5c5d58531a4155fa9a3d0db5b1ec20b84cd8d98cc673f8" :
    "52b36f37be77573cd6cbb284c8ad7633687c303e67387c1d8f09b9f828554b42");
const sum = (rows, fn) => rows.reduce((a, r) => a + fn(r), 0);
// Only the first blocking-compaction pair used peak prices.
const costUnits = sync ? s=>2*idleUnits(s) : idleUnits;
const costs = (rows) => sum(rows, costUnits) / 1e8;
for (const [name, h] of Object.entries(frozen.files)) {
  if (name.includes("/target/") || name.endsWith(".rs") || name.endsWith("/Cargo.lock") || name.endsWith("/Cargo.toml")) {
    if (!process.argv.includes("--runtime")) continue;
  }
  // Historical pairs pin different replays. A runtime check always uses the live tree.
  const historical = !process.argv.includes("--runtime");
  const snapshot = guard ? "guard-1217" : sync ? "1217" : "1216";
  const saved = historical && name === "agent/tools/compaction_replay.mjs"
    ? "agent/tools/fixtures/r4-" + snapshot + "/compaction_replay.mjs.txt" : name;
  assert.equal(hash(read(saved)), h, name);
}
for (const source of [old.frozen,old.revision,old.experiment]) {
  for (const [name,h] of Object.entries(source.files)) {
    if (!name.includes("/target/")) assert.equal(frozen.files[name], h, name);
  }
}
assert.equal(frozen.rubric, old.frozen.rules);
assert.equal(frozen.revision, old.revision.rules);
assert.deepEqual(frozen.rates, sync ? {hit:0.04,miss:2,output:8} : rates);
assert.deepEqual(frozen.cases, ["R4v1", "R4v2"]);
assert.deepEqual(frozen.engines, sync ? ["filo","pi"] : ["pi","filo"]);
assert.deepEqual([frozen.model,frozen.mode,frozen.limit,frozen.window,frozen.maxTokens,frozen.temperature,frozen.thinking,frozen.pi],
  ["deepseek-flash","basic",160,32768,4096,0,false,"1.7.0"]);
assert.deepEqual([frozen.est,frozen.additionalCap,frozen.cap],guard ? [3.22,null,null] : sync ? [7.10,10,19.6563] : [3.5,5,11.112]);
let previousUnits = sum(old.groups.flatMap(g=>g.sessions.flatMap(r=>r.samples)),idleUnits)
  + sum(prior.live.runs.flatMap(r=>r.samples),idleUnits);
if (blocking) {
  assert.equal(frozen.tier,guard ? "idle" : "peak");
  const last = JSON.parse(read("docs/learning/r4-pair-1216.json"));
  assert.equal(previousUnits/1e8,last.frozen.prior);
  previousUnits += sum(last.groups.flatMap(g=>g.runs.flatMap(r=>r.samples)),idleUnits);
  assert.equal(previousUnits,965629248);
  if (guard) {
    const peak = JSON.parse(read("docs/learning/r4-pair-1217.json"));
    assert.equal(peak.frozen.prior,previousUnits/1e8);
    assert.equal(peak.frozen.tier,"peak");
    previousUnits += 2*sum(peak.groups.flatMap(g=>g.runs.flatMap(r=>r.samples)),idleUnits);
    assert.equal(previousUnits,1609078496);
    assert.deepEqual(frozen.drivers,peak.frozen.drivers);
    assert.equal(frozen.control,peak.frozen.control);
    assert.equal(frozen.meter,"3bee8f32a3b923fd2c4fa3faf1f366e2ed4c61f85f70b585e5b963c33f732140");
    assert.equal(frozen.observe,"d5b8ef052415ea87a4883768fa14aa5980512ef78b4881d457d2fc0c5f855e45");
  }
  assert.equal(frozen.host,last.frozen.host);
  assert.equal(frozen.sdk,last.frozen.sdk);
  assert.deepEqual(frozen.prices,{input:rates.miss,output:rates.output,cacheRead:rates.hit,cacheWrite:rates.miss});
  // Reproduce the two price-only substitutions against the pinned drivers.
  for (const [driver,pattern] of [
    ["execution_eval.mjs","cost:{}"],
    ["pi_execution_eval.mjs","cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }"],
  ]) {
    const src = read("agent/tools/"+driver).toString();
    assert.equal(src.split(pattern).length,2);
    assert.equal(hash(src.replace(pattern,"cost:{input:1,output:4,cacheRead:0.02,cacheWrite:1}")),frozen.drivers[driver]);
  }
}
assert.equal(frozen.prior, previousUnits/1e8);
const report = { offline: {}, sessions: {}, totals: {} };
const { offline } = report;
assert.equal(tests.rust,guard ? 122 : sync ? 118 : 116);
assert.deepEqual(Object.keys(tests.L0),["0","300"]);
assert.deepEqual(Object.keys(tests.meter).sort(),["filo","pi"]);
assert.deepEqual(Object.keys(tests.fixtures).sort(),["control","passive","pi"]);
assert.equal(tests.preflight.controls.length, 22);
offline.meter = {};
for (const [arm, c] of Object.entries(tests.meter)) {
  assert.equal(c.length, 200);
  assert(c.every((s) => s.status === 200 && s.ms >= s.firstByteMs && s.firstByteMs >= 0));
  offline.meter[arm] = stats(c.map((s) => s.ms));
}
assert(Math.abs(offline.meter.filo.median - offline.meter.pi.median) <= 5);
offline.L0 = {};
for (const [d, arms] of Object.entries(tests.L0)) {
  const pair = (offline.L0[d] = {});
  for (const [name, rows] of Object.entries(arms)) {
    assert.deepEqual(
      rows.map((r) => r.id),
      arms.pi.map((r) => r.id),
    );
    for (const [i, r] of rows.entries()) {
      assert(r.passed && r.requests === r.samples.length && r.quality.every(strict));
      assert.deepEqual(r.tools.toSorted(), arms.pi[i].tools.toSorted());
    }
    assert.equal(rows.flatMap((r) => r.quality).length, 34);
    assert.equal(
      sum(
        rows.flatMap((r) => r.quality),
        (q) => q.checks ?? 0,
      ),
      5406,
    );
    pair[name] = runtime(rows);
    assert.equal(pair[name].requests, 102);
  }
  if (d === "300") assert(Math.abs(pair.filo.transfer.median - pair.pi.transfer.median) <= 5);
}
offline.acceptance = localAcceptance(tests.L0);
const tasks = extendedTasks({ layer: "L5", engine: "filo" }).filter((t) => t.scenario === 4);
const comp = (events) => ({
  started: events.filter((x) => x.method === "compaction/started").length,
  committed: events.filter((x) => x.method === "compaction/completed" && !x.code).length,
  failed: events.filter((x) => x.method === "compaction/completed" && x.code).length,
});
// Record start, commit and invalid-summary evidence separately. The unmodified
// scripted replay still supplies a predetermined release tag.
function piCommits(r) {
  const e = r.compactionEvents ?? [];
  const committed = e.filter(x => x.completed).length;
  assert.equal(committed,r.compactions??0);
  return { started:null, committed, failed:e.filter(x=>x.failed).length, aborted:e.filter(x=>x.aborted).length };
}
offline.replays = {};
for (const [arm,runs] of Object.entries(tests.fixtures)) {
  assert.equal(runs.length,2);
  offline.replays[arm] = runs.map((r,i) => {
    const steps=gradeExtended(tasks[i],r);
    assert(r.passed && steps.length===16 && steps.every(s=>s.strict));
    const observed=r.observations ? comp(r.observations) : piCommits(r);
    if (arm!=="pi") assert.equal(observed.started,r.compactions);
    if (arm==="passive") {
      assert.equal(observed.committed,0);
      assert(r.observations.filter(x=>x.method==="compaction/completed").every(x=>x.code==="invalid_summary"));
    } else assert(observed.committed>0 && !observed.failed);
    return {requests:r.requests,...observed};
  });
}
for(const [name,c] of Object.entries(tests.compaction)){
  assert(c.invalidPairs===0 && c.journal.raw && c.readErrors===0 && c.sameSequence);
  if(blocking) assert.equal(c.mode,"blocking");
  if(name==="late") assert(c.retained===c.fallback && c.fallback>0 && c.errors===1);
  else assert(c.fallback===0 && c.success>0);
}
const smoke=tests.smoke.runs[0];
if (guard) {
  const {rapid}=tests.compaction;
  assert.equal(rapid.refillError,"compact_rapid_refill");
  assert.equal(rapid.success,3);
  assert.deepEqual(rapid.settled,["failed","done"]);
  assert(smoke.passed && smoke.correct && smoke.calls.some(c=>c.tool==="read"&&c.path==="a.txt"&&!c.error));
  offline.L7={read:true,correct:true};
}
if (sync) {
  // L7 failed. Verify the negative result separately from the scripted control.
  for (const run of [tests.smokeInitial,smoke,tests.diagnostic]) {
    assert.equal(run.id,"single");
    assert(!run.passed && !run.correct && run.violations===1);
    assert(run.calls.length===1 && run.calls[0].tool==="read" && run.calls[0].error);
    assert.notEqual(run.answers.at(-1),"7");
  }
  assert(!tests.denied.inside && !tests.denied.target && !tests.denied.expected && !tests.denied.missing);
  assert(tests.readControl.passed && tests.readControl.answers[0]==="7");
  assert(tests.readControl.calls.some(c=>c.tool==="read" && c.path==="a.txt" && !c.error));
  offline.L7={read:false,correct:false,control:true};
} else assert(smoke.calls.some(c=>c.tool==="read"&&!c.error));
assert.equal(smoke.correct,smoke.answers.at(-1)==="7");
assert(tests.warnings[0].endsWith("[8, 16, 24].") && tests.warnings[1].endsWith("[]."));
const tools=["bash","edit","read","write"];
function verifyRun(g,i,engine) {
  const r=g.run;
  assert.equal(g.name,frozen.cases[i]);
  assert.deepEqual(g.errors,[]);
  assert.equal(r.id,"journey");
  assert.deepEqual(r.tools.toSorted(),tools);
  assert(!r.workers && r.answers.length===r.quality.length);
  const retries=g.events.filter(e=>e.method==="retry/started");
  if(guard && engine==="filo"){
    assert.equal(r.retries,retries.length);
    assert.equal(retries.length,g.events.filter(e=>e.method==="retry/ended").length);
  } else assert(!r.retries);
  assert.equal(r.requests,g.samples.length);
  assert.equal(r.samples.length,r.requests);
  assert(r.requests>0 && r.requests<=frozen.limit);
  if (!r.error) assert.equal(r.answers.length,16);
  if (r.error?.includes("limit exceeded")) assert.equal(r.requests,frozen.limit);
  const observations=engine==="filo" ? comp(g.events) : piCommits(r);
  if(engine==="filo")assert.equal(observations.started,r.compactions);
  const samples=g.samples.map((s,j)=>{
    const local=r.samples[j];
    assert(s.at>=g.started && s.at<=g.ended);
    if (sync) assert(/^2026-12-17T1[4-7]:[0-5]\d:[0-5]\d\+08:00$/.test(s.at));
    if (guard) {
      assert(/^2026-12-17T(1[89]|2[0-3]):[0-5]\d:[0-5]\d\+08:00$/.test(s.at));
      for(const count of [s.repeatResult,s.repeatCall]){
        assert(Number.isSafeInteger(count) && count>=0);
        if(engine==="pi" || s.kind!=="main") assert.equal(count,0);
      }
    }
    assert(s.model===frozen.model && s.reasoning===0 && s.output<=frozen.maxTokens);
    assert([s.input,s.output,s.uncachedInput,s.cacheRead].every(x=>Number.isSafeInteger(x)&&x>=0));
    assert.equal(s.input,s.cacheRead+s.uncachedInput);
    if(local.input==null) {
      assert(s.clientClosed && s.kind!=="main" && j===g.samples.length-1);
    } else {
      for (const k of ["input","cacheRead","uncachedInput","output","finish"]) assert.equal(s[k],local[k]);
      assert(local.status===200 && local.ms>=local.firstByteMs && local.firstByteMs>=0);
    }
    assert(local.turn>=1 && local.turn<=16);
    assert(!s.stallHint || (engine==="filo" && s.kind==="main"));
    if (s.eventsSeen!==null) assert(s.eventsSeen>=0 && s.eventsSeen<=g.events.length);
    return {...s,idx:j+1,ms:local.ms,turn:local.turn};
  });
  const main=samples.filter(x=>x.kind==="main"), summary=samples.filter(x=>x.kind!=="main");
  if (blocking && engine==="filo") {
    const commits=g.events.flatMap((e,i)=>e.method==="compaction/completed"&&!e.code ? [i+1] : []);
    assert(g.events.filter(e=>e.method.startsWith("compaction/")).every(e=>e.mode==="blocking"));
    assert.equal(g.journal.commits.length,observations.committed);
    const after=[...new Set(commits.map(i=>main.find(x=>x.eventsSeen>=i)).filter(Boolean))];
    observations.postCommit={requests:after.length,miss:sum(after,s=>s.uncachedInput),input:sum(after,s=>s.input)};
    for(const kind of ["standalone","combined"]){
      assert(g.journal[kind].every(n=>Number.isInteger(n)&&n>0));
      observations[kind]={groups:g.journal[kind].length,edits:sum(g.journal[kind],n=>n)};
    }
  }
  const steps=gradeExtended(tasks[i],r);
  assert.equal(steps.length,16);
  // A discarded response is billed but its proposed tools never ran.
  const discarded=new Set();
  if(guard && engine==="filo"){
    for(const [index,event] of g.events.entries()){
      if(event.method!=="retry/started" || event.code!=="model_repetition_loop") continue;
      const attempt=main.findLast(s=>s.eventsSeen<=index && s.turn===event.turn);
      assert(attempt && !discarded.has(attempt.idx));
      discarded.add(attempt.idx);
    }
    observations.resends=discarded.size;
    observations.rapidStop=g.events.some(e=>e.method==="turn/settled" && e.code==="compact_rapid_refill");
  }
  assert.equal(r.calls.length, sum(main.filter(s=>!discarded.has(s.idx)),x=>x.actions.length));
  const byStep=steps.map((s,k)=>{
    const calls=r.calls.filter(c=>c.turn===k+1),rows=samples.filter(x=>x.turn===k+1);
    const lastOther=calls.findLastIndex(c=>c.tool!=="read");
    const reads=calls.filter(c=>c.tool==="read"&&!c.error);
    const hints=rows.filter(x=>x.stallHint);
    const prefix=r.answers[k]?.trimStart();
    const summaries=rows.filter(x=>x.kind!=="main");
    const readOnly=x=>x.kind==="main" && x.actions.length>0 && x.actions.every(t=>t==="read");
    const trailing=rows.slice(1+rows.findLastIndex(x=>x.kind==="main" && !readOnly(x)));
    const breakdown=blocking ? {
      summaryCost:costs(summaries),
      readOnlyRequests:rows.filter(readOnly).length,readOnlyCost:costs(rows.filter(readOnly)),
      trailingReads:sum(trailing.filter(readOnly),x=>x.actions.length),
      trailingReadRequests:trailing.filter(readOnly).length,trailingCost:costs(trailing),
      trailingSummaryRequests:trailing.filter(x=>x.kind!=="main").length,
    } : {};
    if (guard) {
      // Observe the next response at the wire, independently of whether
      // the model later verifies a fix or the instruction ends early.
      breakdown.repetitions=rows.filter(x=>x.repeatCall || x.repeatResult).map(x=>{
        const next=rows.find(y=>y.idx>=x.idx && y.kind==="main" && !discarded.has(y.idx)
          && y.actions.some(t=>t==="edit"||t==="write"));
        return {idx:x.idx,call:x.repeatCall,result:x.repeatResult,actions:x.actions,finish:x.finish,
          discarded:discarded.has(x.idx),untilEdit:next?next.idx-x.idx:null};
      });
      const first=breakdown.repetitions[0]?.idx;
      if(first!=null){
        const tail=rows.filter(x=>x.idx>=first);
        const executed=tail.filter(x=>x.kind==="main" && !discarded.has(x.idx));
        const count=name=>sum(executed,x=>x.actions.filter(a=>a===name).length);
        breakdown.fromFirstReminder={
          idx:first,main:executed.length,reads:count("read"),
          changeCalls:count("edit")+count("write"),commands:count("bash"),
          summaries:tail.filter(x=>x.kind!=="main").length,cost:costs(tail),
        };
      }
      const executed=rows.filter(x=>x.kind==="main" && !discarded.has(x.idx));
      assert.deepEqual(executed.flatMap(x=>x.actions).sort(),calls.map(c=>c.tool).sort());
      const failure=calls.findLastIndex(c=>c.tool==="bash"&&c.stage&&c.error);
      const rest=failure<0 ? [] : calls.slice(failure+1);
      breakdown.afterLastFailure=failure<0 ? null : {
        reads:rest.filter(c=>c.tool==="read").length,
        edits:rest.filter(c=>["write","edit"].includes(c.tool)&&!c.error).length,
        checks:rest.filter(c=>c.tool==="bash"&&c.stage&&!c.error).length
      };
    }
    return {
      ...breakdown,
      turn:k+1,stage:s.q?.stage??tasks[i].stages[k-2],delivered:s.delivered,strict:s.strict,exactJson:s.q?.exactJson,
      checks:s.q?.checks,failures:s.q?.failures,fenced:s.q?.exactJson===false && prefix?.startsWith("```"),
      fields:[...new Set([...(s.q?.incorrect??[]),...(s.q?.missing??[]),...(s.q?.extra??[])])],
      requests:rows.length,cost:costs(rows),duration:r.turnMs?.[k],checkpointCalls:rows.filter(x=>x.kind!=="main").length,
      successfulReads:reads.length,uniquePaths:new Set(reads.map(c=>c.path)).size,
      readsAtEnd:calls.length-1-lastOther,edits:calls.filter(c=>["write","edit"].includes(c.tool)&&!c.error).length,
      failedChecks:calls.filter(c=>c.tool==="bash"&&c.stage&&c.error).length,
      otherBashErrors:calls.filter(c=>c.tool==="bash"&&!c.stage&&c.error).length,
      hints:hints.map(x=>({idx:x.idx,actions:x.actions,finish:x.finish})),
    };
  });
  const end=main.filter(s=>s.turn===16).at(-1);
  const timed=samples.filter(x=>Number.isFinite(x.ms));
  const firstHint=main.find(x=>x.stallHint);
  const afterHint=firstHint ? main.filter(x=>x.idx>=firstHint.idx && x.turn===firstHint.turn) : [];
  return {
    ...(guard ? {summaryOutput:sum(summary,s=>s.output),
      executedReads:r.calls.filter(c=>c.tool==="read").length} : {}),
    arm:engine,variant:i+1,observations,delivered:steps.filter(x=>x.delivered).length,correct:steps.filter(x=>x.strict).length,
    violations:r.violations,requests:samples.length,tools:r.calls.length,exhausted:r.requests===160,stop:r.error??null,
    release:steps[15].delivered ? !!steps[15].q.retained : null, releaseVisible:end?.constraintVisible,
    main:main.length,tagVisible:main.filter(x=>x.constraintVisible).length,fallback:main.filter(x=>x.fallback).length,
    hintAt:main.filter(x=>x.stallHint).map(x=>x.idx),peak:Math.max(...samples.map(x=>x.input)),
    fromFirstHint:firstHint ? {reads:sum(afterHint,x=>x.actions.filter(a=>a==="read").length),
      cost:costs(samples.filter(x=>x.idx>=firstHint.idx && x.turn===firstHint.turn))} : null,
    over:samples.filter(x=>x.input>frozen.window).length,mainOver:main.filter(x=>x.input>frozen.window).length,
    input:sum(samples,x=>x.input),cache:sum(samples,x=>x.cacheRead),miss:sum(samples,x=>x.uncachedInput),output:sum(samples,x=>x.output),
    summaryCalls:summary.length,summaryLength:summary.filter(s=>s.finish==="length").length,summaryCost:costs(summary),
    cost:costs(samples),first:costs(samples.slice(0,1)),later:costs(samples.slice(1)),duration:r.durationMs,
    latency:stats(timed.map(x=>x.ms)),untimed:samples.length-timed.length,
    lateCost:costs(samples.filter(x=>x.clientClosed)),byStep
  };
}
function totals(rows){
  const add=k=>sum(rows,r=>r[k]);
  const combined=Object.fromEntries(["correct","delivered","cost","duration","requests","tools","input","cache","miss",
    "output","summaryCost","summaryCalls","first","later","violations","over","mainOver"].map(k=>[k,add(k)]));
  const steps=rows.flatMap(r=>r.byStep);
  const sql=steps.filter(s=>s.delivered && s.checks>0);
  return {...combined,hitRate:combined.cache/combined.input,perCorrect:combined.correct?combined.cost/combined.correct:null,
    sql:sql.length,sqlCorrect:sql.filter(s=>s.strict).length,checks:sum(sql,s=>s.checks),
    failedCost:sum(rows.filter(r=>r.exhausted||r.delivered!==16),r=>r.cost)};
}
const partial=process.argv.includes("--partial");
if(!partial)assert.equal(groups.length,2);
for(const [i,g] of groups.entries()){
  assert.equal(g.arm,frozen.engines[i]);
  if(i>0)assert(g.start>=groups[i-1].settled);
  const rows=report.sessions[g.arm]=[];
  for (const [j,r] of g.runs.entries()){
    if (partial&&!r.run)continue;
    assert(r.started>=g.start && r.ended>=r.started && (!g.end||r.ended<=g.end));
    if(j)assert(r.started>=g.runs[j-1].ended);
    rows.push(verifyRun(r,j,g.arm));
  }
  report.totals[g.arm]=totals(rows);
  assert.equal(sum(g.runs.flatMap(r=>r.samples),costUnits),g.units);
  if(!partial || g.settled){
    assert(settled(g.timeline) && Date.parse(g.settled)-Date.parse(g.end)>=300000);
    assert(g.timeline.every((t,j)=>t.at>=g.end&&t.at<=g.settled&&(!j||t.at>g.timeline[j-1].at)));
    assert.equal(g.debited,g.timeline.at(-1).delta);
    assert.equal(rows.length,2);
    assert.equal(Math.round(report.totals[g.arm].cost*1e8),g.units);
  }
}
// Secondary analysis only. Do not exclude failed or incomplete work from the primary totals.
if (frozen.engines.every(k=>report.sessions[k]?.length===2)) {
  if(blocking) {
    // Two numeric variants of one question. Only the session ratios have
    // non-degenerate resamples. A single round cannot establish superiority.
    let seed=0x21cde401;
    const draw=()=>((seed=(Math.imul(seed,1664525)+1013904223)>>>0)>>>31);
    const bound=xs=>[percentile(xs,0.025),percentile(xs,0.975)];
    const gap=report.totals.filo.correct-report.totals.pi.correct;
    const estimates={cost:[],duration:[],accuracy:[]};
    for(let b=0;b<10000;b++){
      const ids=[draw(),draw()];
      estimates.accuracy.push(gap);
      for(const key of ["cost","duration"]){
        const value=arm=>sum(ids,i=>report.sessions[arm][i][key]);
        estimates[key].push(value("filo")/value("pi"));
      }
    }
    report.paired={templates:1,rounds:1,accuracyGap:gap,
      accuracyCI:bound(estimates.accuracy),costCI:bound(estimates.cost),durationCI:bound(estimates.duration)};
  }
  report.common={};
  for (const g of groups) {
    const shared=(i,k)=>frozen.engines.every(arm=>report.sessions[arm][i].byStep[k].delivered);
    const steps=report.sessions[g.arm].flatMap((r,i)=>r.byStep.filter((s,k)=>shared(i,k)));
    const samples=g.runs.flatMap((r,i)=>r.samples.filter((s,j)=>shared(i,r.run.samples[j].turn-1)));
    const summary=samples.filter(s=>s.kind!=="main");
    const missed=sum(samples,s=>s.uncachedInput);
    report.common[g.arm]={delivered:steps.length,correct:steps.filter(s=>s.strict).length,
      requests:samples.length,cost:costs(samples),summaryCalls:summary.length,summaryCost:costs(summary),
      miss:missed,output:sum(samples,s=>s.output)};
    if (blocking) {
      assert(steps.every(s=>Number.isFinite(s.duration)));
      report.common[g.arm].duration=sum(steps,s=>s.duration);
      report.common[g.arm].perCorrect=report.common[g.arm].correct ? costs(samples)/report.common[g.arm].correct : null;
    }
    assert.equal(Math.round(sum(steps,s=>s.cost)*1e8),sum(samples,costUnits));
  }
}
const paid=sum(groups,g=>g.units);
const cents=sum(groups,g=>Math.round((g.debited??0)*100));
if (guard) {
  for(const g of groups) if(g.settled) assert(Math.abs(g.debited-g.units/1e8)<0.025);
} else {
  assert(paid<=Math.min(frozen.est*1.5,frozen.additionalCap)*1e8 && cents<=frozen.additionalCap*100);
  assert(previousUnits+Math.max(paid,cents*1e6)<=Math.round(frozen.cap*1e8));
}
report.bill={calculated:paid/1e8,actual:cents/100,cumulative:(previousUnits+paid)/1e8,
  remaining:guard ? null : (Math.round(frozen.cap*1e8)-previousUnits-paid)/1e8};
console.log(JSON.stringify(report,null,2));
