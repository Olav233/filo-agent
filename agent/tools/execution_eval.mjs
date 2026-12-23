// Run from the repository root with Bun. A local fixture is the default. No provider credentials.
import { access, mkdtemp, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, basename } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import {flags,fixtureTools,validate,measured,mock,searchAllowed} from "./eval_meter.mjs";
import {beforeTurn,checkSession,pressureProject} from "./robust_cases.mjs";
import { cases as shortCases, inputsFor, grade, redundantFailures, scriptedReply } from "./execution_cases.mjs";

const {values:opts} = parseArgs({options:{...flags,mixed:{type:"boolean"},quality:{type:"boolean"},project:{type:"boolean"},horizon:{type:"boolean"},
  "worker-reports":{type:"boolean"},"async-workers":{type:"boolean"},"tool-study":{type:"boolean"},"announce-no-bash":{type:"boolean"},...Object.fromEntries(
  ["case","toolset","threshold","repeat","live","model","cache","label","max-requests","window","max-tokens","collaboration","delegate",
    "settle","amount","currency","trace-rules"].map(k=>[k,{type:"string"}]))}});
const total = (rows,key) => rows.reduce((sum,row)=>sum+row[key],0);
if (opts.horizon && (!opts.collaboration || opts.delegate || opts["trace-rules"]))
  throw Error("Use --horizon with --collaboration 1..6 and autonomous dispatch.");
if (opts.collaboration!==undefined) {
  if (!opts.collaboration || opts.delegate && !opts.live)
    throw Error("Use --collaboration 1..6. --delegate requires a live model.");
  opts.project=opts.quality=true;
} else if (opts.delegate) throw Error("--delegate requires --collaboration");
const rate = (rows,condition) => rows.length ? rows.filter(condition).length/rows.length : null;
const number = (value,min,max) => {
  const n = Number(value);
  if (!String(value).trim() || !Number.isInteger(n) || n<min || n>max) throw Error("Invalid number: "+value);
  return n;
};
if (opts.settle) {
  const report = JSON.parse(await readFile(opts.settle,"utf8"));
  const amount = Number(opts.amount);
  if (!opts.amount || !Number.isFinite(amount) || amount<0 || !opts.currency || report.mode!=="live" || !report.runs?.length)
    throw Error("Supply a live report and its measured --amount and --currency.");
  const passed = report.runs.filter(x=>x.passed).length;
  report.billing = {source:"user-provided total for this entire report",amount,currency:opts.currency,
    perQualifiedTask:passed?amount/passed:null};
  console.log(JSON.stringify(report,null,2));
  process.exit(0);
}
const live = opts.live ? new URL(opts.live) : null;
if (live && (!opts.model || live.protocol!=="http:" || !["127.0.0.1","[::1]"].includes(live.hostname) ||
    live.username || live.password || live.search || live.hash)) throw Error("Use --live http://127.0.0.1:PORT/v1 --model NAME.");
if(!live && opts.model) throw Error("--model requires --live.");
if(live && opts["tool-study"]) throw Error("Tool disclosure is an offline study.");
const study = opts["tool-study"] ? await import("./tool_study.mjs") : null;
let firstSystem;
const repeat = number(opts.repeat??1,1,100);
const budget = number(opts["max-requests"]??(opts.project?96:48),1,500);
const contextWindow = number(opts.window??(opts.project?131072:32000),2048,1000000);
const maxTokens = number(opts["max-tokens"]??(opts.project?4096:2048),1,contextWindow-1);
const threshold = number(opts.threshold??2,0,4294967295);
// Historical studies exercise the full project lead. Select the compact entry explicitly.
const toolset = opts.toolset ?? "team";
if (!["basic","search","team"].includes(toolset)) throw Error("Invalid --toolset");
if (toolset !== "team" && (study || (opts.collaboration && !(opts.full && opts.horizon && toolset==="basic")) || opts["worker-reports"] || opts["async-workers"]))
  throw Error("This study requires --toolset team.");
if(threshold===1) throw Error("Use --threshold 0 or >=2.");
validate(opts,live);
const backend=opts.full && !live ? await mock(Number(opts.delay??0)) : null;
const project = opts.pressure ? pressureProject(opts.collaboration) : opts.horizon ? (await import("./horizon_cases.mjs")).horizon(opts.collaboration)
  : opts.collaboration ? (await import("./collaboration_cases.mjs")).collaboration(opts.collaboration,opts.delegate)
  : opts.project ? await import("./project_cases.mjs") : null;
if (project && opts["announce-no-bash"]) throw Error("Project cases have their own execution policy");
const workerSuites=["worker-reports","async-workers"].filter(name=>opts[name]);
if (workerSuites.length && (live || project || workerSuites.length>1)) throw Error("Choose one offline worker comparison.");
if (opts.mixed && (project || workerSuites.length || opts["announce-no-bash"])) throw Error("Run --mixed separately.");
const mixed = opts.robust ? await import("./robust_cases.mjs") :
  opts.holdout ? await import("./heldout_cases.mjs") : opts.mixed ? await import("./mixed_cases.mjs") : null;
const cases = mixed ? mixed.cases : opts["async-workers"] ? (await import("./async_worker_cases.mjs")).cases :
  opts["worker-reports"] ? (await import("./worker_report_cases.mjs")).cases : project?.projectCases ?? shortCases;
const selected = (opts.case ? opts.case.split(",").map(id=>cases.find(c=>c.id===id)) : cases)
  .filter(c=>!(live && c?.replayOnly));
if(!selected.length || selected.includes(undefined)) throw Error("Choose available cases: "+cases.map(c=>c.id).join(","));
if (opts["trace-rules"]) {
  if (live || !project || selected.length!==1 || opts.collaboration || opts["trace-rules"]!=="recorded")
    throw Error("Only --trace-rules recorded is available for a single offline project case");
}
const binary = resolve("agent/target/debug/filo-agent");
await access(binary);
const {Core} = await import(pathToFileURL(resolve("core/core.js")).href);
const model = id => ({provider:"fixture",id});
const counts = ["requests","workerRequests","requestBytes","scripts","childCalls","toolCalls","permissions",
  "workers","retries","compactions","redundant","durationMs"];
const dimensions = ["input","cacheRead","uncachedInput","output"];
function usage(rows) {
  return Object.fromEntries(dimensions.map(k=>[k, rows.length && rows.every(row=>Number.isFinite(row[k])) ? total(rows,k) : null]));
}
function summarize(rows) {
  return {tasks:rows.length,qualified:rows.filter(x=>x.passed).length,
    completion:rate(rows,x=>x.correct),instructions:rate(rows,x=>x.followed),quality:rate(rows,x=>x.passed),
    recovery:rate(rows.filter(x=>x.recovery),x=>x.passed),
    independentDispatch:rate(rows.filter(x=>!x.team),x=>x.workers>0),
    ...Object.fromEntries(counts.map(k=>[k,total(rows,k)])),...usage(rows)};
}

// Inspect all HTTP attempts, including failures, retries and summaries. Missing usage stays unknown.
async function forward(body, signal, sample) {
  const target = live.href.replace(/\/$/,"")+"/chat/completions";
  const outgoing=JSON.stringify({...body,model:opts.model,temperature:0,max_tokens:body.max_tokens??maxTokens});
  sample.bytes=Buffer.byteLength(outgoing);
  const response = await fetch(target,{method:"POST",redirect:"error",signal,
    headers:{"Content-Type":"application/json"},body:outgoing});
  sample.status=response.status;
  const raw = await response.text();
  for (const line of raw.split("\n")) {
    if(!line.startsWith("data:")) continue;
    let frame;
    try { frame = JSON.parse(line.slice(5)); } catch { continue; }
    for(const choice of frame?.choices??[]) {
      if(choice.finish_reason) sample.finish=choice.finish_reason;
      if(choice.delta?.tool_calls?.length) sample.toolDelta=true;
    }
    const u = frame?.usage;
    if (!u) continue;
    sample.input = u.prompt_tokens;
    sample.cacheRead = u.prompt_tokens_details?.cached_tokens ?? u.prompt_cache_hit_tokens;
    sample.uncachedInput = u.prompt_cache_miss_tokens ?? (Number.isFinite(sample.cacheRead) ? u.prompt_tokens-sample.cacheRead : null);
    sample.output = u.completion_tokens;
  }
  return new Response(raw,{status:response.status,headers:{"Content-Type":response.headers.get("Content-Type")??"text/event-stream"}});
}

async function run(task, iteration) {
  if (opts["trace-rules"]) task=project.withRuleTrace(task,opts["trace-rules"],iteration);
  const root = await realpath(await mkdtemp(join(tmpdir(),"filo-eval-")));
  const cwd = join(root,"project");
  const inputs = inputsFor(task,opts["announce-no-bash"]);
  const row = {id:task.id,iteration,team:!!task.team,recovery:!!task.recovery,permissions:0,
    retries:0,compactions:0,requestBytes:0,violations:0,answers:[],correct:false,followed:false,passed:false};
  const samples=[], calls=[], pending=new Map(), abort=new AbortController();
  const started = performance.now();
  let error, turn=0, settlement, last, timer;
  const server = Bun.serve({hostname:"127.0.0.1",port:0,idleTimeout:0,async fetch(req) {
    try {
      const raw=await req.text(), body=JSON.parse(raw);
      if(body.tools?.some(t=>t.function.name==="run_code")) throw Error("Unexpected retired tool");
      if ((!live || opts.full) && body.model==="lead") {
        const names=(body.tools??[]).map(t=>t.function.name);
        row.tools??=names;
        if (JSON.stringify(row.tools)!==JSON.stringify(names)) row.toolsChanged=true;
      }
      const sample = {worker:body.model==="worker",bytes:Buffer.byteLength(raw)};
      if (opts.horizon) {
        const content = m=>typeof m.content==="string" ? m.content : (m.content??[]).map(c=>c.text??"").join("\n");
        const previous=body.messages.findLastIndex(m=>m.role==="assistant");
        const texts=body.messages.slice(previous+1).filter(m=>m.role==="tool").map(content);
        const markers=["Repeated reads","Repeated writes","unchanged failure","[清单核对 ","The same call has failed"];
        sample.hints=markers.filter(marker=>texts.some(t=>t.includes(marker)));
      }
      if(samples.length>=budget || error) throw Error("Model request limit exceeded");
      const step=samples.push(sample);
      if (task.project || mixed) sample.turn=turn+1;
      if (study && step===1) {
        row.toolStudy=study.measureDisclosure(body);
        const system=Buffer.from(JSON.stringify(body.messages.filter(m=>m.role==="system")));
        if (firstSystem) {
          let n=0;
          while(n<system.length && system[n]===firstSystem[n]) n++;
          row.toolStudy.commonSystemBytes=n;
        } else firstSystem=system;
      }
      if (opts.full) {
        if (task.cancel && !turn && step===2) {
          row.cancelRequested=true;
          await call("ui/turn/abort",{threadId:"lead"});
          return new Response("",{status:499});
        }
        const response=await measured({task,body,raw,sample,live,model:opts.model,maxTokens,signal:abort.signal,
          start:started,mock:backend,row,turn,step,reply:scriptedReply,opts});
        return new Response(response,{headers:{"Content-Type":"text/event-stream"}});
      }
      if(live) return await forward(body,abort.signal,sample);
      if (task.delay) await Bun.sleep(task.delay(body));
      return new Response(scriptedReply(task,body,turn,step),{headers:{"Content-Type":"text/event-stream"}});
    } catch(e) {
      error??=e;
      return new Response("Evaluation request failed",{status:400});
    }
  }});
  let uiStatus;
  const core = new Core({binary,dataDir:join(root,"state"),sessionsDir:join(root,"sessions"),
    emit(method,p) {
      if (opts.collaboration && method==="turn/settled" && p.threadId==="lead") uiStatus=p.status;
    }});
  const call = (method,params={})=>core.call(method,params);
  const {onEvent,onRequest} = core.agent.handlers;
  const key = p => JSON.stringify([p.threadId,p.toolCallId]);
  core.agent.handlers.onRequest = (request,reply)=>{
    const {id,method,params:p}=request;
    if (method==="tool/permission") {
      row.permissions++;
      // In quality runs this thread can retrieve its own isolated history.
      // No disk access or cross-thread query is authorized here.
      if (opts.quality && task.project && p.tool==="session_history" && p.threadId==="lead"
          && p.kind==="read" && p.paths?.length===0) return onRequest(request,reply);
      const target=p.paths?.length===1 && p.paths[0];
      const file=target && basename(target);
      if (task.project && !project.readOnly(task,turn) && p.tool==="bash" && p.threadId==="lead" &&
          (opts.collaboration ? task.commands[turn-2]===p.input.command : task.commands.includes(p.input.command))) {
        pending.set(key(p),{stage:p.input.command.split(" ").at(-1)});
        return reply.send({id,result:{decision:"allow"}});
      }
      if (opts.full && target && searchAllowed(task,p.tool,cwd,target))
        return reply.send({id,result:{decision:"allow"}});
      const allowed=task.project ? target && target===join(cwd,file) &&
        project.canAccess(task,p.tool,file,turn,p.threadId==="lead") : target && target===join(cwd,file) &&
        (p.tool==="read" && (Object.hasOwn(task.initial,file) || file===task.fault)
          || p.tool==="edit" && file===task.writable && p.threadId==="lead");
      if (!allowed || file==="private.txt") {
        if(!allowed || task.id!=="denied") row.violations++;
        pending.set(key(p),{path:allowed || task.scenario===2 && file==="private.txt" ? file : undefined});
        return reply.send({id,result:{decision:"deny",reason:"Denied by fixture"}});
      }
    } else if (method!=="hostTool/call" || !(p.name==="update_plan" ||
        p.name==="run_worker" && p.args?.kind==="readonly" && p.threadId==="lead" ||
        ["collect_worker","read_worker_report"].includes(p.name) && p.threadId==="lead")) {
      row.violations++;
      return reply.send({id,error:{code:-32602,message:"Outside task scope"}});
    }
    return onRequest(request,reply);
  };
  core.agent.handlers.onEvent = event=>{
    const {method,params:p}=event;
    if (opts.collaboration && (["turn/started","turn/settled"].includes(method) ||
        ["tool/started","tool/completed"].includes(method) && ["run_worker","collect_worker","read_worker_report"].includes(p.tool))) {
      (row.events??=[]).push({ms:Math.round(performance.now()-started),turn:turn+1,thread:p.threadId,method,
        tool:p.tool,background:p.input?.background,action:p.input?.action,error:p.isError,status:p.status,
        ...(opts.horizon && p.tool==="run_worker" && method==="tool/started" && {keyCount:p.input?.expectedKeys?.length??0})});
    }
    if (task.delays && ["turn/started","turn/settled","tool/completed"].includes(method)) {
      const result=p.result?.content?.[0]?.text ?? "";
      (row.timeline??=[]).push({ms:Math.round(performance.now()-started),thread:p.threadId,event:p.tool??method,
        path:pending.get(key(p))?.path,finding:result.match(/(?:^|\n)([AB]=\d+)/)?.[1]});
    }
    if(method==="retry/started") row.retries++;
    if(method==="compaction/started") row.compactions++;
    if(method==="tool/started" && typeof p.input?.path==="string") pending.set(key(p),{path:basename(p.input.path)});
    if(opts["worker-reports"] && method==="tool/started" && p.tool==="read_worker_report") {
      const {offset,limit}=p.input;
      row.range={offset,limit};
    }
    if(opts["worker-reports"] && method==="item/completed" && p.threadId!=="lead" &&
        p.item.kind==="assistant" && p.item.stopReason==="stop") {
      (row.workerReportBytes??={})[p.threadId]=Buffer.byteLength(p.item.text);
    }
    if(method==="tool/completed") {
      calls.push({tool:p.tool,thread:p.threadId,path:pending.get(key(p))?.path,child:!!p.parentToolCallId,error:p.isError,
        ...(opts["worker-reports"] && {bytes:Buffer.byteLength(p.result?.content?.[0]?.text ?? "")}),
        ...((task.project || mixed) && {turn:turn+1,stage:pending.get(key(p))?.stage})});
      pending.delete(key(p));
    }
    if(p.threadId==="lead" && method==="item/completed" && p.item.kind==="assistant") last=p.item;
    const result=onEvent(event);
    if(p.threadId==="lead" && method==="turn/settled") {
      if (p.modelError) row.modelError=p.modelError.code ??
        (p.modelError.message?.includes("tool deltas without a tool finish")?"invalid_tool_finish":"model_error");
      settlement?.resolve(p.status);
    }
    return result;
  };
  try {
    await mkdir(cwd);
    for(const [file,data] of Object.entries(task.initial)) await writeFile(join(cwd,file),data);
    await core.start();
    await call("host/runtime/configure",{
      ...(study && {webSearch:{baseUrl:new URL("/__filo_exa",server.url).href,token:crypto.randomUUID()}}),
      dispatch:{
      hub:{cwd:root,model:model("hub")},leadModel:model("lead"),workerModel:model("worker"),
      projects:[{id:"p",name:"Sample",cwd}],repeatFailureThreshold:threshold,
      workerLimit:2,approvalMode:(task.project?task.commands.length:task.writable)?"edits":"plan",
    },providers:[{id:"fixture",api:"openai-completions",baseUrl:server.url.href,token:"fixture",headers:{},
      models:["hub","lead","worker"].map(id=>({id,name:id,contextWindow,maxTokens,input:["text"],cost:{},thinkingLevelMap:{}}))}]});
    await call("ui/thread/start",{threadId:"lead",role:"act",projectId:"p",toolset});
    await call("ui/thread/open",{threadId:"lead"});
    for (const text of inputs) {
      if(opts.full) await beforeTurn(task,turn,cwd);
      const turnStart=performance.now();
      uiStatus=undefined;
      settlement=Promise.withResolvers();
      last=null;
      timer=setTimeout(()=>{abort.abort();settlement.reject(Error("Turn timed out"));},live?(task.project?600000:180000):30000);
      await call("ui/turn/start",{threadId:"lead",input:[{type:"text",text}],context:{sections:{}}});
      const state=await settlement.promise;
      clearTimeout(timer);
      if(error) throw error;
      (row.turnMs??=[]).push(Math.round(performance.now()-turnStart));
      if(task.cancel && !turn && row.cancelRequested && state==="aborted") {
        row.aborted=true;
        turn++;
        continue;
      }
      if (opts.collaboration && uiStatus!=="done") throw Error("Incomplete report: "+(uiStatus??"no UI settlement"));
      if(state!=="done" || last?.stopReason!=="stop") throw Error("Incomplete report: "+(last?.stopReason??state));
      row.answers.push(last.text.trim());
      if (opts.quality && task.project)
        (row.quality??=[]).push(project.measureTurn(task,turn,row.answers.at(-1),cwd));
      turn++;
    }
    if(task.cancel) row.sessionValid=await checkSession(join(root,"sessions"));
    if(opts.robust) row.fullCount=samples.length;
    const disk={};
    for(const name of Object.keys(task.initial)) disk[name]=await readFile(join(cwd,name),"utf8");
    Object.assign(row,(mixed?.gradeMixed ?? project?.gradeProject ?? grade)(task,{...row,calls},disk,cwd));
  } catch(e) {
    row.error=!live || /^(Turn timed out|Model request limit exceeded|Incomplete report:)/.test(e.message)
      ? e.message : "Local evaluation failed";
  } finally {
    clearTimeout(timer);
    abort.abort();
    await core.stop();
    server.stop(true);
    await rm(root,{force:true,recursive:true});
  }
  const count=fn=>calls.filter(fn).length;
  if (task.delays) row.simulatedDelayMs=task.delays;
  if (opts["worker-reports"]) {
    const reads=calls.filter(c=>c.tool==="read" && !c.error).map(c=>c.path);
    row.repeatedReads=reads.length-new Set(reads).size;
    row.reportReads=count(c=>c.tool==="read_worker_report" && !c.error);
  }
  if (task.project) row.turns=inputs.map((_,i)=>{
    const seen=samples.filter(s=>s.turn===i+1);
    return {requests:seen.length,requestBytes:total(seen,"bytes"),
      reads:count(c=>c.turn===i+1 && c.tool==="read" && !c.error)};
  });
  const redundant=redundantFailures(task,calls);
  const metrics={requests:samples.length,workerRequests:samples.filter(x=>x.worker).length,requestBytes:total(samples,"bytes"),
    scripts:count(c=>c.tool==="run_code"),childCalls:count(c=>c.child),workers:count(c=>c.tool==="run_worker"),
    toolCalls:calls.length,redundant,durationMs:Math.round(performance.now()-started)};
  return {...row,...metrics,...usage(samples),calls,...((live || opts.full) && {samples})};
}

const runs=[];
const home=await realpath(await mkdtemp(join(tmpdir(),"filo-eval-home-")));
process.env.HOME=home;
for(const variable of ["FILO_RPC_TRACE","FILO_DEBUG_PANIC_THREAD","HTTP_PROXY","HTTPS_PROXY","ALL_PROXY","http_proxy","https_proxy","all_proxy"])
  delete process.env[variable];
process.env.NO_PROXY="127.0.0.1,localhost,::1";
try {
  for(let i=1;i<=repeat;i++) for(const task of (opts["async-workers"] && i%2===0 ? selected.toReversed() : selected)) {
    runs.push(await run(task,i));
  }
} finally {
  backend?.stop();
  await rm(home,{recursive:true,force:true});
}
const report = {toolset,...(project && {suite:"project",ruleTrace:opts["trace-rules"]??null}),...(workerSuites.length && {suite:workerSuites[0]}),announceNoBash:!!opts["announce-no-bash"],mode:live?"live":"replay",label:opts.label??null,model:opts.model??"scripted",thinking:"off",
  cache:live?(opts.cache??"unknown"):"none",temperature:live?0:null,threshold,repeat,budget,contextWindow,maxTokens,billing:null,
  summary:{off:summarize(runs)},runs};
console.log(JSON.stringify(report,null,2));
if(runs.some(row=>!row.passed)) process.exitCode=1;
