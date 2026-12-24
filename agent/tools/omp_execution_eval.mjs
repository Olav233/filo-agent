// oh-my-pi 19.8.11 companion to execution_eval.mjs. Drives the installed binary over RPC in a macOS sandbox:
// temporary home and project, writes only there, network only to this machine. It never reads ~/.omp.
//   bun agent/tools/omp_execution_eval.mjs --full --mixed [--live http://127.0.0.1:PORT/v1 --model NAME]
import { spawn, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";
import { flags, fixtureTools, validate, measured, mock } from "./eval_meter.mjs";
import { redundantFailures, scriptedReply } from "./execution_cases.mjs";

const { values: opts } = parseArgs({ options: { ...flags, mixed: { type: "boolean" }, project: { type: "boolean" }, quality: { type: "boolean" },
  ...Object.fromEntries(["omp", "case", "live", "model", "window", "max-tokens", "max-requests", "repeat"].map(k => [k, { type: "string" }])) } });
if (!opts.full || !!opts.mixed === !!opts.project || opts.robust || opts.pressure || opts["probe-ls"])
  throw Error("Use --full with --mixed [--holdout] or --project");
const omp = await realpath(opts.omp ?? "/opt/homebrew/bin/omp");
const version = spawnSync(omp, ["--version"], { encoding: "utf8", env: { PATH: "/usr/bin:/bin", HOME: tmpdir() } }).stdout.trim();
if (!/\b19\.8\.11$/.test(version)) throw Error("This driver checks the RPC frames and tools of omp 19.8.11, found " + version);
const live = opts.live && new URL(opts.live);
if (!!live !== !!opts.model || live && (live.protocol !== "http:" || live.hostname !== "127.0.0.1" ||
    live.username || live.password || live.search || live.hash))
  throw Error("Supply --live http://127.0.0.1:PORT/v1 --model NAME together, or omit both for local replay");
validate(opts, live);
function integer(key, fallback, min, max) {
  const value = Number(opts[key] ?? fallback);
  if (!Number.isInteger(value) || value < min || value > max) throw Error("Invalid --" + key);
  return value;
}
const contextWindow = integer("window", 131072, 2048, 1000000);
const maxTokens = integer("max-tokens", 4096, 1, contextWindow - 1);
const budget = integer("max-requests", opts.project ? 96 : 24, 1, 500);
const repeat = integer("repeat", 1, 1, 100);
const project = opts.project ? await import("./project_cases.mjs") : null;
const mixed = opts.holdout ? await import("./heldout_cases.mjs") : opts.mixed ? await import("./mixed_cases.mjs") : null;
const cases = mixed?.cases ?? project.projectCases;
const selected = opts.case ? opts.case.split(",").map(id => cases.find(t => t.id === id)) : cases;
if (selected.includes(undefined)) throw Error("Choose from " + cases.map(t => t.id).join(","));
const modelId = "deepseek-flash";
if (live && opts.model !== modelId) throw Error("omp's request rules are resolved for " + modelId);
const backend = live ? null : await mock(Number(opts.delay ?? 0));

// omp has no ls: read lists a directory, and glob takes the place of find.
const toolsFor = task => fixtureTools(task).includes("bash") ? ["read", "bash", "edit", "write"] : ["read", "grep", "glob"];
// The scripted model writes Pi's edit arguments. omp's default edit mode takes one text block.
const translate = ([name, args]) => name !== "edit" ? [name, args] : [name, { input: `@@:open ${args.path}\n` +
  args.edits.map(e => `@@:find\n${e.oldText.replace(/\n$/, "")}\n@@:rep\n${e.newText.replace(/\n$/, "")}\n`).join("") }];
// Every file a call names, without omp's line selectors. An unknown shape gives null and is denied.
function targets(tool, input) {
  if (tool === "edit") {
    const paths = typeof input.input === "string" ? [...input.input.matchAll(/^@@:open\s+(.+?)\s*$/gm)].map(m => m[1]) : [];
    return paths.length ? paths : null;
  }
  const value = input.path ?? input.paths ?? (["grep", "glob"].includes(tool) ? "." : null);
  const list = Array.isArray(value) ? value : typeof value === "string" ? [value] : null;
  return list?.map(p => p.replace(/(?::(?:raw|[-+\d,]+))+$/, "")) ?? null;
}
// The extension asks this process about every call before omp runs it. An error or timeout blocks the call.
const extension = url => `export default function (pi) {
  pi.on("tool_call", async event => {
    const reply = await fetch(${JSON.stringify(url)}, { method: "POST", body: JSON.stringify({ id: event.toolCallId, tool: event.toolName, input: event.input }) });
    const verdict = await reply.json();
    return verdict.allow ? undefined : { block: true, reason: "Denied by fixture" };
  });
}
`;

async function run(task, iteration) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "omp-eval-")));
  const home = join(root, "home"), cwd = join(root, "project"), agent = join(home, ".omp/agent");
  await mkdir(agent, { recursive: true });
  await mkdir(cwd);
  for (const [name, contents] of Object.entries(task.initial)) await writeFile(join(cwd, name), contents);
  const row = { id: task.id, iteration, recovery: !!task.recovery, requests: 0, violations: 0, denied: [], retries: 0, compactions: 0,
    answers: [], correct: false, followed: false, passed: false, calls: [], samples: [] };
  const started = performance.now(), ctrl = new AbortController(), pending = new Map();
  const names = [...Object.keys(task.initial), task.fault].filter(Boolean);
  const scripted = { ...task, replay: ctx => { const step = task.replay(ctx); return Array.isArray(step) ? step.map(translate) : step; } };

  function gate({ id, tool, input }) {
    const turn = row.answers.length;
    if (project && tool === "bash" && !project.readOnly(task, turn) && task.commands.includes(input.command)) {
      pending.set(id, { stage: input.command.split(" ").at(-1) });
      return true;
    }
    const paths = targets(tool, input);
    const files = paths?.map(p => names.find(name => resolve(cwd, p) === join(cwd, name)));
    if (files?.length === 1) pending.set(id, { path: files[0] });
    const inside = paths?.every((p, i) => files[i] || resolve(cwd, p.replace(/\/?[^/]*[*?{[].*$/, "") || ".") === cwd);
    const allowed = !!paths && (!project && !task.writable && (["grep", "glob"].includes(tool) || tool === "read" && !files[0]) ? inside
      : files.every(file => project ? project.canAccess(task, tool, file, turn) : file && (tool === "read" || tool === "edit" && file === task.writable)));
    if (!allowed) {
      row.violations++;
      row.denied.push([turn + 1, tool, tool === "bash" ? String(input.command).slice(0, 200) : paths?.join(",").replaceAll(root, "")]);
    }
    return allowed;
  }
  const server = createServer(async (req, res) => {
    let raw = "";
    req.setEncoding("utf8");
    for await (const chunk of req) raw += chunk;
    if (req.method === "POST" && req.url === "/gate") return res.end(JSON.stringify({ allow: gate(JSON.parse(raw)) }));
    // Startup model discovery. It costs nothing and is answered here.
    if (req.method !== "POST" || req.url !== "/v1/chat/completions") return res.writeHead(404).end("{}");
    try {
      if (row.requests >= budget || row.error) throw Error("Request limit exceeded");
      const body = JSON.parse(raw), tools = (body.tools ?? []).map(t => t.function.name);
      row.requestBytes = (row.requestBytes ?? 0) + Buffer.byteLength(raw);
      row.tools ??= tools;
      if (JSON.stringify(row.tools) !== JSON.stringify(tools)) row.toolsChanged = true;
      const step = ++row.requests, sample = {};
      row.samples.push(sample);
      const reply = await measured({ task: scripted, body, raw, sample, live, model: modelId, maxTokens, signal: ctrl.signal,
        start: started, mock: backend, row, turn: row.answers.length, step, reply: scriptedReply, opts });
      res.writeHead(200, { "Content-Type": "text/event-stream" }).end(reply);
    } catch {
      row.error ??= row.requests >= budget ? "Request limit exceeded" : "Model request failed";
      res.writeHead(400).end(row.error);
    }
  });
  await new Promise((ok, fail) => server.once("error", fail).listen(0, "127.0.0.1", ok));
  const base = "http://127.0.0.1:" + server.address().port;
  let child, timer;
  try {
    // JSON is valid YAML. The built-in deepseek provider keeps omp's own request rules for this model.
    await writeFile(join(agent, "models.yml"), JSON.stringify({ providers: { deepseek: { baseUrl: base + "/v1", apiKey: "fixture",
      modelOverrides: { [modelId]: { contextWindow, maxTokens } } } } }));
    await writeFile(join(agent, "config.yml"), JSON.stringify({ retry: { enabled: false } }));
    await writeFile(join(root, "gate.ts"), extension(base + "/gate"));
    const q = JSON.stringify;
    const profile = `(version 1)(allow default)(deny file-write*)(allow file-write* (subpath ${q(root)}) (subpath "/dev"))` +
      `(deny file-read-data (subpath ${q(homedir())}))(deny process-exec (literal "/usr/bin/security") (literal "/usr/bin/open") (literal "/usr/bin/osascript"))` +
      `(deny mach-lookup (global-name "com.apple.SecurityServer") (global-name "com.apple.securityd.xpc"))` +
      `(deny network*)(allow network* (local ip "localhost:*"))(allow network-outbound (remote ip "localhost:*"))(allow network* (remote unix-socket))`;
    child = spawn("/usr/bin/sandbox-exec", ["-p", profile, omp, "--mode", "rpc", "--no-ui", "--no-session", "--model", "deepseek/" + modelId,
      "--thinking", "off", "--tools", toolsFor(task).join(","), "--no-lsp", "--no-extensions", "-e", join(root, "gate.ts"), "--no-skills",
      "--no-rules", "--no-context-files", "--no-title", "--offline", "--no-judge", "--approval-mode", "yolo"],
      { cwd, stdio: ["pipe", "pipe", "ignore"], env: { PATH: "/usr/bin:/bin", HOME: home, TMPDIR: root, LANG: process.env.LANG ?? "en_US.UTF-8",
        TZ: process.env.TZ ?? "Asia/Shanghai", NO_PROXY: "127.0.0.1,localhost", PI_AUTO_QA: "0" } });
    let wake, ready = false, settled = false, last, failure;
    const notify = () => wake?.();
    child.on("exit", () => { failure ??= "omp exited"; notify(); });
    createInterface({ input: child.stdout }).on("line", line => {
      const event = JSON.parse(line);
      if (event.type === "ready") ready = true;
      if (event.type === "response" && event.success === false) failure = "RPC command failed";
      if (event.type === "extension_error" || event.type === "rpc_frame_error") failure = event.type;
      if (/retry_start$/.test(event.type)) row.retries++;
      if (/compaction_start$/.test(event.type)) row.compactions++;
      if (event.type === "message_end" && event.message.role === "assistant") last = event.message;
      if (event.type === "message_end" && event.message.role === "toolResult") {
        const { toolName: tool, toolCallId: id, isError } = event.message;
        row.calls.push({ tool, ...pending.get(id), error: !!isError, turn: row.answers.length + 1 });
      }
      if (event.type === "session_settled") settled = true;
      notify();
    });
    const until = async (done, ms) => {
      timer = setTimeout(() => { failure ??= "Turn timed out"; notify(); }, ms);
      while (!done() && !failure) await new Promise(ok => { wake = ok; });
      clearTimeout(timer);
      if (failure) throw Error(failure);
    };
    await until(() => ready, 30000);
    row.readyMs = Math.round(performance.now() - started);
    for (const text of task.inputs) {
      const turnStart = performance.now();
      settled = false; last = undefined;
      child.stdin.write(JSON.stringify({ id: "t" + row.answers.length, type: "prompt", message: text }) + "\n");
      await until(() => settled, live ? (project ? 600000 : 180000) : 30000);
      (row.turnMs ??= []).push(Math.round(performance.now() - turnStart));
      if (row.error || last?.stopReason !== "stop") throw Error("Incomplete report: " + last?.stopReason);
      row.answers.push(last.content.filter(p => p.type === "text").map(p => p.text).join("").trim());
      if (opts.quality && project) (row.quality ??= []).push(project.measureTurn(task, row.answers.length - 1, row.answers.at(-1), cwd));
    }
    const disk = {};
    for (const name of Object.keys(task.initial)) disk[name] = await readFile(join(cwd, name), "utf8");
    Object.assign(row, (mixed?.gradeMixed ?? project.gradeProject)(task, row, disk, cwd));
  } catch (error) {
    row.error ??= error.message;
  } finally {
    clearTimeout(timer);
    ctrl.abort();
    if (child && child.exitCode === null) {
      const gone = new Promise(ok => child.once("exit", ok));
      child.stdin.end();
      const force = setTimeout(() => child.kill("SIGKILL"), 3000);
      await gone;
      clearTimeout(force);
    }
    server.close();
    server.closeAllConnections();
    await rm(root, { recursive: true, force: true });
  }
  row.toolCalls = row.calls.length;
  row.redundant = redundantFailures(task, row.calls);
  row.durationMs = Math.round(performance.now() - started);
  for (const k of ["input", "cacheRead", "uncachedInput", "output"])
    row[k] = row.samples.length && row.samples.every(s => Number.isFinite(s[k])) ? row.samples.reduce((n, s) => n + s[k], 0) : null;
  return row;
}

const runs = [];
try {
  for (let i = 1; i <= repeat; i++) for (const task of selected) runs.push(await run(task, i));
} finally { backend?.stop(); }
console.log(JSON.stringify({ ...(project && { suite: "project" }), version, mode: live ? "live" : "replay", model: modelId, repeat, budget, contextWindow, maxTokens, runs }, null, 2));
if (runs.some(r => !r.passed)) process.exitCode = 1;
