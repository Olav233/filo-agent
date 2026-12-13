import { expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Core } from "../core.js";

const agent = process.env.FILO_TEST_AGENT;

async function waitFor(read, condition) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const result = await read();
    if (condition(result)) return result;
    await Bun.sleep(20);
  }
  throw new Error("The shell fixture did not reach the expected state");
}

test.skipIf(!agent || process.platform === "win32")("manual commands share slots, survive a UI reconnect, and only include requested output in model context", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "filo-user-shell-")));
  const cwd = join(root, "project with spaces");
  await mkdir(cwd);
  const seen = [];
  const shellOutput = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    seen.push(await request.json());
    const answer = JSON.stringify({ choices: [{ index: 0, delta: { content: "Fixture done" }, finish_reason: "stop" }] });
    return new Response(`data: ${answer}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
  } });
  const model = { provider: "fixture", id: "model" };
  const options = {
    binary: agent, dataDir: join(root, "core"), sessionsDir: join(root, "sessions"), commandLimit: 1,
    emit(method, params) { if (method === "shell/output") shellOutput.push(params); },
  };
  let core = new Core(options);
  const call = (method, params = {}) => core.call(method, params);
  const configure = archived => call("host/runtime/configure", {
    providers: [{ id: model.provider, api: "openai-completions", baseUrl: server.url.toString(), token: "fixture", headers: {},
      models: [{ id: model.id, name: "Fixture", contextWindow: 16_000, maxTokens: 1024, input: ["text"], cost: {}, thinkingLevelMap: {} }] }],
    dispatch: { hub: { cwd: root, model }, leadModel: model, workerModel: model,
      projects: archived ? [] : [{ id: "project", name: "Project", cwd }] },
    archivedProjects: archived ? [{ id: "project", cwd }] : [],
  });
  const view = threadId => call("ui/thread/open", { threadId });
  const shell = (threadId, command, excludeFromContext) => call("ui/shell/run", { threadId, command, excludeFromContext });
  const prompt = (threadId, text) => call("ui/turn/start", { threadId, input: [{ type: "text", text }], context: { sections: {} } });
  const contextContainsOnlyPublicOutput = request => {
    const context = JSON.stringify(request.messages);
    expect(context).toContain("model-visible");
    expect(context).not.toContain("private-only-evidence");
    expect(context).not.toContain("only-evidence");
  };
  try {
    await core.start();
    await configure(false);
    await call("ui/thread/start", { threadId: "chat", role: "chat", cwd: root });
    await expect(shell("chat", "printf 'never run'", false)).rejects.toThrow("动手");
    for (const threadId of ["project-a", "project-b", "empty-after-cancel"]) {
      await call("ui/thread/start", { threadId, role: "act", projectId: "project" });
    }
    await view("project-a");
    const firstOutput = "private-only-evidence\n";
    const secondOutput = "下一段 🐚\n";
    const waitingCommand = "printf '%s%s\\n' 'private-' 'only-evidence'; " +
      "while [ ! -f release-shell-output ]; do sleep 0.02; done; printf '%s\\n' '下一段 🐚'; sleep 30";
    const firstJob = await shell("project-a", waitingCommand, true);
    expect(firstJob.id).toBeString();
    const firstView = await waitFor(() => view("project-a"), state => state.shell?.output.includes(firstOutput));
    expect(firstView.shell).toMatchObject({ id: firstJob.id, output: firstOutput, outputEnd: firstOutput.length });
    expect(shellOutput.at(-1)).toMatchObject({
      threadId: "project-a", shellId: firstJob.id, chunk: firstOutput, outputEnd: firstOutput.length,
    });
    expect(seen).toHaveLength(0);
    await call("ui/thread/close", { threadId: "project-a" });
    await call("ui/subscribe");
    expect((await view("project-a")).shell).toMatchObject({ state: "running", excludeFromContext: true });
    await writeFile(join(cwd, "release-shell-output"), "");
    const secondView = await waitFor(() => view("project-a"), state => state.shell?.output.includes(secondOutput));
    expect(secondView.shell).toMatchObject({
      id: firstJob.id, output: firstOutput + secondOutput, outputEnd: firstOutput.length + secondOutput.length,
    });
    expect(shellOutput.at(-1)).toMatchObject({
      threadId: "project-a", shellId: firstJob.id, outputEnd: firstOutput.length + secondOutput.length,
    });
    await expect(configure(true)).rejects.toThrow("正在运行");
    await expect(call("ui/session/archive", { threadId: "project-a", archived: true })).rejects.toThrow("命令结束");
    await expect(prompt("project-a", "Cannot overtake a manual command")).rejects.toThrow("命令");

    await shell("project-b", "printf 'queued' > never-created.txt", false);
    expect((await view("project-b")).shell.state).toBe("waiting");
    await call("ui/shell/abort", { threadId: "project-b" });
    expect((await view("project-b")).items).toEqual([]);
    await expect(stat(join(cwd, "never-created.txt"))).rejects.toThrow();

    await shell("empty-after-cancel", "printf 'not accepted for execution'", false);
    const pending = await view("empty-after-cancel");
    expect(pending.shell.state).toBe("waiting");
    await call("ui/shell/abort", { threadId: "empty-after-cancel" });
    await expect(stat(join(root, "sessions", pending.sessionRef))).rejects.toThrow();

    await shell("project-b", "pwd; printf '%s%s\\n' 'model-' 'visible'", false);
    expect((await view("project-b")).shell.state).toBe("waiting");
    await call("ui/shell/abort", { threadId: "project-a" });
    const first = await view("project-a");
    expect(first.items[0]).toMatchObject({ kind: "shell", cancelled: true, excludeFromContext: true });
    expect(first.shell).toBeNull();
    const second = await waitFor(() => view("project-b"), state => !state.shell);
    expect(second.items[0].output).toContain(cwd);
    expect(second.items[0].output).toContain("model-visible");

    // Both forms are kept together in one journal. The projection only includes the public command.
    await shell("project-a", "printf '%s%s\\n' 'model-' 'visible'", false);
    await waitFor(() => view("project-a"), state => !state.shell);
    await prompt("project-a", "Review the command results");
    await waitFor(() => view("project-a"), state => state.status === "done");
    contextContainsOnlyPublicOutput(seen.at(-1));

    await core.stop();
    // An existing journal that disappears must not be confused with a never-written one.
    const savedJournal = join(root, "kept-project-b.jsonl");
    await rename(join(root, "sessions", second.sessionRef), savedJournal);
    core = new Core(options);
    await core.start();
    await configure(false);
    await expect(view("project-b")).rejects.toThrow("Session unavailable");
    await expect(call("ui/thread/resume", { threadId: "project-b" })).rejects.toThrow("Session unavailable");
    expect((await stat(savedJournal)).isFile()).toBe(true);
    expect(await view("empty-after-cancel")).toMatchObject({ items: [], opened: false, shell: null });
    const reopened = await call("ui/thread/resume", { threadId: "empty-after-cancel" });
    expect(reopened.thread.threadId).toBe("empty-after-cancel");
    expect(reopened.sessionRef).not.toBe(pending.sessionRef);
    await shell("empty-after-cancel", "printf 'first persisted command'", false);
    const recovered = await waitFor(() => view("empty-after-cancel"), state => !state.shell);
    expect(recovered.items).toHaveLength(1);
    expect(recovered.items[0]).toMatchObject({ kind: "shell", output: "first persisted command" });
    expect((await view("project-a")).items.filter(item => item.kind === "shell")).toHaveLength(2);
    await call("ui/thread/resume", { threadId: "project-a" });
    await prompt("project-a", "Review after reopening");
    await waitFor(() => view("project-a"), state => state.status === "done");
    contextContainsOnlyPublicOutput(seen.at(-1));
    await call("ui/session/archive", { threadId: "project-a", archived: true });
    await expect(shell("project-a", "printf 'never run'", false)).rejects.toThrow("恢复");
  } finally {
    await core.stop();
    server.stop(true);
    await rm(root, { recursive: true, force: true });
  }
}, 15_000);

test.skipIf(!agent || process.platform === "win32")("a verified directory rename follows the same project and resumes the original session in its new location", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "filo-rename-")));
  const before = join(root, "before"), after = join(root, "renamed");
  await mkdir(before);
  const model = { provider:"fixture", id:"model" };
  const events = [];
  const options = { binary:agent, dataDir:join(root,"core"),sessionsDir:join(root,"sessions"),
    emit:(method, params) => { if (method === "ui/thread/updated") events.push(params); } };
  let core = new Core(options);
  const call = (method,params={}) => core.call(method,params);
  const configure = (cwd,previousCwds=[],other=[]) => call("host/runtime/configure", {
    providers:[{ id:"fixture",api:"openai-completions",baseUrl:"http://127.0.0.1:1",token:"fixture",headers:{},
      models:[{ id:model.id,name:"Fixture",contextWindow:16000,maxTokens:1024,input:["text"],cost:{},thinkingLevelMap:{} }] }],
    dispatch:{ hub:{cwd:root,model}, leadModel:model,workerModel:model,projects:[{id:"p",name:"Example",cwd,previousCwds}, ...other] },
  });
  const view = () => call("ui/thread/open",{threadId:"work"});
  const shell = async cmd => {
    await call("ui/shell/run",{threadId:"work",command:cmd,excludeFromContext:false});
    return waitFor(view,state=>!state.shell);
  };
  try {
    await core.start();
    await configure(before);
    const {sessionRef}=await call("ui/thread/start",{threadId:"work",role:"act",projectId:"p"});
    await view();
    expect((await shell("pwd")).items.at(-1).output.trim()).toBe(before);
    await call("ui/shell/run",{threadId:"work",command:"printf ready; sleep 30",excludeFromContext:true});
    await waitFor(view,state=>state.shell?.output.includes("ready"));
    await rename(before,after);
    await expect(configure(after,[before])).rejects.toThrow("正在运行");
    await call("ui/shell/abort",{threadId:"work"});
    await waitFor(view,state=>!state.shell);
    await mkdir(before);
    await writeFile(join(before,"marker"),"different directory");
    await writeFile(join(after,"marker"),"same project");
    await configure(after,[before]);
    expect(events.at(-1)).toMatchObject({ threadId:"work",cwd:after,opened:false });
    await call("ui/thread/resume",{threadId:"work",cwd:before});
    const resumed=await shell("pwd; cat marker");
    expect(resumed.items.at(-1).output).toContain(after+"\nsame project");
    expect(resumed.items[0].output.trim()).toBe(before);
    await core.stop();
    core=new Core(options);
    await core.start();
    await configure(after,[before]);
    const reopened=await call("ui/thread/resume",{threadId:"work"});
    expect(reopened.thread).toMatchObject({sessionRef,cwd:after,projectId:"p"});
    expect((await shell("pwd")).items.at(-1).output.trim()).toBe(after);
    const other = [{ id:"other",name:"New project",cwd:before }];
    await configure(after,[before],other);
    await call("ui/thread/start",{threadId:"new",role:"act",projectId:"other"});
    await call("ui/shell/run",{threadId:"new",command:"printf ready; sleep 30",excludeFromContext:true});
    await waitFor(()=>call("ui/thread/open",{threadId:"new"}),state=>state.shell?.output.includes("ready"));
    await expect(configure(after,[before],other)).resolves.toBeNull();
    await call("ui/shell/abort",{threadId:"new"});
  } finally {
    await core.stop();
    await rm(root,{recursive:true,force:true});
  }
},15000);
