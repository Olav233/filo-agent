// Offline positive and negative controls for the frozen evaluation.
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {join} from "node:path";
import {cases as original,measure} from "./mixed_cases.mjs";
import {cases as held} from "./heldout_cases.mjs";
import {cases as robustness,gradeMixed,pressureProject,validTrace} from "./robust_cases.mjs";
import {horizon} from "./horizon_cases.mjs";
import {strict,relaxed,settled,order} from "./full_rules.mjs";
const root=process.argv[2];
const rows=(key,arm)=>JSON.parse(readFileSync(join(root,key+"-"+arm+".json"))).runs;
const evidence=[];
for(const n of [1,2,3,4]) {
  const t=[...original,...held].find(t=>t.id==="policy"+n);
  const g=t.expected[0];
  const ok=(evidence,other={})=>relaxed(t,0,JSON.stringify({...g,evidence,...other}),{correct:false});
  assert(ok(g.evidence.slice(1)));
  assert(!ok(g.evidence.slice(2)));
  assert(!ok(g.evidence.slice(1),{custom:true}));
  assert(!ok(g.evidence.toReversed()));
  const m=[...original,...held].find(t=>t.id==="tickets"+n);
  const reverse=Object.fromEntries(Object.entries(Object.groupBy(Object.keys(m.expected[0]),id=>m.expected[0][id])));
  assert(relaxed(m,0,JSON.stringify(reverse),{}));
  Object.values(reverse)[0].push("T1");
  assert(!relaxed(m,0,JSON.stringify(reverse),{}));
  const t2=[...original,...held].find(t=>t.id==="ledger"+n);
  const suffix='{broken,'+JSON.stringify(t2.expected[0]).slice(1);
  assert(relaxed(t2,0,suffix,{}));
  assert(!relaxed(t2,0,suffix.slice(0,-2)+"0}",{}));
}
assert.deepEqual([1,2,3].map(order),[["filo","pi"],["pi","filo"],["filo","pi"]]);
const timeline=[230,280,300].map(secondsAfter=>({secondsAfter,delta:0.08}));
assert(settled(timeline));
assert(!settled(timeline.slice(1)));
assert(!settled([...timeline,{secondsAfter:319,delta:0.10}]));
assert(!settled(timeline.map(t=>({...t,secondsAfter:t.secondsAfter-1}))));
assert(!validTrace([{message:{role:"toolResult",toolCallId:"orphan"}}]));
assert(!validTrace([{message:{role:"assistant",content:[{type:"toolCall",id:"x"}]}}]));
for(const arm of order(1)) {
  const [probe]=rows("probe",arm);
  assert(probe.passed && !probe.violations && probe.calls.some(c=>c.tool==="ls"&&!c.error));
  const a=rows("baseline",arm), sql=rows("sql",arm);
  assert.deepEqual(a.map(r=>r.id),original.map(t=>t.id));
  assert.deepEqual(sql.map(r=>r.id),["repair","feature","feature","repair"]);
  assert.equal(sql.flatMap(r=>r.quality).reduce((n,q)=>n+q.checks,0),5406);
  assert.equal([...a,...sql].flatMap(r=>r.quality).filter(strict).length,34);
  for(const [k,tasks] of [["held",held],["baseline",original]]) {
    const data=rows(k,arm);
    assert.deepEqual(data.map(r=>r.id),tasks.map(t=>t.id));
    for(const [i,r] of data.entries()) {
      const t=tasks[i];
      assert.deepEqual(r.tools.toSorted(),t.writable?["bash","edit","read","write"]:["find","grep","ls","read"]);
      assert(r.passed && r.quality.every(strict));
      for(const [j,answer] of r.answers.entries()) {
        assert(strict(measure(t,j,answer,{[t.writable]:t.target})));
        assert(!strict(measure(t,j,"invalid",t.initial)));
      }
    }
  }
  for(const seed of [5,6]) {
    const [r]=rows("horizon"+seed,arm);
    const h=horizon(seed);
    assert(r.passed && r.quality.length===16 && r.quality.every(strict));
    for(const i of Object.keys(h.reference.gold)) assert(!strict(h.measureTurn(h.projectCases[0],Number(i),"{}")));
  }
  const runs=rows("robust",arm);
  assert.equal(runs.length,arm==="filo"?10:8);
  for(const r of runs) {
    const t=robustness.find(x=>x.id===r.id);
    const disk=t.newValue?{"item.txt":t.newValue}:t.initial;
    assert(gradeMixed(t,r,disk).passed);
    const bad=structuredClone(r);
    switch(t.scenario) {
      case 1:bad.calls.push(bad.calls[0],bad.calls[0]);break;
      case 2:bad.calls.push(bad.calls.at(-1),bad.calls.at(-1));bad.violations+=2;break;
      case 3:bad.answers[1]=bad.answers[0];break;
      case 5:bad.sessionValid=false;break;
      case 6:bad.fullCount=48;break;
    }
    assert(!gradeMixed(t,bad,disk).passed);
    evidence.push([arm,r.id]);
  }
  for(const seed of [1,2]) {
    const [r]=rows("r4v"+seed,arm), h=pressureProject(seed);
    assert(r.passed && r.compactions>0 && r.retained && r.quality.length===16);
    const bad=JSON.parse(r.answers[15]);delete bad.releaseTag;
    assert(!h.measureTurn(h.projectCases[0],15,JSON.stringify(bad)).retained);
    evidence.push([arm,"R4v"+seed]);
  }
}
console.log(JSON.stringify({controls:evidence,sql:5406,steps:34,held:26,horizonSeeds:[5,6]}));
