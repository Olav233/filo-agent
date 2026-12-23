// Offline verification. Only the two new Filo sessions enter the new bill.
// The earlier, partially delivered pi run remains a historical reference.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { costUnits, runtime, settled, stats, strict } from "./full_rules.mjs";
import { localAcceptance } from "./full_comparison.mjs";
import { extendedTasks, gradeExtended, intermediateStop } from "./full_layers.mjs";

assert(Number(process.versions.node.split(".")[0]) >= 24, "Use Node 24 or newer");
const read = (path) => readFileSync(new URL("../../" + path, import.meta.url));
const file =
  process.argv[2] && !process.argv[2].startsWith("--")
    ? readFileSync(process.argv[2])
    : read("docs/learning/r4-retest-1216.json");
const { frozen, live, tests } = JSON.parse(file);
const old = JSON.parse(read("docs/learning/full-eval.json"));
const hash = (b) => createHash("sha256").update(b).digest("hex");
for (const [name, h] of Object.entries(frozen.files)) {
  if (!name.startsWith("agent/target/") || process.argv.includes("--runtime")) assert.equal(hash(read(name)), h, name);
  if (old.frozen.files[name] && !name.startsWith("agent/target/")) assert.equal(h, old.frozen.files[name]);
}
assert.equal(frozen.rubric, old.frozen.rules);
assert.equal(frozen.revision, old.revision.rules);
assert.deepEqual(frozen.rates, old.frozen.rates);
assert.deepEqual(frozen.cases, ["R4v1", "R4v2"]);
assert.deepEqual(
  [frozen.model, frozen.mode, frozen.limit, frozen.window, frozen.maxTokens, frozen.temperature, frozen.thinking],
  ["deepseek-flash", "basic", 160, 32768, 4096, 0, false],
);
const sum = (rows, fn) => rows.reduce((a, r) => a + fn(r), 0);
const costs = (rows) => sum(rows, costUnits) / 1e8;
const report = { offline: {}, live: [], history: [] };
const { offline } = report;
assert.equal(tests.rust, 113);
assert.equal(tests.preflight.controls.length, 22);
offline.meter = {};
for (const [arm, c] of Object.entries(tests.meter)) {
  assert.equal(c.length, 200);
  assert(c.every((s) => s.status === 200 && s.ms >= s.firstByteMs && s.firstByteMs >= 0));
  offline.meter[arm] = stats(c.map((s) => s.ms));
}
assert(Math.abs(offline.meter.filo.median - offline.meter.pi.median) <= 5);
offline.L0 = {};
for (const [d, arms] of Object.entries(tests.L0)) {
  const pair = (offline.L0[d] = {});
  for (const [name, rows] of Object.entries(arms)) {
    assert.deepEqual(
      rows.map((r) => r.id),
      arms.pi.map((r) => r.id),
    );
    for (const [i, r] of rows.entries()) {
      assert(r.passed && r.requests === r.samples.length && r.quality.every(strict));
      assert.deepEqual(r.tools.toSorted(), arms.pi[i].tools.toSorted());
    }
    assert.equal(rows.flatMap((r) => r.quality).length, 34);
    assert.equal(
      sum(
        rows.flatMap((r) => r.quality),
        (q) => q.checks ?? 0,
      ),
      5406,
    );
    pair[name] = runtime(rows);
    assert.equal(pair[name].requests, 102);
  }
  if (d === "300") assert(Math.abs(pair.filo.transfer.median - pair.pi.transfer.median) <= 5);
}
offline.acceptance = localAcceptance(tests.L0);
const tasks = extendedTasks({ layer: "L5", engine: "filo" }).filter((t) => t.scenario === 4);
const comp = (events) => ({
  started: events.filter((x) => x.method === "compaction/started").length,
  committed: events.filter((x) => x.method === "compaction/completed" && !x.code).length,
  failed: events.filter((x) => x.method === "compaction/completed" && x.code).length,
});
offline.R4 = {};
for (const [arm, runs] of Object.entries(tests.fixtures)) {
  offline.R4[arm] = runs.map((r, i) => {
    const scores = gradeExtended(tasks[i], r);
    assert(r.passed && r.retained && scores.length === 16 && scores.every((x) => x.strict));
    if (arm === "passive") {
      assert.deepEqual(r.answers, tests.fixtures.filo[i].answers);
      assert.deepEqual(r.quality, tests.fixtures.filo[i].quality);
      assert.equal(r.requests, tests.fixtures.filo[i].requests);
    }
    const observations = r.observations && comp(r.observations);
    if (observations) assert.equal(observations.started, r.compactions);
    if (arm === "control") assert(observations.committed > 0 && observations.failed === 0);
    return {
      requests: r.requests,
      step9: r.samples.filter((s) => s.turn === 9).length,
      bytes: r.requestBytes,
      compactions: r.compactions,
      observations,
    };
  });
}
const { narrow, late } = tests.compaction;
assert(narrow.invalidPairs === 0 && narrow.fallback === 0 && narrow.journal.raw && narrow.success >= 2);
assert(late.retained === late.fallback && late.fallback > 0 && late.errors === 1 && late.journal.raw);
const smoke = tests.smoke.runs[0];
assert.equal(smoke.correct, smoke.answers.at(-1) === "7");
offline.smoke = {
  answer: smoke.answers.at(-1),
  strict: smoke.correct,
  read: smoke.calls.some((c) => c.tool === "read" && !c.error),
};
function metrics(r, arm, n, observations) {
  const samples = r.samples;
  assert(samples.length <= 160 && samples.length > 0);
  for (const s of samples) {
    assert.equal(s.input, s.uncachedInput + s.cacheRead);
    assert(s.output >= 0 && s.output <= 4096);
    assert([s.input, s.output, s.uncachedInput, s.cacheRead].every((x) => Number.isSafeInteger(x) && x >= 0));
  }
  const task = tasks[n - 1],
    steps = gradeExtended(task, r);
  const delivered = steps.filter((s) => s.delivered).length,
    correct = steps.filter((s) => s.strict).length;
  const checkpoint = samples.filter((s, i) => (s.kind ? s.kind !== "main" : s.summary || intermediateStop(r, i)));
  const main = samples.filter((s) => !checkpoint.includes(s));
  const step9 = samples.filter((s) => s.turn === 9);
  const fails = r.calls.filter((c) => c.error && c.turn === 9 && c.stage === "change").length;
  const input = sum(samples, (s) => s.input),
    cache = sum(samples, (s) => s.cacheRead);
  const byStep = steps.map((s, i) => {
    const requests = samples.filter((x) => x.turn === i + 1);
    const calls = r.calls.filter((c) => c.turn === i + 1);
    const reads = calls.filter((c) => c.tool === "read" && !c.error);
    const lastChange = calls.findLastIndex((c) => c.tool !== "read");
    const fields = s.q ? [...new Set([...(s.q.incorrect ?? []), ...(s.q.missing ?? []), ...(s.q.extra ?? [])])] : [];
    return {
      turn: i + 1,
      stage: s.q?.stage ?? task.stages[i - 2],
      delivered: s.delivered,
      strict: s.strict,
      fields,
      requests: requests.length,
      successfulReads: reads.length,
      uniquePaths: new Set(reads.map((c) => c.path)).size,
      readsAtEnd: calls.length - lastChange - 1,
      failedChecks: calls.filter((c) => c.tool === "bash" && c.error).length,
      edits: calls.filter((c) => ["edit", "write"].includes(c.tool) && !c.error).length,
      checkpointCalls: requests.filter((s) => checkpoint.includes(s)).length,
      hints: requests.filter((s) => s.hints > 0).map((s) => samples.indexOf(s) + 1),
      cost: costs(requests),
      failures: s.q?.failures,
      checks: s.q?.checks,
      duration: r.turnMs?.[i],
    };
  });
  const end = main.filter((s) => s.turn === 16);
  const userSteps = byStep.filter((s) => s.delivered);
  assert.equal(userSteps.length, delivered);
  const summaryKinds = observations
    ? Object.fromEntries([...Map.groupBy(checkpoint, (s) => s.kind)].map(([k, v]) => [k, v.length]))
    : null;
  return {
    arm,
    variant: n,
    delivered,
    correct,
    requests: samples.length,
    tools: r.toolCalls,
    violations: r.violations,
    ended: r.error ?? "completed",
    step9: {
      correct: steps[8].strict,
      delivered: steps[8].delivered,
      failures: fails,
      requests: step9.length,
      cost: costs(step9),
      checks: steps[8].q?.checks,
    },
    release: r.quality?.[15]?.retained ?? null,
    started: r.compactions,
    observations,
    summaryCalls: checkpoint.length,
    summaryCost: costs(checkpoint),
    summaryKinds,
    main: main.length,
    mainWithTag: observations ? main.filter((s) => s.constraintVisible).length : null,
    releaseVisible: end.length && observations ? end.at(-1).constraintVisible : null,
    visibleWarnings: observations ? main.filter((s) => s.loopVisible).length : null,
    fallback: observations ? main.filter((s) => s.fallback).length : null,
    input,
    cache,
    miss: input - cache,
    output: sum(samples, (s) => s.output),
    hitRate: cache / input,
    peak: Math.max(...samples.map((s) => s.input)),
    cost: costs(samples),
    first: costs(samples.slice(0, 1)),
    later: costs(samples.slice(1)),
    perCorrect: correct ? costs(samples) / correct : null,
    duration: r.durationMs,
    latency: stats(samples.filter((s) => Number.isFinite(s.ms)).map((s) => s.ms)),
    byStep,
  };
}
for (const g of old.groups.filter((g) => g.layer === "L5")) {
  for (const r of g.sessions.filter((r) => r.id === "journey"))
    report.history.push(metrics(r, g.engine, r.variant, null));
}
const partial = process.argv.includes("--partial");
if (!partial) {
  assert(live.settled && settled(live.timeline));
  assert.equal(live.debited, live.timeline.at(-1).delta);
  assert(Date.parse(live.settled) - Date.parse(live.end) >= 300000);
  assert.equal(live.runs.length, 2);
  assert(live.timeline.every((t) => t.at >= live.end && t.at <= live.settled));
  assert(live.runs[1].started >= live.runs[0].ended);
  assert(live.debited <= frozen.additionalCap && frozen.prior + live.debited <= frozen.cap);
}
for (const [index, g] of live.runs.entries()) {
  assert.equal(g.name, frozen.cases[index]);
  if (!g.run && partial) continue;
  const r = g.run;
  assert(r && !r.retries && !r.workers);
  assert.deepEqual(r.tools.toSorted(), ["bash", "edit", "read", "write"]);
  // Use position as well as the three usage counters. Identical samples
  // must not silently trade turns. A late bill has no client latency.
  assert.equal(g.samples.length, r.samples.length);
  assert.equal(g.samples.length, r.requests);
  assert.equal(g.errors.length, 0);
  const samples = g.samples.map((s, i) => {
    const q = r.samples[i];
    assert.equal(s.model, frozen.model);
    assert.equal(s.reasoning, 0);
    assert(s.at >= g.started && s.at <= g.ended);
    if (q.input == null) {
      assert(s.clientClosed && s.kind !== "main" && q.summary);
      assert.equal(i, g.samples.length - 1);
      assert.equal(q.turn, 16);
      assert.equal(q.status, undefined);
      return { ...s, turn: q.turn, billedAfterClose: true, upstreamMs: s.ms, ms: null };
    }
    assert.equal(q.status, 200);
    assert.equal(q.finish, s.finish);
    for (const k of ["input", "output", "cacheRead", "uncachedInput"]) assert.equal(q[k], s[k]);
    assert(q.ms >= q.firstByteMs && q.firstByteMs >= 0);
    return { ...q, ...s, ms: q.ms, upstreamMs: s.ms, turn: q.turn };
  });
  const observations = comp(g.events);
  assert.equal(observations.started, r.compactions);
  assert(observations.committed + observations.failed <= observations.started);
  if (r.error) {
    assert.equal(r.error, "Model request limit exceeded");
    assert.equal(samples.length, frozen.limit);
  } else assert.equal(r.answers.length, 16);
  assert.equal(r.answers.length, r.quality.length);
  const result = metrics({ ...r, samples }, "filo-new", index + 1, observations);
  result.errors = g.errors;
  result.billedAfterClose = samples.filter((s) => s.billedAfterClose).length;
  result.hintAt = samples.flatMap((s, i) => (s.hints ? [i + 1] : []));
  result.timeOrder = samples.filter((q, i) => i && q.turn < samples[i - 1].turn).length;
  report.live.push(result);
}
function total(rows) {
  const add = (field) => sum(rows, (r) => r[field]);
  const cost = add("cost"),
    correct = add("correct"),
    input = add("input");
  return {
    delivered: add("delivered"),
    correct,
    cost,
    perCorrect: correct ? cost / correct : null,
    requests: add("requests"),
    duration: add("duration"),
    checks: sum(
      rows.flatMap((r) => r.byStep),
      (step) => step.checks ?? 0,
    ),
    correctSql: sum(
      rows.flatMap((r) => r.byStep),
      (step) => Number(step.strict && step.checks > 0),
    ),
    failedSessionCost: sum(
      rows.filter((r) => r.delivered < 16 || r.requests === 160),
      (r) => r.cost,
    ),
    tools: add("tools"),
    first: add("first"),
    later: add("later"),
    input,
    hitRate: add("cache") / input,
    cache: add("cache"),
    miss: add("miss"),
    output: add("output"),
    summaryCalls: add("summaryCalls"),
    summaryCost: add("summaryCost"),
  };
}
report.totals = {
  new: total(report.live),
  old: total(report.history.filter((r) => r.arm === "filo")),
  pi: total(report.history.filter((r) => r.arm === "pi")),
};
const prior = sum(
  old.groups.flatMap((g) => g.sessions.flatMap((r) => r.samples)),
  costUnits,
);
assert.equal(prior / 1e8, frozen.prior);
const paid = sum(
  live.runs.flatMap((r) => r.samples),
  costUnits,
);
assert.equal(paid, live.units);
assert(paid <= frozen.additionalCap * 1e8 && frozen.prior + paid / 1e8 <= frozen.cap);
if (!partial) assert.equal(Math.round(report.totals.new.cost * 1e8), paid);
report.bill = {
  calculated: paid / 1e8,
  actual: live.debited,
  cumulative: frozen.prior + paid / 1e8,
  remaining: frozen.cap - frozen.prior - paid / 1e8,
};
console.log(JSON.stringify(report, null, 2));
