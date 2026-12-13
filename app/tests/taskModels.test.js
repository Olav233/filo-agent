import { expect, test } from "bun:test";
import { selectTaskModel, modelRecovery } from "../src/lib/taskModels.js";
function client(bad=[]) {
  const calls=[];
  return {calls, async send(type,args) {
    calls.push([type,args]);
    if (bad.includes(args.modelId)) throw Error("model unavailable");
    return {id:args.modelId,provider:args.provider};
  },setModelRecovery(plan){this.plan=plan}};
}
test("primary selection, fallback selection and failure never use the incidental engine default",async()=>{
  const c=client(["missing","broken"]);
  await expect(selectTaskModel(c,"","")).rejects.toThrow("请先选择可用模型。");
  expect(c.calls).toHaveLength(0);
  expect((await selectTaskModel(c,"p/good","")).id).toBe("good");
  expect((await selectTaskModel(c,"p/good","p/backup")).id).toBe("good");
  expect((await selectTaskModel(c,"p/missing","p/backup")).id).toBe("backup");
  await expect(selectTaskModel(c,"p/missing","")).rejects.toThrow("未配置兜底");
  await expect(selectTaskModel(c,"p/missing","p/broken")).rejects.toThrow(/missing.*model unavailable.*broken.*model unavailable/);
  const before=c.calls.length;
  await expect(selectTaskModel(c,"p/missing","p/missing")).rejects.toThrow("与首选模型相同");
  expect(c.calls.length-before).toBe(1);
});
test("a provider error gets one continuation; a second failure retains both causes",async()=>{
  const c=client(), events=[];
  await selectTaskModel(c,"p/good","p/backup");
  const handle=modelRecovery(c,c.plan,r=>events.push(r),()=>true);
  const err=errorMessage=>handle({type:"message_end",message:{role:"assistant",stopReason:"error",errorMessage}});
  err("primary offline");expect(handle({type:"agent_settled"})).toBe(true);
  await Bun.sleep(0);
  expect(events[0].model.id).toBe("backup");
  handle({type:"agent_start"});err("backup offline");handle({type:"agent_settled"});
  expect(events.at(-1).modelError).toMatch(/primary offline.*backup offline/);
  expect(c.calls.filter(([op])=>op==="prompt")).toHaveLength(1);
});
test("stop during fallback selection suppresses continuation",async()=>{
  let release;const events=[],c={send:(op)=>{expect(op).toBe("set_model");return new Promise(r=>release=r)}};
  const handle=modelRecovery(c,{primary:"p/first",fallback:"p/second",problem:""},e=>events.push(e),()=>true);
  handle({type:"message_end",message:{role:"assistant",stopReason:"error",errorMessage:"offline"}});
  handle({type:"agent_settled"});handle.cancelPending();release({provider:"p",id:"second"});
  await Bun.sleep(0);expect(events).toEqual([{type:"agent_settled",aborted:true}]);
});
