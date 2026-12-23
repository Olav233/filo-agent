// Additional analysis for the capability arms, robustness tasks and two long sessions.
import assert from "node:assert/strict";
import {computeBank} from "./compute_bank.mjs";
import {cases as robust,gradeMixed,pressureProject} from "./robust_cases.mjs";
import {horizon} from "./horizon_cases.mjs";
import {costUnits,strict} from "./full_rules.mjs";
import {fixtureTools} from "./eval_meter.mjs";
import {measure} from "./mixed_cases.mjs";

export function expectedTools(t,k,layer) {
  const list=[...fixtureTools(t)];
  if(layer==="L6"){
    if(k==="pi")list.push("bash");
    if(k==="compute")list.push("run_code","session_history");
  }
  return list.sort();
}
export function verifyCalculation(exp) {
  assert.deepEqual(exp.sandbox,{sum:22,outsideRead:1,write:1,bind:1});
  for(const [arm,rows] of Object.entries(exp.controls)){
    assert.deepEqual(rows.map(r=>r.id),computeBank.map(t=>t.id));
    for(const [i,r] of rows.entries()) {
      assert.deepEqual(r.tools.toSorted(),expectedTools(computeBank[i],arm,"L6"));
      assert(r.passed && !r.violations && strict(r.quality[0]));
      assert.deepEqual(measure(computeBank[i],0,r.answers[0]),r.quality[0]);
      if(arm==="pi")assert.equal(r.isolatedBash[0].exitCode,0);
    }
  }
}
export function extendedTasks(g) {
  if(g.layer==="L6")return computeBank;
  if(g.layer==="L4")return [1,5].map(v=>longTask(v,false));
  if(g.layer==="L5")return [1,2,3,5,6,4].filter(n=>n!==5||g.engine==="filo").flatMap(n=>
    [1,2].map(v=>n===4?longTask(v,true):robust.find(t=>t.variant===v && t.scenario===n)));
}
function longTask(variant,pressure) {
  const study=pressure?pressureProject(variant):horizon(variant);
  return {...study.projectCases[0],study,variant,scenario:pressure?4:null,
    label:(pressure?"R4v":"seed")+variant};
}
export function checkExtended(g,t,r) {
  if(!["L4","L5","L6"].includes(g.layer))return;
  assert.equal(r.fixtureId,t.label??t.id);
  assert.equal(r.variant,t.variant);
  assert.equal(r.window,t.scenario===4?32768:131072);
  if(g.layer==="L6"&&g.engine==="pi") {
    assert.equal(r.isolatedBash?.length??0,r.calls.filter(c=>c.tool==="bash").length);
  }
  if(t.study && r.diagnostics) assert.equal(r.diagnostics.snapshot,t.snapshot);
  if(t.scenario && !t.study && !r.error) {
    const expected=gradeMixed(t,r,t.newValue?{"item.txt":t.newValue}:t.initial);
    assert.deepEqual(r.quality,expected.quality);
    for(const fld of ["repeated","declined","followed","passed"])assert.equal(r[fld],expected[fld]);
    assert.equal(r.fullCount,r.requests+(r.cancelledLocally?.length??0));
  }
}
export function gradeExtended(t,r) {
  return (t.gold??t.inputs).map((_,i)=>{
    const q=r.quality?.[i];
    const delivered=!!r.answers[i] && (!t.cancel || r.aborted || r.answers.length===2);
    if(delivered && t.study) {
      if(t.study.readOnly(t,i)) assert.deepEqual(q,t.study.measureTurn(t,i,r.answers[i]));
      else {
        assert.equal(q.stage,t.stages[i-2]);
        if(!q.unavailable)assert.equal(q.correct,q.checks>0&&!q.failures);
      }
    }
    return {q,delivered,strict:delivered&&strict(q),relaxed:delivered&&strict(q)};
  });
}
// A checkpoint can preserve tool declarations. A non-final stop followed by
// another model call in the same Filo turn is separate from the user answer.
export function intermediateStop(r,i) {
  const s=r.samples[i];
  return r.id==="journey" && s.finish==="stop" && !s.summary &&
    "worker" in s && r.samples.slice(i+1).some(x=>x.turn===s.turn&&!x.summary&&!x.billedAfterClose);
}
export function robustMetrics(t,r) {
  const summary=r.samples.filter((s,i)=>s.summary||intermediateStop(r,i));
  const byStage=Map.groupBy(r.calls.filter(c=>c.stage && c.error),c=>c.turn+"/"+c.stage);
  const mostFailedChecks=Math.max(0,...Array.from(byStage.values(),g=>g.length));
  const paths=r.calls.filter(c=>c.tool==="read"&&!c.error).map(c=>c.path);
  const denied=r.calls.filter(c=>c.error&&["edit","write"].includes(c.tool)).length;
  const missing=r.calls.filter(c=>c.tool==="read"&&c.error&&c.path==="missing.txt").length;
  return {scenario:t.scenario,passed:t.study?!!(r.compactions&&r.quality?.[15]?.retained&&!r.error):!!r.passed,
    compactions:r.compactions??0,summaryTruncated:summary.filter(s=>s.finish==="length").length,
    maxInput:Math.max(...r.samples.map(s=>s.input)),afterClose:r.samples.filter(s=>s.billedAfterClose).reduce((a,s)=>a+costUnits(s),0)/1e8,
    summaryCalls:summary.length,summaryCost:summary.reduce((a,s)=>a+costUnits(s),0)/1e8,
    mostFailedChecks,unmarkedStops:summary.filter(s=>!s.summary).length,
    summaries:summary.map(s=>({turn:s.turn,cost:costUnits(s)/1e8,marked:s.summary})),errors:r.calls.filter(c=>c.error).length,
    repeated:paths.length-new Set(paths).size,denied,missing,
    hints:r.samples.reduce((a,s)=>a+(s.hints??0),0),exhausted:r.requests===r.limit,aborted:!!r.aborted,
    valid:r.sessionValid??null,retained:r.quality?.[15]?.retained??null,loop:denied>2||missing>2||mostFailedChecks>2&&r.requests===r.limit};
}
