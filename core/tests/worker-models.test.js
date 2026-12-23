import { expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Core } from "../core.js";
import { delegationRule, listedModels, modelNames, namedModel, offeredModels, pickedModel, planReminder, workerModels } from "../worker-models.js";

const agent = process.env.FILO_TEST_AGENT;
const entry = (id, name = id, provider = "a") => ({ provider, id, name });
const catalog = [entry("claude-opus-5-6", "Claude Opus 5.6"), entry("claude-opus-5-5", "Claude Opus 5.5"),
  entry("claude-sonnet-5-6", "Claude Sonnet 5.6"), entry("gpt-5-mini", "GPT-5 mini"),
  entry("deepseek-v4-flash", "DeepSeek V4 Flash"), entry("deepseek-v4-flash", "DeepSeek V4 Flash", "b")];
const named = (name, said, provider) => namedModel(name, [].concat(said), catalog, provider);

test("a model counts only as the user named it", () => {
  expect(named("Opus 5.6", "这次后端用 Opus 5.6 做")).toEqual({ provider: "a", id: "claude-opus-5-6" });
  expect(named("opus-5-6", "后端用opus5.6")).toEqual({ provider: "a", id: "claude-opus-5-6" });
  expect(named("sonnet", ["先看看", "测试交给 Sonnet。"])).toEqual({ provider: "a", id: "claude-sonnet-5-6" });
  // The lead's own provider settles a model that two sources offer.
  expect(named("flash", "用 flash 写", "b")).toEqual({ provider: "b", id: "deepseek-v4-flash" });
  // Not named, or named with a version the lead dropped.
  expect(() => named("Opus 5.6", "后端认真做")).toThrow("用户在本轮原话里点名");
  expect(() => named("Opus", "后端用 Opus 5.7")).toThrow("完整模型名");
  expect(() => named("Opus 5", "后端用 Opus 5.6")).toThrow("完整模型名");
  // Named, but it is not one offered model.
  expect(() => named("Opus", "后端用 Opus 做")).toThrow("有多个模型符合「Opus」");
  expect(() => named("GPT-5", "用 GPT-5 写")).toThrow("没有找到模型「GPT-5」，请向用户确认。可选：GPT-5 mini。");
  expect(() => named("Opus 5.7", "用 Opus 5.7 写")).toThrow("Claude Opus 5.6、Claude Opus 5.5");
});

const list = [{ model: { provider: "a", id: "falcon-3" }, thinking: "high", tags: ["hard", "backend"], note: " 涉及数据库\n时优先 " },
  { model: { provider: "a", id: "flash" }, tags: ["routine"] }, { model: { provider: "b", id: "flash" }, tags: ["testing"] },
  { model: { provider: "a", id: "plain" } }];
const nameOf = modelNames([{ id: "a", models: [{ id: "falcon-3", name: "Falcon 3" }, { id: "flash", name: "Flash" }] }, { id: "b", models: [{ id: "flash", name: "Flash" }] }]);

test("the list names each model once and keeps the user's order", () => {
  const listed = workerModels(list, nameOf);
  expect(listed.map(entry => entry.name)).toEqual(["Falcon 3", "Flash", "Flash（2）", "plain"]);
  expect(listed[0]).toMatchObject({ thinking: "high", note: "涉及数据库 时优先" });
  expect(listed[0].tags.map(tag => tag.name)).toEqual(["后端", "难活"]);
  // A tag from a newer version is dropped, a broken entry is refused.
  expect(workerModels([{ ...list[1], tags: ["routine", "later"] }])[0].tags).toHaveLength(1);
  for (const broken of [{}, [{}], [list[0], list[0]], [{ ...list[0], tags: "hard" }]]) expect(() => workerModels(broken)).toThrow("Invalid worker models");

  const preferences = { workers: listed, projects: new Map([["own", { workers: [listed[1]] }], ["none", { workers: [] }], ["lead", { workers: null }]]) };
  expect(listedModels(preferences, "x")).toHaveLength(4);
  expect(offeredModels(preferences, "x").map(entry => entry.name)).toEqual(["Falcon 3", "Flash", "Flash（2）"]); // plain says nothing about itself
  expect(offeredModels(preferences, "own")).toEqual([listed[1]]);
  expect(offeredModels(preferences, "none")).toEqual([]);
  expect(offeredModels(preferences, "lead")).toHaveLength(3);
  expect(offeredModels(undefined, "x")).toEqual([]);
});

test("the lead is told one rule, and picks only from the list", () => {
  const offered = offeredModels({ workers: workerModels(list, nameOf), projects: new Map() });
  // One rule or the other, never both: together they told the lead to keep what it had to hand out.
  expect(delegationRule([])).toStartWith("简单任务自己做。");
  expect(delegationRule([])).toContain("勿仅因文件多");
  expect(delegationRule(offered)).toContain("\n- Falcon 3：后端（接口、数据和服务端逻辑）；难活（跨多个文件、要改结构，或原因不明的故障）；用户说明：涉及数据库 时优先\n- Flash：日常改动（");
  expect(delegationRule(offered)).toContain("选排在前面的");
  expect(delegationRule(offered)).not.toMatch(/plain|简单任务自己做|勿仅因/);
  expect(delegationRule(offered.slice(0, 1))).not.toContain("选排在前面的");

  expect(pickedModel(undefined, [])).toBeUndefined();
  expect(pickedModel("Other", offered)).toBeUndefined();
  expect(pickedModel(" falcon 3 ", offered)).toBe(offered[0]);
  expect(pickedModel("flash（2）", offered)).toBe(offered[2]);
  expect(pickedModel("Opus", offered)).toBeNull(); // only the user can have asked for it
  expect(() => pickedModel(undefined, offered)).toThrow("请用 model 说明派给哪个模型：Falcon 3、Flash、Flash（2） 或 other。");
  expect(() => namedModel("Opus 5.6", ["后端认真做"], catalog, "a", offered)).toThrow("model 只能填Falcon 3、Flash、Flash（2） 或 other，或用户在本轮原话里点名");
});

test("a published plan is answered with the steps no worker has yet", () => {
  const offered = offeredModels({ workers: workerModels(list, nameOf), projects: new Map() }), falcon = list[0].model;
  const steps = [{ title: "接口", model: "Falcon 3" }, { title: "核对接口", model: "FLASH", status: "pending" }, { title: "验收", model: "other" }];
  const remind = (steps, handed = []) => planReminder(steps, offered, handed);
  expect(remind(steps)).toBe("第 1 步（Falcon 3）、第 2 步（Flash）该由用户指定的模型来做，请用 run_worker 派出，用户要求你自己做的除外。");
  expect(remind(steps, [falcon])).toStartWith("第 2 步（Flash）该由");
  expect(remind([{ ...steps[0], status: "done" }, steps[2], { title: "看代码", status: "done" }], [falcon])).toBe("");
  // One model with two pieces of work: the first worker does not settle the second.
  const two = [steps[0], { title: "迁移数据", model: "Falcon 3" }];
  expect(remind(two, [falcon])).toStartWith("第 2 步（Falcon 3）该由");
  expect(remind([{ ...two[0], status: "done" }, two[1]], [falcon])).toStartWith("第 2 步（Falcon 3）该由");
  expect(remind([{ ...two[0], status: "done" }, two[1]], [falcon, falcon])).toBe("");
  expect(remind([steps[2], { title: "看代码" }, { title: "设计", model: "Opus 5.6" }])).toBe("第 2 步没有标明模型，请用 model 补上：Falcon 3、Flash、Flash（2） 或 other。");
  expect(planReminder([{ title: "看代码" }, steps[0]], [], [])).toBe("");
});

const text = message => typeof message?.content === "string" ? message.content : (message?.content ?? []).map(part => part.text ?? "").join("\n");
const stream = delta => new Response([{ choices: [{ index: 0, delta, finish_reason: null }] },
  { choices: [{ index: 0, delta: {}, finish_reason: delta.tool_calls ? "tool_calls" : "stop" }] }]
  .map(frame => "data: " + JSON.stringify(frame) + "\n\n").join("") + "data: [DONE]\n\n", { headers: { "Content-Type": "text/event-stream" } });

test.skipIf(!agent)("each piece of work runs on the model the lead picked or the user named", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "filo-worker-models-")));
  const model = id => ({ provider: "fixture", id });
  const ids = ["hub", "lead", "worker", "coder-2", "coder-3", "spare"];
  const calls = [], prompts = [], results = [];
  let plan = [], failing = null;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const body = await request.json(), last = body.messages.at(-1);
    if (/conversation title/.test(text(body.messages[0]))) return stream({ content: "Title" });
    if (body.model === "hub") {
      const user = text(last).match(/filo-user:[0-9a-f]{24}/)?.[0];
      return last.role === "tool" ? stream({ content: "Handed out." }) : stream({ tool_calls: [{ index: 0, id: "c", type: "function",
        function: { name: "propose_requirement", arguments: JSON.stringify({ project: "p", title: "Login", requirement: "Build it with coder-3",
          confidence: "high", userMessageIds: [user] }) } }] });
    }
    if (body.model !== "lead") {
      calls.push([body.model, body.reasoning_effort]);
      if (failing === body.model) return new Response(JSON.stringify({ error: { message: "bad request" } }), { status: 400 });
      return stream({ content: "Done." });
    }
    prompts.push(body.messages.filter(message => message.role === "system").map(text).join("\n"));
    if (last.role === "tool") results.push(text(last));
    const args = plan.shift();
    if (args?.write) return stream({ tool_calls: [{ index: 0, id: "e" + plan.length, type: "function", function: { name: "write",
      arguments: JSON.stringify({ path: args.write, content: "one\n" }) } }] });
    if (args?.steps) return stream({ tool_calls: [{ index: 0, id: "p" + plan.length, type: "function", function: { name: "update_plan",
      arguments: JSON.stringify(args) } }] });
    return args ? stream({ tool_calls: [{ index: 0, id: "w" + plan.length, type: "function", function: { name: "run_worker",
      arguments: JSON.stringify({ kind: "readonly", task: "Do a part", ...args }) } }] }) : stream({ content: "Finished." });
  } });
  const core = new Core({ binary: agent, dataDir: join(root, "core"), sessionsDir: join(root, "sessions") });
  const call = (method, params = {}) => core.call(method, params);
  const settle = async check => { for (let i = 0; i < 300; i++) { const view = await call("ui/subscribe"); if (check(view)) return view; await Bun.sleep(20); } throw new Error("not settled"); };
  const configure = modelPreferences => call("host/runtime/configure", {
    dispatch: { hub: { cwd: root, model: model("hub") }, leadModel: model("lead"), workerModel: model("worker"), hubDispatch: "auto",
      approvalMode: "full",
      projects: [{ id: "p", name: "P", cwd: join(root, "p") }], modelPreferences },
    providers: [{ id: "fixture", api: "openai-completions", baseUrl: server.url.toString(), token: "x", headers: {},
      models: ids.map(id => ({ id, name: id === "coder-2" ? "Coder Two" : id, contextWindow: 32000, maxTokens: 1024, input: ["text"], cost: {}, thinkingLevelMap: { high: "high" } })) }] });
  let turns = 0, row;
  const ask = async (words, steps) => {
    plan = steps; calls.length = prompts.length = results.length = 0; turns++;
    await call("ui/turn/start", { threadId: "hub", input: [{ type: "text", text: words }], context: { sections: {} } });
    const view = await settle(state => state.requirements.length === turns && state.requirements.every(row => row.status === "done"));
    row = view.requirements.toSorted((a, b) => a.created - b.created).at(-1);
    return row.workers;
  };
  try {
    await mkdir(join(root, "p"));
    await core.start();
    await configure({});
    await call("ui/thread/start", { threadId: "hub", role: "hub" });

    // Nothing assigned: the lead's prompt and the worker's model are what they were.
    expect(await ask("Build a login page", [{}, { write: "a.txt" }])).toMatchObject([{ status: "done", model: model("worker") }]);
    expect(row.initialChanges).toMatchObject([{ by: ["主控"] }]);
    expect(row.initialLeadModel).toBeUndefined();
    expect(prompts[0]).not.toContain("用户指定了下列模型");
    expect(prompts[0]).toContain("简单任务自己做");
    const steps = [{ title: "Add the API", status: "in_progress", model: "Coder Two" }, { title: "Check it", status: "pending" }];
    await ask("Build a login page", [{ steps }]);
    expect(results[0]).toBe("步骤已更新。");

    const workers = [{ model: model("coder-2"), thinking: "high", tags: ["backend"] }, { model: model("spare"), note: "只用来检查" }, { model: model("coder-3"), thinking: "high" }];
    await configure({ workers });
    const done = await ask("Build a login page", [{}, { model: "coder two" }, { model: "spare" }, { model: "other" }]);
    expect(prompts[0]).toContain("\n- Coder Two：后端（接口、数据和服务端逻辑）\n- spare：用户说明：只用来检查\n");
    expect(prompts[0]).not.toMatch(/简单任务自己做|勿仅因/);
    expect(results[0]).toContain("请用 model 说明派给哪个模型：Coder Two、spare 或 other"); // and nothing was started for it
    expect(done).toMatchObject([{ picked: model("coder-2"), model: model("coder-2") }, { picked: model("spare"), model: model("spare") }, { model: model("coder-2") }]);
    expect(done[2].picked).toBeUndefined();
    expect(row.initialLeadModel).toBeUndefined();
    // Work that fits none of them goes to the first on the list, with its thinking level.
    expect(calls).toEqual([["coder-2", "high"], ["spare", undefined], ["coder-2", "high"]]);

    // The plan is saved either way. Its answer names what is still to be handed out this round.
    await ask("Build a login page", [{ steps }, { model: "Coder Two" }, { steps }]);
    expect(results[0]).toStartWith("步骤已更新。第 1 步（Coder Two）该由用户指定的模型来做");
    expect(results.at(-1)).toBe("步骤已更新。第 2 步没有标明模型，请用 model 补上：Coder Two、spare 或 other。");
    expect(row.plan).toEqual([{ title: "Add the API", status: "in_progress" }, { title: "Check it", status: "pending" }]);

    // The lead did it itself: nothing stops it, and the record says which model that was.
    expect(await ask("Build a login page", [{ write: "b.txt" }])).toEqual([]);
    expect(row.initialLeadModel).toEqual(model("lead"));

    // The hub wrote coder-3 into the requirement, but the user never did, and its entry has no tag.
    expect(await ask("Build a login page", [{ model: "coder-3" }])).toEqual([]);
    expect(results[0]).toContain("用户在本轮原话里点名");
    // Named by the user: this task only, with the thinking level it has in the list.
    expect(await ask("Build a login page, backend with coder-3", [{ model: "coder-3" }, { model: "Coder Two" }]))
      .toMatchObject([{ model: model("coder-3"), named: true }, { model: model("coder-2") }]);
    expect(calls).toEqual([["coder-3", "high"], ["coder-2", "high"]]);

    // The project's own list replaces the general one, and a failed model shows the one that took over.
    failing = "coder-3";
    await configure({ workers, projects: { p: { workers: [{ model: model("coder-3"), tags: ["frontend"] }] } }, fallback: model("spare") });
    expect(await ask("Build a login page", [{ model: "coder-3" }])).toMatchObject([{ status: "done", model: model("spare"), fallback: true }]);
    expect(prompts[0]).not.toContain("Coder Two");
    failing = null;
    // The default follows the project's own list, then a model set for the role itself, then the list.
    const other = async preferences => { await configure(preferences); return (await ask("Build a login page", [{ model: "other" }]))[0].model.id; };
    const own = { p: { workers: [{ model: model("coder-3"), tags: ["frontend"] }] } };
    expect(await other({ workers, worker: { model: model("worker") }, projects: own })).toBe("coder-3");
    expect(await other({ workers, worker: { model: model("worker") } })).toBe("worker");
    expect(await other({ workers, projects: { p: { worker: model("spare") } } })).toBe("spare");

    // A project session the user talks to follows the same list.
    await configure({ workers });
    await call("ui/thread/start", { threadId: "act", role: "act", projectId: "p" });
    const say = async (words, steps) => {
      plan = steps; calls.length = prompts.length = results.length = 0;
      await call("ui/turn/start", { threadId: "act", input: [{ type: "text", text: words }], context: { sections: {} } });
      await settle(state => state.threads.find(thread => thread.threadId === "act").status === "done" && !plan.length);
    };
    await say("Add the API", [{ model: "Coder Two" }]);
    expect(prompts[0]).toContain("- Coder Two：后端");
    expect(calls).toEqual([["coder-2", "high"]]);
    expect(prompts[0]).not.toContain("简单任务自己做");
    // Handing it out in the last turn does not settle this one.
    await say("Change the API", [{ steps }, { model: "Coder Two" }, { steps }]);
    expect(results[0]).toContain("第 1 步（Coder Two）该由");
    expect(results.at(-1)).not.toContain("该由用户指定的模型");
    await say("Again, with coder-3", [{ model: "coder-3" }]);
    expect(calls.map(([id]) => id)).toEqual(["coder-3"]);
    await expect(configure({ workers: [{ tags: [] }] })).rejects.toThrow("Invalid worker models");
  } finally {
    try { await core.stop(); } finally { await server.stop(true); await rm(root, { recursive: true, force: true }); }
  }
}, 30000);
