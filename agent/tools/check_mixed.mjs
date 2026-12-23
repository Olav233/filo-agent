// Offline audit. Only the live evaluator can observe the disposable working copies.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { cases, measure } from "./mixed_cases.mjs";
import { projectCases } from "./project_cases.mjs";

const read = path => readFileSync(new URL(path, import.meta.url));
const lean = process.argv.includes("--lean");
const baseline = JSON.parse(read("../../docs/learning/mixed-vs-pi.json"));
const data = lean ? JSON.parse(read("../../docs/learning/lean-efficiency.json")) : baseline;
const retest = process.argv.includes("--retest") ? JSON.parse(read("../../docs/learning/mixed-retest.json")) : null;
if (lean) {
  assert.ok(!retest, "Choose --lean or --retest");
  for (const key of ["model","temperature","thinking","maxTokens","contextWindow","fixtureSha256"])
    assert.deepEqual(data[key],baseline[key]);
  assert.equal(data.versions.toolset,"basic");
  assert.equal(data.versions.pi,"1.7.0");
  for (const engine of ["filo","pi"]) {
    const arm=data[engine];
    assert.deepEqual(arm.sessions.map(s=>s.limit),baseline[engine].sessions.map(s=>s.limit));
    assert.ok(arm.sessions.every((s,i)=>s.started >= (arm.sessions[i-1]?.end ?? arm.started)
      && s.started <= s.end && s.end <= arm.end));
    assert.ok(arm.balance.observations.every(o=>o.at>=arm.end));
  }
}
const sqlRecheck = retest && JSON.parse(read("../../docs/learning/mixed-retest-sql.json"));
if (retest) {
  for (const key of ["model","temperature","thinking","maxTokens","contextWindow","cnyPerMillion","fixtureSha256"])
    for (const run of [retest,sqlRecheck]) assert.deepEqual(run[key],data[key]);
  assert.deepEqual(retest.filo.sessions.map(s=>s.limit),data.filo.sessions.map(s=>s.limit));
  assert.ok(data.pi.balance.observations.at(-1).at<=retest.filo.started);
  assert.ok(retest.filo.balance.observations.at(-1).at<=sqlRecheck.filo.started);
}
const arms=retest?{filo:data.filo,retest:retest.filo}:{filo:data.filo,pi:data.pi};
const engines=Object.keys(arms);
assert.equal(data.model, "deepseek-flash");
assert.deepEqual(data.cnyPerMillion, lean ? {hit:0.02, miss:1, output:4} : {hit:0.04, miss:2, output:8});
const units = Object.fromEntries(Object.entries(data.cnyPerMillion).map(([k,v]) => [k,Math.round(v*100)]));
for (const [file, hash] of Object.entries(data.fixtureSha256)) {
  assert.ok(["mixed_cases.mjs","project_cases.mjs","order_checks.py"].includes(file));
  assert.equal(createHash("sha256").update(read(file)).digest("hex"), hash, file);
}
const sql = {orders:"修复订单明细", repair:"修复汇总回归", detail:"开发逐单退款", feature:"交付退款报表"};
const names = {code:"编程", text:"中文文本", data:"数据核算", logic:"约束排程", memory:"多轮库存", recovery:"故障恢复"};
const order = [["repair",1],["feature",1],["feature",2],["repair",2],
  ...cases.filter(c=>c.variant===1).map(c=>[c.id,1]), ...cases.filter(c=>c.variant===2).reverse().map(c=>[c.id,2])];
const tasks = new Map([...cases, ...projectCases].map(c=>[c.id,c]));
const sum = (rows, key) => rows.reduce((s,r)=>s+r[key],0);
function usage(rows) {
  const input=sum(rows,"input"), hit=sum(rows,"hit"), miss=sum(rows,"miss"), output=sum(rows,"output");
  const costUnits=hit*units.hit + miss*units.miss + output*units.output;
  return {requests:rows.length, input, hit, miss, output, tokens:input+output, hitRate:input?hit/input:null,
    costUnits, cny:costUnits/1e8};
}

// Secondary diagnostic only. A reversed map must classify every ID exactly once.
function labels(answer, gold) {
  try {
    const obj=JSON.parse(answer);
    if (isDeepStrictEqual(obj,gold)) return true;
    const pairs=Object.entries(obj).flatMap(([key,ids])=>ids.map(id=>[id,key]));
    return pairs.length===Object.keys(gold).length && isDeepStrictEqual(Object.fromEntries(pairs),gold);
  } catch { return false; }
}

// A post-hoc sensitivity check, never used for the primary score.
// Ignore the evidence list, accept a lossless label map reversal, or check
// a literal ordered suffix of all gold numeric pairs even if parsing failed.
function business(task,i,answer,correct) {
  if (correct || !answer) return correct;
  const gold=task.expected?.[i];
  if (task.name==="tickets") return labels(answer,gold);
  if (task.name==="policy") {
    try {
      const facts=JSON.parse(answer);
      return Object.keys(gold).filter(k=>k!=="evidence").every(k=>facts[k]===gold[k]);
    } catch { return false; }
  }
  return task.category==="data" && answer.endsWith(","+JSON.stringify(gold).slice(1));
}

function audit(row,engine) {
  const task=tasks.get(row.id);
  if (lean) {
    const tools = engine === "filo" && !task.project && !task.writable
      ? ["read","grep","find","ls"] : ["read","bash","edit","write"];
    assert.deepEqual([...row.tools].sort(),tools.sort());
    assert.ok(row.usage.every(u=>u.at>=row.started && u.at<=row.end));
    assert.ok(row.usage.every(u=>/^2026-12-15T2[23]:/.test(u.at) && u.at.endsWith("+08:00")));
    assert.equal(row.turnMs.length,row.answers.length);
    for (const ms of [row.durationMs,...row.turnMs,...row.usage.map(u=>u.ms)])
      assert.ok(Number.isSafeInteger(ms) && ms>=0);
  }
  assert.equal(row.quality.length,row.answers.length);
  if (row.error) {
    assert.equal(row.error,engine==="pi" ? "Request limit exceeded" : "Model request limit exceeded");
    assert.equal(row.usage.length,row.limit);
    assert.ok(row.answers.length<task.inputs.length && !row.followed);
  } else assert.equal(row.answers.length,task.inputs.length);
  assert.equal(row.suite,task.project?"sql":"mixed");
  assert.ok(row.usage.length<=row.limit);
  assert.ok(!row.violations || !row.followed);
  if (task.project) {
    if (!row.error) assert.equal(row.diagnostics.snapshot,task.snapshot);
  } else assert.equal(row.rep,task.variant);
  let turn=1, intermediateStops=0;
  for (const u of row.usage) {
    assert.equal(u.turn,turn);
    for (const k of ["input","hit","miss","output"]) assert.ok(Number.isSafeInteger(u[k]) && u[k]>=0);
    assert.equal(u.input,u.hit+u.miss);
    assert.ok(u.input>0 && u.output<=data.maxTokens);
    if (u.intermediateStop) {
      assert.equal(u.finish,"stop");
      intermediateStops++;
    } else if (u.finish==="stop") turn++;
    else assert.equal(u.finish,"tool_calls");
  }
  assert.equal(turn,row.answers.length+1);
  assert.equal(intermediateStops,row.compactions??0);
  for (const call of row.calls.filter(c=>c.reused)) assert.ok(call.child && !call.error && call.tool==="read");
  const category=task.category??"code";
  const steps=task.inputs.map((prompt,i)=>{
    const u=row.usage.filter(x=>x.turn===i+1);
    const answer=row.answers[i]??"", delivered=!!answer.trim();
    const q=row.quality[i]??{correct:false, interrupted:!!u.length, unstarted:!u.length};
    if (i>=row.answers.length) {
      assert.ok(row.error && (i===row.answers.length ? u.length>0 : u.length===0));
    } else if (task.project) {
      assert.equal(q.stage,task.stages[i]);
      assert.equal(q.correct,q.checks>0 && q.failures===0);
    } else if (task.writable) {
      assert.equal(q.correct,delivered && q.fileExact);
      assert.equal(q.format,answer==="OK");
    } else assert.deepEqual(q,measure(task,i,answer),row.id);
    const correct=delivered && q.correct, strict=correct && (q.format??true);
    const meaning=business(task,i,answer,correct);
    const expected=task.project ? "隐藏验收 "+task.stages[i]+"，全部检查通过" : task.target??task.expected[i];
    return {id:row.id, rep:row.rep, turn:i+1, category, title:task.title??sql[task.stages[i]],
      prompt, expected, answer, q, delivered, correct, strict, meaning, followed:row.followed,
      calls:row.calls.filter(c=>c.turn===i+1), ...usage(u)};
  });
  return {category, steps, complete:steps.every(s=>s.delivered), correct:steps.every(s=>s.correct),
    qualified:row.followed && steps.every(s=>s.strict), ...row};
}
function stats(sessions) {
  const steps=sessions.flatMap(s=>s.steps), all=sessions.flatMap(s=>s.usage), cost=usage(all);
  assert.equal(cost.costUnits,sum(steps,"costUnits"));
  const count=key=>steps.filter(x=>x[key]).length;
  const n=key=>sessions.filter(x=>x[key]).length;
  const reads=sessions.flatMap(s=>s.calls).filter(c=>c.tool==="read" && !c.error);
  return {steps:steps.length, delivered:count("delivered"), correct:count("correct"), strict:count("strict"),
    ...(retest && {reads:reads.length,reused:reads.filter(c=>c.reused).length}),
    meaning:count("meaning"), sessions:sessions.length, complete:n("complete"), fullyCorrect:n("correct"),
    followed:n("followed"), qualified:n("qualified"), violations:sum(sessions,"violations"),
    calls:sessions.flatMap(s=>s.calls).length, durationMs:sum(sessions,"durationMs"),
    checks:sum(steps.filter(s=>s.q.stage).map(s=>s.q),"checks"), first:usage(sessions.map(s=>s.usage[0])), ...cost};
}
function settlement(arm,total) {
  const {baseline,observations,stable}=arm.balance;
  assert.equal(arm.transport.length,0);
  assert.ok(arm.sessions.every(s=>!s.workers && !s.retries));
  assert.ok(baseline && stable);
  const last=observations.filter(o=>o.diff).slice(-3);
  assert.equal(last.length,3);
  assert.ok(last.at(-1).secondsAfter>=155);
  for (const o of last) assert.deepEqual(o.diff,stable);
  assert.ok(Math.abs(Number(stable.total)-total.cny)<=0.01001);
  assert.equal(+stable.total,+stable.granted + +stable.toppedUp);
  return +stable.total;
}
const report={names};
for (const engine of engines) {
  const arm=arms[engine];
  assert.deepEqual(arm.sessions.map(s=>[s.id,s.rep]),order);
  const sessions=arm.sessions.map(row=>audit(row,engine));
  const total=stats(sessions);
  assert.equal(total.steps,34);
  assert.equal(total.sessions,24);
  assert.equal(sessions.reduce((n,s)=>n+(s.compactions??0),0),engine==="retest"?1:0);
  const actual=settlement(arm,total);
  const groups=Object.fromEntries(Object.keys(names).map(k=>[k,stats(sessions.filter(r=>r.category===k))]));
  report[engine]={total,groups,steps:sessions.flatMap(r=>r.steps), actual,
    ...(lean && {actualPerStrict:total.strict ? actual/total.strict : null}),
    actualPerQualified:total.qualified ? actual/total.qualified : null};
}
const comparison=report[engines[1]];
for (const [i,s] of report.filo.steps.entries()) {
  const p=comparison.steps[i];
  for (const k of ["id","turn","rep","prompt","expected"]) assert.deepEqual(s[k],p[k]);
}
for (const engine of engines) {
  const side=report[engine], arm=arms[engine];
  const common=side.steps.filter((_,i)=>report.filo.steps[i].delivered && comparison.steps[i].delivered);
  const coding=common.filter(s=>s.category==="code");
  const joint=arm.sessions.filter(s=>common.some(c=>c.id===s.id && c.rep===s.rep && c.turn===1));
  const first=usage(joint.map(s=>s.usage[0]));
  const rest=usage(joint.flatMap(s=>s.usage.slice(1)));
  assert.equal(first.costUnits+rest.costUnits,sum(common,"costUnits"));
  side.common={steps:common.length,correct:common.filter(s=>s.correct).length,
    strict:common.filter(s=>s.strict).length,meaning:common.filter(s=>s.meaning).length,
    cny:sum(common,"costUnits")/1e8,tokens:sum(common,"tokens"),first,rest,
    code:{steps:coding.length,cny:sum(coding,"costUnits")/1e8,tokens:sum(coding,"tokens")}};
}
assert.ok(data.filo.balance.observations.at(-1).at<=data.pi.started);
if (lean) assert.ok(report.filo.actual+report.pi.actual<=1);
// The extra session is evidence about the failure, never a replacement score.
if (sqlRecheck) {
  const arm=sqlRecheck.filo, failed=retest.filo.sessions[0];
  assert.ok(failed.error && failed.id==="repair");
  assert.deepEqual(arm.sessions.map(s=>[s.id,s.rep,s.limit]),[[failed.id,failed.rep,failed.limit]]);
  const session=audit(arm.sessions[0],"filo"), total=stats([session]);
  const actual=settlement(arm,total);
  assert.ok(report.retest.actual+actual<=1);
  for (const key of ["readReminders","scriptReferences"])
    assert.ok(session.usage.every(u=>Number.isSafeInteger(u[key]) && u[key]>=0));
  report.sqlRecheck={total,steps:session.steps,actual,
    readReminders:sum(session.usage,"readReminders"),scriptReferences:sum(session.usage,"scriptReferences")};
}
if (process.argv.includes("--json")) console.log(JSON.stringify(report));
else for (const engine of sqlRecheck?[...engines,"sqlRecheck"]:engines) {
  const {total:t,actual}=report[engine];
  console.log(engine,{steps:t.steps,delivered:t.delivered,correct:t.correct,strict:t.strict,
    qualifiedSessions:t.qualified,requests:t.requests,input:t.input,hit:t.hit,miss:t.miss,output:t.output,
    estimated:t.cny,observed:actual,
    ...(lean && {meaning:t.meaning,tokens:t.tokens,hitRate:t.hitRate,durationMs:t.durationMs,
      estimatedPerStrict:t.strict?t.cny/t.strict:null,observedPerStrict:report[engine].actualPerStrict})});
}
