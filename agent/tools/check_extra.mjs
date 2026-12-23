import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {join} from "node:path";
import {cases as held} from "./heldout_cases.mjs";
import {extra} from "./heldout_extra.mjs";
import {measure} from "./mixed_cases.mjs";
import {strict} from "./full_rules.mjs";
export function verifyExtra(bank) {
  const tasks=[...held,...extra];
  assert.equal(extra.length,18);
  assert.equal(tasks.flatMap(t=>t.inputs).length,50);
  const families=Map.groupBy(extra,x=>x.name);
  assert.equal(families.size,6);
  for(const list of families.values()) {
    assert.equal(list.length,3);
    assert.equal(new Set(list.map(t=>JSON.stringify([t.inputs,t.initial]).replace(/\d+/g,"#"))).size,3);
  }
  for(const arm of ["filo","pi"]) {
    const rows=bank[arm];
    assert.deepEqual(rows.map(r=>r.id),tasks.map(t=>t.id));
    for(const [i,r] of rows.entries()) {
      assert(r.passed && !r.violations && !r.error);
      const t=tasks[i];
      assert.equal(r.answers.length,t.inputs.length);
      assert.deepEqual(r.tools.toSorted(),t.writable?["bash","edit","read","write"]:["find","grep","ls","read"]);
      for(const [j,a] of r.answers.entries()) {
        assert(strict(measure(t,j,a,{[t.writable]:t.target})));
        assert(!strict(measure(t,j,"",t.initial)));
      }
    }
  }
  let negatives=0;
  for(const t of extra) for(const [j,gold] of t.expected.entries()) {
    const reject=answer=>{assert(!strict(measure(t,j,answer)),t.id);negatives++};
    for(const key of Object.keys(gold)) {
      const bad={...gold};delete bad[key];reject(JSON.stringify(bad));
      reject(JSON.stringify({...gold,[key]:gold[key]===null?"":null}));
    }
    reject(JSON.stringify({...gold,unexpected:1}));
    reject("prefix "+JSON.stringify(gold));
    if(j) reject(JSON.stringify(t.expected[j-1]));
  }
  return {templates:families.size,variants:extra.length,newSteps:extra.flatMap(t=>t.inputs).length,negatives};
}
if(process.argv[2] && import.meta.url.endsWith("/check_extra.mjs") && process.argv[1].endsWith("/check_extra.mjs")){
  const bank=Object.fromEntries(["filo","pi"].map(k=>[k,JSON.parse(readFileSync(join(process.argv[2],"bank-"+k+".json"))).runs]));
  console.log(JSON.stringify(verifyExtra(bank)));
}
