import { expect, test } from "bun:test";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Core } from "../core.js";

const agent = process.env.FILO_TEST_AGENT;

async function waitFor(read, predicate) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const value = await read();
    if (predicate(value)) return value;
    await Bun.sleep(20);
  }
  throw new Error("Timed out waiting for the file change fixture");
}

test.skipIf(!agent)("scripted writes are counted once live and once when rebuilding the history", async () => {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), "filo-script-file-changes-")));
  const path = join(cwd, "sample.txt");
  const options = { binary: agent, dataDir: join(cwd, "core"), sessionsDir: join(cwd, "sessions") };
  const code = `
    const write = await tools.write({path: "sample.txt", content: "before\\n"});
    if (!write.ok) throw Error(write.error);
    const edit = await tools.edit({path: "sample.txt", edits: [{oldText: "before\\n", newText: "after\\nextra\\n"}]});
    if (!edit.ok) throw Error(edit.error);
    return "Done";
  `;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const { messages } = await request.json();
    const completed = messages.at(-1).role === "tool";
    const delta = completed ? { content: "The run completed." } : { tool_calls: [{ index: 0, id: "fixture-script",
      type: "function", function: { name: "run_code", arguments: JSON.stringify({ code }) } }] };
    const frames = [{ choices: [{ index: 0, delta, finish_reason: null }] },
      { choices: [{ index: 0, delta: {}, finish_reason: completed ? "stop" : "tool_calls" }] }];
    return new Response(frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join("") + "data: [DONE]\n\n",
      { headers: { "content-type": "text/event-stream" } });
  } });
  let core = new Core(options);
  const call = (method, params = {}) => core.call(method, params);
  const model = { provider: "fixture", id: "model" };
  const view = () => call("ui/thread/open", { threadId: "script" });
  const summaries = thread => thread.items.filter(item => item.fileChanges?.length).map(item => item.fileChanges);
  try {
    await core.start();
    await call("host/runtime/configure", {
      dispatch: { hub: { cwd, model }, leadModel: model, workerModel: model, projects: [] },
      providers: [{ id: "fixture", api: "openai-completions", baseUrl: server.url.href, token: "fixture", headers: {},
        models: [{ id: "model", name: "Fixture", contextWindow: 16000, maxTokens: 1024,
          input: ["text"], cost: {}, thinkingLevelMap: {} }] }],
    });
    await call("ui/thread/start", { threadId: "script", cwd, persist: true, model, ptc: true });
    await call("ui/turn/start", { threadId: "script", input: [{ type: "text", text: "Update the fixture." }],
      context: { sections: {} } });
    for (const tool of ["write", "edit"]) {
      const permission = await waitFor(async () => (await call("ui/subscribe")).requests.find(request =>
        request.params?.tool === tool), Boolean);
      expect(permission.params.parentToolCallId).toBe("fixture-script");
      await call("ui/request/answer", { id: permission.id, result: { decision: "allow" } });
    }
    const finished = await waitFor(view, thread => thread.status === "done");
    expect(await readFile(path, "utf8")).toBe("after\nextra\n");
    const expected = [[{ path, add: 3, del: 1 }]];
    expect(summaries(finished)).toEqual(expected);
    const nested = finished.items.find(item => item.tool === "edit");
    expect(nested.result.details.patch).toContain("-before\n+after\n+extra\n");
    expect(nested.result.details.fileChange.stats).toEqual({ add: 2, del: 1 });
    await core.stop();
    core = new Core(options);
    await core.start();
    expect(summaries(await view())).toEqual(expected);
  } finally {
    await core.stop();
    server.stop(true);
    await rm(cwd, { recursive: true, force: true });
  }
}, 15_000);
