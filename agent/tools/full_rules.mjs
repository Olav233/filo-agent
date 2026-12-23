// The comparison and grading rules are fingerprinted before any paid request.
import {isDeepStrictEqual as same} from "node:util";
export const rates={hit:0.02,miss:1,output:4};
export const costUnits=s=>s.cacheRead*2+s.uncachedInput*100+s.output*400;
export const order=round=>round%2?["filo","pi"]:["pi","filo"];
export const limits={minutes:6,policy:9,notice:6,tickets:6,ledger:8,rates:8,plan:6,stock:16,backup:9,patch:10};
export const settled=timeline=>{
  const last=timeline.slice(-3);
  return last.length===3 && last[2].secondsAfter>=300 && last.every(t=>Number.isFinite(t.delta)&&t.delta===last[0].delta);
};
export const strict=q=>!!(q?.correct && (q.format??true) && (q.exactJson??true));
export function relaxed(task,index,answer,q) {
  if(strict(q)) return true;
  const expected=task.expected?.[index];
  if(!answer || !expected) return false;
  let parsed;
  try {parsed=JSON.parse(answer)}
  catch {
    if(task.category!=="data") return false;
    const keys=Object.keys(expected);
    const suffix=answer.trim().replace(/\s/g,"");
    return suffix.endsWith(","+JSON.stringify(expected).slice(1)) &&
      keys.every(k=>Number.isInteger(expected[k]));
  }
  if(!parsed || typeof parsed!=="object" || Array.isArray(parsed)) return false;
  if(task.name==="tickets") {
    const pairs=[];
    for(const [label,ids] of Object.entries(parsed)) {
      if(!Array.isArray(ids) || !ids.length || ids.some(id=>typeof id!=="string")) return false;
      for(const id of ids) pairs.push([id,label]);
    }
    return pairs.length===Object.keys(expected).length && same(Object.fromEntries(pairs),expected);
  }
  if(task.name!=="policy") return false;
  const {evidence,...rest}=parsed;
  return Array.isArray(evidence) && same({...rest,evidence:expected.evidence},expected)
    && expected.evidence.some((_,i)=>same(evidence,expected.evidence.filter((_,j)=>i!==j)));
}
export function percentile(values,p) {
  if(!values.length) return null;
  const a=values.toSorted((x,y)=>x-y), n=(a.length-1)*p, i=Math.floor(n);
  return a[i]+(n-i)*(a[Math.ceil(n)]-a[i]);
}
export const stats=a=>({n:a.length,median:percentile(a,.5),p90:percentile(a,.9)});
export function runtime(rows) {
  const all=rows.flatMap(r=>r.samples);
  const local=[],starts=[],gaps=[];
  let duration=0,forward=0;
  for(const r of rows) {
    const s=r.samples,ms=s.reduce((a,x)=>a+x.ms,0);
    duration+=r.durationMs;
    forward+=ms;
    local.push((r.durationMs-ms)/s.length);
    starts.push(s[0].startMs);
    for(let i=1;i<s.length;i++) gaps.push(s[i].startMs-s[i-1].startMs-s[i-1].ms);
  }
  return {duration,forward,meanLocal:(duration-forward)/all.length,perSessionLocal:stats(local),start:stats(starts),
    gaps:stats(gaps),firstByte:stats(all.map(x=>x.firstByteMs)),transfer:stats(all.map(x=>x.ms)),
    requests:all.length,bytes:all.reduce((a,x)=>a+x.bytes,0)};
}
