// Local replay only. Both strategies get exactly the same files and simulated inference delays.
const initial = {"a.txt":"A=11","b.txt":"B=23","route.txt":"subtotal.txt","subtotal.txt":"subtotal=7"};
const read = path => ["read",{path}];
const content = m => typeof m.content==="string" ? m.content : m.content.map(p=>p.text??"").join("\n");
const result = text => text.match(/(?:^|\n)(A|B|subtotal)=(\d+)/);
function task(background, overlap) {
  const worker = path => ["run_worker",{kind:"readonly",task:"读 "+path+" 并返回原始键值。",...(background && {background})}];
  const delays={request:30,slowWorker:overlap?520:0,leadAnalysis:overlap?220:0};
  return {
    id:(background?"async":"sync")+(overlap?"-overlap":"-short"),team:true,replayOnly:true,initial,delays,
    prompt:"分别派两个只读执行 Agent 核对 a.txt、b.txt。主控自行按 route.txt 指向的文件取小计，最后只回复三项之和。",
    expected:"41",
    delay({model,messages}) {
      const last=messages.at(-1);
      if (model==="worker" && last.role==="tool" && content(last).startsWith("A="))
        return delays.request+delays.slowWorker;
      if (model==="lead" && messages.filter(m=>m.role==="tool").length===3)
        return delays.request+delays.leadAnalysis;
      return delays.request;
    },
    replay({child,user,results:r}) {
      if (child) return r.length ? r[0] : [read(user.includes("a.txt")?"a.txt":"b.txt")];
      if (!r.length) return [worker("a.txt"),worker("b.txt"),read("route.txt")];
      if (r.length===3) {
        const path=r[2].match(/subtotal\.txt/)?.[0];
        if (!path) throw Error("Missing local route");
        return [read(path),...(background?[["collect_worker",{}]]:[])];
      }
      if (background && r.length===5) return [["collect_worker",{}]];
      const values=new Map(r.map(result).filter(Boolean).map(([,k,v])=>[k,Number(v)]));
      return String(values.get("A")+values.get("B")+values.get("subtotal"));
    },
    check({calls,success}) {
      const reads=success.filter(c=>c.tool==="read");
      const childReads=reads.filter(c=>c.thread!=="lead");
      return success.length===calls.length && reads.length===4 &&
        childReads.map(c=>c.path).sort().join(",")==="a.txt,b.txt" &&
        new Set(childReads.map(c=>c.thread)).size===2 &&
        reads.filter(c=>c.thread==="lead").map(c=>c.path).join(",")==="route.txt,subtotal.txt" &&
        success.filter(c=>c.tool==="run_worker").length===2 &&
        success.filter(c=>c.tool==="collect_worker").length===(background?2:0);
    },
  };
}
export const cases=[task(false,true),task(true,true),task(false,false),task(true,false)];
