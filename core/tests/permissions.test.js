import { expect, test } from "bun:test";
import { mkdtemp, writeFile, rm, realpath } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Permissions } from "../permissions.js";

const request = (threadId, toolCallId, kind, paths = []) =>
  ({ threadId, toolCallId, kind, paths, tool: kind === "exec" ? "bash" : kind, input: {} });

test("holds a file through the turn and calculates its change in the core", async () => {
  const root = await mkdtemp(join(tmpdir(),"filo-lock-"));
  try {
    const path = join(await realpath(root),"shared.txt");
    await writeFile(path,"before\n");
    const permissions = new Permissions();
    const signal = new AbortController().signal;
    const a = { threadId:"a", cwd:root, startedAt:1 };
    const b = { threadId:"b", cwd:root, startedAt:1 };
    const first = request("a","call-a","write",[path]);
    const second = request("b","call-b","write",[path]);
    expect(permissions.evaluate(a,first).decision).toBe("ask");
    expect(await permissions.allow(a,first,null,signal,()=>{})).toEqual({decision:"allow"});
    let state;
    const secondResult = permissions.allow(b,second,null,signal,status => {state=status;});
    expect(state).toBe("file-lock");
    expect((await permissions.allow(b,request("b","read","read",[path]),null,signal,()=>{})).annotate)
      .toContain("需求 a");
    await writeFile(path,"after\nextra\n");
    expect(permissions.complete({...first,fileChange:{add:100,del:100}}).fileChange)
      .toEqual({path,add:2,del:1});
    expect(permissions.files.held("a")).toEqual([path]);
    await new Promise(resolve => setTimeout(resolve,2));
    permissions.releaseThread(a);
    expect(await secondResult).toMatchObject({decision:"deny"});
  } finally {
    await rm(root,{recursive:true,force:true});
  }
});

test("releases an exec slot and skips a cancelled waiter", async () => {
  const permissions = new Permissions({limit:1});
  const a = {threadId:"a"}, b={threadId:"b"}, c={threadId:"c"};
  const first = request("a","first","exec");
  const second = request("b","second","exec");
  const third = request("c","third","exec");
  const control = new AbortController();
  const signal = new AbortController().signal;
  expect(await permissions.allow(a,first,null,signal,()=>{})).toEqual({decision:"allow"});
  const waiting = [];
  const cancelled = permissions.allow(b,second,null,control.signal,reason=>waiting.push(reason));
  const survivor = permissions.allow(c,third,null,signal,reason=>waiting.push(reason));
  expect(waiting).toEqual(["command-limit","command-limit"]);
  control.abort();
  expect(await cancelled).toBeNull();
  permissions.complete(first);
  expect(await survivor).toEqual({decision:"allow"});
  permissions.complete(third);
});

test("changing the command limit drains in order, lets running commands finish and restores the default", async () => {
  const permissions = new Permissions({ limit: 1 });
  const configure = commandLimit => permissions.configure({ projects: new Map(), commandLimit });
  const signal = new AbortController().signal;
  const commands = ["a", "b", "c"].map(id => request(id, id, "exec"));
  const started = [];
  const run = async command => {
    await permissions.allow({ threadId: command.threadId }, command, null, signal, () => {});
    started.push(command.threadId);
  };
  await run(commands[0]);
  const second = run(commands[1]);
  const third = run(commands[2]);
  configure(2);
  await Bun.sleep(0);
  expect(started).toEqual(["a", "b"]);
  configure(0);
  permissions.complete(commands[0]);
  await Bun.sleep(0);
  expect(started).toEqual(["a", "b"]);
  permissions.complete(commands[1]);
  await Promise.all([second, third]);
  expect(started).toEqual(["a", "b", "c"]);
  permissions.complete(commands[2]);
});

test("cancelling a file-lock request removes the waiter without acquiring the file", async () => {
  const permissions = new Permissions();
  const path = join(tmpdir(),"synthetic-lock-target");
  const a = {threadId:"a"}, b={threadId:"b"};
  const first = request("a","first","write",[path]);
  const second = request("b","second","write",[path]);
  const signal = new AbortController().signal;
  const abort = new AbortController();
  await permissions.allow(a,first,null,signal,()=>{});
  const pending = permissions.allow(b,second,null,abort.signal,()=>{});
  abort.abort();
  expect(await pending).toBeNull();
  permissions.releaseThread(a);
  expect(permissions.files.held("b")).toEqual([]);
});

test("a queued writer sees the current file owner even after the lock changes hands", async () => {
  const root = await realpath(tmpdir());
  const path = join(root, "shared-target.txt");
  const rules = new Permissions();
  const signal = new AbortController().signal;
  const waits = [];
  const write = id => rules.allow({ threadId: id, cwd: root, name: "Job " + id, startedAt: 1 },
    request(id, "write", "write", [path]), null, signal,
    (state, lock) => waits.push({ id, state, lock }));
  await write("a");
  const b = write("b"), c = write("c");
  try {
    const heldBy = id => ({ holderId: id, title: "Job " + id, path: "shared-target.txt" });
    expect(waits).toEqual([{ id: "b", state: "file-lock", lock: heldBy("a") },
      { id: "c", state: "file-lock", lock: heldBy("a") }]);
    rules.releaseThread({ threadId: "a" });
    await b;
    expect(waits.at(-1)).toEqual({ id: "c", state: "file-lock", lock: heldBy("b") });
    rules.releaseThread({ threadId: "b" });
    await c;
    expect(waits).toHaveLength(3);
  } finally {
    for (const threadId of ["a", "b", "c"]) rules.releaseThread({ threadId });
  }
});

test("session grants are restricted to their own scope and do not cover protected folders", () => {
  const rules = new Permissions();
  const cwd = join(process.cwd(), "one");
  const sibling = join(process.cwd(), "two");
  const thread = {threadId:"a", cwd, approval:"ask"};
  const writeAt = path => ({...request("a","write","write",[path]),input:{path}});
  if (process.platform !== "win32") {
    rules.configure({ projects:new Map([["other",{cwd:sibling}]]), workspaceRoot:process.cwd() });
    const outside = writeAt(join(sibling,"sub","example.txt"));
    expect(rules.evaluate(thread,outside).scope).toMatchObject({scope:"outside",grants:[sibling]});
    thread.grantedDirectories = new Set([sibling]);
    expect(rules.evaluate(thread,outside)).toEqual({decision:"ask"});
    const command = {...request("a","command","exec"), input:{command:"mv '../two' '../renamed'"}};
    expect(rules.evaluate(thread,command).scope.scope).toBe("root");
    thread.approval="plan";
    expect(rules.evaluate(thread,outside).decision).toBe("deny");
    expect(rules.evaluate(thread,command).decision).toBe("deny");
  }
});
