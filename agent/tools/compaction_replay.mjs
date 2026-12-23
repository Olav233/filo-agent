// Adapted from the supplied compaction_replay.mjs. Only aggregate data and identifiers leave memory.
// The prefix score is a character-based simulation, not provider telemetry.
// From the repo root: bun agent/tools/compaction_replay.mjs --check --probe
// Add --stall to ensure a delayed checkpoint blocks the next main request.
// Add --rapid to trip the refill breaker, --probe to verify next-turn recovery.
// Add --failAfter 0 or 1 to fail all summaries after that many responses.
import { mkdtemp, mkdir, realpath, rm, writeFile, readdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, basename } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const { values: o } = parseArgs({
  options: {
    window: { type: "string", default: "32768" },
    requests: { type: "string" },
    turns: { type: "string", default: "1" },
    release: { type: "boolean" },
    binary: { type: "string", default: "agent/target/debug/filo-agent" },
    check: { type: "boolean" },
    stall: { type: "boolean" },
    failAfter: { type: "string" },
    blocking: { type: "boolean" },
    legacy: { type: "boolean" },
    priced: { type: "boolean" },
    rapid: { type: "boolean" },
    cjk: { type: "boolean" },
    probe: { type: "boolean" },
    out: { type: "string" },
    // Working-set shape. Defaults keep the original 80-read fixture.
    files: { type: "string", default: "10" },
    lines: { type: "string", default: "40" },
    big: { type: "string", default: "340" },
    batch: { type: "string", default: "1" },
    cpt: { type: "string", default: "4" },
  },
});
if (o.rapid) Object.assign(o, { files: "15", lines: "150", big: "0", batch: "6", requests: "60", cpt: "3.2" });
// Continuous references keep the 80-read follow-up below the hard limit.
// Extend only the failed-second-checkpoint fixture to exercise fallback.
const fixtureReads = o.rapid ? 60 : o.check && +o.failAfter === 1 ? 100 : 80;
const contextWindow = Number(o.window),
  totalReads = Number(o.requests ?? fixtureReads),
  turns = Number(o.turns);
const maxTokens = 4096;
const release = o.release
  ? (await import(pathToFileURL(resolve("agent/tools/robust_cases.mjs")).href)).pressureProject(2).projectCases[0]
      .inputs[0]
  : null;
if (
  ![32768, 131072].includes(contextWindow) ||
  !Number.isSafeInteger(totalReads) ||
  totalReads < 1 ||
  totalReads > 250 ||
  !Number.isSafeInteger(turns) ||
  turns < 1 ||
  totalReads % turns
)
  throw Error("Use equal-sized turns");
if (o.failAfter !== undefined && (!Number.isSafeInteger(+o.failAfter) || +o.failAfter < 0))
  throw Error("Invalid --failAfter");
if (o.legacy && o.blocking) throw Error("Choose one mode");
const requestedMode = o.legacy ? "background" : o.blocking ? "blocking" : undefined;
if (
  o.check &&
  (totalReads !== fixtureReads ||
    (o.failAfter !== undefined && (turns !== 1 || +o.failAfter > 1 || contextWindow !== 32768)))
)
  throw Error(
    "Use the default fixture length. Failure injection requires --failAfter 0 or 1 on a single 32K turn",
  );
const modes = new Set();
let summaryCalls = 0,
  journal,
  stalledAt,
  waiting = false,
  overlap = false;
let readCount = 0,
  readErrors = 0,
  issued = 0,
  reuse = 0,
  invalidPairs = 0;
const executed = [],
  settled = [];
let refillError;
const probe = () => turn > turns;
function checkPairs(msgs) {
  const pending = new Set();
  for (const m of msgs) {
    if (m.role === "tool") {
      if (!pending.delete(m.tool_call_id)) invalidPairs++;
    } else {
      if (pending.size) invalidPairs++;
      for (const c of m.tool_calls ?? []) pending.add(c.id);
    }
  }
  if (pending.size) invalidPairs++;
}

// Files of mixed size: a few large (~4k tokens), the rest small. Re-read cyclically, like the loop.
const files = {};
for (let i = 0; i < Number(o.files); i++) {
  const big = Number(o.big) > 0 && i % 3 === 0;
  const line = o.cjk
    ? `第${i}行，按渠道逐笔核对金额，保留处理结果。\n`
    : `row ${i} value=${(i * 37) % 101} note=${"abcdefghij".repeat(3)}\n`;
  files[`f${i}.txt`] = line.repeat(big ? Number(o.big) : Number(o.lines));
}
const names = Object.keys(files);

// Characters per billed token. 4 is the original fixture; code and CJK text bill denser.
const toks = (s) => Math.ceil(s.length / Number(o.cpt));
const ser = (m) => JSON.stringify(m);
let previous;
const seen = []; // serialized message lists of earlier main requests (the cache)
const rows = [];
const allSeen = [];
let mainIndex = 0,
  turn = 0,
  readsThisTurn = 0;
const perTurn = Math.ceil(totalReads / turns);

function prefixHit(list, history = seen) {
  // Longest common prefix (in chars) with any earlier request, message-granular then char-granular.
  let best = 0;
  const flat = list.join("");
  for (const prev of history) {
    const p = prev;
    let n = 0;
    const lim = Math.min(p.length, flat.length);
    while (n < lim && p.charCodeAt(n) === flat.charCodeAt(n)) n++;
    if (n > best) best = n;
  }
  return best;
}
function firstDiff(a, b) {
  if (!b) return null;
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  return i;
}
const text = (m) =>
  typeof m.content === "string" ? m.content : (m.content ?? []).map((p) => p.text ?? "").join("\n");
function branch(msgs) {
  const early = msgs.map(text).join("\n");
  if (early.includes("Earlier records are available with the session_history tool")) return "fallback";
  if (/## Goal[\s\S]*## Constraints/.test(early)) return "summary";
  return "full";
}
function sse(body, delta, finish, usage) {
  const frames = [
    { choices: [{ index: 0, delta, finish_reason: null }] },
    { choices: [{ index: 0, delta: {}, finish_reason: finish }] },
    { choices: [], usage },
  ];
  return (
    frames
      .map(
        (r) =>
          "data: " +
          JSON.stringify({ id: "replay", object: "chat.completion.chunk", model: body.model, ...r }) +
          "\n\n",
      )
      .join("") + "data: [DONE]\n\n"
  );
}

const root = await realpath(await mkdtemp(join(tmpdir(), "filo-cache-")));
const cwd = join(root, "project");
let settle;
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  idleTimeout: 0,
  async fetch(req) {
    const body = await req.json();
    const msgs = body.messages;
    const last = text(msgs.at(-1));
    const prompt = toks(JSON.stringify(msgs)) + toks(JSON.stringify(body.tools ?? []));
    const payload = [ser(body.tools ?? []), ...msgs.map(ser)];
    const allHit = Math.min(prompt, Math.floor(Math.ceil(prefixHit(payload, allSeen) / Number(o.cpt)) / 64) * 64);
    allSeen.push(payload.join(""));
    const split = text(msgs[0]).startsWith("Summarize this conversation segment for a handoff");
    const retry = text(msgs[0]).startsWith("Create a handoff checkpoint only");
    const checkpoint = last.startsWith("Create a handoff checkpoint");
    checkPairs(msgs);
    if (checkpoint || split || retry) {
      const call = ++summaryCalls;
      rows.push({ kind: "summary", allHit, split, retry, turn, input: prompt, probe: probe() });
      if (o.stall && call === 1) {
        stalledAt = mainIndex;
        await Bun.sleep(160);
        overlap ||= mainIndex !== stalledAt;
      }
      const summary =
        "## Goal\n检查文件\n## Constraints & Preferences\n不要修改文件\n## Completed Work\n已读部分文件\n## Current State\n继续检查\n## Blockers\nNone\n## Key Decisions\nNone\n## Pending User Asks\nNone\n## Critical Context & Relevant Files\nf0.txt..f9.txt";
      return new Response(
        sse(
          body,
          { content: o.failAfter !== undefined && call > Number(o.failAfter) ? "invalid" : summary },
          "stop",
          { prompt_tokens: prompt, completion_tokens: 80, total_tokens: prompt + 80 },
        ),
        { headers: { "Content-Type": "text/event-stream" } },
      );
    }
    const full = payload;
    const hitChars = prefixHit(full);
    const total = allSeen.at(-1).length;
    const hit = Math.min(prompt, Math.floor(Math.ceil(hitChars / Number(o.cpt)) / 64) * 64);
    const prev = previous;
    rows.push({
      kind: "main",
      allHit,
      turn,
      n: ++mainIndex,
      input: prompt,
      hit,
      hitPct: Math.round((100 * hit) / prompt),
      firstCall: msgs.find((m) => m.tool_calls?.length)?.tool_calls[0].id ?? null,
      protectedText: msgs.some((m) => text(m).includes("不要修改任何文件")),
      releaseTag: msgs.some((m) => text(m).includes("releaseTag") && text(m).includes("A653")),
      references: msgs.filter(
        (m) => m.role === "tool" && text(m).includes("Output identical to visible session entry"),
      ).length,
      hasSummary: msgs.some((m) => text(m).includes("## Completed Work")),
      probe: probe(),
      split,
      messages: msgs.length,
      firstDiff: firstDiff(full, prev),
      branch: branch(msgs),
      chars: total,
    });
    previous = full;
    seen.push(allSeen.at(-1));
    overlap ||= waiting;
    const usage = { prompt_tokens: prompt, completion_tokens: 30, total_tokens: prompt + 30,
      prompt_tokens_details: { cached_tokens: allHit } };
    if (!probe() && readsThisTurn < perTurn) {
      const count = Math.min(Number(o.batch), perTurn - readsThisTurn);
      const tool_calls = Array.from({ length: count }, (_, index) => {
        const file = names[issued % names.length];
        issued++;
        readsThisTurn++;
        return {
          index,
          id: "call-" + mainIndex + (index ? "-" + index : ""),
          type: "function",
          function: { name: "read", arguments: JSON.stringify({ path: file }) },
        };
      });
      return new Response(sse(body, { tool_calls }, "tool_calls", usage), {
        headers: { "Content-Type": "text/event-stream" },
      });
    }
    return new Response(sse(body, { content: "检查完成。" }, "stop", usage), {
      headers: { "Content-Type": "text/event-stream" },
    });
  },
});

const { Core } = await import(pathToFileURL(resolve("core/core.js")).href);
const core = new Core({
  binary: resolve(o.binary),
  dataDir: join(root, "state"),
  sessionsDir: join(root, "sessions"),
  emit() {},
});
const { onEvent, onRequest } = core.agent.handlers;
core.agent.handlers.onRequest = (request, reply) => {
  const { id, method, params: p } = request;
  if (method === "tool/permission") {
    const target = p.paths?.length === 1 && p.paths[0];
    const ok = p.tool === "read" && target && target === join(cwd, basename(target)) && files[basename(target)];
    return reply.send({ id, result: ok ? { decision: "allow" } : { decision: "deny", reason: "fixture" } });
  }
  return onRequest(request, reply);
};

core.agent.handlers.onEvent = (event) => {
  const { method, params: p } = event;
  if (method === "compaction/started" && p.threadId === "lead") {
    modes.add(p.mode);
    overlap ||= waiting;
    waiting = true;
  }
  if (method === "tool/started" && p.tool === "read") executed.push(basename(p.input.path));
  if (method === "tool/completed" && p.tool === "read") {
    readCount++;
    if (p.isError) readErrors++;
    if (p.result?.details?.filoReused) reuse++;
  }
  if (method === "compaction/completed" && p.threadId === "lead") {
    waiting = false;
    rows.push({ kind: "compaction", turn, probe: probe(), error: p.error?.code ?? null });
  }
  const r = onEvent(event);

  if (p.threadId === "lead" && method === "turn/settled") {
    if (o.rapid && !probe()) refillError = p.modelError?.code;
    settle?.(p.status);
  }
  return r;
};
// Inspect only this run's temporary session before the optional follow-up.
async function inspectJournal() {
  const dir = join(root, "sessions");
  const paths = await readdir(dir, { recursive: true });
  for (const path of paths.filter((name) => name.endsWith(".jsonl"))) {
    const records = (await readFile(join(dir, path), "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    const reads = records.filter((r) => r.message?.role === "toolResult" && r.message.toolName === "read");
    if (!reads.length) continue;
    const checkpoints = records.filter((r) => r.type === "compaction");
    const cuts = checkpoints.map((c) => records.findIndex((r) => r.id === c.firstKeptEntryId));
    return {
      reads: reads.length,
      metrics: checkpoints.map((c) => c.details?.filoMetrics),
      latest: (await core.agent.call("thread/stats", { threadId: "lead" })).context.lastCompaction,
      commits: cuts.length,
      latestRound: checkpoints.every((c, i) =>
        cuts[i] === records.slice(0, records.indexOf(c)).findLastIndex((r) =>
          r.message?.role === "assistant" && !["aborted", "error", "pending"].includes(r.message.stopReason))),
      forward: cuts.every(
        (cut, i) =>
          cut >= 0 && (!i || cuts[i - 1] < cut) && ["user", "assistant"].includes(records[cut].message?.role),
      ),
      fallbackSaved: checkpoints.some((c) =>
        c.summary.includes("Earlier records are available with the session_history tool"),
      ),
      raw: reads.every((r, i) => text(r.message).includes(files[names[i % names.length]].trimEnd())),
    };
  }
  return null;
}

try {
  await mkdir(cwd);
  for (const [f, d] of Object.entries(files)) await writeFile(join(cwd, f), d);
  await core.start();
  await core.call("host/runtime/configure", {
    dispatch: {
      hub: { cwd: root, model: { provider: "fixture", id: "hub" } },
      leadModel: { provider: "fixture", id: "lead" },
      workerModel: { provider: "fixture", id: "worker" },
      projects: [{ id: "p", name: "Sample", cwd }],
      ptc: false,
      repeatFailureThreshold: 2,
      workerLimit: 2,
      approvalMode: "plan",
    },
    providers: [
      {
        id: "fixture",
        api: "openai-completions",
        baseUrl: server.url.href,
        token: "fixture",
        headers: {},
        models: ["hub", "lead", "worker"].map((id) => ({
          id,
          name: id,
          contextWindow,
          maxTokens,
          input: ["text"],
          cost: o.priced ? { input: 1, cacheRead: 0.5 } : {},
          thinkingLevelMap: {},
        })),
      },
    ],
  });
  await core.call("ui/thread/start", {
    threadId: "lead",
    role: "act",
    projectId: "p",
    toolset: "basic",
    ...(requestedMode ? { compaction: { mode: requestedMode } } : {}),
  });
  await core.call("ui/thread/open", { threadId: "lead" });
  if (requestedMode)
    await core.agent.call("thread/configure", { threadId: "lead", compaction: { mode: requestedMode } });
  for (turn = 1; turn <= turns + Number(!!o.probe); turn++) {
    readsThisTurn = 0;
    const done = new Promise((r) => (settle = r));
    const prompt = probe()
      ? "只回复完成。"
      : turn === 1 && release
        ? release
        : turn === 1
          ? "约束：不要修改任何文件。逐个读取 f0.txt 到 f9.txt 并检查内容，需要时重复读取。"
          : "继续检查，需要时重复读取。";
    await core.call("ui/turn/start", {
      threadId: "lead",
      input: [{ type: "text", text: prompt }],
      context: { sections: {} },
    });
    let timer;
    const status = await Promise.race([
      done,
      new Promise((ok) => {
        timer = setTimeout(() => ok("timeout"), 120000);
      }),
    ]);
    clearTimeout(timer);
    settled.push(status);
    if (turn === turns) journal = await inspectJournal();
    if (status !== "done") {
      if (o.rapid && !probe() && status === "failed" && refillError === "compact_rapid_refill") continue;
      console.error("turn", turn, status);
      break;
    }
  }
} finally {
  await core.stop();
  server.stop(true);
  await rm(root, { force: true, recursive: true });
}
const main = rows.filter((r) => r.kind === "main" && !r.probe);
const sum = (xs, k) => xs.reduce((a, x) => a + x[k], 0);
const input = sum(main, "input"),
  hit = sum(main, "hit");
const fallback = main.filter((r) => r.branch === "fallback");
const moved = main.filter(
  (r, i) => r.branch === "fallback" && main[i - 1]?.branch === "fallback" && r.firstCall !== main[i - 1].firstCall,
);
const comps = rows.filter((r) => r.kind === "compaction" && !r.probe);
const summaries = rows.filter((r) => r.kind === "summary" && !r.probe);
const retained = fallback.filter((r) => r.hasSummary).length;
// With only one tool batch there is no earlier reply to summarize. The first
// checkpoint now follows batch two, with three more short gaps to the stop.
const expectedReads = o.rapid ? 30 : totalReads;
const result = {
  refillError,
  journal,
  stalledAt,
  peak: Math.max(...main.map((r) => r.input)),
  retained,
  window: contextWindow,
  turns,
  mode: "blocking",
  overlap,
  observedModes: [...modes],
  failAfter: o.failAfter,
  main: main.length,
  reads: readCount,
  readErrors,
  reuse,
  // Calls in one batch may start in any order. Compare each batch as a set.
  sameSequence:
    executed.length === expectedReads &&
    executed.every((n, i) => {
      const start = i - (i % Number(o.batch));
      const batch = names.length ? [...Array(Math.min(Number(o.batch), totalReads - start)).keys()].map((k) => names[(start + k) % names.length]) : [];
      return batch.includes(n);
    }),
  invalidPairs,
  misclassified: main.filter((r) => r.split).length,
  input,
  hit,
  hitPct: +((100 * hit) / input).toFixed(2),
  miss: input - hit,
  allInput: input + sum(summaries, "input"),
  allMiss: input + sum(summaries, "input") - sum(main, "allHit") - sum(summaries, "allHit"),
  summaries: summaries.length,
  split: summaries.filter((s) => s.split).length,
  summaryInput: sum(summaries, "input"),
  success: comps.filter((s) => !s.error).length,
  errors: comps.filter((s) => s.error).length,
  fallback: fallback.length,
  moved: moved.length,
  moveMiss: sum(moved, "input") - sum(moved, "hit"),
  releaseCount: main.filter((r) => r.releaseTag).length,
  shortReferenceRequests: main.filter((r) => r.references > 0).length,
  protected: main.filter((r) => r.protectedText).length,
  probeSummary: rows.find((r) => r.kind === "main" && r.probe)?.hasSummary,
  settled,
};
if (o.out) await writeFile(o.out, JSON.stringify({ result, rows, executed }, null, 1), { flag: "wx" });
console.log(JSON.stringify(result));
if (
  overlap || waiting ||
  [...modes].some((m) => m !== result.mode) ||
  readErrors ||
  readCount !== expectedReads ||
  !result.sameSequence ||
  invalidPairs ||
  settled.some((s, i) => s !== (o.rapid && i === 0 ? "failed" : "done"))
)
  process.exitCode = 1;

if (o.rapid) {
  const m = journal.metrics;
  if (refillError !== "compact_rapid_refill" || settled[0] !== "failed" ||
      m.length !== 3 || m.some((v, i) => v?.rapidRefills !== i || v.toolRounds !== (i ? 1 : 2)) ||
      journal.latest?.warning !== undefined || journal.latest.toolRounds !== 1 ||
      journal.latest.requests !== 1 || journal.latest.growth <= 0 || journal.latest.firstCacheHitRate == null ||
      result.fallback || result.errors || result.protected !== result.main ||
      result.main !== 5 || result.success !== 3 || result.summaries !== 3 || !journal.raw || !journal.forward ||
      (o.probe && (settled[1] !== "done" || !result.probeSummary)))
    throw Error("Expected a clean stop before the third rapid refill and a usable next turn");
}
// Regression checks for the fixed fixtures. The extra probe is excluded from totals.
if (o.check) {
  const expect = (ok, message) => {
    if (!ok) throw Error(message);
  };
  expect(
    journal?.reads === expectedReads &&
      journal.raw &&
      journal.forward &&
      journal.latestRound &&
      !journal.fallbackSaved &&
      journal.commits === result.success,
    "journal mismatch",
  );
  expect(!result.split, "automatic checkpoint sent a segment summary");
  if (result.success > 0) {
    const m = journal.metrics, latest = journal.latest;
    const first = rows.slice(rows.findLastIndex((r) => r.kind === "compaction" && !r.error && !r.probe) + 1)
      .find((r) => r.kind === "main" && !r.probe);
    expect(m.every((v) => v?.summaryRequests > 0 && v.summaryInput > 0 && v.summaryOutput > 0 &&
      v.references <= v.tools && v.requests >= v.toolRounds), "checkpoint metrics missing");
    if (!result.errors) expect(m.every((v) => v.summaryRequests === 1) &&
      sum(m, "summaryRequests") === result.summaries &&
      sum(m, "summaryInput") === result.summaryInput, "expected one measured request per checkpoint");
    if (first) expect(latest?.firstInputTokens === first.input &&
      Math.abs(latest.firstCacheHitRate - first.allHit / first.input) < 1e-8, "incorrect post-commit cache ratio");
  }
  expect(!o.stall || (stalledAt > 0 && !overlap), "main request raced the summary");
  expect(result.peak + maxTokens <= contextWindow, "window exceeded");
  const expectedMain = o.rapid ? 5 : Math.ceil(totalReads / turns / Number(o.batch)) * turns + turns;
  expect(result.main === expectedMain, "unexpected extra requests");
  expect((release ? result.releaseCount : result.protected) === result.main, "constraint lost");
  if (contextWindow === 131072) {
    expect(!result.summaries && !result.fallback, "unexpected wide-window compaction");
  } else if (o.failAfter !== undefined) {
    expect(result.errors === 1 && result.fallback > 0, "expected a failed checkpoint and fallback");
    expect(result.summaries <= Number(o.failAfter) + 2, "retry storm");
    expect(result.moved <= 2, "fallback still slides");
    if (Number(o.failAfter)) expect(retained === fallback.length, "checkpoint lost in fallback");
  } else if (!o.rapid) {
    expect(result.success > 1 && !result.errors, "no repeated mid-turn commit");
    expect(!result.moved && !result.fallback, "unexpected fallback");
    expect(result.hitPct > 90 && result.allMiss < 200000, "excessive prefix rewrites");
    if (o.probe) expect(result.probeSummary, "next turn did not see the checkpoint");
  }
}
