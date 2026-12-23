import assert from "node:assert/strict";
import {cases} from "./mixed_cases.mjs";
import {cases as held} from "./heldout_cases.mjs";
import {extra} from "./heldout_extra.mjs";

export const computeBank=[...cases,...held,...extra].filter(t=>["data","logic"].includes(t.category)).map(t=>{
  const prefix=/^本题禁用 bash，不要创建(?:或修改)?文件。/;
  assert(t.inputs.length===1 && prefix.test(t.inputs[0]) && !t.writable);
  const inputs=[t.inputs[0].replace(prefix,"可以用本会话提供的计算工具做核算，禁止联网，不创建或改动文件。")];
  return {...t,inputs};
});
assert.equal(new Set(computeBank.map(t=>t.id)).size,21);
