import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Core } from "../core.js";
import { Dispatch, sameModel } from "../dispatch.js";

const agent = process.env.FILO_TEST_AGENT;
const model = id => ({ provider: "fixture", id });
const input = text => [{ type: "text", text }];
const workerReport = "The read-only worker verified the sample.";
const leadReport = "The project lead reviewed the worker result.";
const hubReport = "The hub received the project result.";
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
    if (hubTurn === 3) return reply({ content: "Report received" });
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
    // The summary in the hub is a receipt, not a new completion of the same project.
    expect(alerts().filter(a => a.kind === "completed")).toHaveLength(2);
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
    expect(chatRequest.tools.map(entry => entry.function.name)).toEqual(["web_search", "web_fetch"]);
    expect(chatRequest.messages.find(message => message.role === "user").content).toEqual([
      { type: "text", text: chatText },
      { type: "image_url", image_url: { url: `data:${image.mimeType};base64,${image.data}` } },
      { type: "text", text: "Web search tools are disabled." },
    ]);
    const history = await call("ui/session/read", { sessionRef: chat.sessionRef, includeItems: true });
    expect(history.items.find(item => item.kind === "user").input).toEqual(chatInput);
    const projectRequest = requests.find(request => request.model === "lead");
    expect(messageText(projectRequest.messages.find(message => message.role === "user")))
      .toBe(`${projectInput}\n\nWeb search tools are disabled.`);
    expect(projectRequest.tools.some(entry => entry.function.name === "write")).toBe(true);
    expect(projectRequest.tools.some(entry => entry.function.name === "web_fetch")).toBe(true);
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
  const summary = ["Goal", "Constraints & Preferences", "Completed Work", "Current State", "Blockers",
    "Key Decisions", "Pending User Asks", "Critical Context & Relevant Files"]
    .map(title => "## " + title + "\nFixture checkpoint.").join("\n\n");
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
          if (messageText(latest).includes(leadReport)) return reply({ content: hubReport });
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
          if (latest.role === "tool") {
            expect(messageText(latest)).toContain(workerReport);
            return reply({ content: leadReport });
          }
          return tool("run_worker", { kind: "readonly", task: "Inspect the sample" });
        case "worker":
          expect(body.tools.some(entry => entry.function.name === "update_project_map")).toBe(false);
          expect(body.messages.map(messageText).join("\n")).toContain("Read this fixture's entry point carefully");
          expect(body.messages.map(messageText).join("\n")).not.toContain("Legacy map history for the lead");
          if (latest.role === "tool") {
            expect(messageText(latest)).toBe("Alternate project verified.");
            return reply({ content: workerReport });
          }
          expect(body.tools.some(entry => entry.function.name === "run_code")).toBe(true);
          return tool("run_code", { code: "const result = await tools.read({path:'fixture.txt'}); return result.ok ? result.text.trim() : result.error;" });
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
    expect(requests.filter(request => request.model !== "worker").every(request =>
      !(request.tools ?? []).some(entry => entry.function.name === "run_code"))).toBe(true);
    expect(requests.filter(request => ["lead", "worker"].includes(request.model)).every(request =>
      !(request.tools ?? []).some(entry => entry.function.name.startsWith("web_")))).toBe(true);
    await waitFor(() => call("ui/thread/open", { threadId: "hub" }), thread =>
      thread.items.some(item => item.kind === "assistant" && item.text === hubReport));
    if (process.env.FILO_DISPATCH_DEMO === "1") {
      console.log("Hub proposed → user confirmed → worker returned → lead reported → original hub received the report while unsubscribed.");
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
    if (content.startsWith("项目回报")) return reply({ content: "Hub received: " + content.match(/^Lead finished: (.+)$/m)?.[1] });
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
    expect(JSON.stringify(requests.filter(request => request.model === "hub"))).not.toContain(image.data);
    await waitFor(() => select("follow"), view => view.status === "done" && view.items.some(item =>
      item.kind === "assistant" && item.text === "Hub received: Add a short summary"));
    expect((await select("origin")).items.some(item =>
      item.kind === "user" && item.input?.[0]?.text.includes("Inspect the sample with the original notes"))).toBe(false);

    await core.stop();
    core = new Core(configuration);
    await core.start();
    await call("host/runtime/configure", runtime);
    await call("ui/thread/resume", { threadId: "follow" });
    expect(reports()).toHaveLength(1);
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

test.skipIf(!agent)("typing in a requirement's lead appends a follow-up that reports back to the hub", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "filo-lead-input-")));
  const project = join(root, "project");
  const requests = [];
  const events = [];
  const firstLead = Promise.withResolvers();
  const original = "Inspect the project.";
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
    if (content.startsWith("项目回报")) return reply({ content: "Hub received: " + content.match(/^Lead finished: (.+)$/m)?.[1] });
    const ref = content.match(/filo-user:[0-9a-f]{24}/)?.[0];
    return tool("propose_requirement", { project: "example", requirement: "Inspect the project", userMessageIds: [ref] });
  } });
  const core = new Core({ binary: agent, dataDir: join(root, "core"), sessionsDir: join(root, "sessions"),
    emit(method, params) { events.push({ method, params }); } });
  const call = (method, params = {}) => core.call(method, params);
  const snapshot = () => call("ui/subscribe");
  const leadInputs = () => requests.filter(request => request.model === "lead" && request.messages.at(-1).role === "user")
    .map(request => messageText(request.messages.at(-1)).split("\n")[0]);
  const type = (threadId, text) => call("ui/turn/start", { threadId, input: input(text), context: { sections: {} } });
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
    const draft = await waitFor(snapshot, view => view.requests.some(item => item.draft)).then(view => view.requests.find(item => item.draft));
    const accepted = await call("ui/requirement/start", { requestId: draft.id });
    await waitFor(leadInputs, inputs => inputs.length === 1);

    // While the lead is still working, typed input waits behind the current turn.
    await expect(type(accepted.leadThreadId, "   ")).rejects.toThrow("请输入要追加的内容。");
    const queued = await type(accepted.leadThreadId, "Also check the readme.");
    expect(queued).toMatchObject({ requirementId: accepted.id, queued: true,
      requirement: { followUps: [{ hubThreadId: "hub", requirement: "Also check the readme.", status: "queued", direct: true }] } });
    expect(leadInputs()).toHaveLength(1);
    firstLead.resolve();
    const settled = await waitFor(snapshot, view => view.requirements[0].followUps?.[0]?.delivery === "submitted");
    expect(settled.requirements[0]).toMatchObject({ status: "done", initialResult: { status: "done" },
      followUps: [{ status: "done", summary: "Lead finished: Also check the readme." }] });

    // Once it has finished, the same input resumes the lead in its own session.
    const resumed = await type(accepted.leadThreadId, "Summarize the findings.");
    expect(resumed).toMatchObject({ queued: false, requirement: { status: "starting" } });
    const finished = await waitFor(snapshot, view => view.requirements[0].followUps?.[1]?.delivery === "submitted");
    expect(finished.requirements[0].followUps[1]).toMatchObject({ status: "done", direct: true,
      summary: "Lead finished: Summarize the findings." });
    expect(leadInputs()).toEqual(["Inspect the project", "Also check the readme.", "Summarize the findings."]);
    expect(finished.requirements[0].userMessages.map(item => item.text)).toEqual([original, "Also check the readme.", "Summarize the findings."]);
    await waitFor(() => call("ui/thread/open", { threadId: "hub" }), view => view.status === "done" && view.items.some(item =>
      item.kind === "assistant" && item.text === "Hub received: Summarize the findings."));
    const history = await call("ui/session/read", { sessionRef: finished.requirements[0].sessionRef, includeItems: true });
    expect(history.items.filter(item => item.kind === "user")).toHaveLength(3);

    // The lead's own controls and its workers stay with the requirement.
    await expect(call("ui/turn/abort", { threadId: accepted.leadThreadId })).rejects.toThrow("Control this thread through its requirement");
    await expect(call("ui/thread/resume", { threadId: accepted.leadThreadId })).rejects.toThrow();
  } finally {
    try { await core.stop(); } finally {
      await server.stop(true);
      await rm(root, { recursive: true, force: true });
    }
  }
}, 15_000);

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
      if (content.startsWith("项目回报")) {
        if (!content.includes("First check completed.")) return reply({ content: "Project report received." });
        expect(content).toContain("report.txt (+3 −1)");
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
    expect(requests).toHaveLength(1);
    expect(JSON.stringify((await call("ui/thread/open",{threadId:"hub"})).items)).not.toContain("项目联调");
    await open("manual","Wait");
    await send("manual","Wait");
    await done("manual");
    await waitFor(()=>requests,list=>list.length===2);
    await call("ui/session/rename",{threadId:"manual",name:"Manual name"});
    held.resolve();
    for(const name of ["Fail","Tool","Explicit"]){
      await open(name,name,name!=="Explicit");
      await send(name,name);
      await done(name);
    }
    await waitFor(()=>requests,list=>list.length===4);
    const after=await view();
    expect(after.threads.find(t=>t.threadId==="manual").name).toBe("Manual name");
    expect(after.threads.filter(t=>t.name==="项目联调")).toHaveLength(1);
    expect(after.threads).toHaveLength(5);
    expect(after.requests).toHaveLength(0);
    expect(requests).toHaveLength(4);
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
