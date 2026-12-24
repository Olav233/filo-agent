import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Core } from "../core.js";

const agent = process.env.FILO_TEST_AGENT;
const image = name => ({type: "image", name, mimeType: "image/png",
  data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+yF70AAAAASUVORK5CYII="});
const text = text => ({ type: "text", text });
const messageText = message => typeof message.content === "string" ? message.content
  : message.content?.filter(part => part.type === "text").map(part => part.text).join("\n");

function response(delta) {
  const events = [
    { choices: [{ index: 0, delta, finish_reason: null }] },
    { choices: [{ index: 0, delta: {}, finish_reason: delta.tool_calls ? "tool_calls" : "stop" }] },
  ];
  return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join("") + "data: [DONE]\n\n",
    { headers: { "content-type": "text/event-stream" } });
}

async function waitFor(read, condition, description) {
  const end = Date.now() + 5000;
  while (Date.now() < end) {
    const value = await read();
    if (condition(value)) return value;
    await Bun.sleep(20);
  }
  throw new Error(`Timed out waiting for ${description}`);
}

test.skipIf(!agent)("branches, edits, retries and hands off an answer through the real Agent", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "filo-message-actions-")));
  const project = join(root, "project");
  await mkdir(project);
  const requested = [];
  let earlyCalls = 0;
  const failure = () => Response.json({ error: { message: "Synthetic authorization failure" } }, { status: 401 });
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const { messages } = await request.json();
    requested.push(messages);
    const latest = messages.at(-1);
    const input = messageText(latest) ?? "";
    if (latest.role === "tool" && latest.tool_call_id === "handoff-proposal") {
      return response({ content: "Handoff result received." });
    }
    if (latest.role === "tool" || (input.startsWith("Fail at first") && ++earlyCalls === 1)) return failure();
    if (input.startsWith("实现我选中的这条回答。") || input.startsWith("Propose after reopening")) {
      const reference = input.match(/filo-user:[0-9a-f]{24}/)?.[0];
      const args = { project: "project", requirement: "Build the selected idea", confidence: "high", userMessageIds: [reference] };
      return response({ tool_calls: [{ index: 0, id: "handoff-proposal", type: "function",
        function: { name: "propose_requirement", arguments: JSON.stringify(args) } }] });
    }
    if (input.startsWith("Write the fixture once")) {
      return response({ content: "Writing the sample.", tool_calls: [{ index: 0, id: "write-fixture", type: "function",
        function: { name: "write", arguments: JSON.stringify({ path: "result.txt", content: "one completed write" }) } }] });
    }
    return response({ content: "Fixture answer." });
  } });
  const model = { provider: "fixture", id: "model" };
  const configuration = {
    dispatch: { hub: { cwd: root, model }, leadModel: model, workerModel: model, hubDispatch: "auto",
      approvalMode: "full", projects: [{ id: "project", name: "Project", cwd: project }] },
    providers: [{ id: "fixture", api: "openai-completions", baseUrl: server.url.toString(), token: "loopback", headers: {},
      models: [{ id: "model", name: "Fixture", contextWindow: 16000, maxTokens: 1024,
        input: ["text", "image"], cost: {}, thinkingLevelMap: {} }] }],
  };
  const events = [];
  const options = { binary: agent, dataDir: join(root, "core"), sessionsDir: join(root, "sessions"),
    emit: (method, params) => events.push({ method, params }) };
  let core = new Core(options);
  const call = (method, params = {}) => core.call(method, params);
  const view = threadId => call("ui/thread/open", { threadId });
  const settled = (threadId, status) => waitFor(() => view(threadId), result => result.status === status, threadId + " to become " + status);
  const nextProposal = () => waitFor(() => call("ui/subscribe"), result =>
    result.requests.some(request => request.draft?.hubThreadId === "idea-hub"), "the idea proposal");
  const turn = async (threadId, input, status = "done") => {
    await call("ui/turn/start", { threadId, input, context: { sections: {} } });
    return settled(threadId, status);
  };
  try {
    await core.start();
    await call("host/runtime/configure", configuration);
    await call("ui/thread/start", { threadId: "chat", role: "chat", name: "Original", cwd: root });
    await turn("chat", [text("Repeated question")]);
    const original = await turn("chat", [text("Repeated question"), image("edit.png")]);
    const originalFile = join(options.sessionsDir, original.sessionRef);
    const originalBytes = await readFile(originalFile);
    const [first, answer, second] = original.items.filter(item => ["user", "assistant"].includes(item.kind));
    const branched = await call("ui/thread/fork", { threadId: "chat", itemId: answer.id, newThreadId: "answer", name: "Branch · Original" });
    const edited = await call("ui/thread/edit", { threadId: "chat", itemId: second.id, newThreadId: "edit" });
    const empty = await call("ui/thread/edit", { threadId: "chat", itemId: first.id, newThreadId: "first" });
    expect(branched.sessionRef).not.toBe(original.sessionRef);
    expect(edited.draft).toEqual([text("Repeated question"), image("edit.png")]);
    expect(empty.draft).toEqual([text("Repeated question")]);
    expect((await view("answer")).items.map(item => item.id)).toEqual([first.id, answer.id]);
    expect((await view("edit")).items.map(item => item.id)).toEqual([first.id, answer.id]);
    expect((await view("first")).items).toEqual([]);
    await turn("edit", [text("Edited question"), image("edit.png")]);
    expect((await view("chat")).items.map(item => item.id)).toEqual(original.items.map(item => item.id));
    expect(await readFile(originalFile)).toEqual(originalBytes);
    await expect(call("ui/thread/edit", { threadId: "chat", itemId: answer.id, newThreadId: "invalid" })).rejects.toThrow();

    const failureBeforeWork = await turn("chat", [text("Fail at first"), image("retry.png")], "failed");
    const failed = failureBeforeWork.items.findLast(item => item.kind === "assistant");
    const failureMessage = failed.error?.message;
    expect(failed.stopReason).toBe("error");
    expect(typeof failureMessage).toBe("string");

    const attachment = join(root, "reference file.txt");
    await writeFile(attachment, "Fixture reference");
    await call("ui/thread/start", { threadId: "idea-chat", name: "Design discussion", role: "chat", cwd: root });
    const earlier = await turn("idea-chat", [text(`Keep the original constraints.\n\n<file path="${attachment}">\nFixture reference\n</file>`), image("idea.png")]);
    await turn("idea-chat", [text("Later message remains here."), image("later.png")]);
    const chosen = earlier.items.findLast(item => item.kind === "assistant");
    const handoff = await call("ui/thread/handoff", { threadId: "idea-chat", itemId: chosen.id, newThreadId: "idea-hub" });
    expect(handoff.thread).toMatchObject({ role: "hub", name: "Design discussion" });
    const review = await nextProposal();
    expect(review.requirements).toEqual([]);
    const proposal = review.requests.find(request => request.draft?.hubThreadId === "idea-hub");
    expect(proposal.draft.files).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: attachment, role: "reference" }),
      expect.objectContaining({ kind: "image", name: "idea.png" }),
    ]));
    expect(proposal.draft.files).toHaveLength(2);
    const inherited = (await view("idea-hub")).items.find(item => item.kind === "user").input;
    expect(inherited[0].text).toContain("选中实现的回答：\nFixture answer.");
    expect(inherited[0].text).not.toContain("Later message remains here.");
    expect((await view("idea-chat")).items.some(item => item.input?.some(part => part.text === "Later message remains here."))).toBe(true);
    await call("ui/requirement/dismiss", { requestId: proposal.id });

    await core.stop();
    core = new Core(options);
    await core.start();
    await call("host/runtime/configure", configuration);
    expect((await view("edit")).items.some(item => item.input?.some(part => part.text === "Edited question"))).toBe(true);
    await call("ui/thread/resume", { threadId: "edit" });
    const continued = await turn("edit", [text("Continue the edited branch")]);
    expect(continued.sessionRef).toBe(edited.sessionRef);
    const reopenedFailure = (await view("chat")).items.find(item => item.id === failed.id);
    expect(reopenedFailure).toMatchObject({ stopReason: "error", errorMessage: failureMessage });
    await call("ui/turn/retry", { threadId: "chat", itemId: failed.id });
    const retried = await settled("chat", "done");
    expect(retried.items.findLast(item => item.kind === "user").input).toEqual([text("Fail at first"), image("retry.png")]);
    expect(retried.sessionRef).toBe(original.sessionRef);
    await expect(call("ui/turn/retry", { threadId: "chat", itemId: failed.id })).rejects.toThrow();
    await call("ui/thread/resume", { threadId: "idea-hub" });
    await call("ui/turn/start", { threadId: "idea-hub", input: [text("Propose after reopening")], context: { sections: {} } });
    const reopened = await nextProposal();
    expect(reopened.requirements).toEqual([]);
    const confirmed = await call("ui/requirement/start", {
      requestId: reopened.requests.find(request => request.draft?.hubThreadId === "idea-hub").id,
      requirement: "Approved implementation",
    });
    await waitFor(() => call("ui/subscribe"), result =>
      result.requirements.some(row => row.id === confirmed.id && row.status === "done"), "the approved requirement");
    expect(requested.some(messages => messageText(messages.at(-1))?.startsWith("Approved implementation"))).toBe(true);

    await call("ui/thread/start", { threadId: "project", role: "act", projectId: "project" });
    await view("project");
    const failedAfterWrite = await turn("project", [text("Write the fixture once")], "failed");
    expect(await readFile(join(project, "result.txt"), "utf8")).toBe("one completed write");
    const writeFailure = failedAfterWrite.items.findLast(item => item.kind === "assistant");
    const fileChanges = [{ path: join(project, "result.txt"), add: 1, del: 0 }];
    expect(writeFailure.fileChanges).toEqual(fileChanges);
    expect(events.findLast(event => event.method === "turn/settled" && event.params.threadId === "project")
      .params.fileSummaries).toEqual([{ itemId: writeFailure.id, files: fileChanges }]);
    await call("ui/turn/retry", { threadId: "project", itemId: writeFailure.id });
    const finished = await settled("project", "done");
    expect(finished.items.findLast(item => item.kind === "user").input).toEqual([text("继续完成上面的任务。")]);
    expect(requested.filter(messages => messageText(messages.at(-1))?.startsWith("Write the fixture once"))).toHaveLength(1);
    expect(requested.at(-1).some(message => message.role === "tool" && message.tool_call_id === "write-fixture")).toBe(true);
    expect(finished.items.filter(item => item.fileChanges?.length).map(item => item.fileChanges)).toEqual([fileChanges]);
    await core.stop();
    core = new Core(options);
    await core.start();
    expect((await view("project")).items.filter(item => item.fileChanges?.length).map(item => item.fileChanges))
      .toEqual([fileChanges]);
  } finally {
    await core.stop();
    server.stop(true);
    await rm(root, { recursive: true, force: true });
  }
}, 20_000);

test.skipIf(!agent)("automatic retry is visible after resubscription and clears after success or abort", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "filo-retrying-")));
  let requests = 0;
  const server = Bun.serve({ hostname:"127.0.0.1", port:0, async fetch(request) {
    await request.text();
    if (++requests === 2) return response({ content:"Recovered." });
    return new Response("untrusted fixture error", { status:503, headers:{ "retry-after":"1" } });
  } });
  const events = [];
  const core = new Core({ binary:agent, dataDir:join(root,"core"), sessionsDir:join(root,"sessions"),
    emit:(method,params) => events.push({ method,params }) });
  const threadId = "reconnect";
  const model = { provider:"fixture", id:"demo" };
  const call = (method,params={}) => core.call(method,params);
  const view = () => call("ui/thread/open", { threadId });
  const start = async (count) => {
    await call("ui/turn/start", { threadId, input:[text("test retry")], context:{ sections:{} } });
    await waitFor(() => events, list => list.filter(e => e.method === "retry/started").length === count, "retry to start");
    const state = (await call("ui/subscribe")).threads.find(t=>t.threadId === threadId);
    expect(state.retry).toMatchObject({ attempt:1, delayMs:1000 });
    expect(JSON.stringify(state.retry)).not.toContain("untrusted fixture error");
    expect((await view()).retry).toEqual(state.retry);
    // A running turn, retrying included, reports its live usage.
    expect(await call("ui/thread/usage", { threadId })).toMatchObject({ composition: expect.any(Object) });
  };
  try {
    await core.start();
    await call("host/runtime/configure", {
      dispatch:{ hub:{cwd:root,model}, leadModel:model,workerModel:model,projects:[] },
      providers:[{id:model.provider, api:"openai-completions", baseUrl:server.url.toString(), token:"fixture", headers:{},
        models:[{ id:model.id,name:"Demo",contextWindow:16000,maxTokens:1024,input:["text"],cost:{},thinkingLevelMap:{} }] }],
    });
    await call("ui/thread/start",{ threadId, role:"chat", cwd:root });
    await view();
    await start(1);
    expect((await waitFor(view, t=>t.status === "done", "retry success")).retry).toBeNull();
    await start(2);
    await call("ui/turn/abort", {threadId});
    expect((await waitFor(view, t=>t.status === "aborted", "retry abort")).retry).toBeNull();
    expect(requests).toBe(3);
  } finally {
    await core.stop();
    server.stop(true);
    await rm(root,{ recursive:true,force:true });
  }
}, 15000);

test.skipIf(!agent)("image-only hub turns keep their original input through approval, restart and editing", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "filo-image-edit-")));
  const project = join(root, "project");
  await mkdir(project);
  const requests = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const { messages } = await request.json();
    requests.push(messages);
    const last = messages.at(-1);
    if (last.role !== "user" || requests.length > 1) return response({ content: "Received." });
    const id = messageText(last).match(/filo-user:[0-9a-f]{24}/)?.[0];
    const args = { project: "project", requirement: "Review the image", userMessageIds: [id] };
    return response({ tool_calls: [{ index: 0, id: "image-proposal", type: "function",
      function: { name: "propose_requirement", arguments: JSON.stringify(args) } }] });
  } });
  const model = { provider: "fixture", id: "model" };
  const config = {
    dispatch: { hub: { cwd: root, model }, leadModel: model, workerModel: model,
      projects: [{ id: "project", name: "Project", cwd: project }] },
    providers: [{ id: "fixture", api: "openai-completions", baseUrl: server.url.toString(), token: "loopback", headers: {},
      models: [{ id: "model", name: "Fixture", contextWindow: 16000, maxTokens: 1024,
        input: ["text"], cost: {}, thinkingLevelMap: {} }] }],
  };
  const options = { binary: agent, dataDir: join(root, "core"), sessionsDir: join(root, "sessions") };
  let core = new Core(options);
  const threadId = "hub";
  const call = (method, params = {}) => core.call(method, params);
  const open = () => call("ui/thread/open", { threadId });
  const photo = image("only.png");
  const saved = { ...photo, displayOnly: true };
  try {
    await core.start();
    await call("host/runtime/configure", config);
    await call("ui/thread/start", { threadId, role: "hub" });
    await call("ui/turn/start", { threadId, input: [photo], context: { sections: {} } });
    const snapshot = await waitFor(() => call("ui/subscribe"), view => view.requests.some(r => r.draft), "image proposal");
    const proposal = snapshot.requests.find(r => r.draft);
    expect(proposal.draft.files).toMatchObject([{ kind: "image", name: photo.name }]);
    expect(JSON.stringify(requests)).not.toContain(photo.data);
    expect(messageText(requests[0].at(-1))).toContain("附上图片。");
    await call("ui/requirement/dismiss", { requestId: proposal.id });
    const original = await waitFor(open, view => view.status === "done", "hub reply");
    const first = original.items.find(item => item.kind === "user");
    expect(first.input).toEqual([saved]);
    const caption = text("附上图片。");
    await call("ui/turn/start", { threadId, input: [caption, photo], context: { sections: {} } });
    await waitFor(open, view => view.status === "done", "explicit caption");
    await core.stop();
    core = new Core(options);
    await core.start();
    await call("host/runtime/configure", config);
    const items = (await open()).items.filter(item => item.kind === "user");
    expect(items.map(item => item.input)).toEqual([[saved], [caption, saved]]);
    const edit = await call("ui/thread/edit", { threadId, itemId: first.id, newThreadId: "edited" });
    expect(edit.draft).toEqual([saved]);
    const html = await call("host/session/export", { threadId, format: "html" });
    expect(html.content.split("data:image/png;base64," + photo.data)).toHaveLength(3);
    expect(html.content).not.toContain("filo-user:");
    const md = await call("host/session/export", { threadId, format: "markdown", locale: "zh-CN" });
    expect(md.content).toContain("## 用户\n\n（图片）");
    expect(md.content).not.toContain(photo.data);
  } finally {
    await core.stop();
    server.stop(true);
    await rm(root, { recursive: true, force: true });
  }
}, 20_000);

test.skipIf(!agent)("clearing a running hub returns unsent attachments once, without hidden context or automatic replay", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "filo-queue-draft-")));
  const requests = [];
  const hold = Promise.withResolvers();
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    requests.push(await request.json());
    if (requests.length === 1) await hold.promise;
    return response({ content: "Received." });
  } });
  const model = { provider: "fixture", id: "model" };
  const core = new Core({ binary: agent, dataDir: join(root, "core"), sessionsDir: join(root, "sessions") });
  const call = (method, params = {}) => core.call(method, params);
  const threadId = "queue-hub";
  const view = () => call("ui/thread/open", { threadId });
  const send = (input, behavior) => call("ui/turn/start", { threadId, behavior, input, context: { sections: {} } });
  try {
    const folder = join(root, "demo");
    await mkdir(folder);
    const path = join(folder, "sample file.md");
    await writeFile(path, "Example");
    await core.start();
    await call("host/runtime/configure", {
      dispatch: { hub: { cwd: root, model }, leadModel: model, workerModel: model,
        projects: [{ id: "demo", name: "Demo", cwd: folder }] },
      providers: [{ id: "fixture", api: "openai-completions", baseUrl: server.url.toString(), token: "loopback", headers: {},
        models: [{ id: "model", name: "Fixture", contextWindow: 16000, maxTokens: 1024,
          input: ["text"], cost: {}, thinkingLevelMap: {} }] }],
    });
    await call("ui/thread/start", { threadId, role: "hub", name: "Queue" });
    const first = await send([text("Wait for the next input")]);
    await waitFor(() => requests, list => list.length === 1, "pending stream");
    const later = [text('/mcp:sample\nLater\n\n@"' + path + '"')];
    const now = [text("/skill:check\nNow"), image("sample.png")];
    expect((await send(later, "followUp")).turnId).toBe(first.turnId);
    expect((await send(now, "steer")).turnId).toBe(first.turnId);
    const cleared = await call("ui/queue/clear", { threadId });
    expect(cleared).toEqual({
      steering: [{ input: [now[0], { ...now[1], displayOnly: true }] }], followUp: [{ input: later }],
    });
    expect(await call("ui/queue/clear", { threadId })).toEqual({ steering: [], followUp: [] });
    await call("ui/turn/abort", { threadId });
    hold.resolve();
    const stopped = await waitFor(view, snapshot => snapshot.status === "aborted", "aborted turn");
    expect(stopped.items.filter(item => item.kind === "user").map(item => item.input))
      .toEqual([[text("Wait for the next input")]]);
    expect(requests).toHaveLength(1);
    await send([text("Manually resume")]);
    await waitFor(view, snapshot => snapshot.status === "done", "manual continuation");
    expect(requests).toHaveLength(2);
    expect(JSON.stringify(requests[1].messages)).not.toContain("sample file.md");
    expect(JSON.stringify(requests[1].messages)).not.toContain("/skill:check");
  } finally {
    hold.resolve();
    await core.stop();
    server.stop(true);
    await rm(root, { recursive: true, force: true });
  }
}, 15_000);

test.skipIf(!agent)("ordinary project messages default to steering in the active turn", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "filo-default-steer-")));
  const requests = [];
  const hold = Promise.withResolvers();
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    requests.push(await request.json());
    if (requests.length === 1) {
      await hold.promise;
      return response({ tool_calls: [{ index: 0, id: "list", type: "function",
        function: { name: "ls", arguments: "{}" } }] });
    }
    return response({ content: "Received." });
  } });
  const model = { provider: "fixture", id: "model" };
  const core = new Core({ binary: agent, dataDir: join(root, "core"), sessionsDir: join(root, "sessions") });
  const threadId = "project";
  const send = value => core.call("ui/turn/start", { threadId, input: [text(value)], context: { sections: {} } });
  const view = () => core.call("ui/thread/open", { threadId });
  try {
    await core.start();
    await core.call("host/runtime/configure", {
      dispatch: { hub: { cwd: root, model }, leadModel: model, workerModel: model,
        projects: [{ id: "demo", name: "Demo", cwd: root, enabled: true }] },
      providers: [{ id: "fixture", api: "openai-completions", baseUrl: server.url.toString(), token: "loopback", headers: {},
        models: [{ id: "model", name: "Fixture", contextWindow: 16000, maxTokens: 1024,
          input: ["text"], cost: {}, thinkingLevelMap: {} }] }],
    });
    await core.call("ui/thread/start", { threadId, role: "act", projectId: "demo" });
    const first = await send("List files");
    await waitFor(() => requests, list => list.length === 1, "pending stream");
    for (const message of ["Focus on tests", "Keep it short"]) {
      expect((await send(message)).turnId).toBe(first.turnId);
    }
    expect((await view()).queue).toEqual({
      steering: [{ input: [text("Focus on tests")] }, { input: [text("Keep it short")] }], followUp: [],
    });
    expect(requests).toHaveLength(1);
    hold.resolve();
    await waitFor(view, snapshot => snapshot.status === "done", "steered turn to finish");
    expect(requests.slice(1).map(body => messageText(body.messages.at(-1)))).toEqual(["Focus on tests", "Keep it short"]);
    expect(requests[1].messages.at(-2).role).toBe("tool");
  } finally {
    hold.resolve();
    await core.stop();
    server.stop(true);
    await rm(root, { recursive: true, force: true });
  }
}, 15000);

test.skipIf(!agent)("a hub answers without a project, sees what is attached, and acts on an answer in place", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "filo-hub-chat-")));
  const project = join(root, "project");
  await mkdir(project);
  const requests = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const { messages } = await request.json();
    requests.push(messages);
    const last = messages.at(-1), content = messageText(last) ?? "";
    if (last.role === "tool" || !/^(实现我选中的这条回答。|Ship it)/.test(content)) return response({ content: "Two columns read best." });
    return response({ tool_calls: [{ index: 0, id: "proposal-" + requests.length, type: "function", function: { name: "propose_requirement",
      arguments: JSON.stringify({ project: "project", requirement: "Use two columns", confidence: "high",
        userMessageIds: [content.match(/filo-user:[0-9a-f]{24}/)?.[0]] }) } }] });
  } });
  const model = { provider: "fixture", id: "model" };
  const configure = (projects, input = ["text", "image"]) => core.call("host/runtime/configure", {
    dispatch: { hub: { cwd: root, model }, leadModel: model, workerModel: model, hubDispatch: "auto", approvalMode: "full", projects },
    providers: [{ id: "fixture", api: "openai-completions", baseUrl: server.url.toString(), token: "loopback", headers: {},
      models: [{ id: "model", name: "Fixture", contextWindow: 64000, maxTokens: 1024, input, cost: {}, thinkingLevelMap: {} }] }],
  });
  const core = new Core({ binary: agent, dataDir: join(root, "core"), sessionsDir: join(root, "sessions") });
  const threadId = "hub", call = (method, params = {}) => core.call(method, params);
  const settled = () => waitFor(() => call("ui/thread/open", { threadId }), view => view.status === "done", "the hub");
  const send = input => call("ui/turn/start", { threadId, input, context: { sections: {} } });
  const asked = () => requests.at(-1).findLast(message => message.role === "user");
  const cards = async () => (await call("ui/subscribe")).requests.filter(request => request.draft);
  try {
    await core.start();
    await configure([]);
    await call("ui/thread/start", { threadId, role: "hub" });
    const notes = join(root, "notes.md"), long = join(root, "long.txt"), binary = join(root, "data.bin");
    await Promise.all([writeFile(notes, "The table has nine columns."), writeFile(long, "字".repeat(20_000)), writeFile(binary, Buffer.from([1, 0, 2]))]);
    const photo = image("table.png");
    await send([text(`How should this table look?\n\n@${notes}\n@${binary}\n@${long}`), photo]);
    const first = await settled();
    expect(asked().content).toContainEqual({ type: "image_url", image_url: { url: `data:image/png;base64,${photo.data}` } });
    expect(messageText(asked())).toContain("The table has nine columns.");
    expect(messageText(asked())).toContain("只附了开头");
    expect(messageText(asked())).not.toContain("\ufffd");
    expect(JSON.stringify(requests.at(-1))).toContain("只能对话");
    // What was read for the model is not part of what the user said.
    expect(first.items.find(item => item.kind === "user").input[0].text).not.toContain("nine columns");

    // A model that reads no images keeps them for display only.
    await configure([{ id: "project", name: "Project", cwd: project }], ["text"]);
    await send([text("And this one?"), image("other.png")]);
    const second = await settled();
    expect(second.items.findLast(item => item.kind === "user").input[1].displayOnly).toBe(true);
    expect(second.items.findLast(item => item.kind === "assistant").stopReason).not.toBe("error");

    // 动手 asks for the card here, and it waits although requirements go out on their own.
    const answer = second.items.findLast(item => item.kind === "assistant");
    await call("ui/thread/handoff", { threadId, itemId: answer.id });
    const [card] = await waitFor(cards, found => found.length, "the card");
    expect(card.draft).toMatchObject({ hubThreadId: threadId, requirement: "Use two columns" });
    expect(messageText(asked())).toContain("选中实现的回答：\nTwo columns read best.");
    await call("ui/requirement/dismiss", { requestId: card.id });
    await settled();
    // The next thing the user says is an ordinary request again.
    await send([text("Ship it")]);
    await waitFor(() => call("ui/subscribe"), state => state.requirements.length === 1, "the automatic dispatch");
    expect(await cards()).toEqual([]);
  } finally {
    await core.stop();
    server.stop(true);
    await rm(root, { recursive: true, force: true });
  }
}, 20_000);
