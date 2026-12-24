// The lock table between requirements. How tool calls use it is in permissions.test.js.
import { expect, test } from "bun:test";
import { createFileLocks } from "../file-locks.js";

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
