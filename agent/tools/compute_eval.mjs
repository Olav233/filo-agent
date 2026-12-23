// L6 uses a separate process for each arm. Never enable bash on the standard evaluation.
import {cases} from "./mixed_cases.mjs";
import {computeBank} from "./compute_bank.mjs";
import assert from "node:assert/strict";

const pi=process.argv.includes("--pi-root");
assert(process.argv.includes("--full") && process.argv.includes("--mixed"));
assert(!process.argv.some(x=>["--project","--holdout","--robust","--pressure","--horizon"].includes(x)));
cases.splice(0,cases.length,...computeBank);
if(pi) {
  const {registerHooks}=await import("node:module");
  const target=new URL("./pi_execution_eval.mjs",import.meta.url).href;
  // Apply the SDK override in memory only. Fail closed if the frozen driver changes.
  registerHooks({load(url,ctx,next){
    const result=next(url,ctx);
    if(url!==target)return result;
    let source=Buffer.from(result.source).toString();
    function replace(before,after){
      assert.equal(source.split(before).length,2);
      source=source.replace(before,after);
    }
    replace("...(opts.full && {tools:fixtureTools(task)}),",
      'tools:[...fixtureTools(task),"bash"],customTools:[api.createBashToolDefinition(cwd,{operations:operations(cwd,row),exposeSessionEnvironment:false})],');
    replace("[...fixtureTools(task)].sort()", '[...fixtureTools(task),"bash"].sort()');
    replace("const { toolCall, args } = ctx;",'const { toolCall, args } = ctx; if(toolCall.name==="bash") return original?.(ctx,signal);');
    replace("row.toolCalls = row.calls.length;",'if((row.isolatedBash?.length??0)!==row.calls.filter(x=>x.tool==="bash").length) throw Error("Bash isolation failed"); row.toolCalls=row.calls.length;');
    return {...result,source:'import {operations} from "./compute_bash.mjs";\n'+source};
  }});
  if(!process.argv.includes("--live"))for(const t of cases) {
    const replay=t.replay;
    t.replay=function(ctx){
      const action=replay.call(this,ctx);
      if(Array.isArray(action))return action;
      if(ctx.results.length===Object.keys(t.initial).length)return [["bash",{command:'python3 -c "print(7*13)"'}]];
      assert(ctx.results.at(-1).includes("91"));
      return action;
    };
  }
  await import("./pi_execution_eval.mjs");
} else await import("./execution_eval.mjs");
