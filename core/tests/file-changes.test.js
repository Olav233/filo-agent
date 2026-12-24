import { expect, test } from "bun:test";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Core } from "../core.js";
import { lineDelta, linePatch } from "../file-changes.js";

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

test.skipIf(!agent)("direct writes are counted once live and once when rebuilding the history", async () => {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), "filo-file-changes-")));
  const path = join(cwd, "sample.txt");
  const options = { binary: agent, dataDir: join(cwd, "core"), sessionsDir: join(cwd, "sessions") };
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const { messages } = await request.json();
    const steps = [
      ["write", {path:"sample.txt",content:"before\n"}],
      ["edit", {path:"sample.txt",edits:[{oldText:"before\n",newText:"after\nextra\n"}]}],
    ];
    const step = steps[messages.filter(m=>m.role==="tool").length];
    const completed = !step;
    const delta = completed ? {content:"Done"} : {tool_calls:[{index:0,id:"change-"+step[0],
      type:"function",function:{name:step[0],arguments:JSON.stringify(step[1])}}]};
    const frames = [{ choices: [{ index: 0, delta, finish_reason: null }] },
      { choices: [{ index: 0, delta: {}, finish_reason: completed ? "stop" : "tool_calls" }] }];
    return new Response(frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join("") + "data: [DONE]\n\n",
      { headers: { "content-type": "text/event-stream" } });
  } });
  let core = new Core(options);
  const call = (method, params = {}) => core.call(method, params);
  const model = { provider: "fixture", id: "model" };
  const view = () => call("ui/thread/open", { threadId: "changes" });
  const summaries = thread => thread.items.filter(item => item.fileChanges?.length).map(item => item.fileChanges);
  try {
    await core.start();
    await call("host/runtime/configure", {
      dispatch: { hub: { cwd, model }, leadModel: model, workerModel: model, projects: [] },
      providers: [{ id: "fixture", api: "openai-completions", baseUrl: server.url.href, token: "fixture", headers: {},
        models: [{ id: "model", name: "Fixture", contextWindow: 16000, maxTokens: 1024,
          input: ["text"], cost: {}, thinkingLevelMap: {} }] }],
    });
    await call("ui/thread/start", { threadId: "changes", cwd, persist: true, model });
    await call("ui/turn/start", { threadId: "changes", input: [{ type: "text", text: "Update the fixture." }],
      context: { sections: {} } });
    for (const tool of ["write", "edit"]) {
      const permission = await waitFor(async () => (await call("ui/subscribe")).requests.find(request =>
        request.params?.tool === tool), Boolean);
      expect(permission.params.parentToolCallId).toBeUndefined();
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

test("count inserted and removed lines from actual snapshots, preserving terminators", () => {
  expect(lineDelta("", "first\n")).toEqual({add:1,del:0});
  expect(lineDelta("a\nb\n","replacement\n")).toEqual({add:1,del:2});
  expect(lineDelta("a\nb\nc\n","x\nb\ny\n")).toEqual({add:2,del:2});
  expect(lineDelta("a\r\n","a\r\n")).toEqual({add:0,del:0});
  expect(lineDelta(null,"new")).toBeNull();
  expect(lineDelta("a\n".repeat(2000),"b\n".repeat(2000))).toBeNull();
});

test("show the changed lines with a little around them", () => {
  expect(linePatch("", "one\ntwo\n")).toBe("@@\n+one\n+two");
  expect(linePatch("one\n", "")).toBe("@@\n-one");
  expect(linePatch("a\nb\nc\n", "a\nx\nb\ny\n")).toBe("@@\n a\n+x\n b\n-c\n+y");
  const lines = Array.from({ length: 12 }, (_, index) => String(index));
  expect(linePatch(lines.join("\n"), lines.with(1, "x").with(10, "y").join("\n"), 1)).toBe("@@\n 0\n-1\n+x\n 2\n@@\n 9\n-10\n+y\n 11");
  expect([linePatch("a\r\n", "a\n"), linePatch("a", "a")]).toEqual(["", ""]);
  expect(linePatch("a\n".repeat(2000), "b\n".repeat(2000)).split("\n")).toHaveLength(4001);
});
