import { expect, test } from "bun:test";
import { appendFile, mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Core } from "../core.js";
import { copySessions } from "../session-migration.js";

const agent = process.env.FILO_TEST_AGENT;
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

async function waitFor(read, predicate, limit = 3000) {
  const deadline = Date.now() + limit;
  while (Date.now() < deadline) {
    const value = await read();
    if (predicate(value)) return value;
    await delay(15);
  }
  throw new Error("Timed out waiting for the expected state");
}

function journal(id, text, cwd = "/fixture") {
  return [
    JSON.stringify({ type: "session", version: 3, id, cwd, timestamp: "2026-12-10T00:00:00.000Z" }),
    JSON.stringify({ type: "message", id: "user-1", parentId: null,
      message: { role: "user", content: text }, timestamp: "2026-12-10T00:00:01.000Z" }),
    // A torn suffix must survive a byte-for-byte transfer.
    '{"type":"message"',
  ].join("\n");
}

test("copies Pi journals, preserves collisions, and can copy back without overwriting", async () => {
  const root = await mkdtemp(join(tmpdir(), "filo-migration-"));
  const old = join(root, "old", "--fixture--");
  const fresh = join(root, "fresh", "--fixture--");
  try {
    await Promise.all([mkdir(old, { recursive: true }), mkdir(fresh, { recursive: true })]);
    const source = journal("same", "Earlier work");
    const current = journal("other", "Newer work with the same filename");
    await writeFile(join(old, "same.jsonl"), source);
    await writeFile(join(old, "invalid.jsonl"), "bad header");
    await symlink("same.jsonl", join(old, "alias.jsonl"));
    await writeFile(join(fresh, "same.jsonl"), current);
    const first = await copySessions(join(root, "old"), join(root, "fresh"));
    expect(first.copied).toHaveLength(1);
    expect(first.skipped).toEqual([{ legacyRef: "--fixture--/invalid.jsonl", reason: "invalid_header" }]);
    const [mapping] = first.copied;
    expect(mapping.sessionRef).not.toBe(mapping.legacyRef);
    expect(await readFile(join(root, "fresh", mapping.sessionRef), "utf8")).toBe(source);
    expect(await readFile(join(fresh, "same.jsonl"), "utf8")).toBe(current);
    expect(await copySessions(join(root, "old"), join(root, "fresh"))).toEqual(first);
    const later = '\n{"type":"session_info","name":"Continued in Filo"}\n';
    await appendFile(join(root, "fresh", mapping.sessionRef), later);
    expect(await copySessions(join(root, "old"), join(root, "fresh"))).toEqual(first);
    expect(await readFile(join(root, "fresh", mapping.sessionRef), "utf8")).toBe(source + later);
    const returned = await copySessions(join(root, "fresh"), join(root, "old"));
    expect(returned.copied).toHaveLength(2);
    expect(await readFile(join(old, "same.jsonl"), "utf8")).toBe(source);
    expect(await readFile(join(root, "old", mapping.sessionRef), "utf8")).toBe(source + later);
    expect(await readFile(join(root, "old", returned.copied.find(row => row.id === "other").sessionRef), "utf8")).toBe(current);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test.skipIf(!agent)("registers copied history in the sidebar with its workspace role and keeps it across restart", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "filo-import-")));
  const sourceDir = join(root, "old");
  const legacyHub = join(root, "legacy-hub");
  const project = { id: "project", cwd: join(root, "project") };
  const config = { binary: agent, dataDir: join(root, "core"), sessionsDir: join(root, "sessions") };
  const events = [];
  let core = new Core({ ...config, emit: (method, params) => events.push({ method, params }) });
  const source = journal("act", "act history", project.cwd).split("\n").slice(0, 2);
  const oldMessages = [
    { role: "assistant", content: [{ type: "toolCall", id: "repeated", name: "edit", arguments: { path: "old notes.txt" } }] },
    { role: "toolResult", toolCallId: "repeated", toolName: "edit", isError: false,
      details: { patch: "--- a/old notes.txt\n+++ b/old notes.txt\n@@ -1 +1,2 @@\n-previous\n+next\n+extra\n" } },
    { role: "assistant", content: [{ type: "text", text: "Revised the notes." }] },
    { role: "user", content: "Create a second file." },
    { role: "assistant", content: [{ type: "toolCall", id: "repeated", name: "write", arguments: { path: "unknown.txt" } }] },
    { role: "toolResult", toolCallId: "repeated", toolName: "write", isError: false },
    { role: "assistant", content: [{ type: "text", text: "Wrote the file." }] },
  ];
  for (const [index, message] of oldMessages.entries()) {
    source.push(JSON.stringify({ type: "message", id: `legacy-${index}`,
      parentId: index ? `legacy-${index - 1}` : "user-1", timestamp: "2026-12-10T00:00:02.000Z", message }));
  }
  const oldProjectHistory = source.join("\n") + "\n";
  try {
    await Promise.all([sourceDir, legacyHub, project.cwd].map(path => mkdir(path)));
    for (const [name, cwd] of [["chat", root], ["hub", legacyHub], ["act", project.cwd]]) {
      await writeFile(join(sourceDir, `${name}.jsonl`), name === "act" ? oldProjectHistory : journal(name, `${name} history`, cwd));
    }
    const input = { sourceDir, legacyHub, projects: [project] };
    await core.start();
    const [first, retry] = await Promise.all([
      core.call("host/sessions/import", input),
      core.call("host/sessions/import", input),
    ]);
    expect(first.registered).toBe(3);
    expect(first.unavailable).toBe(0);
    expect(retry.registered).toBe(0);
    expect(events.filter(event => event.method === "ui/thread/updated")).toHaveLength(3);
    await core.stop();

    core = new Core(config);
    await core.start();
    const { threads } = await core.call("ui/subscribe", {});
    expect(threads).toHaveLength(3);
    expect(threads.map(thread => thread.role).sort()).toEqual(["act", "chat", "hub"]);
    const act = threads.find(thread => thread.role === "act");
    expect(act.projectId).toBe(project.id);
    const view = await core.call("ui/thread/open", { threadId: act.threadId });
    expect(view.opened).toBe(false);
    expect(view.items).toEqual(expect.arrayContaining([expect.objectContaining({ kind: "user" })]));
    expect(JSON.stringify(view.items)).toContain("act history");
    expect(view.items.filter(item => item.kind === "toolCall").map(item => [item.tool, item.input?.path])).toEqual([
      ["edit", "old notes.txt"], ["write", "unknown.txt"],
    ]);
    expect(view.items.filter(item => item.fileChanges?.length).map(item => [item.id, item.fileChanges])).toEqual([
      ["legacy-2", [{ path: join(project.cwd, "old notes.txt"), add: 2, del: 1 }]],
      ["legacy-6", [{ path: join(project.cwd, "unknown.txt"), add: null, del: null }]],
    ]);
    expect((await readFile(join(sourceDir, "act.jsonl"), "utf8"))).toBe(oldProjectHistory);
  } finally {
    await core.stop();
    await rm(root, { recursive: true, force: true });
  }
}, 10000);

test.skipIf(!agent)("renames and exports saved history without opening a model and restores its archived state", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "filo-history-")));
  const sourceDir = join(root, "old");
  const config = { binary: agent, dataDir: join(root, "core"), sessionsDir: join(root, "sessions") };
  let core = new Core(config);
  try {
    await mkdir(sourceDir);
    await writeFile(join(sourceDir, "chat.jsonl"), journal("chat", "Keep <this> history", root));
    await core.start();
    await core.call("host/sessions/import", { sourceDir, legacyArchived: ["chat.jsonl"] });
    const [thread] = (await core.call("ui/subscribe", {})).threads;
    const id = { threadId: thread.threadId };
    expect(thread.archived).toBe(true);
    expect((await core.call("ui/thread/open", id)).opened).toBe(false);
    expect((await core.call("ui/session/rename", { ...id, name: "  A recovered chat  " })).name)
      .toBe("A recovered chat");
    const markdown = await core.call("host/session/export", { ...id, format: "markdown" });
    expect(markdown.content).toContain("# A recovered chat");
    expect(markdown.content).toContain("Keep <this> history");
    const localized = await core.call("host/session/export", { ...id, format: "markdown", locale: "zh-CN" });
    expect(localized.content).toContain("## 用户");
    const html = await core.call("host/session/export", { ...id, format: "html", locale: "en" });
    expect(html.content).toContain("Session tree");
    expect(html.content).toContain("Keep &lt;this&gt; history");
    expect((await core.call("ui/session/archive", { ...id, archived: false })).archived).toBe(false);
    await core.call("ui/session/archive", { ...id, archived: true });
    await core.stop();

    core = new Core(config);
    await core.start();
    const [restored] = (await core.call("ui/subscribe", {})).threads;
    expect(restored).toMatchObject({ ...id, role: "chat", archived: true, name: "A recovered chat" });
    expect((await core.call("ui/session/archive", { ...id, archived: false })).sessionRef).toBe(thread.sessionRef);
  } finally {
    await core.stop();
    await rm(root, { recursive: true, force: true });
  }
});

test.skipIf(!agent)("an interrupted trash operation restores existing history and drops only the missing session", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "filo-trash-recovery-")));
  const config = { binary: agent, dataDir: join(root, "core"), sessionsDir: join(root, "sessions") };
  const core = new Core(config);
  try {
    await Promise.all([config.dataDir, config.sessionsDir].map(path => mkdir(path)));
    const content = journal("kept", "Still on disk", root);
    await writeFile(join(config.sessionsDir, "kept.jsonl"), content);
    await writeFile(join(config.dataDir, "threads.json"), JSON.stringify([
      { threadId: "kept", sessionRef: "kept.jsonl", status: "idle", deleting: true, archived: true },
      { threadId: "gone", sessionRef: "gone.jsonl", status: "idle", deleting: true },
    ]));
    await core.start();
    const { threads } = await core.call("ui/subscribe", {});
    expect(threads).toHaveLength(1);
    expect(threads[0]).toMatchObject({ threadId: "kept", archived: true });
    expect(await readFile(join(config.sessionsDir, "kept.jsonl"), "utf8")).toBe(content);
    const saved = JSON.parse(await readFile(join(config.dataDir, "threads.json"), "utf8"));
    expect(saved).toHaveLength(1);
    expect(saved[0].deleting).toBeFalsy();
  } finally {
    await core.stop();
    await rm(root, { recursive: true, force: true });
  }
});

test.skipIf(!agent)("archiving a project waits for its active turn and then protects its saved history", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "filo-project-archive-")));
  const project = { id: "project", name: "Fixture", cwd: root };
  const requested = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    await request.text();
    requested.resolve();
    await resume.promise;
    const reply = { choices: [{ index: 0, delta: { content: "Finished" }, finish_reason: "stop" }] };
    return new Response(`data: ${JSON.stringify(reply)}\n\ndata: [DONE]\n\n`, {
      headers: { "content-type": "text/event-stream" },
    });
  } });
  const core = new Core({ binary: agent, dataDir: join(root, "core"), sessionsDir: join(root, "sessions") });
  const model = { provider: "fixture", id: "model" };
  const providers = [{ id: model.provider, api: "openai-completions", baseUrl: upstream.url.toString(), token: "fixture", headers: {},
    models: [{ id: model.id, name: "Fixture", contextWindow: 16_000, maxTokens: 1024, input: ["text"], cost: {}, thinkingLevelMap: {} }] }];
  const configure = archived => core.call("host/runtime/configure", {
    providers, archivedProjects: archived ? [project] : [],
    dispatch: { hub: { cwd: root, model }, leadModel: model, workerModel: model, projects: archived ? [] : [project] },
  });
  const view = () => core.call("ui/thread/open", { threadId: "project" });
  const turn = () => core.call("ui/turn/start", { threadId: "project", context: { sections: {} }, input: [{ type: "text", text: "Wait for the fixture" }] });
  try {
    await core.start();
    await configure(false);
    await core.call("ui/thread/start", { threadId: "project", role: "act", projectId: project.id });
    await turn();
    await requested.promise;
    await expect(configure(true)).rejects.toThrow("正在运行");
    expect((await view()).projectArchived).toBe(false);
    resume.resolve();
    await waitFor(view, value => value.status === "done");
    const search = mode => core.call("ui/sidebar/search", { query: "WAIT FOR", mode });
    expect(await search("act")).toEqual([expect.objectContaining({
      thread: expect.objectContaining({ threadId: "project" }), matchedText: "Wait for the fixture",
    })]);
    expect(await search("chat")).toEqual([]);
    await configure(true);
    expect((await view()).projectArchived).toBe(true);
    await expect(turn()).rejects.toThrow("先恢复");
    expect(await search("act")).toEqual([]);
    const history = await core.call("ui/subscribe", {});
    expect(history.threads[0].archived).toBe(false);
    await configure(false);
    expect((await view()).items.some(item => item.kind === "user")).toBe(true);
    expect((await view()).projectArchived).toBe(false);
    expect(await search("act")).toHaveLength(1);
    await core.call("ui/session/archive", { threadId: "project", archived: true });
    expect(await search("act")).toEqual([]);
    const archived = await view();
    await expect(turn()).rejects.toThrow("先恢复该会话");
    expect((await view()).items).toEqual(archived.items);
    await core.call("ui/session/archive", { threadId: "project", archived: false });
    await turn();
    const continued = await waitFor(view, value => value.status === "done");
    expect(continued.items.filter(item => item.kind === "user")).toHaveLength(2);
  } finally {
    resume.resolve();
    await core.stop();
    upstream.stop(true);
    await rm(root, { recursive: true, force: true });
  }
}, 12_000);

test.skipIf(!agent)("real Agent keeps replying across UI reconnect and recovers saved sessions after a crash", async () => {
  const root = await mkdtemp(join(tmpdir(), "filo-core-"));
  const events = [];
  const app = new Core({ binary: agent, dataDir: join(root, "core"), sessionsDir: join(root, "sessions"),
    emit: (method, params) => events.push({ method, params }) });
  const call = (method, params = {}) => app.call(method, params);
  try {
    await app.start();
    const initial = await waitFor(() => call("host/status"), value => value.state === "ready");
    expect(initial.path).toBe(await realpath(agent));
    expect(await call("ui/model/list")).toEqual([]);
    const opened = await call("ui/thread/start", { threadId: "test-thread", cwd: root });
    expect(opened.sessionRef).toBeString();
    await call("ui/thread/open", { threadId: "test-thread" });
    const input = "The UI can reload while the agent replies. ".repeat(32);
    const started = await call("ui/turn/start", { threadId: "test-thread", input: [{ type: "text", text: input }],
      context: { sections: {} } });
    await waitFor(() => events, list => list.some(event => event.method === "item/delta"));
    // Simulate discarding the frontend store and opening a clean subscription.
    const fresh = await call("ui/subscribe");
    expect(fresh.threads[0].status).toBe("running");
    const reopened = await call("ui/thread/open", { threadId: "test-thread" });
    expect(reopened.opened).toBe(true);
    expect(reopened.items.find(item => item.kind === "assistant").text.length).toBeGreaterThan(0);
    await call("ui/thread/close", { threadId: "test-thread" });
    await waitFor(() => call("ui/subscribe"), value => value.threads[0].status === "done");
    const complete = await call("ui/thread/open", { threadId: "test-thread" });
    expect(complete.unread).toBe(false);
    expect(complete.items.find(item => item.kind === "assistant").text).toBe(input);
    expect(started.turnId).toBeString();

    await call("ui/turn/start", { threadId: "test-thread", input: [{ type: "text", text: input }],
      context: { sections: {} } });
    await waitFor(() => call("ui/subscribe"), value => value.threads[0].status === "running");
    process.kill(initial.pid, "SIGKILL");
    await waitFor(() => call("ui/subscribe"), value => value.threads[0].status === "interrupted");
    const restarted = await waitFor(() => call("host/status"), value => value.state === "ready" && value.pid !== initial.pid);
    expect(restarted.path).toBe(initial.path);
    const interrupted = await call("ui/thread/open", { threadId: "test-thread" });
    expect(interrupted.opened).toBe(false);
    await call("ui/thread/resume", { threadId: "test-thread" });
    const restored = await call("ui/thread/open", { threadId: "test-thread" });
    expect(restored.opened).toBe(true);
    expect(restored.sessionRef).toBe(opened.sessionRef);
    expect(restored.items.some(item => item.kind === "assistant" && item.text === input)).toBe(true);
  } finally {
    await app.stop();
    await rm(root, { recursive: true, force: true });
  }
}, 10000);

test.skipIf(!agent)("local activity uses reply timestamps across midnight, archive, fork, restart and removal", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "filo-calendar-")));
  const sessionsDir = join(root, "sessions");
  const config = { binary: agent, dataDir: join(root, "core"), sessionsDir };
  const dir = join(sessionsDir, "--fixture--");
  const original = join(dir, "original.jsonl"), fork = join(dir, "fork.jsonl");
  // Bun's test process defaults to UTC even when native child processes use the OS zone.
  const clock = Bun.spawnSync([process.execPath, "-e", "console.log(+new Date(2024,1,29,23,59,59))"]);
  expect(clock.exitCode).toBe(0);
  const ms = Number(clock.stdout.toString().trim());
  const rows = journal("original", "one").trim().split("\n").slice(0,2);
  const answer = (id, parentId, timestamp, totalTokens) => JSON.stringify({
    type: "message", id, parentId, timestamp: "2026-01-01T00:00:00Z",
    message: { role: "assistant", content: "fixture", timestamp, usage: { totalTokens } },
  });
  rows.push(answer("a", "user-1", ms, 8));
  let core = new Core(config);
  const activity = async () => (await core.call("ui/session/usage", { since: null, includeActivity: true })).localActivity;
  try {
    await mkdir(dir, { recursive: true });
    await mkdir(config.dataDir);
    await writeFile(join(config.dataDir, "threads.json"), JSON.stringify([
      { threadId: "original", role: "chat", sessionRef: "--fixture--/original.jsonl", status: "idle" },
    ]));
    await writeFile(original, rows.join("\n")+"\n");
    await core.start();
    expect(await activity()).toEqual({ "2024-02-29": 8 });
    await writeFile(fork, [...rows, answer("b", "a", ms+2000, 13)].join("\n")+"\n");
    const days = { "2024-02-29": 8, "2024-03-01": 13 };
    expect(await activity()).toEqual(days);
    await core.stop();
    core = new Core(config);
    await core.start();
    const thread = (await core.call("ui/subscribe", {})).threads.find(t => t.sessionRef.endsWith("/original.jsonl"));
    await core.call("ui/session/archive", { threadId: thread.threadId, archived: true });
    expect(await activity()).toEqual(days);
    await rm(fork);
    expect(await activity()).toEqual({ "2024-02-29": 8 });
    await rm(original);
    expect(await activity()).toEqual({});
  } finally {
    await core.stop();
    await rm(root, {recursive:true,force:true});
  }
},10000);
