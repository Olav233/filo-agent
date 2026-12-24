import { test, expect } from "bun:test";
import { mkdtemp, mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Core } from "../core.js";

const binary = process.env.FILO_TEST_AGENT;
const model = id => ({provider: "fixture", id});
const integration = test.skipIf(!binary);
const message = m => typeof m.content === "string" ? m.content : m.content.map(p => p.text).join("\n");
const tool = (name, args, content) => ({ tool_calls: [{ index: 0, id: "step-" + name,
  type: "function", function: { name, arguments: JSON.stringify(args) } }], content });
const read = path => tool("read", {path});

async function dispatch(lead, {worker, settings = {}, direct = false, toolset, steerAt, readDecision, files = {}, prompt = "Read the sample"} = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "filo-execution-")));
  const cwd = join(root, "sample");
  const requests = { hub: [], lead: [], worker: [] };
  const events = [], ui = [];
  let error;
  const server = Bun.serve({hostname:"127.0.0.1", port:0, async fetch(req) {
    try {
      const body = await req.json();
      const step = requests[body.model].push(body);
      const latest = body.messages.at(-1);
      let answer;
      if (body.model === "hub") {
        const ref = message(latest).match(/filo-user:[0-9a-f]{24}/)?.[0];
        answer = step === 1 ? tool("propose_requirement", {project:"p", requirement:"Read the sample",
          userMessageIds:[ref]}) : {content:"Sent."};
      } else {
        if (direct && step === steerAt) {
          await call("ui/turn/start",{threadId:"direct",input:[{type:"text",text:"Try once more."}],
            behavior:"steer",context:{sections:{}}});
        }
        const action = (body.model === "lead" ? lead : worker)[step-1];
        answer = typeof action === "function" ? await action(body) : action;
      }
      if (!answer) throw Error("Unexpected model request " + body.model + "/" + step);
      const {reason, ...delta} = answer;
      delta.tool_calls?.forEach((c,i)=>{ c.index=i; c.id += "-" + step + "-" + i; });
      const frames = [{choices:[{index:0,delta,finish_reason:null}]},
        {choices:[{index:0,delta:{},finish_reason:reason ?? (delta.tool_calls ? "tool_calls" : "stop")}]}];
      return new Response(frames.map(v => "data: " + JSON.stringify(v) + "\n\n").join("") + "data: [DONE]\n\n",
        {headers:{"Content-Type":"text/event-stream"}});
    } catch (e) {
      error = e;
      return new Response("fixture failed",{status:400});
    }
  }});
  const core = new Core({binary, dataDir:join(root,"state"), sessionsDir:join(root,"sessions"),
    emit:(method,params)=>ui.push({method,params})});
  const original = core.agent.handlers.onEvent;
  core.agent.handlers.onEvent = event => { events.push(event); return original(event); };
  if (readDecision) {
    const respond = core.agent.handlers.onRequest;
    core.agent.handlers.onRequest = (request, reply) => {
      if (request.method === "tool/permission" && request.params.tool === "read") {
        const result = readDecision(request.params);
        if (result) return reply.send({id:request.id,result});
      }
      return respond(request,reply);
    };
  }
  const call = (method,params={}) => core.call(method,params);
  async function waitFor(pick) {
    const deadline = Date.now()+6000;
    while(Date.now()<deadline) {
      if (error) throw error;
      const item=pick(direct ? ui : await call("ui/subscribe"));
      if(item) return item;
      await Bun.sleep(12);
    }
    throw Error("No dispatch result");
  }
  try {
    await mkdir(cwd);
    await writeFile(join(cwd, "ok.txt"), "1");
    await writeFile(join(cwd, "two.txt"), "2");
    for (const [name,text] of Object.entries(files)) await writeFile(join(cwd,name),text);
    await core.start();
    await call("host/runtime/configure",{
      dispatch:{hub:{cwd:root,model:model("hub")},leadModel:model("lead"),workerModel:model("worker"),
        projects:[{id:"p",name:"Sample",cwd}],...settings},
      providers:[{id:"fixture",api:"openai-completions",baseUrl:server.url.href,token:"fixture",headers:{},
        models:Object.keys(requests).map(id => ({id,name:id,contextWindow:32000,maxTokens:1024,input:["text"],cost:{},thinkingLevelMap:{}}))}]
    });
    if (direct) {
      await call("ui/thread/start",{threadId:"direct",role:"act",projectId:"p",...(toolset && {toolset})});
      await call("ui/thread/open",{threadId:"direct"});
      await call("ui/turn/start",{threadId:"direct",input:[{type:"text",text:prompt}],context:{sections:{}}});
      const ended = await waitFor(list=>list.find(e=>e.method==="turn/settled" && e.params.threadId==="direct"));
      expect(events.filter(e=>e.method==="turn/settled")).toHaveLength(worker ? 2 : 1);
      expect(ui.filter(e=>e.method==="turn/settled")).toHaveLength(1);
      expect(requests.lead).toHaveLength(lead.length);
      return {ended:ended.params, requests, events};
    }
    await call("ui/thread/start",{threadId:"hub",role:"hub"});
    await call("ui/turn/start",{threadId:"hub",input:[{type:"text",text:prompt}],context:{sections:{}}});
    const draft = await waitFor(s=>s.requests.find(q=>q.draft));
    const accepted = await call("ui/requirement/start",{requestId:draft.id});
    const row = await waitFor(s=>s.requirements.find(r=>r.id===accepted.id && r.delivery==="submitted"));
    const hub = await call("ui/thread/open",{threadId:"hub"});
    const report = hub.items.findLast(i=>i.kind==="user" && i.input[0]?.text?.startsWith("项目回报 "));
    expect(report.input[0].text).toContain(row.summary);
    expect(requests.lead).toHaveLength(lead.length);
    expect(requests.hub).toHaveLength(2);
    expect(events.filter(e=>e.method==="turn/settled" && e.params.threadId===row.leadThreadId)).toHaveLength(1);
    return {row,requests,events};
  } finally {
    await core.stop();
    server.stop(true);
    await rm(root,{recursive:true,force:true});
  }
}

integration("multi-file sources only appear in model text, with stable guidance before project data",async()=>{
  const reads={tool_calls:["two.txt","ok.txt","gone"].flatMap(path=>read(path).tool_calls)};
  const {requests,events}=await dispatch([reads,read("ok.txt"),{content:"done"}],{direct:true});
  const [first,after,single]=requests.lead;
  const system=first.messages.filter(m=>m.role==="system").map(message);
  expect(system[0]).toContain("Filo");
  expect(system[1]).toContain("run_worker");
  expect(system[1]).toContain("关键进展");
  expect(system[1]).not.toContain("复杂任务先公布");
  expect(first.tools.some(t=>t.function.name.startsWith("web_"))).toBe(false);
  for (const name of ["run_worker","read_worker_report","update_plan"]) {
    const description=first.tools.find(t=>t.function.name===name).function.description;
    expect(description.length).toBeGreaterThan(0);
    expect(system.join("\n")).not.toContain(description);
  }
  expect(system[2]).toContain("跨文件");
  expect(system[2]).toContain("同批");
  expect(system[3]).toStartWith("Working directory: ");
  expect(system[4]).toContain("项目地图");
  expect(first.tools.some(t=>t.function.name==="run_code")).toBe(false);
  const tools=after.messages.filter(m=>m.role==="tool");
  expect(tools.map(message).slice(0,2)).toEqual(["[two.txt]\n2","[ok.txt]\n1"]);
  expect(message(tools[2])).not.toContain("[gone]");
  expect(message(single.messages.at(-1))).toStartWith("1\n\n[The same read call");
  const raw=events.filter(e=>e.method==="tool/completed" && e.params.tool==="read" && !e.params.isError);
  expect(raw.map(e=>e.params.result.content[0].text).sort()).toEqual(["1","1","2"]);
}, 10_000);

integration("a finished edit refreshes the model copy without rewriting tool events",async()=>{
  const edit=tool("edit",{path:"ok.txt",edits:[{oldText:"1",newText:"278"}]});
  const {requests,events}=await dispatch([read("ok.txt"),edit,{content:"done"}],
    {direct:true,settings:{approvalMode:"edits"}});
  expect(message(requests.lead.at(-1).messages.at(-1))).toContain('latest full text: "278"');
  const completed=events.filter(e=>e.method==="tool/completed").map(e=>e.params);
  expect(completed.map(p=>p.tool)).toEqual(["read","edit"]);
  expect(completed[0].result.content[0].text).toBe("1");
  expect(completed[1].result.content[0].text).not.toContain("File updates");
}, 10_000);

integration("a complete replacement already in the model input is not sent twice",async()=>{
  const body="an exact replacement of the entire file\n".repeat(8);
  const edit=tool("edit",{path:"ok.txt",edits:[{oldText:"1",newText:body}]});
  const status=tool("session_history",{results:true,path:"ok.txt"});
  const {requests}=await dispatch([read("ok.txt"),edit,status,{content:"done"}],
    {direct:true,settings:{approvalMode:"edits"}});
  const confirmation=message(requests.lead[2].messages.at(-1));
  expect(confirmation).toContain("Updated");
  expect(confirmation).not.toContain("an exact replacement");
  expect(JSON.parse(message(requests.lead[3].messages.at(-1))).status).toBe("stale");
}, 10_000);

integration("direct project conversations flag incomplete answers without a second turn",async()=>{
  for(const ending of [{content:" "},{content:"cut",reason:"length"},{content:"",reason:"content_filter"}]) {
    const {ended,events}=await dispatch([ending],{direct:true});
    expect(ended.status).toBe("failed");
    expect(ended.error).toContain("不完整");
    expect(events.find(e=>e.method==="turn/settled").params.status).toBe("done");
  }
}, 15_000);

integration("steering after a failed call resets the streak in the same turn",async()=>{
  const {requests,ended}=await dispatch([read("missing.txt"),read("missing.txt"),read("missing.txt"),
    {content:"blocked"}],{direct:true,steerAt:2});
  expect(message(requests.lead[2].messages.at(-1))).toContain("Try once more.");
  expect(message(requests.lead[3].messages.at(-1))).not.toContain("failed");
  expect(ended.status).toBe("done");
}, 10_000);

integration("concurrent reads use call order and a disabled reminder never blocks tool use",async()=>{
  const reads=()=>({tool_calls:["gone","gone","ok.txt","gone"].flatMap(path=>read(path).tool_calls)});
  for (const repeatFailureThreshold of [0,2]) {
    const {requests}=await dispatch([reads(),{content:"blocked"}],{direct:true,settings:{repeatFailureThreshold}});
    const results=requests.lead[1].messages.filter(m=>m.role==="tool").map(message);
    expect(results).toHaveLength(4);
    expect(results[1].includes("failed 2 times")).toBe(repeatFailureThreshold===2);
    expect(results[2]).toBe("1");
    expect(results[3]).toBe(results[0]);
  }
},15_000);

integration("a final truncated or empty message never promotes a pre-tool progress note",async()=>{
  for (const ending of [{reason:"length",content:""}, {content:"  "}, {reason:"content_filter",content:""}]) {
    const {row} = await dispatch([tool("read",{path:"ok.txt"},"Reading now."),ending]);
    expect(row.status).toBe("failed");
    expect(row.summary).not.toContain("Reading now.");
    expect(row.summary).toContain(ending.reason==="length" ? "输出上限" : ending.reason ? "过滤" : "缺少最终");
  }
}, 25_000);

integration("unchanged read cycles warn once across reordered batches and respect new instructions",async()=>{
  const pair=i=>({tool_calls:(i%2?["./two.txt","ok.txt"]:["ok.txt","two.txt"]).flatMap(p=>read(p).tool_calls)});
  for (const [repeatFailureThreshold,steerAt] of [[2,undefined],[0,undefined],[2,2]]) {
    const {requests,events}=await dispatch([...Array.from({length:4},(_,i)=>pair(i)),{content:"OK"}],
      {direct:true,settings:{repeatFailureThreshold},steerAt});
    const raw=events.filter(e=>e.method==="tool/completed").map(e=>e.params);
    expect(raw).toHaveLength(8);
    expect(raw.every(x=>!x.isError && ["1","2"].includes(x.result.content[0].text))).toBe(true);
    const warnings=body=>body.messages.filter(m=>m.role==="tool" && message(m).includes("Repeated reads"));
    expect(warnings(requests.lead[2])).toHaveLength(0);
    expect(warnings(requests.lead.at(-1))).toHaveLength(repeatFailureThreshold && !steerAt ? 1 : 0);
  }
},20_000);

integration("large repeated reads retain both the compact reference and the loop warning",async()=>{
  const raw="x".repeat(3200);
  const pair=()=>({tool_calls:["two.txt","ok.txt"].flatMap(path=>read(path).tool_calls)});
  const {requests}=await dispatch([tool("write",{path:"ok.txt",content:raw}),pair(),pair(),pair(),
    tool("session_history",{results:true,path:"ok.txt"}),{content:"OK"}],
    {direct:true,settings:{approvalMode:"edits"}});
  const last=message(requests.lead[4].messages.at(-1));
  expect(last).toContain("Repeated reads");
  expect(last).toContain("Output identical");
  expect(last).not.toContain(raw);
  expect(JSON.parse(message(requests.lead[5].messages.at(-1))).text).toBe(raw);
},10_000);

integration("failure output, not just exit status, determines a stalled check after edits",async()=>{
  const check=()=>tool("bash",{command:"cat ok.txt; exit 1"});
  const write=value=>tool("write",{path:"ok.txt",content:value});
  const {requests,events}=await dispatch([check(),read("two.txt"),check(),write("new"),check(),
    read("ok.txt"),check(),read("two.txt"),check(),{content:"Still failing."}],
    {direct:true,settings:{approvalMode:"full"}});
  const results=requests.lead.at(-1).messages.filter(m=>m.role==="tool").map(message);
  expect(results.filter(s=>s.includes("unchanged failure"))).toEqual([results.at(-1)]);
  expect(results.at(-1)).toContain("new");
  const raw=events.filter(e=>e.method==="tool/completed" && e.params.tool==="bash");
  expect(raw).toHaveLength(5);
  expect(raw.every(e=>e.params.isError && e.params.result.details.exitCode===1)).toBe(true);
},12_000);

integration("returning to the same file versions warns, distinct revisions still go through",async()=>{
  const writes=["a","b","a","b","a","b","c"].map(content=>tool("write",{path:"ok.txt",content}));
  const {requests,events}=await dispatch([...writes,read("ok.txt"),{content:"done"}],
    {direct:true,settings:{approvalMode:"edits"}});
  const tools=requests.lead.at(-1).messages.filter(m=>m.role==="tool").map(message);
  expect(tools.map((s,i)=>s.includes("Repeated writes")?i:-1).filter(i=>i>=0)).toEqual([5]);
  expect(tools.at(-1)).toBe("c");
  expect(events.filter(e=>e.method==="tool/completed" && e.params.tool==="write" && !e.params.isError)).toHaveLength(7);
},10_000);

integration("project rules reach the direct session, the lead and its workers, but not the hub",async()=>{
  const files={"AGENTS.md":"Rule marker: MAPLE-41.","CLAUDE.md":"Unused marker: BIRCH-7."};
  const system=body=>body.messages.filter(m=>m.role==="system").map(message).join("\n");
  const {requests}=await dispatch([tool("run_worker",{kind:"readonly",task:"Read ok.txt."}),{content:"Done."}],
    {files,worker:[{content:"Read."}]});
  for (const role of ["lead","worker"]) {
    expect(system(requests[role][0])).toContain("MAPLE-41");
    expect(system(requests[role][0])).not.toContain("BIRCH-7");
  }
  expect(JSON.stringify(requests.hub)).not.toContain("MAPLE-41");
  const direct=await dispatch([{content:"Done."}],{files,direct:true});
  expect(system(direct.requests.lead[0])).toContain("MAPLE-41");
},20_000);

integration("a model command returns past a background process and explains its time limit",async()=>{
  const {requests,events}=await dispatch([tool("bash",{command:"sleep 3 & echo started"}),
    tool("bash",{command:"echo begun; sleep 20",timeout:0.3}),{content:"Done."}],
    {direct:true,settings:{approvalMode:"full"}});
  const [background,limited]=requests.lead.at(-1).messages.filter(m=>m.role==="tool").map(message);
  expect(background).toStartWith("started\n");
  expect(background).toContain("background process is still running");
  expect(limited).toStartWith("begun\n");
  expect(limited).toContain("timed out after 0.3 s");
  expect(events.filter(e=>e.method==="tool/completed").map(e=>e.params.isError)).toEqual([false,true]);
  const description=requests.lead[0].tools.find(t=>t.function.name==="bash").function.parameters.properties.timeout.description;
  expect(description).toBe("Seconds, default 300");
},10_000);

for (const direct of [true,false]) integration("worker checklist checks reads and duplicate or missing keys for " +
  (direct?"a direct":"a managed")+" lead",async()=>{
  const report="Conclusion.\nFILO_COVERAGE "+JSON.stringify([["v13","retail","ok.txt"],
    ["v13","retail","two.txt"],["v14","club","invalid.txt"],["v00","extra","ok.txt"]]);
  const {requests,events}=await dispatch([
    tool("run_worker",{kind:"readonly",task:"Trace sources.",expectedKeys:["v13","v14","v01"]}),
    body=>tool("read_worker_report",{ref:message(body.messages.at(-1)).match(/wr_[\w-]+/)[0]}),
    {content:"Missing evidence."},
  ],{direct,worker:[read("ok.txt"),read("invalid.txt"),{content:report}]});
  const receipt=message(requests.lead[1].messages.at(-1));
  expect(receipt).toContain("缺项");
  expect(receipt).toContain("v01");
  expect(receipt).toContain("重复编号");
  expect(receipt).toContain("重复关联键");
  expect(receipt).toContain("清单外");
  expect(receipt).toContain('无成功读取的编号["v13","v14"]');
  expect(receipt.split("无成功读取").at(-1)).not.toContain("ok.txt");
  expect(Buffer.byteLength(receipt)).toBeLessThanOrEqual(4000);
  expect(message(requests.lead[2].messages.at(-1))).toEndWith(report);
  const roles=body=>body.messages.filter(m=>m.role==="system").map(message).join("\n");
  expect(roles(requests.lead[0])).toContain("错配");
  for(const body of [requests.lead[0],requests.worker[0]]) {
    expect(roles(body)).toContain("验算");
    expect(roles(body)).toContain("取整");
    expect(roles(body)).toContain("键名");
  }
  expect(requests.worker[0].messages.map(message).join("\n")).toContain('["v13","v14","v01"]');
  expect(events.filter(e=>e.method==="tool/completed" && e.params.tool==="read")).toHaveLength(2);
},12_000);

integration("invalid worker keys never start a worker; malformed coverage retains the report",async()=>{
  const assign=expectedKeys=>tool("run_worker",{kind:"readonly",task:"Trace sources.",expectedKeys});
  const {requests,events}=await dispatch([assign(["a","a"]),assign(["a"]),{content:"Check manually."}],
    {direct:true,worker:[{content:"An ordinary answer without the requested table."}]});
  expect(requests.worker).toHaveLength(1);
  expect(events.filter(e=>e.method==="tool/completed" && e.params.tool==="run_worker")
    .map(e=>e.params.isError)).toEqual([true,false]);
  const result=message(requests.lead[2].messages.at(-1));
  expect(result).toContain("An ordinary answer");
  expect(result).toContain("无法核对清单");
  expect(result).toContain("wr_");
},10_000);

integration("a cut worker passes its partial result as an error; a complete blocked report is valid",async()=>{
  const content="Missing the second finding.";
  const {row,events,requests} = await dispatch([tool("run_worker",{kind:"readonly",task:"Inspect."}),{content}],
    {worker:[{reason:"length",content:"First finding"}]});
  expect(row.workers[0].status).toBe("failed");
  expect(events.find(e=>e.method==="tool/completed" && e.params.tool==="run_worker").params.isError).toBe(true);
  const result=message(requests.lead.at(-1).messages.at(-1));
  expect(result).toContain("输出上限");
  expect(result).toContain("First finding");
  expect(result).not.toContain("wr_");
  expect(row).toMatchObject({status:"done", summary:content});
  expect(requests.worker[0].tools.some(t=>t.function.name==="run_code")).toBe(false);
}, 10_000);

for (const direct of [true, false]) integration(`only the ${direct ? "direct" : "managed"} lead can page its worker's final answer`, async () => {
  const fact = "v19.sql:1 | v01 → v19 | 135 bp";
  const original = "调查🔎".repeat(300) + fact + "核对🗂".repeat(300);
  const prompt = "Only report fee T-284." + (direct ? '\n\n<file path="private.txt">\nATTACHMENT_BODY\n</file>' : "");
  let ref, offset;
  const {requests, events, row} = await dispatch([
    tool("run_worker", {kind:"readonly", task:"Investigate the source."}),
    body => {
      const receipt = message(body.messages.at(-1));
      expect(Buffer.byteLength(receipt)).toBeLessThanOrEqual(4000);
      expect(receipt).not.toContain(fact);
      expect(receipt).toContain("已节选");
      expect(receipt).not.toContain("preliminary");
      ref = receipt.match(/wr_[\w-]+/)[0];
      offset = Number(receipt.match(/offset=(\d+)/)[1]);
      expect(offset).toBeGreaterThan(0);
      expect(receipt.startsWith([...original].slice(0,offset).join(""))).toBe(true);
      return tool("read_worker_report", {ref, offset, limit:32});
    },
    body => {
      const page = message(body.messages.at(-1));
      expect(page.slice(page.indexOf("\n")+1)).toBe([...original].slice(offset,offset+32).join(""));
      expect(page).toContain("nextOffset="+(offset+32));
      return tool("read_worker_report", {ref, offset:offset+32});
    },
    body => {
      const page = message(body.messages.at(-1));
      expect(page).toContain(fact);
      expect(page).not.toContain("preliminary");
      expect(Buffer.byteLength(page)).toBeLessThanOrEqual(4000);
      return tool("read_worker_report", {ref, offset:[...original].length-4});
    },
    body => {
      const tail = message(body.messages.at(-1));
      expect(tail).not.toContain("nextOffset=");
      expect(tail.slice(tail.indexOf("\n")+1)).toBe([...original].slice(-4).join(""));
      return {content:"135 bp"};
    },
  ], {direct, prompt, settings:{approvalMode:"plan"},
    worker:[tool("read",{path:"ok.txt"},"preliminary"),{content:original}]});
  const offered = body => body.tools.some(t=>t.function.name==="read_worker_report");
  expect(requests.lead.every(offered)).toBe(true);
  expect([...requests.hub,...requests.worker].some(offered)).toBe(false);
  const brief = JSON.stringify(requests.worker[0].messages);
  expect(brief).toContain("T-284");
  expect(brief).not.toContain("ATTACHMENT_BODY");
  expect(events.filter(e=>e.method==="tool/completed" && e.params.tool==="read_worker_report" && !e.params.isError)).toHaveLength(3);
  if (row) {
    expect(row.workers[0].summary).not.toContain(ref);
    expect(row.workers[0].summary).not.toContain(fact);
    expect(row.summary).toBe("135 bp");
  }
}, 10_000);

integration("a report remains a snapshot after editing its source; current values require a fresh read",async()=>{
  const {requests,events}=await dispatch([
    tool("run_worker",{kind:"readonly",task:"Check ok.txt."}),
    tool("edit",{path:"ok.txt",edits:[{oldText:"1",newText:"210"}]}),
    body => {
      const receipt = message(body.messages.find(m=>m.role==="tool"));
      return tool("read_worker_report",{ref:receipt.match(/wr_[\w-]+/)[0]});
    },
    read("ok.txt"),
    {content:"210"},
  ],{direct:true,settings:{approvalMode:"edits"},worker:[read("ok.txt"),body=>({content:"ok.txt="+message(body.messages.at(-1))})]});
  const results=requests.lead.at(-1).messages.filter(m=>m.role==="tool").map(message);
  expect(results[2]).toContain("报告快照");
  expect(results[2]).toEndWith("ok.txt=1");
  expect(results[3]).toBe("210");
  expect(events.filter(e=>e.method==="tool/completed" && e.params.tool==="edit")).toHaveLength(1);
},10_000);

integration("a filtered worker answer never issues a reference or releases filtered text",async()=>{
  const {requests,events}=await dispatch([tool("run_worker",{kind:"readonly",task:"Check ok.txt."}),{content:"Blocked."}],
    {direct:true,worker:[{reason:"content_filter",content:"Filtered draft."}]});
  const result=message(requests.lead[1].messages.at(-1));
  expect(result).toContain("过滤");
  expect(result).not.toContain("Filtered draft");
  expect(result).not.toContain("wr_");
  expect(events.find(e=>e.method==="tool/completed" && e.params.tool==="run_worker").params.isError).toBe(true);
},10_000);

integration("repeated failures add feedback, keep every read, and reset on success",async()=>{
  const {requests,events}=await dispatch([read("missing.txt"),read("./missing.txt"),read("missing.txt"),
    read("ok.txt"),read("missing.txt"),{content:"blocked"}]);
  expect(requests.lead[0].tools.some(t=>t.function.name==="run_code")).toBe(false);
  const results = requests.lead.slice(1).map(r=>message(r.messages.at(-1)));
  expect(results[1]).toContain(results[0]);
  expect(results[1]).toContain("failed 2 times");
  expect(results[2]).toContain("Reconsider");
  expect(results[4]).toBe(results[0]);
  expect(events.filter(e=>e.method==="tool/completed" && e.params.tool==="read")).toHaveLength(5);
}, 10_000);

integration("project planning blocks writes, modifying workers and project map edits with the full tool list", async () => {
  const {requests} = await dispatch([
    tool("write", {path:"blocked.txt", content:"blocked"}),
    tool("run_worker", {kind:"modify",task:"Write a file"}),
    tool("update_project_map", {section:"conventions", content:"blocked"}),
    {content:"Read only"},
  ], {direct:true, settings:{approvalMode:"plan"}});
  expect(requests.worker).toHaveLength(0);
  expect(requests.lead[0].tools.map(t=>t.function.name)).toEqual(expect.arrayContaining(
    ["grep","find","ls","write","run_worker","update_project_map","update_plan"]));
  expect(message(requests.lead[1].messages.at(-1))).toMatch(/只读|denied|read.only/i);
  expect(message(requests.lead[2].messages.at(-1))).toContain("只能派发只读任务");
  expect(message(requests.lead[3].messages.at(-1))).toContain("不能修改项目地图");
}, 10000);

integration("explicit replay toolsets expose exactly their requested capabilities", async () => {
  const base = ["read","bash","edit","write"], search = ["grep","find","ls"];
  for (const [toolset, settings, expected] of [
    ["basic", {}, base], ["search", {}, [...base,...search]],
    ["basic", {approvalMode:"plan"}, ["read",...search]],
    ["search", {approvalMode:"plan"}, ["read",...search,"bash"]],
  ]) {
    const {requests} = await dispatch([{content:"done"}],{direct:true,toolset,settings});
    const body = requests.lead[0];
    expect(body.tools.map(t=>t.function.name).sort()).toEqual([...expected].sort());
    const prompt = body.messages.map(message).join("\n");
    expect(prompt).not.toMatch(/update_plan|run_worker|update_project_map|Web search tools/);
    expect(prompt).toContain("同轮提出");
    expect(prompt).not.toContain("run_code");
  }
}, 15000);

integration("compact mode cannot dispatch an undeclared worker", async () => {
  const blocked = await dispatch([tool("run_worker",{kind:"readonly",task:"blocked"}),{content:"done"}],
    {direct:true,toolset:"basic"});
  expect(blocked.requests.worker).toHaveLength(0);
  expect(blocked.requests.lead[1].messages.at(-1).role).toBe("tool");
});

integration("legacy settings cannot expose or execute run_code", async () => {
  const {requests, events} = await dispatch([tool("run_code",{code:"return 42"}),{content:"blocked"}],
    {direct:true, settings:{ptc:true}});
  expect(requests.lead[0].tools.some(t=>t.function.name==="run_code")).toBe(false);
  expect(message(requests.lead[1].messages.at(-1))).toContain("not available");
  expect(events.some(e=>e.params?.parentToolCallId)).toBe(false);
});
