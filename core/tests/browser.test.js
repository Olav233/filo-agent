import { expect, test } from "bun:test";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Core } from "../core.js";
import { RpcPeer } from "../rpc.js";

const agent = process.env.FILO_TEST_AGENT;
const browser = process.env.FILO_TEST_BROWSER_SERVICE;
const prefix = "mcp__filo_browser__";
const display = value => typeof value === "string" ? value : value.map(part => part.text).join("\n");
const tabId = text => text.match(/^标签页 (\S+) · /m)[1];
function jpegSize(base64) {
  const bytes = Buffer.from(base64, "base64");
  const sof = bytes.indexOf(Buffer.from([0xff, 0xc0]));
  expect(sof).toBeGreaterThan(0);
  return [bytes.readUInt16BE(sof + 7), bytes.readUInt16BE(sof + 5)];
}
const toolRef = (text, label) => Number(text.split("\n").find(line => line.includes(label)).match(/\[(\d+)\]/)[1]);

test.skipIf(!browser)("viewport simulation can return to the original window size", async () => {
  const fixture = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch: () => new Response(`<!doctype html><meta name="viewport" content="width=device-width">
      <style>body{margin:0}section{box-sizing:border-box;height:100vh;padding:40px}
        section+section{background:#bde}input{width:32px;height:32px}
        span{position:relative}i{position:absolute;inset:0;z-index:2;background:white}</style>
      <section><button id="size"></button></section>
      <section><label><input type="checkbox">Confirm</label>
        <label><input type="checkbox" onclick="event.preventDefault();document.querySelector('output').textContent=++window.clicks">Cancelled</label>
        <output></output>
        <span><button>Covered</button><i>Overlay</i></span></section><script>
      window.clicks = 0;
      function report() { document.querySelector("button").textContent = "Size " + innerWidth + "x" + innerHeight; }
      report(); addEventListener("resize", report);
      </script>`, { headers: { "content-type": "text/html" } }),
  });
  const { spawn } = await import("node:child_process");
  const child = spawn(browser, ["--filo-browser-standalone", "--headless"], { stdio: ["pipe", "pipe", "inherit"] });
  const exited = new Promise(resolve => child.once("exit", resolve));
  const peer = new RpcPeer(child.stdout, child.stdin);
  const call = async (name, args) => {
    const result = await peer.request("tools/call", { name, arguments: args }, 35_000);
    if (result.isError) throw new Error(result.content[0].text);
    return result.content[0].text;
  };
  try {
    await peer.request("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "filo-size", version: "1" } });
    const tab_id = tabId(await call("open", { url: fixture.url.href }));
    const original = (await call("snapshot", { tab_id })).match(/Size \d+x\d+/)[0];
    for (const [preset, text] of [["mobile", "Size 390x844"], ["auto", original]]) {
      await call("viewport", { tab_id, preset });
      await call("wait", { tab_id, text });
      expect(await call("snapshot", { tab_id })).toContain(text);
      if (preset === "mobile") {
        const shot = async (args = {}) => {
          const result = await peer.request("tools/call", { name: "screenshot", arguments: { tab_id, ...args } }, 10_000);
          expect(result.content[1]?.type).toBe("image");
          return result.content[1].data;
        };
        const top = await shot();
        await call("scroll", { tab_id, direction: "down", amount: 844 });
        const scrolled = await shot();
        expect(jpegSize(scrolled)).toEqual([390, 844]);
        expect(scrolled === top).toBe(false);
        expect((await shot()) === scrolled).toBe(true);
        await shot({ full_page: true });
        expect((await shot()) === scrolled).toBe(true);
        const click = (role, name) => call("locator", { tab_id, origin: fixture.url.origin, role, name, action: "click" });
        await expect(click("button", "Covered")).rejects.toThrow("目标被遮挡");
        await click("checkbox", "Confirm");
        expect(await call("snapshot", { tab_id })).toMatch(/checkbox "Confirm".*checked="true"/);
        expect((await shot()) === scrolled).toBe(false);
        await expect(click("checkbox", "Cancelled")).rejects.toThrow("复选框状态未变化");
        const cancelled = await call("snapshot", { tab_id });
        expect(cancelled).toMatch(/checkbox "Cancelled".*checked="false"/);
        expect(cancelled).toContain('StaticText "1"');
      }
    }
  } finally {
    peer.close();
    child.stdin.end();
    await fixture.stop(true);
    expect(await exited).toBe(0);
  }
}, 45_000);

test.skipIf(!browser)("browser MCP returns link URLs and continues the same truncated snapshot", async () => {
  const fixture = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch: () => new Response("<!doctype html><title>Long local fixture</title><base href='/guide/'>" +
      Array.from({ length: 340 }, (_, i) =>
        '<a href="' + i + '">' + i + " " + "Local reference ".repeat(10) + "</a>").join(" "),
      { headers: { "content-type": "text/html" } }),
  });
  // Use the same node stream-backed peer used by Core.
  const { spawn } = await import("node:child_process");
  const process = spawn(browser, ["--filo-browser-standalone", "--headless"], { stdio: ["pipe", "pipe", "inherit"] });
  const exited = new Promise(resolve => process.once("exit", resolve));
  const peer = new RpcPeer(process.stdout, process.stdin);
  const call = async (name, args) => {
    const result = await peer.request("tools/call", { name, arguments: args }, 35_000);
    return { text: result.content[0].text, failed: Boolean(result.isError) };
  };
  try {
    await peer.request("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "filo-fixture", version: "1" } });
    const opened = await call("open", { url: fixture.url.href });
    expect(opened.failed).toBe(false);
    const tab_id = tabId(opened.text);
    const first = await call("snapshot", { tab_id });
    expect(first.text).toContain('href="' + fixture.url.origin + '/guide/0"');
    const cursor = first.text.match(/cursor=([0-9a-f-]+)/)[1];
    let next = first;
    let count = 0;
    let reported;
    let seen = 0;
    do {
      count++;
      const shown = next.text.match(/^\s*\[\d+\] /gm)?.length ?? 0;
      seen += shown;
      const remaining = next.text.match(/已截断 (\d+) 个节点/);
      if (reported !== undefined) expect(Number(remaining?.[1] ?? 0)).toBe(reported - shown);
      if (!remaining) break;
      reported = Number(remaining[1]);
      next = await call("snapshot", { tab_id, cursor: next.text.match(/cursor=([0-9a-f-]+)/)[1] });
      expect(next.failed).toBe(false);
    } while (count < 30);
    expect(next.text).toContain('href="' + fixture.url.origin + '/guide/339"');
    expect((await call("snapshot", { tab_id, cursor })).failed).toBe(true);
    const wrongSite = await call("locator", {
      tab_id, origin: fixture.url.origin.replace("127.0.0.1", "localhost"),
      role: "link", name: "0 " + "Local reference ".repeat(10).trim(), action: "wait",
    });
    expect(wrongSite.text).toContain("标签页网站已变化");
    const fresh = await call("snapshot", { tab_id });
    const stale = fresh.text.match(/cursor=([0-9a-f-]+)/)[1];
    await call("open", { tab_id, url: new URL("/again", fixture.url).href });
    expect((await call("snapshot", { tab_id, cursor: stale })).failed).toBe(true);
    console.log(`Chrome snapshot: ${seen} nodes over ${count} pages; final link and stale cursors verified.`);
  } finally {
    peer.close();
    process.stdin.end();
    await fixture.stop(true);
    expect(await exited).toBe(0);
  }
}, 45_000);

test.skipIf(!agent || !browser)("core authorizes each page action including locator actions without a script", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "filo-browser-core-")));
  const setting = join(root, "browser.enabled");
  await writeFile(setting, "");
  const events = [];
  const requests = new Map();
  const submissions = [];
  let blocked = 0;
  let baselineTab;
  let submitted;
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname;
      if (path === "/tall") {
        return new Response('<!doctype html><meta name="viewport" content="width=device-width">' +
          '<body style="margin:0;height:10000px;background:linear-gradient(white,navy)">Mobile layout</body>',
          { headers: { "content-type": "text/html" } });
      }
      if (path === "/form") {
        return new Response(`
          <!doctype html><title>Local Filo form</title>
          <label for="name">Name</label><input id="name" value="Old value">
          <button id="continue">Continue</button>
          <button id="blocked">Blocked</button>
          <script>
          document.getElementById("blocked").onclick = () => fetch("/blocked");
          document.getElementById("continue").onclick = () => {
            const name = document.getElementById("name").value;
            document.getElementById("continue").remove();
            setTimeout(() => {
              const button = document.createElement("button");
              button.innerText = "Submit";
              button.onclick = async () => {
                await fetch("/submit?name=" + encodeURIComponent(name));
                button.replaceWith(document.createTextNode("Submitted " + name));
              };
              document.body.append(button);
            }, 600);
          };
          </script>`, { headers: { "content-type": "text/html" } });
      }
      if (path === "/submit") {
        submissions.push(new URL(request.url).searchParams.get("name"));
        return new Response("ok");
      }
      if (path === "/blocked") {
        blocked++;
        return new Response("ok");
      }
      if (request.method !== "POST") return new Response(null, { status: 404 });
      const raw = await request.text();
      const body = JSON.parse(raw);
      const record = requests.get(body.model) ?? [];
      const previous = body.messages.at(-1);
      const result = previous?.role === "tool" ? display(previous.content) : "";
      const url = new URL("/form", request.url).href;
      const plan = body.model === "deepseek-flash" ? [
        () => [prefix + "open", { url: new URL("/tall", request.url).href }],
        () => { baselineTab = tabId(result); return [prefix + "viewport", { tab_id: baselineTab, preset: "mobile" }]; },
        () => [prefix + "screenshot", { tab_id: baselineTab, full_page: true }],
        () => [prefix + "screenshot", { tab_id: baselineTab, clip: { x: 0, y: 9600, width: 390, height: 400 } }],
        () => [prefix + "screenshot", { tab_id: baselineTab, clip: { x: 0, y: 11000, width: 390, height: 400 } }],
      ] : body.model === "plain" ? [
        () => [prefix + "open", { url }],
        () => { baselineTab = tabId(result); return [prefix + "snapshot", { tab_id: baselineTab }]; },
        () => {
          const input = toolRef(result, 'textbox "Name"');
          submitted = toolRef(result, 'button "Continue"');
          return [prefix + "type", { tab_id: baselineTab, ref: input, element: 'textbox "Name"', text: "Filo", clear: true }];
        },
        () => [prefix + "click", { tab_id: baselineTab, ref: submitted, element: 'button "Continue"' }],
        () => [prefix + "wait", { tab_id: baselineTab, text: "Submit" }],
        () => [prefix + "snapshot", { tab_id: baselineTab }],
        () => [prefix + "click", { tab_id: baselineTab, ref: toolRef(result, 'button "Submit"'), element: 'button "Submit"' }],
        () => [prefix + "snapshot", { tab_id: baselineTab }],
      ] : [
        () => [prefix + "open", { url }],
        ...(body.model === "switched" ? [] : [
          () => { baselineTab = tabId(result); return locate("click", "Blocked", "button"); },
          () => { expect(result).toContain("Denied by fixture"); return locate("fill", "Name", "textbox", "Filo"); },
          () => locate("click", "Continue", "button"),
          () => locate("click", "Submit"),
          () => locate("wait", "Submitted Filo"),
          ...(body.model === "remember" ? [() => [prefix + "open", {url:url.replace("127.0.0.1","localhost")}]] : []),
        ]),
      ];
      function locate(action, name, role, text) {
        return [prefix + "locator", {tab_id:baselineTab, origin:new URL(url).origin, action, name, role, text}];
      }
      expect(body.tools.some(t => t.function.name === "run_code")).toBe(false);
      const next = plan[record.length]?.();
      record.push({
        bytes: Buffer.byteLength(raw), tools: body.tools, result,
        images: body.messages.flatMap(m => Array.isArray(m.content) ? m.content.filter(p => p.type === "image_url")
          .map(p => jpegSize(p.image_url.url.split(",")[1])) : []),
        system: body.messages.filter(message => message.role === "system").map(message => message.content).join("\n"),
        toolResults: body.messages.filter(message => message.role === "tool").length,
      });
      requests.set(body.model, record);
      if (body.model === "deepseek-flash" && record.length === 6) {
        return Response.json({ error: { message: "Image dimensions exceed limit. private fixture details" } }, { status: 400 });
      }
      const delta = next ? { tool_calls: [{ index: 0, id: "call-" + record.length, type: "function",
        function: { name: next[0], arguments: JSON.stringify(next[1]) } }] } : { content: result || "Recovered." };
      const frames = [
        { choices: [{ index: 0, delta, finish_reason: null }] },
        { choices: [{ index: 0, delta: {}, finish_reason: next ? "tool_calls" : "stop" }] },
      ];
      return new Response(frames.map(frame => "data: " + JSON.stringify(frame) + "\n\n").join("") + "data: [DONE]\n\n",
        { headers: { "content-type": "text/event-stream" } });
    },
  });
  const options = { binary: agent, browser: { binary: browser, headless: true, setting },
    dataDir: join(root, "core"), sessionsDir: join(root, "sessions"),
    emit: (method, params) => events.push({ method, params }),
  };
  let core = new Core(options);
  const call = (method, params) => core.call(method, params);
  async function run(threadId) {
    await call("ui/thread/start", threadId === "deepseek-flash" ? { threadId, role: "act", projectId: "mobile" } :
      { threadId, browser: true, cwd: root, tools: [], persist: false,
      model: { provider: "fixture", id: threadId }, basePrompt: "none" });
    await call("ui/thread/open", { threadId });
    await call("ui/turn/start", { threadId, input: [{ type: "text", text: "Fill and submit the local test form." }],
      context: { sections: {} } });
    const approvals = [];
    const completed = [];
    const deadline = Date.now() + 35_000;
    for (let i = 0; Date.now() < deadline;) {
      const event = events[i];
      if (!event) { await Bun.sleep(10); continue; }
      i++;
      const { method, params } = event;
      if (method === "ui/request/added" && params.params.threadId === threadId) {
        expect(params.params.kind).toBe("browser");
        const denied = params.params.input.name === "Blocked";
        const other = params.grantScope?.label === server.url.origin.replace("127.0.0.1", "localhost");
        const remember = threadId === "remember" && params.params.input.action === "fill";
        if (remember) expect(params.grantScope).toEqual({ kind: "website", label: server.url.origin });
        if (threadId === "switched") {
          await rm(setting);
          await writeFile(setting, "");
        }
        await call("ui/request/answer", {
          id: params.id, result: denied || other ? { decision: "deny", reason: other ? "Different site" : "Denied by fixture" } :
            { decision: "allow", ...(remember || threadId === "switched" ? { remember: true } : {}) },
        });
        approvals.push({ ...params.params, decision: denied ? "deny" : "allow" });
      } else if (params.threadId === threadId && method === "tool/completed") {
        completed.push(params);
      } else if (params.threadId === threadId && method === "turn/settled") {
        expect(params.status).toBe(threadId === "deepseek-flash" ? "failed" : "done");
        if (threadId !== "deepseek-flash") await call("ui/thread/stop", { threadId });
        return { approvals, completed };
      }
    }
    throw new Error("Local form did not settle");
  }
  try {
    await core.start();
    const providers = { providers: [{
      id: "fixture", api: "openai-completions", baseUrl: server.url.href, token: "fixture", headers: {},
      models: ["plain", "locator", "remember", "switched"].map(id => ({ id, name: id, contextWindow: 16000,
        maxTokens: 1024, input: ["text"], cost: {}, thinkingLevelMap: {} })).concat([
          { id: "deepseek-flash", name: "vision", contextWindow: 128000, maxTokens: 1024,
            input: ["text", "image"], cost: {}, thinkingLevelMap: {} },
        ]),
    }] };
    await call("host/providers/set", providers);
    const plain = await run("plain");
    expect(plain.completed.every(result => !result.isError)).toBe(true);
    expect(requests.get("plain").at(-1).result).toContain("Submitted Filo");
    expect(submissions).toEqual(["Filo"]);
    const located = await run("locator");
    expect(located.approvals).toHaveLength(6);
    expect(located.approvals.every(item => !item.parentToolCallId)).toBe(true);
    expect(located.approvals.filter(item => item.input.origin === server.url.origin)).toHaveLength(5);
    expect(located.approvals.find(item => item.decision === "deny").input.name).toBe("Blocked");
    expect(located.completed.filter(item => item.isError)).toHaveLength(1);
    expect(located.completed.at(-1).isError).toBe(false);
    const remembered = await run("remember");
    expect(remembered.approvals).toHaveLength(4);
    expect(requests.get("remember").at(-1).result).toContain("Different site");
    const switched = await run("switched");
    expect(switched.approvals).toHaveLength(1);
    expect(requests.get("switched").at(-1).result).toContain("功能开关已变化");
    expect(switched.completed).toHaveLength(1);
    expect(submissions).toEqual(["Filo", "Filo", "Filo"]);
    expect(blocked).toBe(0);
    expect(requests.get("plain")[0].system).toContain("浏览器分工");
    const model = { provider: "fixture", id: "deepseek-flash" };
    const config = { ...providers, dispatch: { hub: { cwd: root, model }, leadModel: model, workerModel: model,
      approvalMode: "full", projects: [{ id: "mobile", cwd: root, name: "Mobile" }] } };
    await call("host/runtime/configure", config);
    const vision = await run("deepseek-flash");
    const shots = vision.completed.filter(item => item.tool === prefix + "screenshot");
    expect(shots.map(item => item.isError)).toEqual([false, false, true]);
    expect(jpegSize(shots[0].result.content[1].data)).toEqual([390, 10000]);
    expect(shots[0].result.content[0].text).toContain("390 × 10000");
    const sent = requests.get("deepseek-flash");
    expect(sent[3].images).toEqual([[78, 2000]]);
    expect(sent.at(-1).images).toEqual([[78, 2000], [390, 400]]);
    expect(sent[0].system).toContain("snapshot");
    await core.stop();
    core = new Core(options);
    await core.start();
    await call("host/runtime/configure", config);
    const threadId = "deepseek-flash";
    const view = () => call("ui/thread/open", { threadId });
    const failed = (await view()).items.findLast(item => item.kind === "assistant");
    expect(failed.errorMessage).toContain("图片尺寸");
    expect(failed.errorMessage).not.toContain("private fixture");
    await call("ui/turn/retry", { threadId, itemId: failed.id });
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline && (await view()).status !== "done") await Bun.sleep(20);
    expect((await view()).status).toBe("done");
    expect(sent).toHaveLength(7);
    expect(sent.at(-1).images).toEqual([[78, 2000], [390, 400]]);
    expect(sent.at(-1).toolResults).toBe(5);
    console.log("Headless mobile page: local 390x10000, model overview 78x2000, detail 390x400");
  } finally {
    try { await core.stop(); } finally {
      await server.stop(true);
      await rm(root, { recursive: true, force: true });
    }
  }
}, 90_000);
