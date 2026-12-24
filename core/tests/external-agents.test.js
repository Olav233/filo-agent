import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { modelName } from "../claude-agent.js";
import { AGENTS, versionIn } from "../external-agent.js";
import { AgentRouter, ALL_AGENTS, createExternalAgents } from "../external-agents.js";
import { readLines } from "../rpc.js";
import { nearestLevel } from "../thinking-levels.js";
import { namedModel } from "../worker-models.js";

const KINDS = { "kimi-cli": "acp", "claude-cli": "claude", "pi-cli": "pi" };
const BIG = { "kimi-cli": "big", "claude-cli": "big", "pi-cli": "p/a/big" };
const each = Object.keys(KINDS);

async function waitFor(pick, what = "event") {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const value = await pick();
    if (value) return value;
    await Bun.sleep(8);
  }
  throw Error("Timed out waiting for " + what);
}

async function open(id, { answer = () => "allow", external = { readOnly: false, approval: "ask" }, env } = {}, run) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "filo-agents-"))), cwd = join(root, "project"), events = [], asked = [], log = join(root, "log");
  await mkdir(cwd);
  const handlers = { onEvent: event => events.push(event), onRequest: (request, reply) => {
    asked.push(request.params);
    const decision = answer(request.params);
    if (decision) reply.send({ result: { decision } });
  } };
  const launch = { binary: process.execPath, args: [join(import.meta.dir, "fake-agents.js"), KINDS[id] ?? "acp"], env: { FAKE_LOG: log, ...env } };
  const agent = createExternalAgents(root, handlers, { [id]: { launch, trash: join(root, "trash") } }).find(entry => entry.id === id);
  const turn = async text => {
    const from = events.length;
    await agent.call("turn/start", { threadId: "t", input: [{ type: "text", text }], context: { sections: { a: "rules" } } });
    return waitFor(() => events.slice(from).find(event => event.method === "turn/settled")?.params, "the turn to end");
  };
  const logged = async () => (await readFile(log, "utf8")).trim().split("\n").map(line => JSON.parse(line));
  try {
    const { sessionRef } = await agent.call("thread/start", { threadId: "t", cwd, model: { provider: id, id: BIG[id] ?? "big" }, external });
    await run({ agent, events, asked, turn, cwd, root, sessionRef, logged });
  } finally {
    await agent.stop();
    await rm(root, { recursive: true, force: true });
  }
}

test.each(each)("%s asks before each change, reports its work and keeps a record", async id => {
  await open(id, {}, async ({ agent, events, asked, turn, cwd, sessionRef }) => {
    expect(await turn("run make\nedit a.txt\nsay done")).toMatchObject({ status: "done" });
    expect(asked.map(({ kind, tool, paths, input }) => [kind, tool, paths ?? input.command])).toEqual([
      ["project", agent.command, [cwd]], ["exec", "bash", "make"], ["write", "write", [join(cwd, "a.txt")]]]);
    const done = events.filter(event => event.method === "tool/completed").map(event => event.params);
    expect(done.map(({ tool, isError, fileChange }) => ({ tool, isError, fileChange }))).toEqual([
      { tool: "bash", isError: false, fileChange: undefined },
      { tool: "write", isError: false, fileChange: { path: join(cwd, "a.txt"), add: 2, del: 0 } }]);
    // Its new file is shown line by line, although it came as plain text.
    expect(done[1].result.details.patch).toBe("@@\n+one\n+two");
    expect(events.filter(event => event.method === "tool/started")).toHaveLength(2);
    await agent.call("thread/close", { threadId: "t" });
    const saved = await agent.call("thread/read", { sessionRef });
    expect(saved.items.map(item => item.kind)).toEqual(["user", "toolCall", "toolCall", "assistant"]);
    expect(saved.items.at(-1)).toMatchObject({ text: "done", stopReason: "stop" });
    expect(saved.stats.usage).toMatchObject({ input: 6, cacheRead: 4, output: 2, totalTokens: 12 });
  });
});

test.each(each)("%s changes nothing that was refused, and reading takes no project", async id => {
  await open(id, { answer: ({ kind }) => kind === "project" ? "allow" : "deny" }, async ({ events, turn, cwd }) => {
    expect(await turn("edit a.txt\nrun make\nsay so")).toMatchObject({ status: "done" });
    const refused = events.filter(event => event.method === "tool/completed").map(event => event.params);
    expect(refused).toHaveLength(2);
    for (const call of refused) expect(call).toMatchObject({ isError: true, result: { details: { declined: true } } });
    expect(await readdir(cwd)).toEqual([]);
  });
  await open(id, { external: { readOnly: true, approval: "plan" } }, async ({ asked, turn }) => {
    expect(await turn("say read")).toMatchObject({ status: "done" });
    expect(asked).toEqual([]);
  });
});

test.each(each)("%s can be stopped, and only untouched work moves to another model", async id => {
  await open(id, { answer: ({ kind }) => kind === "project" && "allow" }, async ({ agent, events, asked, turn, cwd }) => {
    const stopped = turn("edit a.txt");
    await waitFor(() => asked.length === 2, "the approval");
    await agent.call("turn/abort", { threadId: "t" });
    expect(await stopped).toMatchObject({ status: "aborted" });
    expect(events.filter(event => event.method === "$/cancelRequest")).toHaveLength(1);
    expect(await readdir(cwd)).toEqual([]);
  });
  await open(id, {}, async ({ agent, turn, sessionRef }) => {
    const { status, modelError } = await turn("fail over limit");
    expect([status, modelError.unavailable, modelError.message.includes("over limit")]).toEqual(["failed", true, true]);
    await agent.call("thread/close", { threadId: "t" });
    // Whoever opens it later still sees why it ended.
    expect((await agent.call("thread/read", { sessionRef })).items.at(-1)).toMatchObject({ kind: "assistant", stopReason: "error", errorMessage: modelError.message });
  });
  await open(id, {}, async ({ turn }) => {
    expect(await turn("edit a.txt\ncrash")).toMatchObject({ status: "failed", modelError: { unavailable: false } });
    // A new process would not know what was said before.
    expect(await turn("say again")).toMatchObject({ status: "failed", error: expect.stringContaining("中断") });
  });
});

test("their models, and why there are none", async () => {
  const names = { "kimi-cli": ["Kimi Code · Small", "Kimi Code · Big"], "claude-cli": ["Claude Code · Opus 5.5", "Claude Code · Sonnet 4.6"], "pi-cli": ["pi · Big (p)", "pi · Big (q)"] };
  for (const id of each) {
    await open(id, {}, async ({ agent }) => {
      expect(await agent.models({ known: true })).toEqual([]);
      const models = await agent.models();
      expect(models.map(model => model.name)).toEqual(names[id]);
      expect(models.every(model => model.external && model.provider === id)).toBe(true);
      expect(models.filter(model => model.isDefault)).toHaveLength(1);
      expect(await agent.state()).toEqual({ id, status: "ready", models: 2 });
    });
    await open(id, { env: { FAKE_SIGNED_OUT: "1" } }, async ({ agent }) => {
      expect(await agent.state()).toEqual({ id, status: id === "pi-cli" ? "empty" : "signed-out", models: 0 });
    });
  }
  await open("pi-cli", { env: { FAKE_CRASHES: "1" } }, async ({ agent }) => {
    expect(await agent.state()).toEqual({ id: "pi-cli", status: "failed", models: 0, detail: "pi 意外退出。" });
  });
  expect(["codex-cli 0.180.0\n", "omp/19.8.11", "2.1.283 (Claude Code)", "1.0.0-beta.2", "help", ""].map(versionIn)).toEqual(["0.180.0", "19.8.11", "2.1.283", "1.0.0-beta.2", undefined, undefined]);
  expect(modelName("claude-opus-5-5-20260101[1m]", "x")).toBe("Opus 5.5 (1M)");
  expect(modelName("claude-sonnet-4-20250514", "x")).toBe("Sonnet 4");
  expect(modelName("gateway/model", "My model")).toBe("My model");
});

test("each model offers the thinking levels its own program names", async () => {
  const levels = async (id, picked) => {
    let result;
    await open(id, {}, async ({ agent, logged }) => {
      result = Object.fromEntries((await agent.models()).map(model => [model.id, model.thinkingLevels]));
      if (picked) expect((await logged()).filter(entry => entry.set).map(entry => entry.set)).toEqual(picked);
    });
    return result;
  };
  for (const id of ["opencode-cli", "omp-cli", "qwen-cli"]) expect(await levels(id, [["model", "big"]])).toEqual({ small: [], big: ["low", "high", "max"] });
  // Whether a pick would stay in its settings is not known, so nothing is picked.
  expect(await levels("minimax-cli")).toEqual({ small: [], big: [] });
  expect(await levels("pi-cli")).toEqual({ "p/a/big": ["minimal", "low", "high", "max"], "q/small": [] });
});

test("a level that is not on offer becomes the nearest one", () => {
  const near = (wanted, ...offered) => nearestLevel({ thinkingLevels: offered }, wanted);
  expect(near("medium", "off", "low", "high", "max")).toBe("high");
  expect(near("max", "off", "low", "high")).toBe("high");
  expect(near("low", "low", "high")).toBe("low");
  expect(near("high")).toBe("off");
  expect(near(undefined, "off", "low")).toBe("off");
  // Without "off" the model always thinks. Another agent's model then keeps its own default.
  for (const wanted of ["off", undefined]) {
    expect(near(wanted, "low", "high", "max")).toBe("high");
    expect(near(wanted, "low", "medium", "high")).toBe("medium");
    expect(near(wanted, "low")).toBe("low");
    expect(nearestLevel({ external: true, thinkingLevels: ["low", "high"] }, wanted)).toBe("off");
  }
});

test("each program is started so that it asks, whatever the user allows it elsewhere", async () => {
  const started = async (id, env) => {
    let result;
    await open(id, { env }, async ({ turn, logged }) => { const end = await turn("say hi"); result = { end, log: await logged() }; });
    return result;
  };
  const kimi = await started("kimi-cli");
  expect(kimi.log.filter(entry => entry.set).map(entry => entry.set)).toEqual([["mode", "default"], ["model", "big"]]);
  expect((await started("kimi-cli", { FAKE_NO_ASKING: "1" })).end).toMatchObject({ status: "failed", modelError: { unavailable: true, message: expect.stringContaining("逐次询问") } });
  const claude = (await started("claude-cli")).log[0].args;
  expect(claude[claude.indexOf("--permission-mode") + 1]).toBe("default");
  expect(JSON.parse(claude[claude.indexOf("--settings") + 1]).permissions.ask).toEqual(expect.arrayContaining(["Bash", "Edit", "Write", "mcp__*"]));
  expect((await started("pi-cli")).log[0].args).toContain("-e");
  expect((await started("omp-cli")).log[0].args.join(" ")).toContain("--approval-mode always-ask --config");
  expect((await started("opencode-cli")).log[0].permission).toMatchObject({ "*": "ask", task: "deny" });
});

test("Qoder and WorkBuddy Code are made to ask by a hook, and stopped if they still do not", async () => {
  for (const id of ["qodercn-cli", "qoder-cli", "codebuddy-cli"]) {
    await open(id, { env: { FAKE_BLANK: "1" } }, async ({ turn, logged, events }) => {
      expect(await turn("run make\nedit a.txt")).toMatchObject({ status: "done" });
      expect(events.filter(event => event.method === "tool/started").map(event => event.params.tool)).toEqual(["bash", "write"]);
      const log = await logged(), { args } = log[0], after = name => args[args.indexOf(name) + 1];
      expect(log.filter(entry => entry.set).map(entry => entry.set)).toEqual([["mode", "default"], ["model", "big"]]);
      expect(after("--permission-mode")).toBe("default");
      expect(after("--tools").split(",")).not.toContain("Agent");
      const settings = JSON.parse(after("--settings")), [{ matcher, hooks: [{ command }] }] = settings.hooks.PreToolUse;
      expect(settings.disableAllHooks).toBe(false);
      expect(["Bash", "Edit", "Write", "mcp__x__y", "Reader", "Read", "Grep"].map(name => new RegExp(matcher).test(name))).toEqual([true, true, true, true, true, false, false]);
      expect(JSON.parse(Bun.spawnSync(["sh", "-c", command]).stdout.toString()).hookSpecificOutput.permissionDecision).toBe("ask");
    });
    await open(id, { external: { readOnly: true, approval: "plan" } }, async ({ turn, logged }) => {
      await turn("say hi");
      const { args } = (await logged())[0];
      expect(args[args.indexOf("--tools") + 1]).toBe("Read,Glob,Grep");
    });
    await open(id, { env: { FAKE_UNASKED: "1" } }, async ({ turn, cwd }) => {
      expect(await turn("run make\nhang")).toMatchObject({ status: "failed", error: expect.stringContaining("没有先询问就执行了操作，已停止：make") });
      expect(await readdir(cwd)).toEqual([]);
    });
  }
  await open("codebuddy-cli", { env: { FAKE_SILENT_WHEN_REFUSED: "1" }, answer: ({ kind }) => kind === "project" ? "allow" : "deny" }, async ({ turn, events }) => {
    expect(await turn("run make")).toMatchObject({ status: "failed", error: expect.stringContaining("没有获准") });
    expect(events.filter(event => event.method === "tool/completed").map(event => event.params.isError)).toEqual([true]);
  });
  await open("codebuddy-cli", { env: { FAKE_EFFORTS: "1" } }, async ({ agent, logged }) => {
    expect((await agent.models()).map(model => [model.id, model.thinkingLevels])).toEqual([["small", ["low", "high"]], ["big", []]]);
    expect((await logged()).filter(entry => entry.set)).toEqual([]);
  });
});

test("a one-time yes is all an agent gets, and one that stops at a no is not reported as done", async () => {
  await open("kimi-cli", {}, async ({ turn, logged }) => {
    await turn("run make");
    expect((await logged()).find(entry => entry.chosen).chosen).toEqual({ outcome: "selected", optionId: "once" });
  });
  await open("kimi-cli", { env: { FAKE_STOPS_WHEN_REFUSED: "1" }, answer: ({ kind }) => kind === "project" ? "allow" : "deny" }, async ({ turn }) => {
    expect(await turn("run make\nsay never")).toMatchObject({ status: "failed", error: "Kimi Code 有一步操作没有获准，停了下来。" });
  });
});

test("the router waits only for the agent that matters", async () => {
  const asked = [], other = id => ({ id, owns: ref => ref?.startsWith(id + ":"), has: () => false,
    models: async ({ known }) => { asked.push([id, known]); return known ? [] : [{ provider: id, id: "m" }]; },
    state: async () => ({ id, status: "ready", models: 1 }), call: async method => [id, method] });
  const router = new AgentRouter({ call: async (method, params) => method === "model/list" ? [{ provider: "own", id: "m" }] : ["own", method, params] }, [other("a"), other("b")]);
  expect((await router.call("model/list", { wait: false })).map(model => model.provider)).toEqual(["own"]);
  expect((await router.call("model/list", { wait: ["b"] })).map(model => model.provider)).toEqual(["own", "b"]);
  expect(asked).toEqual([["a", true], ["b", true], ["a", true], ["b", false]]);
  expect((await router.call("model/list")).map(model => model.provider)).toEqual(["own", "a", "b"]);
  expect((await router.call("agent/list")).map(entry => entry.id)).toEqual(["a", "b"]);
  expect((await router.call("agent/list", { id: "b", refresh: true })).map(entry => entry.id)).toEqual(["b"]);
  expect(await router.call("thread/start", { model: { provider: "b", id: "m" } })).toEqual(["b", "thread/start"]);
  expect(await router.call("thread/start", { model: { provider: "own", id: "m" }, external: {} })).toEqual(["own", "thread/start", { model: { provider: "own", id: "m" } }]);
  expect(await router.call("thread/read", { sessionRef: "a:1" })).toEqual(["a", "thread/read"]);
  expect(Object.keys(ALL_AGENTS)).toEqual(AGENTS.map(agent => agent.id));
});

test("naming an agent picks it, and a model name prefers Filo's own source", () => {
  const catalog = [{ provider: "own", id: "gpt-6", name: "GPT-6" },
    ...["claude-cli", "omp-cli", "minimax-cli"].map(provider => ({ provider, id: "gpt-6", name: AGENTS.find(agent => agent.id === provider).name + " · GPT-6", external: true, isDefault: true }))];
  const pick = name => namedModel(name, [`这个让 ${name} 做`], catalog, "own").provider;
  expect([pick("Claude Code"), pick("oh my pi"), pick("mcode"), pick("GPT-6")]).toEqual(["claude-cli", "omp-cli", "minimax-cli", "own"]);
  expect(() => namedModel("OpenCode", ["让 OpenCode 做"], catalog, "own")).toThrow("OpenCode 当前不可用");
});

test("a line of JSON may hold any character", async () => {
  const stream = new PassThrough(), lines = [];
  const closed = new Promise(done => readLines(stream, line => lines.push(line), done));
  const text = JSON.stringify({ a: "x\u2028y\u2029中" }) + "\n", bytes = Buffer.from(text + text);
  for (let at = 0; at < bytes.length; at += 5) stream.write(bytes.subarray(at, at + 5));
  stream.end();
  await closed;
  expect(lines.map(line => JSON.parse(line).a)).toEqual(["x\u2028y\u2029中", "x\u2028y\u2029中"]);
});
