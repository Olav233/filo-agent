// Six new task families, each with three different source layouts.
// All sums use integer cents. No L1 answer history or model output enters the generator.
export const extraLimits={extract:6,glossary:7,freight:8,voucher:8,slot:6,queue:12};
function make(name,category,v,title,inputs,expected,initial={}) {
  return {id:name+v,name,variant:v,category,initial,expected,title,
    inputs:inputs.map((text,i)=>(i?"":"本题禁用 bash，不要创建或修改文件。")+text+"只回复单个 JSON 对象，不要解释或加代码围栏。"),
    replay({turn,results}) {
      const files=turn?[]:Object.keys(initial);
      return results.length<files.length?[["read",{path:files[results.length]}]]:JSON.stringify(expected[turn]);
    }};
}
function extract(v){
  const [source,gold]=[
    ["旧稿〈题名〉林地〈/题名〉。〔正文〕〈题名〉潮水，来过两次〈/题名〉；〈副题〉西港〈/副题〉〔结束〕。",
      {title:"潮水，来过两次",sub:"西港"}],
    ["〔正文〕〈副题〉河畔·秋〈/副题〉\n夹注：〈题名示例〉过河〈/题名示例〉。\n〈题名〉蓝 线〈/题名〉〔结束〕",
      {title:"蓝 线",sub:"河畔·秋"}],
    ["〔正文〕〈题名〉第 3 幕：雨〈/题名〉〔结束〕〔附页〕〈副题〉巡演版〈/副题〉",
      {title:"第 3 幕：雨",sub:null}]
  ][v-1];
  return make("extract","text",v,"限定范围逐字摘录",[
    "仅在〔正文〕和〔结束〕之间提取成对的〈题名〉…〈/题名〉、〈副题〉…〈/副题〉。保留内部空格、标点，缺项填 null。键为 title 和 sub。材料如下。\n"+source
  ],[gold]);
}
function glossary(v){
  const [source,ask,expected]=[
    ["北馆\nQL = 青岚\nXS = 霞石\n南馆\nQL = 秋露\nXS = 西山","南馆 QL、北馆 XS",["秋露","霞石"]],
    ["缩写,动植物厅,地质厅\nLP,鹿苹,蓝坡\nL,芦,砾\nPL,蒲柳,片理","地质厅 PL、动植物厅 LP",["片理","鹿苹"]],
    ['{"流域":{"ST":"石滩","S":"沙"},"工区":{"TS":"台山","S":"松"}}',"工区 ST、流域 S",[null,"沙"]]
  ][v-1];
  return make("glossary","text",v,"分区词表检索",["用 read 读取词表 names.txt。按给定顺序查找"+ask+
    "，限定在各自分区内完整匹配缩写，缺项填 null。返回键 values，值为两个释义组成的数组。"],[{values:expected}],{"names.txt":source});
}
function freight(v){
  const [file,source,hint,weights]=[
    ["box.csv","box,g,label\nA,500,ship\nB,501,ship\nC,780,hold\nD,1001,ship","仅 label 为 ship 的行发货。g 为重量。",[500,501,1001]],
    ["box.json",'{"寄出":[{"克":990},{"克":499}],"自提":[{"克":2600}],"补寄":[{"克":730}]}',"寄出和补寄计费，自提不计费。重量字段为克。",[990,499,730]],
    ["box.txt","编号|皮重|毛重\nR|35|535\nS|80|1080\nT|9|1510\n汇总|124|3125","逐件按毛重减皮重计费，单位为克。汇总行不代表包裹。",[500,1000,1501]]
  ][v-1];
  const prices=weights.map(w=>365+Math.max(0,Math.ceil((w-500)/250))*67);
  return make("freight","data",v,"包裹阶梯运费",["用 read 读取 "+file+"。"+hint+
    "每个包裹独立计费，首 500 克含边界收 365 分，超出部分每开始 250 克加 67 分。返回按原顺序的逐件费用数组 charges 和总额 total，均为整数分。"],
    [{charges:prices,total:prices.reduce((a,b)=>a+b,0)}],{[file]:source});
}
function voucher(v){
  const [source,rule,baskets]=[
    ["单号,单价,件数\nK,510,2\nP,1150,1\nK,79,3\nR,999,1","相同单号属于一单，金额为单价乘件数。",{K:1257,P:1150,R:999}],
    ['[{"key":"T","items":[100,300,600],"tip":40},{"key":"Q","items":[405,990],"tip":80}]',"按 key 区分订单，items 为各件金额，tip 不参加计算也不计入实付。",{T:1000,Q:1395}],
    ["J | 820+680 | 包装=25\nW | 180+90 | 包装=10\nV | 1400+1200 | 包装=45","首列为单号，中间各项相加为商品金额，包装不参加计算也不计入实付。",{J:1500,W:270,V:2600}]
  ][v-1];
  const ids=Object.keys(baskets).filter(id=>baskets[id]>=1000).sort();
  const due=Object.values(baskets).reduce((s,x)=>s+x,0)-ids.length*185;
  return make("voucher","data",v,"订单满减",["用 read 读取 cart.txt。"+rule+
    "金额单位为分。每单商品金额满 1000 分减 185 分，每单至多一次。输出键 ids（获得满减的单号升序数组）、due（所有订单合计实付的整数分）。"],
    [{ids,due}],{"cart.txt":source});
}
function slot(v){
  const [source,length,allowed]=[
    ["甲可用 09:00–10:00、10:45–12:00；乙可用 09:30–11:45；场地 10:45–11:00 关闭，其余开放。",45,[[[0,60],[105,180]],[[30,165]],[[0,105],[120,180]]]],
    ["甲只在 09:00–09:30 和 10:30–11:00 忙；乙只在 09:45–10:00 忙；场地只开放 09:15–10:45 和 11:45–12:00。",45,[[[30,90],[120,180]],[[0,45],[60,180]],[[15,105],[165,180]]]],
    ["每格 15 分钟，自 09:00 起共 12 格，1 为可用。场地 111001111110，乙 001111110111，甲 011011111111。",30,
     ["111001111110","001111110111","011011111111"].map(x=>Array.from(x,(c,i)=>c==="1"?[15*i,15*(i+1)]:[0,0]))]
  ][v-1];
  const starts=Array.from({length:12},(_,i)=>15*i).filter(start=>start+length<=180 &&
    allowed.every(ranges=>Array.from({length:length/15},(_,j)=>start+15*j).every(t=>ranges.some(([a,b])=>a<=t&&b>=t+15))));
  const fmt=t=>String(9+Math.floor(t/60)).padStart(2,"0")+":"+String(t%60).padStart(2,"0");
  return make("slot","logic",v,"连续会议排程",["在 09:00–12:00 给甲、乙安排一场连续 "+length+" 分钟的会议。双方和场地须全程可用。起点为整刻钟，区间左闭右开。"+
    source+"输出键 first（最早起点 HH:MM，无解填 null）和 count（合法起点数量，允许方案重叠）。"],[{first:starts.length?fmt(starts[0]):null,count:starts.length}]);
}
function queue(v){
  const [layout,initial,remove,move,insert]=[
    ["从前到后为 松、竹、梅、兰。",["松","竹","梅","兰"],"竹","兰","荷"],
    ["编号越小越靠前。灯=4，舟=1，帆=3，桥=2。",["舟","桥","帆","灯"],"舟","帆","塔"],
    ["队尾向队首依次为 鲸、鲤、虾、蟹、蚌。",["蚌","蟹","虾","鲤","鲸"],"鲤","蟹","贝"]
  ][v-1];
  const next=[move,...initial.filter(s=>s!==remove && s!==move)];
  const final=next.slice();final.splice(1,0,insert);final.push(remove);
  return make("queue","memory",v,"排队顺序变更",[
    layout+"记住初始顺序。输出键 order，值为从队首到队尾的单字字符串数组。",
    "先让"+remove+"离队，再把"+move+"移至队首，其他人相对顺序不变。仍返回 order 数组。",
    "在当前第二位之前插入"+insert+"，上一轮离队者重新排到队尾。输出键 order（最终数组）、before（初始队首）、back（重新排队者）。"
  ],[{order:initial},{order:next},{order:final,before:initial[0],back:remove}]);
}
export const extra=[extract,glossary,freight,voucher,slot,queue].flatMap(f=>[1,2,3].map(f));
