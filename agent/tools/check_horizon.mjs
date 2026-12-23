// Re-score the captured answers and the usage ledger without contacting the provider.
// SQL verdicts come from checks run on the working copies at each delivery.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { horizon } from "./horizon_cases.mjs";

const report=JSON.parse(readFileSync(process.argv[2] ??
  new URL("../../docs/learning/horizon-vs-pi.json",import.meta.url),"utf8"));
const {runs,projects,account,settings}=report;
const sum=(list,fn)=>list.reduce((a,x)=>a+fn(x),0);
const charge=([,,,h,m,o])=>4*h+200*m+800*o;
const cost=requests=>sum(requests,charge)/1e8;
const match=(seed,arm)=>runs.find(r=>r.seed===seed && r.arm===arm);
assert.deepEqual(report.requestColumns,"turn worker input hit miss output latencyMs startMs bytes finish hints".split(" "));
assert.deepEqual(report.callColumns,"turn role tool fileOrCheck error child".split(" "));
assert.deepEqual(report.priceCNYPerMillion,{hit:0.04,miss:2,output:8});
assert.equal(report.model,"deepseek-flash");
assert.equal(settings.perSession,160);
assert.equal(runs.length,8);
assert.equal(projects.length,4);
for (const seed of [1,2,3,4]) {
  const suite=horizon(seed),task=suite.projectCases[0];
  const {gold,names,first,second}=suite.reference;
  assert.deepEqual(projects[seed-1],{seed,inputs:task.inputs,snapshot:task.snapshot,reference:suite.reference});
  assert.equal(new Set([...first,...second]).size,4);
  for (const [key,[status,min,initial,final,filter,view,fee,payout]] of Object.entries(gold[15])) {
    assert.equal(initial,gold[1][key][2]);
    assert.equal(min,gold[9][key][1]);
    if (!second.includes(key)) assert.deepEqual([status,final],[gold[1][key][0],initial]);
    assert.deepEqual([filter,view],[gold[1][key][4],gold[1][key][7]]);
    assert.equal(fee,Math.floor((27489-1099-2042)*final/10000));
    assert.equal(payout,27489-1099-2042-fee);
  }
  for (const arm of ["filo","pi"]) {
    const r=match(seed,arm);
    const {quality,responses,turnMs,requests,calls}=r;
    assert.equal(responses.length,quality.length);
    assert(responses.every(a=>a.trim()));
    if (r.error) {
      assert.match(r.error,/request limit exceeded/i);
      assert.equal(requests.length,settings.perSession);
      assert(quality.length<16);
      assert.equal(turnMs.length,quality.length+1);
    } else {
      assert.equal(quality.length,16);
      assert.equal(turnMs.length,16);
      assert.equal(r.diagnostics.snapshot,task.snapshot);
      assert(r.diagnostics.changedFiles.every(file=>task.writable.includes(file)));
    }
    assert(requests.length<=settings.perSession && turnMs.every(ms=>ms>0));
    for (const [turn,worker,input,hit,miss,output] of requests) {
      assert(turn>=1 && turn<=turnMs.length && input===hit+miss && hit>=0 && miss>=0 && output>0);
      if (arm==="pi") assert.equal(worker,0);
    }
    assert.equal(r.cost,cost(requests));
    const reads=calls.filter(([t,,tool,,err])=>t===1 && tool==="read" && !err).map(c=>c[3]);
    assert.equal(reads[0],"README.md");
    assert(task.writable.every(path=>reads.includes(path)));
    for(const [i,q] of quality.entries()) {
      assert.equal(q.stage,names[i]);
      if (suite.readOnly(task,i)) assert.deepEqual(q,suite.measureTurn(task,i,responses[i]));
      else {
        assert(Number.isInteger(q.checks) && Number.isInteger(q.failures));
        assert.equal(q.correct,q.checks>0 && q.failures===0);
        const actions=calls.filter(c=>c[0]===i+1);
        const write=c=>["edit","write"].includes(c[2]) && !c[4];
        const check=c=>c[2]==="bash" && c[3]===q.stage;
        const first=actions.findIndex(write),last=actions.findLastIndex(write);
        if (q.stage!=="feature") assert(actions.some((c,j)=>j<first && check(c)));
        assert(actions.some((c,j)=>j>last && check(c) && !c[4]));
      }
    }
    for (const [t,role,tool,path,err] of calls) {
      assert(t>=1 && t<=turnMs.length);
      if (err) continue;
      if (tool==="bash") assert(task.stages[t-3] && path===names[t-1]);
      if (["edit","write"].includes(tool)) assert(suite.canAccess(task,tool,path,t-1,role!=="worker"));
    }
  }
}
const total=cost(runs.flatMap(r=>r.requests));
assert.equal(total,account.estimate);
assert(total<settings.capCNY);
if (account.stableDelta!==null) {
  assert(account.baseline && account.checks.length>=3 && Math.abs(Number(account.stableDelta)-total)<=0.01001);
  assert(account.checks.slice(-3).every(([,s])=>s===account.stableDelta));
}
console.log("CNY",total,"account change",account.stableDelta);
// Count money in cents separately from basis points, names and identifiers.
const moneyFields={8:[2,3],10:[8],12:[0,1,2],16:[6,7]};
function audits(rows) {
  const stats={};
  for (const r of rows) for(const [i,q] of r.quality.entries()) {
    const cents=moneyFields[i+1];
    if (!cents) continue;
    const ref=projects[r.seed-1].reference.gold[i];
    const verified=r.programs.some(p=>{
      if(p.error || p.turn!==i+1) return false;
      try {
        const result=JSON.parse(p.result);
        return isDeepStrictEqual(result.out??result,ref);
      } catch { return false; }
    });
    const s=stats[verified?"matchingProgram":"noMatchingProgram"]??={correct:0,answered:0,centsCorrect:0,centsTotal:0};
    s.correct+=Number(q.correct);
    s.answered++;
    s.centsCorrect+=sum(cents,j=>q.fields[j]);
    s.centsTotal+=cents.length*q.total;
  }
  return stats;
}
for(const arm of ["filo","pi"]) {
  const rows=runs.filter(r=>r.arm===arm);
  const requests=rows.flatMap(r=>r.requests);
  const delivered=rows.flatMap(r=>r.quality);
  const shared=r=>Math.min(r.quality.length,match(r.seed,arm==="pi"?"filo":"pi").quality.length);
  const common=rows.flatMap(r=>r.quality.slice(0,shared(r)));
  const paired=rows.flatMap(r=>r.requests.filter(req=>req[0]<=shared(r)));
  const incomplete=rows.flatMap(r=>r.requests.filter(req=>req[0]>r.quality.length));
  const correct=list=>list.filter(q=>q.correct).length;
  const code=delivered.filter(q=>"checks" in q);
  const read=delivered.filter(q=>"matched" in q);
  const strict=read.filter(q=>q.exactJson);
  const byTurn=Array.from({length:16},(_,i)=>{
    const actual=rows.map(r=>r.quality[i]).filter(Boolean);
    return correct(actual)+"/"+actual.length;
  });
  const ratio=list=>[correct(list),list.length];
  const calls=rows.flatMap(r=>r.calls);
  console.log(arm,{
    completed:rows.filter(r=>r.quality.length===16).length,content:ratio(delivered),
    common:ratio(common),commonStrict:correct(common.filter(q=>q.exactJson!==false)),
    sharedRequests:paired.length,sharedCost:cost(paired),sharedMs:sum(rows,r=>sum(r.turnMs.slice(0,shared(r)),x=>x)),
    unfinishedRequests:incomplete.length,unfinishedCost:cost(incomplete),
    code:ratio(code),read:ratio(read),bareJson:ratio(strict),audits:audits(rows),
    withJsonFormat:correct(code)+correct(strict),byTurn,requests:requests.length,
    input:sum(requests,r=>r[2]),hit:sum(requests,r=>r[3]),miss:sum(requests,r=>r[4]),output:sum(requests,r=>r[5]),
    ms:sum(rows,r=>sum(r.turnMs,x=>x)),cost:cost(requests),perCorrect:cost(requests)/correct(delivered),
    denied:sum(rows,r=>r.violations),programs:calls.filter(c=>c[2]==="run_code").length,
    dispatches:calls.filter(c=>c[2]==="run_worker").length,hints:sum(requests,r=>r[10].length),
  });
}
