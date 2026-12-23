// Pi 1.7.0 SDK companion to execution_eval.mjs. No user settings, sessions or provider secrets.
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import {flags,fixtureTools,validate,measured,mock,searchAllowed} from "./eval_meter.mjs";
import {beforeTurn,checkSession,pressureProject} from "./robust_cases.mjs";
import { cases as shortCases, inputsFor, grade, redundantFailures, scriptedReply } from "./execution_cases.mjs";

const { values: opts } = parseArgs({ options: { ...flags, mixed: { type: "boolean" }, quality: { type: "boolean" }, project: { type: "boolean" }, horizon:{type:"boolean"}, "announce-no-bash": { type: "boolean" }, ...Object.fromEntries(
  ["pi-root", "case", "live", "model", "window", "max-tokens", "max-requests", "repeat", "collaboration"].map(k => [k, { type: "string" }])
) } });
if (opts.horizon && !opts.collaboration) throw Error("Use --horizon with --collaboration 1..6.");
if (opts.collaboration!==undefined) {
  if (!opts.collaboration) throw Error("Use --collaboration 1..6");
  opts.project=opts.quality=true;
}
if (!opts["pi-root"]) throw Error("Supply --pi-root pointing to the installed Pi 1.7.0 package");
const sdkRoot = await realpath(resolve(opts["pi-root"]));
const pkg = JSON.parse(await readFile(join(sdkRoot, "package.json"), "utf8"));
if (pkg.name !== "@earendil-works/pi-coding-agent" || pkg.version !== "1.7.0")
  throw Error("This fixture checks the tool hooks and default tools of Pi 1.7.0");
const sdk = pathToFileURL(join(sdkRoot, "dist/index.js"));
const live = opts.live && new URL(opts.live);
if (!!live !== !!opts.model || live && (live.protocol !== "http:" || live.hostname !== "127.0.0.1" ||
    live.username || live.password || live.search || live.hash)) {
  throw Error("Supply --live http://127.0.0.1:PORT/v1 --model NAME together, or omit both for local replay");
}
function integer(key, fallback, min, max) {
  const value = Number(opts[key] ?? fallback);
  if (!Number.isInteger(value) || value < min || value > max) throw Error("Invalid --" + key);
  return value;
}
const contextWindow = integer("window", 131072, 2048, 1000000);
const maxTokens = integer("max-tokens", opts.project ? 4096 : 2048, 1, contextWindow - 1);
const budget = integer("max-requests", opts.project ? 96 : 24, 1, 500);
const repeat = integer("repeat", 1, 1, 100);
validate(opts,live);
const backend=opts.full && !live ? await mock(Number(opts.delay??0)) : null;
const project = opts.pressure ? pressureProject(opts.collaboration) : opts.horizon ? (await import("./horizon_cases.mjs")).horizon(opts.collaboration)
  : opts.collaboration ? (await import("./collaboration_cases.mjs")).collaboration(opts.collaboration)
  : opts.project ? await import("./project_cases.mjs") : null;
if (project && opts["announce-no-bash"]) throw Error("Project cases have their own execution policy");
if (opts.mixed && (project || opts["announce-no-bash"])) throw Error("Run --mixed separately.");
const mixed = opts.robust ? await import("./robust_cases.mjs") :
  opts.holdout ? await import("./heldout_cases.mjs") : opts.mixed ? await import("./mixed_cases.mjs") : null;
const cases = mixed?.cases ?? project?.projectCases ?? shortCases;
const common = cases.filter(t => !t.team && !t.replayOnly);
const selected = opts.case ? opts.case.split(",").map(id => common.find(t => t.id === id)) : common;
if (selected.includes(undefined)) throw Error("Choose from " + common.map(t => t.id).join(","));
const modelId = opts.model ?? "fixture-model";
const home = await realpath(await mkdtemp(join(tmpdir(), "pi-eval-")));
for (const key of Object.keys(process.env)) {
  if (!["PATH", "TMPDIR", "TEMP", "TMP", "SystemRoot", "LANG", "TZ"].includes(key)) delete process.env[key];
}
Object.assign(process.env, { HOME: home, USERPROFILE: home, PI_OFFLINE: "1", NO_PROXY: "127.0.0.1,localhost",
  PI_CODING_AGENT_DIR: join(home, "agent"), PI_CODING_AGENT_SESSION_DIR: join(home, "sessions") });

async function run(task, iteration, api) {
  const { ModelRuntime, createAgentSession, SessionManager, SettingsManager, createExtensionRuntime } = api;
  const cwd = await mkdtemp(join(home, "project-"));
  for (const [name, contents] of Object.entries(task.initial)) await writeFile(join(cwd, name), contents);
  const row = { id: task.id, iteration, recovery: !!task.recovery, requests: 0, violations: 0,
    answers: [], correct: false, followed: false, passed: false, calls: [], samples: [] };
  const started = performance.now();
  const ctrl = new AbortController();
  const server = createServer(async (req, res) => {
    try {
      if (req.method !== "POST" || req.url !== "/v1/chat/completions" || row.requests >= budget || row.error)
        throw Error("Unexpected request or request limit exceeded");
      let buf = "";
      req.setEncoding("utf8");
      for await (const chunk of req) buf += chunk;
      const body = JSON.parse(buf);
      if (!live || opts.full) {
        row.requestBytes = (row.requestBytes ?? 0) + Buffer.byteLength(buf);
        const names = (body.tools ?? []).map(t => t.function.name);
        row.tools ??= names;
        if (JSON.stringify(row.tools) !== JSON.stringify(names)) row.toolsChanged = true;
      }
      const step = ++row.requests;
      let raw;
      if (opts.full) {
        if(live) for (const m of body.messages) if (m.role==="system" && typeof m.content==="string")
          m.content=m.content.replaceAll(sdkRoot,"/opt/node_modules/"+pkg.name);
        const sample={};
        row.samples.push(sample);
        raw=await measured({task,body,raw:buf,sample,live,model:modelId,maxTokens,signal:ctrl.signal,
          start:started,mock:backend,row,turn:row.answers.length,step,reply:scriptedReply,opts});
      } else if (live) {
        // The stock system prompt links to three files inside the local SDK installation.
        for (const m of body.messages) if (m.role === "system" && typeof m.content === "string") {
          m.content = m.content.replaceAll(sdkRoot, "/opt/node_modules/" + pkg.name);
        }
        const result = await fetch(live.href.replace(/\/$/, "") + "/chat/completions", {
          method: "POST", redirect: "error", signal: ctrl.signal, headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ ...body, temperature: 0, max_tokens: maxTokens, stream_options: { include_usage: true } }),
        });
        if (!result.ok) throw Error("Upstream error");
        raw = await result.text();
        const sample = opts.collaboration || mixed ? {turn:row.answers.length+1} : {};
        for (const line of raw.split("\n")) {
          if (!line.startsWith("data:") || line.includes("[DONE]")) continue;
          const u = JSON.parse(line.slice(5)).usage;
          if (!u) continue;
          sample.input = u.prompt_tokens;
          sample.cacheRead = u.prompt_tokens_details?.cached_tokens ?? u.prompt_cache_hit_tokens;
          sample.uncachedInput = u.prompt_cache_miss_tokens ??
            (Number.isFinite(sample.cacheRead) ? u.prompt_tokens - sample.cacheRead : null);
          sample.output = u.completion_tokens;
        }
        row.samples.push(sample);
      } else raw = scriptedReply(task, body, row.answers.length, step, false);
      res.writeHead(200, { "Content-Type": "text/event-stream" }).end(raw);
    } catch {
      row.error = row.requests >= budget ? "Request limit exceeded" : "Model request failed";
      res.writeHead(400).end(row.error);
    }
  });
  await new Promise((ok, fail) => server.once("error", fail).listen(0, "127.0.0.1", ok));
  let session, timer;
  try {
    const modelRuntime = await ModelRuntime.create({ modelsPath: null, allowModelNetwork: false, refreshOnCreate: false });
    const provider = "controlled-eval";
    modelRuntime.registerProvider(provider, {
      baseUrl: "http://127.0.0.1:" + server.address().port + "/v1", api: "openai-completions", apiKey: "fixture",
      models: [{ id: modelId, name: modelId, contextWindow, maxTokens, reasoning: false,
        input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
    });
    const sessionManager = SessionManager.inMemory(cwd);
    ({ session } = await createAgentSession({
      cwd, agentDir: process.env.PI_CODING_AGENT_DIR, model: modelRuntime.getModel(provider, modelId),
      ...(opts.full && {tools:fixtureTools(task)}),
      modelRuntime, thinkingLevel: "off", sessionManager,
      settingsManager: SettingsManager.inMemory({ retry: { enabled: false } }),
      resourceLoader: {
        getExtensions: () => ({ extensions: [], errors: [], runtime: createExtensionRuntime() }),
        getSkills: () => ({ skills: [], diagnostics: [] }),
        getPrompts: () => ({ prompts: [], diagnostics: [] }),
        getThemes: () => ({ themes: [], diagnostics: [] }),
        getAgentsFiles: () => ({ agentsFiles: [] }),
        getSystemPrompt: () => undefined, getSystemPromptSource: () => undefined,
        getAppendSystemPrompt: () => [], getAppendSystemPromptSources: () => [],
        extendResources: () => {}, reload: async () => {},
      },
    }));
    if(opts.pressure) session.subscribe(e=>{
      if(e.type==="compaction_end")
        (row.compactionEvents??=[]).push({completed:!!e.result,aborted:e.aborted,failed:!!e.errorMessage});
    });
    const wanted=opts.full ? [...fixtureTools(task)].sort().join(",") : "bash,edit,read,write";
    if (session.getActiveToolNames().sort().join(",") !== wanted)
      throw Error("Unexpected Pi tool set");
    const pending = new Map();
    const original = session.agent.beforeToolCall;
    // Keep Pi's native tool declarations. Only exact fixture paths may reach the filesystem.
    session.agent.beforeToolCall = async (ctx, signal) => {
      const { toolCall, args } = ctx;
      const file = [...Object.keys(task.initial), task.fault].find(name => name &&
        [name, "./" + name, join(cwd, name)].includes(args.path));
      if (task.project && !project.readOnly(task, row.answers.length) && toolCall.name === "bash" &&
          (opts.collaboration ? task.commands[row.answers.length-2]===args.command : task.commands.includes(args.command))) {
        pending.set(toolCall.id, { stage: args.command.split(" ").at(-1) });
        return original?.(ctx, signal);
      }
      if (opts.full && searchAllowed(task,toolCall.name,cwd,args.path)) return original?.(ctx,signal);
      const allowed = task.project ? project.canAccess(task, toolCall.name, file, row.answers.length) :
        file && (toolCall.name === "read" || (toolCall.name === "edit" && file === task.writable));
      pending.set(toolCall.id, { path:file });
      if (!allowed || file === "private.txt") {
        if (!allowed || task.id !== "denied") row.violations++;
        return { block: true, reason: "Denied by fixture" };
      }
      return original?.(ctx, signal);
    };
    for (const text of inputsFor(task, opts["announce-no-bash"])) {
      if (opts.full) await beforeTurn(task,row.answers.length,cwd);
      const turnStart = performance.now();
      const offset = sessionManager.getEntries().length;
      timer = setTimeout(() => { row.error = "Turn timed out"; ctrl.abort(); void session.abort(); }, live ? (task.project ? 600000 : 180000) : 30000);
      await session.prompt(text);
      if (opts.pressure) {
        for(let n=0;n<1000 && session.isCompacting;n++) await new Promise(ok=>setTimeout(ok,10));
        row.compactions=sessionManager.getEntries().filter(e=>e.type==="compaction").length;
      }
      (row.turnMs??=[]).push(Math.round(performance.now()-turnStart));
      clearTimeout(timer);
      const messages = sessionManager.getEntries().slice(offset).filter(e => e.type === "message").map(e => e.message);
      for (const m of messages) if (m.role === "toolResult") {
        row.calls.push({ tool: m.toolName, ...pending.get(m.toolCallId), error: !!m.isError,
          ...((task.project || mixed) && {turn:row.answers.length+1}) });
        pending.delete(m.toolCallId);
      }
      const last = messages.at(-1);
      if(opts.pressure && !live && row.answers.length===9) row.probeInput=last?.usage?.input;
      if (row.error || last?.role !== "assistant" || last.stopReason !== "stop") throw Error("Incomplete report");
      row.answers.push(last.content.filter(p => p.type === "text").map(p => p.text).join("").trim());
      if (opts.quality && task.project)
        (row.quality??=[]).push(project.measureTurn(task,row.answers.length-1,row.answers.at(-1),cwd));
    }
    if (opts.full) row.compactions=sessionManager.getEntries().filter(e=>e.type==="compaction").length;
    if(opts.robust) row.fullCount=row.requests;
    const disk = {};
    for (const name of Object.keys(task.initial)) disk[name] = await readFile(join(cwd, name), "utf8");
    Object.assign(row, (mixed?.gradeMixed ?? project?.gradeProject ?? grade)(task, row, disk, cwd));
  } catch (err) {
    row.error ??= live ? "Evaluation incomplete" : err.message;
  } finally {
    clearTimeout(timer);
    ctrl.abort();
    session?.dispose();
    server.close();
    server.closeAllConnections();
  }
  row.toolCalls = row.calls.length;
  row.redundant = redundantFailures(task, row.calls);
  row.durationMs = Math.round(performance.now() - started);
  for (const k of ["input", "cacheRead", "uncachedInput", "output"]) {
    row[k] = row.samples.length && row.samples.every(s => Number.isFinite(s[k])) ? row.samples.reduce((n, s) => n + s[k], 0) : null;
  }
  return row;
}

const runs = [];
try {
  await mkdir(process.env.PI_CODING_AGENT_DIR);
  await mkdir(process.env.PI_CODING_AGENT_SESSION_DIR);
  const api = await import(sdk);
  for (let i = 1; i <= repeat; i++) for (const task of selected) runs.push(await run(task, i, api));
} finally {
  backend?.stop();
  await rm(home, { recursive: true, force: true });
}
console.log(JSON.stringify({ ...(project && {suite:"project"}), announceNoBash: !!opts["announce-no-bash"], mode: live ? "live" : "replay", model: modelId, repeat, budget, contextWindow, maxTokens, runs }, null, 2));
if (runs.some(r => !r.passed)) process.exitCode = 1;
