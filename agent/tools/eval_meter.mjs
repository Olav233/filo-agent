// One clock boundary for both SDKs. Never persist request text, headers or response bodies.
import { createServer } from "node:http";
import { setTimeout as wait } from "node:timers/promises";
import { resolve } from "node:path";
export const readTools = ["read","grep","find","ls"];
export const flags = Object.fromEntries(["full","holdout","robust","probe-ls","pressure","smoke"]
  .map(k=>[k,{type:"boolean"}]).concat([["delay",{type:"string"}]]));
export function fixtureTools(task) {
  return (task.project ? !task.commands.length : !task.writable) ? readTools : ["read","bash","edit","write"];
}
export function searchAllowed(task, tool, cwd, path) {
  if (task.project || task.writable || !["grep","find","ls"].includes(tool)) return false;
  const dest=resolve(cwd,path||".");
  return dest===cwd || Object.keys(task.initial).some(f=>dest===resolve(cwd,f));
}
export function validate(opts,live) {
  if (!opts.full && ["holdout","robust","probe-ls","delay","pressure","smoke"].some(k=>opts[k]!==undefined))
    throw Error("Use --full for the paired evaluation");
  if (!opts.full) return;
  if (live && (opts["probe-ls"] || opts.delay!==undefined)) throw Error("Replay controls are offline only");
  if (opts.holdout && !opts.mixed || opts.robust && (opts.mixed || opts.project)
      || opts.pressure && !opts.horizon || opts["probe-ls"] && !opts.mixed)
    throw Error("Incompatible evaluation options");
  if (opts.delay!==undefined && !["0","300"].includes(opts.delay)) throw Error("Use --delay 0 or 300");
}
// The mock upstream accepts only a scripted SSE payload over loopback.
export async function mock(delay) {
  const server=createServer(async (req,res)=>{
    let raw="";
    req.setEncoding("utf8");
    for await(const chunk of req) raw+=chunk;
    if (delay) await wait(delay);
    res.writeHead(200,{"content-type":"text/event-stream"}).end(raw);
  });
  await new Promise((ok,fail)=>server.once("error",fail).listen(0,"127.0.0.1",ok));
  return {url:"http://127.0.0.1:"+server.address().port+"/v1",stop(){server.close(); server.closeAllConnections?.()}};
}
export async function meter(url,payload,signal,sample,origin) {
  const start=performance.now();
  sample.startMs=start-origin;
  const result=await fetch(url.toString().replace(/\/$/,"")+"/chat/completions",{
    method:"POST",redirect:"error",signal,headers:{"content-type":"application/json"},body:payload});
  sample.status=result.status;
  if (!result.ok) throw Error("Upstream error");
  const decoder=new TextDecoder();
  let raw="";
  for await (const bytes of result.body) {
    sample.firstByteMs??=performance.now()-start;
    raw+=decoder.decode(bytes,{stream:true});
  }
  raw+=decoder.decode();
  sample.ms=performance.now()-start;
  for (const line of raw.split("\n")) {
    if (!line.startsWith("data:") || line.includes("[DONE]")) continue;
    const {usage:u,choices}=JSON.parse(line.slice(5));
    for (const c of choices??[]) if(c.finish_reason) sample.finish=c.finish_reason;
    if (!u) continue;
    sample.input=u.prompt_tokens; sample.output=u.completion_tokens;
    sample.cacheRead=u.prompt_cache_hit_tokens??u.prompt_tokens_details?.cached_tokens??null;
    sample.uncachedInput=u.prompt_cache_miss_tokens??(sample.cacheRead==null?null:sample.input-sample.cacheRead);
  }
  return raw;
}
export async function measured({task,body,raw,sample,live,model,maxTokens,signal,start,mock,row,turn,step,reply,opts}) {
  const tools=(body.tools??[]).map(t=>t.function.name);
  if (step===1) row.tools=tools;
  sample.bytes=Buffer.byteLength(raw);
  sample.turn=turn+1;
  sample.summary=!!opts.horizon && !tools.length;
  const last=body.messages.findLastIndex(m=>m.role==="assistant");
  sample.hints=body.messages.slice(last+1).filter(m=>m.role==="tool" && /Repeated reads|unchanged failure|The same call has failed/i.test(JSON.stringify(m.content))).length;
  let payload;
  if (live) {
    payload=JSON.stringify({...body,model,temperature:0,max_tokens:maxTokens,stream:true,stream_options:{include_usage:true}});
  } else {
    let test=task;
    if (opts["probe-ls"] && !turn) test={...task,replay(ctx) {
      return !ctx.results.length?[["ls",{path:"."}]]:task.replay({...ctx,results:ctx.results.slice(1)});
    }};
    if (sample.summary) test={...task,replay:()=>task.summaryText??"Context summary"};
    payload=reply(test,body,turn,step,tools.includes("run_code"));
    if (opts.pressure && !sample.summary && turn===9 && !row.pressureInjected && payload.includes('"finish_reason":"stop"')) {
      // Simulate a near-full window. Both real compaction mechanisms must still run.
      row.pressureInjected=true;
      const usage={prompt_tokens:31600,completion_tokens:16,total_tokens:31616};
      payload=payload.replace("data: [DONE]","data: "+JSON.stringify({id:"replay",object:"chat.completion.chunk",model:body.model,choices:[],usage})+"\n\ndata: [DONE]");
    }
  }
  return meter(live??mock.url,payload,signal,sample,start);
}
