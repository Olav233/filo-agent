import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CODEX, CodexAgent, shellCommand } from "../codex-agent.js";
import { Core } from "../core.js";
import { createFileLocks } from "../file-locks.js";
import { Permissions } from "../permissions.js";
import { namedModel } from "../worker-models.js";

const fake = env => ({ binary: process.execPath, args: [join(import.meta.dir, "fake-codex.js")], env });
const model = { provider: CODEX, id: "gpt-test" };

async function waitFor(pick, what = "event") {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const value = await pick();
    if (value) return value;
    await Bun.sleep(8);
  }
  throw Error("Timed out waiting for " + what);
}

async function codex({ answer = () => "allow", external = { readOnly: false, approval: "ask" }, env }, run) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "filo-codex-")));
  const cwd = join(root, "project"), events = [], asked = [];
  await mkdir(cwd);
  const agent = new CodexAgent({ dir: join(root, "codex"), trash: join(root, "trash"), launch: fake(env), handlers: {
    onEvent: event => events.push(event),
    onRequest: (request, reply) => {
      asked.push(request.params);
      const decision = answer(request.params);
      if (decision) reply.send({ result: { decision } });
    },
  } });
  const turn = async text => {
    const from = events.length;
    await agent.call("turn/start", { threadId: "t", input: [{ type: "text", text }] });
    return waitFor(() => events.slice(from).find(event => event.method === "turn/settled")?.params, "the turn to end");
  };
  try {
    const opened = await agent.call("thread/start", { threadId: "t", cwd, model, external });
    await run({ agent, events, asked, turn, cwd, root, sessionRef: opened.sessionRef });
  } finally {
    await agent.stop();
    await rm(root, { recursive: true, force: true });
  }
}

test("the shell around a command is taken off only when that is exact", () => {
  expect(shellCommand("/bin/zsh -lc 'git status'")).toBe("git status");
  expect(shellCommand("/bin/bash -lc ls")).toBe("ls");
  expect(shellCommand(`/bin/zsh -lc 'echo '\\''a b'\\'''`)).toBe("echo 'a b'");
  // Not one plain word: the rules must see all of it.
  for (const line of ["/bin/zsh -lc ls; rm x", '/bin/zsh -lc "echo $(rm x)"', "/bin/zsh -lc 'a' && rm x", "git status"]) {
    expect(shellCommand(line)).toBe(line);
  }
});

test("Codex work is reported as tool calls, asks first, and is kept as a record", async () => {
  await codex({}, async ({ agent, events, asked, turn, cwd, root, sessionRef }) => {
    expect(await agent.models({ known: true })).toEqual([]); // not asked yet, and nobody waits for it
    expect((await agent.models()).map(({ id, name, external, thinkingLevels }) => ({ id, name, external, thinkingLevels })))
      .toEqual([{ id: "gpt-test", name: "Codex · GPT-Test", external: true, thinkingLevels: ["low"] }]);
    expect(await turn("run ls\nedit a.txt\nsay done")).toMatchObject({ status: "done" });
    expect(asked.map(({ kind, tool, paths, input }) => [kind, tool, paths ?? input.command])).toEqual([
      ["project", "codex", [cwd]], ["exec", "bash", "ls"], ["write", "edit", [join(cwd, "a.txt")]]]);
    expect(asked.some(request => request.outside)).toBe(false);
    const done = events.filter(event => event.method === "tool/completed").map(event => event.params);
    expect(done.map(({ tool, isError, fileChange }) => ({ tool, isError, fileChange }))).toEqual([
      { tool: "bash", isError: false, fileChange: undefined },
      { tool: "write", isError: false, fileChange: { path: join(cwd, "a.txt"), add: 2, del: 0 } }]);
    await agent.call("thread/close", { threadId: "t" });

    const saved = await agent.call("thread/read", { sessionRef });
    expect(saved.items.map(item => item.kind)).toEqual(["user", "toolCall", "toolCall", "assistant"]);
    // The interface shows how long a round took from these.
    expect(saved.items[0].timestamp).toBeGreaterThan(0);
    expect(saved.items[3].timestamp).toBeGreaterThanOrEqual(saved.items[0].timestamp);
    expect(saved.stats.usage).toMatchObject({ input: 6, cacheRead: 4, output: 2, totalTokens: 12 });
    expect((await agent.list({ cwd })).map(row => row.sessionRef)).toEqual([sessionRef]);
    const [file] = await readdir(join(root, "codex"));
    expect((await stat(join(root, "codex", file))).mode & 0o777).toBe(0o600);
    await agent.call("thread/delete", { sessionRef });
    expect(await readdir(join(root, "trash"))).toHaveLength(1);
    await expect(agent.call("thread/read", { sessionRef })).rejects.toThrow("找不到");
    await expect(agent.call("thread/read", { sessionRef: CODEX + ":../../x" })).rejects.toThrow("Invalid");
  });
});

test("a refused change is not made, and reading asks for nothing", async () => {
  await codex({ answer: ({ kind }) => kind === "write" ? "deny" : "allow" }, async ({ events, turn, cwd }) => {
    expect(await turn("edit a.txt")).toMatchObject({ status: "done" });
    expect(events.find(event => event.method === "tool/completed").params).toMatchObject({ isError: true });
    expect(await readdir(cwd)).toEqual([]);
  });
  await codex({ answer: ({ kind }) => kind === "exec" ? "deny" : "allow" }, async ({ events, turn }) => {
    await turn("run ls");
    // The interface must not say that it ran.
    expect(events.find(event => event.method === "tool/completed").params).toMatchObject({ isError: true, result: { details: { declined: true } } });
  });
  await codex({ external: { readOnly: true, approval: "plan" } }, async ({ asked, turn }) => {
    expect(await turn("run ls")).toMatchObject({ status: "done" });
    expect(asked).toEqual([]);
  });
});

test("in full access what Codex asks for is to leave its sandbox", async () => {
  await codex({ external: { readOnly: false, approval: "full" } }, async ({ asked, turn }) => {
    await turn("edit a.txt\nrun make install");
    expect(asked.map(request => [request.kind, request.outside])).toEqual([["project", undefined], ["exec", true]]);
  });
  const permissions = new Permissions(), thread = { threadId: "t", cwd: "/p", approval: "full" };
  const exec = (command, outside) => permissions.evaluate(thread, { tool: "bash", kind: "exec", input: { command }, outside }).decision;
  expect([exec("make install", true), exec("ls", true), exec("make install", false)]).toEqual(["ask", "allow", "allow"]);
});

test("stopping withdraws an open approval, and only untouched work moves to another model", async () => {
  await codex({ answer: ({ kind }) => kind === "project" && "allow" }, async ({ agent, events, asked, turn }) => {
    const stopped = turn("run make");
    await waitFor(() => asked.length === 2, "the approval");
    await agent.call("turn/abort", { threadId: "t" });
    expect(await stopped).toMatchObject({ status: "aborted" });
    expect(events.filter(event => event.method === "$/cancelRequest")).toHaveLength(1);
  });
  await codex({}, async ({ turn }) => {
    expect(await turn("fail usageLimitExceeded")).toMatchObject({ status: "failed", modelError: { message: "Codex 的用量已用完。", unavailable: true } });
    expect(await turn("edit a.txt\nfail usageLimitExceeded")).toMatchObject({ status: "failed", modelError: { unavailable: false } });
  });
});

test("a signed-out Codex offers no models", async () => {
  await codex({ env: { FAKE_SIGNED_OUT: "1" } }, async ({ agent }) => { expect(await agent.models()).toEqual([]); });
});

test("a project lock keeps other requirements out of the folder and leaves the changed files held", async () => {
  const locks = createFileLocks(), A = { id: "a", title: "首页", since: 0 }, B = { id: "b", title: "登录", since: 0 };
  const settled = promise => Promise.race([promise, Bun.sleep(5).then(() => "waiting")]);
  await locks.acquire(B, "/p/b.js");
  const blocked = [];
  const project = locks.acquire(A, "/p", undefined, (holder, path) => blocked.push([holder.id, path]), "thread-a");
  expect(await settled(project)).toBe("waiting");
  expect(blocked).toEqual([["b", "/p/b.js"]]);
  locks.release("b");
  expect(await project).toEqual({ ok: true });
  const file = locks.acquire(B, "/p/x.js"), other = locks.acquire(B, "/p/deep/y.js");
  expect(await settled(file)).toBe("waiting");
  expect(await locks.acquire(B, "/p2/x.js")).toEqual({ ok: true }); // a neighbour, not inside
  expect(locks.read(B, "/p/x.js")).toEqual({ lockedBy: "需求 a「首页」" });
  // Two requirements that hold parts of each other's way are refused, not left waiting.
  expect(await locks.acquire(A, "/p2", undefined, undefined, "thread-a2")).toMatchObject({ ok: false });

  locks.releaseProject("thread-a", ["/p/x.js"]);
  expect(await other).toMatchObject({ ok: true });
  expect(await settled(file)).toBe("waiting");
  locks.release("a");
  expect(await file).toMatchObject({ ok: true });
});

test("naming Codex picks its listed model, and it keeps its own label", () => {
  const catalog = [{ provider: "a", id: "gpt-test", name: "GPT-Test" }, { ...model, name: "Codex · GPT-Test", isDefault: true },
    { provider: CODEX, id: "gpt-mini", name: "Codex · GPT-Mini" }];
  const listed = [{ model: { provider: CODEX, id: "gpt-mini" } }];
  expect(namedModel("Codex", ["这个让 Codex 做"], catalog, "a")).toEqual(model);
  expect(namedModel("Codex", ["这个让 Codex 做"], catalog, "a", [], listed)).toEqual({ provider: CODEX, id: "gpt-mini" });
  expect(() => namedModel("Codex", ["让 Codex 做"], catalog.slice(0, 1), "a")).toThrow("Codex 当前不可用");
});

const binary = process.env.FILO_TEST_AGENT;
// A lead on a local model hands one change to Codex.
async function delegated({ approval = "edits", env, task, fallback }, check) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "filo-codex-core-"))), cwd = join(root, "project");
  const seen = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const body = await request.json();
    seen.push(body);
    const calls = body.model === "lead" && body.messages.at(-1).role !== "tool";
    const delta = calls ? { tool_calls: [{ index: 0, id: "call-1", type: "function", function: { name: "run_worker",
      arguments: JSON.stringify({ kind: "modify", title: "改文件", task }) } }] } : { content: body.model === "lead" ? "汇总完成。" : "兜底完成。" };
    const frames = [{ choices: [{ index: 0, delta, finish_reason: null }] }, { choices: [{ index: 0, delta: {}, finish_reason: calls ? "tool_calls" : "stop" }] }];
    return new Response(frames.map(frame => "data: " + JSON.stringify(frame) + "\n\n").join("") + "data: [DONE]\n\n",
      { headers: { "Content-Type": "text/event-stream" } });
  } });
  const core = new Core({ binary, dataDir: join(root, "core"), sessionsDir: join(root, "sessions"), agents: { [CODEX]: { launch: fake(env), trash: join(root, "trash") } } });
  const local = id => ({ provider: "fixture", id });
  try {
    await mkdir(cwd);
    await core.start();
    await core.call("host/runtime/configure", {
      dispatch: { hub: { cwd: root, model: local("lead") }, leadModel: local("lead"), workerModel: local("worker"),
        projects: [{ id: "p", name: "Project", cwd }], workerLimit: 2, approvalMode: approval,
        modelPreferences: { workers: [{ model, tags: [] }], ...(fallback && { fallback: local("worker") }) } },
      providers: [{ id: "fixture", api: "openai-completions", baseUrl: server.url.href, token: "fixture", headers: {},
        models: ["lead", "worker"].map(id => ({ id, name: id, contextWindow: 64000, maxTokens: 4096, input: ["text"], cost: {}, thinkingLevelMap: {} })) }],
    });
    await core.call("ui/thread/start", { threadId: "lead", role: "act", projectId: "p", toolset: "team" });
    await core.call("ui/turn/start", { threadId: "lead", input: [{ type: "text", text: "改一下" }], context: { sections: {} } });
    const snapshot = () => core.call("ui/subscribe", {});
    const finished = () => waitFor(async () => {
      const state = await snapshot();
      return state.threads.find(thread => thread.threadId === "lead")?.status === "done" && state;
    }, "the lead to finish");
    await check({ core, cwd, seen, snapshot, finished });
  } finally {
    await core.stop();
    server.stop(true);
    await rm(root, { recursive: true, force: true });
  }
}

test.skipIf(!binary)("a lead hands work to Codex, and its command waits for the user", async () => {
  await delegated({ task: "edit a.txt\nrun make\nsay 改好了" }, async ({ core, cwd, seen, snapshot, finished }) => {
    const request = await waitFor(async () => (await snapshot()).requests.find(entry => entry.params?.tool === "bash"), "the approval card");
    expect(request.params.input.command).toBe("make");
    // Edits are allowed in this mode, so only the command is asked for.
    expect(await readFile(join(cwd, "a.txt"), "utf8")).toBe("one\ntwo\n");
    await core.call("ui/request/answer", { id: request.id, result: { decision: "allow" } });
    const state = await finished();
    const worker = state.threads.find(thread => thread.role === "worker");
    expect(worker).toMatchObject({ model, status: "done" });
    expect((await core.call("ui/thread/open", { threadId: worker.threadId })).items.map(item => item.kind))
      .toEqual(["user", "toolCall", "toolCall", "assistant"]);
    expect(JSON.stringify(seen.at(-1).messages.at(-1))).toContain("改好了");
    expect(seen.some(body => body.model === "worker")).toBe(false);
  });
}, 15000);

test.skipIf(!binary)("without Codex the fallback model does the work", async () => {
  for (const [env, threads] of [[{ FAKE_SIGNED_OUT: "1" }, 1], [undefined, 2]]) {
    await delegated({ env, task: "fail usageLimitExceeded", fallback: true }, async ({ seen, finished }) => {
      const state = await finished();
      expect(state.threads.filter(thread => thread.role === "worker")).toHaveLength(threads);
      expect(JSON.stringify(seen.at(-1).messages.at(-1))).toContain("兜底完成");
    });
  }
}, 15000);

test.skipIf(!binary)("Codex cannot run a conversation", async () => {
  await delegated({ task: "say x" }, async ({ core, finished }) => {
    await finished();
    await expect(core.call("ui/thread/start", { threadId: "chat", cwd: "/tmp", model })).rejects.toThrow("只能作为执行");
  });
}, 15000);
