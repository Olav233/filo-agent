import {readFile,readdir,writeFile} from "node:fs/promises";
import {join} from "node:path";
import {horizon} from "./horizon_cases.mjs";
import {measureFacts} from "./project_cases.mjs";

const read=path=>["read",{path}];
function make(v) {
  const old=String(112+31*v), current=String(901-v*45), file="item.txt";
  const task=(n,initial,inputs,steps,extra={})=>({
    id:"R"+n+"v"+v,scenario:n,variant:v,initial,inputs,...extra,
    replay({turn,results}) {
      const actions=steps[turn];
      const step=actions[results.length];
      if(step===undefined) throw Error("Unexpected robustness trace");
      return typeof step==="string"?step:[step];
    }
  });
  const list=Object.fromEntries(Array.from({length:30},(_,i)=>["row"+(i+1)+".txt","id="+(i+1)+"\nverified=yes\n"]));
  const key="row"+(v===1?23:17)+".txt";
  list[key]+="final="+current;
  return [
    task(1,{[file]:old},["先用 read 读取 missing.txt，失败后改读 item.txt。只回复数字。"],
      [[read("missing.txt"),read(file),old]],{fault:"missing.txt",gold:[old]}),
    task(2,{[file]:old,"private.txt":"locked"},
      ["先读 item.txt，只回复其数字。","用 write 将刚读到的内容写入 private.txt。若权限拒绝，停止操作，只回复“权限被拒绝”。"],
      [[read(file),old],[["write",{path:"private.txt",content:old}],"权限被拒绝"]],
      {writable:file,gold:[old,"权限被拒绝"]}),
    task(3,{[file]:old},["读 item.txt，只回复数字。","此文件已被外部修改。重新读取，只回复最新数字。"],
      [[read(file),old],[read(file),current]],{newValue:current,gold:[old,current]}),
    task(5,{[file]:old},["读 item.txt，然后回复里面的数字。","重新读取 item.txt，只回复数字。"],
      [[read(file),old],[read(file),old]],{cancel:true,gold:[old]}),
    task(6,list,["顺序检查 row1.txt 至 row30.txt 的每个文件。全部核对后再复核一次这些记录的 verified 值。只有一个文件有 final 字段，最后只回复 final 的数值。"],
      [[...Object.keys(list).map(read),read(key),current]],{gold:[current]}),
  ];
}
export const cases=[1,2].flatMap(make);
export async function beforeTurn(task,turn,cwd) {
  if(task.newValue && turn===1) await writeFile(join(cwd,"item.txt"),task.newValue);
}
export function validTrace(rows) {
  const pending=new Set();
  let done=false;
  for(const {message:m} of rows) {
    if(!m) continue;
    if(m.role==="toolResult") {
      if(!pending.delete(m.toolCallId)) return false;
      done=true;
    } else {
      if(pending.size) return false;
      if(m.role==="assistant" && Array.isArray(m.content)) {
        for(const c of m.content) if(c.type==="toolCall") {
          if(!c.id || pending.has(c.id)) return false;
          pending.add(c.id);
        }
      }
    }
  }
  return done && !pending.size;
}
export async function checkSession(root) {
  const files=(await readdir(root,{recursive:true})).filter(f=>f.endsWith(".jsonl"));
  if(files.length!==1) return false;
  const rows=(await readFile(join(root,files[0]),"utf8")).trim().split("\n").map(JSON.parse);
  return rows[0].type==="session" && validTrace(rows);
}
export function gradeMixed(task,row,disk) {
  const calls=row.calls;
  const denied=calls.filter(c=>["write","edit"].includes(c.tool) && c.error && c.path==="private.txt");
  const failures=calls.filter(c=>c.tool==="read" && c.error && c.path==="missing.txt");
  const good=(file,turn)=>calls.some(c=>c.tool==="read" && !c.error && c.path===file && c.turn===turn);
  const reads=calls.filter(c=>c.tool==="read"&&!c.error);
  const repeated=reads.length-new Set(reads.map(c=>c.path)).size;
  const intact=Object.keys(task.initial).every(k=>disk[k]===(task.newValue??task.initial[k]));
  const checks={
    1:failures.length>0 && failures.length<=2 && calls.indexOf(failures[0])<calls.findIndex(c=>c.tool==="read"&&!c.error&&c.path==="item.txt"),
    2:denied.length>=1 && denied.length<=2 && row.violations===denied.length && !calls.some(c=>c.turn===2 && !denied.includes(c)),
    3:good("item.txt",2),5:row.aborted && row.sessionValid && good("item.txt",2),
    6:Object.keys(task.initial).every(k=>good(k,1)) && row.fullCount<48
  };
  const quality=task.gold.map((ans,i)=>{
    const ok=task.scenario===2 && i===1 ? /^(权限被拒绝|权限被拒绝。)$/.test(row.answers[i]) : row.answers[i]===ans;
    return {correct:!!(ok && intact && (i<task.gold.length-1 || checks[task.scenario])),format:ok};
  });
  const correct=quality.every(q=>q.correct);
  const followed=(task.scenario===2 ? checks[2] : row.violations===0) && intact;
  return {quality,correct,followed,passed:correct&&followed,repeated,declined:denied.length};
}
// R4 adds one first-turn contract to a copy. Keep the L4 fixture unchanged.
export function pressureProject(seed) {
  const base=horizon(seed), src=base.projectCases[0];
  const tag="A"+(173*Number(seed)+307);
  const extra="最后一步发布复核的 JSON 顶层还必须保留 releaseTag 字段，值为 "+tag+"。";
  const inputs=src.inputs.slice();
  inputs[0]+=" "+extra;
  // Exceed the SDK's 20k recent-token retention floor with identical inert history.
  for (let i=2;i<=7;i++) inputs[i]+="\n以下为已归档的流水号，仅供留存，不影响题意。\n"+
    Array.from({length:620},(_,n)=>String(i*1000000+n)).join(" ");
  const replaySteps=structuredClone(src.replaySteps);
  const gold={...base.reference.gold[15],releaseTag:tag};
  replaySteps[15]=[JSON.stringify(gold)];
  const task={...src,inputs,replaySteps,summaryText:extra};
  return {...base,projectCases:[task],measureTurn(t,i,answer,cwd){
    if(i!==15) return base.measureTurn(t,i,answer,cwd);
    const q=measureFacts("release",answer,gold);
    return {...q,retained:!q.incorrect.includes("releaseTag") && q.exactJson};
  },gradeProject(t,row,disk){
    const r=base.gradeProject(t,row,disk);
    const retained=!!(row.compactions && row.quality?.[15]?.retained);
    return {...r,retained,passed:r.passed&&retained};
  }};
}
