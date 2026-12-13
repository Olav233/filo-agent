import { expect, test } from "bun:test";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Core } from "../core.js";

const agent = process.env.FILO_TEST_AGENT;

test.skipIf(!agent || process.platform === "win32")("tool card joins progress, execution, completion and saved input without duplicate rows", async () => {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), "filo-tools-")));
  const command = "printf 'first'; sleep 0.8; printf ' second'";
  const model = { provider: "fixture", id: "model" };
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const { messages } = await request.json();
    const completed = messages.at(-1).role === "tool";
    const delta = completed ? { content: "Done" } : { tool_calls: [{ index: 0, id: "repeat",
      type: "function", function: { name: "bash", arguments: JSON.stringify({ command }) } }] };
    const frames = [{ choices: [{ index: 0, delta, finish_reason: null }] },
      { choices: [{ index: 0, delta: {}, finish_reason: completed ? "stop" : "tool_calls" }] }];
    return new Response(frames.map(frame => "data: " + JSON.stringify(frame) + "\n\n").join("") + "data: [DONE]\n\n",
      { headers: { "content-type": "text/event-stream" } });
  } });
  const events = [];
  const options = { binary: agent, dataDir: join(cwd, "core"), sessionsDir: join(cwd, "sessions"),
    emit: (method, params) => events.push({ method, params }) };
  let core = new Core(options);
  const threadId = "card";
  const view = () => core.call("ui/thread/open", { threadId });
  const cards = thread => thread.items.filter(item => item.kind === "toolCall");
  const wait = async predicate => {
    for (let i = 0; i < 250; i++) {
      const value = await predicate();
      if (value) return value;
      await Bun.sleep(20);
    }
    throw Error("Timed out waiting for tool card fixture");
  };
  try {
    await core.start();
    await core.call("host/runtime/configure", {
      dispatch: { hub: { cwd, model }, leadModel: model, workerModel: model, projects: [] },
      providers: [{ id: "fixture", api: "openai-completions", baseUrl: server.url.href, token: "fixture", headers: {},
        models: [{ id: "model", name: "Fixture", contextWindow: 16000, maxTokens: 1024,
          input: ["text"], cost: {}, thinkingLevelMap: {} }] }],
    });
    await core.call("ui/thread/start", { threadId, cwd, persist: true, model });
    await view();
    for (const decision of ["allow", "deny"]) {
      events.length = 0;
      await core.call("ui/turn/start", { threadId, input: [{ type: "text", text: "Run the fixture." }], context: { sections: {} } });
      const request = await wait(() => events.find(e => e.method === "ui/request/added")?.params);
      const id = events.find(e => e.method === "item/completed" && e.params.item.tool === "bash").params.item.id;
      await core.call("ui/request/answer", { id: request.id, result: decision === "deny" ? { decision, reason: "Fixture denied" } : { decision } });
      if (decision === "allow") {
        await wait(() => events.some(e => e.method === "tool/progress"));
        const running = cards(await view());
        expect(running).toHaveLength(1);
        expect(running[0]).toMatchObject({ id, tool: "bash", input: { command }, running: true, output: "first" });
        expect(events.find(e => e.method === "tool/started").params.itemId).toBe(id);
        expect(events.find(e => e.method === "tool/progress").params.itemId).toBe(id);
      }
      await wait(() => events.some(e => e.method === "turn/settled"));
      const finished = cards(await view());
      expect(finished).toHaveLength(decision === "allow" ? 1 : 2);
      const last = finished.at(-1);
      expect(last).toMatchObject({ id, toolCallId: "repeat", input: { command }, isError: decision === "deny" });
      expect(last.output).toBeUndefined();
      expect(last.running).toBeFalsy();
      expect(events.find(e => e.method === "tool/completed").params.itemId).toBe(id);
      if (decision === "allow") {
        expect(last.durationMs).toBeGreaterThan(0);
        expect(last.result.content[0].text).toContain("first second");
      }
    }
    const usage = await core.call("ui/thread/usage", { threadId });
    expect(usage.composition.results).toBeGreaterThan(0);
    expect(usage.composition.tools).toBeGreaterThan(0);
    expect(usage.composition.system).toBeGreaterThan(0);
    expect(usage).toMatchObject({ toolCalls: 2, toolResults: 2 });
    await core.call("ui/thread/stop", { threadId });
    const closed = await view();
    expect(closed.savedUsage.composition).toEqual(usage.composition);
    expect(cards(closed)[0].durationMs).toBeGreaterThan(0);
    await core.stop();
    core = new Core(options);
    await core.start();
    const saved = await view();
    expect(saved.opened).toBe(false);
    expect(saved.savedUsage).toMatchObject({ tokens: usage.tokens, composition: usage.composition, toolCalls: 2, toolResults: 2 });
    expect(await core.call("ui/thread/usage", { threadId })).toBeNull();
    expect(cards(await view()).map(item => [item.input.command, item.isError])).toEqual([[command, false], [command, true]]);
  } finally {
    await core.stop();
    server.stop(true);
    await rm(cwd, { recursive: true, force: true });
  }
}, 20_000);
