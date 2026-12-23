// Offline wire-size comparison. The proposed dispatcher is data, never an
// executable tool. Keep the same set of definitions throughout each trajectory.
const bytes = value => Buffer.byteLength(JSON.stringify(value));
const names = ["web_search", "web_fetch", "update_project_map"];
const lookup = { type:"function", function:{
  name:"host_tool",
  description:"Omit arguments to inspect the schema. Supply arguments to call the named tool.",
  parameters:{type:"object",properties:{
    name:{type:"string",enum:names}, arguments:{type:"object"},
  },required:["name"],additionalProperties:false},
}};

function exchange(id, name, args, result) {
  return [
    {role:"assistant",content:null,tool_calls:[{id,type:"function",
      function:{name,arguments:JSON.stringify(args)}}]},
    {role:"tool",tool_call_id:id,content:result},
  ];
}

function trajectory(body, steps) {
  const request={...body,messages:[...body.messages]};
  let total=bytes(request);
  for(const pair of steps){
    request.messages.push(...pair);
    total+=bytes(request);
  }
  return {requests:steps.length+1,bytes:total};
}

export function measureDisclosure(body) {
  const specs=new Map(body.tools.map(t=>[t.function.name,t.function]));
  if (!names.every(n=>specs.has(n)) || specs.has(lookup.function.name))
    throw Error("Unexpected project lead tools");
  const candidate={...body,tools:[...body.tools.filter(t=>!names.includes(t.function.name)),lookup]};
  const args={
    web_search:{query:"fixture"}, web_fetch:{url:"https://example.invalid/"},
    update_project_map:{section:specs.get("update_project_map").parameters.properties.section.enum[0],content:"fixture"},
  };
  const uses={};
  for(const name of names) {
    const full=exchange("call",name,args[name],"OK");
    const find=exchange("lookup",lookup.function.name,{name},JSON.stringify(specs.get(name)));
    const invoke=exchange("call",lookup.function.name,{name,arguments:args[name]},"OK");
    uses[name]={full:trajectory(body,[full]),deferred:trajectory(candidate,[find,invoke])};
  }
  const initial=header=>({count:header.tools.length,toolBytes:bytes(header.tools),requestBytes:bytes(header)});
  return {mode:"simulated", full:initial(body), deferred:initial(candidate), uses};
}
