import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Capabilities, expandCommand, populateTemplate } from "../capabilities.js";
import { Core } from "../core.js";

const agent = process.env.FILO_TEST_AGENT;
const python = Bun.which("python3") || Bun.which("python");
const model = id => ({ provider: "fixture", id });
const text = message => typeof message.content === "string" ? message.content :
  (message.content ?? []).map(part => part.text || "").join("\n");

function reply(delta) {
  const frames = [{ choices: [{ index: 0, delta, finish_reason: null }] },
    { choices: [{ index: 0, delta: {}, finish_reason: delta.tool_calls ? "tool_calls" : "stop" }] }];
  return new Response(frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join("") + "data: [DONE]\n\n",
    { headers: { "content-type": "text/event-stream" } });
}

function tool(name, args) {
  return reply({ tool_calls: [{ index: 0, id: `fixture-${name}`, type: "function",
    function: { name, arguments: JSON.stringify(args) } }] });
}

async function waitFor(read, predicate) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const value = await read();
    if (predicate(value)) return value;
    await Bun.sleep(20);
  }
  throw new Error("Capability fixture did not reach the expected state");
}

test("MCP catalog only exposes known configuration issues without the private spec", () => {
  const catalog = new Capabilities();
  const server = { status: "unavailable", enabled: true, spec: { env: { EXAMPLE_LABEL: "fixture" } } };
  catalog.replace({ user: { skills: [], prompts: [], mcp: [
    { ...server, name: "missing", issue: "missing_environment" },
    { ...server, name: "other", issue: "private detail" },
  ] } });
  const rows = catalog.view().user.mcp;
  expect(rows[0].issue).toBe("missing_environment");
  expect(rows[1].issue).toBeUndefined();
  expect(JSON.stringify(rows)).not.toMatch(/EXAMPLE_LABEL|fixture|private detail/);
});

test("prompt templates preserve quoting, default arguments, and positional slices", () => {
  expect(populateTemplate("$1|$2|${3:-fallback}|${@:2:2}|$ARGUMENTS", `"API compatibility" doesn't '$1'`))
    .toBe("API compatibility|doesn't|$1|doesn't $1|API compatibility doesn't $1");
  expect(populateTemplate("${1:-empty}|${@:-none}|$2", `""`)).toBe("empty|none|");
});

test("expandCommand uses only the template body, preserves plain text and keeps attachments", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "filo-template-")));
  const path = join(root, "brief.md");
  const catalog = { skills: [], prompts: [{ name: "brief", path }] };
  const attachment = { type: "image", data: "fixture" };
  const request = [{ type: "text", text: '/brief "The project" $1' }, attachment];
  try {
    for (const newline of ["\n", "\r", "\r\n"]) {
      await writeFile(path, ["\uFEFF---", "argument-hint: topic", "private: omit", "---", "Brief $1", "Next $2"].join(newline));
      expect(await expandCommand(request, catalog)).toEqual([{ type: "text", text: "Brief The project\nNext $1" }, attachment]);
    }
    await writeFile(path, "---\n---\nKeep this section\n---\nNext section");
    expect((await expandCommand(request, catalog))[0].text).toBe("Keep this section\n---\nNext section");
    await writeFile(path, "    code $1\r\n\r\n");
    expect((await expandCommand(request, catalog))[0].text).toBe("    code The project\n\n");
    expect(request[0].text).toBe('/brief "The project" $1');
    await writeFile(path, "---\ndescription: skill\n---\n  Skill instructions.  ");
    const skill = await expandCommand([{ type: "text", text: "/skill:brief explain" }],
      { skills: [{ name: "brief", path }], prompts: [] });
    expect(skill[0].text).toContain("\n\nSkill instructions.\n</skill>\n\nexplain");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test.skipIf(!agent || !python)("pins follow the confirmed project through the lead, worker, and a real MCP call", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "filo-capabilities-")));
  const projects = ["proposed", "selected"].map(id => ({ id, name: id, cwd: join(root, id) }));
  const [proposed, selected] = projects;
  const skill = { name: "review", path: join(selected.cwd, "SKILL.md"), description: "Review an artifact", scope: "project" };
  const refinement = { name: "refine", path: join(selected.cwd, "refine.md"), description: "Refine the report", scope: "project" };
  const prompt = { name: "format", path: join(selected.cwd, "format.md"), description: "Format a review", scope: "project" };
  const mcpState = join(root, "mcp-starts.txt");
  const serverSpec = { command: python, args: [resolve("agent/tools/mcp_fixture.py"), "small", mcpState],
    env: { FIXTURE_VALUE: "synthetic-private-config" }, kind: "other" };
  const enabled = { name: "docs", scope: "project", description: "Fixture docs", enabled: true, status: "ready", spec: serverSpec };
  const disabled = { ...enabled, enabled: false, status: "disabled", spec: null };
  const requests = [];
  let requirementId;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const body = await request.json();
    requests.push(body);
    const latest = body.messages.at(-1);
    const input = text(latest);
    if (body.model === "worker") return latest.role === "tool" ? reply({ content: "Worker checked MCP." }) : tool("mcp__docs__identity", {});
    if (body.model === "lead") {
      if (input.startsWith("Formatted: ")) return reply({ content: "Template received." });
      if (input.includes("Follow-up instructions.")) return reply({ content: "Refined report." });
      return latest.role === "tool" ? reply({ content: "Lead delivered." }) : tool("run_worker", { kind: "modify", task: "Check the named MCP server." });
    }
    if (latest.role === "tool" || input.startsWith("项目回报") || input.startsWith("/format")) return reply({ content: "Hub acknowledged." });
    const reference = input.match(/filo-user:[0-9a-f]{24}/)?.[0];
    if (input.includes("Refine this report")) {
      return tool("follow_up_requirement", { id: requirementId, message: "Refine this report", userMessageIds: [reference] });
    }
    return tool("propose_requirement", { project: "proposed", requirement: "Verify the artifact", confidence: "high",
      userMessageIds: [reference], skills: ["not-selected"] });
  } });
  const options = { binary: agent, dataDir: join(root, "core"), sessionsDir: join(root, "sessions") };
  let core = new Core(options);
  const call = (method, params = {}) => core.call(method, params);
  const state = () => call("ui/subscribe");
  const send = (threadId, text) => call("ui/turn/start", { threadId, input: [{ type: "text", text }], context: { sections: {} } });
  try {
    await Promise.all(projects.map(project => mkdir(project.cwd)));
    await writeFile(skill.path, "---\nname: review\ndescription: Review an artifact\n---\nSelected project instructions.");
    await writeFile(refinement.path, "---\nname: refine\ndescription: Refine the report\n---\nFollow-up instructions.");
    await writeFile(prompt.path, "---\ndescription: Format a review\n---\nFormatted: $1 / ${2:-default}");
    await core.start();
    const config = {
      dispatch: { hub: { cwd: root, model: model("hub") }, leadModel: model("lead"), workerModel: model("worker"),
        hubDispatch: "auto", projects },
      capabilities: { sources: [], user: { skills: [], prompts: [], mcp: [] }, projects: [
        { ...proposed, skills: [], prompts: [], mcp: [disabled] },
        { ...selected, skills: [skill, refinement], prompts: [prompt], mcp: [enabled] },
      ] },
      providers: [{ id: "fixture", api: "openai-completions", baseUrl: server.url.href, token: "loopback", headers: {},
        models: ["hub", "lead", "worker"].map(id => ({ id, name: id, contextWindow: 16000, maxTokens: 1024,
          input: ["text"], cost: {}, thinkingLevelMap: {} })) }],
    };
    await call("host/runtime/configure", config);
    const catalog = await call("ui/capability/list");
    expect(catalog.projects[1].mcp[0]).toMatchObject({ name: "docs", status: "ready" });
    expect(JSON.stringify(catalog)).not.toContain("synthetic-private-config");
    await call("ui/thread/start", { threadId: "hub", role: "hub" });
    await send("hub", "/skill:review /mcp:docs\nVerify the artifact.");
    const draft = (await waitFor(state, value => value.requests.some(request => request.draft))).requests.find(request => request.draft);
    expect(draft.draft).toMatchObject({ skills: ["review"], mcp: ["docs"] });
    expect(draft.draft.warnings).toEqual(expect.arrayContaining([expect.stringContaining("review"), expect.stringContaining("已关闭")]));
    expect((await state()).requirements).toEqual([]);
    expect(await Bun.file(mcpState).exists()).toBe(false);

    const row = await call("ui/requirement/start", { requestId: draft.id, projectId: "selected" });
    requirementId = row.id;
    expect(row).toMatchObject({ project: { id: "selected" }, warnings: [], skills: ["review"], mcp: ["docs"] });
    const approval = (await waitFor(state, value => value.requests.some(request => request.params?.tool === "mcp__docs__identity")))
      .requests.find(request => request.params?.tool === "mcp__docs__identity");
    expect(approval.params.threadId).toBe(`${row.leadThreadId}-w1`);
    await call("ui/request/answer", { id: approval.id, result: { decision: "allow" } });
    const finished = (await waitFor(state, value => value.requirements.some(row => row.delivery === "submitted"))).requirements[0];
    expect(finished).toMatchObject({ status: "done", skills: ["review"], mcp: ["docs"], missingSkills: [], missingMcp: [],
      workers: [{ status: "done", summary: "Worker checked MCP." }] });
    expect((await readFile(mcpState, "utf8")).trim().split("\n")).toHaveLength(1);
    for (const role of ["lead", "worker"]) {
      const first = requests.find(request => request.model === role);
      expect(text(first.messages.at(-1))).toContain("Selected project instructions.");
      expect(first.tools.some(tool => tool.function.name === "mcp__docs__identity")).toBe(true);
    }
    expect(requests.filter(request => request.model === "hub").every(request =>
      !JSON.stringify(request).includes("Selected project instructions.") &&
      !request.tools.some(tool => tool.function.name.startsWith("mcp__")))).toBe(true);

    await waitFor(() => call("ui/thread/open", { threadId: "hub" }), view => view.status === "done");
    await send("hub", "/skill:refine\nRefine this report.");
    const updated = (await waitFor(state, value => value.requirements[0].followUps?.[0]?.delivery === "submitted")).requirements[0];
    expect(updated).toMatchObject({ skills: ["review", "refine"], mcp: ["docs"],
      followUps: [{ skills: ["refine"], mcp: [], summary: "Refined report." }] });
    // The report is filed in the hub thread without another hub model request.
    await waitFor(() => call("ui/thread/open", { threadId: "hub" }), view => view.status === "done" &&
      view.items.some(item => item.kind === "user" && item.input?.[0]?.text.includes("Refined report.")));
    expect(requests.some(request => request.model === "hub" &&
      request.messages.some(message => text(message).includes("Refined report.")))).toBe(false);

    await call("ui/thread/start", { threadId: "act", role: "act", projectId: "selected" });
    const actStart = requests.length;
    await send("act", '/format "API compatibility"');
    const act = await waitFor(() => call("ui/thread/open", { threadId: "act" }), view => view.status === "done");
    expect(act.items.find(item => item.kind === "user").input[0].text).toBe("Formatted: API compatibility / default");
    expect(text(requests[actStart].messages.at(-1))).toMatch(/^Formatted: API compatibility \/ default(?:\n|$)/);
    await call("ui/thread/start", { threadId: "chat", role: "chat", cwd: root });
    await send("chat", '/format "API compatibility"');
    const chat = await waitFor(() => call("ui/thread/open", { threadId: "chat" }), view => view.status === "done");
    expect(chat.items.find(item => item.kind === "user").input[0].text).toBe('/format "API compatibility"');
    expect(text(requests.at(-1).messages.at(-1))).toMatch(/^\/format "API compatibility"(?:\n|$)/);
    await core.stop();
    core = new Core(options);
    await core.start();
    expect((await state()).requirements[0]).toMatchObject({ skills: ["review", "refine"], mcp: ["docs"] });
    expect(await readFile(join(options.dataDir, "requirements.json"), "utf8")).not.toContain("synthetic-private-config");
  } finally {
    await core.stop();
    server.stop(true);
    await rm(root, { recursive: true, force: true });
  }
}, 20_000);

test.skipIf(!agent || !python)("MCP settings update each project at idle boundaries and preserve tool declarations", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "filo-mcp-settings-")));
  const projects = ["first", "second"].map(id => ({ id, name: id, cwd: join(root, id) }));
  const selectedModel = model("mcp-settings");
  const logPath = project => join(root, `${project.id}-mcp.log`);
  const serverFor = (project, enabled) => ({ name: "docs", scope: "project", enabled,
    status: enabled ? "ready" : "disabled", transport: "stdio",
    spec: enabled ? { command: python, args: [resolve("agent/tools/mcp_fixture.py"), "small", logPath(project)], kind: "other",
      ...(project.id === "second" && { exposure: "hidden", toolExposure: [
        { pattern: "a*", exposure: "hidden" }, { pattern: "*", exposure: "deferred" }, { pattern: "identity", exposure: "direct" },
      ] }) } : null,
  });
  const requests = [];
  const asks = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const body = await request.json();
    requests.push(body);
    const latest = body.messages.at(-1);
    if (latest.role === "tool") {
      if (latest.tool_call_id === "fixture-tool_search") {
        expect(text(latest)).toContain("mcp__docs__identity");
        expect(text(latest)).not.toContain("mcp__docs__ask");
        return tool("mcp_invoke", { name: "mcp__docs__identity", arguments: {} });
      }
      return reply({ content: `Fixture result ${text(latest)}` });
    }
    const input = text(latest);
    if (input.includes("Hold shared MCP")) return tool("mcp__docs__ask", {});
    if (input.includes("Try a disabled tool")) return tool("mcp__docs__identity", {});
    if (input.includes("Find newly enabled MCP")) return tool("tool_search", { query: "identity" });
    if (input.includes("Try a hidden tool")) return tool("mcp_invoke", { name: "mcp__docs__ask", arguments: {} });
    return reply({ content: "Primer complete" });
  } });
  const core = new Core({ binary: agent, dataDir: join(root, "core"), sessionsDir: join(root, "sessions"),
    emit: (method, params) => { if (method === "ui/request/added") asks.push(params); } });
  const call = (method, params = {}) => core.call(method, params);
  const configure = (first, second) => call("host/runtime/configure", {
    dispatch: { hub: { cwd: root, model: selectedModel }, leadModel: selectedModel, workerModel: selectedModel, projects },
    capabilities: { user: { skills: [], prompts: [], mcp: [] }, projects: projects.map((project, index) =>
      ({ ...project, skills: [], prompts: [], trusted: true, mcp: [serverFor(project, [first, second][index])] })) },
    providers: [{ id: "fixture", api: "openai-completions", baseUrl: server.url.href, token: "local-fixture", headers: {},
      models: [{ id: selectedModel.id, name: "Settings fixture", contextWindow: 16000, maxTokens: 1024,
        input: ["text"], cost: {}, thinkingLevelMap: {} }] }],
  });
  const start = (threadId, projectId) => call("ui/thread/start", { threadId, projectId, role: "act" });
  const send = (threadId, prompt) => call("ui/turn/start", { threadId, input: [{ type: "text", text: prompt }], context: { sections: {} } });
  const view = threadId => call("ui/thread/open", { threadId });
  const mcp = async threadId => (await call("ui/capability/list", { threadId })).thread.mcp[0];
  const reconnect = threadId => call("ui/capability/reconnect", { threadId, server: "docs" });
  const toolNames = prompt => requests.find(request => text(request.messages.at(-1)).includes(prompt))
    ?.tools.map(item => item.function.name);
  try {
    await Promise.all(projects.map(({ cwd }) => mkdir(cwd)));
    await core.start();
    await configure(true, false);
    await start("active", "first");
    await start("peer", "first");
    await start("other", "second");
    const beforeManagement = requests.length;
    for (const command of ["/mcp", " /mcp login docs", "/mcp logout docs", "/mcp reconnect", "/mcp unknown"]) {
      await expect(send("active", command)).rejects.toThrow("MCP");
    }
    expect(requests).toHaveLength(beforeManagement);
    expect(await reconnect("active")).toEqual({ name: "docs", connection: "connected", toolCount: 2 });
    expect(await reconnect("peer")).toEqual({ name: "docs", connection: "connected", toolCount: 2 });
    const pids = (await readFile(logPath(projects[0]), "utf8")).trim().split("\n").map(line => Number(line.split(" ")[1]));
    expect(new Set(pids).size).toBe(2);
    await send("other", "Primer before enabling");
    await waitFor(() => view("other"), thread => thread.status === "done");
    await send("active", "Hold shared MCP");
    const allow = await waitFor(() => asks.find(item => item.params?.tool === "mcp__docs__ask"), Boolean);
    await call("ui/request/answer", { id: allow.id, result: { decision: "allow" } });
    const input = await waitFor(() => asks.find(item => item.method === "user/input"), Boolean);
    await expect(reconnect("active")).rejects.toThrow("空闲");
    await expect(reconnect("peer")).rejects.toThrow("MCP server is in use");

    await configure(false, true);
    expect(await mcp("active")).toMatchObject({ enabled: true, connection: "connected" });
    expect(await mcp("peer")).toMatchObject({ enabled: false, status: "disabled" });
    expect(await mcp("other")).toMatchObject({ enabled: true, status: "ready" });
    await expect(reconnect("peer")).rejects.toThrow("未启用");
    await call("ui/request/answer", { id: input.id, result: { value: "finish-current-call" } });
    await waitFor(() => view("active"), thread => thread.status === "done" && thread.items.some(item => item.text?.includes("finish-current-call")));
    await waitFor(() => mcp("active"), row => row.enabled === false && row.connection === undefined);
    await waitFor(() => {
      try { process.kill(pids[1], 0); return false; }
      catch (error) { if (error.code === "ESRCH") return true; throw error; }
    }, Boolean);

    await send("active", "Try a disabled tool");
    await waitFor(() => view("active"), thread => thread.status === "done" && thread.items.some(item => item.text?.includes("MCP tool is unavailable")));
    expect(toolNames("Try a disabled tool")).toEqual(toolNames("Hold shared MCP"));
    expect(asks.filter(item => item.params?.threadId === "active" && item.method === "tool/permission")).toHaveLength(1);

    await send("other", "Find newly enabled MCP");
    const indirect = await waitFor(() => asks.find(item => item.params?.threadId === "other" && item.params?.tool === "mcp__docs__identity"), Boolean);
    await call("ui/request/answer", { id: indirect.id, result: { decision: "allow" } });
    await waitFor(() => view("other"), thread => thread.status === "done");
    expect(toolNames("Find newly enabled MCP")).toEqual(toolNames("Primer before enabling"));
    expect(toolNames("Primer before enabling")).toContain("tool_search");
    expect(toolNames("Find newly enabled MCP")).not.toContain("mcp__docs__identity");
    await send("other", "Try a hidden tool");
    await waitFor(() => view("other"), thread => thread.status === "done" && thread.items.some(item => item.text?.includes("MCP tool is unavailable")));
    expect(asks.filter(item => item.params?.threadId === "other" && item.method === "tool/permission")).toHaveLength(1);
    await start("fresh", "second");
    await send("fresh", "Primer with explicit direct tool");
    await waitFor(() => view("fresh"), thread => thread.status === "done");
    expect(toolNames("Primer with explicit direct tool")).toContain("mcp__docs__identity");
    expect(toolNames("Primer with explicit direct tool")).not.toContain("mcp__docs__ask");
    expect((await readFile(logPath(projects[1]), "utf8")).trim().split("\n")).toHaveLength(1);
  } finally {
    await core.stop();
    server.stop(true);
    await rm(root, { recursive: true, force: true });
  }
}, 20_000);

test.skipIf(!agent || !python)("MCP user input preserves false, choices, text, JSON and cancellation", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "filo-mcp-input-")));
  const project = { id: "forms", name: "forms", cwd: root };
  const selected = model("forms");
  const asks = [];
  let received;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const latest = (await request.json()).messages.at(-1);
    if (latest.role !== "tool") return tool("mcp__docs__ask", {});
    received = text(latest);
    return reply({ content: "Done" });
  } });
  const core = new Core({ binary: agent, dataDir: join(root, "core"), sessionsDir: join(root, "sessions"),
    emit: (method, params) => { if (method === "ui/request/added") asks.push(params); } });
  const call = (method, params = {}) => core.call(method, params);
  const answer = (id, result) => call("ui/request/answer", { id, result });
  try {
    await core.start();
    await call("host/runtime/configure", {
      dispatch: { hub: { cwd: root, model: selected }, leadModel: selected, workerModel: selected, projects: [project] },
      capabilities: { user: { skills: [], prompts: [], mcp: [] }, projects: [{ ...project, skills: [], prompts: [], trusted: true,
        mcp: [{ name: "docs", scope: "project", enabled: true, status: "ready", transport: "stdio",
          spec: { command: python, args: [resolve("agent/tools/mcp_fixture.py"), "forms", join(root, "forms.log")], kind: "other" } }] }] },
      providers: [{ id: "fixture", api: "openai-completions", baseUrl: server.url.href, token: "local-fixture", headers: {},
        models: [{ id: selected.id, name: "Forms", contextWindow: 16000, maxTokens: 1024, input: ["text"], cost: {}, thinkingLevelMap: {} }] }],
    });
    const threadId = "forms";
    await call("ui/thread/start", { threadId, projectId: project.id, role: "act" });
    await call("ui/turn/start", { threadId, input: [{ type: "text", text: "Request forms" }], context: { sections: {} } });
    const next = () => waitFor(() => asks.shift(), Boolean);
    const permission = await next();
    expect(permission.method).toBe("tool/permission");
    await answer(permission.id, { decision: "allow" });
    for (const [kind, result] of [["confirm", { value: false }], ["select", { value: "PDF" }],
      ["input", { value: "Report" }], ["editor", { value: '{"start":2,"end":6}' }], ["input", { cancelled: true }]]) {
      const entry = await next();
      expect(entry).toMatchObject({ method: "user/input", params: { kind, threadId } });
      if (kind === "select") {
        expect(entry.params.options).toEqual(["HTML", "PDF"]);
        await expect(answer(entry.id, { value: "CSV" })).rejects.toThrow("Invalid request answer");
      }
      await expect(answer(entry.id, { ...result, cancelled: false })).rejects.toThrow("Invalid request answer");
      await answer(entry.id, result);
    }
    expect(await waitFor(() => received, Boolean)).toContain(
      '[{"appendix": false}, {"format": "PDF"}, {"label": "Report"}, {"end": 6, "start": 2}, "cancel"]');
  } finally {
    await core.stop();
    server.stop(true);
    await rm(root, { recursive: true, force: true });
  }
}, 20_000);
