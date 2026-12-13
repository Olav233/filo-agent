import { expect, test } from "bun:test";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Core } from "../core.js";

const agent = process.env.FILO_TEST_AGENT;
const token = "loopback-fixture-only";
const model = { provider: "fixture", id: "loopback" };
const text = message => typeof message.content === "string" ? message.content :
  (message.content ?? []).map(part => part.text || "").join("\n");

async function waitFor(read, predicate) {
  const end = Date.now() + 5000;
  while (Date.now() < end) {
    const value = await read();
    if (predicate(value)) return value;
    await Bun.sleep(15);
  }
  throw new Error("HTTP MCP fixture did not reach the expected state");
}

function llmResponse(delta) {
  const frames = [{ choices: [{ index: 0, delta, finish_reason: null }] },
    { choices: [{ index: 0, delta: {}, finish_reason: delta.tool_calls ? "tool_calls" : "stop" }] }];
  return new Response(frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join("") + "data: [DONE]\n\n",
    { headers: { "content-type": "text/event-stream" } });
}

test.skipIf(!agent)("HTTP MCP sends scoped credentials, reports missing authorization, and cancels without replay", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "filo-http-mcp-")));
  const calls = [];
  const cancelled = [];
  const sessions = [];
  const heldCalls = new Map();
  const permissionEvents = [];
  const envelopes = [];
  let redirected = 0;
  let expiredSession = null;
  const mcp = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const path = new URL(request.url).pathname;
    if (path === "/redirect-target") {
      redirected++;
      return new Response("Unexpected redirect", { status: 500 });
    }
    if (path === "/redirect") return new Response(null, { status: 307, headers: { Location: "/redirect-target" } });
    if (path === "/login-required") {
      return new Response("fixture-auth-body", { status: 401, headers: {
        "www-authenticate": 'Bearer resource_metadata="https://example.invalid/.well-known/oauth-protected-resource"',
      } });
    }
    if (path !== "/mcp") return new Response(null, { status: 404 });
    expect(request.headers.get("authorization")).toBe(`Bearer ${token}`);
    expect(request.headers.get("x-fixture")).toBe("project-only");
    const sessionId = request.headers.get("mcp-session-id");
    if (sessionId && expiredSession === sessionId) return new Response(null, { status: 404 });
    if (request.method === "GET" || request.method === "DELETE") {
      expect(sessionId).toBe(sessions.at(-1));
      return new Response(null, { status: request.method === "GET" ? 405 : 204 });
    }
    expect(request.method).toBe("POST");
    const rpc = await request.json();
    const body = result => ({ jsonrpc: "2.0", id: rpc.id, result });
    if (rpc.method === "initialize") {
      const session = `session-${sessions.length + 1}`;
      sessions.push(session);
      return Response.json(body({
        protocolVersion: rpc.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" },
      }), { headers: { "mcp-session-id": session } });
    }
    // A newer SDK can probe discovery before the regular initialize handshake.
    if (!sessionId) return Response.json({ jsonrpc: "2.0", id: rpc.id, error: { code: -32601, message: "Use initialize" } });
    expect(sessionId).toBe(sessions.at(-1));
    if (rpc.method === "tools/list") return Response.json(body({ tools: ["read_summary", "hold"].map(name => ({
      name, description: "Synthetic fixture tool", inputSchema: { type: "object", properties: {} },
    })) }));
    if (rpc.method === "notifications/cancelled") {
      cancelled.push(rpc.params.requestId);
      heldCalls.get(rpc.params.requestId)?.();
      return new Response(null, { status: 202 });
    }
    if (rpc.method.startsWith("notifications/")) return new Response(null, { status: 202 });
    if (rpc.method !== "tools/call") return Response.json({ jsonrpc: "2.0", id: rpc.id, error: { code: -32601, message: "No such method" } });
    calls.push({ id: rpc.id, tool: rpc.params.name });
    const reply = () => `data: ${JSON.stringify(body({ content: [{ type: "text", text: "Remote fixture summary" }] }))}\n\n`;
    const headers = { "content-type": "text/event-stream" };
    if (rpc.params.name !== "hold") return new Response(reply(), { headers });
    return new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(": working\n\n"));
        heldCalls.set(rpc.id, () => { heldCalls.delete(rpc.id); try { controller.close(); } catch {} });
      },
      cancel() { heldCalls.delete(rpc.id); },
    }), { headers });
  } });

  const llm = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const body = await request.json();
    envelopes.push(body);
    const latest = body.messages.at(-1);
    if (latest.role === "tool") return llmResponse({ content: `Result: ${text(latest)}` });
    const name = text(latest).startsWith("Hold") ? "hold" : "read_summary";
    return llmResponse({ tool_calls: [{ index: 0, id: `fixture-${name}`, type: "function",
      function: { name: `mcp__docs__${name}`, arguments: "{}" } }] });
  } });

  const core = new Core({ binary: agent, dataDir: join(root, "core"), sessionsDir: join(root, "sessions"),
    emit: (method, params) => { if (method === "ui/request/added") permissionEvents.push(params); } });
  const threadId = "project";
  const call = (method, params = {}) => core.call(method, params);
  const view = () => call("ui/thread/open", { threadId });
  const send = text => call("ui/turn/start", { threadId, input: [{ type: "text", text }], context: { sections: {} } });
  const headers = { Authorization: `Bearer ${token}`, "X-Fixture": "project-only" };
  const entry = (name, path, headers = {}) => ({ name, description: "Fixture", scope: "project", enabled: true,
    transport: "http", status: "ready", spec: { url: new URL(path, mcp.url).href, headers, kind: "other" } });
  const project = { id: "fixture-project", name: "Fixture", cwd: root };
  try {
    await core.start();
    await call("host/runtime/configure", {
      dispatch: { hub: { cwd: root, model }, leadModel: model, workerModel: model, projects: [project] },
      capabilities: { sources: [], user: { skills: [], prompts: [], mcp: [] }, projects: [
        { ...project, skills: [], prompts: [], mcp: [entry("docs", "/mcp", headers),
          { ...entry("locked", "/login-required"), oauthAvailable: true }, entry("moves", "/redirect", headers)] },
      ] },
      providers: [{ id: "fixture", api: "openai-completions", baseUrl: llm.url.href, token: "isolated", headers: {},
        models: [{ id: model.id, name: "Fixture", contextWindow: 16000, maxTokens: 1024, input: ["text"], cost: {}, thinkingLevelMap: {} }] }],
    });
    await call("ui/thread/start", { threadId, role: "act", projectId: project.id });
    await view();
    await send("Read the remote summary.");
    const first = await waitFor(() => permissionEvents.at(-1), Boolean);
    expect(first.params).toMatchObject({ threadId, kind: "other", tool: "mcp__docs__read_summary" });
    expect(calls).toEqual([]);
    const status = await call("ui/capability/list", { threadId });
    expect(status.thread.mcp).toMatchObject([
      { name: "docs", connection: "connected", toolCount: 2 },
      { name: "locked", connection: "authorization_required", toolCount: 0, oauthAvailable: true },
      { name: "moves", connection: "unavailable", toolCount: 0 },
    ]);
    expect(JSON.stringify(status)).not.toContain(token);
    expect(JSON.stringify(status)).not.toContain("resource_metadata");
    await call("ui/request/answer", { id: first.id, result: { decision: "allow" } });
    const finished = await waitFor(view, thread => thread.status === "done");
    expect(finished.items.some(item => item.text === "Result: Remote fixture summary")).toBe(true);
    expect(redirected).toBe(0);
    expect(JSON.stringify(envelopes)).not.toContain(token);

    await send("Hold a remote operation for cancellation.");
    const second = await waitFor(() => permissionEvents.find(request => request.params.tool === "mcp__docs__hold"), Boolean);
    await call("ui/request/answer", { id: second.id, result: { decision: "allow" } });
    const held = await waitFor(() => calls.find(row => row.tool === "hold"), Boolean);
    await call("ui/turn/abort", { threadId });
    await waitFor(view, thread => thread.status === "aborted");
    await waitFor(() => cancelled.includes(held.id), Boolean);
    expect(calls.filter(row => row.tool === "hold")).toHaveLength(1);
    expect(sessions).toHaveLength(1);

    expiredSession = sessions[0];
    const nextApproval = permissionEvents.length;
    await send("Read again after expiry.");
    const third = await waitFor(() => permissionEvents[nextApproval], Boolean);
    expect(third.params.tool).toBe("mcp__docs__read_summary");
    expect(sessions).toHaveLength(2);
    expect(third.grantScope).toMatchObject({ kind: "tool", label: "mcp__docs__read_summary" });
    await call("ui/request/answer", { id: third.id, result: { decision: "allow", remember: true } });
    await waitFor(view, thread => thread.status === "done");
    expect(calls.map(row => row.tool)).toEqual(["read_summary", "hold", "read_summary"]);
    await send("Use the same tool again.");
    await waitFor(view, thread => thread.status === "done");
    expect(permissionEvents).toHaveLength(nextApproval + 1);
    expect(calls).toHaveLength(4);
    await call("ui/capability/reconnect", { threadId, server: "docs" });
    await send("Read after reconnect.");
    const renewed = await waitFor(() => permissionEvents[nextApproval + 1], Boolean);
    expect(renewed.params.tool).toBe("mcp__docs__read_summary");
    await call("ui/request/answer", { id: renewed.id, result: { decision: "deny", reason: "No" } });
    await waitFor(view, thread => thread.status === "done");
    expect(calls).toHaveLength(4);
  } finally {
    await core.stop();
    for (const release of heldCalls.values()) release();
    mcp.stop(true);
    llm.stop(true);
    await rm(root, { recursive: true, force: true });
  }
}, 20_000);
