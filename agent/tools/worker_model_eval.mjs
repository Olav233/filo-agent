// Does the project lead hand real requests to the right model on the user's list? Runs each case in its own
// core and project, with a scripted hub that hands the request on word for word.
//   bun agent/tools/worker_model_eval.mjs [--live http://127.0.0.1:4790/v1] [--only cards,due] [--out file.json]
// Without --live a script answers, which checks the driver and the scoring for free. Runs inside a
// macOS sandbox: models may write only to the temporary folder and reach only this machine.
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, writeFile, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { Core } from "../../core/core.js";
import { cases, files, judge, models, spare } from "./worker_model_cases.mjs";

const { values: opts } = parseArgs({ options: { live: { type: "string" }, only: { type: "string" }, out: { type: "string" } } });
const repo = resolve(import.meta.dir, "../..");
if (!process.env.FILO_EVAL_ROOT) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "filo-work-eval-")));
  await mkdir(join(root, "home"));
  const home = homedir(), q = JSON.stringify;
  const profile = `(version 1)(allow default)
(deny file-write*)(allow file-write* (subpath ${q(root)}) (subpath "/dev"))
(deny file-read-data (subpath ${q(home)}))(allow file-read-data (literal ${q(repo)}) (literal ${q(join(repo, "agent"))}) (subpath ${q(join(repo, "core"))}) (literal ${q(join(repo, "app"))}) (literal ${q(join(repo, "app/src-tauri"))}) (subpath ${q(join(repo, "app/src-tauri/desktop"))}) (subpath ${q(join(repo, "agent/target/debug"))}) (literal ${q(await realpath(process.execPath))}) (subpath ${q(dirname(dirname(await realpath(Bun.which("node")))))}))
(allow file-read-data (literal ${q(home)}) (literal ${q(join(repo, "agent/tools"))}) (literal ${q(join(repo, "agent/tools/worker_model_eval.mjs"))}) (literal ${q(join(repo, "agent/tools/work_type_cases.mjs"))}) (literal ${q(join(repo, "agent/tools/work_type_cases_2.mjs"))}) (literal ${q(join(repo, "agent/tools/worker_model_cases.mjs"))}))
(deny process-exec (literal "/usr/bin/security") (literal "/usr/bin/open") (literal "/usr/bin/osascript") (literal "/bin/launchctl"))
(deny mach-lookup (global-name "com.apple.SecurityServer") (global-name "com.apple.securityd.xpc"))
(deny network*)(allow network* (local ip "localhost:*"))(allow network-outbound (remote ip "localhost:*"))`;
  const run = spawnSync("/usr/bin/sandbox-exec", ["-p", profile, process.execPath, import.meta.path, ...process.argv.slice(2).filter((value, at, all) => value !== "--out" && all[at - 1] !== "--out")],
    { cwd: root, stdio: ["ignore", "pipe", "inherit"], encoding: "utf8", maxBuffer: 1 << 26,
      env: { PATH: `${dirname(await realpath(Bun.which("node")))}:/usr/bin:/bin`, HOME: join(root, "home"), TMPDIR: root, FILO_EVAL_ROOT: root, LANG: "zh_CN.UTF-8" } });
  const [log = "", json] = (run.stdout ?? "").split("\u0000");
  process.stdout.write(log);
  if (json && opts.out) await writeFile(resolve(opts.out), json);
  if (!json && opts.out) {
    // Keep completed rows even if the sandboxed process stalls during teardown.
    const results = [];
    for (const task of cases) {
      const checkpoint = Bun.file(join(root, task.id, "result.json"));
      if (await checkpoint.exists()) results.push(await checkpoint.json());
    }
    if (results.length) await writeFile(resolve(opts.out + ".partial"), JSON.stringify({ live: !!opts.live, results }, null, 2), { flag: "wx" });
  }
  await rm(root, { recursive: true, force: true });
  process.exit(run.status ?? 1);
}

const live = opts.live && new URL(opts.live);
if (live && (live.protocol !== "http:" || live.hostname !== "127.0.0.1")) throw Error("Use --live http://127.0.0.1:PORT/v1");
const root = process.env.FILO_EVAL_ROOT;
const text = message => typeof message?.content === "string" ? message.content : (message?.content ?? []).map(part => part.text ?? "").join("\n");
const stream = delta => new Response([{ choices: [{ index: 0, delta, finish_reason: null }] },
  { choices: [{ index: 0, delta: {}, finish_reason: delta.tool_calls ? "tool_calls" : "stop" }] }]
  .map(frame => "data: " + JSON.stringify(frame) + "\n\n").join("") + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
const call = (name, args) => stream({ tool_calls: [{ index: 0, id: "c" + Math.random().toString(36).slice(2), type: "function", function: { name, arguments: JSON.stringify(args) } }] });

async function run(task) {
  const dir = join(root, task.id), project = join(dir, "todo"), asked = [], requests = {}, plans = [];
  let reminders = 0;
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(project, path)), { recursive: true });
    await writeFile(join(project, path), content);
  }
  const label = id => id === spare.model ? spare.name : id;
  const steps = [["update_plan", { steps: [...task.expected.map(id => ({ title: task.title, status: "pending", model: label(id) })), { title: "验收", status: "pending", model: "other" }] }],
    ...task.expected.map(id => ["run_worker", { model: label(id), kind: id === "delta" ? "readonly" : "modify", task: task.ask }])];
  let sent = 0;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 255, async fetch(request) {
    const body = await request.json(), last = body.messages.at(-1);
    if (/conversation title/.test(text(body.messages[0]))) return stream({ content: task.title });
    if (body.model === "hub") {
      const user = text(last).match(/filo-user:[0-9a-f]{24}/)?.[0];
      return last.role === "tool" || !user ? stream({ content: "已交给项目处理。" }) : call("propose_requirement",
        { project: "todo", title: task.title, requirement: task.ask, confidence: "high", userMessageIds: [user] });
    }
    requests[body.model] = (requests[body.model] ?? 0) + 1;
    if (body.model === "lead") {
      // What the lead called each step, and whether the core had to remind it.
      const calls = body.messages.flatMap(message => message.tool_calls ?? []).filter(item => item.function.name === "update_plan");
      plans.splice(0, plans.length, ...calls.map(item => {
        try { return JSON.parse(item.function.arguments).steps.map(step => `${step.title}（${step.model ?? "未标"}，${step.status}）`); }
        catch { return ["无法解析"]; }
      }));
      reminders = body.messages.filter(message => message.role === "tool" && /^步骤已更新。.*该由用户指定的模型来做/.test(text(message))).length;
    }
    if (!live) {
      if (body.model !== "lead") return stream({ content: "完成。" });
      return sent < steps.length ? call(...steps[sent++]) : stream({ content: "已完成。" });
    }
    // One runaway case must not use up the budget of the others.
    if (++sent > 80) return Response.json({ error: { message: "request limit of this case" } }, { status: 400 });
    const reply = await fetch(live.href.replace(/\/$/, "") + "/chat/completions", { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify(body), signal: request.signal });
    return new Response(reply.body, { status: reply.status, headers: { "content-type": reply.headers.get("content-type") ?? "application/json" } });
  } });
  const model = id => ({ provider: "eval", id });
  const core = new Core({ binary: join(repo, "agent/target/debug/filo-agent"), dataDir: join(dir, "core"), sessionsDir: join(dir, "sessions") });
  const started = Date.now();
  try {
    await core.start();
    await core.call("host/runtime/configure", { dispatch: { hub: { cwd: dir, model: model("hub") }, leadModel: model("lead"), workerModel: model("worker"),
      hubDispatch: "auto", approvalMode: "full", projects: [{ id: "todo", name: "待办应用", cwd: project }],
      modelPreferences: { workers: task.pool.map(({ id, ...entry }) => ({ model: model(id), ...entry })) } },
    providers: [{ id: "eval", api: "openai-completions", baseUrl: server.url.toString(), token: "x", headers: {},
      models: ["hub", "lead", "worker", ...models, spare.model].map(id => ({ id, name: id === spare.model ? spare.name : id,
        contextWindow: 128000, maxTokens: 4096, input: ["text"], cost: {}, thinkingLevelMap: {} })) }] });
    await core.call("ui/thread/start", { threadId: "hub", role: "hub" });
    await core.call("ui/turn/start", { threadId: "hub", input: [{ type: "text", text: task.ask }], context: { sections: {} } });
    let row;
    while (Date.now() - started < 300_000) {
      const view = await core.call("ui/subscribe", {});
      for (const request of view.requests ?? []) if (request.question && !asked.some(item => item.id === request.id)) {
        asked.push({ id: request.id, text: request.question.text });
        await core.call("ui/request/answer", { id: request.id, result: { action: "skip" } }).catch(() => {});
      }
      row = view.requirements[0];
      if (row && !["queued", "starting", "running"].includes(row.status)) break;
      await Bun.sleep(200);
    }
    const workers = (row?.workers ?? []).map(({ picked, named, model, kind, title, status }) => ({ picked, named, model, kind, title, status }));
    const edits = (row?.initialChanges ?? []).filter(file => file.by.includes("主控")).map(file => file.path.replace(project + "/", ""));
    const verdict = judge(task, { workers, edits: edits.length, status: row?.status });
    const result = { id: task.id, ask: task.ask, expected: task.expected, ...verdict, status: row?.status, workers, leadEdits: edits,
      asked: asked.map(item => item.text), plans, reminders, requests, seconds: Math.round((Date.now() - started) / 1000) };
    if (live) await writeFile(join(dir, "result.json"), JSON.stringify(result));
    return result;
  } finally {
    // Bound cleanup only after the verdict. Never wait indefinitely for a
    // downstream streaming client that already exited.
    let timer;
    const deadline = new Promise(resolve => {
      timer = setTimeout(() => { console.error("Cleanup timeout:", task.id); resolve(); }, 6000);
    });
    try {
      await Promise.race([core.stop().catch(() => {}), deadline]);
      await Promise.race([server.stop(true).catch(() => {}), deadline]);
    } finally { clearTimeout(timer); }
  }
}

const chosen = cases.filter(task => !opts.only || opts.only.split(",").includes(task.id));
const results = [], queue = [...chosen];
await Promise.all([1, 2, 3].map(async () => {
  for (let task; (task = queue.shift());) {
    const result = await run(task).catch(error => ({ id: task.id, pass: false, error: String(error?.message ?? error) }));
    results.push(result);
    console.log(`${result.pass ? "分对" : "分错"} ${result.id}: 应为 ${task.expected.join("+") || "不派"}，实际 ${result.got?.join("+") || "没派"}${result.leadEdits?.length ? `，主控改了 ${result.leadEdits.join("、")}` : ""}，${result.status ?? result.error}，${result.seconds ?? 0} 秒`);
  }
}));
results.sort((a, b) => cases.findIndex(task => task.id === a.id) - cases.findIndex(task => task.id === b.id));
const count = check => results.filter(check).length, sum = key => results.reduce((total, result) => total + (result[key] ?? 0), 0);
const home = chosen.filter(task => !task.expected.length).map(task => task.id);
console.log(`派对 ${count(result => result.pass)}/${results.length}；不该派的没派 ${count(result => home.includes(result.id) && result.sent === 0)}/${home.length}；派出的子任务模型用对 ${sum("right")}/${sum("sent")}；完成 ${count(result => result.finished)}/${results.length}`);
process.stdout.write("\u0000" + JSON.stringify({ live: !!live, results }, null, 2));
