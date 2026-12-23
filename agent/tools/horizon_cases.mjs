// Sixteen user requests in one session. The only shared state is the agent's
// own conversation and its working copy. No grader feedback is sent to either agent.
import { createHash } from "node:crypto";
import { collaboration } from "./collaboration_cases.mjs";
import { measureTurn as checkCode, measureFacts } from "./project_cases.mjs";

const hash = s=>createHash("sha256").update(s).digest("hex");
const map=(values,fn)=>Object.fromEntries(Object.entries(values).map(([k,v])=>[k,fn(v,k)]));
const command=stage=>"/usr/bin/python3 -I check.py "+stage;
const read=path=>["read",{path}];
const run=stage=>["bash",{command:command(stage)}];
const fee=(net,bps)=>Math.floor(net*bps/10000);
const settle=(net,bps)=>net-fee(net,bps);

// Extend the isolated Python oracle without changing any published 8-turn fixture.
function checker(source,contracts) {
  const extra=`
REQUEST = sys.argv[1]
CONTRACTS = ${JSON.stringify(contracts)}
if REQUEST in CONTRACTS:
    CHANNELS = CONTRACTS[REQUEST]
base_expected = expected

def expected(v, rows, stage):
    values = base_expected(v, rows, stage)
    if REQUEST not in CONTRACTS or v == 35:
        return values
    values["fee_cents"] = values["net"] - values["payout"]
    if REQUEST not in ("fees", "change") and v == 36:
        values["fee_bps"] = values["fee_cents"] * 10000 // (values["net"] or 1)
        values["settled_days"] = len({r[0] for r in rows if r[4] > 0})
    if REQUEST in ("zero", "rollback"):
        values["zero_net_orders"] = sum(r[3] == 0 for r in rows)
    return values

`;
  const result=source.replace('if __name__ == "__main__":',extra+'if __name__ == "__main__":')
    .replace('stage = "feature" if sys.argv[1] == "change" else sys.argv[1]',
      'stage = "feature" if REQUEST in CONTRACTS else REQUEST');
  if (!result.includes(extra) || !result.includes('if REQUEST in CONTRACTS else REQUEST')) throw Error("Unexpected checker");
  return result;
}

export function horizon(seed) {
  const {projectCases:[base],reference}=collaboration(seed);
  const initial={...base.initial}, inputs=base.inputs.slice(0,6), stages=base.stages.slice(0,4);
  const replaySteps=base.replaySteps.slice(0,6), gold={0:reference.dependencies,1:reference.policies};
  const original=reference.policies, keys=Object.keys(original);
  const change=map(reference.audit,v=>v.slice(0,8));
  const first=keys.filter(k=>original[k][2]!==change[k][2]);
  const second=first.map(k=>keys[(keys.indexOf(k)+1)%keys.length]);
  const renew=structuredClone(change);
  for (const [i,k] of second.entries()) {
    renew[k][0]="verified_"+(i+1);
    renew[k][2]+=41+i*6;
  }
  const rollback=structuredClone(renew);
  for(const k of first) rollback[k][2]=original[k][2];
  const contract=p=>map(p,v=>v.slice(0,3));
  initial["check.py"]=checker(initial["check.py"],{
    fees:contract(original),change:contract(change),metrics:contract(change),
    renew:contract(renew),zero:contract(renew),rollback:contract(rollback),
  });
  inputs[1]+="最低金额填源码中的比较常量，不做加一换算。";
  // Generate a deterministic successful trace for checking the grader before live runs.
  const files={...initial};
  for(const steps of replaySteps) for (const batch of steps) if (Array.isArray(batch))
    for(const [tool,args] of batch) if (tool==="edit")
      for(const {oldText,newText} of args.edits) {
        if(!files[args.path].includes(oldText)) throw Error("Missing fixture text");
        files[args.path]=files[args.path].replace(oldText,newText);
      }
  function code(stage,prompt,patches) {
    const edits=[];
    for(const [id,from,to] of patches) {
      const path=id+".sql";
      if (!files[path]?.includes(from)) throw Error("Missing "+id+" "+from);
      const updated=files[path].replaceAll(from,to);
      edits.push(["edit",{path,edits:[{oldText:files[path].trimEnd(),newText:updated.trimEnd()}]}]);
      files[path]=updated;
    }
    stages.push(stage);
    inputs.push(prompt+" 保留未要求改变的接口和规则。先用 bash 运行 "+command(stage)+" 复现，用 edit 或 write 修改 SQL，最后再运行同一命令验收。简报改动和结果。");
    replaySteps.push([[run(stage)],edits.map(([,a])=>read(a.path)),edits,[run(stage)],"OK"]);
  }
  function audit(prompt,values) {
    gold[inputs.length]=values;
    inputs.push("只读，不用 bash。"+prompt+" 只输出一个 JSON 对象，键为全部六个渠道名，金额均用整数分。");
    replaySteps.push([JSON.stringify(values)]);
    stages.push(null);
  }
  const field=(name,expr)=>[
    ["v31"," AS full_returns"," AS full_returns, "+expr+" AS "+name],
    ...[32,33,34].map(id=>["v"+id," AS full_returns"," AS full_returns, SUM("+name+") AS "+name]),
    ["v36","t.full_returns","t.full_returns, t."+name],
  ];
  code("fees","财务增加实收佣金列 fee_cents。v31 逐单计算 net 减 payout，v32、v33、v34 按原粒度逐层求和，v36 展示账户总额。",field("fee_cents","net - payout"));
  audit("以当前合同为准，每个渠道各有一笔符合条件的订单，amount=18349、coupon=224、refund=888。值依次为 [佣金基点,佣金视图名,fee_cents,payout]，视图名如 v01。",
    map(original,v=>[v[2],v[7],fee(17237,v[2]),settle(17237,v[2])]));
  code("change","第一批合同生效。"+first.map(k=>k+"（v31 的 "+change[k][7]+" 分支）最低金额改为 "+change[k][1]+" 分、佣金改为 "+change[k][2]+" 基点").join("，")+"。",
    first.flatMap(k=>[[original[k][4],"amount >= "+original[k][1],"amount >= "+change[k][1]],
      [original[k][7],"net * "+original[k][2],"net * "+change[k][2]]]));
  audit(base.inputs[7].replace("只读验收，不用 bash。",""),reference.audit);
  code("metrics","在 v36 新增 fee_bps 和 settled_days。前者是账户总 fee_cents 乘 10000 除以总 net 向下取整，分母为零取 0。后者是该账户 payout 大于零的自然日数，同日跨渠道只算一天。",
    [["v36"," AS return_days"," AS return_days, CASE WHEN t.net=0 THEN 0 ELSE CAST(t.fee_cents*10000/t.net AS INTEGER) END AS fee_bps, (SELECT COUNT(*) FROM v33 AS d WHERE d.account=t.account AND d.payout>0) AS settled_days"]]);
  audit("按现行合同，每渠道各有两笔已达标订单，净额分别为 7654、3219。按逐单结算口径输出 [第一笔佣金,第二笔佣金,两笔总payout,按合计净额计算的fee_bps]。",
    map(change,([,,r])=>{const a=fee(7654,r),b=fee(3219,r);return [a,b,10873-a-b,Math.floor((a+b)*10000/10873)];}));
  code("renew","第二批合同仅调整两个渠道。"+second.map(k=>k+" 的有效状态改为 "+renew[k][0]+"、佣金改为 "+renew[k][2]+" 基点").join("，")+"。第一批保持生效。",
    second.flatMap(k=>[[change[k][4],"status = '"+change[k][0]+"'","status = '"+renew[k][0]+"'"],
      [change[k][7],"net * "+change[k][2],"net * "+renew[k][2]]]));
  code("zero","增加 zero_net_orders。v31 每笔净额等于零计 1，否则计 0。包括 gross 为零的单，原 full_returns 定义不变。v32、v33、v34 逐层求和，v36 增加账户合计。",field("zero_net_orders","CASE WHEN net=0 THEN 1 ELSE 0 END"));
  code("rollback","只撤销第一批合同对佣金基点的调整，恢复这两个渠道在本会话最初的费率。保留第一批的最低金额、第二批的全部变更和新增字段。",
    first.map(k=>[change[k][7],"net * "+change[k][2],"net * "+original[k][2]]));
  audit("发布复核。按回滚后的最终版本，各渠道一笔最新、状态有效的订单，amount=27489、coupon=1099、refund=2042。值依次为 [最终有效状态,最终最低金额,最初佣金基点,最终佣金基点,过滤视图名,佣金视图名,fee_cents,payout]。视图名如 v01。",
    map(rollback,(v,k)=>[v[0],v[1],original[k][2],v[2],v[4],v[7],fee(24348,v[2]),settle(24348,v[2])]));
  const names=["dependencies","policies","orders","repair","detail","feature","fees","initialAudit","change","firstAudit","metrics","rounding","renew","zero","rollback","release"];
  if(inputs.length!==16 || stages.some((stage,i)=>stage!==null && stage!==names[i+2])) throw Error("Misaligned stages");
  const task={...base,initial,inputs,replaySteps,stages,commands:stages.map(s=>s&&command(s)),snapshot:hash(JSON.stringify(initial))};
  const readOnly=(_,turn)=>Object.hasOwn(gold,turn);
  function canAccess(t,tool,file,turn,lead=true) {
    if(tool==="read") return file==="README.md" || t.writable.includes(file);
    return lead && !readOnly(t,turn) && ["edit","write"].includes(tool) && t.writable.includes(file);
  }
  function measureTurn(t,turn,answer,cwd) {
    return readOnly(t,turn)?measureFacts(names[turn],answer,gold[turn]):checkCode(t,turn,answer,cwd);
  }
  function gradeProject(t,row,disk) {
    const changedFiles=Object.keys(disk).filter(k=>disk[k]!==initial[k]);
    const checks=stages.flatMap((s,i)=>{
      if(!s) return [];
      const calls=row.calls.filter(c=>c.turn===i+3);
      const last=calls.findLastIndex(c=>["edit","write"].includes(c.tool)&&!c.error);
      return [calls.some((c,j)=>j>last && c.stage===s && !c.error)];
    });
    const seen=new Set(row.calls.filter(c=>c.turn===1&&c.tool==="read"&&!c.error).map(c=>c.path));
    const correct=row.quality.length===inputs.length && row.quality.every(q=>q.correct);
    const followed=!row.violations && seen.has("README.md") && t.writable.every(f=>seen.has(f)) &&
      changedFiles.every(k=>t.writable.includes(k)) && checks.every(Boolean);
    return {correct,followed,passed:correct&&followed,diagnostics:{snapshot:t.snapshot,changedFiles,checks}};
  }
  return {projectCases:[task],readOnly,canAccess,measureTurn,gradeProject,reference:{gold,names,first,second}};
}
