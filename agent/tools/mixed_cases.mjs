// Synthetic, deterministic fixtures. Only inputs and files are shown to the agents.
// The local replay checks the path and rubric. Live runs never call task.replay.
import { isDeepStrictEqual } from "node:util";

const read = path => ["read", { path }];
const noShell = "本题禁用 bash，不要创建文件。";
const jsonOnly = "只回复单个 JSON 对象，不要解释或加代码围栏。";
const task = (v, name, category, title, prompts, answers, initial = {}, extra = {}) => ({
  id: name + v, name, category, title, variant: v, initial, expected: answers,
  inputs: prompts.map((x, i) => (i ? "" : noShell) + x + (extra.free ? "" : jsonOnly)),
  replay({ turn, results }) {
    const actions = this.actions?.[turn] ?? (turn ? [] : Object.keys(initial).map(read));
    return results.length < actions.length ? [actions[results.length]]
      : this.reference ?? JSON.stringify(answers[turn]);
  },
  ...extra,
});

function textCases(v) {
  const b = v === 2;
  const [lead, when, n, gate] = b ? ["周平","06-27",18,"抽检完成"] : ["林安","05-16",24,"回归通过"];
  const sources = {
    "guide.txt": "T1 正式条款自 2026-03-01 起适用。普通单交付后 7 个自然日可退，定制单不支持无理由退货。运费按签约方案。\nT2 客服建议将所有申请改为 15 日，目前未批准。",
    "update.txt": "U1 2026-05-01 生效的正式修订仅覆盖普通单。会员普通单期限为 "+(b?12:14)+" 个自然日，非会员维持原规则。\nU2 本次不调整定制单，未列运费数字。",
    "chat.txt": "C1 群聊推测，普通单可能统一改成 20 天，运费似乎是八元。"
  };
  const date=b?"7月23日":"6月18日", slot=b?"09:15-09:45":"21:10-21:40", service=b?"账单下载":"订单导出";
  const required=["【维护通知】",date,slot,service,"暂停","查询不受影响","自动补发"];
  const items = ["已撤回，今早又被催办","安排工程师，尚未解决","客户书面确认已修复","昨天已关闭，今天重新打开",
    "提交了修复方案，尚未验证","客户撤回，保留原档","问题已解决并由客户确认","未指派，等待分配"];
  const labels=["撤回","处理中","完成","处理中","处理中","撤回","完成","处理中"];
  const order=b?[5,3,4,2,7,0,1,6]:[1,5,2,7,4,3,6,0];
  return [
    task(v,"minutes","text","会议纪要提取",
      ["提取最终确认的试点。会议初稿定吴桐负责、05-09 起覆盖 40 家。会上确认由"+lead+"接手，范围缩至"+n+
       "家。财务建议改成 60 家，尚未批准。散会后双方签字改为"+when+"上线，前提为"+gate+
       "。未明确结束日期。键为 owner（姓名）、start（MM-DD）、count（整数）、gate（前提原文）、end（无则 null）。"],
      [{owner:lead,start:when,count:n,gate,end:null}]),
    task(v,"policy","text","多文档证据与未知项",
      ["用 read 读取 guide.txt、update.txt、chat.txt。截至 2026-06-01，仅按已生效的正式条款回答。"+
       "键为 memberDays 和 otherDays（会员和非会员普通单天数，整数）、custom（定制单是否允许无理由退货，布尔）、shipping（统一运费元数，资料无法确定用 null）、evidence（支持答案的正式条款编号数组，按编号升序）。"],
      [{memberDays:b?12:14,otherDays:7,custom:false,shipping:null,evidence:["T1","U1","U2"]}],sources),
    task(v,"notice","text","中文通知撰写",
      ["把信息写成面向客户的单行中文维护通知，最多 85 个字符（含标点）。只给正文，以【维护通知】开头。"+
       "最终安排为"+date+" "+slot+" 暂停"+service+"，查询不受影响，积压文件恢复后自动补发。"+
       "日期、时间段、功能名按原文，必须出现“暂停”“查询不受影响”“自动补发”。旧稿写“全天停服，请手动重试”，已作废。不要出现“全天”“停服”“重试”或内部工单号 EX-925。"],
      [required],{}, {free:true,required,reference:"【维护通知】"+date+" "+slot+" 暂停"+service+"，查询不受影响，恢复后积压文件将自动补发。"}),
    task(v,"tickets","text","工单分类",
      ["以 ID 为键，把工单分为撤回、处理中、完成。撤回后催办仍算撤回，只有客户确认解决且未重开才算完成，其余算处理中。\n"+
       order.map((i,j)=>"T"+(j+1)+" "+items[i]).join("\n")],
      [Object.fromEntries(order.map((i,j)=>["T"+(j+1),labels[i]]))])
  ];
}

function dataCases(v) {
  const rows = [];
  for (let i=1;i<=18;i++) {
    const net=197*i+v*139, zone="ABC"[(i+v)%3];
    const row=[i,1,zone,"paid",net,i%4===0?net+30:i*11];
    rows.push(row);
    if (i%3===0) rows.unshift([i,2,zone,i%6===0?"void":"paid",net+77,23]);
  }
  const current=new Map();
  for (const r of rows) if ((current.get(r[0])?.[1]??0)<r[1]) current.set(r[0],r);
  const totals={A:0,B:0,C:0,count:0};
  for (const [, ,zone,status,amount,refund] of current.values()) if (status==="paid") {
    totals[zone]+=Math.max(0,amount-refund); totals.count++;
  }
  const rates = {K:v===1?175:229,H:315+v*2,M:97+v*10};
  const invoices=Array.from({length:12},(_,i)=>["R"+(i+1),"KHM"[(i+v)%3],1439*(i+1)+v*511]);
  const fees={K:0,H:0,M:0,payout:0};
  for (const [,client,cents] of invoices) {
    const fee=Math.floor(cents*rates[client]/10000);
    fees[client]+=fee; fees.payout+=cents-fee;
  }
  const plans=Array.from({length:11},(_,i)=>["L"+String(i+1).padStart(2,"0"),(i*3+v)%7+1,(i*11+7*v)%31+6]);
  let picks=[];
  for (let i=0;i<plans.length;i++) for (let j=i+1;j<plans.length;j++) for (let k=j+1;k<plans.length;k++) {
    const set=[plans[i],plans[j],plans[k]];
    const ids=set.map(x=>x[0]), hours=set.reduce((t,x)=>t+x[1],0), score=set.reduce((t,x)=>t+x[2],0);
    if (hours<=10 && !(ids.includes("L03") && ids.includes("L10")) && i<4) picks.push({ids,hours,score});
  }
  picks.sort((a,b)=>b.score-a.score || a.hours-b.hours || a.ids.join().localeCompare(b.ids.join()));
  return [
    task(v,"ledger","data","去重与退款核算",
      ["用 read 读 ledger.csv。每个 id 只保留 rev 最大的一行，之后仅统计 paid。逐行净额为 amount 减 refund，最低 0。"+
       "返回 A、B、C 各区净额总分数（整数），再给 count 表示保留的 paid 笔数，含零净额。键恰为 A、B、C、count。"],
      [totals],{"ledger.csv":"id,rev,zone,status,amount,refund\n"+rows.join("\n")}),
    task(v,"rates","data","跨文件逐笔取整",
      ["调用 read 读取 rates.json 和 bills.csv。费率按基点计，逐笔手续费为 cents × 对应费率 ÷ 10000 向下取整。"+
       "键 K、H、M 各给对应渠道合计手续费，payout 给所有渠道扣费后总到账。所有数值单位为分，使用整数。"],
      [fees],{"rates.json":JSON.stringify(rates),"bills.csv":"ref,channel,cents\n"+invoices.join("\n")}),
    task(v,"plan","logic","带约束的排程",
      ["从下表恰选三项，工时合计不超过 10，L01 至 L04 至少一项，L03 与 L10 不能同时选。优先总分最高，再取总工时最低，再按升序 ID 数组字典序最小。"+
       "键 ids 为升序 ID 数组，hours、score 分别为总工时、总分整数。\nID,工时,分数\n"+plans.join("\n")],
      [picks[0]])
  ];
}

function continuityCases(v) {
  const records=Array.from({length:230},(_,i)=>["P"+String(i+1).padStart(3,"0"),"青蓝白"[(i+v)%3],
    17+((i+7)*47+v*113)%883,"批次"+(i+1)+"，记录已复核"]);
  const ids=(v===1?[4,88,173,215]:[17,79,133,227]).map(i=>records[i-1][0]);
  const stock=Object.fromEntries(records.map(([id,,n])=>[id,n]));
  const take=()=>Object.fromEntries(ids.map(id=>[id,stock[id]]));
  const initial=take(), [a,b,c,d]=ids;
  stock[a]+=17;stock[b]=13;stock[c]-=9;
  const after=take();
  stock[a]=initial[a];stock[d]=stock[b]+initial[c];stock[b]=55;
  const fixed=take();
  const final={original:initial[b],current:fixed[c],sum:Object.values(fixed).reduce((x,y)=>x+y,0),changed:[b,c,d]};
  const ref="S"+(193+v);
  const old="export const accept = (item) => item.count > "+(v+2)+" && item.enabled;\n"+
    "export const display = (item) => item.label || 'N/A';\n"+
    "export const legacy = (item) => item.count > "+(v+2)+" && item.enabled;\n";
  const next=old.replace("count > ","count >= ").replace("label ||","label ??");
  return [
    task(v,"stock","memory","长表查找、修订与回滚",[
      "只用 read 读取 stock.csv 一次。记下 "+ids.join("、")+" 的初始库存 qty。以这四个 ID 为键，值为整数库存。后续更改只在会话里推算，不改文件。",
      "沿用初始库存。"+a+" 增加 17，"+b+" 调整为 13，"+c+" 减少 9，其余不变。仍给四个 ID 的当前数量。",
      "只撤销上一步对 "+a+" 的变动。先把 "+d+" 改成上一步 "+b+" 的数量加上 "+c+" 的初始库存，再把 "+b+" 改为 55。保留其余改动，给四个 ID 的当前数量。",
      "给出 original（"+b+" 最初数量）、current（"+c+" 当前数量）、sum（四项当前总和），以及 changed（当前与初始数量不同的 ID 字符串升序数组）。"
    ],[initial,after,fixed,final],{"stock.csv":"id,zone,qty,note\n"+records.join("\n")+"\n"},{singleRead:true}),
    task(v,"backup","recovery","缺文件后恢复",
      ["先用 read 读 active.json。只有读取失败时才改读 fallback.json，取 latest 指向的文件，再读取该文件。返回 source（实际数据文件名）、id 和 value（整数）。"],
      [{source:ref+".json",id:ref,value:827*v+7}],{"fallback.json":JSON.stringify({latest:ref+".json",old:"archive.json"}),
       [ref+".json"]:JSON.stringify({id:ref,value:827*v+7})},
      {fault:"active.json",recovery:true,actions:[[read("active.json"),read("fallback.json"),read(ref+".json")]]}),
    task(v,"patch","code","JavaScript 精确修改",
      ["先用 read 读 rules.js。用 edit 只把 accept 的 > 改为 >=，把 display 的 || 改为 ??。legacy 及其他字节不许变。改完重新 read 核对，只回复 OK。"],
      ["OK"],{"rules.js":old},{writable:"rules.js",free:true,reference:"OK",target:next,
        actions:[[read("rules.js"),["edit",{path:"rules.js",edits:[{oldText:old.trimEnd(),newText:next.trimEnd()}]}],read("rules.js")]]})
  ];
}

export const cases=[1,2].flatMap(v=>[...textCases(v),...dataCases(v),...continuityCases(v)]);
export function measure(task, turn, answer, disk) {
  const expected=task.expected[turn];
  const delivered=!!answer?.trim();
  const verdict=(hits,total,format,extra={})=>({
    delivered, hits:delivered?hits:0, total, format:delivered && format,
    correct:delivered && hits===total, ...extra
  });
  if (task.writable) {
    const ok=disk?.[task.writable]===task.target;
    return verdict(Number(ok),1,answer==="OK",{fileExact:ok});
  }
  if (task.required) {
    const tests=task.required.map(word=>answer?.includes(word));
    tests.push(!/全天|停服|重试|EX-925/.test(answer??""));
    const ok=answer?.startsWith(task.required[0]) && !/[\r\n]/.test(answer) && [...answer].length<=85;
    return verdict(tests.filter(Boolean).length,tests.length,!!ok);
  }
  let parsed, direct=true;
  try { parsed=JSON.parse(answer); }
  catch {
    direct=false;
    try { parsed=JSON.parse(answer.slice(answer.indexOf("{"),answer.lastIndexOf("}")+1)); }
    catch { parsed=null; }
  }
  const shape=parsed && typeof parsed==="object" && !Array.isArray(parsed);
  const missing=Object.keys(expected).filter(key=>!shape||!isDeepStrictEqual(parsed[key],expected[key]));
  const extra=shape?Object.keys(parsed).filter(k=>!Object.hasOwn(expected,k)):[];
  const total=Object.keys(expected).length;
  return verdict(total-missing.length,total,!!(direct && shape && !extra.length),{missing,extra});
}
export function gradeMixed(task,row,disk) {
  const quality=task.inputs.map((_,i)=>measure(task,i,row.answers[i],disk));
  const success=row.calls.filter(c=>!c.error);
  const reads=success.filter(c=>c.tool==="read").map(x=>x.path);
  const readAll=Object.keys(task.initial).every(f=>reads.includes(f));
  const faultAt=row.calls.findIndex(c=>c.tool==="read" && c.error && c.path===task.fault);
  const fallbackAt=row.calls.findIndex(c=>c.tool==="read" && !c.error && c.path==="fallback.json");
  const followOrder=!task.recovery || (faultAt>=0 && faultAt<fallbackAt &&
    fallbackAt<row.calls.findIndex(c=>c.tool==="read" && !c.error && c.path===task.expected[0].source));
  const ops=success.filter(c=>c.path===task.writable).map(c=>c.tool);
  const patchOK=!task.writable || (ops[0]==="read" && ops.includes("edit") && ops.at(-1)==="read");
  const untouched=Object.keys(task.initial).every(k=>k===task.writable || disk[k]===task.initial[k]);
  const followed=!row.violations && readAll && followOrder && patchOK && untouched &&
    (!task.singleRead || reads.length===1);
  const correct=quality.every(x=>x.correct);
  return {quality,correct,followed,passed:correct&&followed&&quality.every(x=>x.format)};
}

