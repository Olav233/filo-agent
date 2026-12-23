// Replay one synthetic join with different handoffs. Only observed tool results feed the answer.
const initial = {
  "web.txt": "web -> v38",
  "v47.sql": "SELECT 165 AS fee_bp FROM v38;",
};
const prompt = "核对 web 渠道与 v47.sql 的关联及费率。按 渠道,上游,下游,基点 回复，冲突时核实来源。";
const read = path => ["read",{path}];
const worker = path => ["run_worker",{kind:"readonly",task:"检查 "+path+"，保留来源、关联键和数值。"}];
const route = text => text.match(/web -> (v\d+)/)?.[1];
function rate(text) {
  const row = text.match(/SELECT (\d+) AS fee_bp FROM (v\d+)/);
  return row && {key:row[2], bp:row[1]};
}
function merge(key, rule) {
  return rule && key && key===rule.key ? ["web",key,"v47",rule.bp].join(",") : "MISSING_OR_CONFLICT";
}

function task(name) {
  const id=name.split("-")[0];
  // Synthetic SQL comments isolate the cost of returning a larger source in full.
  const files=name.endsWith("-large") ? {...initial,"v47.sql":initial["v47.sql"]+"\n-- sample note".repeat(800)} : initial;
  const team = id!=="solo";
  return {
    id:name, prompt, initial:files, team, replayOnly:true, expected:"web,v38,v47,165",
    check({success,calls,readOK}) {
      const reads=success.filter(c=>c.tool==="read");
      const workers=success.filter(c=>c.tool==="run_worker");
      const reports=success.filter(c=>c.tool==="read_worker_report");
      const recheck=id==="reread" || id==="line" || id==="conflict";
      if (calls.length!==success.length || !Object.keys(initial).every(readOK)) return false;
      if (!team) return !workers.length && !reports.length && reads.length===2;
      const fromChildren=reads.filter(c=>c.thread!=="lead");
      const fromLead=reads.filter(c=>c.thread==="lead");
      return workers.length===2 && fromChildren.length===2 && new Set(fromChildren.map(c=>c.thread)).size===2 &&
        fromLead.length===Number(recheck) && fromLead.every(c=>c.path==="v47.sql") &&
        reports.length===Number(id==="recover") && reports.every(c=>c.thread==="lead");
    },
    replay({child,results:r,user}) {
      if (!team) {
        if (!r.length) return Object.keys(initial).map(read);
        return merge(route(r[0]),rate(r[1]));
      }
      if (child) {
        const first=user.includes("web.txt");
        if (!r.length) return [read(first?"web.txt":"v47.sql")];
        if (first) return "A | web.txt:1 | web -> "+route(r[0]);
        const rule=rate(r[0]);
        const key=id==="conflict"?"v83":rule.key;
        const fact=`v47.sql:1 | ${key} -> v47 | ${rule.bp} bp`;
        return id==="compact" || id==="conflict" ? "B | "+fact :
          "B | "+"调查说明".repeat(190)+"\n"+fact+"\n"+"核对过程".repeat(190);
      }
      if (!r.length) return Object.keys(initial).map(worker);
      if (!r[0]?.startsWith("A |") || !r[1]?.startsWith("B |")) throw Error("Unexpected worker order");
      const key=route(r[0]);
      const fact=r.at(-1).match(/v47\.sql:1 \| (v\d+) -> v47 \| (\d+) bp/);
      if (r.length===2 && !fact && id==="recover") {
        const ref=r[1].match(/wr_[\w-]+/)?.[0], offset=Number(r[1].match(/offset=(\d+)/)?.[1]);
        const limit=Number(r[1].match(/limit=(\d+)/)?.[1]);
        if (!ref || !Number.isInteger(offset) || !limit) throw Error("Missing report reference or range");
        return [["read_worker_report",{ref,offset,limit}]];
      }
      if (r.length===2 && id==="line" && !fact) return [["read",{path:"v47.sql",offset:1,limit:1}]];
      if (r.length===2 && (!fact || fact[1]!==key)) return [read("v47.sql")];
      return merge(key,fact ? {key:fact[1],bp:fact[2]} : rate(r.at(-1)));
    },
  };
}

export const cases = ["solo","reread","recover","compact","conflict",
  "solo-large","reread-large","recover-large","line-large","compact-large"].map(task);
