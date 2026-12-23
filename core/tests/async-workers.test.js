import { expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Core } from "../core.js";

const binary = process.env.FILO_TEST_AGENT;
const integration = test.skipIf(!binary);
const model = id => ({ provider:"fixture", id });
const text = m => typeof m.content === "string" ? m.content : m.content.map(p=>p.text).join("\n");
const job = receipt => receipt.match(/wj_[\w-]+/)?.[0];
const assign = task => ["run_worker", { kind:"readonly", task, background:true }];
const collect = (action,job) => ["collect_worker", { action, job }];

async function waitFor(pick) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const value = await pick();
    if (value) return value;
    await Bun.sleep(8);
  }
  throw Error("Timed out waiting for a worker event");
}

// Hold each simulated model answer until the test releases it. No elapsed-time assertions.
async function scenario({hub=false,workerLimit=2}, run) {
  const root = await realpath(await mkdtemp(join(tmpdir(),"filo-async-")));
  const cwd = join(root,"project");
  const pending = [], events = [], ui = [];
  let seq = 0;
  const server = Bun.serve({hostname:"127.0.0.1",port:0,idleTimeout:0,async fetch(request) {
    const {model,messages,tools} = await request.json();
    const answer = Promise.withResolvers();
    const send = (delta,reason = delta.tool_calls ? "tool_calls" : "stop") => {
      const frames=[{choices:[{index:0,delta,finish_reason:null}]},{choices:[{index:0,delta:{},finish_reason:reason}]}];
      answer.resolve(new Response(frames.map(f=>"data: "+JSON.stringify(f)+"\n\n").join("")+"data: [DONE]\n\n",
        {headers:{"Content-Type":"text/event-stream"}}));
    };
    const toolsFor = (...calls) => send({tool_calls:calls.map(([name,args],index)=>({
      index,id:"call-"+(++seq),type:"function",function:{name,arguments:JSON.stringify(args)},
    }))});
    const last = text(messages.at(-1));
    if (model==="hub") {
      if (messages.at(-1).role==="tool") send({content:"Sent."});
      else toolsFor(["propose_requirement",{project:"p",requirement:"Check the project.",
        userMessageIds:[last.match(/filo-user:[0-9a-f]{24}/)[0]]}]);
    } else pending.push({model,last,messages,tools:tools.map(t=>t.function.name),
      finish:(content,reason)=>send({content},reason),call:toolsFor});
    return answer.promise;
  }});
  const core = new Core({binary,dataDir:join(root,"core"),sessionsDir:join(root,"sessions"),
    emit:(method,params)=>ui.push({method,params})});
  const {onEvent} = core.agent.handlers;
  core.agent.handlers.onEvent = event => { events.push(event); return onEvent(event); };
  const rpc = (method,params={}) => core.call(method,params);
  const configure = approvalMode=>rpc("host/runtime/configure",{
    dispatch:{hub:{cwd:root,model:model("hub")},leadModel:model("lead"),workerModel:model("worker"),
      projects:[{id:"p",name:"Project",cwd}],workerLimit,approvalMode},
    providers:[{id:"fixture",api:"openai-completions",baseUrl:server.url.href,token:"fixture",headers:{},
      models:["lead","worker","hub"].map(id=>({id,name:id,contextWindow:64000,maxTokens:4096,input:["text"],cost:{},thinkingLevelMap:{}}))}],
  });
  const next = (model="lead",task) => waitFor(()=>{
    const i=pending.findIndex(p=>p.model===model && (!task || p.last.includes(task)));
    return i<0 ? null : pending.splice(i,1)[0];
  });
  const start = (threadId,request) => rpc("ui/turn/start",{threadId,input:[{type:"text",text:request}],context:{sections:{}}});
  const snapshot = () => rpc("ui/subscribe");
  try {
    await mkdir(cwd);
    await writeFile(join(cwd,"local.txt"),"Independent lead finding.");
    await core.start();
    await configure("edits");
    const id=hub?"hub":"lead";
    await rpc("ui/thread/start",hub?{threadId:id,role:"hub"}:{threadId:id,role:"act",projectId:"p",toolset:"team"});
    await rpc("ui/thread/open",{threadId:id});
    await start(id,"Check two independent sources.");
    let leadId=id;
    if (hub) {
      const draft=await waitFor(async()=>(await snapshot()).requests.find(r=>r.draft));
      leadId=(await rpc("ui/requirement/start",{requestId:draft.id})).leadThreadId;
    }
    const settle = async status => {
      // Re-subscribing detaches the current view. Observe the live event first.
      if (!hub) await waitFor(()=>ui.find(e=>e.method==="turn/settled" && e.params.threadId===leadId));
      const state=await waitFor(async()=>{
        const s=await snapshot();
        if (s.threads.find(t=>t.threadId===leadId)?.status===status &&
            (!hub || s.requirements[0]?.delivery==="submitted")) return s;
      });
      expect(events.filter(e=>e.method==="turn/settled" && e.params.threadId===leadId)).toHaveLength(1);
      if (hub) expect(state.requirements[0].status).toBe(status);
      else expect(ui.filter(e=>e.method==="turn/settled" && e.params.threadId===leadId).map(e=>e.params.status)).toEqual([status]);
      return state;
    };
    const stopped = async () => {
      const workers=(await snapshot()).threads.filter(t=>t.role==="worker");
      expect(workers.length).toBeGreaterThan(0);
      for (const {threadId} of workers) {
        const view=await waitFor(async()=>{
          const state=await rpc("ui/thread/open",{threadId});
          if (!state.opened) return state;
        });
        expect(["starting","opening","running"]).not.toContain(view.status);
      }
    };
    const waiting = count=>waitFor(()=>events.filter(e=>e.method==="tool/started" && e.params.tool==="collect_worker").length>=count);
    const first=await next();
    expect(first.tools).toContain("collect_worker");
    await run({first,next,events,leadId,rpc,configure,settle,start,stopped,waiting});
  } finally {
    await core.stop();
    server.stop(true);
    await rm(root,{recursive:true,force:true});
  }
}

integration("managed steer wakes collect without losing the worker or forwarding private text",async()=>{
  await scenario({hub:true},async({first,next,settle,leadId,start,waiting})=>{
    first.call(assign("Initial check"));
    const worker=await next("worker"), lead=await next(), id=job(lead.last);
    lead.call(collect("wait",id));
    await waiting(1);
    await start(leadId,"Private direction: narrow the check.");
    const resumed=await next();
    expect(resumed.last).toContain("Private direction");
    resumed.call(["collect_worker",{job:id,action:"steer",message:"Read only the first line."}]);
    const received=await next();
    worker.finish("Original result.");
    const redirected=await next("worker");
    expect(redirected.last).toContain("Read only the first line.");
    expect(redirected.last).not.toContain("Private direction");
    redirected.finish("Updated result.");
    received.call(collect("wait",id));
    const final=await next();
    expect(final.last).toContain("Updated result.");
    final.finish("Verified.");
    await settle("done");
  });
},15000);

integration("async checklist compares reported branch IDs and labels in the lead turn only",async()=>{
  await scenario({},async({first,next,settle})=>{
    const trace=(task,expectedKeys)=>["run_worker",{task,expectedKeys,kind:"readonly",background:true}];
    first.call(trace("Retail branch",["v13"]),trace("Web branch",["v01"]));
    const queued=await next();
    const a=await next("worker","Retail branch"),b=await next("worker","Web branch");
    a.call(["read",{path:"local.txt"}]);
    const done=await next("worker");
    done.finish('A\nFILO_COVERAGE [["v13","retail","local.txt"]]');
    queued.call(collect());
    const firstReport=await next();
    expect(firstReport.last).toContain("wr_");
    expect(firstReport.last).not.toContain("无成功读取");
    expect(firstReport.last).not.toContain("无法核对清单");
    // 4,500 bytes of distinct rows exercise report truncation without triggering loop protection.
    const report = Array.from({length:450}, (_,i)=>"row "+String(i).padStart(5,"0")+"\n").join("");
    expect(Buffer.byteLength(report)).toBe(4500);
    b.finish(report+'\nFILO_COVERAGE [["v13","retail","local.txt"]]');
    firstReport.call(collect());
    const second=await next();
    expect(second.last).toContain("缺项");
    expect(second.last).toContain("v01");
    expect(second.last).toContain("重复编号");
    expect(second.last).toContain("重复关联键");
    expect(second.last).toContain("无成功读取");
    expect(second.last).toContain("offset=");
    expect(Buffer.byteLength(second.last)).toBeLessThanOrEqual(4000);
    second.finish("Investigate v01.");
    await settle("done");
  });
},15_000);

for (const hub of [false,true]) integration(`async ${hub?"managed":"direct"} lead works and collects B while A is still blocked`,async()=>{
  await scenario({hub},async({first,next,waiting,settle,events})=>{
    first.call(assign("Slow A"),assign("Fast B"));
    const queued=await next();
    const [a,b]=queued.messages.filter(m=>m.role==="tool").map(m=>job(text(m)));
    expect(a).toBeTruthy();
    expect(b).toBeTruthy();
    expect(a).not.toBe(b);
    const slow=await next("worker","Slow A"), fast=await next("worker","Fast B");
    expect(fast.tools).not.toContain("collect_worker");
    queued.call(["read",{path:"local.txt"}]);
    const local=await next();
    expect(local.last).toBe("Independent lead finding.");
    local.call(collect("poll"));
    const poll=await next();
    expect(poll.last).toContain("尚未完成");
    poll.call(collect());
    await waiting(2);
    fast.finish("调查".repeat(380)+"B | 165 bp"+"说明".repeat(380));
    const earlier=await next();
    expect(earlier.last).toContain(b);
    expect(earlier.last).not.toContain("165 bp");
    expect(Buffer.byteLength(earlier.last)).toBeLessThanOrEqual(4000);
    const ref=earlier.last.match(/wr_[\w-]+/)[0];
    earlier.call(["read_worker_report",{ref,offset:Number(earlier.last.match(/offset=(\d+)/)[1])}]);
    const recovered=await next();
    expect(recovered.last).toContain("B | 165 bp");
    recovered.call(collect("wait",a));
    await waiting(3);
    slow.finish("A | web -> v38");
    const later=await next();
    expect(later.last).toContain(a);
    expect(later.last).toContain("A | web");
    later.finish("Both checked.");
    const state=await settle("done");
    if(hub) expect(state.requirements[0].workers.map(w=>w.status)).toEqual(["done","done"]);
    const trace=events.filter(e=>e.method==="tool/completed" || e.method==="turn/settled")
      .map(({method,params:p})=>[p.threadId,p.tool??method,p.status??(p.isError?"error":"ok")]);
    if (process.env.FILO_ASYNC_DEMO) console.log(JSON.stringify({hub,trace}));
  });
},15000);

integration("async queue shares the limit, rejects writes, cancels individually and surfaces failed reports once",async()=>{
  await scenario({workerLimit:1},async({first,next,events,settle,waiting})=>{
    first.call(["run_worker",{kind:"modify",task:"Do not start",background:true}]);
    const rejected=await next();
    expect(rejected.last).toContain("只读");
    rejected.call(assign("Primary"),assign("Queued"),assign("Remaining"));
    const lead=await next();
    const [one,two,three]=lead.messages.filter(m=>m.role==="tool").slice(-3).map(m=>job(text(m)));
    const primary=await next("worker","Primary");
    lead.call(collect("cancel",two));
    const cancelled=await next();
    expect(cancelled.last).toContain(two);
    expect(cancelled.last).toContain("已撤回");
    cancelled.call(collect("cancel",one));
    const stopped=await next();
    expect(stopped.last).toContain("已撤回");
    primary.finish("Too late.");
    const remaining=await next("worker","Remaining");
    stopped.call(collect("wait",three));
    await waiting(3);
    remaining.finish("Partial evidence.","length");
    const partial=await next();
    expect(partial.last).toContain("输出上限");
    expect(partial.last).not.toContain("wr_");
    partial.call(collect("wait",three));
    const duplicate=await next();
    expect(duplicate.last).toContain("无效");
    duplicate.finish("One report failed.");
    await settle("done");
    expect(events.filter(e=>e.method==="turn/started" && e.params.threadId!=="lead")
      .map(e=>e.params.threadId)).toEqual(["lead-w1","lead-w3"]);
    expect(events.filter(e=>e.method==="tool/completed" && e.params.tool==="collect_worker")
      .map(e=>e.params.isError)).toEqual([false,false,true,true]);
  });
},15000);

for (const hub of [false,true]) integration(`early ${hub?"managed":"direct"} completion revokes uncollected work`,async()=>{
  await scenario({hub,workerLimit:1},async({first,next,settle,stopped,events,leadId})=>{
    first.call(assign("Running"),assign("Queued"));
    const child=await next("worker");
    (await next()).finish("All done.");
    const state=await settle("failed");
    if(hub) expect(state.requirements[0].summary).toContain("未收取");
    await stopped();
    child.finish("Ignored late answer.");
    expect(events.some(e=>e.method==="turn/started" && e.params.threadId===leadId+"-w2")).toBe(false);
  });
},15000);

integration("a different lead cannot collect, and revocation wakes a pending wait without publishing a late answer",async()=>{
  await scenario({},async({first,next,start,configure,rpc,waiting,stopped,events})=>{
    first.call(assign("Owner only"));
    const child=await next("worker");
    const owner=await next(), id=job(owner.last);
    await rpc("ui/thread/start",{threadId:"peer",role:"act",projectId:"p",toolset:"team"});
    await start("peer","Investigate.");
    (await next()).call(collect("wait",id));
    const peer=await next();
    expect(peer.last).toContain("无效");
    peer.finish("Denied.");
    owner.call(collect("wait",id));
    await waiting(2);
    await configure("plan");
    const denied=await next();
    expect(denied.last).toContain("失效");
    expect(denied.last).not.toContain("wr_");
    child.finish("Late.");
    denied.call(assign("Second"));
    const second=await next("worker");
    const wait=await next();
    wait.call(collect("wait",job(wait.last)));
    await waiting(3);
    await rpc("ui/turn/abort",{threadId:"lead"});
    await stopped();
    second.finish("Cancelled.");
    expect(events.filter(e=>e.method==="turn/settled" && e.params.threadId==="lead").map(e=>e.params.status)).toEqual(["aborted"]);
  });
},15000);

integration("a completed result frees its slot before collection and an explicit wait leaves earlier results for poll",async()=>{
  await scenario({workerLimit:1},async({first,next,waiting,settle})=>{
    first.call(assign("First"),assign("Second"));
    const accepted=await next();
    const [one,two]=accepted.messages.filter(m=>m.role==="tool").map(m=>job(text(m)));
    (await next("worker","First")).finish("First result.");
    const second=await next("worker","Second");
    accepted.call(collect("wait",two));
    await waiting(1);
    second.finish("Second result.");
    const result=await next();
    expect(result.last).toContain(two);
    expect(result.last).toContain("Second result.");
    result.call(collect("poll"));
    const earlier=await next();
    expect(earlier.last).toContain(one);
    expect(earlier.last).toContain("First result.");
    earlier.finish("Done.");
    await settle("done");
  });
},15000);

integration("stopping a managed requirement cancels its waiter, live worker and queue together",async()=>{
  await scenario({hub:true,workerLimit:1},async({first,next,rpc,waiting,stopped,events,leadId})=>{
    first.call(assign("Wait"),assign("Queued"));
    const child=await next("worker");
    (await next()).call(collect());
    await waiting(1);
    const {requirements:[row]}=await rpc("ui/subscribe");
    const ended=await rpc("ui/requirement/stop",{requirementId:row.id});
    expect(ended.status).toBe("stopped");
    expect(ended.workers.map(w=>w.status)).toEqual(["stopped","stopped"]);
    await stopped();
    child.finish("Too late.");
    expect(events.some(e=>e.method==="turn/started" && e.params.threadId===leadId+"-w2")).toBe(false);
  });
},15000);

integration("steer releases a synchronous read for later collection in the same managed turn",async()=>{
  await scenario({hub:true},async({first,next,start,leadId,settle})=>{
    first.call(["run_worker",{kind:"readonly",task:"Read the sample"}]);
    const worker=await next("worker");
    await start(leadId,"Continue with the independent result.");
    const resumed=await next();
    const receipt=resumed.messages.find(m=>m.role==="tool");
    const id=job(text(receipt));
    expect(id).toBeTruthy();
    expect(resumed.last).toContain("Continue with the independent result.");
    worker.finish("Independent answer.");
    resumed.call(collect("wait",id));
    const final=await next();
    expect(final.last).toContain("Independent answer.");
    final.finish("Result checked.");
    await settle("done");
  });
},15000);

integration("managed steer prevents the old model response from starting a new tool batch",async()=>{
  await scenario({hub:true},async({first,next,start,leadId,settle,events,rpc})=>{
    const row=(await rpc("ui/subscribe")).requirements[0];
    await expect(rpc("ui/turn/start",{threadId:leadId,managed:"older-round",behavior:"steer",
      input:[{type:"text",text:"Stale"}],context:{sections:{}}})).rejects.toThrow();
    await start(leadId,"Only explain. Do not start another task.");
    first.call(assign("Outdated task"));
    const resumed=await next();
    expect(resumed.last).toContain("Only explain");
    expect(resumed.messages.filter(m=>m.role==="tool").map(text).join(" ")).toContain("skipped");
    expect(events.some(e=>e.method==="turn/started" && e.params.threadId.startsWith(leadId+"-w"))).toBe(false);
    resumed.finish("Explained.");
    const state=await settle("done");
    expect(state.requirements.find(r=>r.id===row.id).workers).toHaveLength(0);
  });
},15000);
