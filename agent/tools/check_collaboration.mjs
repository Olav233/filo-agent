// Offline verification. Re-score textual answers and total metered requests.
// SQL verdicts were collected on the live working copies at delivery time.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { collaboration } from "./collaboration_cases.mjs";
import { measureFacts } from "./project_cases.mjs";

const report=JSON.parse(readFileSync(process.argv[2] ??
  new URL("../../docs/learning/collaboration-vs-pi.json",import.meta.url),"utf8"));
const arms=["filo","pi","sync","async"];
const counts=new Set();
assert.deepEqual(report.requestColumns,"turn worker input hit miss output latencyMs startMs bytes finish".split(" "));
assert.deepEqual(report.priceCNYPerMillion,{hit:0.04,miss:2,output:8});
const charge=([,,,hit,miss,output])=>4*hit+200*miss+800*output;
const sum=(items,fn)=>items.reduce((n,x)=>n+fn(x),0);
for (const row of report.runs) {
  const {seed,arm}=row;
  const suite=collaboration(seed,["sync","async"].includes(arm)?arm:"auto");
  const task=suite.projectCases[0];
  const fixture=report.projects[seed-1];
  assert.equal(fixture.snapshot,task.snapshot);
  // The broken filter is strict. Keep the original literal score and audit
  // the first eligible integer value separately.
  const minimum=structuredClone(suite.reference.policies);
  for (const policy of Object.values(minimum)) {
    const [,op,min]=task.initial[policy[4]+".sql"].match(/amount (>=?) (\d+)/);
    assert.equal(policy[1],Number(min));
    if (op===">") policy[1]++;
  }
  assert.deepEqual(fixture.reference,{...suite.reference,minimum});
  if (row.responses.length>1) {
    const {matched,incorrect,correct}=measureFacts("minimum",row.responses[1],minimum);
    assert.deepEqual(row.effective,{matched,incorrect,correct});
  }
  const inputs=[...report.inputs];
  inputs[6]=fixture.change;
  inputs[1]=report.dispatchPrompts[arm]??inputs[1];
  assert.deepEqual(task.inputs,inputs);
  assert(arms.includes(arm) && !counts.has(seed+arm));
  counts.add(seed+arm);
  assert.equal(row.responses.length,row.quality.length);
  assert.equal(row.submitted,row.responses.filter(s=>s.trim()).length);
  assert(row.submitted<=8 && (row.submitted===8 || row.error));
  for (const [i,q] of row.quality.entries()) {
    assert.equal(q.stage,report.stages[i]);
    if (suite.readOnly(task,i)) assert.deepEqual(q,suite.measureTurn(task,i,row.responses[i]));
    else assert.equal(q.correct,q.checks>0 && q.failures===0);
  }
  assert(row.requests.length>0 && row.requests.length<=report.capPerSession);
  for (const [turn,worker,input,hit,miss,output] of row.requests) {
    assert(turn>=1 && turn<=row.turnMs.length && input===hit+miss && output>=0);
    if (arm==="pi") assert.equal(worker,0);
  }
  assert.equal(row.cost,sum(row.requests,charge)/1e8);
}
assert.equal(counts.size,16);
function summarize(arm,turns) {
  const rows=report.runs.filter(r=>r.arm===arm);
  const selected=(x,i)=>turns.includes(i+1);
  const quality=rows.flatMap(r=>r.quality.filter(selected));
  const samples=rows.flatMap(r=>r.requests.filter(p=>turns.includes(p[0])));
  const code=quality.filter(q=>Object.hasOwn(q,"checks"));
  const facts=quality.filter(q=>q.fields?.length);
  const ms=rows.filter(r=>r.requests.some(p=>turns.includes(p[0])))
    .map(r=>sum(r.turnMs.filter(selected),Number)).sort((a,b)=>a-b);
  const mid=Math.floor(ms.length/2);
  const cost=sum(samples,charge)/1e8;
  const correct=quality.filter(q=>q.correct).length;
  return {arm,planned:rows.length*turns.length,submitted:quality.length,correct,
    code:code.filter(q=>q.correct).length,hiddenChecks:sum(code,q=>q.checks),
    channels:sum(facts,q=>q.matched),fields:sum(facts,q=>sum(q.fields,Number)),
    ...(turns.includes(2) && {initialEffective:sum(rows,r=>r.effective?.matched??0)}),
    requests:samples.length,workerRequests:sum(samples,p=>p[1]),
    input:sum(samples,p=>p[2]),miss:sum(samples,p=>p[4]),output:sum(samples,p=>p[5]),
    seconds:sum(ms,Number)/1000,medianSeconds:ms.length?(ms[mid]+ms[ms.length-1-mid])/2000:null,
    cost,perCorrect:correct?Number((cost/correct).toFixed(6)):null};
}
for (const turns of [[1,2,3,4,5,6,7,8],[2],[8]]) {
  console.log("Turns",turns.join(","));
  console.table(arms.map(arm=>summarize(arm,turns)));
}
const cost=sum(report.runs,r=>sum(r.requests,charge))/1e8;
assert.equal(cost,report.account.matchedEstimate);
const partial=report.interrupted;
assert.equal(partial.arm,"pi");
assert.equal(partial.seed,4);
assert.equal(partial.cost,sum(partial.requests,charge)/1e8);
const total=Number((cost+partial.cost).toFixed(8));
assert.equal(total,report.account.estimate);
console.log("CNY",cost,"interrupted",partial.cost,"total",total,"balance delta",report.account.stable?.total??"unverified");

// Compare the file set in the initial answer with the first four successful
// edits of the contract step. Never infer an edit from the wording of a reply.
function handoff(row) {
  const {policies,audit}=report.projects[row.seed-1].reference;
  const targets=Object.keys(audit).filter(k=>audit[k][2]!==policies[k][2]);
  const text=row.responses[1]??"";
  let reply={};
  try { reply=JSON.parse(text.slice(text.indexOf("{"),text.lastIndexOf("}")+1)); }
  catch { /* Missing or malformed response. */ }
  const files=obj=>targets.flatMap(ch=>[obj?.[ch]?.[4],obj?.[ch]?.[7]]);
  const expected=files(policies),proposed=files(reply);
  const edits=row.calls.filter(([turn,,tool,file,failed])=>turn===7 && file && !failed && ["edit","write"].includes(tool));
  const changed=edits.slice(0,4).map(c=>c[3].replace(/\.sql$/,""));
  const tests=row.calls.filter(c=>c[0]===7 && c[2]==="bash" && c[3]==="change");
  const hit=(xs,ys)=>new Set(xs.filter(x=>ys.includes(x))).size;
  return {seed:row.seed,arm:row.arm,expected:expected.join(" "),proposed:proposed.join(" "),edited:changed.join(" "),
    aligned:hit(proposed,changed),correctFiles:hit(expected,changed),testRuns:tests.length,
    passed:row.quality[6]?.correct??false};
}
console.table(report.runs.map(handoff));

// A post-run diagnostic. Always use the model's rate, even when it is wrong.
// Does not alter any recorded answer, delivery verdict or cost.
console.table(arms.map(arm=>{
  let submitted=0,original=0,formula=0,originalComplete=0,formulaComplete=0;
  for (const row of report.runs.filter(r=>r.arm===arm && r.responses[7])) {
    const text=row.responses[7];
    const expected=report.projects[row.seed-1].reference.audit;
    let given;
    try { given=JSON.parse(text.slice(text.indexOf("{"),text.lastIndexOf("}")+1)); }
    catch { continue; }
    for (const [k,v] of Object.entries(expected)) {
      const a=given?.[k];
      if (!Array.isArray(a) || a.length!==9 || !Number.isInteger(a[2])) continue;
      submitted++;
      original+=Number(a[8]===v[8]);
      originalComplete+=Number(a.every((value,i)=>value===v[i]));
      const net=12345-234-1000;
      a[8]=net-Math.floor(net*a[2]/10000);
      formula+=Number(a[8]===v[8]);
      formulaComplete+=Number(a.every((value,i)=>value===v[i]));
    }
  }
  return {arm,submitted,original,formula,originalComplete,formulaComplete};
}));

// The published trace records completion order and paths, not byte ranges,
// contents or batch IDs. Screen for candidates, never credit a recovery.
function firstCycle(calls, repeats) {
  const tail=[];
  for (const [i,[,,tool,path,failed,nested]] of calls.entries()) {
    if (tool!=="read" || failed || nested || !path) { tail.length=0; continue; }
    tail.push(path);
    if (tail.length>16*repeats) tail.shift();
    for (let size=1; size*repeats<=tail.length; size++) {
      const group=end=>JSON.stringify(tail.slice(end-size,end).sort());
      const last=group(tail.length);
      let count=1;
      while (count<repeats && group(tail.length-count*size)===last) count++;
      if (count===repeats) return {size,first:i+1,total:calls.length};
    }
  }
}
const threads=[];
for (const {arm,seed,calls} of report.runs.filter(r=>r.arm!=="pi")) {
  const groups=new Map();
  for (const call of calls) {
    const key=call[0]+"/"+call[1];
    if (!groups.has(key)) groups.set(key,[]);
    groups.get(key).push(call);
  }
  for (const [key,list] of groups) threads.push({arm,seed,key,list});
}
console.log("Read cycles, path-only proxy, Filo thread-turns with calls:",threads.length);
console.table([2,3,4].flatMap(repeats=>threads.flatMap(({list,...scope})=>{
  const match=firstCycle(list,repeats);
  return match ? [{...scope,repeats,...match}] : [];
})));

// Recover the assigned branch IDs from the public source, before looking at
// the channel labels. Only this fixture uses these two historical formats.
function workerRows([,text]) {
  const block=[...text.matchAll(/\x60{3}json\s*([\s\S]*?)\s*\x60{3}/g)].at(-1);
  const data=JSON.parse(block?.[1]??text);
  if (data.chains) return data.chains.map(x=>[x.branch,x.channel]);
  return Object.entries(data).map(([key,value])=>[value[7],key]);
}
console.log("Worker coverage, first four branches in source order, last JSON block per report");
console.table(report.runs.filter(r=>r.findings?.length).map(({arm,seed,findings})=>{
  const source=collaboration(seed).projectCases[0].initial["v31.sql"];
  const assigned=[...source.matchAll(/FROM (v\d+)/g)].slice(0,4).map(m=>m[1]);
  const rows=findings.flatMap(workerRows);
  const duplicates=items=>[...new Set(items.filter((item,i)=>items.indexOf(item)<i))].join(" ");
  return {arm,seed,assigned:assigned.join(" "),reported:rows.length,
    missing:assigned.filter(id=>!rows.some(([branch])=>id===branch)).join(" "),
    duplicateBranch:duplicates(rows.map(x=>x[0])),duplicateLabel:duplicates(rows.map(x=>x[1]))};
}));
