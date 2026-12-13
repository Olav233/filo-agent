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
const toolRef = (text, label) => Number(text.split("\n").find(line => line.includes(label)).match(/\[(\d+)\]/)[1]);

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

test.skipIf(!agent || !browser)("core authorizes each page action and the script reduces model round trips", async () => {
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
      const plan = body.model === "plain" ? [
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
      ] : [() => ["run_code", { code: `
          const checked = async result => {
            result = await result;
            if (!result.ok) throw new Error(result.error);
            return result;
          };
          const opened = await page.open(${JSON.stringify(url)});
          ${body.model === "switched" ? "return opened.error;" : ""}
          const { tab } = await checked(Promise.resolve(opened));
          const blocked = await tab.getByRole("button", {name: "Blocked"}).click();
          if (blocked.ok || !blocked.error.includes("Denied by fixture")) throw new Error(JSON.stringify(blocked));
          await checked(tab.getByRole("textbox", {name: "Name"}).fill("Filo"));
          await checked(tab.getByRole("button", {name: "Continue"}).click());
          await checked(tab.getByText("Submit").click());
          await checked(tab.getByText("Submitted Filo").waitFor());
          ${body.model === "remember" ? 'const other = await page.open(' +
            JSON.stringify(url.replace("127.0.0.1", "localhost")) +
            '); if (other.ok || other.error !== "Different site") throw new Error("Site scope escaped");' : ""}
          return "Submitted Filo";
        ` }]];
      const next = plan[record.length]?.();
      record.push({
        bytes: Buffer.byteLength(raw), tools: body.tools, result,
        toolResults: body.messages.filter(message => message.role === "tool").length,
      });
      requests.set(body.model, record);
      const delta = next ? { tool_calls: [{ index: 0, id: "call-" + record.length, type: "function",
        function: { name: next[0], arguments: JSON.stringify(next[1]) } }] } : { content: result };
      const frames = [
        { choices: [{ index: 0, delta, finish_reason: null }] },
        { choices: [{ index: 0, delta: {}, finish_reason: next ? "tool_calls" : "stop" }] },
      ];
      return new Response(frames.map(frame => "data: " + JSON.stringify(frame) + "\n\n").join("") + "data: [DONE]\n\n",
        { headers: { "content-type": "text/event-stream" } });
    },
  });
  const core = new Core({ binary: agent, browser: { binary: browser, headless: true, setting },
    dataDir: join(root, "core"), sessionsDir: join(root, "sessions"),
    emit: (method, params) => events.push({ method, params }),
  });
  const call = (method, params) => core.call(method, params);
  async function run(threadId, ptc) {
    await call("ui/thread/start", { threadId, browser: true, ptc, cwd: root, tools: [], persist: false,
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
        expect(params.status).toBe("done");
        await call("ui/thread/stop", { threadId });
        return { approvals, completed };
      }
    }
    throw new Error("Local form did not settle");
  }
  try {
    await core.start();
    await call("host/providers/set", { providers: [{
      id: "fixture", api: "openai-completions", baseUrl: server.url.href, token: "fixture", headers: {},
      models: ["plain", "script", "remember", "switched"].map(id => ({ id, name: id, contextWindow: 16000,
        maxTokens: 1024, input: ["text"], cost: {}, thinkingLevelMap: {} })),
    }] });
    const plain = await run("plain", false);
    expect(plain.completed.every(result => !result.isError)).toBe(true);
    expect(requests.get("plain").at(-1).result).toContain("Submitted Filo");
    expect(submissions).toEqual(["Filo"]);
    const script = await run("script", true);
    const result = script.completed.at(-1);
    expect(result).toMatchObject({ tool: "run_code", isError: false });
    expect(requests.get("script").at(-1).result).toBe("Submitted Filo");
    expect(submissions).toEqual(["Filo", "Filo"]);
    expect(blocked).toBe(0);
    expect(script.approvals).toHaveLength(6);
    expect(script.approvals.every(item => item.parentToolCallId === result.toolCallId)).toBe(true);
    expect(script.approvals.filter(item => item.input.origin === server.url.origin)).toHaveLength(5);
    expect(script.approvals.find(item => item.decision === "deny").input.name).toBe("Blocked");
    expect(script.completed.filter(item => item.isError)).toHaveLength(1);
    const counts = ["plain", "script"].map(id => requests.get(id).length);
    expect(counts).toEqual([9, 2]);
    expect(requests.get("script")[0].tools.find(tool => tool.function.name === "run_code").function.description)
      .toContain("getByRole");
    expect(requests.get("script").at(-1).toolResults).toBe(1);
    const remembered = await run("remember", true);
    expect(remembered.approvals).toHaveLength(4);
    expect(requests.get("remember").at(-1).result).toBe("Submitted Filo");
    const switched = await run("switched", true);
    expect(switched.approvals).toHaveLength(1);
    expect(requests.get("switched").at(-1).result).toContain("功能开关已变化");
    expect(switched.completed.filter(result => result.parentToolCallId)).toHaveLength(1);
    expect(submissions).toEqual(["Filo", "Filo", "Filo"]);
    const bytes = ["plain", "script"].map(id => requests.get(id).reduce((sum, request) => sum + request.bytes, 0));
    console.log(`Local form: ${counts.join(" → ")} model requests, ${bytes.join(" → ")} request bytes. Both submitted Filo; the denied click never reached the page.`);
  } finally {
    try { await core.stop(); } finally {
      await server.stop(true);
      await rm(root, { recursive: true, force: true });
    }
  }
}, 90_000);
