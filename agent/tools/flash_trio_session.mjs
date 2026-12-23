// One L4 session through a loopback-only Chat Completions relay. Never load user sessions or plugins.
import assert from "node:assert/strict";
import { mkdir, readFile, realpath, rename, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { horizon } from "./horizon_cases.mjs";
import { beforeTurn } from "./robust_cases.mjs";
import { fixtureTools } from "./eval_meter.mjs";

const [engine, variant, endpoint, installation, windowArg, roundArg] = process.argv.slice(2);
const addr = new URL(endpoint);
assert(["filo","pi","zcode"].includes(engine) && ["1","5"].includes(variant));
assert(addr.protocol==="http:" && addr.hostname==="127.0.0.1" && addr.port && !addr.username && !addr.password);
const home = await realpath(process.env.HOME);
assert(home===await realpath(tmpdir()) && basename(home).startsWith("flash-case-"));
const cwd=join(home,"project"), study=horizon(Number(variant)), task=study.projectCases[0];
const model={id:"deepseek-flash",provider:"fixture"};
const contextWindow=Number(windowArg), round=Number(roundArg);
assert([262144,500000].includes(contextWindow)&&[1,2].includes(round));
const spec={id:model.id,name:model.id,contextWindow,maxTokens:4096,input:["text"],
  cost:{input:0,output:0,cacheRead:0,cacheWrite:0}};
const row={engine,window:contextWindow,round,variant:Number(variant),answers:[],quality:[],turnMs:[],calls:[],events:[],
  compactions:0,violations:0,snapshots:[]};
let turn=0, timer;
const pending=new Map();
function authorize(id,tool,path,command,lead=true) {
  const file=Object.keys(task.initial).find(k=>[k,"./"+k,join(cwd,k)].includes(path));
  if (tool==="bash" && lead && !study.readOnly(task,turn) && command && command===task.commands[turn-2]) {
    pending.set(id,{stage:command.split(" ").at(-1)});
    return true;
  }
  if (file && study.canAccess(task,tool,file,turn,lead)) {
    pending.set(id,{path:file});
    return true;
  }
  row.violations++;
  return false;
}
function toolEnd(id,tool,error,reused=false) {
  row.calls.push({turn:turn+1,tool,error:!!error,...pending.get(id),...(reused&&{reused:true})});
  pending.delete(id);
}
async function filo() {
  const {Core}=await import(pathToFileURL(resolve("core/core.js")).href);
  const core=new Core({binary:resolve("agent/target/debug/filo-agent"),dataDir:join(home,"data"),sessionsDir:join(home,"sessions")});
  const call=(name,p)=>core.call(name,p);
  const {onRequest,onEvent}=core.agent.handlers;
  let done,last;
  core.agent.handlers.onRequest=(r,reply)=>{
    const {id,method,params:p}=r;
    if (method==="tool/permission") {
      if (p.tool==="session_history"&&p.threadId==="lead"&&p.kind==="read"&&!p.paths?.length) return onRequest(r,reply);
      if (!authorize(p.toolCallId,p.tool,p.paths?.length===1?p.paths[0]:null,p.input?.command,p.threadId==="lead"))
        return reply.send({id,result:{decision:"deny",reason:"Denied by fixture"}});
      if (p.tool==="bash") return reply.send({id,result:{decision:"allow"}});
    } else if (method!=="hostTool/call" || p.name!=="update_plan") {
      row.violations++;
      return reply.send({id,error:{code:-32602,message:"Outside task scope"}});
    }
    return onRequest(r,reply);
  };
  core.agent.handlers.onEvent=e=>{
    const {method,params:p}=e;
    if (method==="tool/started" && p.input?.path && Object.hasOwn(task.initial,basename(p.input.path)))
      pending.set(p.toolCallId,{path:basename(p.input.path)});
    if (method==="tool/completed") toolEnd(p.toolCallId,p.tool,p.isError,p.result?.details?.filoReused);
    if (method==="item/completed" && p.threadId==="lead" && p.item.kind==="assistant") last=p.item;
    if (["compaction/started","compaction/completed","retry/started"].includes(method)) {
      row.events.push({turn:turn+1,method,code:p.error?.code??p.code??(p.error?"other":null)});
      if (method==="compaction/completed"&&!p.error) row.compactions++;
    }
    const r=onEvent(e);
    if (method==="turn/settled" && p.threadId==="lead") done?.resolve(p.status);
    return r;
  };
  await core.start();
  await call("host/runtime/configure",{dispatch:{hub:{cwd:home,model},leadModel:model,workerModel:model,
    modelPreferences:{lead:{model,thinking:"off"},worker:{model,thinking:"off"},hub:{model,thinking:"off"}},
    projects:[{id:"p",name:"Sample",cwd}],repeatFailureThreshold:2,workerLimit:2,approvalMode:"edits"},
    providers:[{id:model.provider,api:"openai-completions",baseUrl:endpoint,token:"fixture",headers:{},
      models:[{...spec,thinkingLevelMap:{}}]}]});
  await call("ui/thread/start",{threadId:"lead",role:"act",projectId:"p",toolset:"basic"});
  await call("ui/thread/open",{threadId:"lead"});
  const stats=await core.agent.call("thread/stats",{threadId:"lead"});
  row.confirmedWindow=stats.context.window;
  assert.equal(row.confirmedWindow,contextWindow);
  return {async ask(text){
    last=null;done=Promise.withResolvers();
    await call("ui/turn/start",{threadId:"lead",input:[{type:"text",text}],context:{sections:{}}});
    if (await done.promise!=="done"||last?.stopReason!=="stop") {if(process.env.EVAL_LOCAL)console.error(last?.errorMessage);throw Error("filo-incomplete");}
    return last.text;
  },close:()=>core.stop()};
}
async function pi() {
  Object.assign(process.env,{USERPROFILE:home,PI_OFFLINE:"1",PI_CODING_AGENT_DIR:join(home,"agent"),PI_CODING_AGENT_SESSION_DIR:join(home,"sessions")});
  await mkdir(process.env.PI_CODING_AGENT_DIR);
  await mkdir(process.env.PI_CODING_AGENT_SESSION_DIR);
  const {ModelRuntime,createAgentSession,SessionManager,SettingsManager,createExtensionRuntime}=await import(pathToFileURL(join(installation,"dist/index.js")).href);
  const runtime=await ModelRuntime.create({modelsPath:null,allowModelNetwork:false,refreshOnCreate:false});
  runtime.registerProvider(model.provider,{baseUrl:endpoint,api:"openai-completions",apiKey:"fixture",models:[{...spec,reasoning:false}]});
  const sm=SessionManager.inMemory(cwd);
  const {session}=await createAgentSession({cwd,agentDir:process.env.PI_CODING_AGENT_DIR,model:runtime.getModel(model.provider,model.id),
    tools:fixtureTools(task),modelRuntime:runtime,thinkingLevel:"off",sessionManager:sm,settingsManager:SettingsManager.inMemory({retry:{enabled:false}}),
    resourceLoader:{getExtensions:()=>({extensions:[],errors:[],runtime:createExtensionRuntime()}),getSkills:()=>({skills:[],diagnostics:[]}),
      getPrompts:()=>({prompts:[],diagnostics:[]}),getThemes:()=>({themes:[],diagnostics:[]}),getAgentsFiles:()=>({agentsFiles:[]}),
      getSystemPrompt:()=>undefined,getSystemPromptSource:()=>undefined,getAppendSystemPrompt:()=>[],getAppendSystemPromptSources:()=>[],
      extendResources:()=>{},reload:async()=>{}}});
  assert.equal(session.getActiveToolNames().sort().join(","),"bash,edit,read,write");
  const original=session.agent.beforeToolCall;
  session.agent.beforeToolCall=async(ctx,signal)=>authorize(ctx.toolCall.id,ctx.toolCall.name,ctx.args.path,ctx.args.command)
    ?original?.(ctx,signal):{block:true,reason:"Denied by fixture"};
  session.subscribe(e=>{
    if (e.type==="compaction_start" || e.type==="compaction_end")
      row.events.push({turn:turn+1,method:e.type,completed:!!e.result,aborted:!!e.aborted,failed:!!e.errorMessage});
    if (e.type==="message_end"&&e.message.role==="toolResult")
      toolEnd(e.message.toolCallId,e.message.toolName,e.message.isError);
  });
  row.confirmedWindow=session.model.contextWindow;
  assert.equal(row.confirmedWindow,contextWindow);
  return {async ask(text){
    const offset=sm.getEntries().length;
    await session.prompt(text);
    for (let n=0;n<1000 && session.isCompacting;n++) await new Promise(ok=>setTimeout(ok,10));
    row.compactions=sm.getEntries().filter(e=>e.type==="compaction").length;
    const last=sm.getEntries().slice(offset).filter(e=>e.type==="message").at(-1)?.message;
    if (last?.role!=="assistant"||last.stopReason!=="stop") throw Error("pi-incomplete");
    return last.content.filter(c=>c.type==="text").map(c=>c.text).join("");
  },close:()=>session.dispose()};
}
import {execFile} from "node:child_process";
import {promisify} from "node:util";
import {readdir} from "node:fs/promises";
async function zcode(){
  const base=join(home,".zcode"), file=join(base,"fixture.json"), logs=join(home,"logs");
  const selection={providerId:model.provider,modelId:model.id};
  const provider={providerId:model.provider,providerName:"Fixture",config:{group:"standard-personal",
    access:{type:"api-key",apiKey:"fixture"},api:{type:"openai-chat-completions",baseUrl:endpoint},personalModelIds:[model.id]}};
  const rule={...selection,config:{properties:{contextWindow},optionSpecs:{maxOutputTokens:{max:4096}}}};
  await mkdir(base);
  await writeFile(file,JSON.stringify({schemaVersion:1,config:{providerConfigRules:{providerRules:[provider]},
    modelConfigRules:{providerModelRules:[rule],manualProviderModelRules:[]},defaultModelSelection:selection}}));
  const env={...process.env,ZCODE_DATA_BASE_DIR:base,ZCODE_PERSONAL_PROVIDER_CONFIG_FILE:file,
    ZCODE_STORAGE_DIR:join(home,"storage"),ZCODE_LOG_DIR:logs,ZCODE_RUNTIME_ENV:"development",
    ZCODE_BUILTIN_PROVIDER_CONFIG_FILE:resolve(installation,"../../config/provider/zcode-builtin.json")};
  let id;
  row.budgets=[];
  return {async ask(text){
    const args=[installation,"--cwd",cwd,"--json","--locale","zh-CN","--toolsearch-mode","off",
      "--disallowed-tools",process.env.EXCLUDED_TOOLS,...(id?["--resume",id]:[]),"-p",text];
    const {stdout}=await promisify(execFile)(process.execPath,args,{env,cwd,timeout:596000,maxBuffer:2097152});
    const result=JSON.parse(stdout);
    id??=result.sessionId;
    assert(id && result.sessionId===id);
    const entries=[];
    for(const f of await readdir(logs)) if(f.endsWith(".jsonl")){
      for(const line of (await readFile(join(logs,f),"utf8")).split("\n")) if(line.includes('"model.request.token_limits"')){
        const e=JSON.parse(line);
        if(e.turnId===result.turnId) entries.push(e.context);
      }
    }
    assert(entries.length && entries.every(e=>e.contextWindow===contextWindow && e.maxOutputTokens===4096 && e.modelId===model.id));
    row.confirmedWindow=entries[0].contextWindow;
    row.budgets.push({turn:turn+1,requests:entries.length,input:entries[0].inputBudgetTokens,projection:result.projection.contextWindow});
    return result.response;
  },close:()=>{}};
}

async function save() {
  await writeFile(join(home,"progress.tmp"),JSON.stringify(row));
  await rename(join(home,"progress.tmp"),join(home,"progress.json"));
}
let session;
try {
  await mkdir(cwd);
  for (const [file,text] of Object.entries(task.initial)) await writeFile(join(cwd,file),text);
  await writeFile(join(home,"policy.json"),JSON.stringify({commands:task.commands,files:task.writable,inputs:task.inputs}));
  session=await (engine==="pi"?pi:engine==="zcode"?zcode:filo)();
  for (const text of task.inputs) {
    await beforeTurn(task,turn,cwd);
    await writeFile(join(home,"turn"),String(turn+1));
    const start=performance.now();
    const answer=await Promise.race([session.ask(text),new Promise((_,fail)=>{
      timer=setTimeout(()=>fail(Error("timeout")),600000);
    })]);
    clearTimeout(timer);
    row.turnMs.push(Math.round(performance.now()-start));
    row.answers.push(answer.trim());
    row.quality.push(study.measureTurn(task,turn,answer.trim(),cwd));
    const changed={};
    if (!study.readOnly(task,turn)) for (const file of task.writable) {
      const sql=await readFile(join(cwd,file),"utf8");
      if (sql!==task.initial[file]) changed[file]=sql;
    }
    row.snapshots.push(changed);
    turn++;
    await save();
  }
} catch(e) {
  if (process.env.EVAL_LOCAL) console.error(e);
  row.error=["filo-incomplete","pi-incomplete","timeout"].includes(e.message)?e.message:"session-error";
} finally {
  clearTimeout(timer);
  await save();
  await session?.close();
  process.exit(row.error?1:0);
}
