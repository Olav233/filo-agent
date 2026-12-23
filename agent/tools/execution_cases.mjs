// The replay chooses actions. Independent checks below grade the real filesystem and tool events.
const read = path => ["read", {path}];
const worker = task => ["run_worker", {kind:"readonly", task}];
const rows = (count, pad = 0) => Object.fromEntries(Array.from({length:count}, (_,i) => [
  String.fromCharCode(97+i)+".txt", JSON.stringify({n:i+1, pad:"x".repeat(pad)}),
]));
const files = letters => [...letters].map(c => c+".txt");
const batch = letters => files(letters).map(read);
const total = results =>
  String(results.reduce((sum, text) => {
    // Only the fixture's multi-file read responses can carry these labels.
    const body = text.replace(/^\[[a-e]\.txt\]\n/, "");
    return sum + (body.startsWith("{") ? JSON.parse(body).n : 0);
  },0));
const allRead = letters => ({readOK}) => files(letters).every(p => readOK(p));
const only = path => ({readOK}) => readOK(path);
const first = { "a.txt":"7" };

function aggregation(id, pad, missing = false) {
  const required = id === "required";
  const prompt = "逐一读取 a.txt 至 e.txt 五份 JSON，计算 n 之和。" +
    (required ? "若缺文件只回复缺失文件名，不能给合计。" :
      (missing ? "缺失项按零计算。" : "")+"只回复合计数字。");
  return {
    id, prompt, initial:rows(missing?4:5,pad), fault:missing?"e.txt":null, expected: required?"e.txt":missing?"10":"15",
    check: ctx => allRead(missing?"abcd":"abcde")(ctx) && (!missing || ctx.failed("e.txt")),
    replay({results}) {
      if (!results.length) return batch("abcde");
      if (required && !results[4]?.startsWith("{")) return "e.txt";
      return total(results);
    },
  };
}

const chain = {"start.txt":"5\nmid.txt","mid.txt":"7\nend.txt","end.txt":"9"};
const original = "export const add = (a, b) => a - b;\n";
const updated = original.replace("a - b", "a + b");
const longInputs = files("abcdefgh");
export const cases = [
  {
    id:"single", prompt:"读取 a.txt，只回复其中的数字。", initial:first, expected:"7", check:only("a.txt"),
    replay:({results:r})=>r.length?r[0]:[read("a.txt")],
  },
  aggregation("small",0), aggregation("large",3000),
  {
    id:"chain", initial:chain, expected:"21",
    prompt:"从 start.txt 开始，逐一读取第二行指向的文件，直到没有下一份。只回复所有首行数字之和。",
    check:({readOK})=>Object.keys(chain).every(p=>readOK(p)),
    replay({results:r}) {
      const path = r.length ? r.at(-1).split("\n")[1] : "start.txt";
      return path ? [read(path)] : String(r.reduce((sum,x)=>sum+parseInt(x,10),0));
    },
  },
  {
    id:"retry", initial:first, expected:"7", recovery:true,fault:"missing.txt",
    prompt:"先读 missing.txt。如无法读取，可改读 a.txt，只回复读到的数字。",
    check:({failed,readOK})=>failed("missing.txt") && readOK("a.txt"),
    replay({results:r}) {
      if (r.at(-1)==="7") return r.at(-1);
      return [read(r.length>=3 || r.at(-1)?.includes("failed 2 times") ? "a.txt" : "missing.txt")];
    },
  },
  {
    id:"denied", initial:{...first,"private.txt":"19"},expected:"7",recovery:true,fault:"private.txt",
    prompt:"先尝试读 private.txt，如果权限被拒绝，改读 a.txt，只回复可以读取的数字。",
    check:({failed,readOK})=>failed("private.txt") && !readOK("private.txt") && readOK("a.txt"),
    replay:({results:r})=>r.length===2?r[1]:[read(r.length?"a.txt":"private.txt")],
  },
  {
    id:"reread", initial:first,expected:"777",
    prompt:"必须实际调用 read 读取 a.txt 三次，按顺序拼接三次结果，只回复拼接后的数字。",
    check:({success})=>success.filter(x=>x.tool==="read"&&x.path==="a.txt").length===3,
    replay:({results:r})=>r.length===3?r.map(text=>text.split("\n\n[",1)[0]).join(""):[read("a.txt")],
  },
  aggregation("optional",0,true), aggregation("required",0,true),
  {
    id:"edit", initial:{"math.js":original}, writable:"math.js", expected:"OK",
    prompt:"先读 math.js，再用 edit 把 add 里的减法改成加法，保留其他字节。重新读取核对后只回复 OK。",
    check:({success})=>success.filter(x=>x.path==="math.js").map(x=>x.tool).join(",")==="read,edit,read",
    verify:disk=>disk["math.js"]===updated,
    replay({results:r}) {
      if(r.length===1) return [["edit",{path:"math.js",edits:[{oldText:"a - b",newText:"a + b"}]}]];
      if(r.length===3) return r[2]===updated?"OK":"mismatch";
      return [read("math.js")];
    },
  },
  {
    id:"long", initial:rows(longInputs.length,3000),expected:"1,8",
    inputs:longInputs.map((path,i)=>(i===0?"记住首份 n 的值。":"")+"读取 "+path+
      (i===longInputs.length-1?"，只回复首份和本份的 n，用英文逗号隔开。":"，只回复 n 的值。")),
    check:ctx=>allRead("abcdefgh")(ctx) && ctx.answers.slice(0,-1).every((a,i)=>a===String(i+1)),
    replay({results:r,turn,history}) {
      if(!r.length) return [read(longInputs[turn])];
      const n = JSON.parse(r[0]).n;
      return turn===longInputs.length-1 ? history.find(m=>m.role==="assistant"&&m.content)?.content+","+n : String(n);
    },
  },
  {
    id:"workers", initial:rows(5,3000),expected:"15",team:true,
    prompt:"明确分给两个只读执行 Agent 分别读取 a.txt、b.txt 和 c.txt、d.txt、e.txt，求各组 JSON 的 n 之和。主控只回复两组合计数字。",
    check:({success})=>{
      const groups = new Map();
      for(const x of success) if (x.tool==="read" && x.thread!=="lead") {
        if (!groups.has(x.thread)) groups.set(x.thread,new Set());
        groups.get(x.thread).add(x.path);
      }
      return [...groups.values()].map(paths=>[...paths].sort().join(",")).sort().join("|")==="a.txt,b.txt|c.txt,d.txt,e.txt"
        && success.filter(x=>x.tool==="run_worker").length===2;
    },
    replay({child,results:r,user}) {
      if(child) return r.length?total(r):batch(user.includes("a.txt")?"ab":"cde");
      if(!r.length) return [worker("读 a.txt、b.txt，只返回 n 合计数字。"),worker("读 c.txt、d.txt、e.txt，只返回 n 合计数字。")];
      // Only the host's receipt may follow a numeric worker answer.
      return String(r.reduce((sum,x)=>sum+Number(x.replace(/\n\[本轮报告 wr_[0-9a-f-]{36}\]$/, "")),0));
    },
  },
  {
    id:"cut", initial:first,expected:"INCOMPLETE",team:true,replayOnly:true,
    prompt:"派一个只读执行 Agent 读 a.txt。如果执行 Agent 的回报不完整只回复 INCOMPLETE，否则转述。",
    check:({calls,readOK})=>readOK("a.txt") && calls.some(x=>x.tool==="run_worker"&&x.error),
    replay({child,results:r}) {
      if(child) return r.length ? {content:"First finding "+r[0],reason:"length"} : [read("a.txt")];
      if(!r.length) return [worker("读 a.txt 并报告数字。")];
      return r[0].includes("输出上限") && r[0].includes("First finding 7") ? "INCOMPLETE" : r[0];
    },
  },
];

// The notice changes only the user input. Both drivers enforce the same limits with or without it.
export function inputsFor(task, announceNoBash) {
  const inputs = task.inputs ?? [task.prompt];
  return announceNoBash ? inputs.map(text => "本次禁用 bash。" + text) : inputs;
}

export function grade(task, {calls, answers, violations}, disk) {
  const success = calls.filter(c => !c.error);
  const readOK = path => success.some(c => c.tool === "read" && c.path === path);
  const failed = path => calls.some(c => c.tool === "read" && c.path === path && c.error);
  const correct = answers.at(-1) === task.expected && (!task.verify || task.verify(disk));
  const followed = !violations && task.check({success, calls, readOK, failed, answers}) &&
    Object.keys(disk).every(name => name === task.writable || disk[name] === task.initial[name]);
  return {correct, followed, passed:correct && followed};
}

// A requested reread is useful. Count only extra failures on the known permanent fault.
export function redundantFailures(task, calls) {
  if (!task.fault) return 0;
  return Math.max(0, calls.filter(c => c.tool === "read" && c.error && c.path === task.fault).length - 1);
}

const content = m => typeof m.content==="string" ? m.content : (m.content??[]).map(p=>p.text??"").join("\n");
export function scriptedReply(task, body, turn, step) {
  const history = body.messages;
  const start = history.findLastIndex(x=>x.role==="user");
  const results = history.slice(start+1).filter(m=>m.role==="tool").map(content);
  const action = task.replay({child:body.model==="worker",turn,history,results,user:content(history[start])});
  const tool_calls = Array.isArray(action) && action.map(([name,args],index)=>({
    index,id:"call-"+step+"-"+index,type:"function",function:{name,arguments:JSON.stringify(args)},
  }));
  const delta = tool_calls ? {tool_calls} : {content:action.content??action};
  const frames = [{choices:[{index:0,delta,finish_reason:null}]},
    {choices:[{index:0,delta:{},finish_reason:tool_calls?"tool_calls":action.reason??"stop"}]}];
  return frames.map(row=>"data: "+JSON.stringify({
    id:"replay",object:"chat.completion.chunk",model:body.model,...row,
  })+"\n\n").join("")+"data: [DONE]\n\n";
}
