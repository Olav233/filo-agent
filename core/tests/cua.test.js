import { expect, test } from "bun:test";
import { appendFileSync } from "node:fs";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Core } from "../core.js";

const agent = process.env.FILO_TEST_AGENT;
const adapter = process.env.FILO_TEST_CUA_ADAPTER;
const prefix = "mcp__filo_cua__";
const pid = 40;
const windowId = 120;
const textElement = { role: "AXTextField", label: "Name" };
const submitElement = { role: "AXButton", label: "Submit" };
const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
const scriptModel = id => id.startsWith("script");

function desktopScript(denied) {
  return [
    'const app = desktop.app("Filo Form Fixture");',
    'const field = app.getByRole("AXTextField", {name:"Name"});',
    'const filled = await field.fill("Filo");',
    'if (!filled.ok) throw new Error(filled.error);',
    'const button = app.getByRole("AXButton", {name:"Submit"});',
    'const ready = await button.waitFor({timeoutMs: 100});',
    'if (!ready.ok) throw new Error(ready.error);',
    'const submitted = await button.click();',
    denied
      ? 'if (submitted.ok) throw new Error("Denied click executed"); return submitted.error;'
      : 'if (!submitted.ok) throw new Error(submitted.error); return submitted.state.tree;',
  ].join("\n");
}

// The adapter starts this code as its upstream stdio driver. Tool invocations and the resulting
// fixture state are recorded separately from model output so the assertions check delivery.
function fixtureDriver(audit) {
  let current;
  let sequence = 0;
  let submitted = false;
  let name = "";
  const history = new Map();
  const tools = ["list_apps", "list_windows", "get_window_state", "set_value", "click", "press_key"];
  const content = (state, isError = false) => ({
    isError, structuredContent: state, content: [{ type: "text", text: JSON.stringify(state) }],
  });
  const result = (method, params) => {
    if (method === "initialize") return { protocolVersion: params.protocolVersion,
      capabilities: { tools: {} }, serverInfo: { name: "fixture-driver", version: "1" } };
    if (method === "tools/list") return { tools: tools.map(name => ({ name, description: name,
      inputSchema: { type: "object", properties: {} } })) };
    if (method === "ping") return {};
    const tool = params.name;
    const args = params.arguments;
    switch (tool) {
      case "list_apps":
        return content({ apps: [{ pid, name: "Filo Form Fixture", bundle_id: "local.filo.fixture" }] });
      case "list_windows":
        return content({ windows: [{ pid, window_id: windowId, title: "Filo Form Fixture" }] });
      case "get_agent_cursor_state":
        return content({ enabled: false });
      case "get_window_state": {
        if (args.pid !== pid || args.window_id !== windowId) throw new Error("Observation changed windows");
        current = "s" + (++sequence).toString(16).padStart(8, "0");
        const rows = { name, submitted };
        const earlier = history.get(args.since);
        const line = submitted ? "Submitted " + name : "Name = " + name;
        const delta = earlier ? (earlier.name === name && earlier.submitted === submitted ? "no change" : "~ " + line) : line;
        const data = { pid, window_id: windowId, snapshot_id: current, ui_tree_revision: sequence,
          elements_complete: false, since_status: earlier ? "diff" : "full",
          [earlier ? "tree_diff" : "tree_markdown"]: delta };
        if (args.tree_format === "elements") {
          data.elements = [textElement, submitElement].filter(element => !args.query || element.label === args.query)
            .map(element => ({ ...element, element_token: current + (element === textElement ? ":0" : ":1") }));
          data.observations = [];
          delete data.tree_markdown;
        }
        history.set(current, rows);
        return content(data);
      }
      case "set_value":
      case "click":
        if (args.pid !== pid || args.window_id !== windowId || (tool === "click" && args.delivery_mode !== "background")) {
          throw new Error("Action changed safety scope");
        }
        if (args.element_token !== current + (tool === "set_value" ? ":0" : ":1")) {
          return content({ effect: "refused", reason: "stale token" }, true);
        }
        if (tool === "set_value") name = args.value;
        if (tool === "click") submitted = true;
        appendFileSync(audit, JSON.stringify({ tool, name, submitted, session: args.session }) + "\n");
        return content({ effect: "unverifiable" });
      default:
        throw new Error("Unexpected fixture action " + tool);
    }
  };
  createInterface({ input: process.stdin }).on("line", line => {
    const message = JSON.parse(line);
    if (message.id === undefined) return;
    const response = result(message.method, message.params);
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: response }) + "\n");
  });
}

function replay(delta) {
  const finish_reason = delta.tool_calls ? "tool_calls" : "stop";
  const frames = [ { choices: [{ index: 0, delta, finish_reason: null }] },
    { choices: [{ index: 0, delta: {}, finish_reason }] } ];
  return new Response(frames.map(frame => "data: " + JSON.stringify(frame) + "\n\n").join("") + "data: [DONE]\n\n",
    { headers: { "content-type": "text/event-stream" } });
}

test.skipIf(!agent || !adapter)("Cua submits the same fixture with fewer requests and stops at a failed wait", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "filo-cua-replay-")));
  const setting = join(root, "computer-use.enabled");
  const driver = join(root, "driver");
  const audit = join(root, "audit.jsonl");
  const fixture = join(root, "driver.mjs");
  const events = [];
  const seen = new Map();
  let snapshot;
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      const body = await request.json();
      const steps = seen.get(body.model) ?? [];
      const leaf = body.messages.at(-1);
      const raw = leaf.role === "tool" ? (typeof leaf.content === "string" ? leaf.content : leaf.content[0].text) : null;
      let previous = raw;
      try { previous = JSON.parse(raw); } catch { /* Permission denials are returned as text. */ }
      const read = { app: "Filo Form Fixture", include_screenshot: false };
      const plan = scriptModel(body.model) ? [
        () => {
          expect(body.tools.find(tool => tool.function.name === "run_code").function.description)
            .toContain("desktop.app");
          return ["run_code", { code: desktopScript(body.model === "script-denied") }];
        },
      ] : [
        () => ["get_window_state", read],
        ...(body.model === "direct" ? [
          () => ["set_value", { element_token: previous.snapshot_id + ":0", value: "Filo" }],
          () => ["get_window_state", read],
          () => ["click", { element_token: previous.snapshot_id + ":1" }],
          () => ["get_window_state", read],
        ] : [
          () => {
            snapshot = previous.snapshot_id;
            return ["run_steps", { app: read.app, snapshot_id: snapshot, steps: [
              { action: "fill", role: textElement.role, name: textElement.label, value: "Filo" },
              ...(body.model === "failure" ?
                [{ action: "wait_for", role: "AXButton", name: "Never shown", timeout_ms: 50 }] : []),
              { action: "click", role: submitElement.role, name: submitElement.label },
            ] }];
          },
        ]),
      ];
      const next = plan[steps.length]?.();
      if (!next && scriptModel(body.model)) {
        expect(body.messages.filter(message => message.role === "tool")).toHaveLength(1);
      }
      steps.push(previous);
      seen.set(body.model, steps);
      return replay(next ? { tool_calls: [{ index: 0, id: "step-" + steps.length, type: "function",
        function: { name: next[0] === "run_code" ? next[0] : prefix + next[0], arguments: JSON.stringify(next[1]) } }] } :
        { content: "Fixture finished" });
    },
  });
  const core = new Core({ binary: agent, computer: { binary: adapter, driver, setting, socket: audit,
    selection: join(root, "selection.json") }, dataDir: join(root, "core"),
    sessionsDir: join(root, "sessions"), emit: (method, params) => events.push({ method, params }),
  });
  const call = (method, params) => core.call(method, params);
  async function run(threadId) {
    await call("ui/thread/start", { threadId, cwd: root, computer: true, tools: [], persist: false,
      ...(!scriptModel(threadId) && { ptc: false }),
      model: { provider: "fixture", id: threadId }, basePrompt: "none" });
    await call("ui/thread/open", { threadId });
    await call("ui/turn/start", { threadId, input: [{ type: "text", text: "Submit the native form." }],
      context: { sections: {} } });
    const allowed = [];
    const deadline = Date.now() + 15_000;
    for (let i = 0; Date.now() < deadline;) {
      const event = events[i];
      if (!event) { await Bun.sleep(10); continue; }
      i++;
      const { method, params } = event;
      if (method === "ui/request/added" && params.params.threadId === threadId) {
        expect(params.params.kind).toBe("computer");
        const step = params.params.input.steps?.[0];
        const denied = params.params.tool === prefix + "run_steps" &&
          (threadId === "denied" || (threadId === "script-denied" && step?.action === "click"));
        const remember = threadId === "script-remember" && step?.action === "fill";
        if (scriptModel(threadId)) {
          expect(params.params.parentToolCallId).toBe("step-1");
          expect(params.params.input.app).toBe("Filo Form Fixture");
          if (step) expect(params.params.input.steps).toHaveLength(1);
          else expect(params.params.input.include_screenshot).toBe(false);
        }
        if (remember) {
          expect(params.grantScope).toEqual({ kind: "application", label: "Filo Form Fixture" });
        }
        await call("ui/request/answer", { id: params.id,
          result: denied ? { decision: "deny", reason: "Denied by fixture" } :
            { decision: "allow", ...(remember && { remember: true }),
              ...(scriptModel(threadId) && { annotate: "Fixture permission note." }) } });
        allowed.push(params.params.tool);
      }
      if (method === "turn/settled" && params.threadId === threadId) {
        expect(params.status).toBe("done");
        await call("ui/thread/stop", { threadId });
        return allowed;
      }
    }
    throw new Error("Cua fixture did not settle");
  }
  try {
    const driverSource = "import { appendFileSync } from 'node:fs';\nimport { createInterface } from 'node:readline';\n" +
      "const pid = " + pid + ", windowId = " + windowId + ";\n" +
      "const textElement = " + JSON.stringify(textElement) + ", submitElement = " + JSON.stringify(submitElement) + ";\n" +
      "(" + fixtureDriver.toString() + ")(process.argv[2]);\n";
    await writeFile(setting, "");
    await writeFile(fixture, driverSource);
    await writeFile(driver, "#!/bin/sh\nexec " + quote(process.execPath) + " " + quote(fixture) + ' "$4"\n', { mode: 0o700 });
    await core.start();
    await call("host/providers/set", { providers: [{
      id: "fixture", api: "openai-completions", baseUrl: server.url.href, token: "fixture", headers: {},
      models: ["direct", "batch", "failure", "denied", "script", "script-denied", "script-remember"].map(id => ({ id, name: id, contextWindow: 16000,
        maxTokens: 1024, input: ["text"], cost: {}, thinkingLevelMap: {} })),
    }] });
    expect((await run("direct")).length).toBe(5);
    expect(await run("batch")).toEqual([prefix + "get_window_state", prefix + "run_steps"]);
    expect(seen.get("direct").at(-1).tree_markdown).toContain("Submitted Filo");
    const batchResult = seen.get("batch").at(-1);
    expect(batchResult.completed.map(step => step.step)).toEqual([1, 2]);
    expect(batchResult.observation.tree_diff).toBe("~ Submitted Filo");
    expect(batchResult.observation.snapshot_id).not.toBe(snapshot);
    await run("failure");
    const stopped = seen.get("failure").at(-1);
    expect(stopped.completed.map(step => step.step)).toEqual([1]);
    expect(stopped.failed).toMatchObject({ step: 2, phase: "locate" });
    expect(stopped.observation.tree_diff).toBe("~ Name = Filo");
    await run("denied");
    expect(seen.get("denied").at(-1)).toBe("Denied by fixture");
    const scriptCalls = [prefix + "get_window_state", ...Array(3).fill(prefix + "run_steps")];
    expect(await run("script")).toEqual(scriptCalls);
    expect(seen.get("script").at(-1)).toBe("~ Submitted Filo");
    expect(await run("script-denied")).toEqual(scriptCalls);
    expect(seen.get("script-denied").at(-1)).toBe("Denied by fixture");
    expect(events.some(({method, params}) => method === "tool/started" &&
      params.threadId === "script-denied" && params.input?.steps?.[0]?.action === "click")).toBe(false);
    expect(await run("script-remember")).toEqual(scriptCalls.slice(0, 2));
    expect(seen.get("script-remember").at(-1)).toBe("~ Submitted Filo");
    const actions = (await readFile(audit, "utf8")).trim().split("\n").map(JSON.parse);
    expect(actions.map(action => [action.tool, action.submitted])).toEqual([
      ["set_value", false], ["click", true], ["set_value", false], ["click", true], ["set_value", false],
      ["set_value", false], ["click", true], ["set_value", false],
      ["set_value", false], ["click", true],
    ]);
    expect(new Set(actions.map(action => action.session)).size).toBe(6);
    const rounds = ["direct", "batch", "script"].map(id => seen.get(id).length);
    expect(rounds).toEqual([6, 3, 2]);
    console.log("Cua replay " + rounds.join(" → ") + " model requests; all submitted Filo. Failed wait and denied script click stopped before submission.");
  } finally {
    try { await core.stop(); } finally {
      await server.stop(true);
      await rm(root, { recursive: true, force: true });
    }
  }
}, 45_000);
