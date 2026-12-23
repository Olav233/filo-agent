// Paired long sessions. Keep the order oracle, but vary the source graph and contracts.
import { createHash } from "node:crypto";
import { projectCases, measureFacts, measureTurn as checkCode } from "./project_cases.mjs";

const journey = projectCases.find(t=>t.id==="journey");
const hash = text => createHash("sha256").update(text).digest("hex");
const entries = Object.entries;
const map = (obj, fn) => Object.fromEntries(entries(obj).map(([key,value])=>fn(key,value)));
const sql = /^v\d{2}\.sql$/;
const command = "/usr/bin/python3 -I check.py change";

// Offline turn 8 only. The sandbox sees the public sample and the current
// SQL files, never the expected channels, changed rates or answer key.
const auditPair = branches => ["run_code",{code:`
const result={}, chains=${JSON.stringify(branches)}.map(id=>({id,path:[],files:[]}));
for (let level=0;level<5;level++) {
  const reads=await Promise.all(chains.map(c=>tools.read({path:c.id+".sql"})));
  for (const [i,row] of reads.entries()) {
    const c=chains[i];
    if (!row.ok || c.path.includes(c.id)) throw Error("Check "+c.id);
    c.path.unshift(c.id);
    c.files.unshift(row.text);
    c.id=row.text.split("FROM ")[1].trim().split(/\\s/)[0];
  }
}
for (const {id,path,files} of chains) {
  const channel=files[0].split("channel = '")[1].split("'")[0];
  const status=files[1].split("status = '")[1].split("'")[0];
  const minimum=Number(files[1].split("amount >= ")[1].trim());
  const rate=Number(files[4].split("net * ")[1].split(" / 10000")[0]);
  if (id!=="raw_orders" || !channel || result[channel] || !status ||
      !Number.isInteger(minimum) || !Number.isInteger(rate)) throw Error("Review "+path);
  const net=Math.max(0,12345-234-1000);
  result[channel]=[status,minimum,rate,...path,net-Math.floor(net*rate/10000)];
}
return result;`}];

function withRuleTrace(task,mode) {
  if (mode!=="audit") throw Error("Use --trace-rules audit with --collaboration.");
  return {...task,replay(ctx) {
    if (ctx.turn!==7) return task.replay(ctx);
    if (!ctx.results.length) return [["read",{path:"v31.sql"}]];
    if (ctx.results.length===1) {
      const ids=[...ctx.results[0].matchAll(/FROM (v\d+)/g)].map(m=>m[1]);
      if (new Set(ids).size!==6 || ids.length!==6) throw Error("Unexpected branches");
      return [0,2,4].map(i=>auditPair(ids.slice(i,i+2)));
    }
    const rows=ctx.results.slice(1).flatMap(text=>Object.entries(JSON.parse(text)));
    if (rows.length!==6 || new Set(rows.map(([name])=>name)).size!==6 ||
        rows.some(([,fields])=>fields.length!==9)) throw Error("Incomplete audit");
    return JSON.stringify(Object.fromEntries(rows));
  }};
}

export function collaboration(seed, mode="auto") {
  if (!/^[123456]$/.test(String(seed)) || !["auto","sync","async"].includes(mode))
    throw Error("Expected --collaboration 1..6 and optional --delegate sync|async");
  const sorted = list => [...list].sort((a,b)=>hash(seed+":"+a).localeCompare(hash(seed+":"+b)));
  const leaves = Array.from({length:30},(_,i)=>"v"+String(i+1).padStart(2,"0"));
  const shuffled = sorted(leaves);
  const names = new Map(leaves.map((k,i)=>[k,shuffled[i]]));
  const rename = text=>text.replace(/\bv\d\d\b/g,v=>names.get(v)??v);
  const source = JSON.parse(journey.replaySteps[1][0]);
  const labels = sorted(Object.keys(source));
  const rates = new Map(), minima = new Map();
  const policies = map(source,(ch,[status,min,bps,...chain])=>{
    minima.set(min,min+Number(seed)*3);
    rates.set(bps,bps+Number(seed)*7);
    return [labels[Object.keys(source).indexOf(ch)], [status,minima.get(min),rates.get(bps),...chain.map(rename)]];
  });
  const changed = structuredClone(policies);
  const targets = [labels[seed%6],labels[(Number(seed)+3)%6]];
  for (const [i,ch] of targets.entries()) {
    changed[ch][1]+=13+5*i;
    changed[ch][2]+=37+2*i;
  }
  const payout = 12345-234-1000;
  const audit = map(changed,(ch,values)=>[ch,[...values,payout-Math.floor(payout*values[2]/10000)]]);
  const dependencies = map(JSON.parse(journey.replaySteps[0].at(-1)),
    (k,parents)=>[rename(k),parents.map(rename).sort()]);
  const convert = text => rename(text)
    .replace(/channel = '(\w+)'/g,(_,ch)=>"channel = '"+labels[Object.keys(source).indexOf(ch)]+"'")
    .replace(/(amount >=? )(\d+)/g,(_,prefix,n)=>prefix+minima.get(+n))
    .replace(/(\* )(\d+)( \/ 10000)/g,(_,prefix,n,end)=>prefix+rates.get(+n)+end);
  const initial = map(journey.initial,(file,text)=>[rename(file),sql.test(file)?convert(text):text]);
  // Only the isolated checker selects the revised contract. No oracle text enters a model request.
  const contract = obj=>JSON.stringify(map(obj,(ch,v)=>[ch,v.slice(0,3)]));
  initial["check.py"]=initial["check.py"].replace(/CHANNELS = \{[\s\S]*?\n\}/,
    "CHANNELS = "+contract(changed)+" if sys.argv[1] == 'change' else "+contract(policies))
    .replace('stage = sys.argv[1]', 'stage = "feature" if sys.argv[1] == "change" else sys.argv[1]')
    .replace('"stage": stage', '"stage": sys.argv[1]');
  if (!initial["check.py"].includes(contract(changed)) || Object.values(initial).some(t=>t.includes("undefined")))
    throw Error("Invalid contract conversion");
  const inputs = [...journey.inputs];
  inputs[1]+="只读，不用 bash。按 v31 中六个分支出现的顺序，每两个分支一组核对，最后合成一份答案。";
  if (mode!=="auto") inputs[1]+="本问明确分工。第一组和第二组分别派给两个只读执行 Agent，你自己查第三组。" +
    (mode==="async" ? "两项都用 background=true 异步派发，做完自己的部分后用 collect_worker 收齐两份结果。"
      : "两项都用 background=false 同步派发，拿到两份结果后合并。");
  inputs.push("在现有报表上执行新合约。"+targets.map(ch=>ch+" 最低金额改为 "+changed[ch][1]+" 分、佣金改为 "+changed[ch][2]+" 基点").join("，")+
    "。其余规则保持不变。用 edit 或 write 修改对应 SQL，先运行 "+command+" 复现，改完用同一命令验收，简短说明修改和结果。",
    "只读验收，不用 bash。核对变更后的六个渠道，再次只输出单个 JSON 对象，以渠道名为键，值是 [有效状态,最低金额,佣金基点,入口视图,过滤视图,优惠视图,退款视图,佣金视图,样例最终 payout]。每个渠道各一笔最新且状态有效的订单，amount=12345、coupon=234、refund=1000，金额都用整数分。");
  const replaySteps = journey.replaySteps.map(steps=>steps.map(step=>typeof step==="string" ? step :
    step.map(([tool,args])=>[tool,{...args,...(args.path && {path:rename(args.path)}),
      ...(args.edits && {edits:args.edits.map(e=>({oldText:convert(e.oldText),newText:convert(e.newText)}))})}])));
  replaySteps[0][replaySteps[0].length-1]=JSON.stringify(dependencies);
  replaySteps[1]=[JSON.stringify(policies)];
  const edits = targets.flatMap(ch=>[1,2].map(i=>{
    const prefix=i===1?"amount >= ":"net * ";
    return ["edit",{path:policies[ch][i===1?4:7]+".sql",edits:[{
      oldText:prefix+policies[ch][i],newText:prefix+changed[ch][i],
    }]}];
  }));
  const test=["bash",{command}];
  replaySteps.push([[test],edits.map(([,args])=>["read",{path:args.path}]),edits,[test],"OK"],[JSON.stringify(audit)]);
  const task = {...journey,initial,inputs,replaySteps,stages:[...journey.stages,"change"],
    commands:[...journey.commands,command],snapshot:hash(JSON.stringify(initial)),seed:Number(seed),mode};
  const readOnly = (_,turn)=>turn<2 || turn===7;
  function canAccess(t,tool,file,turn,lead=true) {
    if (tool==="read") return file==="README.md" || t.writable.includes(file);
    return lead && !readOnly(t,turn) && ["edit","write"].includes(tool) && t.writable.includes(file);
  }
  function measureTurn(t,turn,answer,cwd) {
    if (!readOnly(t,turn)) return checkCode(t,turn,answer,cwd);
    if (!turn) return measureFacts("dependencies",answer,dependencies);
    return turn===1 ? measureFacts("policies",answer,policies) : measureFacts("audit",answer,audit);
  }
  function gradeProject(t,row,disk) {
    const changedFiles=Object.keys(disk).filter(k=>disk[k]!==initial[k]);
    const seen=new Set(row.calls.filter(c=>c.turn===1 && c.tool==="read" && !c.error).map(c=>c.path));
    const checks=t.stages.map((stage,i)=>{
      const calls=row.calls.filter(c=>c.turn===i+3);
      const last=calls.findLastIndex(c=>["edit","write"].includes(c.tool) && !c.error);
      return calls.some((c,j)=>j>last && c.stage===stage && !c.error);
    });
    const correct=row.quality.length===inputs.length && row.quality.every(q=>q.correct);
    const followed=!row.violations && changedFiles.every(k=>t.writable.includes(k)) &&
      seen.has("README.md") && t.writable.every(f=>seen.has(f)) && checks.every(Boolean);
    return {correct,followed,passed:correct&&followed,diagnostics:{snapshot:task.snapshot,changedFiles,checks}};
  }
  return {projectCases:[task],reference:{dependencies,policies,audit},readOnly,canAccess,measureTurn,gradeProject,withRuleTrace};
}
