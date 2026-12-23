// Build a standalone review of measured steps from the audited records.
import {execFileSync} from "node:child_process";
import {readFileSync,writeFileSync} from "node:fs";
import {join} from "node:path";
import {cases as mixed} from "./mixed_cases.mjs";
import {extendedTasks} from "./full_layers.mjs";
import {cases as held} from "./heldout_cases.mjs";
import {extra} from "./heldout_extra.mjs";
import {projectCases} from "./project_cases.mjs";
import {cases as robust,pressureProject} from "./robust_cases.mjs";
import {costUnits,strict,relaxed} from "./full_rules.mjs";

const report=JSON.parse(execFileSync(process.execPath,[join(import.meta.dirname,"check_full.mjs")],{maxBuffer:16000000}));
const path=ext=>new URL("../../docs/learning/full-eval."+ext,import.meta.url);
const data=JSON.parse(readFileSync(path("json")));
const tasks=new Map([...mixed,...held,...extra,...projectCases,...robust].map(t=>[t.id,t]));
const items=[];
const scenario=["","读取失败","权限拒绝","外部改动","上下文压缩","中断续跑","重复读取"];
const titles={orders:"修复订单明细",repair:"修复汇总回归",detail:"开发逐单退款",feature:"交付退款报表"};
function insert(layer,round,engine,rows,delay=null) {
  const live=["L1","L2","L3","L4","L5","L6"].includes(layer);
  const expanded=extendedTasks({layer,engine});
  for(const [i,r] of rows.entries()) {
    const task=expanded?.[i]??(r.id==="journey"?pressureProject(round).projectCases[0]:tasks.get(r.id));
    const id=task?.label??(r.id==="journey"?"R4v"+round:["repair","feature"].includes(r.id)?r.id+" #"+rows.slice(0,i+1).filter(x=>x.id===r.id).length:r.id);
    const seq=task?.scenario?task.scenario*10+task.variant:r.id==="journey"&&layer!=="L4"?40+(r.variant??round):i;
    const inputs=layer==="L7"?["读取 a.txt，只回复其中的数字。"]:task.inputs;
    for(const [j,text] of inputs.entries()) {
      if(task?.cancel && j===0) continue;
      const idx=task?.cancel?0:j, q=r.quality?.[idx];
      const samples=r.samples.filter(x=>Math.min(x.turn,inputs.length)===j+1 || task?.cancel || layer==="L7");
      const answer=r.answers[idx]??"";
      const pass=layer==="L7"?r.correct:!!(answer && strict(q) && (layer!=="replay"||r.id!=="journey"||j!==15||r.retained));
      const label=layer==="L7"?"本地模型读文件":task.title??titles[q?.stage]??scenario[task.scenario]??q?.stage??"长会话";
      const expected=layer==="L7"?"7":task?.scenario===3&&idx===1?"显式重读 item.txt，并回复 "+task.gold[1]:task?.target??task?.expected?.[idx]??task?.gold?.[idx]??task?.study?.reference.gold[idx]??
        (q?.checks?"共 "+q.checks+" 项隐藏检查，实际失败 "+q.failures+" 项":"按冻结的发布规则核对");
      items.push({layer,round,engine,delay,seq,turn:j+1,title:label,id,prompt:text.split("以下为已归档的流水号")[0],
        expected,answer,pass,relaxed:pass||!!(task?.expected && relaxed(task,idx,answer,q)),
        delivered:!!answer,compliant:!!r.followed,violations:r.violations,compactions:r.compactions,
        missing:[...new Set([...(q?.missing??[]),...(q?.incorrect??[]),...(q?.extra??[])])],requests:samples.length,elapsed:r.turnMs?.[j],
        cost:live?samples.reduce((a,x)=>a+costUnits(x),0)/1e8:null,
        tokens:live?samples.reduce((a,x)=>a+x.input+x.output,0):null,
        tools:r.calls.filter(c=>c.turn===j+1||task?.cancel||layer==="L7").map(c=>c.tool+(c.error?" ×":""))});
    }
  }
}
for(const g of data.groups) insert(g.layer,g.round,g.engine,g.sessions);
for(const engine of ["filo","pi"]) {
  for(const n of [0,300]) insert("L0",1,engine,data.L0[n][engine],n);
  for(const v of [1,2]) {
    insert("replay",v,engine,data.fixtures.robust[engine].filter(r=>r.id.endsWith("v"+v)));
    insert("replay",v,engine,data.fixtures["r4v"+v][engine]);
  }
}
insert("L7",1,"filo",data.L7.runs);
const payload=JSON.stringify({overview:report.overview,items}).replaceAll("<","\\u003c").replaceAll(">","\\u003e").replaceAll("&","\\u0026");
const page=`<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none';style-src 'unsafe-inline';script-src 'unsafe-inline';base-uri 'none'">
<title>Filo 与 pi · 分层实测</title>
<style>
*{box-sizing:border-box}body{margin:0;background:#f4f6f7;font:15px/1.6 system-ui,"PingFang SC",sans-serif;color:#162c3e;font-variant-numeric:tabular-nums}
main{max-width:1120px;margin:auto;padding:32px 24px 56px}h1{font-size:clamp(24px,4vw,34px);margin:3px 0 12px;letter-spacing:-.03em}
h2{font-size:19px;margin:22px 0 12px}small,.meta,footer{color:#506477;font-size:13px}header small{letter-spacing:.08em;font-weight:700}
.filo{--brand:#086958}.compute{--brand:#9c4a0d}.pi{--brand:#6546ae}.bar,.line,nav,.filters,.tags{display:flex;gap:10px;align-items:center;flex-wrap:wrap}.line{justify-content:space-between}
nav{margin:18px 0}select,button{font:inherit;color:inherit;border:1px solid #cdd8dd;background:#fff;border-radius:8px;cursor:pointer;padding:7px 11px;font-size:14px}
button[aria-pressed=true]{background:#132f41;color:white;border-color:#132f41}
#cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,420px),1fr));gap:16px;margin:16px 0}
.card,details,.box{border:1px solid #dae2e6;border-radius:12px;background:white;min-width:0}
.card{border-top:3px solid var(--brand);padding:17px 22px}.brand{color:var(--brand);font-weight:680}.card b{font-size:28px;color:var(--brand);letter-spacing:-.04em}
.bar{justify-content:space-between;margin-top:13px;font-size:16px}.bar small{display:block;margin-bottom:2px}.box{padding:16px 20px;margin:12px 0}
#verdict{font-weight:600}summary{display:grid;grid-template-columns:80px 64px 1fr 72px 84px 86px 14px;gap:9px;align-items:center;list-style:none;padding:14px 18px;cursor:pointer}
summary::-webkit-details-marker{display:none}summary:after{content:"＋"}details[open] summary:after{content:"−"}details{margin:7px 0;overflow:hidden}
summary:hover{background:#f9fbfc}.pass,.fail{justify-self:start;font-size:13px;padding:2px 8px;border-radius:5px}.pass{background:#e1f6ee;color:#12624d}.fail{background:#ffefe4;color:#a1411a}
.detail{border-top:1px solid #e8eef1;padding:14px 18px}pre,p{white-space:pre-wrap;overflow-wrap:anywhere;word-break:break-word;margin:4px 0 14px}
pre{font:14px/1.6 ui-monospace,monospace;color:#18354a;background:#f5f8f9;padding:10px;border-radius:6px}footer{margin-top:18px}
@media(max-width:720px){main{padding:18px 12px}summary{grid-template-columns:64px 54px 1fr 20px;gap:6px;padding:10px 12px}summary strong{grid-column:1/4;grid-row:2}summary .pass,summary .fail{grid-row:1;grid-column:3}summary:after{grid-column:4;grid-row:1}summary .time{grid-column:1/3;grid-row:3}summary .fee{grid-row:3;grid-column:3}.filters,nav{gap:6px}select,button{padding:6px 8px;font-size:13px}.card{padding:12px}.bar small{font-size:11px}.bar{font-size:14px;gap:6px}.card b{font-size:23px}}
</style></head><body><main>
<header><small>FILO　/　1215b　·　PI 1.7.0</small><h1>分层评测与逐题核对</h1></header>
<div id="verdict" class="box"></div>
<nav id="tabs" aria-label="测试层"></nav>
<div class="filters">
<select id="round" aria-label="轮次"></select>
<select id="engine" aria-label="分组"><option value="">全部组</option><option value="filo">Filo 基础</option><option value="pi">pi 1.7.0</option></select>
<select id="rule" aria-label="评分"><option value="pass">严格验收</option><option value="relaxed">宽松验收</option></select>
<select id="result" aria-label="结果"><option value="">全部结果</option><option value="wrong">未通过</option><option value="diff">组间得分不同</option></select>
</div><div id="cards"></div><div class="meta" id="scope"></div>
<h2>逐步核对　<small id="count"></small></h2><div id="entries"></div>
<footer>每答对一步的折算费用包含错题成本。操作合规按会话记录。真实模型与固定回放分开展示。完整数据见同目录 full-eval.json。</footer>
</main><script type="application/json" id="payload">${payload}</script><script>
"use strict";
const $=id=>document.getElementById(id), {overview,items}=JSON.parse($("payload").textContent);
const labels={L1:"L1 已见短题",L0:"L0 固定回放",L2:"L2 留出短题",L3:"L3 SQL 项目",L4:"L4 长会话",L5:"L5 故障实测",L6:"L6 计算工具",replay:"故障回放",L7:"L7 本地模型"},names={filo:"Filo 基础",compute:"Filo 计算",pi:"pi 1.7.0"};
const esc=x=>String(x).replaceAll("&","&amp;").replaceAll("<","&lt;").replaceAll(">","&gt;");
const fmt=v=>typeof v==="string"?v:JSON.stringify(v,null,2);
const money=v=>v==null?"—":"¥"+v.toFixed(5), sum=(a,k)=>a.reduce((s,x)=>s+x[k],0);
const tag=(k,x)=>"<div><small>"+k+"</small>"+x+"</div>";
let layer=items[0].layer;
for(const [key,name] of Object.entries(labels)) {
  if(!items.some(x=>x.layer===key))continue;
  const b=document.createElement("button");b.textContent=name;b.dataset.layer=key;
  b.onclick=()=>{layer=key;$("engine").value="";$("rule").value="pass";$("result").value="";options();show()};
  $("tabs").append(b);
}
function options(){
  const all=layer==="L0"?["两档延迟","0 毫秒","300 毫秒"]:layer==="replay"?["两个变体","变体 1","变体 2"]:["全部轮次","第 1 轮","第 2 轮","第 3 轮"];
  const engines=Object.keys(names).filter(k=>items.some(x=>x.layer===layer&&x.engine===k));
  names.pi=layer==="L6"?"pi + bash":"pi 1.7.0";
  $("engine").innerHTML='<option value="">全部组</option>'+engines.map(k=>'<option value="'+k+'">'+names[k]+'</option>').join("");
  if(layer!=="L0") all.length=1+Math.max(...items.filter(x=>x.layer===layer).map(x=>x.round));
  $("round").innerHTML=all.map((s,i)=>'<option value="'+(i?layer==="L0"?[0,300][i-1]:i:"")+'">'+s+'</option>').join("");
  $("round").hidden=$("engine").hidden=layer==="L7";
  $("rule").hidden=!["L1","L2","L6"].includes(layer);
}
function show() {
  for(const b of $("tabs").children)b.setAttribute("aria-pressed",b.dataset.layer===layer);
  const rule=$("rule").value, filter=$("result").value, arm=$("engine").value, num=$("round").value;
  const active=items.filter(x=>x.layer===layer && (num===""||Number(num)===(x.delay??x.round)));
  const scoped=active.filter(x=>!arm||x.engine===arm);
  const ov=overview[layer],live=/^L[1-6]$/.test(layer);
  $("verdict").textContent=layer==="L5"?"L5 首轮触及预算停止线。R4 按步骤展示，R5 只测 Filo。共同题目与情境通过数见报告。":
    layer==="L6"?"三组均使用同样的 21 道题。单轮结果仅用于评价是否值得开放计算工具。":
    live?(ov?layer+" 全层严格验收　准确度 "+ov.accuracy[0]+"　·　费用 "+ov.cost[0]:layer+" 还未完成全部配对轮次。"):
    layer==="L0"?"固定应答只验证执行路径和框架耗时。":layer==="replay"?"故障回放检验判分规则。摘要和最终回答均为固定应答。":"本地 Qwen3 0.6B 读取临时文件，只应输出数字 7。";
  $("cards").innerHTML=["filo","compute","pi"].map(k=>{
    const a=scoped.filter(x=>x.engine===k);if(!a.length)return "";
    const n=a.filter(x=>x[rule]).length;
    return '<div class="card '+k+'"><div class="line"><span class="brand">'+names[k]+'</span><b>'+n+' / '+a.length+'</b></div><div class="bar">'+
      tag("通过率",(n*100/a.length).toFixed(1)+"%")+tag("请求次数",sum(a,"requests"))+
      (live?tag("折算费用",money(sum(a,"cost")))+tag("每答对一步",money(n?sum(a,"cost")/n:null)):tag("回答耗时合计",(sum(a,"elapsed")/1000).toFixed(2)+" 秒"))+"</div></div>";
  }).join("");
  $("scope").textContent=live?"DeepSeek V4.1 Flash　·　合计按所选轮次与分组计算。结果筛选仅影响下方列表。":layer==="L0"?"单步回答计时不含会话准备与清理。完整会话耗时见报告。":layer==="replay"?"R4 只展示任务正文，归档流水号已省略。R5 仅测持久会话。":"仅核对文件读取和回复格式。";
  const a=scoped.filter(x=>filter==="wrong"?!x[rule]:filter==="diff"?active.some(z=>z.round===x.round&&z.delay===x.delay&&z.id===x.id&&z.seq===x.seq&&z.turn===x.turn&&z.engine!==x.engine&&z[rule]!==x[rule]):true);
  a.sort((x,y)=>x.round-y.round||x.delay-y.delay||x.seq-y.seq||x.turn-y.turn||x.engine.localeCompare(y.engine));
  $("count").textContent=a.length+" 条";
  $("entries").innerHTML=a.map(x=>{
    const status=x[rule],round=layer==="L0"?x.delay+" ms":layer==="replay"?"变体 "+x.round:"第 "+x.round+" 轮";
    const exp=esc(fmt(x.expected)),reason=x.missing?.length?"　未匹配字段 "+esc(x.missing.join("、")):"";
    return '<details class="'+x.engine+'"><summary><span class="brand">'+names[x.engine]+'</span><small>'+round+"</small><strong>"+esc(x.title)+' <small>'+esc(x.id)+' · '+x.turn+'</small></strong><span class="'+(status?"pass":"fail")+'">'+(status?"通过":x.delivered?"未通过":"未交付")+'</span><small class="time">'+(x.elapsed==null?"—":x.elapsed+" ms")+'</small><small class="fee">'+(x.cost==null?x.requests+" 次请求":money(x.cost))+'</small></summary>'+
    '<div class="detail"><small>题目</small><p>'+esc(x.prompt)+'</p><small>验收依据</small><pre>'+exp+'</pre><small>实际回答'+reason+'</small><pre>'+esc(x.answer||"未交付")+'</pre>'+
    '<div class="meta">'+x.requests+' 次请求'+(x.tokens?" · "+x.tokens+" token":"")+" · 会话操作"+(x.compliant?"合规":"未通过")+(x.compactions?" · 会话压缩 "+x.compactions+" 次":"")+(x.tools.length?"<br>"+esc(x.tools.join(" → ")):"")+'</div></div></details>';
  }).join("")||'<p class="box">没有匹配的步骤。</p>';
}
for(const id of ["round","engine","rule","result"])$(id).onchange=show;
options();show();
</script></body></html>`;
writeFileSync(path("html"),page);
