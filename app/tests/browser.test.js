import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decide, installApproval } from "../src-tauri/desktop/approval.js";
import { installBrowser } from "../src-tauri/desktop/browser.js";
import tools from "../src-tauri/desktop/browser-tools.json";

test("browser tools use the approval matrix even with misleading annotations", () => {
  const inputTools = ["click","type","press","select","claim"];
  for (const {name} of tools) {
    for (const hint of [true,false]) {
      const result = ["plan","ask","edits","full"].map(mode => decide(mode,"mcp__filo_browser__"+name,{},hint));
      expect(result).toEqual(inputTools.includes(name) ? ["block","ask","ask","run"] : ["run","run","run","run"]);
    }
  }
});
test("a live session watches its switch, appends browser rules and requests approval with its observed URL", async () => {
  const dir = mkdtempSync(join(tmpdir(),"filo-browser-test-"));
  const flag = join(dir,"enabled"), hooks = new Map(), commands = new Map(), events = [];
  const pi = {
    on(event,handler) { hooks.set(event,[...(hooks.get(event)||[]),handler]); },
    registerCommand(name,cmd) { commands.set(name,cmd); },
    registerMcpServer(name,server) { events.push({name,server}); },
    unregisterMcpServer(name) { events.push({name}); },
    getAllTools:()=>[], getActiveTools:()=>[], setActiveTools() {},
  };
  const run = async (event,...args) => Promise.all((hooks.get(event)||[]).map(fn=>fn(...args)));
  const requests = [];
  const ctx = { hasUI:true,cwd:dir,ui:{setStatus(){},select(req){requests.push(JSON.parse(req));return "本会话内都允许";}} };
  try {
    installApproval(pi);
    installBrowser(pi,{FILO_BROWSER_SETTING:flag,FILO_BROWSER_SOCKET:"socket",FILO_BROWSER_HOST:"host",FILO_BROWSER_OWNER:"one",FILO_BROWSER_TOKEN:"fixture"});
    await run("session_start",{},ctx);
    expect(events).toEqual([]);
    writeFileSync(flag,"");
    await Bun.sleep(500);
    expect(events[0].server).toMatchObject({command:"host",args:["--filo-browser-mcp"],exposure:"hidden",timeout:60});
    expect(Object.keys(events[0].server.toolExposure)).toHaveLength(15);
    const prompts = await run("before_agent_start",{systemPrompt:"base"});
    expect(prompts.find(Boolean).systemPrompt).toContain("Snapshot first");
    await commands.get("pi-desktop-approval").handler("ask",ctx);
    await run("tool_result",{toolName:"mcp__filo_browser__snapshot",content:[{type:"text",text:"标签页 A · http://localhost/form\nform"}]});
    const event={toolName:"mcp__filo_browser__type",input:{tab_id:"A",ref:1,element:'textbox "Name"',text:"字".repeat(250)}};
    await run("tool_call",event,ctx);
    await run("tool_call",event,ctx);
    expect(requests).toHaveLength(1);
    expect(requests[0].browser).toEqual({action:"type",tab_id:"A",url:"http://localhost/form",element:'textbox "Name"',text:"字".repeat(200)});
    rmSync(flag);
    await Bun.sleep(500);
    expect(events.at(-1)).toEqual({name:"filo_browser"});
  } finally { await run("session_shutdown"); rmSync(dir,{recursive:true,force:true}); }
});
