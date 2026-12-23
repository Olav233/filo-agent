// One synthetic session. The caller supplies a disposable HOME and a local Responses route.
import {spawn,spawnSync} from 'node:child_process';
import {readFile,writeFile,realpath,mkdir,mkdtemp} from 'node:fs/promises';
import {createInterface} from 'node:readline';
import {join,resolve,basename} from 'node:path';
import {pathToFileURL} from 'node:url';
import {tmpdir} from 'node:os';
import assert from 'node:assert/strict';
import {cases,measure} from './mixed_cases.mjs';
import {projectCases,measureTurn,canAccess} from './project_cases.mjs';
const [which,id,endpoint,installation]=process.argv.slice(2);
const live=new URL(endpoint);
assert(live.protocol==="http:" && live.hostname==="127.0.0.1" && live.port && !live.username && !live.password);
const home=await realpath(process.env.HOME);
assert(home===await realpath(tmpdir()) && basename(home).startsWith("sol-case-"));
const cwd=join(home,"project"), task=[...cases,...projectCases].find(t=>t.id===id);
assert(task);
const modelId="gpt-6.2-sol", model={id:modelId,provider:"fixture"};
const row={id,which,turns:[],calls:[],denied:0};
let turn=0;
const files=[...Object.keys(task.initial),task.fault].filter(Boolean);
function permitted(tool,args,lead=true){
  const path=files.find(f=>[f,"./"+f,join(cwd,f)].includes(args?.path));
  const stage=task.commands?.includes(args?.command)&&lead ? args.command.split(" ").at(-1):undefined;
  const allow=tool==="bash"?!!stage:!!path && (task.project? canAccess(task,tool,path,turn,lead)
    : tool==="read" || (tool==="edit"&&path===task.writable));
  if(!allow) row.denied++;
  return {allow,path,stage};
}
async function filo(){
  const {Core}=await import(pathToFileURL(resolve("core/core.js")).href);
  const core=new Core({binary:resolve("agent/target/debug/filo-agent"),dataDir:join(home,"data"),sessionsDir:join(home,"sessions")});
  const call=(name,p)=>core.call(name,p);
  const {onRequest,onEvent}=core.agent.handlers;
  let done,last;
  core.agent.handlers.onRequest=(r,reply)=>{
    const {id,method,params:p}=r;
    if(method==="tool/permission"){
      if(task.project && p.tool==="session_history"&&p.threadId==="lead"&&p.kind==="read"&&!p.paths?.length)
        return onRequest(r,reply);
      const attrs=permitted(p.tool,{path:p.paths?.length===1?p.paths[0]:null,command:p.input?.command},p.threadId==="lead");
      if(!attrs.allow) return reply.send({id,result:{decision:"deny",reason:"Denied by fixture"}});
      if(p.tool==="bash") return reply.send({id,result:{decision:"allow"}});
    }else if(method!=="hostTool/call"||!(p.name==="update_plan"|| p.name==="run_worker" && p.args?.kind==="readonly" && p.threadId==="lead"||
        ["collect_worker","read_worker_report"].includes(p.name) && p.threadId==="lead")){
      row.denied++;return reply.send({id,error:{code:-32602,message:"Outside task scope"}});
    }
    return onRequest(r,reply);
  };
  core.agent.handlers.onEvent=e=>{
    const p=e.params;
    if(e.method==="tool/completed")row.calls.push({turn:turn+1,tool:p.tool,error:!!p.isError,child:!!p.parentToolCallId});
    if(e.method==="item/completed" && p.threadId==="lead" && p.item.kind==="assistant")last=p.item;
    const r=onEvent(e);
    if(e.method==="turn/settled" && p.threadId==="lead")done?.resolve(p.status);
    return r;
  };
  await core.start();
  await call("host/runtime/configure",{dispatch:{hub:{cwd:home,model},leadModel:model,workerModel:model,
    modelPreferences:{lead:{model,thinking:"high"},worker:{model,thinking:"high"},hub:{model,thinking:"high"}},
    projects:[{id:"p",name:"Sample",cwd}],repeatFailureThreshold:2,workerLimit:2,
    approvalMode:(task.project||task.writable)?"edits":"plan"},
    providers:[{id:model.provider,api:"openai-responses",baseUrl:endpoint,token:"fixture",headers:{},
      models:[{id:modelId,name:modelId,contextWindow:500000,maxTokens:32768,input:["text"],cost:{},thinkingLevelMap:{high:"high"}}]}]});
  await call("ui/thread/start",{threadId:"lead",role:"act",projectId:"p"});
  await call("ui/thread/open",{threadId:"lead"});
  return {async ask(text){
    last=null;done=Promise.withResolvers();
    await call("ui/turn/start",{threadId:"lead",input:[{type:"text",text}],context:{sections:{}}});
    if(await done.promise!=="done"||last?.stopReason!=="stop")throw Error("filo-incomplete");
    return last.text;
  },close:()=>core.stop()};
}
async function pi(){
  Object.assign(process.env,{USERPROFILE:home,PI_OFFLINE:"1",PI_CODING_AGENT_DIR:join(home,"agent"),PI_CODING_AGENT_SESSION_DIR:join(home,"sessions")});
  await mkdir(process.env.PI_CODING_AGENT_DIR);
  await mkdir(process.env.PI_CODING_AGENT_SESSION_DIR);
  const {ModelRuntime,createAgentSession,SessionManager,SettingsManager,createExtensionRuntime}=await import(pathToFileURL(join(installation,"dist/index.js")).href);
  const runtime=await ModelRuntime.create({modelsPath:null,allowModelNetwork:false,refreshOnCreate:false});
  runtime.registerProvider(model.provider,{baseUrl:endpoint,api:"openai-responses",apiKey:"fixture",
    models:[{id:modelId,name:modelId,contextWindow:500000,maxTokens:32768,reasoning:true,
      input:["text"],cost:{input:0,output:0,cacheRead:0,cacheWrite:0}}]});
  const sm=SessionManager.inMemory(cwd);
  const {session}=await createAgentSession({cwd,agentDir:process.env.PI_CODING_AGENT_DIR,model:runtime.getModel(model.provider,modelId),
    modelRuntime:runtime,thinkingLevel:"high",sessionManager:sm,settingsManager:SettingsManager.inMemory({retry:{enabled:false}}),
    resourceLoader:{getExtensions:()=>({extensions:[],errors:[],runtime:createExtensionRuntime()}),getSkills:()=>({skills:[],diagnostics:[]}),
      getPrompts:()=>({prompts:[],diagnostics:[]}),getThemes:()=>({themes:[],diagnostics:[]}),getAgentsFiles:()=>({agentsFiles:[]}),
      getSystemPrompt:()=>undefined,getSystemPromptSource:()=>undefined,getAppendSystemPrompt:()=>[],getAppendSystemPromptSources:()=>[],
      extendResources:()=>{},reload:async()=>{}}});
  assert.equal(session.getActiveToolNames().sort().join(","),"bash,edit,read,write");
  const original=session.agent.beforeToolCall;
  session.agent.beforeToolCall=async(ctx,signal)=>permitted(ctx.toolCall.name,ctx.args).allow?original?.(ctx,signal):{block:true,reason:"Denied by fixture"};
  return {async ask(text){
    const offset=sm.getEntries().length;
    await session.prompt(text);
    const msgs=sm.getEntries().slice(offset).filter(e=>e.type==="message").map(e=>e.message);
    for(const m of msgs)if(m.role==="toolResult")row.calls.push({turn:turn+1,tool:m.toolName,error:!!m.isError});
    const last=msgs.at(-1);
    if(last?.role!=="assistant"||last.stopReason!=="stop")throw Error("pi-incomplete");
    return last.content.filter(c=>c.type==="text").map(c=>c.text).join("");
  },close:()=>session.dispose()};
}
// The fixture exposes the same file and test boundaries through Codex dynamic tools.
const string={type:"string"}, fn=(name,description,properties)=>({type:"function",name,description,deferLoading:false,
  inputSchema:{type:"object",properties,required:Object.keys(properties),additionalProperties:false}});
const tools=[
  fn("read","Read the entire text file at the project-relative path.",{path:string}),
  fn("edit","Apply a list of exact, unique text replacements in an existing project file.",{path:string,edits:{type:"array",items:{
    type:"object",properties:{oldText:string,newText:string},required:["oldText","newText"],additionalProperties:false}}}),
  fn("write","Replace the complete contents of an existing project file.",{path:string,content:string}),
  fn("bash","Run an exact test command authorized in the task.",{command:string})];
async function execute(tool,args) {
  const c={turn:turn+1,tool,error:true};row.calls.push(c);
  const {path,allow}=permitted(tool,args);
  if(!allow)return ["Denied by fixture",false];
  if(tool==="bash"){
    const proc=spawnSync("/usr/bin/python3",["-I","check.py",args.command.split(" ").at(-1)],{
      cwd,timeout:15000,encoding:"utf8",env:{PATH:"/usr/bin:/bin"}});
    c.error=proc.status!==0;
    return [(proc.stdout||proc.stderr||"").slice(0,50000),!c.error];
  }
  const file=join(cwd,path);
  if(path===task.fault)return ["File not found: "+path,false];
  let data=await readFile(file,"utf8");
  if(tool==="read"){c.error=false;return [data,true];}
  if(tool==="write")data=args.content;
  else if(tool==="edit"){
    if(!Array.isArray(args.edits)||!args.edits.length)return ["Missing edits",false];
    for(const {oldText,newText} of args.edits){
      if(!oldText||data.split(oldText).length!==2||typeof newText!=="string")return ["Exact text not found or ambiguous",false];
      data=data.replace(oldText,()=>newText);
    }
  }else return ["Not available",false];
  if(typeof data!=="string"||data.length>50000)return ["Invalid content",false];
  await writeFile(file,data);c.error=false;return ["Updated "+path,true];
}
async function codex(){
  const dir=join(home,"codex");await mkdir(dir);
  const config=[
    'model = "gpt-6.2-sol"','model_provider = "local_eval"','model_reasoning_effort = "high"',
    'model_catalog_json = '+JSON.stringify(join(home,"catalog.json")),
    'web_search = "disabled"','approval_policy = "never"','sandbox_mode = "read-only"',
    '[features]','shell_tool = false','shell_snapshot = false','plugins = false','[agents]','enabled = false',
    '[model_providers.local_eval]','name = "Local evaluation"','wire_api = "responses"',
    'base_url = '+JSON.stringify(endpoint),'supports_websockets = false','request_max_retries = 0','stream_max_retries = 0'
  ];
  await writeFile(join(dir,"config.toml"),config.join("\n")+"\n");
  const proc=spawn(installation,["app-server","--stdio"],{cwd,env:{...process.env,CODEX_HOME:dir},stdio:["pipe","pipe","pipe"]});
  const pending=new Map();let next=0,done,last;
  function send(msg){proc.stdin.write(JSON.stringify(msg)+"\n");}
  function call(method,params){
    const p=Promise.withResolvers(),id=++next;pending.set(id,p);send({method,id,params});return p.promise;
  }
  const diag=process.env.EVAL_LOCAL;
  proc.stderr.on("data",d=>{if(diag)console.error("local-cli",d.toString().slice(0,330))});
  proc.on("exit",()=>{for(const p of pending.values())p.reject(Error("app-exit"));done?.reject(Error("app-exit"))});
  createInterface({input:proc.stdout}).on("line",async line=>{
    const {id,method,params:p,result,error}=JSON.parse(line);
    if(!method){
      const q=pending.get(id);pending.delete(id);
      if(error&&diag)console.error("local-rpc",error.message?.slice(0,380));
      return error?q?.reject(Error("app-protocol")):q?.resolve(result);
    }
    if(id!=null){
      if(method==="item/tool/call"){
        let res;try{res=await execute(p.tool,p.arguments);}catch{res=["File operation failed",false];}
        send({id,result:{contentItems:[{type:"inputText",text:res[0]}],success:res[1]}});
      }else{
        if(diag)console.error("unexpected",method);
        row.denied++;send({id,error:{code:-32601,message:"Not available"}});
      }
    }else if(method==="item/completed"&&p.item.type==="agentMessage"&&p.item.phase!=="commentary")last=p.item.text;
    else if(method==="turn/completed"){
      if(p.turn.status!=="completed"&&diag)console.error("local-completion",p.turn.error?.message?.slice(0,220));
      done?.resolve(p.turn.status);
    }
  });
  await call("initialize",{clientInfo:{name:"filo_eval",title:"Filo evaluation",version:"1.0.0"},capabilities:{experimentalApi:true}});
  send({method:"initialized",params:{}});
  const t=await call("thread/start",{cwd,ephemeral:true,model:modelId,modelProvider:"local_eval",allowProviderModelFallback:false,
    approvalPolicy:"never",sandbox:"read-only",dynamicTools:tools,environments:[]});
  assert.equal(t.model,modelId);assert.equal(t.reasoningEffort,"high");assert.equal(t.modelProvider,"local_eval");
  if(diag)console.error("local-start",t.model,t.reasoningEffort,t.instructionSources?.length);
  return {async ask(text){
    last=null;done=Promise.withResolvers();
    await call("turn/start",{threadId:t.thread.id,input:[{type:"text",text,textElements:[]}],model:modelId,effort:"high"});
    if(await done.promise!=="completed"||!last)throw Error("codex-incomplete");
    return last;
  },close(){proc.stdin.end();proc.kill("SIGTERM");}};
}
let session;
try{
  await mkdir(cwd);
  for(const [f,v] of Object.entries(task.initial))await writeFile(join(cwd,f),v);
  session=await ({pi,filo,codex})[which]();
  for(const prompt of task.inputs){
    const start=performance.now();
    let answer,err;
    try {answer=(await session.ask(prompt)).trim();}catch(e){err=e;}
    const ms=Math.round(performance.now()-start);
    if(!answer){row.failureMs=ms;throw err??Error("empty");}
    const disk=task.writable&&!task.project?{[task.writable]:await readFile(join(cwd,task.writable),"utf8")}:{};
    const verdict=task.project?measureTurn(task,turn,answer,cwd):measure(task,turn,answer,disk);
    const evidence=task.project?Object.fromEntries((await Promise.all(task.writable.map(async f=>[f,await readFile(join(cwd,f),"utf8")]))).filter(([f,v])=>v!==task.initial[f])):disk;
    row.turns.push({ms,answer,verdict,evidence});turn++;
    if(process.env.EVAL_LOCAL)break;
  }
}catch(e){
  row.error=["app-exit","app-protocol","codex-incomplete","filo-incomplete","pi-incomplete","empty"].includes(e.message)?e.message:"runner-failure";
  if(process.env.EVAL_LOCAL)console.error("local-failure",String(e.stack).slice(0,600));
}finally{await session?.close();}
process.stdout.write(JSON.stringify(row)+"\n",()=>process.exit(row.error?1:0));
