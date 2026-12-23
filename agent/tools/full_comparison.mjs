// Section 11.2. Keep the L1 scoring function and bootstrap sampling units unchanged.
import {percentile} from "./full_rules.mjs";
const sum=a=>a.reduce((x,y)=>x+y,0);
const median=xs=>percentile(xs,.5);
const observed=rows=>rows.map(r=>(r.durationMs-sum(r.samples.map(x=>x.ms)))/r.samples.length);
const interval=a=>{
  a.sort((x,y)=>x-y);
  const at=q=>{
    const z=q*(a.length-1), i=Math.floor(z), j=Math.ceil(z);
    return Number.isFinite(a[i]) && Number.isFinite(a[j]) ? a[i]+(z-i)*(a[j]-a[i]) : null;
  };
  return [at(.025),at(.975)];
};
// Sampling indices on the paired data preserves both order effects and repeated measurements.
function sample(clusters,fns) {
  let seed=0x21cde401;
  const values=fns.map(()=>[]);
  const rows=Array(clusters.length);
  for(let b=0;b<10000;b++){
    for(let i=0;i<rows.length;i++){
      seed=(Math.imul(seed,1664525)+1013904223)>>>0;
      rows[i]=clusters[Math.floor(seed/2**32*clusters.length)];
    }
    for(let k=0;k<fns.length;k++)values[k].push(fns[k](rows));
  }
  return values.map(interval);
}
export function localAcceptance(data) {
  return Object.fromEntries(Object.entries(data).map(([delay,arms])=>{
    const a=observed(arms.filo),b=observed(arms.pi);
    const [ci]=sample(a.map((v,i)=>[v,b[i]]),[rows=>median(rows.map(t=>t[0]))-median(rows.map(t=>t[1]))]);
    return [delay,{difference:median(a)-median(b),ci,passed:ci[1]!==null&&ci[1]<=20}];
  }));
}
function correctUnit(a,b) {
  if(!a[1]||!b[1]||!b[0])return Infinity;
  return a[0]*b[1]/(a[1]*b[0]);
}
function unitBounds(pairs,bin) {
  const buckets=pairs.map(pair=>pair.map(rows=>{
    const keep=rows.filter(r=>!bin||r.bin===bin);
    return [sum(keep.map(r=>r.units)),sum(keep.map(r=>r.steps.filter(q=>q.strict).length))];
  }));
  const ratio=rows=>{
    const a=[0,0],b=[0,0];
    for(const [f,p] of rows)for(let j=0;j<2;j++) {a[j]+=f[j];b[j]+=p[j]}
    return correctUnit(a,b);
  };
  const point=ratio(buckets);
  if(!Number.isFinite(point))return {ratio:null,ci:null};
  const [ci]=sample(buckets,[ratio]);
  return {ratio:point,ci};
}
function fields(step){
  if(!step.delivered)return ["未交付"];
  if(step.strict)return [];
  const q=step.q??{};
  if(q.checks!=null)return [q.stage+" 隐藏验收失败 "+q.failures+"/"+q.checks];
  return [...new Set([...(q.missing??[]),...(q.extra??[]),...(q.incorrect??[]),
    ...(q.fileExact===false?["文件内容"]:[]),...(q.format===false||q.exactJson===false?["输出格式"]:[])])];
}
const passBound=(ci,threshold)=>ci?.[1]!=null?ci[1]<=threshold:null;
export function revise(r,rows,layer,local) {
  const [f,p]=[rows.filo,rows.pi].map(xs=>Map.groupBy(xs,t=>t.key));
  const pairs=[...f].map(([key,list])=>[list,p.get(key)]);
  const steps=pairs.flatMap(([a,b])=>a[0].steps.map((_,i)=>{
    const history=[a,b].map(rs=>rs.map(x=>x.steps[i]));
    const marks=history.map(xs=>xs.map(x=>x.strict));
    const diffs=marks[0].flatMap((v,j)=>v===marks[1][j]?[]:[{round:j+1,arm:v?"pi":"filo",fields:fields(history[v?1:0][j])}]);
    return {id:a[0].id,instance:a[0].instance,turn:i+1,topic:a[0].topic,category:a[0].category,marks,diffs};
  }));
  r.differences=steps.filter(s=>s.diffs.length);
  r.differentTasks=new Set(r.differences.map(s=>s.id)).size;
  r.differentTemplates=new Set(r.differences.map(s=>s.topic)).size;
  r.unit={all:unitBounds(pairs),short:unitBounds(pairs,"1–2"),medium:unitBounds(pairs,"3–10"),long:unitBounds(pairs,"11+")};
  const times=pairs[0][0].length;
  if(times===3) {
    const clusters=[...Map.groupBy(steps,s=>s.topic).values()];
    r.consistency={n:steps.length,templates:clusters.length};
    for(const mode of ["every","some"]) {
      const counts=clusters.map(xs=>[...([0,1].map(i=>xs.filter(x=>x.marks[i][mode](Boolean)).length)),xs.length]);
      // Normalize each arm to the observed step count when sampled templates differ in length.
      const scale=(xs,i)=>steps.length*sum(xs.map(x=>x[i]))/sum(xs.map(x=>x[2]));
      const metrics=[xs=>scale(xs,0),xs=>scale(xs,1),xs=>sum(xs.map(x=>x[0]-x[1]))];
      const [filoCI,piCI,diffCI]=sample(counts,metrics);
      r.consistency[mode]={filo:metrics[0](counts),pi:metrics[1](counts),diff:metrics[2](counts),filoCI,piCI,diffCI};
    }
  }
  r.acceptance={
    accuracy:r.accuracyPerRoundCI[0]>=-1,
    short:passBound(r.unit.short.ci,.8),
    long:["L3","L4"].includes(layer)?passBound(r.unit.all.ci,1):null,
    stable:r.consistency?r.consistency.every.diffCI[0]>=-1:null,
    local:Object.values(local).every(t=>t.passed), time:passBound(r.timeCI,1.25)
  };
}
