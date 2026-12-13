// File locks between requirements: the app's lock table (src/lib/fileLocks.js) and the agent hook
// (src-tauri/desktop/file-locks.js). The dispatcher wiring is in dispatch.test.js.
import { expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createFileLocks } from "../src/lib/fileLocks.js";
import { installFileLocks, lockPath, readWarning } from "../src-tauri/desktop/file-locks.js";

const tick = () => new Promise(r => setTimeout(r, 0));
function clock() {
  let t = 1000;
  return () => ++t;
}
const A = { id: "a", title: "首页", since: 0 }, B = { id: "b", title: "登录", since: 0 };

test("a file stays with the requirement that changes it until that requirement ends", async () => {
  const locks = createFileLocks({ now: clock() });
  expect(await locks.acquire(A, "/p/x.js")).toEqual({ ok: true });
  expect(await locks.acquire(A, "/p/x.js")).toEqual({ ok: true }); // its own lock again
  expect(await locks.acquire(B, "/p/y.js")).toEqual({ ok: true }); // other files run in parallel

  let got = null;
  locks.acquire(B, "/p/x.js").then(r => { got = r; });
  await tick();
  expect(got).toBeNull();
  expect(locks.waiting("b")).toEqual([{ path: "/p/x.js", holder: A }]);
  // Reading is never blocked, but says who holds the file.
  expect(locks.read(B, "/p/x.js")).toEqual({ lockedBy: "需求 a「首页」" });
  expect(locks.read(A, "/p/x.js")).toEqual({});

  locks.release("a");
  await tick();
  // B read x while A was still changing it, so it must read it again.
  expect(got).toEqual({ ok: true, changed: "需求 a「首页」" });
  expect(locks.held("b").sort()).toEqual(["/p/x.js", "/p/y.js"]);
  expect(locks.waiting("b")).toEqual([]);
  expect(await locks.acquire(B, "/p/x.js")).toEqual({ ok: true }); // told once
});

test("a file read after the other requirement let it go needs no second read", async () => {
  const locks = createFileLocks({ now: clock() });
  await locks.acquire(A, "/p/x.js");
  locks.release("a");
  locks.read(B, "/p/x.js");
  expect(await locks.acquire(B, "/p/x.js")).toEqual({ ok: true });
  // A requirement dispatched after the change has fresh content too.
  const C = { id: "c", title: "后来", since: Number.MAX_SAFE_INTEGER };
  locks.release("b");
  expect(await locks.acquire(C, "/p/x.js")).toEqual({ ok: true });
});

test("a wait that would close a cycle is refused at once", async () => {
  const locks = createFileLocks({ now: clock() });
  const C = { id: "c", title: "设置", since: 0 };
  await locks.acquire(A, "/p/x.js");
  await locks.acquire(B, "/p/y.js");
  await locks.acquire(C, "/p/z.js");
  locks.acquire(A, "/p/y.js"); // a waits for b
  locks.acquire(B, "/p/z.js"); // b waits for c
  const refused = await locks.acquire(C, "/p/x.js"); // c -> a -> b -> c
  expect(refused.ok).toBe(false);
  expect(refused.reason).toContain("需求 a「首页」正在修改 `/p/x.js`");
  expect(refused.reason).toContain("互相等待");
  expect(locks.waiting("c")).toEqual([]);
});

test("a requirement that ends drops its own waits and wakes the next in line", async () => {
  const locks = createFileLocks({ now: clock() });
  const C = { id: "c", title: "设置", since: 0 };
  await locks.acquire(A, "/p/x.js");
  const fromB = locks.acquire(B, "/p/x.js");
  let fromC = null;
  locks.acquire(C, "/p/x.js").then(r => { fromC = r; });
  locks.release("b"); // stopped while waiting
  expect(await fromB).toEqual({ ok: false, reason: "需求已结束。" });
  locks.release("a");
  await tick();
  expect(fromC.ok).toBe(true);
  expect(locks.held("c")).toEqual(["/p/x.js"]);
});

test("lock paths are absolute with symlinks resolved, also for new files", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "filo-lock-"));
  try {
    writeFileSync(path.join(dir, "a.js"), "1");
    const real = realpathSync.native(dir);
    expect(lockPath("a.js", dir)).toBe(path.join(real, "a.js"));
    expect(lockPath("new.js", dir)).toBe(path.join(real, "new.js"));
    expect(lockPath("/nowhere/x.js", dir)).toBe("/nowhere/x.js");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("the agent hook waits for the lock before a change and warns on a held file's read", async () => {
  const handlers = {};
  installFileLocks({ on: (e, f) => (handlers[e] ||= []).push(f) });
  const asked = [];
  let answer = {};
  const ctx = { hasUI: true, cwd: "/p", ui: { input: async title => { asked.push(JSON.parse(title)); return JSON.stringify(answer); } } };
  const call = (toolName, input) => handlers.tool_call[0]({ toolName, input }, ctx);
  const result = (toolName, input, content) => handlers.tool_result[0]({ toolName, input, content, isError: false }, ctx);

  expect(await call("bash", { command: "ls" })).toBeUndefined();
  expect(asked).toEqual([]);
  answer = { ok: true };
  expect(await call("edit", { path: "src/a.js" })).toBeUndefined();
  expect(asked.at(-1)).toEqual({ piDesktopLock: 1, op: "write", path: "/p/src/a.js" });
  answer = { ok: true, changed: "需求 a「首页」" };
  const stale = await call("write", { path: "src/a.js" });
  expect(stale.block).toBe(true);
  expect(stale.reason).toContain("`src/a.js` 刚被需求 a「首页」改过");
  answer = { ok: false, reason: "两边互相等待" };
  expect(await call("edit", { path: "src/a.js" })).toEqual({ block: true, reason: "两边互相等待" });

  answer = {};
  expect(await result("read", { path: "src/b.js" }, [{ type: "text", text: "code" }])).toBeUndefined();
  expect(asked.at(-1)).toEqual({ piDesktopLock: 1, op: "read", path: "/p/src/b.js" });
  answer = { lockedBy: "需求 a「首页」" };
  const warned = await result("read", { path: "src/b.js" }, [{ type: "text", text: "code" }]);
  expect(warned.content).toEqual([{ type: "text", text: readWarning("需求 a「首页」") }, { type: "text", text: "code" }]);
  expect(await result("grep", { pattern: "x" }, [])).toBeUndefined();

  // A cancelled wait (the requirement was stopped) does not run the change.
  ctx.ui.input = async () => undefined;
  expect((await call("edit", { path: "src/a.js" })).block).toBe(true);
});
