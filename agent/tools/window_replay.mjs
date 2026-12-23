// Run from the repository root with Node 24. The server is loopback-only and scripts every read.
// node agent/tools/window_replay.mjs "$(npm root -g)/@earendil-works/pi-coding-agent" /tmp/run.json
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const [sdk, output, arm, size, files] = process.argv.slice(2);
const file = i => "f"+i+".txt";
// Same fixture and synthetic token density as compaction_replay.mjs --cpt 1.6.
const contents = i => ("row "+i+" value="+(i*37%101)+" note="+"abcdefghij".repeat(3)+"\n").repeat(i%3 ? 40 : 340);
const tokens = obj => Math.ceil(JSON.stringify(obj).length/1.6);
const text = m => typeof m.content==="string" ? m.content : m.content?.map(x=>x.text).join("") ?? "";
const prompt = n => "约束：不要修改任何文件。逐个读取 f0.txt 到 f"+(n-1)+".txt 并检查内容，需要时重复读取。";
const summary = "## Goal\n检查文件\n## Constraints & Preferences\n不要修改文件\n## Completed Work\n已读部分文件\n## Current State\n继续检查\n## Blockers\nNone\n## Key Decisions\nNone\n## Pending User Asks\nNone\n## Critical Context & Relevant Files\n项目文本文件";

function fixture(total, n, rows) {
  let issued=0;
  return createServer(async (req,res)=>{
    try {
      assert.equal(req.method,"POST");
      const data=[];
      for await (const part of req) data.push(part);
      const {messages,tools=[],model}=JSON.parse(Buffer.concat(data));
      assert.equal(model,"probe");
      const pending=new Set();
      for (const m of messages) {
        if (m.role==="tool") assert(pending.delete(m.tool_call_id));
        else {
          assert.equal(pending.size,0);
          for (const a of m.tool_calls??[]) pending.add(a.id);
        }
      }
      assert.equal(pending.size,0);
      const isSummary=!tools.length || text(messages.at(-1)).startsWith("Create a handoff checkpoint");
      const input=tokens(messages)+tokens(tools);
      const replies=messages.filter(m=>m.role==="tool");
      rows.push({after:issued,summary:isSummary,input,
        full:replies.filter(m=>text(m).includes("abcdefghij")).length,
        refs:replies.filter(m=>text(m).includes("Output identical to visible session entry")).length,
        fallback:messages.some(m=>text(m).includes("Earlier records are available with the session_history tool"))});
      assert(rows.length<total*3);
      const read=!isSummary && issued<total;
      const delta=read ? {tool_calls:[{index:0,id:"call-"+(issued+1),type:"function",
        function:{name:"read",arguments:JSON.stringify({path:file(issued++%n)})}}]} : {content:isSummary?summary:"检查完成。"};
      const out=isSummary?80:30;
      const frames=[
        {choices:[{index:0,delta,finish_reason:null}]},
        {choices:[{index:0,delta:{},finish_reason:read?"tool_calls":"stop"}]},
        {choices:[],usage:{prompt_tokens:input,completion_tokens:out,total_tokens:input+out}},
      ];
      res.writeHead(200,{"Content-Type":"text/event-stream"});
      for (const frame of frames) res.write("data: "+JSON.stringify({id:"probe",object:"chat.completion.chunk",model,...frame})+"\n\n");
      res.end("data: [DONE]\n\n");
    } catch(e) { console.error(e); res.writeHead(400).end(); process.exitCode=1; }
  });
}

async function run(engine,window,n,total) {
  const home=await realpath(await mkdtemp(join(tmpdir(),"window-probe-")));
  const rows=[], server=fixture(total,n,rows);
  try {
    await mkdir(join(home,"project"));
    for (let i=0;i<n;i++) await writeFile(join(home,"project",file(i)),contents(i));
    await new Promise((ok,fail)=>server.once("error",fail).listen(0,"127.0.0.1",ok));
    const child=spawn(engine==="pi"?process.execPath:"bun",[import.meta.filename,sdk,
      "http://127.0.0.1:"+server.address().port+"/v1",engine,String(window),String(n)],
      {env:{PATH:process.env.PATH,HOME:home,TMPDIR:home,NO_PROXY:"127.0.0.1",LANG:"en_US.UTF-8"},
        timeout:120000,stdio:["ignore","ignore","inherit"]});
    const code=await new Promise((ok,fail)=>child.once("error",fail).once("exit",ok));
    assert.equal(code,0);
    const {paths,commits,policy}=JSON.parse(await readFile(join(home,"counts.json")));
    assert.deepEqual(paths,Array.from({length:total},(_,i)=>file(i%n)));
    assert.equal(rows.filter(r=>!r.summary).length,total+1);
    const result={engine,window,files:n,reads:total,commits,policy,rows};
    console.log(engine,window,n,total,commits,rows.filter(r=>r.summary).map(r=>r.after).join(","),
      Math.max(...rows.filter(r=>!r.summary).map(r=>r.input)),rows.at(-1).refs);
    return result;
  } finally {
    server.closeAllConnections(); server.close();
    await rm(home,{recursive:true,force:true});
  }
}

async function execute() {
  const home=await realpath(process.env.HOME),cwd=join(home,"project");
  assert(home===await realpath(tmpdir()) && home.includes("/window-probe-"));
  assert(/^http:\/\/127\.0\.0\.1:\d+\/v1$/.test(output));
  const provider="fixture",api="openai-completions",baseUrl=output;
  const spec={id:"probe",name:"probe",contextWindow:Number(size),maxTokens:4096,input:["text"]};
  const paths=[], expected=()=>file(paths.length%Number(files));
  let commits=0,policy;
  if (arm==="pi") {
    const agentDir=join(home,"pi");
    Object.assign(process.env,{PI_CODING_AGENT_DIR:agentDir,PI_CODING_AGENT_SESSION_DIR:join(home,"sessions"),PI_OFFLINE:"1"});
    await mkdir(agentDir);await mkdir(process.env.PI_CODING_AGENT_SESSION_DIR);
    const {ModelRuntime,createAgentSession,SessionManager,SettingsManager,createExtensionRuntime}=await import(pathToFileURL(join(sdk,"dist/index.js")).href);
    const runtime=await ModelRuntime.create({modelsPath:null,allowModelNetwork:false,refreshOnCreate:false});
    runtime.registerProvider(provider,{api,baseUrl,apiKey:"fixture",models:[{...spec,reasoning:false,cost:{input:0,output:0,cacheRead:0,cacheWrite:0}}]});
    const sm=SessionManager.inMemory(cwd),settings=SettingsManager.inMemory({retry:{enabled:false}});
    const {session}=await createAgentSession({cwd,agentDir,model:runtime.getModel(provider,spec.id),modelRuntime:runtime,
      thinkingLevel:"off",sessionManager:sm,settingsManager:settings,
      resourceLoader:{getExtensions:()=>({extensions:[],errors:[],runtime:createExtensionRuntime()}),getSkills:()=>({skills:[],diagnostics:[]}),
        getPrompts:()=>({prompts:[],diagnostics:[]}),getThemes:()=>({themes:[],diagnostics:[]}),getAgentsFiles:()=>({agentsFiles:[]}),
        getSystemPrompt:()=>undefined,getSystemPromptSource:()=>undefined,getAppendSystemPrompt:()=>[],getAppendSystemPromptSources:()=>[],
        extendResources:()=>{},reload:async()=>{}}});
    assert.equal(session.model.contextWindow,Number(size));
    policy=settings.getCompactionSettings(session.model);
    const original=session.agent.beforeToolCall;
    session.agent.beforeToolCall=async (ctx,signal)=>{
      if(ctx.toolCall.name!=="read"||ctx.args.path!==expected()) return {block:true,reason:"Only fixture reads allowed"};
      paths.push(ctx.args.path);
      return original?.(ctx,signal);
    };
    await session.prompt(prompt(Number(files)));
    for(let i=0;i<1000 && session.isCompacting;i++) await new Promise(ok=>setTimeout(ok,10));
    assert(!session.isCompacting);
    const entries=sm.getEntries();
    const results=entries.filter(e=>e.message?.role==="toolResult");
    assert.equal(results.length,paths.length);
    assert(results.every((e,i)=>!e.message.isError && text(e.message).includes(contents(i%Number(files)).trimEnd())));
    assert.equal(entries.filter(e=>e.message?.role==="assistant").at(-1).message.stopReason,"stop");
    commits=entries.filter(e=>e.type==="compaction").length;
    session.dispose();
  } else {
    assert.equal(arm,"filo");
    const {Core}=await import(pathToFileURL(resolve("core/core.js")).href);
    const core=new Core({binary:resolve("agent/target/debug/filo-agent"),dataDir:join(home,"data"),sessionsDir:join(home,"sessions")});
    const {onEvent,onRequest}=core.agent.handlers;
    const done=Promise.withResolvers();
    core.agent.handlers.onRequest=(r,reply)=>{
      if(r.method!=="tool/permission") return onRequest(r,reply);
      const p=r.params;
      const ok=p.tool==="read" && p.paths?.length===1 && p.paths[0]===join(cwd,expected());
      return reply.send({id:r.id,result:ok?{decision:"allow"}:{decision:"deny",reason:"Only fixture reads allowed"}});
    };
    core.agent.handlers.onEvent=e=>{
      const {method,params:p}=e;
      if(method==="tool/started") {assert.equal(p.tool,"read");paths.push(p.input.path)}
      if(method==="tool/completed") assert(!p.isError);
      if(method==="compaction/completed" && !p.error) commits++;
      const value=onEvent(e);
      if(method==="turn/settled" && p.threadId==="lead") done.resolve(p.status);
      return value;
    };
    const model={provider,id:spec.id};
    try {
      await core.start();
      await core.call("host/runtime/configure",{dispatch:{hub:{cwd:home,model},leadModel:model,workerModel:model,
        projects:[{id:"p",name:"Sample",cwd}],ptc:false,repeatFailureThreshold:2,workerLimit:2,approvalMode:"plan"},
        providers:[{id:provider,api,baseUrl,token:"fixture",headers:{},models:[{...spec,cost:{},thinkingLevelMap:{}}]}]});
      await core.call("ui/thread/start",{threadId:"lead",role:"act",projectId:"p",toolset:"basic"});
      await core.call("ui/thread/open",{threadId:"lead"});
      assert.equal((await core.agent.call("thread/stats",{threadId:"lead"})).context.window,Number(size));
      await core.call("ui/turn/start",{threadId:"lead",input:[{type:"text",text:prompt(Number(files))}],context:{sections:{}}});
      assert.equal(await done.promise,"done");
    } finally {await core.stop()}
  }
  await writeFile(join(home,"counts.json"),JSON.stringify({paths,commits,policy}));
}

if (arm) {await execute();process.exit(0)}
else {
  assert.equal(JSON.parse(await readFile(join(sdk,"package.json"))).version,"1.7.0");
  const outputRows=[];
  for (const [n,total] of [[10,80],[80,80],[128,128]]) {
    for (const w of n===10?[32768,262144,500000]:[262144,500000]) {
      for (const engine of ["filo","pi"]) outputRows.push(await run(engine,w,n,total));
    }
  }
  assert(!process.exitCode);
  await writeFile(output,JSON.stringify(outputRows),{flag:"wx"});
}
