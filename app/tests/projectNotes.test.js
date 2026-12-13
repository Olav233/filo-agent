import { expect, test } from "bun:test";
import { briefMessage, createNoteQueue, describeFromFiles, describeProject, parseNote } from "../src/lib/projectNotes.js";

function storage() {
  const data = {};
  return { getItem: k => data[k] ?? null, setItem: (k, v) => { data[k] = String(v); }, data };
}

/** A fake workspace: projects keyed by path, briefs per path, and a model that answers with `reply(message)`. */
function workspace({ projects, briefs, reply = () => '{"description":"订单后台","aliases":["后台"]}' }) {
  const calls = { index: 0, prompts: [], saved: [] };
  const deps = {
    storage: storage(),
    cwd: "/hub",
    timeout: 1000,
    async workspaceIndex() { calls.index++; return Object.values(projects).map(p => ({ ...p })); },
    async workspaceConfig() { return { root: "/w" }; },
    async projectBrief(path) { return briefs[path]; },
    async saveProjectNote(path, description, aliases, source, force) {
      const p = projects[path];
      if (!force && p.description) return false;
      Object.assign(p, { description, aliases, source });
      calls.saved.push({ path, description, source, force });
      return true;
    },
    createClient() {
      let listener = null;
      return {
        onRecord(cb) { listener = cb; return () => { listener = null; }; },
        async start(opts) { expect(opts.mode).toBe("note"); },
        async send(type, { message }) {
          calls.prompts.push(message);
          setTimeout(() => {
            listener?.({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: reply(message) }] } });
            listener?.({ type: "agent_settled" });
          }, 1);
        },
        async dispose() {},
      };
    },
  };
  return { deps, calls };
}

const brief = (name, extra = {}) => ({ name, readme: "# x\n订单接口", manifest: "", entries: ["README.md"], empty: false, stable: true, ...extra });

test("the queue describes new settled projects once, and leaves the rest alone", async () => {
  const projects = {
    "/w/api": { path: "/w/api", name: "api", description: "", aliases: [] },
    "/w/done": { path: "/w/done", name: "done", description: "已有说明", aliases: [] },
    "/w/off": { path: "/w/off", name: "off", description: "", aliases: [], excluded: true },
    "/w/gone": { path: "/w/gone", name: "gone", description: "", aliases: [], missing: true },
    "/w/blank": { path: "/w/blank", name: "blank", description: "", aliases: [] },
  };
  const briefs = { "/w/api": brief("api"), "/w/blank": brief("blank", { empty: true, entries: [] }) };
  const { deps, calls } = workspace({ projects, briefs });
  const described = [];
  const busy = [];
  const q = createNoteQueue({ ...deps, onDescribed: n => described.push(...n), onBusy: b => busy.push(b) });
  await q.align({ force: true });
  await q.idle();
  expect(calls.saved).toEqual([{ path: "/w/api", description: "订单后台", source: "generated", force: false }]);
  expect(described.map(n => n.path)).toEqual(["/w/api"]);
  expect(calls.prompts[0]).toContain("项目文件夹：api");
  expect(busy.at(-1)).toEqual([]);
  // Tried once: a second pass does not ask again, the empty folder is checked again but costs no model call.
  await q.align({ force: true });
  await q.idle();
  expect(calls.prompts).toHaveLength(1);
});

test("a folder still being copied in is described once it settles", async () => {
  const projects = { "/w/new": { path: "/w/new", name: "new", description: "", aliases: [] } };
  const briefs = { "/w/new": brief("new", { stable: false }) };
  const { deps, calls } = workspace({ projects, briefs });
  const q = createNoteQueue({ ...deps, settleDelay: 20 });
  await q.align({ force: true });
  await q.idle();
  expect(calls.prompts).toHaveLength(0);
  briefs["/w/new"].stable = true;
  await Bun.sleep(60); // the queue looks again on its own
  await q.idle();
  expect(projects["/w/new"].description).toBe("订单后台");
});

test("align is throttled unless forced, and wait returns the fresh list", async () => {
  let t = 0;
  const projects = { "/w/a": { path: "/w/a", name: "a", description: "", aliases: [] } };
  const { deps, calls } = workspace({ projects, briefs: { "/w/a": brief("a") } });
  const q = createNoteQueue({ ...deps, now: () => t });
  const first = await q.align({ force: true, wait: 2000 });
  expect(first[0].description).toBe("订单后台");
  const before = calls.index;
  t = 1000;
  await q.align();
  expect(calls.index).toBe(before);
  t = 10000;
  await q.align();
  expect(calls.index).toBe(before + 1);
});

test("generated notes never replace a description unless forced", async () => {
  const projects = { "/w/a": { path: "/w/a", name: "a", description: "手写的", aliases: [] } };
  const { deps } = workspace({ projects, briefs: { "/w/a": brief("a") } });
  expect((await describeFromFiles("/w/a", deps)).status).toBe("kept");
  expect(projects["/w/a"].description).toBe("手写的");
  expect((await describeFromFiles("/w/a", deps, { force: true })).status).toBe("saved");
  expect(projects["/w/a"].description).toBe("订单后台");
});

test("an empty folder falls back to its conversation", async () => {
  const projects = { "/w/a": { path: "/w/a", name: "a", description: "", aliases: [] } };
  const { deps, calls } = workspace({ projects, briefs: { "/w/a": brief("a", { empty: true }) } });
  expect((await describeFromFiles("/w/a", deps)).status).toBe("empty");
  const messages = [{ role: "user", content: "做一个订单导出工具" }, { role: "assistant", content: "好的" }];
  const note = await describeProject("/w/a", messages, deps);
  expect(note.description).toBe("订单后台");
  expect(calls.prompts[0]).toContain("做一个订单导出工具");
  expect(await describeProject("/w/a", messages, deps)).toBeNull(); // tried once
  projects["/w/a"].description = "手写的";
  expect((await describeProject("/w/a", messages, deps, { force: true })).description).toBe("订单后台");
});

test("an unreadable reply saves nothing", async () => {
  const projects = { "/w/a": { path: "/w/a", name: "a", description: "", aliases: [] } };
  const { deps, calls } = workspace({ projects, briefs: { "/w/a": brief("a") }, reply: () => "我不确定" });
  expect((await describeFromFiles("/w/a", deps)).status).toBe("failed");
  expect(calls.saved).toHaveLength(0);
  expect(parseNote('{"description":"","aliases":[]}')).toEqual({ description: "", aliases: [] });
  expect(briefMessage(brief("a", { manifest: "package.json:\n{}" }))).toContain("清单文件 package.json");
});

test("a blank file-based reply falls back to a recent conversation, then a factual document note", async () => {
  const projects = { "/paper": { path: "/paper", name: "论文", description: "", registered: true } };
  const { deps, calls } = workspace({
    projects,
    briefs: { "/paper": brief("论文", { readme: "", entries: ["初稿.docx"] }) },
    reply: prompt => prompt.includes("对话节选") ? '{"description":"可信数据空间论文稿件","aliases":[]}' : '{"description":"","aliases":[]}',
  });
  deps.storage.setItem("pi.desktop.describedFiles", JSON.stringify({ "/paper": Date.now() }));
  deps.readLatestMessages = async () => [{ role: "user", content: "整理可信数据空间论文" }];
  const q = createNoteQueue(deps);
  await q.align({ force: true });
  await q.idle();
  expect(calls.prompts).toHaveLength(2);
  expect(projects["/paper"].description).toBe("可信数据空间论文稿件");

  deps.readLatestMessages = async () => [];
  const kept = await describeFromFiles("/paper", deps, { force: true, hasDescription: true });
  expect(kept.status).toBe("insufficient");
  expect(projects["/paper"].description).toBe("可信数据空间论文稿件");
  projects["/paper"].description = "";
  expect(await describeFromFiles("/paper", deps)).toMatchObject({
    status: "saved", note: { description: "「论文」相关的文档资料。", aliases: [] },
  });
});

test("provider failure exposes the HTTP status and never saves a fallback description", async () => {
  const projects = { "/paper": { path: "/paper", name: "论文", description: "", registered: true } };
  const { deps, calls } = workspace({ projects, briefs: { "/paper": brief("论文", { entries: ["初稿.docx"] }) } });
  deps.createClient = () => {
    let record;
    return {
      onRecord(fn) { record = fn; return () => {}; },
      async start() {},
      async send() {
        record({ type: "message_end", message: { role: "assistant", stopReason: "error" } });
        record({ type: "agent_settled", modelError: '首选模型 fixture/local：401: {"message":"private response"}；未配置兜底模型。' });
        return { disposition: "started" };
      },
      async dispose() {},
    };
  };
  await expect(describeFromFiles("/paper", deps)).rejects.toThrow("项目说明的模型请求失败（HTTP 401）。");
  expect(calls.saved).toHaveLength(0);
});

test("nothing is described before there is a model to ask", async () => {
  let ready = false;
  const projects = { "/w/a": { path: "/w/a", name: "a", description: "", aliases: [] } };
  const { deps, calls } = workspace({ projects, briefs: { "/w/a": brief("a") } });
  const q = createNoteQueue({ ...deps, ready: () => ready });
  await q.align({ force: true });
  await q.idle();
  expect(calls.prompts).toHaveLength(0);
  ready = true;
  await q.align(); // throttled: reuses the list it has
  await q.idle();
  expect(projects["/w/a"].description).toBe("订单后台");
});

test("new folders are reported once settled, never described or registered on their own", async () => {
  const projects = {
    "/w/new": { path: "/w/new", name: "new", description: "", aliases: [], registered: false },
    "/w/copying": { path: "/w/copying", name: "copying", description: "", aliases: [], registered: false },
    "/w/blank": { path: "/w/blank", name: "blank", description: "", aliases: [], registered: false },
  };
  const briefs = { "/w/new": brief("new"), "/w/copying": brief("copying", { stable: false }), "/w/blank": brief("blank", { empty: true, entries: [] }) };
  const { deps, calls } = workspace({ projects, briefs });
  const reports = [];
  const q = createNoteQueue({ ...deps, settleDelay: 20, onFound: (found, pending) => reports.push({ found, pending }) });
  await q.align({ force: true });
  await q.idle();
  expect(reports[0].found).toEqual([{ path: "/w/new", name: "new", empty: false }, { path: "/w/blank", name: "blank", empty: true }]);
  expect(reports[0].pending).toEqual(["/w/new", "/w/copying", "/w/blank"]);
  expect(calls.prompts).toHaveLength(0);
  expect(calls.saved).toHaveLength(0);
  // The copying folder settles: the queue looks again and reports it.
  briefs["/w/copying"].stable = true;
  await Bun.sleep(60);
  await q.idle();
  expect(reports.at(-1).found.map(f => f.name)).toContain("copying");
  // Even a forced description cannot turn an unregistered conversation into a project.
  const messages = [{ role: "user", content: "做一个订单导出工具" }];
  expect(await describeProject("/w/blank", messages, deps)).toBeNull();
  expect(await describeProject("/w/blank", messages, deps, { force: true })).toBeNull();
  expect(calls.prompts).toHaveLength(0);
  projects["/w/new"].registered = true;
  expect((await describeFromFiles("/w/new", deps, { force: true })).status).toBe("saved");
});
