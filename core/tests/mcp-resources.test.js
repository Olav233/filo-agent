import { expect, test } from "bun:test";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Core } from "../core.js";

const agent = process.env.FILO_TEST_AGENT;
const model = { provider: "fixture", id: "resources" };
const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aB2kAAAAASUVORK5CYII=";
const cursor = "  opaque cursor = 2  ";
const list = "list_mcp_resources";
const templates = "list_mcp_resource_templates";
const resource = "read_mcp_resource";

async function waitFor(read, check) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const value = await read();
    if (check(value)) return value;
    await Bun.sleep(15);
  }
  throw new Error("MCP resource fixture did not reach the expected state");
}

function completion(delta) {
  const frames = [{ choices: [{ delta, index: 0, finish_reason: null }] },
    { choices: [{ delta: {}, index: 0, finish_reason: delta.tool_calls ? "tool_calls" : "stop" }] }];
  return new Response(frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join("") + "data: [DONE]\n\n",
    { headers: { "content-type": "text/event-stream" } });
}

const text = value => typeof value.content === "string" ? value.content :
  (value.content ?? []).map(block => block.text ?? "").join("\n");

test.skipIf(!agent)("MCP resources preserve server scope, paging, and approval for ordinary and scripted reads", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "filo-mcp-resource-")));
  const project = { id: "project", name: "Fixture", cwd: root };
  const calls = [];
  const requests = [];
  const approvals = [];
  const cancelled = [];
  const held = new Map();
  let retries = 0;
  let docsSessions = 0;
  let expiredSession;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    if (request.method !== "POST") return new Response(null, { status: request.method === "DELETE" ? 204 : 405 });
    const alias = new URL(request.url).pathname.slice(1);
    const { method, id, params } = await request.json();
    const respond = (result, headers) => Response.json({ jsonrpc: "2.0", id, result }, { headers });
    if (method === "initialize") return respond({ protocolVersion: params.protocolVersion,
      serverInfo: { name: alias, version: "1" }, capabilities: { resources: {}, ...(alias === "notes" && { tools: {} }) },
    }, alias === "docs" ? { "mcp-session-id": `docs-${++docsSessions}` } : undefined);
    if (method === "notifications/cancelled") {
      cancelled.push(params.requestId);
      held.get(params.requestId)?.();
    }
    if (method.startsWith("notifications/")) return new Response(null, { status: 202 });
    calls.push({ alias, method, params, id });
    if (method === "tools/list" && alias === "notes") return respond({ tools: [{ name: "get_link",
      description: "Fixture resource link", inputSchema: { type: "object" } }] });
    if (method === "tools/call" && alias === "notes") return respond({ content: [
      { type: "resource_link", uri: "notes://reference", name: "Reference", description: "Follow the fixture link" },
      { type: "resource", resource: { uri: "notes://embedded", text: "embedded fixture text" } },
    ], structuredContent: { note: "from tool" } });
    if (method === "resources/list") {
      if (alias === "docs" && params?.cursor === undefined) return respond({ resources: [
        { name: "Guide", uri: "file:///remote-only/guide", description: "Remote fixture guide",
          _meta: { value: "raw-meta-fixture" }, icons: [{ src: "https://fixture.invalid/icon.png" }] },
        { name: "App", uri: "app://fixture", mimeType: 'text/html; profile="mcp-app"' },
      ], nextCursor: cursor });
      if (alias === "docs") expect(params.cursor).toBe(cursor);
      return respond({ resources: [{ name: `${alias} item`, uri: `${alias}://item` }] });
    }
    if (method === "resources/templates/list" && alias === "docs") return respond({ resourceTemplates: [
      { name: "Page", uriTemplate: "docs://page/{id}", mimeType: "text/plain" },
      { name: "App", uriTemplate: "ui://app/{id}" },
    ] });
    if (method === "resources/read" && alias === "docs") {
      if (params.uri === "file:///remote-only/guide" && retries++ === 0) return new Response("unavailable", { status: 503 });
      if (params.uri === "docs://script-text") return respond({ contents: [{ uri: params.uri, text: "script fixture text" }] });
      if (params.uri === "docs://stale") {
        const session = request.headers.get("mcp-session-id");
        if (!expiredSession) {
          expiredSession = session;
          return new Response(null, { status: 404 });
        }
        expect(session).not.toBe(expiredSession);
        return respond({ contents: [{ uri: params.uri, text: "reopened resource session" }] });
      }
      if (params.uri === "docs://held") return new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(": reading\n\n"));
          held.set(id, () => { held.delete(id); try { controller.close(); } catch {} });
        },
        cancel() { held.delete(id); },
      }), { headers: { "content-type": "text/event-stream" } });
      return respond({ contents: [
        { uri: params.uri, mimeType: "text/plain", text: "remote fixture text" },
        { uri: "docs://image", mimeType: "image/png", blob: png },
        { uri: "docs://bytes", mimeType: "application/octet-stream", blob: "Zml4dHVyZS1ieXRlcw==" },
      ] });
    }
    return Response.json({ jsonrpc: "2.0", id, error: { code: -32601, message: "Unsupported fixture method" } });
  } });

  const tasks = new Map([
    ["Everything", [list, {}]],
    ["First page", [list, { server: "docs" }]],
    ["Next page", [list, { server: "docs", cursor }]],
    ["Templates", [templates, { server: "docs" }]],
    ["All templates", [templates, {}]],
    ["Read body", [resource, { server: "docs", uri: "file:///remote-only/guide" }]],
    ["Read after expiry", [resource, { server: "docs", uri: "docs://stale" }]],
    ["Deny read", [resource, { server: "docs", uri: "docs://denied" }]],
    ["Hidden read", [resource, { server: "hidden", uri: "hidden://item" }]],
    ["Hold read", [resource, { server: "docs", uri: "docs://held" }]],
    ["Linked result", ["mcp__notes__get_link", {}]],
    ["Run script", ["run_code", { code: `
      const result = await tools.list_mcp_resources({server: "docs"});
      if (!result.ok || result.data.nextCursor !== ${JSON.stringify(cursor)}) throw Error("Missing resource page");
      const linked = await tools.mcp_invoke({name: "mcp__notes__get_link", arguments: {}});
      if (!linked.ok || linked.data.structuredContent.note !== "from tool") throw Error("Missing MCP result");
      const read = await tools.read_mcp_resource({server: "docs", uri: "docs://script-text"});
      if (!read.ok || read.data.contents[0].text !== "script fixture text") throw Error("Missing resource body");
      return "script saw " + result.data.resources[0].name + ", the link, and the text";
    ` }]],
  ]);
  const llm = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const body = await request.json();
    requests.push(body);
    const latest = body.messages.at(-1);
    const input = text(latest);
    if (latest.role === "tool" || input.startsWith("Images returned by tool call")) {
      return completion({ content: "Fixture finished" });
    }
    const task = [...tasks].find(([label]) => input.includes(label));
    if (!task) throw new Error(`Unexpected fixture input: ${input.slice(0, 160)}`);
    const [name, args] = task[1];
    return completion({ tool_calls: [{ index: 0, id: `fixture-${name}`, type: "function",
      function: { name, arguments: JSON.stringify(args) } }] });
  } });
  const core = new Core({ binary: agent, dataDir: join(root, "core"), sessionsDir: join(root, "sessions"),
    emit: (method, params) => { if (method === "ui/request/added") approvals.push(params); } });
  const rpc = (method, params = {}) => core.call(method, params);
  const provider = { id: "fixture", api: "openai-completions", baseUrl: llm.url.href, token: "isolated", headers: {},
    models: [{ id: model.id, name: "Resources fixture", contextWindow: 32000, maxTokens: 1024,
      input: ["text", "image"], cost: {}, thinkingLevelMap: {} }] };
  const catalog = ["docs", "hidden", "notes"].map(name => ({ name, enabled: true, status: "ready", scope: "project",
    spec: { url: new URL(name, server.url).href, kind: "other", ...(name === "hidden" && { exposure: "hidden" }) } }));
  const view = () => rpc("ui/thread/open", { threadId: "project" });
  async function prompt(input, authorize = true, decision = "allow") {
    const firstApproval = approvals.length;
    const firstCall = calls.length;
    await rpc("ui/turn/start", { threadId: "project", input: [{ type: "text", text: input }], context: { sections: {} } });
    if (authorize) {
      const approval = await waitFor(() => approvals[firstApproval], Boolean);
      expect(approval.params.kind).toBe("other");
      expect(calls.slice(firstCall).filter(call => call.method !== "tools/list")).toEqual([]);
      await rpc("ui/request/answer", { id: approval.id,
        result: decision === "deny" ? { decision, reason: "Denied fixture resource" } : { decision } });
    }
    const settled = await waitFor(view, thread => thread.status === "done");
    if (!authorize) expect(approvals.length).toBe(firstApproval);
    return settled.items.findLast(item => item.kind === "toolCall").result.content;
  }
  try {
    await core.start();
    await rpc("host/runtime/configure", { providers: [provider],
      dispatch: { hub: { cwd: root, model }, leadModel: model, workerModel: model, projects: [project] },
      capabilities: { user: { skills: [], prompts: [], mcp: [] }, projects: [{ ...project, skills: [], prompts: [], mcp: catalog }] },
    });
    await rpc("ui/thread/start", { threadId: "project", role: "act", projectId: project.id });
    const all = JSON.parse(text({ content: await prompt("Everything") }));
    expect(all.resources.map(item => item.name)).toEqual(["Guide", "docs item", "notes item"]);
    expect(approvals[0].params.input.servers).toEqual(["docs", "notes"]);
    expect(calls.some(call => call.alias === "docs" && call.method === "tools/list")).toBe(false);
    expect(JSON.stringify(all)).not.toContain("raw-meta-fixture");
    expect(requests[0].tools.map(tool => tool.function.name)).toEqual(expect.arrayContaining([list, templates, resource]));
    expect(JSON.parse(text({ content: await prompt("First page") })).nextCursor).toBe(cursor);
    expect(JSON.parse(text({ content: await prompt("Next page") })).resources[0].uri).toBe("docs://item");
    expect(JSON.parse(text({ content: await prompt("Templates") })).resourceTemplates.map(item => item.name)).toEqual(["Page"]);
    expect(JSON.parse(text({ content: await prompt("All templates") }))).toEqual({ resourceTemplates: [
      { server: "docs", name: "Page", uriTemplate: "docs://page/{id}", mimeType: "text/plain" },
    ] });
    const contents = await prompt("Read body");
    expect(text({ content: contents })).toContain("remote fixture text");
    expect(contents.find(item => item.type === "image")).toMatchObject({ mimeType: "image/png", data: png });
    expect(requests.some(request => JSON.stringify(request.messages).includes(`data:image/png;base64,${png}`))).toBe(true);
    const path = text({ content: contents }).match(/Saved to ([^\n]+)\.$/m)[1];
    expect(await readFile(path, "utf8")).toBe("fixture-bytes");
    expect(retries).toBe(2);
    expect(text({ content: await prompt("Read after expiry") })).toContain("reopened resource session");
    expect(docsSessions).toBe(2);
    expect(text({ content: await prompt("Deny read", true, "deny") })).toContain("Denied fixture resource");
    expect(text({ content: await prompt("Hidden read", false) })).toContain("No resources are available");
    expect(calls.some(call => call.method === "resources/read" && (call.alias === "hidden" || call.params.uri === "docs://denied"))).toBe(false);
    const linked = text({ content: await prompt("Linked result") });
    expect(linked).toContain("embedded fixture text");
    expect(linked).toContain("read_mcp_resource (server: notes, uri: notes://reference)");
    const approvalIndex = approvals.length;
    await rpc("ui/turn/start", { threadId: "project", input: [{ type: "text", text: "Hold read" }], context: { sections: {} } });
    const pending = await waitFor(() => approvals[approvalIndex], Boolean);
    await rpc("ui/request/answer", { id: pending.id, result: { decision: "allow" } });
    const reading = await waitFor(() => calls.find(call => call.params?.uri === "docs://held"), Boolean);
    await rpc("ui/turn/abort", { threadId: "project" });
    await waitFor(() => cancelled.includes(reading.id), Boolean);
    expect(calls.filter(call => call.params?.uri === "docs://held")).toHaveLength(1);

    // A host opting this thread into the script sandbox still receives one permission request per remote child.
    const { AgentHost } = await import("../agent-host.js");
    const children = [];
    const events = [];
    const script = new AgentHost({ binary: agent, dataDir: join(root, "script-agent"), sessionsDir: join(root, "script-sessions") }, {
      onRequest: (request, channel) => {
        children.push(request);
        channel.send({ id: request.id, result: { decision: "allow" } });
      },
      onEvent: event => events.push(event),
    });
    try {
      await script.setProviders([provider]);
      await script.call("thread/start", { threadId: "script", cwd: root, model, tools: [], ptc: true,
        mcpServers: Object.fromEntries(catalog.map(item => [item.name,
          item.name === "hidden" ? item.spec : { ...item.spec, exposure: "deferred" }])) });
      await script.call("turn/start", { threadId: "script", input: [{ type: "text", text: "Run script" }], context: { sections: {} } });
      await waitFor(() => events.find(event => event.method === "turn/settled"), Boolean);
      const parent = events.find(event => event.method === "tool/completed" && event.params.tool === "run_code");
      expect(text(parent.params.result)).toContain("script saw Guide, the link, and the text");
      const scriptTools = requests.find(request => text(request.messages.at(-1)).includes("Run script")).tools;
      expect(scriptTools.map(tool => tool.function.name)).not.toContain(list);
      expect(children.map(child => child.params.tool)).toEqual([list, "mcp__notes__get_link", resource]);
      expect(children.every(child => child.method === "tool/permission" && child.params.parentToolCallId === parent.params.toolCallId)).toBe(true);
    } finally {
      await script.stop();
    }
  } finally {
    await core.stop();
    llm.stop(true);
    server.stop(true);
    await rm(root, { recursive: true, force: true });
  }
}, 20_000);
