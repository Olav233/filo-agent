import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Core } from "../core.js";
import { Dispatch, nextSteps, sameModel } from "../dispatch.js";
import { RpcError } from "../rpc.js";

const agent = process.env.FILO_TEST_AGENT;
const model = id => ({ provider: "fixture", id });
const input = text => [{ type: "text", text }];
const projectToolNames = ["read", "write", "edit", "bash", "grep", "find", "ls", "session_history",
  "update_plan", "update_project_map", "run_worker", "collect_worker", "read_worker_report"].sort();
const workerReport = "The read-only worker verified the sample.";
const leadReport = "The project lead reviewed the worker result.\n\n**下一步建议**\n1. 先核对样本范围，避免漏项。\n2. 再汇总结果。";
const messageText = message => typeof message?.content === "string" ? message.content :
  (message?.content ?? []).map(part => part.text ?? "").join("\n");

function reply(delta, usage) {
  const reason = delta.tool_calls ? "tool_calls" : "stop";
  const frames = [
    { choices: [{ index: 0, delta, finish_reason: null }] },
    { choices: [{ index: 0, delta: {}, finish_reason: reason }], usage },
  ];
  return new Response(frames.map(frame => "data: " + JSON.stringify(frame) + "\n\n").join("") + "data: [DONE]\n\n",
    { headers: { "Content-Type": "text/event-stream" } });
}

function tool(name, args) {
  return reply({ tool_calls: [{ index: 0, id: "call-" + name, type: "function",
    function: { name, arguments: JSON.stringify(args) } }] });
}

async function waitFor(get, predicate) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const value = await get();
    if (predicate(value)) return value;
    await Bun.sleep(20);
  }
  throw new Error("Dispatch integration did not reach the expected state");
}

test.skipIf(!agent)("a hub can propose its first project, with creation bound to one explicit confirmation", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "filo-new-project-")));
  const workspace = join(root, "workspace");
  const alternate = join(root, "alternate");
  const folder = join(workspace, "Edited name");
  const requests = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const body = await request.json();
    requests.push(body);
    if (body.model === "lead") return reply({ content: "Created project completed its requirement." });
    const latest = body.messages.at(-1);
    if (latest.role === "tool" || messageText(latest).startsWith("项目回报")) return reply({ content: "Acknowledged." });
    const userId = messageText(latest).match(/filo-user:[0-9a-f]{24}/)?.[0];
    return tool("propose_new_project", { name: "proposed", description: "Initial description", reason: "No suitable project",
      requirement: "Make the requested sample", userMessageIds: [userId] });
  } });
  const core = new Core({ binary: agent, dataDir: join(root, "core"), sessionsDir: join(root, "sessions") });
  const call = (method, params = {}) => core.call(method, params);
  const snapshot = () => call("ui/subscribe");
  const configuration = {
    dispatch: { hub: { cwd: root, model: model("hub") }, leadModel: model("lead"), workerModel: model("lead"),
      workspaceRoot: workspace, hubDispatch: "auto", projects: [] },
    providers: [{ id: "fixture", api: "openai-completions", baseUrl: server.url.toString(), token: "fixture", headers: {},
      models: ["hub", "lead"].map(id => ({ id, name: id, contextWindow: 16000, maxTokens: 1024,
        input: ["text"], cost: {}, thinkingLevelMap: {} })) }],
  };
  const configure = changes => call("host/runtime/configure", { ...configuration, dispatch: { ...configuration.dispatch, ...changes } });
  const propose = async text => {
    await call("ui/turn/start", { threadId: "hub", input: input(text), context: { sections: {} } });
    return (await waitFor(snapshot, view => view.requests.some(request => request.draft?.newProject)))
      .requests.find(request => request.draft?.newProject);
  };
  try {
    await Promise.all([mkdir(workspace), mkdir(alternate)]);
    await core.start();
    await configure({});
    await call("ui/thread/start", { threadId: "hub", role: "hub" });
    const dismissed = await propose("Draft a new project, then cancel the card.");
    expect(dismissed.draft.newProject).toEqual({ root: workspace, name: "proposed", description: "Initial description" });
    expect((await snapshot()).requirements).toEqual([]);
    await call("ui/requirement/dismiss", { requestId: dismissed.id });
    await expect(call("host/requirement/create/prepare", { requestId: dismissed.id })).rejects.toThrow();
    await waitFor(snapshot, view => view.threads[0]?.status === "done");

    const card = await propose("Start a new project with the approved settings.");
    const requestId = card.id;
    await expect(call("ui/requirement/start", { requestId })).rejects.toThrow();
    await expect(call("host/requirement/create/prepare", { requestId, name: "../escape" })).rejects.toThrow();
    await configure({ workspaceRoot: alternate });
    await expect(call("host/requirement/create/prepare", { requestId, name: "Edited name" })).rejects.toThrow();
    await configure({});
    await expect(call("host/requirement/create/prepare", { requestId, skills: ["../invalid"] })).rejects.toThrow();
    const approved = await call("host/requirement/create/prepare", { requestId, name: "Edited name", skills: ["review"], mcp: [],
      description: "Edited scope", requirement: "Use the confirmed requirement", workerLimit: 2 });
    expect(approved).toMatchObject({ root: workspace, name: "Edited name", description: "Edited scope" });
    await expect(call("ui/requirement/dismiss", { requestId })).rejects.toThrow();
    expect((await snapshot()).requirements).toEqual([]);

    // The desktop host is responsible for directory creation and registration.
    await mkdir(folder);
    await configure({ projects: [{ id: "made", name: "Edited name", cwd: folder, description: "Edited scope" },
      { id: "other", name: "Different project", cwd: alternate }] });
    await expect(call("host/requirement/create/finish", { requestId, reservation: approved.reservation, projectId: "other" })).rejects.toThrow();
    await expect(call("host/requirement/create/finish", { requestId, reservation: "stale", projectId: "made" })).rejects.toThrow();
    const row = await call("host/requirement/create/finish", { requestId, reservation: approved.reservation, projectId: "made" });
    expect(row).toMatchObject({ skills: ["review"], mcp: [], project: { cwd: folder, description: "Edited scope" }, requirement: "Use the confirmed requirement", workerLimit: 2 });
    await waitFor(snapshot, view => view.requirements[0]?.delivery === "submitted" && view.threads[0]?.status === "done");
    expect(requests.filter(request => request.model === "lead")).toHaveLength(1);

    const existing = await propose("Prefer an existing project after all.");
    await expect(call("ui/requirement/start", { requestId: existing.id, projectId: "other", mcp: "bad" })).rejects.toThrow();
    const reused = await call("ui/requirement/start", { requestId: existing.id, projectId: "other", skills: [], mcp: ["docs"] });
    expect(reused).toMatchObject({ skills: [], mcp: ["docs"] });
    expect(reused.project.id).toBe("other");
    await waitFor(snapshot, view => view.requirements.find(entry => entry.id === reused.id)?.delivery === "submitted");
  } finally {
    await core.stop();
    server.stop(true);
    await rm(root, { recursive: true, force: true });
  }
}, 10_000);

test.skipIf(!agent)("an open hub keeps web tool declarations while Exa access changes", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "filo-web-search-")));
  const requests = [];
  const searches = [];
  const token = "99999999-9999-4999-8999-999999999999";
  const page = "https://example.com/filo";
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const pathname = new URL(request.url).pathname;
    const body = await request.json();
    if (pathname.startsWith("/__filo_exa/")) {
      searches.push({ pathname, body, authorization: request.headers.get("authorization") });
      if (body.query === "Fixture provider error") return new Response("private-provider-error", { status: 429 });
      return Response.json({ results: [{ url: page, title: "Fixture source", text: "Fixture page text",
        highlights: ["Fixture search excerpt"] }] });
    }
    requests.push(body);
    if (body.messages.at(-1)?.role === "tool") return reply({ content: "The model saw the tool result." });
    const prompt = body.messages.map(messageText).join("\n");
    if (prompt.includes("Fetch this page")) return tool("web_fetch", { url: page });
    return tool("web_search", { query: prompt.includes("Upstream failure") ? "Fixture provider error" : "Fixture search", numResults: 4 });
  } });
  const core = new Core({ binary: agent, dataDir: join(root, "core"), sessionsDir: join(root, "sessions") });
  const call = (method, params = {}) => core.call(method, params);
  const runtime = {
    dispatch: { hub: { cwd: root, model: model("hub") }, leadModel: model("hub"), workerModel: model("hub"), projects: [] },
    providers: [{ id: "fixture", api: "openai-completions", baseUrl: server.url.toString(), token: "fixture", headers: {},
      models: [{ id: "hub", name: "Hub", contextWindow: 16000, maxTokens: 1024, input: ["text"], cost: {}, thinkingLevelMap: {} }] }],
  };
  const enabled = { ...runtime, webSearch: { baseUrl: new URL("/__filo_exa", server.url).href, token } };
  let position = 0;
  const turn = async (prompt, expected) => {
    await call("ui/turn/start", { threadId: "hub", input: input(prompt), context: { sections: {} } });
    await waitFor(() => call("ui/subscribe"), state => state.threads[0]?.status === "done");
    const [request, completion] = requests.slice(position);
    position = requests.length;
    expect(request.tools.filter(entry => entry.function.name.startsWith("web_")).map(entry => entry.function.name))
      .toEqual(["web_search", "web_fetch"]);
    expect(messageText(completion.messages.at(-1))).toContain(expected);
    return request;
  };
  try {
    await core.start();
    await call("host/runtime/configure", runtime);
    const opened = await call("ui/thread/start", { threadId: "hub", role: "hub" });
    expect((await turn("Search while disabled", "联网搜索已关闭")).messages.map(messageText).join("\n"))
      .toContain("Web search tools are disabled.");
    expect(searches).toEqual([]);

    await call("host/runtime/configure", enabled);
    expect((await turn("Search while enabled", "Fixture search excerpt")).messages.map(messageText).join("\n"))
      .toContain("Web search tools are enabled.");
    await turn("Upstream failure", "请求过多");
    await turn("Fetch this page", "Fixture page text");
    expect(searches.map(({ pathname }) => pathname)).toEqual(["/__filo_exa/search", "/__filo_exa/search", "/__filo_exa/contents"]);
    expect(searches[0]).toMatchObject({ body: { query: "Fixture search", numResults: 4 }, authorization: `Bearer ${token}` });
    expect(searches[2].body).toMatchObject({ urls: [page] });

    await call("host/runtime/configure", runtime);
    await turn("Check after disabling", "联网搜索已关闭");
    expect(searches).toHaveLength(3);
    expect((await call("ui/thread/open", { threadId: "hub" })).sessionRef).toBe(opened.thread.sessionRef);
    const captured = JSON.stringify(requests);
    expect(captured).not.toContain(token);
    expect(captured).not.toContain("private-provider-error");
    if (process.env.FILO_DISPATCH_DEMO === "1") {
      console.log("Same hub session: disabled → 0 Exa requests; enabled → search results and page text; disabled again → 0 additional requests.");
    }
  } finally {
    await core.stop();
    server.stop(true);
    await rm(root, { recursive: true, force: true });
  }
});

test.skipIf(!agent)("the hub and lead receive only their own validated answers after UI reconnect", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "filo-ask-user-")));
  const answers = new Map();
  const events = [];
  let hubTurn = 0;
  let originalId;
  const leadPlan = [{ title: "检查数据", status: "done" }, { title: "生成报告", status: "in_progress" },
    { title: "复核", status: "pending" }];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const { model: role, messages } = await request.json();
    if (messages.at(-1).role === "tool") {
      const response = messageText(messages.at(-1));
      if (role === "lead" && response.includes("Use findings.csv")) {
        answers.set(role, response);
        return tool("update_plan", { steps: [...leadPlan, { title: "  ", status: "pending" }] });
      }
      if (role === "hub") answers.set(role, response);
      return reply({ content: `${role} finished` });
    }
    if (role === "lead") return tool("ask_user", { question: "Which output name?", options: ["Draft.csv", "Final.csv"] });
    if (role !== "hub") return reply({ content: "Worker has no questions" });
    hubTurn++;
    if (hubTurn === 2) return tool("propose_requirement", { project: "fixture", title: "Question fixture",
      requirement: "Prepare a report.", userMessageIds: [originalId] });
    return tool("ask_user", { question: "Which sections belong in the report?", multiple: true,
      options: [{ label: "Findings", recommended: true }, { label: "Methods" }] });
  } });
  const core = new Core({ binary: agent, dataDir: join(root, "core"), sessionsDir: join(root, "sessions"),
    emit: (method, params) => events.push({ method, params }) });
  const call = (method, params = {}) => core.call(method, params);
  const snapshot = () => call("ui/subscribe");
  const awaiting = async name => (await waitFor(snapshot, state => state.requests.some(request => request.params.name === name)))
    .requests.find(request => request.params.name === name);
  const send = text => call("ui/turn/start", { threadId: "hub", input: input(text), context: { sections: {} } });
  const answer = (request, result) => call("ui/request/answer", { id: request.id, result });
  try {
    await core.start();
    await call("host/runtime/configure", {
      dispatch: { hub: { cwd: root, model: model("hub") }, leadModel: model("lead"), workerModel: model("worker"),
        projects: [{ id: "fixture", name: "Fixture project", cwd: root }] },
      providers: [{ id: "fixture", api: "openai-completions", baseUrl: server.url.toString(), token: "fixture", headers: {},
        models: ["hub", "lead", "worker"].map(id => ({ id, name: id, contextWindow: 16000, maxTokens: 1024,
          input: ["text"], cost: {}, thinkingLevelMap: {} })) }],
    });
    const thread = await call("ui/thread/start", { threadId: "hub", role: "hub" });
    await send("Prepare a report with the best sections.");
    const hub = await awaiting("ask_user");
    expect(hub).toMatchObject({ question: { role: "hub", multiple: true, options: [{ label: "Findings", recommended: true }, { label: "Methods" }] } });
    expect((await snapshot()).requests).toContainEqual(hub);
    const alerts = () => events.filter(e => e.method === "host/notification").map(e => e.params);
    expect(alerts()).toEqual([{ kind:"input", subject:expect.any(String), body:"Which sections belong in the report?" }]);
    await expect(answer(hub, { action: "answer", choices: ["Not an option"] })).rejects.toThrow();
    await answer(hub, { action: "answer", choices: ["Methods", "Findings"], note: "Include a source appendix" });
    await expect(answer(hub, { action: "skip" })).rejects.toThrow();
    await waitFor(snapshot, state => state.threads.find(thread => thread.threadId === "hub")?.status === "done");
    expect(answers.get("hub")).toContain("「Findings」、「Methods」");
    expect(answers.get("hub")).toContain("Include a source appendix");
    const history = await call("ui/thread/open", { threadId: "hub" });
    originalId = history.items.find(item => item.kind === "user").id;
    expect(history.items.find(item => item.tool === "ask_user" && item.result).result.content[0].text)
      .toStartWith("Which sections belong in the report?\n用户选择了");
    const saved = await call("ui/session/read", { sessionRef: thread.sessionRef, includeItems: true });
    expect(saved.items.some(item => item.tool === "ask_user" &&
      item.result?.content[0]?.text.includes("Include a source appendix"))).toBe(true);

    await send("Proceed with the report.");
    const draft = await awaiting("propose_requirement");
    const row = await call("ui/requirement/start", { requestId: draft.id });
    const lead = await awaiting("ask_user");
    expect(lead).toMatchObject({ params: { threadId: row.leadThreadId }, question: { role: "lead", source: "Fixture project", text: "Which output name?" } });
    await answer(lead, { action: "answer", note: "Use findings.csv" });
    await waitFor(snapshot, state => state.requirements[0]?.delivery === "submitted");
    expect(answers.get("lead")).toContain("Use findings.csv");
    expect(answers.get("hub")).not.toContain("Use findings.csv");
    expect((await snapshot()).requirements[0].plan).toEqual(leadPlan);
    const published = events.find(event => event.method === "ui/requirement/updated" && event.params.plan?.length);
    expect(published.params).toMatchObject({ id: row.id, status: "running", plan: leadPlan });
    expect(JSON.parse(await readFile(join(root, "core", "requirements.json"), "utf8"))[0].plan).toEqual(leadPlan);

    await waitFor(snapshot, state => state.threads.find(thread => thread.threadId === "hub")?.status === "done");
    expect(alerts().filter(a => a.kind === "input")).toHaveLength(2);
    expect(alerts().filter(a => a.kind === "taskCard")).toEqual([
      { kind:"taskCard", subject:"Fixture project", body:"Prepare a report." }
    ]);
    expect(alerts().filter(a => a.kind === "reported")).toEqual([
      { kind:"reported", subject:"Fixture project", body:"Question fixture" }
    ]);
    expect(alerts().filter(a => a.kind === "completed")).toHaveLength(2);
    // The report is filed in the hub thread as it is; the hub model is not asked to repeat it.
    const filed = await call("ui/thread/open", { threadId: "hub" });
    expect(filed.items.some(item => item.kind === "user" && item.input?.[0]?.text.startsWith("项目回报 "))).toBe(true);
    expect(hubTurn).toBe(2);
    await send("One more question.");
    const skipped = await awaiting("ask_user");
    await answer(skipped, { action: "skip" });
    await waitFor(snapshot, state => state.threads.find(thread => thread.threadId === "hub")?.status === "done");
    expect(answers.get("hub")).toContain("用户跳过了这个问题");
    await send("Cancel this question.");
    const canceled = await awaiting("ask_user");
    await call("ui/turn/abort", { threadId: "hub" });
    await waitFor(snapshot, state => !state.requests.some(request => request.id === canceled.id));
    await expect(answer(canceled, { action: "skip" })).rejects.toThrow();
    expect(events.some(event => event.method === "ui/request/removed" && event.params.id === canceled.id)).toBe(true);
    if (process.env.FILO_DISPATCH_DEMO === "1") {
      console.log("Hub question survived reconnect, invalid choices stayed pending, answers returned to hub and lead, and an aborted question was withdrawn.");
    }
  } finally {
    await core.stop();
    server.stop(true);
    await rm(root, { recursive: true, force: true });
  }
}, 10000);

test.skipIf(!agent)("chat and registered project sessions keep their roles and run independently", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "filo-conversations-")));
  const workspace = join(root, "workspace");
  const project = join(root, "project");
  const requests = [];
  let releaseWork;
  const workMayFinish = new Promise(resolve => { releaseWork = resolve; });
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const body = await request.json();
    requests.push(body);
    if (body.model === "lead") await workMayFinish;
    return reply({ content: `reply from ${body.model}` }, { prompt_tokens: 40, completion_tokens: 10, total_tokens: 50 });
  } });
  const core = new Core({ binary: agent, dataDir: join(root, "core"), sessionsDir: join(root, "sessions") });
  const call = (method, params = {}) => core.call(method, params);
  try {
    await Promise.all([mkdir(workspace), mkdir(project)]);
    await core.start();
    const dispatch = {
      hub: { cwd: workspace, model: model("hub") }, leadModel: model("lead"), workerModel: model("worker"),
      projects: [{ id: "registered", name: "Example", cwd: project }], approvalMode: "ask",
    };
    await call("host/runtime/configure", { dispatch, providers: [{
      id: "fixture", api: "openai-completions", baseUrl: server.url.toString(), token: "fixture", headers: {},
      models: ["hub", "lead", "worker"].map(id => ({ id, name: id, contextWindow: 16000,
        maxTokens: 1024, input: id === "hub" ? ["text", "image"] : ["text"], cost: {}, thinkingLevelMap: {} })),
    }] });
    await expect(call("ui/thread/start", { threadId: "invalid", role: "act", projectId: "missing", cwd: project }))
      .rejects.toThrow("Project is not registered");
    const work = await call("ui/thread/start", { threadId: "work", role: "act", projectId: "registered", cwd: workspace });
    expect(work.thread).toMatchObject({ role: "act", projectId: "registered", cwd: project, model: model("lead") });
    await call("ui/thread/open", { threadId: "work" });
    const projectInput = 'Work\n\n@"example notes.txt"';
    await call("ui/turn/start", { threadId: "work", input: input(projectInput), context: { sections: {} } });
    await call("ui/thread/close", { threadId: "work" });
    const chat = await call("ui/thread/start", { threadId: "chat", role: "chat", cwd: workspace, tools: ["write"] });
    expect(chat.thread).toMatchObject({ role: "chat", cwd: workspace, model: model("hub") });
    await call("ui/thread/open", { threadId: "chat" });
    const chatText = 'Chat\n\n<file path="sample.txt">\nAttachment fixture: 昨天\n</file>';
    const image = { type: "image", mimeType: "image/png",
      data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+k8xEAAAAASUVORK5CYII=" };
    const chatInput = [...input(chatText), image];
    await call("ui/turn/start", { threadId: "chat", input: chatInput, context: { sections: {} } });
    await waitFor(() => call("ui/subscribe"), snapshot => snapshot.threads.some(thread => thread.threadId === "chat" && thread.status === "done"));
    expect((await call("ui/thread/open", { threadId: "chat" })).items.some(item => item.text === "reply from hub")).toBe(true);
    expect(await call("ui/thread/usage", { threadId: "chat" })).toMatchObject({
      tokens: { total: 50 }, contextUsage: { contextWindow: 16000 }, userMessages: 1, assistantMessages: 1,
    });
    const chatRequest = requests.find(request => request.model === "hub");
    expect(chatRequest.tools ?? []).toEqual([]);
    expect(chatRequest.messages.find(message => message.role === "user").content).toEqual([
      { type: "text", text: chatText },
      { type: "image_url", image_url: { url: `data:${image.mimeType};base64,${image.data}` } },
    ]);
    const history = await call("ui/session/read", { sessionRef: chat.sessionRef, includeItems: true });
    expect(history.items.find(item => item.kind === "user").input).toEqual(chatInput);
    const projectRequest = requests.find(request => request.model === "lead");
    expect(messageText(projectRequest.messages.find(message => message.role === "user")))
      .toBe(projectInput);
    expect(projectRequest.tools.some(entry => entry.function.name === "write")).toBe(true);
    expect(projectRequest.tools.map(entry => entry.function.name).sort()).toEqual(projectToolNames);
    releaseWork();
    const settled = await waitFor(() => call("ui/subscribe"), snapshot =>
      snapshot.threads.find(thread => thread.threadId === "work" && thread.status === "done"));
    expect(settled.threads.find(thread => thread.threadId === "work").unread).toBe(true);
    await call("ui/thread/stop", { threadId: "work" });
    const resumed = await call("ui/thread/resume", { threadId: "work", role: "chat", cwd: workspace });
    expect(resumed.thread).toMatchObject({ role: "act", projectId: "registered", cwd: project });
    await call("host/dispatch/configure", { ...dispatch, projects: [] });
    await expect(call("ui/turn/start", { threadId: "work", input: input("Work again"), context: { sections: {} } }))
      .rejects.toThrow("Project is not registered");
    await call("ui/thread/stop", { threadId: "work" });
    await expect(call("ui/thread/resume", { threadId: "work" })).rejects.toThrow("Project is not registered");
  } finally {
    releaseWork();
    try { await core.stop(); } finally {
      await server.stop(true);
      await rm(root, { recursive: true, force: true });
    }
  }
});

function fixtureCheckpoint() {
  return ["Goal", "Constraints & Preferences", "Completed Work", "Current State", "Blockers",
    "Key Decisions", "Pending User Asks", "Critical Context & Relevant Files"]
    .map(title => "## " + title + "\nFixture checkpoint.").join("\n\n");
}

test.skipIf(!agent)("project tools survive forks, permission changes, checkpoints and cold starts", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "filo-toolset-")));
  const project = join(root, "project"), dataDir = join(root, "state");
  const requests = [], events = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    const body = await req.json();
    if (messageText(body.messages.at(-1)).includes("Create a handoff checkpoint")) {
      return reply({ content: fixtureCheckpoint() });
    }
    requests.push(body);
    return reply({ content: "Ready" });
  } });
  const start = () => new Core({ binary: agent, dataDir, sessionsDir: join(root, "sessions"),
    browser: { binary: join(root, "unused"), setting: join(root, "disabled") },
    emit: (method, params) => events.push({ method, params }) });
  let core = start();
  const call = (method, params) => core.call(method, params);
  const dispatch = { hub: { cwd: root, model: model("hub") }, leadModel: model("lead"), workerModel: model("worker"),
    projects: [{ id: "p", name: "Project", cwd: project }], approvalMode: "plan" };
  const runtime = { dispatch, providers: [{ id: "fixture", api: "openai-completions", baseUrl: server.url.href,
    token: "fixture", headers: {}, models: ["hub", "lead", "worker"].map(id => ({ id, name: id, contextWindow: 300000,
      maxTokens: 4096, input: ["text"], cost: {}, thinkingLevelMap: {} })) }] };
  const send = async (threadId, text = "Next") => {
    await call("ui/turn/start", { threadId, input: input(text), context: { sections: {} } });
    return waitFor(() => call("ui/thread/open", { threadId }), s => s.status === "done");
  };
  const names = () => requests.at(-1).tools.map(t => t.function.name).sort();
  const readOnly = ["find", "grep", "ls", "read"];
  const writable = ["bash", "edit", "read", "write"];
  try {
    await mkdir(project);
    await core.start();
    await call("host/runtime/configure", runtime);
    const act = { role: "act", projectId: "p", threadId: "work" };
    await expect(call("ui/thread/start", { ...act, toolset: "other" })).rejects.toThrow("toolset");
    await expect(call("ui/thread/start", { ...act, toolset: "compute" })).rejects.toThrow("toolset");
    await call("ui/thread/start", { ...act, toolset: "basic" });
    const view = await send("work", "Earlier material. ".repeat(6000));
    expect(names()).toEqual(readOnly);
    const itemId = view.items.find(item => item.kind === "assistant").id;
    const fork = await call("ui/thread/fork", { threadId: "work", itemId, newThreadId: "branch" });
    expect(fork.thread.toolset).toBe("basic");
    await send("branch");
    expect(names()).toEqual(readOnly);
    dispatch.approvalMode = "edits";
    await call("host/dispatch/configure", dispatch);
    await send("work");
    expect(names()).toEqual(readOnly);
    await call("ui/thread/compact", { threadId: "work" });
    const checkpoint = await waitFor(() => events.find(e => e.method === "ui/thread/compacted"), Boolean);
    expect(checkpoint.params.compacted).toBe(true);
    await send("work");
    expect(names()).toEqual(writable);
    for (const toolset of ["basic", "search"]) {
      await call("ui/thread/start", { ...act, threadId: toolset, toolset });
      await send(toolset);
      expect(names()).toEqual(toolset === "basic" ? writable : [...writable, "find", "grep", "ls"].sort());
    }
    await core.stop();
    const index = join(dataDir, "threads.json");
    const rows = JSON.parse(await readFile(index, "utf8"));
    delete rows.find(row => row.threadId === "branch").toolset;
    rows.find(row => row.threadId === "work").toolset = "compute";
    await writeFile(index, JSON.stringify(rows));
    core = start();
    await core.start();
    await call("host/runtime/configure", runtime);
    await expect(call("ui/thread/resume", { threadId:"work", toolset:"team" })).rejects.toThrow("新建");
    await call("ui/thread/resume", { threadId:"work" });
    await send("work");
    expect(names()).toEqual(projectToolNames);
    await call("ui/thread/resume", { threadId:"branch" });
    await send("branch");
    expect(names()).toEqual(projectToolNames);
    for (const threadId of ["basic", "search"]) {
      await call("ui/thread/resume", { threadId });
      await send(threadId);
      expect(names()).toEqual(projectToolNames);
    }
    const restored = await call("ui/thread/open", { threadId: "work" });
    expect(restored.items.some(item => item.id === itemId)).toBe(true);
    await call("ui/thread/fork", { threadId: "work", itemId, newThreadId: "restored-branch" });
    await send("restored-branch");
    expect(names()).toEqual(projectToolNames);
  } finally {
    await core.stop();
    await server.stop(true);
    await rm(root, { recursive: true, force: true });
  }
}, 15000);

test.skipIf(!agent)("composer model selection is local to the conversation and survives restarting the core", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "filo-composer-model-")));
  const project = join(root, "project");
  const dataDir = join(root, "core");
  const requests = [];
  const hold = Promise.withResolvers();
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const body = await request.json();
    const endpoint = new URL(request.url).pathname.split("/")[1];
    const text = messageText(body.messages.at(-1));
    requests.push({ endpoint, text, thinking: body.reasoning_effort });
    if (text.includes("Hold this turn")) await hold.promise;
    return reply({ content: `${endpoint} answered` });
  } });
  const primary = { provider: "primary", id: "shared" };
  const second = { provider: "second", id: "shared" };
  const configuration = {
    dispatch: { hub: { cwd: root, model: primary }, leadModel: primary, workerModel: primary,
      projects: [{ id: "project", name: "Project", cwd: project }] },
    providers: [primary, second].map(({ provider, id }) => ({ id: provider, api: "openai-completions",
      baseUrl: new URL(provider + "/", server.url).toString(), token: "fixture", headers: {},
      models: [{ id, name: id, contextWindow: 16000, maxTokens: 1024, input: ["text"], cost: {},
        thinkingLevelMap: provider === "second" ? { high: "high" } : {} }],
    })),
  };
  const create = () => new Core({ binary: agent, dataDir, sessionsDir: join(root, "sessions") });
  let core = create();
  const call = (method, params = {}) => core.call(method, params);
  const set = (threadId, settings) => call("ui/thread/model/set", { threadId, ...settings });
  const send = (threadId, text) => call("ui/turn/start", { threadId, input: input(text), context: { sections: {} } });
  const view = threadId => call("ui/thread/open", { threadId });
  const done = threadId => waitFor(() => view(threadId), state => state.status === "done");
  try {
    await mkdir(project);
    await core.start();
    await call("host/runtime/configure", configuration);
    expect(await call("ui/model/list")).toEqual(expect.arrayContaining([
      expect.objectContaining(primary), expect.objectContaining(second),
    ]));
    const chatDraft = { threadId: "chat", role: "chat", cwd: root };
    await expect(call("ui/thread/start", { ...chatDraft, modelPreference: { model: { ...second, id: "missing" } } }))
      .rejects.toThrow("所选模型当前不可用");
    expect((await call("ui/subscribe")).threads).toHaveLength(0);
    expect((await call("ui/thread/start", { ...chatDraft, modelPreference: { model: second, thinking: "high" } })).thread)
      .toMatchObject({ model: second, thinking: "high" });
    await send("chat", "First message from the draft");
    expect((await done("chat")).items.at(-1).text).toBe("second answered");
    expect(requests.find(row => row.text.includes("First message from the draft")))
      .toMatchObject({ endpoint: "second", thinking: "high" });
    // A project session runs the lead preference, so it neither starts with nor keeps its own choice.
    await expect(call("ui/thread/start", { threadId: "draft-work", role: "act", projectId: "project",
      modelPreference: { model: second, thinking: "high" } })).rejects.toThrow("仅新建普通对话可指定模型");
    await call("ui/thread/start", { threadId: "work", role: "act", projectId: "project" });
    await expect(set("work", { model: second })).rejects.toThrow("项目会话使用项目主控的模型");
    await expect(call("ui/thread/start", { threadId: "hub", role: "hub", modelPreference: { model: second } }))
      .rejects.toThrow("仅新建普通对话可指定模型");
    await call("ui/thread/start", { threadId: "hub", role: "hub" });
    await expect(set("hub", { model: second })).rejects.toThrow("请在可继续的对话里选择模型");
    await expect(set("chat", { model: primary, thinking: "high" })).rejects.toThrow("不支持该思考等级");
    await expect(set("chat", { model: { ...second, id: "missing" } })).rejects.toThrow("所选模型当前不可用");
    expect(await set("chat", { model: primary })).toMatchObject({ model: primary, thinking: "off" });
    expect(await set("chat", { model: second })).toMatchObject({ model: second, thinking: "off" });
    expect(await set("chat", { thinking: "high" })).toMatchObject({ model: second, thinking: "high" });

    const settings = join(dataDir, "threads.json");
    const previous = join(dataDir, "threads-before-test.json");
    await rename(settings, previous);
    await mkdir(settings);
    try {
      await expect(set("chat", { model: primary })).rejects.toThrow("暂时无法保存会话模型");
      expect(await view("chat")).toMatchObject({ model: second, thinking: "high" });
    } finally {
      await rm(settings, { recursive: true });
      await rename(previous, settings);
    }

    await send("chat", "Hold this turn");
    await waitFor(() => requests, rows => rows.some(row => row.text.includes("Hold this turn")));
    await expect(set("chat", { model: primary })).rejects.toThrow("Wait for the conversation to finish");
    await send("work", "Check the other session");
    expect((await done("work")).items.at(-1).text).toBe("primary answered");
    hold.resolve();
    expect((await done("chat")).items.at(-1).text).toBe("second answered");
    expect(requests.find(row => row.text.includes("Hold this turn"))).toMatchObject({ endpoint: "second", thinking: "high" });
    await send("hub", "Check the hub baseline");
    expect((await done("hub")).items.at(-1).text).toBe("primary answered");

    await call("ui/thread/stop", { threadId: "work" });
    await core.stop();
    core = create();
    await core.start();
    await call("host/runtime/configure", configuration);
    expect((await call("ui/thread/resume", { threadId: "chat" })).thread).toMatchObject({ model: second, thinking: "high" });
    expect((await call("ui/thread/resume", { threadId: "work" })).thread).toMatchObject({ model: primary, thinking: "off" });
    await send("work", "Use the lead model");
    expect((await done("work")).items.at(-1).text).toBe("primary answered");
    await send("chat", "Use the saved conversation model");
    const resumedAnswer = (await done("chat")).items.at(-1);
    expect(resumedAnswer.text).toBe("second answered");
    expect(requests.find(row => row.text.includes("Use the saved conversation")))
      .toMatchObject({ endpoint: "second", thinking: "high" });
    expect((await call("ui/thread/fork", { threadId: "chat", itemId: resumedAnswer.id, newThreadId: "branch" })).thread)
      .toMatchObject({ model: second, thinking: "high" });
    expect((await view("hub")).model).toEqual(primary);

    // An update of the provider's models can take a saved level away. The nearest one is used and kept.
    const offering = thinkingLevelMap => ({ ...configuration, providers: configuration.providers.map(entry =>
      entry.id === "second" ? { ...entry, models: [{ ...entry.models[0], thinkingLevelMap }] } : entry) });
    await call("host/runtime/configure", offering({ low: "low", max: "max" }));
    await send("chat", "Go on without that level");
    await done("chat");
    expect(requests.at(-1)).toMatchObject({ endpoint: "second", thinking: "max" });
    await call("ui/thread/stop", { threadId: "chat" });
    await call("host/runtime/configure", offering({ low: "low" }));
    await call("ui/thread/resume", { threadId: "chat" });
    await send("chat", "Go on after a restart");
    expect(await done("chat")).toMatchObject({ model: second, thinking: "low" });
    expect(requests.at(-1)).toMatchObject({ endpoint: "second", thinking: "low" });
    // The same for a new chat that starts from the saved settings.
    expect((await call("ui/thread/start", { ...chatDraft, threadId: "later", modelPreference: { model: second, thinking: "high" } })).thread)
      .toMatchObject({ model: second, thinking: "low" });
    // A model that always thinks has no "off", whether that was saved or nothing was ever chosen.
    await call("host/runtime/configure", offering({ off: null, low: "low", high: "high", max: "max" }));
    expect((await call("ui/model/list")).find(model => model.provider === "second").thinkingLevels).toEqual(["low", "high", "max"]);
    for (const [threadId, thinking] of [["silent", "off"], ["unset", undefined]]) {
      expect((await call("ui/thread/start", { ...chatDraft, threadId, modelPreference: { model: second, ...(thinking && { thinking }) } })).thread)
        .toMatchObject({ model: second, thinking: "high" });
      await send(threadId, "Think in " + threadId);
      await done(threadId);
      expect(requests.at(-1)).toMatchObject({ endpoint: "second", thinking: "high" });
    }
    await expect(set("silent", { thinking: "off" })).rejects.toThrow("不支持该思考等级");

    await call("ui/thread/stop", { threadId: "chat" });
    await call("host/runtime/configure", { ...configuration, providers: [configuration.providers[0]] });
    await expect(call("ui/thread/resume", { threadId: "chat" })).rejects.toThrow("Model is unavailable");
    await expect(set("chat", { model: second })).rejects.toThrow("所选模型当前不可用");
    expect(await set("chat", { model: primary })).toMatchObject({ model: primary, thinking: "off" });
    expect((await call("ui/thread/resume", { threadId: "chat" })).thread).toMatchObject({ model: primary, thinking: "off" });
    await send("chat", "Use the replacement model");
    expect((await done("chat")).items.at(-1).text).toBe("primary answered");
  } finally {
    hold.resolve();
    try { await core.stop(); } finally {
      await server.stop(true);
      await rm(root, { recursive: true, force: true });
    }
  }
});

test.skipIf(!agent)("a project session follows the project lead preference and picks up its changes", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "filo-lead-preference-")));
  const project = join(root, "project");
  const requests = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const body = await request.json();
    const endpoint = new URL(request.url).pathname.split("/")[1];
    requests.push({ endpoint, text: messageText(body.messages.at(-1)), thinking: body.reasoning_effort });
    return reply({ content: `${endpoint} answered` });
  } });
  const primary = { provider: "primary", id: "shared" };
  const second = { provider: "second", id: "shared" };
  // As the host does after saving a preference: new settings, then a refresh of the sessions.
  const configure = async modelPreferences => {
    await core.call("host/runtime/configure", runtime(modelPreferences));
    await core.call("host/model/preferences/refresh", {});
  };
  const runtime = modelPreferences => ({
    dispatch: { hub: { cwd: root, model: primary }, leadModel: primary, workerModel: primary,
      projects: [{ id: "project", name: "Project", cwd: project }], modelPreferences },
    providers: [primary, second].map(({ provider, id }) => ({ id: provider, api: "openai-completions",
      baseUrl: new URL(provider + "/", server.url).toString(), token: "fixture", headers: {},
      models: [{ id, name: id, contextWindow: 16000, maxTokens: 1024, input: ["text"], cost: {},
        thinkingLevelMap: { high: "high" } }],
    })),
  });
  const core = new Core({ binary: agent, dataDir: join(root, "core"), sessionsDir: join(root, "sessions") });
  const call = (method, params = {}) => core.call(method, params);
  const view = threadId => call("ui/thread/open", { threadId });
  const send = async (threadId, text) => {
    await call("ui/turn/start", { threadId, input: input(text), context: { sections: {} } });
    return waitFor(() => view(threadId), state => state.status === "done");
  };
  try {
    await mkdir(project);
    await core.start();
    await configure({ lead: { model: second, thinking: "high" } });
    expect((await call("ui/thread/start", { threadId: "work", role: "act", projectId: "project" })).thread)
      .toMatchObject({ model: second, thinking: "high" });
    expect((await send("work", "Use the lead preference")).items.at(-1).text).toBe("second answered");
    expect(requests.at(-1)).toMatchObject({ endpoint: "second", thinking: "high" });

    // A changed preference reaches the idle session without a new message.
    await configure({ lead: { model: primary, thinking: "off" } });
    await waitFor(() => view("work"), state => sameModel(state.model, primary) && state.thinking === "off");
    expect((await send("work", "Use the changed preference")).items.at(-1).text).toBe("primary answered");

    // The project's own lead model wins over the role's, with the role's thinking level.
    await configure({ lead: { model: primary, thinking: "high" }, projects: { project: { lead: second } } });
    await waitFor(() => view("work"), state => sameModel(state.model, second) && state.thinking === "high");
    await send("work", "Use the project lead model");
    expect(requests.at(-1)).toMatchObject({ endpoint: "second", thinking: "high" });
  } finally {
    try { await core.stop(); } finally {
      await server.stop(true);
      await rm(root, { recursive: true, force: true });
    }
  }
}, 15000);

test.skipIf(!agent)("manual compaction preserves the transcript and uses the selected model context window", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "filo-manual-context-")));
  const release = Promise.withResolvers();
  let summaries = 0;
  const summary = fixtureCheckpoint();
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const body = await request.json();
    if (messageText(body.messages.at(-1)).includes("Create a handoff checkpoint")) {
      summaries++;
      await release.promise;
      return reply({ content: summary });
    }
    return reply({ content: "Fixture reply." });
  } });
  const emit = [];
  const core = new Core({ binary: agent, dataDir: join(root, "core"), sessionsDir: join(root, "sessions"),
    emit: (method, params) => emit.push({ method, params }) });
  const call = (method, params = {}) => core.call(method, params);
  const primary = { provider: "primary", id: "shared" };
  const second = { provider: "second", id: "shared" };
  const providers = [primary, second].map(({ provider, id }) => ({ id: provider, api: "openai-completions",
    baseUrl: server.url.toString(), token: "fixture", headers: {}, models: [{ id, name: id, contextWindow: 500000,
      ...(provider === "primary" && { contextWindowOverride: 300000 }), maxTokens: 4096, input: ["text"], cost: {}, thinkingLevelMap: {} }],
  }));
  const view = threadId => call("ui/thread/open", { threadId });
  const usage = threadId => call("ui/thread/usage", { threadId });
  const send = (threadId, text) => call("ui/turn/start", { threadId, input: input(text), context: { sections: {} } });
  const done = threadId => waitFor(() => view(threadId), state => state.status === "done");
  const result = threadId => waitFor(() => emit.find(packet => packet.method === "ui/thread/compacted" && packet.params.threadId === threadId), Boolean);
  try {
    await core.start();
    await call("host/runtime/configure", { providers, dispatch: { hub: { cwd: root, model: primary },
      leadModel: primary, workerModel: primary, projects: [] } });
    expect(await call("ui/model/list")).toEqual(expect.arrayContaining([expect.objectContaining({ ...primary, contextWindow: 500000 })]));
    await call("ui/thread/start", { threadId: "chat", role: "chat", cwd: root });
    await call("ui/thread/start", { threadId: "other", role: "chat", cwd: root, modelPreference: { model: second } });
    expect((await usage("chat")).contextUsage.contextWindow).toBe(300000);
    expect((await usage("other")).contextUsage.contextWindow).toBe(500000);
    const original = "Earlier source material. ".repeat(5000);
    await send("chat", original);
    await done("chat");
    await send("chat", "Keep this recent request.");
    await done("chat");
    const before = await usage("chat");
    await call("ui/thread/stop", { threadId: "chat" });
    expect(await call("ui/thread/compact", { threadId: "chat" })).toEqual({ threadId: "chat" });
    await waitFor(() => summaries, value => value === 1);
    expect((await view("chat")).compacting).toBe(true);
    await expect(send("chat", "Do not start yet.")).rejects.toThrow("请等会话压缩完成");
    await send("other", "Another session can still reply.");
    await done("other");
    release.resolve();
    expect((await result("chat")).params).toEqual({ threadId: "chat", compacted: true });
    expect(await usage("chat")).toMatchObject({ contextUsage: { contextWindow: 300000 } });
    expect((await usage("chat")).contextUsage.tokens).toBeLessThan(before.contextUsage.tokens);
    expect(before.composition.messages).toBeGreaterThan(30_000);
    expect((await usage("chat")).composition.messages).toBeLessThan(1_000);
    const after = await view("chat");
    expect(after.compacting).toBe(false);
    expect(after.items.some(item => item.input?.[0]?.text === original)).toBe(true);
    expect(after.items.some(item => item.input?.[0]?.text === "Keep this recent request.")).toBe(true);
    const reset = structuredClone(providers);
    delete reset[0].models[0].contextWindowOverride;
    await call("host/providers/set", { providers: reset });
    expect((await usage("chat")).contextUsage.contextWindow).toBe(500000);
    await call("ui/thread/start", { threadId: "empty", role: "chat", cwd: root });
    await call("ui/thread/compact", { threadId: "empty" });
    expect((await result("empty")).params).toEqual({ threadId: "empty", compacted: false });
    expect(summaries).toBe(1);
  } finally {
    release.resolve();
    try { await core.stop(); } finally {
      await server.stop(true);
      await rm(root, { recursive: true, force: true });
    }
  }
});

test.skipIf(!agent)("a confirmed project runs in the background and returns its report to the original hub", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "filo-dispatch-")));
  const events = [];
  const requests = [];
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      expect(request.headers.get("authorization")).toBe("Bearer fixture");
      const body = await request.json();
      requests.push(body);
      const latest = body.messages.at(-1);
      switch (body.model) {
        case "hub":
          if (latest.role === "tool") return reply({ content: "The requirement was confirmed." });
          const ref = messageText(latest).match(/filo-user:[0-9a-f]{24}/)?.[0];
          if (!ref) throw new Error("Hub model request lacks the original message reference");
          return tool("propose_requirement", { project: "example", title: "Check the sample",
            requirement: "Verify the example project", userMessageIds: [ref],
            constraints: "Keep all files unchanged." });
        case "lead":
          expect(body.tools.some(entry => entry.function.name === "update_project_map")).toBe(true);
          expect(body.messages.map(messageText).join("\n")).toContain("Legacy map history for the lead");
          expect(JSON.stringify(body.messages)).toContain("简单任务自己做");
          expect(JSON.stringify(body.messages)).toContain("向中控汇报");
          expect(JSON.stringify(body.messages)).toContain("开工前先用 update_plan 公布计划");
          expect(JSON.stringify(body.messages)).toContain("下一步建议");
          expect(JSON.stringify(body.messages)).toContain("优先做什么和原因");
          if (latest.role === "tool") {
            expect(messageText(latest)).toContain(workerReport);
            return reply({ content: leadReport });
          }
          return tool("run_worker", { kind: "readonly", task: "Inspect the sample" });
        case "worker":
          expect(JSON.stringify(body.messages)).not.toContain("下一步建议");
          expect(body.tools.some(entry => entry.function.name === "update_project_map")).toBe(false);
          expect(body.messages.map(messageText).join("\n")).toContain("Read this fixture's entry point carefully");
          expect(body.messages.map(messageText).join("\n")).not.toContain("Legacy map history for the lead");
          if (latest.role === "tool") {
            expect(messageText(latest).trim()).toBe("Alternate project verified.");
            return reply({ content: workerReport });
          }
          expect(body.tools.some(entry => entry.function.name === "run_code")).toBe(false);
          return tool("read", { path: "fixture.txt" });
        default:
          throw new Error("Unexpected fixture model");
      }
    },
  });

 const config = { binary: agent, dataDir: join(root, "core"), sessionsDir: join(root, "sessions") };
  const core = new Core({ ...config, emit(method, params) {
    events.push({ method, params });
  } });
  const call = (method, params = {}) => core.call(method, params);
  let restarted;
  try {
    const hub = join(root, "hub");
    const project = join(root, "project");
    const otherProject = join(root, "alternate-project");
    await Promise.all([mkdir(hub), mkdir(project), mkdir(otherProject)]);
    await writeFile(join(otherProject, "fixture.txt"), "Alternate project verified.\n");
    await mkdir(join(otherProject, ".filo"));
    await writeFile(join(otherProject, ".filo", "context.md"),
      "## 约定\n- Read this fixture's entry point carefully\n\n## 最近任务\n- 2026-12-10 Legacy map history for the lead\n");
    await core.start();
    await call("host/runtime/configure", { providers: [{
      id: "fixture", api: "openai-completions", baseUrl: server.url.toString(), token: "fixture", headers: {},
      models: ["hub", "lead", "worker"].map(id => ({ id, name: id, contextWindow: 16000,
        maxTokens: 1024, input: ["text"], cost: {}, thinkingLevelMap: {} })),
    }], dispatch: {
      hub: { cwd: hub, model: model("hub") }, leadModel: model("lead"), workerModel: model("worker"),
      projects: [{ id: "example", name: "Example", cwd: project },
        { id: "alternate", name: "Alternate", cwd: otherProject }], workerLimit: 2, ptc: true,
    } });
    await call("ui/thread/start", { threadId: "hub", role: "hub", name: "Fixture hub" });
    await call("ui/thread/open", { threadId: "hub" });
    const original = "Please inspect the sample. Keep all files unchanged.";
    await call("ui/turn/start", { threadId: "hub", input: input(original), context: { sections: {} } });
    const pending = await waitFor(() => call("ui/subscribe"), state =>
      state.requests.some(request => request.params.name === "propose_requirement"));
    expect(pending.requirements).toEqual([]);
    const draft = pending.requests.find(request => request.params.name === "propose_requirement");
    await expect(call("ui/requirement/start", { requestId: draft.id, projectId: "missing" })).rejects.toThrow();
    await expect(call("ui/requirement/start", { requestId: draft.id, workerLimit: 7 })).rejects.toThrow();
    const approved = await call("ui/requirement/start", { requestId: draft.id, projectId: "alternate",
      requirement: "Verify the alternate project", workerLimit: 1 });
    await expect(call("ui/requirement/start", { requestId: draft.id })).rejects.toThrow();
    expect(approved).toMatchObject({ project: { cwd: otherProject }, requirement: "Verify the alternate project", workerLimit: 1 });
    const done = await waitFor(() => call("ui/subscribe"), state => state.requirements[0]?.delivery === "submitted");
    const requirement = done.requirements[0];
    const hubView = await call("ui/thread/open", { threadId: "hub" });
    const userMessageId = hubView.items.find(item => item.kind === "user" && item.input?.[0]?.text === original)?.id;
    expect(userMessageId).toBeString();
    expect(requirement).toMatchObject({ id: approved.id, status: "done", summary: leadReport,
      userMessages: [{ id: userMessageId, text: original }], constraints: "Keep all files unchanged." });
    expect(requirement.workers[0]).toMatchObject({ status: "done", summary: workerReport });
    const progress = events.filter(event => event.method === "ui/requirement/updated").map(event => event.params);
    expect(progress.some(r => r.phase === "plan" && r.status === "running" && r.lastEventAt > 0)).toBe(true);
    expect(progress.some(r => r.phase === "exec" && r.workers[0]?.activity?.tool === "read" &&
      r.workers[0]?.activity?.path === "fixture.txt")).toBe(true);
    expect(progress.some(r => r.phase === "review" && r.status === "running")).toBe(true);
    expect(requirement.phase).toBe("review");
    expect(requirement.activity).toBeNull();
    expect(await readFile(join(otherProject, ".filo", "context.md"), "utf8")).toContain("Check the sample");
    expect(events.some(event => event.method === "ui/requirement/updated" && event.params.status === "running")).toBe(true);
    expect(requests.find(request => request.model === "lead").messages.some(message =>
      messageText(message).includes(original))).toBe(true);
    expect(messageText(requests.find(request => request.model === "lead").messages.at(-1))).toContain("Verify the alternate project");
    expect(requests.filter(request => request.model === "worker")).toHaveLength(2);
    for (const request of requests) {
      expect((request.tools ?? []).some(entry => entry.function.name === "run_code"))
        .toBe(false);
    }
    expect(requests.filter(request => ["lead", "worker"].includes(request.model)).every(request =>
      !(request.tools ?? []).some(entry => entry.function.name.startsWith("web_")))).toBe(true);
    // The report is filed in the original hub as it is, without another hub model request.
    const filed = await waitFor(() => call("ui/thread/open", { threadId: "hub" }), thread =>
      thread.items.some(item => item.kind === "user" && item.input?.[0]?.text.includes(leadReport)));
    expect(filed.status).toBe("done");
    expect(requests.some(request => request.model === "hub" &&
      request.messages.some(message => messageText(message).includes(leadReport)))).toBe(false);
    if (process.env.FILO_DISPATCH_DEMO === "1") {
      console.log("Hub proposed → user confirmed → worker returned → lead reported → original hub filed the report while unsubscribed.");
    }
    await core.stop();
    const saved = JSON.parse(await readFile(join(root, "core", "requirements.json"), "utf8"));
    expect(saved[0].summary).toBe(leadReport);
    expect(saved[0].phase).toBe("review");
    expect(saved[0]).not.toHaveProperty("activity");
    expect(saved[0]).not.toHaveProperty("lastEventAt");
    expect(saved[0].workers[0]).not.toHaveProperty("activity");
    restarted = new Core(config);
    await restarted.start();
    expect((await restarted.call("ui/subscribe", {})).requirements[0]).toMatchObject({
      id: approved.id, status: "done", delivery: "submitted",
    });
  } finally {
    await restarted?.stop();
    await core.stop();
    server.stop(true);
    await rm(root, { recursive: true, force: true });
  }
}, 20000);

test.skipIf(!agent)("a project report and its lead are read together from either side", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "filo-dispatch-read-")));
  // The report waits here until the hub is off screen; otherwise it can arrive while the hub is open and be read at once.
  let hubClosed = Promise.withResolvers();
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      const body = await request.json();
      const latest = body.messages.at(-1);
      switch (body.model) {
        case "hub": {
          if (latest.role === "tool") return reply({ content: "Confirmed." });
          const ref = messageText(latest).match(/filo-user:[0-9a-f]{24}/)?.[0];
          return tool("propose_requirement", { project: "example", title: "Check the sample",
            requirement: "Verify the example project", userMessageIds: [ref] });
        }
        case "lead":
          if (latest.role === "tool" && messageText(latest).includes("Worker report")) {
            await hubClosed.promise;
            return reply({ content: "Lead report" });
          }
          return tool("run_worker", { kind: "readonly", task: "Inspect the sample" });
        case "worker":
          if (latest.role === "tool") return reply({ content: "Worker report" });
          return tool("read", { path: "fixture.txt" });
        default:
          throw new Error("Unexpected fixture model");
      }
    },
  });
  const core = new Core({ binary: agent, dataDir: join(root, "core"), sessionsDir: join(root, "sessions"), emit() {} });
  const call = (method, params = {}) => core.call(method, params);
  const unread = async () => Object.fromEntries((await call("ui/subscribe")).threads.map(t => [t.role === "worker" ? "worker" : t.role, t.unread]));
  try {
    const hub = join(root, "hub");
    const project = join(root, "project");
    await Promise.all([mkdir(hub), mkdir(project)]);
    await writeFile(join(project, "fixture.txt"), "Fixture.\n");
    await core.start();
    await call("host/runtime/configure", { providers: [{
      id: "fixture", api: "openai-completions", baseUrl: server.url.toString(), token: "fixture", headers: {},
      models: ["hub", "lead", "worker"].map(id => ({ id, name: id, contextWindow: 16000,
        maxTokens: 1024, input: ["text"], cost: {}, thinkingLevelMap: {} })),
    }], dispatch: {
      hub: { cwd: hub, model: model("hub") }, leadModel: model("lead"), workerModel: model("worker"),
      projects: [{ id: "example", name: "Example", cwd: project }], workerLimit: 1,
    } });
    await call("ui/thread/start", { threadId: "hub", role: "hub", name: "Fixture hub" });
    // Runs one requirement to its report while nothing is on screen.
    const runOne = async round => {
      hubClosed = Promise.withResolvers();
      await call("ui/thread/open", { threadId: "hub" });
      await call("ui/turn/start", { threadId: "hub", input: input("Please check the sample " + round), context: { sections: {} } });
      const pending = await waitFor(() => call("ui/subscribe"), state =>
        state.requests.some(request => request.params.name === "propose_requirement"));
      const draft = pending.requests.find(request => request.params.name === "propose_requirement");
      await call("ui/requirement/start", { requestId: draft.id, projectId: "example" });
      await waitFor(() => call("ui/subscribe"), state => state.threads.find(t => t.threadId === "hub")?.status === "done");
      // Polling subscribes again, which counts as leaving the screen: read the hub's own reply.
      await call("ui/thread/open", { threadId: "hub" });
      await call("ui/thread/close", { threadId: "hub" });
      hubClosed.resolve();
      const done = await waitFor(() => call("ui/subscribe"), state => state.requirements.length === round &&
        state.requirements.at(-1).delivery === "submitted");
      return done.requirements.at(-1);
    };
    const first = await runOne(1);
    expect(await unread()).toEqual({ hub: true, lead: true, worker: true });
    // Reading the report in the hub also reads the project session it came from.
    await call("ui/thread/open", { threadId: "hub" });
    expect(await unread()).toEqual({ hub: false, lead: false, worker: false });
    await call("ui/thread/close", { threadId: "hub" });
    const second = await runOne(2);
    expect(second.leadThreadId).not.toBe(first.leadThreadId);
    const states = (await call("ui/subscribe")).threads;
    expect(states.find(t => t.threadId === second.leadThreadId).unread).toBe(true);
    expect(states.find(t => t.threadId === "hub").unread).toBe(true);
    // Reading the project session clears the hub's dot for that report.
    await call("ui/thread/open", { threadId: second.leadThreadId });
    expect((await call("ui/subscribe")).threads.find(t => t.threadId === "hub").unread).toBe(false);
  } finally {
    await core.stop();
    server.stop(true);
    await rm(root, { recursive: true, force: true });
  }
}, 30000);

test.skipIf(!agent)("the hub classifies only referenced attachments and hands them off after confirmation", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "filo-hub-attachments-")));
  const hub = join(root, "hub");
  const project = join(root, "server");
  const nested = join(project, "nested");
  const filename = join(nested, "notes with spaces.txt");
  const previous = join(project, "unrelated.txt");
  const external = join(root, "reference.txt");
  const sourcePath = join(nested, "sample.png");
  const image = { type: "image", mimeType: "image/png", name: "sample.png", sourcePath,
    data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+k8xEAAAAASUVORK5CYII=" };
  const events = [];
  const requests = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const body = await request.json();
    requests.push(body);
    const latest = messageText(body.messages.findLast(message => message.role === "user"));
    if (body.model !== "hub") return reply({ content: "The project received its attachments." });
    if (!latest.includes("Share these attachments") || body.messages.some(message => message.role === "tool")) {
      return reply({ content: "Received." });
    }
    const id = latest.match(/filo-user:[a-f0-9]{24}/)?.[0];
    return tool("propose_requirement", { project: "server", requirement: "Review these attachments.", userMessageIds: [id],
      files: [{ path: filename, role: "modify" }, { path: previous, role: "modify" }] });
  } });
  const core = new Core({ binary: agent, dataDir: join(root, "core"), sessionsDir: join(root, "sessions"),
    emit: (method, params) => events.push({ method, params }) });
  const call = (method, params = {}) => core.call(method, params);
  try {
    await Promise.all([mkdir(hub), mkdir(nested, { recursive: true })]);
    await Promise.all([writeFile(filename, "Nested attachment"), writeFile(previous, "Old attachment"),
      writeFile(external, "Reference only"), writeFile(sourcePath, Buffer.from(image.data, "base64"))]);
    await core.start();
    await call("host/runtime/configure", { dispatch: {
      hub: { cwd: hub, model: model("hub") }, leadModel: model("lead"), workerModel: model("lead"),
      projects: [{ id: "server", name: "Server", cwd: project }, { id: "nested", name: "Nested", cwd: nested }],
    }, providers: [{
      id: "fixture", api: "openai-completions", baseUrl: server.url.toString(), token: "fixture", headers: {},
      models: ["hub", "lead"].map(id => ({ id, name: id, contextWindow: 16000, maxTokens: 1024,
        input: id === "hub" ? ["text"] : ["text", "image"], cost: {}, thinkingLevelMap: {} })),
    }] });
    const thread = await call("ui/thread/start", { threadId: "hub-attachments", role: "hub" });
    await call("ui/thread/open", { threadId: "hub-attachments" });
    const send = input => call("ui/turn/start", { threadId: "hub-attachments", input, context: { sections: {} } });
    await send(input(`Earlier attachment\n\n@"${previous}"`));
    await waitFor(() => call("ui/thread/open", { threadId: "hub-attachments" }), value => value.status === "done");
    await send([...input(`Share these attachments\n\n@"${filename}"\n@"${external}"`), image]);
    const pending = await waitFor(() => events.find(item => item.method === "ui/request/added" && item.params.draft)?.params, Boolean);
    expect(requests.every(request => request.model === "hub")).toBe(true);
    expect(JSON.stringify(requests)).not.toContain(image.data);
    expect(messageText(requests.at(-1).messages.findLast(message => message.role === "user"))).toContain("Nested");
    expect(pending.draft.files.map(file => file.path)).toEqual([filename, external, sourcePath]);
    expect(pending.draft.files[0]).toMatchObject({ requestedRole: "modify", role: "reference", owner: { id: "nested" } });
    expect(JSON.stringify(pending.draft)).not.toContain(image.data);
    const row = await call("ui/requirement/start", { requestId: pending.id, projectId: "nested" });
    expect(row.files[0]).toMatchObject({ role: "modify" });
    expect(row.files[1]).toMatchObject({ role: "reference", owner: { kind: "external" } });
    await waitFor(() => call("ui/subscribe"), snapshot => snapshot.requirements.some(item => item.id === row.id && item.status === "done"));
    const lead = requests.find(request => request.model === "lead");
    const handoff = lead.messages.find(message => message.role === "user");
    expect(messageText(handoff)).toContain('@"notes with spaces.txt"');
    expect(messageText(handoff)).toContain(external);
    expect(messageText(handoff)).not.toContain(previous);
    expect(handoff.content).toContainEqual({ type: "image_url", image_url: { url: `data:image/png;base64,${image.data}` } });
    const saved = await call("ui/session/read", { sessionRef: thread.sessionRef, includeItems: true });
    expect(saved.items.flatMap(item => item.input ?? [])).toContainEqual({ ...image, displayOnly: true });
    const journal = (await readFile(join(root, "sessions", thread.sessionRef), "utf8")).trim().split("\n").map(JSON.parse);
    expect(journal.some(entry => entry.type === "custom" && entry.customType === "filo.attachments" &&
      JSON.stringify(entry.data).includes(image.data))).toBe(true);
    expect(JSON.stringify(journal.filter(entry => entry.type === "message"))).not.toContain(image.data);
  } finally {
    try { await core.stop(); } finally {
      await server.stop(true);
      await rm(root, { recursive: true, force: true });
    }
  }
}, 15_000);

test.skipIf(!agent)("confirmed follow-ups wait in order and resume the original lead session", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "filo-follow-up-")));
  const project = join(root, "project");
  const requests = [];
  const events = [];
  const firstLead = Promise.withResolvers();
  const original = "Inspect the project and keep the source untouched.";
  const first = "Also inspect the sample. Keep the source untouched.";
  const second = "Add a short summary.";
  const later = "Please explain the last result.";
  const separate = "Please send a different report as its own request.";
  const followPlan = [{ title: "核对原始记录", status: "done" }, { title: "检查样例", status: "in_progress" }];
  const image = { type: "image", mimeType: "image/png", name: "follow-up.png",
    data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+k8xEAAAAASUVORK5CYII=" };
  const subsequent = new Map([
    [first, { message: "Inspect the sample too", constraints: "Read only" }],
    [second, { message: "Add a short summary", constraints: "A single paragraph" }],
    [later, { message: "Explain the last result", constraints: "" }],
    [separate, { message: "Create a different report" }],
  ]);
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const body = await request.json();
    requests.push(body);
    const latest = body.messages.at(-1);
    const content = messageText(latest);
    if (body.model === "lead") {
      if (content.startsWith("Inspect the project")) await firstLead.promise;
      if (latest.role === "tool") {
        expect(content).toContain("步骤已更新");
        const handoff = messageText(body.messages.findLast(message => message.role === "user"));
        return reply({ content: "Lead finished: " + handoff.split("\n")[0] });
      }
      if (content.startsWith("Inspect the sample with the original notes")) return tool("update_plan", { steps: followPlan });
      return reply({ content: "Lead finished: " + content.split("\n")[0] });
    }
    if (latest.role === "tool") {
      if (content.includes("作为新需求")) {
        expect(content).toContain("Edited separate draft");
        const id = content.split("userMessageIds：")[1];
        return tool("propose_requirement", { project: "example", requirement: "Edited separate draft", userMessageIds: [id] });
      }
      return reply({ content: "Acknowledged." });
    }
    if (content.startsWith("项目回报")) throw new Error("A project report must not start the hub model");
    const ref = content.match(/filo-user:[0-9a-f]{24}/)?.[0];
    if (content.startsWith(original)) {
      return tool("propose_requirement", { project: "example", requirement: "Inspect the project",
        userMessageIds: [ref], constraints: "Keep the source untouched" });
    }
    const change = [...subsequent].find(([source]) => content.startsWith(source))?.[1];
    const id = body.messages.filter(message => message.role === "system").map(messageText).join("\n")
      .match(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/)?.[0];
    if (!id || !change || !ref) throw new Error("Follow-up request lacks its references");
    return tool("follow_up_requirement", { id, ...change, userMessageIds: [ref] });
  } });
  const configuration = { binary: agent, dataDir: join(root, "core"), sessionsDir: join(root, "sessions"),
    emit(method, params) { events.push({ method, params }); } };
  let core = new Core(configuration);
  const call = (method, params = {}) => core.call(method, params);
  const snapshot = () => call("ui/subscribe");
  const select = threadId => call("ui/thread/open", { threadId });
  const send = async (threadId, text, attachments = []) => {
    const start = events.length;
    await call("ui/turn/start", { threadId, input: [...input(text), ...attachments], context: { sections: {} } });
    return waitFor(() => events.slice(start).find(event => event.method === "ui/request/added" &&
      event.params.draft?.hubThreadId === threadId)?.params, Boolean);
  };
  const approve = (draft, changes) => call("ui/requirement/start", { requestId: draft.id, ...changes });
  const leadRequests = () => requests.filter(request => request.model === "lead" && request.messages.at(-1).role === "user");
  try {
    await mkdir(project);
    await core.start();
    const runtime = { dispatch: {
      hub: { cwd: root, model: model("hub") }, leadModel: model("lead"), workerModel: model("lead"),
      projects: [{ id: "example", name: "Example", cwd: project }, { id: "other", name: "Other", cwd: root }],
    }, providers: [{ id: "fixture", api: "openai-completions", baseUrl: server.url.toString(),
      token: "fixture", headers: {}, models: ["hub", "lead"].map(id => ({ id, name: id, contextWindow: 16000,
        maxTokens: 1024, input: ["text", "image"], cost: {}, thinkingLevelMap: {} })) }] };
    await call("host/runtime/configure", runtime);
    await call("ui/thread/start", { threadId: "origin", role: "hub" });
    await call("ui/thread/start", { threadId: "follow", role: "hub" });
    const accepted = await approve(await send("origin", original));
    await waitFor(leadRequests, calls => calls.length === 1);
    const sessionRef = (await select(accepted.leadThreadId)).sessionRef;
    expect(sessionRef).toBeString();

    const draft = await send("follow", first, [image]);
    expect(draft.draft).toMatchObject({ target: accepted.id, requirement: "Inspect the sample too", constraints: "Read only",
      files: [{ kind: "image", name: image.name }] });
    expect((await snapshot()).requirements[0].followUps ?? []).toEqual([]);
    await expect(approve(draft, { projectId: "other" })).rejects.toThrow();
    const queued = await approve(draft, { requirement: "Inspect the sample with the original notes" });
    expect(queued).toMatchObject({ id: accepted.id, followUps: [
      { hubThreadId: "follow", requirement: "Inspect the sample with the original notes", status: "queued" },
    ] });
    await waitFor(() => select("follow"), view => view.status === "done");
    await approve(await send("follow", second));
    expect(leadRequests()).toHaveLength(1);
    await select(accepted.leadThreadId);
    firstLead.resolve();
    const finished = await waitFor(() => events.findLast(event => event.method === "ui/requirement/updated" &&
      event.params.id === accepted.id)?.params, row => row?.followUps?.at(-1)?.delivery === "submitted");
    expect(finished).toMatchObject({ id: accepted.id, leadThreadId: accepted.leadThreadId, sessionRef, status: "done",
      constraints: "A single paragraph", initialResult: { status: "done", summary: "Lead finished: Inspect the project" },
      followUps: [{ status: "done", summary: "Lead finished: Inspect the sample with the original notes" },
        { status: "done", summary: "Lead finished: Add a short summary" }] });
    expect(finished.plan).toBeUndefined();
    expect(finished.initialResult.phase).toBe("plan");
    const rounds = [finished.initialResult, ...finished.followUps];
    expect(new Set(rounds.map(round => round.reportItemId)).size).toBe(3);
    for (const round of rounds) expect(round.reportItemId).toBeString();
    expect(finished.followUps.map(round => round.phase)).toEqual(["exec", "plan"]);
    expect(finished.followUps[0].plan).toEqual(followPlan);
    expect(finished.followUps[1].plan).toBeUndefined();
    const reports = () => events.filter(e => e.method === "host/notification" && e.params.kind === "reported");
    expect(reports()).toHaveLength(1);
    expect(finished.userMessages.map(item => item.text)).toEqual([original, first, second]);
    expect(leadRequests().map(request => messageText(request.messages.at(-1)).split("\n")[0])).toEqual([
      "Inspect the project", "Inspect the sample with the original notes", "Add a short summary",
    ]);
    const context = request => {
      const current = messageText(request.messages.at(-1));
      return JSON.parse(current.match(/<filo-context-update>\n[^\n]+\n([^\n]+)\n/)[1])["filo.context.requirement-brief"];
    };
    expect(context(leadRequests()[1])).toContain(first);
    expect(context(leadRequests()[1])).toContain("Read only");
    expect(context(leadRequests()[1])).not.toContain(second);
    expect(context(leadRequests()[2])).toContain("A single paragraph");
    expect(context(leadRequests()[2])).not.toContain("Read only");
    expect(events.filter(event => event.method === "turn/started" && event.params.threadId === accepted.leadThreadId)).toHaveLength(2);
    expect(leadRequests()[1].messages.at(-1).content).toContainEqual({
      type: "image_url", image_url: { url: `data:image/png;base64,${image.data}` },
    });
    // The hub's model reads images too, so it judges the request by the picture itself.
    expect(JSON.stringify(requests.filter(request => request.model === "hub"))).toContain(image.data);
    await waitFor(() => select("follow"), view => view.status === "done" && view.items.some(item =>
      item.kind === "user" && item.input?.[0]?.text.startsWith("项目回报 ") &&
      item.input[0].text.includes("Lead finished: Add a short summary")));
    expect((await select("origin")).items.some(item =>
      item.kind === "user" && item.input?.[0]?.text.includes("Inspect the sample with the original notes"))).toBe(false);

    await core.stop();
    core = new Core(configuration);
    await core.start();
    await call("host/runtime/configure", runtime);
    await call("ui/thread/resume", { threadId: "follow" });
    expect(reports()).toHaveLength(1);
    const restored = (await snapshot()).requirements.find(row => row.id === accepted.id);
    expect(restored.followUps.map(round => round.reportItemId)).toEqual(finished.followUps.map(round => round.reportItemId));
    const restoredItems = (await select("follow")).items;
    for (const round of restored.followUps) {
      expect(restoredItems.find(item => item.id === round.reportItemId)?.input[0].text).toContain(round.summary);
    }
    await approve(await send("follow", later));
    const resumed = (await waitFor(snapshot, state => state.requirements[0].followUps?.at(-1)?.delivery === "submitted" &&
      state.requirements[0].followUps.length === 3)).requirements[0];
    expect(resumed).toMatchObject({ id: accepted.id, sessionRef, constraints: "" });
    expect(resumed.followUps[0].plan).toEqual(followPlan);
    expect(reports()).toHaveLength(2);
    expect(leadRequests()).toHaveLength(4);
    const history = await call("ui/session/read", { sessionRef, includeItems: true });
    expect(history.items.filter(item => item.kind === "user")).toHaveLength(4);
    await waitFor(() => select("follow"), view => view.status === "done");

    expect(await approve(await send("follow", separate), { asNew: true, requirement: "Edited separate draft" })).toBeNull();
    const replacement = await waitFor(snapshot, state => state.requests.some(item =>
      item.params.name === "propose_requirement" && item.draft?.requirement === "Edited separate draft"));
    const newDraft = replacement.requests.find(item => item.draft?.requirement === "Edited separate draft");
    await call("ui/requirement/dismiss", { requestId: newDraft.id });
    expect(leadRequests()).toHaveLength(4);
    expect((await snapshot()).requirements).toHaveLength(1);
    const saved = JSON.parse(await readFile(join(root, "core", "requirements.json"), "utf8"));
    expect(saved[0].followUps).toHaveLength(3);
    if (process.env.FILO_DISPATCH_DEMO === "1") {
      console.log("Initial lead → two confirmed follow-ups waited in order → core restarted → finished lead resumed from the same session → each follow-up went back to its hub.");
    }
  } finally {
    firstLead.resolve();
    try { await core.stop(); } finally {
      server.stop(true);
      await rm(root, { recursive: true, force: true });
    }
  }
}, 20_000);

test.skipIf(!agent)("live lead steering stays in the requirement and later direct chat stays local", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "filo-lead-input-")));
  const project = join(root, "project");
  const requests = [];
  const firstLead = Promise.withResolvers();
  const original = "Inspect the project.";
  const followUp = "Follow up: explain the readme.";
  const allText = body => body.messages.map(messageText).join("\n");
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const body = await request.json();
    requests.push(body);
    const latest = body.messages.at(-1);
    const content = messageText(latest);
    if (body.model === "lead") {
      if (content.startsWith("Inspect the project")) await firstLead.promise;
      return reply({ content: "Lead finished: " + content.split("\n")[0] });
    }
    if (latest.role === "tool") return reply({ content: "Acknowledged." });
    if (content.startsWith("项目回报")) throw new Error("A project report must not start the hub model");
    const ref = content.match(/filo-user:[0-9a-f]{24}/)?.[0];
    if (content.startsWith(followUp)) {
      const id = allText(body).match(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/)?.[0];
      return tool("follow_up_requirement", { id, message: "Explain the readme",
        userMessageIds: [allText(body).match(/filo-user:[0-9a-f]{24}/g)?.at(-1)] });
    }
    return tool("propose_requirement", { project: "example", requirement: "Inspect the project", userMessageIds: [ref] });
  } });
  const core = new Core({ binary: agent, dataDir: join(root, "core"), sessionsDir: join(root, "sessions"), emit() {} });
  const call = (method, params = {}) => core.call(method, params);
  const snapshot = () => call("ui/subscribe");
  const leadTurns = () => requests.filter(request => request.model === "lead" && request.messages.at(-1).role === "user");
  const leadInputs = () => leadTurns().map(request => messageText(request.messages.at(-1)).split("\n")[0]);
  // Reports filed in the hub thread (they never start the hub model).
  const hubReports = async () => (await call("ui/thread/open", { threadId: "hub" })).items
    .filter(item => item.kind === "user" && item.input?.[0]?.text.startsWith("项目回报 "));
  const type = (threadId, text) => call("ui/turn/start", { threadId, input: input(text), context: { sections: {} } });
  const draftFor = async () => (await waitFor(snapshot, view => view.requests.some(item => item.draft))).requests.find(item => item.draft);
  try {
    await mkdir(project);
    await core.start();
    await call("host/runtime/configure", { dispatch: {
      hub: { cwd: root, model: model("hub") }, leadModel: model("lead"), workerModel: model("lead"),
      projects: [{ id: "example", name: "Example", cwd: project }],
    }, providers: [{ id: "fixture", api: "openai-completions", baseUrl: server.url.toString(),
      token: "fixture", headers: {}, models: ["hub", "lead"].map(id => ({ id, name: id, contextWindow: 16000,
        maxTokens: 1024, input: ["text"], cost: {}, thinkingLevelMap: {} })) }] });
    await call("ui/thread/start", { threadId: "hub", role: "hub" });
    await type("hub", original);
    const accepted = await call("ui/requirement/start", { requestId: (await draftFor()).id });
    const lead = accepted.leadThreadId;
    await waitFor(leadInputs, inputs => inputs.length === 1);

    // Live input belongs to this turn. A stale turn must never open a new one.
    const steered = await type(lead, "Also check the readme.");
    expect(steered.turnId).toBeTruthy();
    await expect(core.agent.call("turn/start", { threadId:lead, input:input("Stale"),
      context:{sections:{}}, behavior:"steer", expectedTurnId:"wrong" })).rejects.toThrow();
    expect((await call("ui/thread/open", {threadId:lead})).queue.steering).toHaveLength(1);
    expect(leadInputs()).toHaveLength(1);
    firstLead.resolve();
    await waitFor(leadInputs, inputs => inputs.includes("Also check the readme."));
    const direct = leadTurns().find(request => messageText(request.messages.at(-1)).startsWith("Also check the readme."));
    expect(allText(direct)).toContain("需求由中控转来");
    expect(allText(direct)).not.toContain("用户直接和你对话");
    let view = await waitFor(() => call("ui/thread/open", { threadId: lead }), thread => thread.status === "done" &&
      thread.items.some(item => item.kind === "assistant" && item.text === "Lead finished: Also check the readme."));
    expect(view.items.filter(item => item.kind === "user")).toHaveLength(2);
    let state = await waitFor(snapshot, current => current.requirements[0].initialResult?.delivery === "submitted");
    expect(state.requirements[0]).toMatchObject({ status: "done" });
    expect(state.requirements[0].followUps ?? []).toHaveLength(0);
    expect(state.requirements[0].initialResult.summary).toContain("Also check the readme.");
    expect(await hubReports()).toHaveLength(1);

    // Once idle it is an ordinary project conversation: typing starts a turn at once.
    await type(lead, "Summarize the findings.");
    view = await waitFor(() => call("ui/thread/open", { threadId: lead }), thread => thread.status === "done" &&
      thread.items.some(item => item.kind === "assistant" && item.text === "Lead finished: Summarize the findings."));
    expect(await hubReports()).toHaveLength(1);

    expect(allText(leadTurns().at(-1))).toContain("用户直接和你对话");
    await expect(core.agent.call("turn/start", { threadId:lead, input:input("Late"),
      context:{sections:{}}, behavior:"steer", expectedTurnId:steered.turnId })).rejects.toThrow();
    // A follow-up from the hub still runs in the same lead session and reports back.
    await type("hub", followUp);
    await call("ui/requirement/start", { requestId: (await draftFor()).id });
    state = await waitFor(snapshot, current => current.requirements[0].followUps?.[0]?.delivery === "submitted");
    expect(state.requirements[0].followUps[0]).toMatchObject({ status: "done" });
    // It sees the direct conversation, and its latest context no longer says the user is present.
    const resumed = leadTurns().at(-1);
    expect(allText(resumed)).toContain("Summarize the findings.");
    const latest = messageText(resumed.messages.at(-1));
    expect(latest).toContain("Sections not listed are as in the system prompt.");
    expect(latest).not.toContain("用户直接和你对话");
    await waitFor(hubReports, reports => reports.length === 2);
    const history = await call("ui/session/read", { sessionRef: state.requirements[0].sessionRef, includeItems: true });
    expect(history.items.filter(item => item.kind === "user")).toHaveLength(4);

    // Workers stay with the requirement; the lead's own controls are the user's.
    await expect(call("ui/thread/resume", { threadId: lead })).rejects.toThrow();
  } finally {
    try { await core.stop(); } finally {
      await server.stop(true);
      await rm(root, { recursive: true, force: true });
    }
  }
}, 20_000);

test.skipIf(!agent)("the core auto-dispatches eligible work in the background without granting write permission", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "filo-auto-dispatch-")));
  const project = join(root, "project");
  const other = join(root, "other");
  const target = join(project, "report.txt");
  const external = join(other, "sample.txt");
  const missing = join(project, "missing.txt");
  const events = [];
  const leadInputs = [];
  let firstRequirement;
  const separateText = "Try a missing original requirement.";
  const initialText = "Write a test report in Example, then do the second check in Other.";
  const reference = message => messageText(message).match(/filo-user:[0-9a-f]{24}/)?.[0];
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      const body = await request.json();
      const latest = body.messages.at(-1);
      const content = messageText(latest);
      if (body.model === "worker") {
        return latest.role === "tool" ? reply({ content: "Worker revised the report." }) :
          tool("edit", { path: "report.txt", edits: [{ oldText: "approved write\n", newText: "worker edit\nextra line\n" }] });
      }
      if (body.model === "lead") {
        if (latest.tool_call_id === "call-write") {
          return tool("run_worker", { kind: "modify", title: "Review report", task: "Revise the approved report." });
        }
        if (latest.tool_call_id === "call-run_worker") {
          expect(content).toContain("Worker revised the report.");
          expect(content).toContain("report.txt");
          expect(content).toContain("[本轮报告 wr_");
        }
        if (latest.role === "tool") return reply({ content: "First check completed." });
        leadInputs.push(content.split("\n")[0]);
        if (content.startsWith("Write the test report")) {
          return tool("write", { path: "report.txt", content: "approved write\n" });
        }
        return reply({ content: "Completed: " + content.split("\n")[0] });
      }
      if (latest.role === "tool") {
        if (content.includes("作为新需求")) {
          return tool("propose_requirement", { project: "example", requirement: "A separate task", confidence: "high",
            userMessageIds: [content.split("userMessageIds：").at(-1)] });
        }
        return reply({ content: "Dispatch decision received." });
      }
      if (content.startsWith("项目回报")) throw new Error("A project report must not start the hub model");
      if (content.startsWith("Continue with the next step.")) {
        // The filed report reaches the hub with the user's next message, without the file list
        // the requirement's card already shows.
        const report = body.messages.find(message => message.role === "user" && messageText(message).startsWith("项目回报") &&
          messageText(message).includes("First check completed."));
        expect(report).toBeTruthy();
        expect(messageText(report)).not.toContain("report.txt");
        const original = body.messages.find(message => message.role === "user" && messageText(message).startsWith(initialText));
        return tool("propose_requirement", { project: "other", requirement: "Do the second check", confidence: "high",
          userMessageIds: [reference(original)] });
      }
      if (content.startsWith("Append to the first check.")) {
        return tool("follow_up_requirement", { id: firstRequirement, message: "Explain the first check",
          userMessageIds: [reference(latest)] });
      }
      if (content.startsWith(separateText)) {
        return tool("follow_up_requirement", { id: "unknown-requirement", message: "Explain the missing original",
          userMessageIds: [reference(latest)] });
      }
      const proposal = { project: "example", requirement: content.split("\n")[0], confidence: "high",
        userMessageIds: [reference(latest)] };
      if (content.startsWith(initialText)) proposal.requirement = "Write the test report";
      if (content.startsWith("Uncertain")) proposal.confidence = "medium";
      if (content.startsWith("Unregistered")) proposal.project = "unregistered";
      if (content.startsWith("Change the other file")) proposal.files = [{ path: external, role: "modify" }];
      if (content.startsWith("Model guessed")) proposal.files = [{ path: external, role: "modify" }];
      return tool("propose_requirement", proposal);
    },
  });
  const core = new Core({ binary: agent, dataDir: join(root, "core"), sessionsDir: join(root, "sessions"),
    emit(method, params) { events.push({ method, params }); } });
  const call = (method, params = {}) => core.call(method, params);
  const hub = "auto-hub";
  const state = () => call("ui/subscribe");
  const send = (text, path) => call("ui/turn/start", { threadId: hub,
    input: input(path ? text + '\n\n@"' + path + '"' : text), context: { sections: {} } });
  const hubIsDone = () => waitFor(state, value => value.threads.find(thread => thread.threadId === hub)?.status === "done");
  const pendingCard = offset => waitFor(() => events.slice(offset).find(event =>
    event.method === "ui/request/added" && event.params.draft)?.params, Boolean);
  const automatic = offset => waitFor(() => events.slice(offset).find(event =>
    event.method === "ui/requirement/auto-dispatched")?.params, Boolean);
  const dismiss = draft => call("ui/requirement/dismiss", { requestId: draft.id });
  try {
    await Promise.all([mkdir(project), mkdir(other)]);
    await writeFile(external, "other project\n");
    await core.start();
    const dispatch = {
      hub: { cwd: root, model: model("hub") }, leadModel: model("lead"), workerModel: model("worker"),
      projects: [{ id: "example", name: "Example", cwd: project }, { id: "other", name: "Other", cwd: other }],
    };
    await call("host/runtime/configure", { dispatch, providers: [{ id: "fixture", api: "openai-completions",
      baseUrl: server.url.toString(), token: "fixture", headers: {}, models: ["hub", "lead", "worker"].map(id => ({
        id, name: id, contextWindow: 16000, maxTokens: 1024, input: ["text"], cost: {}, thinkingLevelMap: {},
      })) }] });
    await call("ui/thread/start", { threadId: hub, role: "hub" });
    await send("A high-confidence task in the initial mode.");
    const alreadyPending = await pendingCard(0);
    await call("host/dispatch/configure", { ...dispatch, hubDispatch: "auto" });
    expect((await state()).requests.find(request => request.id === alreadyPending.id)?.draft).toBeTruthy();
    expect(leadInputs).toEqual([]);
    await dismiss(alreadyPending);
    await hubIsDone();

    const start = events.length;
    await send(initialText);
    await call("ui/thread/close", { threadId: hub });
    const first = await automatic(start);
    firstRequirement = first.requirementId;
    expect(first).toMatchObject({ hubThreadId: hub, projectName: "Example", followUp: false });
    const permission = await waitFor(() => events.slice(start).find(event => event.method === "ui/request/added" &&
      event.params.method === "tool/permission")?.params, Boolean);
    expect(permission.params.kind).toBe("write");
    expect(await Bun.file(target).exists()).toBe(false);
    expect(events.slice(start).some(event => event.method === "ui/request/added" && event.params.draft)).toBe(false);
    await call("ui/request/answer", { id: permission.id, result: { decision: "allow" } });
    const editPermission = await waitFor(() => events.slice(start).find(event => event.method === "ui/request/added" &&
      event.params.params?.tool === "edit")?.params, Boolean);
    expect(await readFile(target, "utf8")).toBe("approved write\n");
    const firstChange = { path: target, add: 1, del: 0, by: ["主控"] };
    expect((await state()).requirements.find(row => row.id === firstRequirement))
      .toMatchObject({ files: [], changedFiles: [firstChange], initialChanges: [firstChange] });
    await call("ui/request/answer", { id: editPermission.id, result: { decision: "allow" } });
    await waitFor(state, value => value.requirements.find(row => row.id === firstRequirement)?.delivery === "submitted");
    await hubIsDone();
    // The report does not start the hub; the user's next message lets the hub take the next step.
    expect((await state()).requirements).toHaveLength(1);
    const nextStart = events.length;
    await send("Continue with the next step.");
    expect(await automatic(nextStart)).toMatchObject({ hubThreadId: hub, projectName: "Other", followUp: false });
    await waitFor(state, value => value.requirements.length === 2 && value.requirements.every(row => row.delivery === "submitted"));
    expect(leadInputs).toEqual(["Write the test report", "Do the second check"]);
    expect(await readFile(target, "utf8")).toBe("worker edit\nextra line\n");
    const mergedChange = { path: target, add: 3, del: 1, by: ["主控", "Review report"] };
    expect((await state()).requirements.find(row => row.id === firstRequirement))
      .toMatchObject({ files: [], changedFiles: [mergedChange], initialChanges: [mergedChange] });
    await hubIsDone();

    const followStart = events.length;
    await send("Append to the first check.");
    const appended = await automatic(followStart);
    expect(appended).toMatchObject({ requirementId: firstRequirement, hubThreadId: hub, followUp: true });
    await waitFor(state, value => value.requirements.find(row => row.id === firstRequirement).followUps?.[0]?.delivery === "submitted");
    expect((await state()).requirements.find(row => row.id === firstRequirement)).toMatchObject({
      automatic: true, changedFiles: [mergedChange], followUps: [{ automatic: true, status: "done", changedFiles: [] }],
    });
    await hubIsDone();

    for (const [message, path, checkDraft] of [
      ["Uncertain project", undefined, draft => expect(draft.confidence).toBe("medium")],
      ["Unregistered project", undefined, draft => expect(draft.project).toBeNull()],
      ["Missing file", missing, draft => expect(draft.files[0].owner.kind).toBe("missing")],
      ["Change the other file", external, draft => expect(draft.files[0]).toMatchObject({ requestedRole: "modify", role: "reference" })],
      ["Model guessed an attachment", undefined, draft => expect(draft.warnings).not.toHaveLength(0)],
    ]) {
      const offset = events.length;
      await send(message, path);
      const pending = await pendingCard(offset);
      checkDraft(pending.draft);
      if (message === "Unregistered project") {
        await expect(call("ui/requirement/start", { requestId: pending.id })).rejects.toThrow();
        const corrected = await call("ui/requirement/start", { requestId: pending.id, projectId: "other" });
        expect(corrected.project.id).toBe("other");
        await waitFor(state, value => value.requirements.find(row => row.id === corrected.id)?.delivery === "submitted");
      } else {
        await dismiss(pending);
      }
      await hubIsDone();
    }
    const beforeNew = events.length;
    await send(separateText);
    const follow = await pendingCard(beforeNew);
    await call("ui/requirement/start", { requestId: follow.id, asNew: true });
    const newCard = await pendingCard(events.findLastIndex(event => event.method === "ui/request/added" &&
      event.params.id === follow.id) + 1);
    expect(newCard.draft).toMatchObject({ requirement: "A separate task", confidence: "high" });
    await dismiss(newCard);
    await hubIsDone();

    await call("host/dispatch/configure", { ...dispatch, hubDispatch: "confirm" });
    const afterOff = events.length;
    await send("A high-confidence task after switching off.");
    const manual = await pendingCard(afterOff);
    const approved = await call("ui/requirement/start", { requestId: manual.id, automatic: true });
    expect(approved.automatic).not.toBe(true);
    expect(events.filter(event => event.method === "ui/requirement/auto-dispatched")).toHaveLength(3);
    await waitFor(state, value => value.requirements.find(row => row.id === approved.id)?.delivery === "submitted");
    if (process.env.FILO_DISPATCH_DEMO === "1") {
      console.log("Auto → lead waited for write approval → report dispatched its dependent task while the hub was detached → valid follow-up returned to its original requirement.");
    }
  } finally {
    try { await core.stop(); } finally {
      server.stop(true);
      await rm(root, { recursive: true, force: true });
    }
  }
}, 25_000);

test("recovery preserves unfinished follow-up cards as interrupted", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "filo-follow-up-recovery-")));
  const file = join(root, "requirements.json");
  let runs = 0;
  const dispatch = new Dispatch({ file, run: () => { runs++; } });
  const row = { id: "original", status: "running", workers: [], delivery: "pending",
    initialResult: { status: "done", summary: "Initial result", delivery: "submitted" },
    followUps: [{ status: "done", summary: "Follow-up result", delivery: "pending" },
      { status: "running" }, { status: "queued" }] };
  const initial = { id: "still-initial", status: "running", workers: [], followUps: [{ status: "queued" }] };
  try {
    await writeFile(file, JSON.stringify([row, initial]));
    await dispatch.load();
    await dispatch.launch(row.id);
    expect(dispatch.snapshot()).toMatchObject([{ id: row.id, status: "interrupted", delivery: "unavailable",
      initialResult: row.initialResult, followUps: [{ status: "done", summary: "Follow-up result", delivery: "unavailable" },
        { status: "interrupted" }, { status: "interrupted" }] },
    { id: initial.id, status: "interrupted", initialResult: { status: "interrupted" }, followUps: [{ status: "interrupted" }] }]);
    expect(runs).toBe(0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("lead slots respect confirmation order, cancellation, follow-ups and live changes", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "filo-lead-slots-")));
  const jobs = [];
  const dispatch = new Dispatch({
    file: join(root, "requirements.json"), publish() {}, release() {}, report: async () => true,
    onError: error => { throw error; },
    run(options, _identity, text, _context, signal) {
      const job = Promise.withResolvers();
      jobs.push({ id: options.threadId, text, finish: () => job.resolve({ status: "done", text: "Done" }) });
      signal.addEventListener("abort", () => job.resolve({ status: "aborted" }), { once: true });
      return job.promise;
    },
  });
  const configure = requirementLimit => dispatch.configure({
    hub: { cwd: root, model: model("hub") }, leadModel: model("lead"), workerModel: model("worker"),
    projects: [{ id: "p", name: "Example", cwd: root }], requirementLimit,
  });
  const hub = { role: "hub", threadId: "hub", items: new Map([["user", { id: "user", kind: "user", input: input("Check") }]]) };
  const signal = new AbortController().signal;
  const start = async requirement => {
    const draft = await dispatch.draft(hub, { project: "p", requirement, userMessageIds: ["user"] });
    const row = await dispatch.accept(draft, signal);
    return { ...row, finished: dispatch.launch(row.id) };
  };
  try {
    await configure(1);
    const a = await start("A");
    const b = await start("B");
    const c = await start("C");
    await dispatch.flush();
    expect(dispatch.snapshot().map(r => r.status)).toEqual(["running", "queued", "queued"]);
    expect(jobs.map(job => job.id)).toEqual([a.leadThreadId]);
    await dispatch.stop(b.id);
    await b.finished;
    const follow = await dispatch.draft(hub, { id: a.id, message: "Resume A", userMessageIds: ["user"] }, "follow_up_requirement");
    await dispatch.append(follow, signal, {}, hub);
    const d = await start("D");
    jobs[0].finish();
    await waitFor(() => jobs.length, n => n === 2);
    expect(jobs[1].id).toBe(c.leadThreadId);
    expect(dispatch.snapshot()[0].status).toBe("queued");
    await configure(2);
    await waitFor(() => jobs.length, n => n === 3);
    expect(jobs[2].id).toBe(a.leadThreadId);
    await configure(1);
    jobs[2].finish();
    await a.finished;
    expect(jobs).toHaveLength(3);
    await dispatch.stop(c.id);
    await waitFor(() => jobs.length, n => n === 4);
    expect(jobs[3].id).toBe(d.leadThreadId);
    jobs[3].finish();
    await d.finished;
    await expect(configure(-1)).rejects.toThrow();
  } finally {
    dispatch.interrupt();
    await dispatch.flush();
    await rm(root, { recursive: true, force: true });
  }
});

test("next steps are read from the closing section of a report", () => {
  expect(nextSteps("Done.\n\n**下一步建议**\n1. **核对样本范围**：避免漏项。\n   先看 `a.csv`。\n2. 再汇总结果，然后归档。\n\n以上。")).toEqual([
    { title: "核对样本范围", text: "核对样本范围：避免漏项。 先看 a.csv。" },
    { title: "再汇总结果", text: "再汇总结果，然后归档。" },
  ]);
  expect(nextSteps("### 下一步建议：\n\n- **补测试。** 覆盖 [入口](a.js)\n\n- 二\n- 三\n- 四\n## 附录\n- 五").map(step => step.title))
    .toEqual(["补测试", "二", "三"]);
  expect(nextSteps("Next steps:\n1) Add a test, then ship")).toEqual([{ title: "Add a test", text: "Add a test, then ship" }]);
  expect([...nextSteps("下一步建议\n1. " + "很".repeat(80))[0].title].length).toBeLessThanOrEqual(24);
  // A mention in prose, a code sample or an empty section offers nothing to adopt.
  for (const text of ["", null, "我没有下一步建议。\n1. 已完成 A", "**下一步建议**\n暂无。", "```\n下一步建议\n1. 示例\n```"]) {
    expect(nextSteps(text)).toEqual([]);
  }
});

test("a quoted report reaches its own requirement, and a suggestion is adopted once", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "filo-reply-")));
  const jobs = [], steered = [], filed = [];
  let accepting = true;
  const hub = { role: "hub", threadId: "hub", items: new Map([["user", { id: "user", kind: "user", input: input("Check") }]]) };
  const file = parts => {
    const id = "append-" + filed.length;
    filed.push(parts);
    hub.items.set(id, { id, kind: "user", input: parts });
    return id;
  };
  const threads = new Map();
  const dispatch = new Dispatch({
    file: join(root, "requirements.json"), publish() {}, release() {},
    report: async (_hub, text) => file(input(text)),
    fileReply: async (_hub, parts) => file(parts),
    onError: error => { throw error; },
    leadSession: () => "lead.jsonl", sourceThread: id => threads.get(id),
    steer: async (_thread, params) => {
      if (!accepting) throw new RpcError(-32000, "The requested turn has ended");
      steered.push(params);
    },
    run(options, identity, text, context) {
      const job = Promise.withResolvers();
      threads.set(options.threadId, { ...identity, threadId: options.threadId, opened: true, report: { turnId: "turn-" + jobs.length } });
      jobs.push({ text, context, finish: answer => job.resolve({ status: "done", text: answer }) });
      dispatch.activity(threads.get(options.threadId), "turn/started", {});
      return job.promise;
    },
  });
  const reply = async params => {
    const row = await dispatch.reply(hub, params);
    dispatch.launch(row.id);
    return row;
  };
  const settled = () => waitFor(() => dispatch.snapshot()[0], row => row.status === "done" &&
    (row.followUps?.at(-1) ?? row.initialResult)?.delivery === "submitted");
  try {
    await dispatch.configure({ hub: { cwd: root, model: model("hub") }, leadModel: model("lead"), workerModel: model("worker"),
      projects: [{ id: "p", name: "Example", cwd: root }] });
    const row = await dispatch.accept(await dispatch.draft(hub,
      { project: "p", title: "Crab page", requirement: "Build it", userMessageIds: ["user"] }), new AbortController().signal);
    dispatch.launch(row.id);
    await waitFor(() => jobs.length, n => n === 1);
    jobs[0].finish("Built **the page**.\n\n**下一步建议**\n1. **补充来源**：便于核对。\n2. **加暗色模式**：夜间更清楚。");
    const itemId = (await settled()).initialResult.reportItemId;
    expect(dispatch.snapshot()[0].initialResult.nextSteps.map(step => step.title)).toEqual(["补充来源", "加暗色模式"]);

    // Finished: the reply opens another round of the same requirement.
    await reply({ itemId, input: input("表格再宽一点") });
    await waitFor(() => jobs.length, n => n === 2);
    expect(jobs[1].text).toContain("表格再宽一点");
    expect(jobs[1].text).toContain("Built the page.");
    expect(dispatch.snapshot()[0].followUps[0]).toMatchObject({ requirement: "表格再宽一点", hubThreadId: "hub", source: { itemId } });
    await dispatch.flush();
    // The hub keeps the user's words, marked as delivered, ahead of the report they lead to.
    expect(dispatch.snapshot()[0].followUps[0].anchorItemId).toBe("append-1");
    expect(filed[1][0].text).toBe(`回复需求 ${row.id}\nExample · Crab page\n> Built the page.\n\n表格再宽一点`);

    // Running: the reply steers the current round. An adopted step waits for that round instead.
    await reply({ itemId, input: input("标题不要动") });
    expect(steered).toHaveLength(1);
    expect(steered[0].input[0].text).toContain("标题不要动");
    expect(dispatch.snapshot()[0].followUps).toHaveLength(1);
    await dispatch.flush();
    expect(dispatch.snapshot()[0].joinedItemIds).toEqual(["append-2"]);
    // The round now stands under the message that adjusted it, not under the one that started it.
    expect(dispatch.snapshot()[0].followUps[0].anchorItemId).toBe("append-2");
    expect(dispatch.snapshot()[0].anchorItemId).not.toBe("append-2");
    await reply({ itemId, suggestion: 0 });
    expect(dispatch.snapshot()[0].followUps[1]).toMatchObject({ status: "queued", source: { itemId, suggestion: 0 } });
    await expect(reply({ itemId, suggestion: 0 })).rejects.toThrow("已经采纳");
    // A round that ends just before the reply lands turns the reply into the next round.
    accepting = false;
    await reply({ itemId, input: input("再检查一次") });
    expect(dispatch.snapshot()[0].followUps.map(follow => follow.requirement)).toEqual(
      ["表格再宽一点", "补充来源：便于核对。", "再检查一次"]);
    jobs[1].finish("Wider.");
    await waitFor(() => jobs.length, n => n === 3);
    expect(jobs[2].text).toContain("补充来源：便于核对。");
    jobs[2].finish("Sources added.");
    await waitFor(() => jobs.length, n => n === 4);
    jobs[3].finish("Checked.");
    await settled();
    expect(dispatch.snapshot()[0].followUps[1].nextSteps).toBeUndefined();

    // A first round still running has no report to quote: its card names the requirement instead.
    accepting = true;
    const other = await dispatch.accept(await dispatch.draft(hub,
      { project: "p", title: "Colours", requirement: "Pick colours", userMessageIds: ["user"] }), new AbortController().signal);
    const view = () => dispatch.snapshot().find(item => item.id === other.id);
    dispatch.launch(other.id);
    await waitFor(() => jobs.length, n => n === 5);
    await reply({ requirementId: other.id, input: input("用蓝色") });
    expect(steered.at(-1).input[0].text).toBe("用蓝色");
    await dispatch.flush();
    expect(filed.at(-1)[0].text).toBe(`回复需求 ${other.id}\nExample · Colours\n\n用蓝色`);
    expect(view().joinedItemIds).toEqual(["append-" + (filed.length - 1)]);
    expect(view().followUps ?? []).toHaveLength(0);
    expect(view().anchorItemId).toBe(view().joinedItemIds[0]);
    // It ended while the user was typing: the words open the next round.
    jobs[4].finish("Blue.");
    await waitFor(view, item => item.initialResult?.delivery === "submitted");
    await reply({ requirementId: other.id, input: input("再深一点") });
    await waitFor(() => jobs.length, n => n === 6);
    expect(jobs[5].text).toBe("再深一点\n\n如果用户只是提问，直接回答，不用列步骤，也不用写下一步建议。");
    expect(view().followUps[0].answer).toBe("reply");
    jobs[5].finish("Darker.");
    await waitFor(view, item => item.followUps[0].delivery === "submitted");
    for (const [from, params] of [[{ ...hub, threadId: "elsewhere" }, { requirementId: other.id }], [hub, { requirementId: "gone" }],
      [hub, { requirementId: other.id, suggestion: 0 }], [hub, { requirementId: other.id, itemId }]]) {
      await expect(dispatch.reply(from, { ...params, input: input("x") })).rejects.toThrow();
    }

    // Only a report of this hub can be quoted, and the hub cannot dispatch a delivered reply again.
    for (const params of [{ itemId: "user", input: input("x") }, { itemId: "gone", input: input("x") }, { itemId, input: [] },
      { itemId, input: input("  ") }, { itemId, suggestion: 7 }, { itemId, suggestion: "0" }]) {
      await expect(dispatch.reply(hub, params)).rejects.toThrow();
    }
    const delivered = [...hub.items.values()].find(item => item.input[0].text.startsWith("回复需求 "));
    await expect(dispatch.draft(hub, { project: "p", requirement: "Again", userMessageIds: [delivered.id] })).rejects.toThrow();
  } finally {
    dispatch.interrupt();
    await dispatch.flush();
    await rm(root, { recursive: true, force: true });
  }
});

test("a round is named for its own work, and long titles are cut with an ellipsis", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "filo-round-title-")));
  const hub = { role: "hub", threadId: "hub", items: new Map([["user", { id: "user", kind: "user", input: input("Check") }]]) };
  const reports = [], recorded = [], jobs = [];
  const dispatch = new Dispatch({
    file: join(root, "requirements.json"), publish() {}, release() {}, leadSession: () => "lead.jsonl",
    report: async (_hub, text) => "item-" + reports.push(text), fileReply: async () => "reply",
    recordTask: async (_cwd, name) => { recorded.push(name); }, onError: error => { throw error; },
    run() { const job = Promise.withResolvers(); jobs.push(job); return job.promise; },
  });
  const signal = () => new AbortController().signal;
  const finish = async (text = "Done.") => {
    await waitFor(() => jobs.length, n => n > reports.length);
    jobs.at(-1).resolve({ status: "done", text });
    await waitFor(() => reports.length, n => n === jobs.length);
    await dispatch.flush();
  };
  const follow = async (args, options = {}) => {
    const row = await dispatch.append(await dispatch.draft(hub, { userMessageIds: ["user"], ...args }, "follow_up_requirement"), signal(), options, hub);
    dispatch.launch(row.id);
    await finish();
    return dispatch.snapshot()[0].followUps.at(-1).title;
  };
  try {
    await dispatch.configure({ hub: { cwd: root, model: model("hub") }, leadModel: model("lead"), workerModel: model("worker"),
      projects: [{ id: "p", name: "Example", cwd: root }] });
    const long = "做一个对比 Claude Opus 5.6 与 6.3 Astra 的网页并补齐全部来源和移动端适配说明";
    const row = await dispatch.accept(await dispatch.draft(hub,
      { project: "p", title: long, requirement: "Build it", userMessageIds: ["user"] }), signal());
    expect(row.title.startsWith("做一个对比 Claude Opus 5.6 与 6.3 Astra 的网页")).toBe(true);
    expect(row.title.endsWith("…")).toBe(true);
    dispatch.launch(row.id);
    await finish("Built.\n\n**下一步建议**\n1. **补充来源**：便于核对。");

    const id = row.id;
    expect(await follow({ id, title: "补完椰子蟹网页", message: "之前的椰子蟹网页还没做完，继续" })).toBe("补完椰子蟹网页");
    // Without a title the first clause that says something names the round, never the raw line.
    expect(await follow({ id, message: "好，再检查一次链接，然后告诉我" })).toBe("再检查一次链接");
    // Editing the card replaces the work, so the title proposed for the old text goes with it.
    expect(await follow({ id, title: "旧标题", message: "Old" }, { requirement: "改成深色背景。别的不动" })).toBe("改成深色背景");
    await dispatch.reply(hub, { itemId: hub.items.set("item-1", { id: "item-1", kind: "user", input: input(reports[0]) }) && "item-1", suggestion: 0 });
    expect(dispatch.snapshot()[0].followUps.at(-1).title).toBe("补充来源");
    // Each report is headed by the round it answers, not by the first requirement.
    expect(reports.map(text => text.split("\n")[1])).toEqual([`Example · ${row.title}`,
      "Example · 补完椰子蟹网页", "Example · 再检查一次链接", "Example · 改成深色背景"]);
    expect(recorded.slice(1)).toEqual(["补完椰子蟹网页", "再检查一次链接", "改成深色背景"]);
  } finally {
    dispatch.interrupt();
    await dispatch.flush();
    await rm(root, { recursive: true, force: true });
  }
});

test("only the latest unfinished round can be retried, with its own words, title and session", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "filo-retry-")));
  const note = join(root, "note.txt");
  await writeFile(note, "x");
  const hub = { role: "hub", threadId: "hub", items: new Map([
    ["user", { id: "user", kind: "user", input: input(`Check\n\n@${note}`) }]]) };
  const jobs = [];
  let session;
  const dispatch = new Dispatch({
    file: join(root, "requirements.json"), publish() {}, release() {}, leadSession: () => session,
    report: async () => "item", fileReply: async () => "reply", onError: error => { throw error; },
    run(options, _identity, text) { const job = Promise.withResolvers(); jobs.push({ options, text, end: job.resolve }); return job.promise; },
  });
  const signal = () => new AbortController().signal;
  const end = async (count, result) => {
    await waitFor(() => jobs.length, n => n === count);
    jobs[count - 1].end(result);
    await waitFor(() => dispatch.snapshot()[0], row => !["starting", "running", "queued"].includes(row.status));
    await dispatch.flush();
  };
  const retry = async (source = () => hub) => {
    const row = await dispatch.retry(dispatch.snapshot()[0].id, source);
    dispatch.launch(row.id);
    return row;
  };
  try {
    await dispatch.configure({ hub: { cwd: root, model: model("hub") }, leadModel: model("lead"), workerModel: model("worker"),
      projects: [{ id: "p", name: "Example", cwd: root }] });
    const row = await dispatch.accept(await dispatch.draft(hub,
      { project: "p", title: "Crab page", requirement: "Build it", userMessageIds: ["user"] }), signal(), {}, hub);
    dispatch.launch(row.id);
    await expect(retry()).rejects.toThrow("无需重试");
    await end(1, { status: "failed", text: "模型当前不可用。" });

    // The lead never opened a session. A fresh one needs the attachments the user gave it.
    await expect(retry(() => null)).rejects.toThrow("附件已无法读取");
    expect(dispatch.snapshot()[0].followUps).toBeUndefined();
    await retry();
    await expect(retry()).rejects.toThrow("无需重试");
    await waitFor(() => jobs.length, n => n === 2);
    expect(jobs[1].options.resume).toBe(false);
    expect(jobs[1].text).toContain("上一轮没有完成（失败：模型当前不可用。）");
    expect(jobs[1].text).toContain("Build it");
    expect(jobs[1].text).toContain("note.txt");
    expect(dispatch.snapshot()[0].followUps[0]).toMatchObject({ title: "Crab page", requirement: "Build it", hubThreadId: "hub", retry: true,
      anchorItemId: "item" }); // The failed report's own place: this draft came without one.
    session = "lead.jsonl";
    await end(2, { status: "failed", text: "Disconnected.", sessionRef: session });

    // With a session the lead carries on, and is told when an attachment could not be sent again.
    await retry(() => null);
    await waitFor(() => jobs.length, n => n === 3);
    expect(jobs[2].options).toMatchObject({ resume: true, sessionRef: session });
    expect(jobs[2].text).toContain("附件这次没有重新附上");
    await end(3, { status: "done", text: "Built.", sessionRef: session });
    await expect(retry()).rejects.toThrow("无需重试");
    expect(dispatch.snapshot()[0].followUps.map(follow => follow.status)).toEqual(["failed", "done"]);
    await expect(dispatch.retry("missing")).rejects.toThrow("无需重试");
  } finally {
    dispatch.interrupt();
    await dispatch.flush();
    await rm(root, { recursive: true, force: true });
  }
});

test.skipIf(!agent)("replying to a report skips the hub model and survives a restart", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "filo-quote-")));
  const project = join(root, "project");
  const requests = [];
  const image = { type: "image", mimeType: "image/png", name: "note.png",
    data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+k8xEAAAAASUVORK5CYII=" };
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const body = await request.json();
    requests.push(body);
    const latest = body.messages.at(-1);
    const content = messageText(latest);
    if (body.model === "lead") return reply({ content: "Checked.\n\n**下一步建议**\n1. **补充来源**：便于核对。" });
    if (latest.role === "tool" || content.startsWith("What")) return reply({ content: "Acknowledged." });
    return tool("propose_requirement", { project: "example", requirement: "Inspect the project",
      userMessageIds: [content.match(/filo-user:[0-9a-f]{24}/)[0]] });
  } });
  const configuration = { binary: agent, dataDir: join(root, "core"), sessionsDir: join(root, "sessions"), emit() {} };
  let core = new Core(configuration);
  const call = (method, params = {}) => core.call(method, params);
  const row = async () => (await call("ui/subscribe")).requirements[0];
  const users = async () => (await call("ui/thread/open", { threadId: "hub" })).items
    .filter(item => item.kind === "user").map(item => item.input);
  const hubCalls = () => requests.filter(request => request.model === "hub").length;
  try {
    await mkdir(project);
    await core.start();
    const runtime = { dispatch: { hub: { cwd: root, model: model("hub") }, leadModel: model("lead"), workerModel: model("lead"),
      projects: [{ id: "example", name: "Example", cwd: project }] },
      providers: [{ id: "fixture", api: "openai-completions", baseUrl: server.url.toString(), token: "fixture", headers: {},
        models: ["hub", "lead"].map(id => ({ id, name: id, contextWindow: 16000, maxTokens: 1024, input: ["text", "image"],
          cost: {}, thinkingLevelMap: {} })) }] };
    await call("host/runtime/configure", runtime);
    await call("ui/thread/start", { threadId: "hub", role: "hub" });
    await call("ui/turn/start", { threadId: "hub", input: input("Inspect it"), context: { sections: {} } });
    const draft = await waitFor(async () => (await call("ui/subscribe")).requests.find(item => item.draft), Boolean);
    await call("ui/requirement/start", { requestId: draft.id });
    const first = await waitFor(row, value => value?.initialResult?.delivery === "submitted");
    const itemId = first.initialResult.reportItemId;
    const before = hubCalls();
    await call("ui/requirement/reply", { threadId: "hub", itemId, input: [...input("看看这张图"), image] });
    await waitFor(row, value => value.followUps?.[0]?.delivery === "submitted");
    const texts = (await users()).map(parts => parts[0].text.split("\n")[0]);
    expect(texts.map(text => text.split(" ")[0])).toEqual(["Inspect", "项目回报", "回复需求", "项目回报"]);
    expect((await users())[2][1]).toMatchObject({ type: "image", data: image.data });
    // Each round knows the message it is shown under, by the ids the saved conversation keeps.
    const place = async () => {
      const items = (await call("ui/thread/open", { threadId: "hub" })).items.filter(item => item.kind === "user");
      const at = id => items.findIndex(item => item.id === id);
      const { anchorItemId, followUps } = await row();
      return [at(anchorItemId), ...followUps.map(follow => at(follow.anchorItemId))];
    };
    expect(await place()).toEqual([0, 2]);
    expect(JSON.stringify(requests.findLast(request => request.model === "lead").messages.at(-1))).toContain(image.data);
    expect(hubCalls()).toBe(before);

    await core.stop();
    core = new Core(configuration);
    await core.start();
    await call("host/runtime/configure", runtime);
    await call("ui/thread/resume", { threadId: "hub" });
    expect(await place()).toEqual([0, 2]);
    await call("ui/requirement/reply", { threadId: "hub", itemId, suggestion: 0 });
    const last = await waitFor(row, value => value.followUps?.[1]?.delivery === "submitted");
    expect(last.followUps[1]).toMatchObject({ requirement: "补充来源：便于核对。", source: { itemId, suggestion: 0 } });
    expect(await place()).toEqual([0, 2, 4]);
    await expect(call("ui/requirement/reply", { threadId: "hub", itemId, suggestion: 0 })).rejects.toThrow("已经采纳");
    expect(hubCalls()).toBe(before);
    // The next hub turn sees the reply as delivered, without the picture the hub never receives.
    await call("ui/turn/start", { threadId: "hub", input: input("What changed?"), context: { sections: {} } });
    const turn = await waitFor(() => requests.filter(request => request.model === "hub")[before], Boolean);
    const seen = turn.messages.map(messageText).join("\n");
    expect(seen).toContain("回复需求 " + first.id);
    expect(seen).toContain("不要再次派发");
    expect(JSON.stringify(turn)).not.toContain(image.data);
  } finally {
    try { await core.stop(); } finally {
      server.stop(true);
      await rm(root, { recursive: true, force: true });
    }
  }
}, 20_000);

test.skipIf(!agent)("a question is answered without becoming a task until the lead does more than look", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "filo-answer-")));
  const project = join(root, "project");
  const requests = [], events = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const body = await request.json();
    requests.push(body);
    const latest = body.messages.at(-1);
    const content = messageText(latest);
    if (body.model === "lead") {
      if (latest.role === "tool") return reply({ content: "Lead: " + content.slice(0, 80) });
      // What this round asks, without the quote before it and the earlier messages after it.
      const asks = content.split("」\n\n").at(-1).split("\n")[0];
      if (asks === "Look around") return tool("bash", { command: "ls" });
      if (asks.includes("Change the note")) return tool("write", { path: "note.txt", content: "new\n" });
      if (asks === "Run the script") return tool("bash", { command: "node -e 1" });
      return reply({ content: "Lead answered." });
    }
    if (latest.role === "tool") return reply({ content: "Acknowledged." });
    const ref = content.match(/filo-user:[0-9a-f]{24}/)[0];
    return tool("propose_requirement", { project: "example", requirement: content.split("\n")[0], confidence: "medium",
      ...(content.startsWith("Question") && { question: true }), userMessageIds: [ref] });
  } });
  const core = new Core({ binary: agent, dataDir: join(root, "core"), sessionsDir: join(root, "sessions"),
    emit: (method, params) => events.push({ method, params }) });
  const call = (method, params = {}) => core.call(method, params);
  const rows = async () => (await call("ui/subscribe")).requirements;
  const say = text => call("ui/turn/start", { threadId: "hub", input: input(text), context: { sections: {} } });
  try {
    await mkdir(project);
    await core.start();
    await call("host/runtime/configure", { dispatch: { hub: { cwd: root, model: model("hub") }, leadModel: model("lead"),
      workerModel: model("lead"), approvalMode: "full", hubDispatch: "confirm", projects: [{ id: "example", name: "Example", cwd: project }] },
      providers: [{ id: "fixture", api: "openai-completions", baseUrl: server.url.toString(), token: "fixture", headers: {},
        models: ["hub", "lead"].map(id => ({ id, name: id, contextWindow: 16000, maxTokens: 1024, input: ["text"],
          cost: {}, thinkingLevelMap: {} })) }] });
    await call("ui/thread/start", { threadId: "hub", role: "hub" });

    // The hub passes a question on: no card to confirm, even where every requirement needs one.
    await say("Question: Change the note?");
    const [asked] = await waitFor(rows, list => list[0]?.initialResult?.delivery === "submitted");
    expect(asked).toMatchObject({ initialAnswer: "question", status: "done" });
    expect(asked.initialChanges ?? []).toEqual([]);
    expect(events.some(event => event.method === "ui/requirement/auto-dispatched")).toBe(false);
    // Full access does not reach a read-only round.
    expect(await Bun.file(join(project, "note.txt")).exists()).toBe(false);
    const offered = requests.find(body => body.model === "lead").tools.map(entry => entry.function.name);
    expect(offered).not.toContain("write");

    // A reply starts as an answer. Looking keeps it one; changing a file or running a program does not.
    const itemId = asked.initialResult.reportItemId;
    const follow = async (text, index) => {
      await call("ui/requirement/reply", { threadId: "hub", itemId, input: input(text) });
      return (await waitFor(rows, list => list[0].followUps?.[index]?.delivery === "submitted"))[0].followUps[index];
    };
    await waitFor(async () => (await call("ui/thread/open", { threadId: "hub" })).thread?.status ?? "done", status => status !== "running");
    expect(await follow("What is it?", 0)).toMatchObject({ answer: "reply", status: "done" });
    expect(await follow("Look around", 1)).toMatchObject({ answer: "reply" });
    const changed = await follow("Change the note", 2);
    expect(changed.answer).toBeUndefined();
    expect(changed.changedFiles).toHaveLength(1);
    expect((await follow("Run the script", 3)).answer).toBeUndefined();

    // A plain requirement still waits for the user.
    await say("Inspect it");
    await waitFor(async () => (await call("ui/subscribe")).requests, list => list.some(item => item.draft));
    expect(await rows()).toHaveLength(1);
  } finally {
    try { await core.stop(); } finally {
      server.stop(true);
      await rm(root, { recursive: true, force: true });
    }
  }
}, 20_000);

test("a cancelled modifying worker keeps the project slot until it exits", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "filo-dispatch-slots-")));
  const jobs = new Map();
  const released = [];
  const dispatch = new Dispatch({
    file: join(root, "requirements.json"),
    publish() {},
    release: id => released.push(id),
    report: async () => true,
    onError: error => { throw error; },
    run(options, identity, _text, _context, signal) {
      const completion = Promise.withResolvers();
      jobs.set(options.threadId, { signal, complete: completion.resolve });
      if (identity.role === "lead") {
        signal.addEventListener("abort", () => completion.resolve({ status: "aborted", text: "" }), { once: true });
      }
      return completion.promise;
    },
  });
  try {
    await dispatch.configure({
      hub: { cwd: root, model: model("hub") }, leadModel: model("lead"), workerModel: model("worker"),
      projects: [{ id: "sample", name: "Sample", cwd: root }], workerLimit: 2,
    });
    const signal = new AbortController().signal;
    const draft = await dispatch.draft({ role: "hub", threadId: "hub", items:
      new Map([["user", { id: "user", kind: "user", input: input("Work on the sample.") }]]) },
      { project: "sample", requirement: "Update the sample", userMessageIds: ["user"] });
    const first = await dispatch.accept(draft, signal);
    const second = await dispatch.accept(draft, signal);
    const firstLead = dispatch.launch(first.id);
    const secondLead = dispatch.launch(second.id);
    const worker = row => dispatch.worker({ threadId: row.leadThreadId, requirementId: row.id, role: "lead" },
      { kind: "modify", task: "Update a file" }, signal);
    await waitFor(() => jobs.size, size => size === 2);
    const a = worker(first);
    const b = worker(second);
    const firstWorker = first.leadThreadId + "-w1";
    const secondWorker = second.leadThreadId + "-w1";
    const note = (threadId, requirementId, role) => dispatch.activity(
      { threadId, requirementId, role }, "tool/started", { tool: "edit", input: { path: "a.txt", text: "not part of activity" } });
    note(secondWorker, first.id, "worker");
    expect(dispatch.snapshot()[0].workers[0].activity).toBeUndefined();
    note(firstWorker, first.id, "worker");
    expect(dispatch.snapshot()[0].workers[0].activity).toEqual({ tool: "edit", path: "a.txt" });
    await dispatch.flush();
    expect(await readFile(join(root, "requirements.json"), "utf8")).not.toContain("a.txt");
    const stop = dispatch.stop(first.id);
    expect(jobs.get(firstWorker).signal.aborted).toBe(true);
    expect(jobs.has(secondWorker)).toBe(false);
    expect(released).toEqual([]);
    jobs.get(firstWorker).complete({ status: "aborted", text: "" });
    await expect(a).resolves.toMatchObject({ isError: true });
    await stop;
    expect(released).toEqual([first.id]);
    (await waitFor(() => jobs.get(secondWorker), Boolean)).complete({ status: "done", text: workerReport });
    await expect(b).resolves.toMatchObject({ isError: false });
    expect(dispatch.snapshot()[1].phase).toBe("review");
    expect(dispatch.snapshot()[1].workers[0].activity).toBeUndefined();
    await dispatch.stop(second.id);
    await Promise.all([firstLead, secondLead]);
    expect(dispatch.snapshot().map(row => row.status)).toEqual(["stopped", "stopped"]);
  } finally {
    dispatch.interrupt();
    for (const job of jobs.values()) job.complete({ status: "aborted", text: "" });
    await dispatch.flush();
    await rm(root, { recursive: true, force: true });
  }
}, 10000);

test("without a plan, a lead's first command moves its requirement from analysis to execution", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "filo-dispatch-phase-")));
  const jobs = new Map();
  const dispatch = new Dispatch({
    file: join(root, "requirements.json"),
    publish() {},
    release() {},
    report: async () => true,
    onError: error => { throw error; },
    run(options, _identity, _text, _context, signal) {
      const completion = Promise.withResolvers();
      jobs.set(options.threadId, completion);
      signal.addEventListener("abort", () => completion.resolve({ status: "aborted", text: "" }), { once: true });
      return completion.promise;
    },
  });
  try {
    await dispatch.configure({
      hub: { cwd: root, model: model("hub") }, leadModel: model("lead"), workerModel: model("worker"),
      projects: [{ id: "sample", name: "Sample", cwd: root }], workerLimit: 2,
    });
    const signal = new AbortController().signal;
    const draft = await dispatch.draft({ role: "hub", threadId: "hub", items:
      new Map([["user", { id: "user", kind: "user", input: input("Check the sample.") }]]) },
      { project: "sample", requirement: "Check the sample", userMessageIds: ["user"] });
    const row = await dispatch.accept(draft, signal);
    const lead = dispatch.launch(row.id);
    await waitFor(() => jobs.size, size => size === 1);
    const use = (tool, input) => dispatch.activity({ threadId: row.leadThreadId, requirementId: row.id, role: "lead" },
      "tool/started", { tool, input });
    // Reading, searching and browsing are still analysis.
    for (const [tool, input] of [["read", { path: "a.txt" }], ["grep", { path: "." }], ["web_search", {}],
      ["mcp__filo_browser__open", { url: "http://localhost" }]]) {
      use(tool, input);
      expect(dispatch.snapshot()[0].phase).toBe("plan");
    }
    use("bash", { command: "python3 check.py" });
    expect(dispatch.snapshot()[0]).toMatchObject({ phase: "exec", activity: { tool: "bash", program: "python3" } });
    // Later reads do not move it back.
    use("read", { path: "b.txt" });
    expect(dispatch.snapshot()[0].phase).toBe("exec");
    await dispatch.stop(row.id);
    await lead;
  } finally {
    dispatch.interrupt();
    for (const job of jobs.values()) job.resolve({ status: "aborted", text: "" });
    await dispatch.flush();
    await rm(root, { recursive: true, force: true });
  }
}, 10000);

test.skipIf(!agent)("session approvals stay inside one thread and changing to plan revokes outstanding writes", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "filo-approvals-")));
  const requests = [], events = [];
  const server = Bun.serve({ hostname:"127.0.0.1", port:0, async fetch(request) {
    const body = await request.json();
    requests.push(body);
    const latest = body.messages.at(-1);
    if (latest.role === "tool") return reply({ content:"finished" });
    const name = messageText(latest).split("\n")[0];
    if (name === "command") return tool("bash", { command:"touch command-fixture.txt" });
    if (!/^[a-z0-9-]+$/.test(name)) throw new Error("Unexpected fixture message");
    return tool("write", { path:name + ".txt", content:"fixture\n" });
  } });
  const core = new Core({ binary:agent, dataDir:join(root,"core"), sessionsDir:join(root,"sessions"),
    emit:(method,params)=>events.push({method,params}) });
  const call = (method, params={}) => core.call(method, params);
  const configure = approvalMode => call("host/runtime/configure", {
    providers:[{ id:"fixture", api:"openai-completions", baseUrl:server.url.toString(), token:"fixture", headers:{},
      models:[{id:"m",name:"m",input:["text"],contextWindow:16000,maxTokens:1024,cost:{},thinkingLevelMap:{}}] }],
    dispatch:{hub:{cwd:root,model:model("m")},leadModel:model("m"),workerModel:model("m"),approvalMode,
      projects:[{id:"sample",name:"Sample",cwd:root}]}
  });
  const start = threadId => call("ui/thread/start",{threadId,role:"act",projectId:"sample"});
  const send = (threadId, name) => call("ui/turn/start",{threadId,input:input(name),context:{sections:{}}});
  const snapshot = () => call("ui/subscribe");
  const pending = async id => (await waitFor(snapshot, s => s.requests.some(r => r.params.threadId === id)))
    .requests.find(r => r.params.threadId === id);
  const answer = (id,result) => call("ui/request/answer",{id,result});
  const done = id => waitFor(snapshot, s => s.threads.some(t => t.threadId === id && t.status === "done"));
  const exists = name => Bun.file(join(root, name + ".txt")).exists();
  try {
    await core.start();
    await configure("ask");
    await start("a");
    await start("b");
    await call("ui/thread/close", { threadId:"a" });
    await send("a","first");
    const first = await pending("a");
    expect(first.grantScope?.kind).toBe("files");
    await answer(first.id,{decision:"allow",remember:true});
    await done("a");
    await send("a","second");
    await done("a");
    expect(await exists("second")).toBe(true);
    await send("a","command");
    const command = await pending("a");
    expect(command.grantScope?.kind).toBe("commands");
    await answer(command.id,{decision:"deny",reason:"No"});
    await done("a");
    expect(await exists("command-fixture")).toBe(false);
    await send("b","withheld");
    const separate = await pending("b");
    expect(separate.grantScope?.kind).toBe("files");
    await configure("plan");
    await expect(answer(separate.id,{decision:"allow"})).rejects.toThrow();
    await done("b");
    expect(await exists("withheld")).toBe(false);
    await send("a","readonly");
    await done("a");
    expect(await exists("readonly")).toBe(false);
    await configure("ask");
    await send("a","after-reset");
    const reset = await pending("a");
    await configure("edits");
    expect((await pending("a")).id).toBe(reset.id);
    await answer(reset.id,{decision:"deny",reason:"Cancelled"});
    await done("a");
    await send("a","edits");
    await done("a");
    expect(await exists("edits")).toBe(true);
    expect(await exists("after-reset")).toBe(false);
    expect(events.filter(e=>e.method==="ui/request/added")).toHaveLength(4);
    const notices = events.filter(e => e.method === "host/notification").map(e => e.params);
    expect(notices.filter(n => n.kind === "approval")).toHaveLength(4);
    expect(notices.filter(n => n.kind === "completed")).toHaveLength(7);
    expect(notices.some(n => n.kind === "completed" && n.body)).toBe(false);
    const background = events.filter(event => event.method === "ui/thread/updated" && event.params.threadId === "a");
    expect(background.some(({ params }) => params.status === "running")).toBe(true);
    expect(background.some(({ params }) => params.unread && params.status === "done")).toBe(true);
    expect(events.some(event => event.method === "turn/settled" && event.params.threadId === "a")).toBe(false);
    expect(requests.some(body=>messageText(body.messages.at(-1)).includes("Read-only planning"))).toBe(true);
  } finally {
    await core.stop();
    server.stop(true);
    await rm(root,{recursive:true,force:true});
  }
}, 20000);

test("lead and modifying workers inherit the live mode while read-only workers stay restricted", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "filo-dispatch-modes-")));
  const jobs = [];
  const release = Promise.withResolvers();
  const dispatch = new Dispatch({
    file: join(root, "requirements.json"), publish() {}, release() {}, report: async () => true,
    onError: error => { throw error; },
    async run(options, identity) {
      jobs.push({ options, identity });
      if (identity.role === "lead") await release.promise;
      return { status: "done", text: "finished" };
    },
  });
  const configure = approvalMode => dispatch.configure({
    hub: { cwd: root, model: model("hub") }, leadModel: model("lead"), workerModel: model("worker"),
    projects: [{ id: "sample", name: "Sample", cwd: root }], approvalMode,
  });
  let lead;
  try {
    await configure("edits");
    const signal = new AbortController().signal;
    const draft = await dispatch.draft({ role: "hub", threadId: "hub", items:
      new Map([["user", { id: "user", kind: "user", input: input("Inspect the sample.") }]]) },
      { project: "sample", requirement: "Inspect the sample", userMessageIds: ["user"] });
    const row = await dispatch.accept(draft, signal);
    lead = dispatch.launch(row.id);
    const worker = kind => dispatch.worker({ threadId: row.leadThreadId, requirementId: row.id, role: "lead" },
      { kind, task: "Inspect a file" }, signal);
    await waitFor(() => jobs.length, count => count === 1);
    expect(jobs[0].identity.approval).toBe("edits");
    await configure("plan");
    expect(() => worker("modify")).toThrow("只读");
    await configure("full");
    await worker("readonly");
    await worker("modify");
    expect(jobs[1].identity).toMatchObject({ approval: "plan", readOnly: true });
    expect(jobs[1].options.tools).not.toContain("write");
    expect(jobs[2].identity).toMatchObject({ approval: "full", readOnly: false });
  } finally {
    release.resolve();
    await lead;
    await dispatch.flush();
    await rm(root, { recursive:true, force:true });
  }
}, 10000);

test.skipIf(!agent)("an Agent restart interrupts the pending dispatch and cannot reuse a previous approval", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "filo-pending-recovery-")));
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const body = await request.json();
    const latest = body.messages.at(-1);
    if (latest.role === "tool") return reply({ content: "Finished request." });
    if (body.model !== "hub") return tool("write", { path:"pending.txt", content:"verified" });
    if (messageText(latest).startsWith("Continue")) return reply({ content: "Resumed the hub." });
    const ref = messageText(latest).match(/filo-user:[0-9a-f]{24}/)?.[0];
    return tool("propose_requirement", { project:"example", title:"Pending", requirement:"Write a test file", userMessageIds:[ref] });
  } });
  const events = [];
  const core = new Core({ binary:agent, dataDir:join(root, "core"), sessionsDir:join(root, "sessions"),
    emit:(method, params) => events.push({method, params}) });
  const call = (method, params = {}) => core.call(method, params);
  const view = () => call("ui/subscribe");
  const send = (threadId, message) => call("ui/turn/start", {threadId, input:input(message), context:{sections:{}}});
  const done = threadId => waitFor(view, state => state.threads.some(row => row.threadId === threadId && row.status === "done"));
  const pending = async () => (await waitFor(view, state => state.requests.some(r => r.method === "tool/permission")))
    .requests.find(r => r.method === "tool/permission");
  try {
    await core.start();
    await call("host/runtime/configure", {
      providers:[{id:"fixture", api:"openai-completions", baseUrl:server.url.toString(), token:"fixture", headers:{},
        models:["hub", "lead", "worker"].map(id => ({id, name:id, input:["text"], contextWindow:16000, maxTokens:1024, cost:{}, thinkingLevelMap:{}}))}],
      dispatch:{hub:{cwd:root, model:model("hub")}, leadModel:model("lead"), workerModel:model("worker"),
        projects:[{id:"example", name:"Example", cwd:root}]}
    });
    const initial = await call("host/status");
    expect(initial.state).toBe("ready");
    expect(initial.path).toBe(await realpath(agent));
    const hub = await call("ui/thread/start", {threadId:"hub", role:"hub"});
    await send("hub", "Write a test file.");
    const draft = (await waitFor(view, state => state.requests.some(r => r.draft))).requests.find(r => r.draft);
    const task = await call("ui/requirement/start", {requestId:draft.id});
    await done("hub");
    const blocked = await pending();
    expect(blocked.params.threadId).toBe(task.leadThreadId);
    expect((await view()).requests[0].id).toBe(blocked.id);
    process.kill(initial.pid, "SIGKILL");
    const interrupted = await waitFor(view, state => state.requirements[0]?.status === "interrupted");
    expect(interrupted.requests).toEqual([]);
    expect(interrupted.requirements[0].initialResult.status).toBe("interrupted");
    expect(interrupted.threads.find(row => row.threadId === task.leadThreadId).status).toBe("interrupted");
    expect(events.some(e => e.method === "ui/request/removed" && e.params.id === blocked.id)).toBe(true);
    const recovered = await waitFor(() => call("host/status"), state => state.state === "ready" && state.pid !== initial.pid);
    expect(recovered.path).toBe(initial.path);
    expect((await call("ui/thread/open", {threadId:"hub"})).opened).toBe(false);
    const reopened = await call("ui/thread/resume", {threadId:"hub"});
    expect(reopened.sessionRef).toBe(hub.sessionRef);
    await send("hub", "Continue this conversation.");
    await done("hub");
    expect((await call("ui/thread/open", {threadId:"hub"})).items.some(item => item.text === "Resumed the hub.")).toBe(true);
    await call("ui/thread/start", {threadId:"act", role:"act", projectId:"example"});
    await send("act", "Try the file.");
    const first = await pending();
    await call("ui/request/answer", { id:first.id, result:{decision:"deny", reason:"Not now."} });
    await done("act");
    await send("act", "Try once more.");
    const second = await pending();
    await expect(call("ui/request/answer", {id:blocked.id, result:{decision:"deny", reason:"Late answer"}})).rejects.toThrow();
    expect(first.id).not.toBe(draft.id);
    expect(second.id).not.toBe(blocked.id);
    expect((await view()).requests[0].id).toBe(second.id);
    expect(await Bun.file(join(root,"pending.txt")).exists()).toBe(false);
    await call("ui/request/answer", {id:second.id, result:{decision:"allow"}});
    await done("act");
    expect(await readFile(join(root,"pending.txt"),"utf8")).toBe("verified");
    await send("act", "Ask once more, then cancel.");
    const cancelled = await pending();
    await call("ui/turn/abort", {threadId:"act"});
    await waitFor(view, state => !state.requests.length &&
      state.threads.some(row => row.threadId === "act" && row.status === "aborted"));
    expect(events.some(e => e.method === "ui/request/removed" && e.params.id === cancelled.id)).toBe(true);
    await expect(call("ui/request/answer", {id:cancelled.id, result:{decision:"allow"}})).rejects.toThrow();
  } finally {
    await core.stop();
    server.stop(true);
    await rm(root, {recursive:true,force:true});
  }
}, 20000);

test.skipIf(!agent)("interrupted approvals retire live queues even without file changes and never replay them", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "filo-interrupted-queue-")));
  const events = [], prompts = [];
  const server = Bun.serve({ hostname:"127.0.0.1", port:0, async fetch(request) {
    const latest = messageText((await request.json()).messages.at(-1));
    prompts.push(latest);
    return latest.startsWith("Resume") ? reply({ content:"Resumed." }) :
      tool("write", { path:"waiting.txt", content:"not approved" });
  } });
  const core = new Core({ binary:agent, dataDir:join(root, "core"), sessionsDir:join(root, "sessions"),
    emit:(method, params) => events.push({method, params}) });
  const call = (method, params = {}) => core.call(method, params);
  const send = (threadId, text, behavior) => call("ui/turn/start", {threadId, input:input(text), behavior, context:{sections:{}}});
  try {
    await core.start();
    await call("host/runtime/configure", {
      providers:[{id:"fixture", api:"openai-completions", baseUrl:server.url.toString(), token:"fixture", headers:{},
        models:["hub","lead","worker"].map(id => ({id, name:id, input:["text"], contextWindow:16000, maxTokens:1024, cost:{}, thinkingLevelMap:{}}))}],
      dispatch:{hub:{cwd:root, model:model("hub")}, leadModel:model("lead"), workerModel:model("worker"),
        projects:[{id:"example", name:"Example", cwd:root}]}
    });
    const initial = await call("host/status");
    expect(initial.state).toBe("ready");
    expect(initial.path).toBe(await realpath(agent));
    for (const threadId of ["background", "visible"]) {
      await call("ui/thread/start", {threadId, role:"act", projectId:"example"});
      await call("ui/thread/open", {threadId});
      await send(threadId, "Ask for approval");
      await waitFor(() => events, list => list.some(e => e.method === "ui/request/added" && e.params.params.threadId === threadId));
      await send(threadId, threadId + " next", "steer");
      await send(threadId, threadId + " later", "followUp");
      const queue = (await call("ui/thread/open", {threadId})).queue;
      expect(queue.steering).toHaveLength(1);
      expect(queue.followUp).toHaveLength(1);
      if (threadId === "background") await call("ui/thread/close", {threadId});
    }
    const beforeExit = events.length;
    process.kill(initial.pid, "SIGKILL");
    await waitFor(() => call("host/status"), s => s.state === "ready" && s.pid !== initial.pid);
    if (process.env.FILO_DISPATCH_DEMO === "1") {
      for (const {method, params} of events.slice(beforeExit)) {
        const {threadId, state, status, opened, interruptedQueue} = params;
        const waiting = interruptedQueue && interruptedQueue.steering.length + interruptedQueue.followUp.length;
        console.log(JSON.stringify({method, threadId, state, status, opened, waiting}));
      }
    }
    const exited = events.filter(e => e.method === "thread/exited");
    expect(exited.map(e => e.params.threadId)).toEqual(["visible"]);
    const snapshot = await call("ui/subscribe");
    expect(snapshot.requests).toEqual([]);
    expect(JSON.stringify(snapshot)).not.toContain("visible later");
    expect(await readFile(join(root, "core", "threads.json"), "utf8")).not.toContain("background next");
    for (const threadId of ["background", "visible"]) {
      const stopped = events.filter(e => e.method === "ui/thread/updated" && e.params.threadId === threadId &&
        e.params.status === "interrupted");
      expect(stopped).toHaveLength(1);
      expect(stopped[0].params).toMatchObject({opened:false, interruptedQueue:{
        steering:[{input:input(threadId + " next")}], followUp:[{input:input(threadId + " later")}],
      }});
      expect(await call("ui/thread/open", {threadId})).toMatchObject({opened:false, queue:{steering:[],followUp:[]}});
    }
    await call("ui/thread/resume", {threadId:"visible"});
    await send("visible", "Resume manually");
    await waitFor(() => call("ui/subscribe"), s => s.threads.some(t => t.threadId === "visible" && t.status === "done"));
    expect(prompts).toHaveLength(3);
    expect(prompts.at(-1)).toStartWith("Resume manually");
    await expect(readFile(join(root, "waiting.txt"))).rejects.toThrow();
  } finally {
    await core.stop();
    server.stop(true);
    await rm(root, {recursive:true, force:true});
  }
}, 15000);

test.skipIf(!agent)("the first hub title is independent of a blocking card and respects later manual names", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "filo-hub-title-")));
  const requests = [], events = [];
  const held = Promise.withResolvers();
  const server = Bun.serve({hostname:"127.0.0.1", port:0, async fetch(request) {
    const body = await request.json();
    const latest = body.messages.at(-1);
    const text = messageText(latest);
    if (messageText(body.messages[0]).includes("short conversation title")) {
      requests.push(body);
      if (text === "Wait") await held.promise;
      if (text === "Fail") return new Response("private response", {status:503});
      if (text === "Tool") return tool("write", {path:"never.txt",content:"never"});
      return reply({content:"  项目联调  \nsecond line"});
    }
    if (latest.role === "user" && text.includes("Start lab")) {
      const ref = text.match(/filo-user:[0-9a-f]{24}/)?.[0];
      return tool("propose_requirement",{project:"example", title:"Lab", requirement:"Start lab", userMessageIds:[ref]});
    }
    return reply({content:"Normal reply."});
  }});
  const core = new Core({binary:agent, dataDir:join(root,"core"), sessionsDir:join(root,"sessions"),
    emit:(method,params)=>events.push({method,params})});
  const call = (method,params={}) => core.call(method,params);
  const view = () => call("ui/subscribe");
  const send = (threadId,text) => call("ui/turn/start", {threadId,input:input(text),context:{sections:{}}});
  const open = (threadId,name,autoTitle=true) => call("ui/thread/start",{threadId,name,role:"hub",autoTitle});
  const done = threadId => waitFor(view,s=>s.threads.some(t=>t.threadId===threadId && t.status==="done"));
  try {
    await core.start();
    await call("host/runtime/configure", {
      providers:[{id:"fixture",api:"openai-completions",baseUrl:server.url.toString(),token:"fixture",headers:{},
        models:["hub","lead","worker"].map(id=>({id,name:id,input:["text"],contextWindow:16000,maxTokens:1024,cost:{},thinkingLevelMap:{}}))}],
      dispatch:{hub:{cwd:root,model:model("hub")},leadModel:model("lead"),workerModel:model("worker"),
        projects:[{id:"example",name:"Example",cwd:root}]}
    });
    const first = await open("hub","Start lab");
    await send("hub", "/skill:review /mcp:docs Start lab\n\n@/tmp/filo-title-reference");
    const pending = await waitFor(view,s=>s.requests.some(r=>r.draft));
    expect(pending.threads).toHaveLength(1);
    await waitFor(view,s=>s.threads[0].name==="项目联调");
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({model:"hub",max_tokens:256});
    expect(requests[0].messages.map(m=>m.role)).toEqual(["system","user"]);
    expect(messageText(requests[0].messages[1])).toBe("Start lab");
    expect(requests[0].tools?.length || 0).toBe(0);
    const refreshed=await view();
    expect(refreshed.requests[0].id).toBe(pending.requests[0].id);
    expect((await call("ui/thread/open",{threadId:"hub"})).name).toBe("项目联调");
    await call("ui/requirement/dismiss",{requestId:pending.requests[0].id});
    await done("hub");
    await waitFor(()=>call("ui/session/list"), list=>list.some(row=>row.sessionRef===first.sessionRef && row.name==="项目联调"));
    await send("hub","Continue");
    await done("hub");
    // The second message widens the conversation, so the title is reconsidered from both.
    await waitFor(()=>requests,list=>list.length===2);
    expect(messageText(requests[1].messages[1])).toBe(
      "Current title: 项目联调\nUser messages, oldest first:\n- Start lab\n- Continue");
    expect(JSON.stringify((await call("ui/thread/open",{threadId:"hub"})).items)).not.toContain("项目联调");
    await open("manual","Wait");
    await send("manual","Wait");
    await done("manual");
    await waitFor(()=>requests,list=>list.length===3);
    await call("ui/session/rename",{threadId:"manual",name:"Manual name"});
    held.resolve();
    for(const name of ["Fail","Tool","Explicit"]){
      await open(name,name,name!=="Explicit");
      await send(name,name);
      await done(name);
    }
    await waitFor(()=>requests,list=>list.length===5);
    const after=await view();
    expect(after.threads.find(t=>t.threadId==="manual").name).toBe("Manual name");
    expect(after.threads.filter(t=>t.name==="项目联调")).toHaveLength(1);
    expect(after.threads).toHaveLength(5);
    expect(after.requests).toHaveLength(0);
    expect(requests).toHaveLength(5);
    expect(JSON.stringify(events)).not.toContain("private response");
    await expect(readFile(join(root,"never.txt"))).rejects.toThrow();
    if (process.env.FILO_DISPATCH_DEMO==="1") console.log("Hub: fallback → title while awaiting approval → saved. Manual override, 503 and tool response preserved the original names.");
  } finally {
    held.resolve();
    await core.stop();
    server.stop(true);
    await rm(root,{recursive:true,force:true});
  }
},15000);

test.skipIf(!agent)("a hub title follows the conversation until the user names it", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "filo-title-follow-")));
  const asked = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const body = await request.json();
    const latest = body.messages.at(-1), text = messageText(latest);
    if (messageText(body.messages[0]).includes("short conversation title")) {
      asked.push(text);
      return reply({ content: text.includes("Snail page") ? "蜗牛网页等 9 项" : text.includes("Crab page") ? "螃蟹网页" : text.includes("Current title") ? "闲聊" : "打招呼" });
    }
    if (body.model === "hub" && latest.role === "user" && text.includes("网页")) {
      return tool("propose_requirement", { project: "example", title: text.includes("再做") ? "Snail page" : "Crab page", requirement: "Build it", confidence: "high",
        userMessageIds: [text.match(/filo-user:[0-9a-f]{24}/)[0]] });
    }
    return reply({ content: "Normal reply." });
  } });
  const start = async () => {
    const core = new Core({ binary: agent, dataDir: join(root, "core"), sessionsDir: join(root, "sessions"), emit() {} });
    await core.start();
    await core.call("host/runtime/configure", {
      providers: [{ id: "fixture", api: "openai-completions", baseUrl: server.url.toString(), token: "fixture", headers: {},
        models: ["hub", "lead"].map(id => ({ id, name: id, input: ["text"], contextWindow: 16000, maxTokens: 1024, cost: {}, thinkingLevelMap: {} })) }],
      dispatch: { hub: { cwd: root, model: model("hub") }, leadModel: model("lead"), workerModel: model("lead"), hubDispatch: "auto",
        projects: [{ id: "example", name: "Example", cwd: root }] } });
    return core;
  };
  let core = await start();
  const hub = async () => (await core.call("ui/subscribe", {})).threads.find(t => t.threadId === "hub");
  const send = async text => {
    await core.call("ui/turn/start", { threadId: "hub", input: input(text), context: { sections: {} } });
    await waitFor(hub, t => t.status === "done");
  };
  const named = name => waitFor(hub, t => t.name === name);
  try {
    await core.call("ui/thread/start", { threadId: "hub", name: "你好", role: "hub", autoTitle: true });
    await send("你好");
    await named("打招呼");
    await send("今天天气不错");
    await named("闲聊");
    expect(asked).toHaveLength(2);

    // The flag survives a restart, and dispatched work counts before the messages have doubled.
    await core.stop();
    core = await start();
    await core.call("ui/thread/resume", { threadId: "hub" });
    await send("做个网页");
    await named("螃蟹网页");
    expect(asked).toHaveLength(3);
    expect(asked[2]).toContain("Dispatched tasks (1 in all), oldest first:\n- Example: Crab page");
    expect(asked[2]).not.toContain("项目回报");
    // Unrelated tasks carry their number, counted by core.
    await send("再做一个网页");
    await named("蜗牛网页等 2 项");
    expect(asked).toHaveLength(4);

    await core.call("ui/session/rename", { threadId: "hub", name: "我的名字" });
    for (const text of ["一", "二", "三", "四"]) await send(text);
    expect(asked).toHaveLength(4);
    await core.call("ui/thread/start", { threadId: "single", name: "做个网页", role: "hub", autoTitle: true });
    await core.call("ui/turn/start", { threadId: "single", input: input("做个网页"), context: { sections: {} } });
    // One message is enough once it was dispatched, even if the first title is still on its way.
    await waitFor(async () => (await core.call("ui/subscribe", {})).threads.find(t => t.threadId === "single"), t => t.name === "螃蟹网页");
    expect(asked).toHaveLength(6);
    expect((await hub()).name).toBe("我的名字");

    // Saved before titles followed the conversation: named after its first line, or by the user.
    for (const [threadId, name] of [["old", "做个网页"], ["own", "周报"]]) {
      await core.call("ui/thread/start", { threadId, name, role: "hub" });
      await core.call("ui/turn/start", { threadId, input: input("做个网页"), context: { sections: {} } });
    }
    const row = async id => (await core.call("ui/subscribe", {})).threads.find(t => t.threadId === id);
    await waitFor(() => row("old"), t => t.name === "螃蟹网页");
    await waitFor(() => row("own"), t => t.status === "done");
    expect((await row("own")).name).toBe("周报");
    expect(asked).toHaveLength(7);

    // A hub the user only talks to by replying to reports starts no turn, and is still named.
    const reported = async count => waitFor(async () => (await core.call("ui/subscribe", {})).requirements.find(r => r.hubThreadId === "old"),
      r => r.initialResult?.reportItemId && (r.followUps ?? []).filter(f => f.reportItemId).length === count);
    await reported(0);
    await waitFor(() => row("old"), t => t.status === "done");
    await core.call("ui/session/rename", { threadId: "old", name: "做个网页" });
    await core.stop();
    core = await start();
    await core.call("ui/thread/resume", { threadId: "old" });
    const { initialResult } = await reported(0);
    await core.call("ui/requirement/reply", { threadId: "old", itemId: initialResult.reportItemId, input: input("再补充一点") });
    await waitFor(() => row("old"), t => t.name === "螃蟹网页");
    expect(asked).toHaveLength(8);
  } finally {
    await core.stop();
    server.stop(true);
    await rm(root, { recursive: true, force: true });
  }
}, 20000);

test.skipIf(!agent)("the same provider routes a model to each of four native wire formats", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "filo-mixed-models-")));
  const paths = [];
  const server = Bun.serve({ hostname:"127.0.0.1",port:0,async fetch(request) {
    const {pathname} = new URL(request.url);
    const body = await request.json();
    paths.push([pathname,body.model]);
    const stream = frames => new Response(frames.map(f=>"data: "+JSON.stringify(f)+"\n\n").join(""), {
      headers:{"Content-Type":"text/event-stream"}
    });
    if (pathname === "/proxy/chat/completions") return reply({content:"chat"});
    if (pathname === "/proxy/responses") return stream([
      {type:"response.output_text.delta",delta:"responses"},
      {type:"response.completed",response:{status:"completed",output:[]}},
    ]);
    if (pathname === "/proxy/messages") return stream([
      {type:"message_start",message:{content:[]}},
      {type:"content_block_start",index:0,content_block:{type:"text",text:""}},
      {type:"content_block_delta",index:0,delta:{type:"text_delta",text:"messages"}},
      {type:"content_block_stop",index:0},
      {type:"message_delta",delta:{stop_reason:"end_turn"}},
      {type:"message_stop"},
    ]);
    if (pathname === "/proxy/generate") return stream([
      {candidates:[{content:{role:"model",parts:[{text:"generate"}]},finishReason:"STOP"}]},
    ]);
    return new Response(null,{status:404});
  }});
  const core = new Core({binary:agent,dataDir:join(root,"core"),sessionsDir:join(root,"sessions"),emit:()=>{}});
  const protocols = [["chat",null],["responses","openai-responses"],["messages","anthropic-messages"],["generate","google-generative-ai"]];
  try {
    await core.start();
    await core.agent.setProviders([{id:"fixture",api:"openai-completions",baseUrl:server.url+"proxy",token:"fixture",headers:{},
      models:protocols.map(([id,api])=>({id,name:id,...(api && {api}),input:["text"],contextWindow:16000,maxTokens:1024,cost:{},thinkingLevelMap:{}}))}]);
    const list=await core.call("ui/model/list",{});
    expect(list.map(m=>m.provider)).toEqual(Array(4).fill("fixture"));
    for (const [id] of protocols) {
      const text=await core.agent.call("model/complete",{model:model(id),input:"Hello",system:"Say hello",maxTokens:32});
      expect(text).toBe(id);
    }
    expect(paths).toEqual([["/proxy/chat/completions","chat"],["/proxy/responses","responses"],["/proxy/messages","messages"],["/proxy/generate","generate"]]);
    expect((await core.call("ui/subscribe",{})).threads).toHaveLength(0);
  } finally {
    await core.stop();
    server.stop(true);
    await rm(root,{recursive:true,force:true});
  }
},15000);

test.skipIf(!agent)("a project session opened from the sidebar acts as the project lead without a requirement record", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "filo-direct-lead-")));
  const project = join(root, "project");
  const requests = [];
  const userText = body => messageText(body.messages.find(message => message.role === "user"));
  let step = 0;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const body = await request.json();
    requests.push(body);
    const latest = body.messages.at(-1);
    if (body.model === "worker") {
      const writer = userText(body).includes("Write the shared file");
      if (latest.role === "tool") return reply({ content: writer ? "Wrote the shared file." : workerReport });
      return writer ? tool("write", { path: "shared.txt", content: "worker\n" }) : tool("read", { path: "fixture.txt" });
    }
    switch (step++) {
      case 0: return tool("update_plan", { steps: [{ title: "Inspect", status: "in_progress" }, { title: "Revise", status: "pending" }] });
      case 1: return tool("run_worker", { kind: "readonly", title: "Inspect", task: "Inspect fixture.txt and report." });
      case 2:
        expect(messageText(latest)).toContain(workerReport);
        return tool("write", { path: "shared.txt", content: "lead\n" });
      case 3: return tool("run_worker", { kind: "modify", title: "Revise", task: "Write the shared file." });
      case 4:
        expect(messageText(latest)).toContain("Wrote the shared file.");
        expect(messageText(latest)).toContain("shared.txt");
        return tool("update_plan", { steps: [{ title: "Inspect", status: "done" }, { title: "Revise", status: "done" }] });
      default: return reply({ content: "Both workers finished." });
    }
  } });
  const core = new Core({ binary: agent, dataDir: join(root, "core"), sessionsDir: join(root, "sessions") });
  const call = (method, params = {}) => core.call(method, params);
  try {
    await mkdir(project);
    await writeFile(join(project, "fixture.txt"), "Fixture content.\n");
    await core.start();
    await call("host/runtime/configure", { dispatch: {
      hub: { cwd: root, model: model("hub") }, leadModel: model("lead"), workerModel: model("worker"),
      projects: [{ id: "registered", name: "Example", cwd: project }], approvalMode: "full", workerLimit: 2,
    }, providers: [{
      id: "fixture", api: "openai-completions", baseUrl: server.url.toString(), token: "fixture", headers: {},
      models: ["hub", "lead", "worker"].map(id => ({ id, name: id, contextWindow: 16000,
        maxTokens: 1024, input: ["text"], cost: {}, thinkingLevelMap: {} })),
    }] });
    await call("ui/thread/start", { threadId: "work", role: "act", projectId: "registered" });
    await call("ui/thread/open", { threadId: "work" });
    await call("ui/turn/start", { threadId: "work", input: input("Inspect and then revise the shared file."), context: { sections: {} } });
    const done = await waitFor(() => call("ui/subscribe"), state =>
      state.threads.find(thread => thread.threadId === "work")?.status === "done");

    const lead = requests.filter(request => request.model === "lead");
    const names = lead[0].tools.map(entry => entry.function.name);
    expect(names).toEqual(expect.arrayContaining(["run_worker", "update_plan", "update_project_map", "write"]));
    expect(names).not.toContain("run_code");
    for (const request of requests.filter(r => r.model === "worker")) {
      expect(request.tools.some(t => t.function.name === "run_code")).toBe(false);
    }
    expect(names).not.toContain("ask_user");
    expect(JSON.stringify(lead[0].messages)).toContain("简单任务自己做");
    expect(JSON.stringify(lead[0].messages)).not.toContain("向中控汇报");
    expect(requests.filter(request => request.model === "worker").every(request =>
      !request.tools.some(entry => ["run_worker", "update_plan"].includes(entry.function.name)))).toBe(true);

    expect(done.requirements).toEqual([]);
    const work = done.threads.find(thread => thread.threadId === "work");
    expect(work.plan).toEqual([{ title: "Inspect", status: "done" }, { title: "Revise", status: "done" }]);
    const workers = done.threads.filter(thread => thread.parentThreadId === "work");
    expect(workers.map(({ threadId, role, projectId }) => ({ threadId, role, projectId }))).toEqual([
      { threadId: "work-w1", role: "worker", projectId: "registered" },
      { threadId: "work-w2", role: "worker", projectId: "registered" },
    ]);
    // The modifying worker shares the session's lock on the file the session wrote itself.
    expect(await readFile(join(project, "shared.txt"), "utf8")).toBe("worker\n");
    await expect(call("ui/turn/start", { threadId: "work-w1", input: input("Continue"), context: { sections: {} } })).rejects.toThrow();

    await core.stop();
    const restarted = new Core({ binary: agent, dataDir: join(root, "core"), sessionsDir: join(root, "sessions") });
    await restarted.start();
    try {
      const view = await restarted.call("ui/subscribe", {});
      expect(view.threads.find(thread => thread.threadId === "work").plan).toHaveLength(2);
      expect(view.threads.find(thread => thread.threadId === "work-w2").parentThreadId).toBe("work");
    } finally {
      await restarted.stop();
    }
  } finally {
    await core.stop();
    server.stop(true);
    await rm(root, { recursive: true, force: true });
  }
}, 15000);

test.skipIf(!agent)("report access is scoped to one live lead turn and its current grants", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "filo-report-owner-")));
  const cwd = join(root, "p"), other = join(root, "q");
  const inbox = [];
  const server = Bun.serve({ hostname:"127.0.0.1", port:0, async fetch(request) {
    const body = await request.json();
    const answer = Promise.withResolvers();
    inbox.push({body, send:answer.resolve, last:messageText(body.messages.at(-1))});
    return answer.promise;
  } });
  const next = async role => {
    const pending = await waitFor(() => inbox.shift(), Boolean);
    expect(pending.body.model).toBe(role);
    return pending;
  };
  const core = new Core({binary:agent, dataDir:join(root,"state"), sessionsDir:join(root,"sessions")});
  const call = (method,params={}) => core.call(method,params);
  const configure = approvalMode => call("host/runtime/configure", {
    providers:[{id:"fixture",api:"openai-completions",baseUrl:server.url.href,token:"fixture",headers:{},
      models:["lead","worker","hub"].map(id=>({id,name:id,contextWindow:32000,maxTokens:1024,input:["text"],cost:{},thinkingLevelMap:{}}))}],
    dispatch:{hub:{cwd:root,model:model("hub")},leadModel:model("lead"),workerModel:model("worker"),
      projects:[{id:"p",name:"P",cwd},{id:"q",name:"Q",cwd:other}],approvalMode},
  });
  const start = async (threadId,text) => {
    await call("ui/turn/start",{threadId,input:input(text),context:{sections:{}}});
    return next("lead");
  };
  const done = threadId => waitFor(() => call("ui/subscribe"), state =>
    state.threads.find(t=>t.threadId===threadId)?.status==="done");
  // Exercise the host boundary directly as well, including roles with no such tool declaration.
  const probe = (threadId,args) => new Promise(resolve=>core.agent.handlers.onRequest({
    id:"test-report",method:"hostTool/call",params:{threadId,toolCallId:"test",name:"read_worker_report",args},
  },{send:({result})=>resolve(result)}));
  const assign = (lead,kind="readonly") => lead.send(tool("run_worker",{kind,task:"Check one item."}));
  const extract = receipt => receipt.last.match(/wr_[\w-]+/)[0];
  try {
    await Promise.all([mkdir(cwd),mkdir(other)]);
    await core.start();
    await configure("edits");
    for (const [threadId,projectId] of [["owner","p"],["peer","p"],["other","q"]]) {
      await call("ui/thread/start",{threadId,role:"act",projectId,toolset:"team"});
    }
    assign(await start("owner","First constraint T-1."),"modify");
    (await next("worker")).send(reply({content:"Only report #1."}));
    let owner = await next("lead");
    const ref = extract(owner);
    const full = await probe("owner",{ref});
    expect(full.isError).toBe(false);
    expect(full.content[0].text.split("\n").slice(1)).toEqual(["Only report #1."]);
    for (const args of [{ref, sessionRef:"foreign"},{ref, offset:16},{ref, offset:-1},{ref, offset:0.5},
      {ref,limit:0},{ref,limit:961},{ref:"../other"}]) {
      expect((await probe("owner",args)).isError).toBe(true);
    }
    expect((await probe("owner-w1",{ref})).isError).toBe(true);
    for (const peer of ["peer","other"]) {
      (await start(peer,"Check a reference.")).send(tool("read_worker_report",{ref}));
      const denied = await next("lead");
      expect(denied.last).toContain("无效或已过期");
      expect(denied.last).not.toContain("Only report");
      denied.send(reply({content:"Not accessible."}));
      await done(peer);
    }
    assign(owner);
    const late = await next("worker");
    await configure("plan");
    expect((await probe("owner",{ref})).isError).toBe(true);
    late.send(reply({content:"Finished under changed grants."}));
    owner = await next("lead");
    expect(owner.last).not.toContain("wr_");
    assign(owner);
    (await next("worker")).send(reply({content:"Second result."}));
    owner = await next("lead");
    const second = extract(owner);
    expect(second).not.toBe(ref);
    expect((await probe("owner",{ref:second})).isError).toBe(false);
    owner.send(reply({content:"Finished."}));
    await done("owner");
    expect((await probe("owner",{ref:second})).isError).toBe(true);

    (await start("owner","Second constraint T-2.")).send(tool("read_worker_report",{ref:second}));
    owner = await next("lead");
    expect(owner.last).toContain("无效或已过期");
    assign(owner);
    const child = await next("worker");
    expect(JSON.stringify(child.body.messages)).toContain("T-2");
    expect(JSON.stringify(child.body.messages)).not.toContain("T-1");
    child.send(reply({content:"Third result."}));
    owner = await next("lead");
    const third = extract(owner);
    expect((await probe("owner",{ref:third})).isError).toBe(false);
    await call("ui/turn/abort",{threadId:"owner"});
    expect((await probe("owner",{ref:third})).isError).toBe(true);
    owner.send(reply({content:"Late answer."}));
  } finally {
    await core.stop();
    server.stop(true);
    await rm(root,{recursive:true,force:true});
  }
}, 15000);

test.skipIf(!agent)("native web turns keep local tools and never tell the model that search is disabled", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "filo-native-web-")));
  const requests = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    requests.push({ path: new URL(request.url).pathname, turn: request.headers.get("x-filo-turn"), session: request.headers.get("x-filo-session"), body: await request.json() });
    if (requests.length !== 1) return reply({ content: "No search needed" });
    return reply({ content: "Search answer", server_tool_calls: [{ index: 0, calls: [{
      type: "deepseek_web_search", status: "completed", sources: [{ url: "https://example.org/" }],
    }] }], annotations: [{ type: "url_citation", url_citation: { url: "https://example.org/" } }] });
  } });
  const core = new Core({ binary: agent, dataDir: join(root, "core"), sessionsDir: join(root, "sessions") });
  const call = (method, params = {}) => core.call(method, params);
  try {
    await core.start();
    await call("host/runtime/configure", {
      nativeWebSearch: true,
      dispatch: { hub: { cwd: root, model: model("hub") }, leadModel: model("hub"), workerModel: model("hub"), projects: [] },
      providers: [{ id: "fixture", api: "openai-completions", baseUrl: new URL("/providers/fixture", server.url).href,
        token: "fixture", headers: {}, models: [{ id: "hub", name: "Hub", contextWindow: 16000, maxTokens: 1024,
          input: ["text"], cost: {}, thinkingLevelMap: {} }] }],
    });
    for (const role of ["hub", "chat"]) {
      await call("ui/thread/start", { threadId: role, role, cwd: root });
      for (const prompt of role === "hub" ? ["Look up a source", "Summarize it"] : ["Hello"]) {
        await call("ui/turn/start", { threadId: role, input: input(prompt), context: { sections: {} } });
        await waitFor(() => call("ui/subscribe"), s => s.threads.some(t => t.threadId === role && t.status === "done"));
      }
    }
    expect(requests).toHaveLength(3);
    for (const { path, turn, body } of requests) {
      expect(path).toBe("/providers/fixture/chat/completions");
      expect(turn).toBe("1");
      expect((body.tools ?? []).some(t => t.function.name.startsWith("web_"))).toBe(false);
      expect(JSON.stringify(body)).not.toContain("Web search tools are disabled");
    }
    // One id per conversation, for services that route by it.
    expect(requests[0].session).toMatch(/^[\w-]{8,}$/);
    expect(requests[1].session).toBe(requests[0].session);
    expect(requests[2].session).toMatch(/^[\w-]{8,}$/);
    expect(requests[2].session).not.toBe(requests[0].session);
    expect(requests[0].body.tools.length).toBeGreaterThan(0);
    expect(requests[1].body.messages.some(m => m.server_tool_calls?.[0]?.calls[0].type === "deepseek_web_search")).toBe(true);
    expect(requests[2].body.tools ?? []).toHaveLength(0);
  } finally {
    await core.stop();
    server.stop(true);
    await rm(root, { recursive: true, force: true });
  }
}, 15000);

test.skipIf(!agent)("Flash project search is scoped to its provider and runs only on tool calls", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "filo-project-web-")));
  const requests = [], searches = [];
  const url = "https://example.org/article";
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const body = await request.json();
    const path = new URL(request.url).pathname;
    if (path.includes("/tools/")) {
      searches.push({ path, body, authorized: request.headers.get("authorization") === "Bearer fixture" });
      return Response.json(path.endsWith("/search") ? { results: [{ url, title:"Site", summary:"Source excerpt", date:"2026-12-15" }] }
        : { title:"Article", content:"Page body" });
    }
    requests.push(body);
    if (body.messages.at(-1).role === "tool" && body.messages.at(-1).content.includes("Source excerpt")) return tool("web_fetch", { url });
    if (messageText(body.messages.at(-1)).includes("Search now")) return tool("web_search", { query: "public example", numResults:3 });
    return reply({content:"Done"});
  } });
  const core = new Core({ binary:agent, dataDir: join(root,"core"), sessionsDir:join(root,"sessions") });
  const call = (method,params = {}) => core.call(method,params);
  const flash = model("deepseek-flash");
  const dispatch = {hub:{cwd:root,model:flash},leadModel:flash,workerModel:flash,projects:[{id:"p",name:"P",cwd:root,enabled:true}]};
  const runtime = {nativeWebSearch:true,dispatch,providers:["fixture","other"].map(id => ({id,api:"openai-completions",
    baseUrl:new URL("/providers/"+id,server.url).href,token:"fixture",headers:{},models:[{id:flash.id,name:"Flash",
      projectWebSearch:id==="fixture",contextWindow:32000,maxTokens:1024,input:["text"],cost:{},thinkingLevelMap:{}}]}))};
  async function turn(threadId, prompt) {
    await call("ui/turn/start",{threadId,input:input(prompt),context:{sections:{}}});
    await waitFor(()=>call("ui/subscribe"),s=>s.threads.some(t=>t.threadId===threadId && t.status==="done"));
    return (requests.at(-1).tools ?? []).map(t=>t.function.name).sort();
  }
  try {
    await core.start();
    await call("host/runtime/configure",runtime);
    await call("ui/thread/start",{threadId:"chat",role:"chat",cwd:root});
    expect(await turn("chat","Hello")).toEqual([]);
    await call("ui/thread/start",{threadId:"act",role:"act",projectId:"p"});
    const complete=[...projectToolNames,"web_search","web_fetch"].sort();
    expect(await turn("act","No lookup")).toEqual(complete);
    expect(searches).toEqual([]);
    expect(await turn("act","Search now")).toEqual(complete);
    expect(searches).toEqual([
      {path:"/providers/fixture/tools/search",body:{query:"public example",count:3},authorized:true},
      {path:"/providers/fixture/tools/fetch",body:{url},authorized:true},
    ]);
    expect(messageText(requests.at(-1).messages.at(-1))).toContain("Page body");
    expect(JSON.stringify(requests)).not.toContain("Exa");
    await call("host/dispatch/configure",{...dispatch,leadModel:{...flash,provider:"other"}});
    expect(await turn("act","Changed model")).toEqual(projectToolNames);
    expect(searches.length).toBe(2);
    await call("host/dispatch/configure",dispatch);
    expect(await turn("act","Restored model")).toEqual(complete);
  } finally {
    await core.stop();
    server.stop(true);
    await rm(root,{recursive:true,force:true});
  }
},15000);

test.skipIf(!agent)("returning to a module reuses its lead and excludes the other module's private history", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "filo-modules-")));
  const turns = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const body = await request.json();
    const last = body.messages.at(-1);
    const text = messageText(last);
    if (body.model === "lead") {
      turns.push(body.messages.map(messageText).join("\n"));
      return reply({ content: "Checked " + text.split("\n")[0] });
    }
    if (last.role === "tool") return reply({ content: "Received." });
    const userMessageIds = [text.match(/filo-user:[0-9a-f]{24}/)?.[0]];
    if (text.startsWith("Continue billing")) {
      // Select from the identifiers the hub actually received, without using the test's snapshot.
      const context = body.messages.map(messageText).join("\n");
      const id = context.match(/([a-f0-9-]{36}) · Example · Billing · done/)?.[1];
      return tool("follow_up_requirement", { id, message: "Review refunds", userMessageIds });
    }
    if (text.startsWith("Continue it")) {
      return tool("ask_user", { question: "Which module?", options: [{ label: "Billing" }, { label: "Inventory" }] });
    }
    const title = text.startsWith("Billing") ? "Billing" : "Inventory";
    return tool("propose_requirement", { project: "p", title, requirement: title + " inspection",
      confidence: "high", userMessageIds });
  } });
  const core = new Core({ binary: agent, dataDir: join(root, "core"), sessionsDir: join(root, "sessions") });
  const snapshot = () => core.call("ui/subscribe", {});
  const send = text => core.call("ui/turn/start", { threadId: "hub", input: input(text), context: { sections: {} } });
  try {
    await core.start();
    await core.call("host/runtime/configure", {
      dispatch: { hub: { cwd: root, model: model("hub") }, leadModel: model("lead"), workerModel: model("lead"),
        hubDispatch: "auto", projects: [{ id: "p", name: "Example", cwd: root }] },
      providers: [{ id: "fixture", api: "openai-completions", baseUrl: server.url.href, token: "fixture", headers: {},
        models: ["hub", "lead"].map(id => ({ id, name: id, contextWindow: 32000, maxTokens: 1024,
          input: ["text"], cost: {}, thinkingLevelMap: {} })) }],
    });
    await core.call("ui/thread/start", { threadId: "hub", role: "hub" });
    for (const title of ["Billing", "Inventory"]) {
      await send(title);
      await waitFor(snapshot, s => s.requirements.some(r => r.title === title && r.delivery === "submitted"));
    }
    await send("Continue billing");
    const state = await waitFor(snapshot, s => s.requirements.some(r => r.followUps?.[0]?.delivery === "submitted"));
    expect(state.requirements).toHaveLength(2);
    expect(new Set(state.requirements.map(r => r.leadThreadId)).size).toBe(2);
    expect(state.requirements.find(r => r.title === "Billing").followUps[0].requirement).toBe("Review refunds");
    expect(turns[1]).not.toContain("Billing inspection");
    expect(turns[2]).toContain("Checked Billing inspection");
    expect(turns[2]).not.toContain("Inventory inspection");
    await send("Continue it");
    const pending = await waitFor(snapshot, s => s.requests.some(r => r.question?.role === "hub"));
    expect(pending.requirements).toHaveLength(2);
    expect(turns).toHaveLength(3);
  } finally {
    await core.stop();
    server.stop(true);
    await rm(root, { recursive: true, force: true });
  }
}, 15000);

test.skipIf(!agent)("hub routing targets a running requirement across projects, checks progress and stops only after confirmation", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "filo-route-")));
  const projects = ["a","b"].map(id=>({id,name:"Project "+id,cwd:join(root,id)}));
  const holds = {a:Promise.withResolvers(), b:Promise.withResolvers()};
  const inputs = [], results = [], events = [];
  let target, tools;
  const server = Bun.serve({hostname:"127.0.0.1", port:0, idleTimeout:0, async fetch(request) {
    const body = await request.json();
    const latest = body.messages.at(-1);
    const message = messageText(latest);
    if (body.model === "lead") {
      inputs.push(message);
      if (message.startsWith("Run ")) await holds[message[4]].promise;
      if (message.startsWith("Adjust A")) return tool("update_plan", {
        steps:[{title:"Review only",status:"in_progress"}],changeSummary:"Read only."});
      return reply({content: "Completed."});
    }
    tools = body.tools.map(t=>t.function.name);
    if (latest.role === "tool") {
      results.push(message);
      return reply({content:"Received."});
    }
    const userMessageIds = [message.match(/filo-user:[0-9a-f]{24}/)?.[0]];
    if (message.startsWith("Start ")) return tool("propose_requirement", {project:message[6],
      requirement:"Run "+message[6],confidence:"high",userMessageIds});
    if (message.startsWith("Check")) return tool("requirement_status", {id:target});
    if (message.startsWith("Stop")) return tool("stop_requirement", {id:target,userMessageIds});
    return tool("steer_requirement",{id:target,userMessageIds,message:"Adjust A",constraints:"No writes"});
  }});
  const core = new Core({binary:agent,dataDir:join(root,"core"),sessionsDir:join(root,"sessions"),
    emit:(method,params)=>events.push({method,params})});
  const call = (method,params={})=>core.call(method,params);
  const snapshot = ()=>call("ui/subscribe");
  const send = async message=>{
    await call("ui/turn/start",{threadId:"hub",input:input(message),context:{sections:{}}});
  };
  const idle = ()=>waitFor(snapshot,s=>s.threads.find(t=>t.threadId==="hub")?.status==="done");
  const ask = async message=>{
    await send(message);
    return (await waitFor(snapshot,s=>s.requests.some(r=>r.question))).requests.find(r=>r.question);
  };
  try {
    for (const p of projects) await mkdir(p.cwd);
    await core.start();
    await call("host/runtime/configure",{dispatch:{hub:{cwd:root,model:model("hub")},projects,
      leadModel:model("lead"),workerModel:model("lead"),hubDispatch:"auto"},
      providers:[{id:"fixture",api:"openai-completions",baseUrl:server.url.href,token:"fixture",headers:{},
        models:["hub","lead"].map(id=>({id,name:id,contextWindow:32000,maxTokens:1024,input:["text"],cost:{},thinkingLevelMap:{}}))}]});
    await call("ui/thread/start",{threadId:"hub",role:"hub"});
    for (const p of projects) {
      await send("Start "+p.id);
      await idle();
      await waitFor(()=>inputs,items=>items.some(s=>s.startsWith("Run "+p.id)));
    }
    expect(tools).toEqual(expect.arrayContaining(["requirement_status","steer_requirement","stop_requirement","follow_up_requirement"]));
    const [a,b] = (await snapshot()).requirements.sort((x,y)=>x.project.id.localeCompare(y.project.id));
    target = a.id;
    await send("Adjust the first project.");
    const state = await idle();
    expect(results.at(-1)).toContain("插话已送入");
    expect(state.requirements).toHaveLength(2);
    const view = row=>call("ui/thread/open",{threadId:row.leadThreadId});
    expect((await view(a)).queue.steering).toHaveLength(1);
    expect((await view(b)).queue.steering).toHaveLength(0);
    // The adjusted round moves under the message that adjusted it. The other one stays.
    const said = (await call("ui/thread/open",{threadId:"hub"})).items.filter(i=>i.kind==="user").map(i=>i.id);
    const place = row=>said.indexOf(state.requirements.find(r=>r.id===row.id).anchorItemId);
    expect([place(a),place(b)]).toEqual([2,1]);
    holds.a.resolve();
    const done = await waitFor(snapshot,s=>s.requirements.find(r=>r.id===a.id)?.delivery==="submitted");
    expect(done.requirements.find(r=>r.id===a.id)).toMatchObject({changeSummary:"Read only.",constraints:"No writes"});
    expect(inputs.filter(s=>s.startsWith("Adjust A"))).toHaveLength(1);
    await send("Check A");
    await idle();
    expect(JSON.parse(results.at(-1)).requirements[0]).toMatchObject({id:a.id,changeSummary:"Read only."});
    await send("Adjust stale");
    await idle();
    expect(results.at(-1)).toContain("目标需求已结束");
    target = b.id;
    const denied = await ask("Stop B?");
    await call("ui/request/answer",{id:denied.id,result:{action:"skip"}});
    expect((await idle()).requirements.find(r=>r.id===b.id).status).toBe("running");
    const accepted = await ask("Stop B now");
    await call("ui/request/answer",{id:accepted.id,result:{action:"answer",choice:"停止需求"}});
    await idle();
    await waitFor(snapshot,s=>s.requirements.find(r=>r.id===b.id)?.status==="stopped");
    expect(events.filter(e=>e.method==="ui/requirement/updated" && e.params.id===a.id && e.params.status==="stopped")).toHaveLength(0);
  } finally {
    holds.a.resolve(); holds.b.resolve();
    await core.stop(); server.stop(true);
    await rm(root,{recursive:true,force:true});
  }
},20000);
