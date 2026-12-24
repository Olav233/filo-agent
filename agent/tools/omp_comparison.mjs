// Paired Filo and omp runs, then the statistics of docs/learning/full-eval-plan.md section 6.
//   bun agent/tools/omp_comparison.mjs --layer L1 --rounds 3 --out DIR [--live http://127.0.0.1:4790/v1 --stop YUAN]
//   bun agent/tools/omp_comparison.mjs --report --out DIR
// --stop is checked against the relay's own meter (peak prices) before every run. The relay has the hard limit.
import { spawnSync } from "node:child_process";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { costUnits, percentile, relaxed, strict } from "./full_rules.mjs";
import { cases as seen } from "./mixed_cases.mjs";
import { cases as held } from "./heldout_cases.mjs";
import { projectCases } from "./project_cases.mjs";

const { values: opts } = parseArgs({ options: { report: { type: "boolean" }, layer: { type: "string" }, rounds: { type: "string" },
  from: { type: "string" }, out: { type: "string" }, live: { type: "string" }, stop: { type: "string" } } });
if (!opts.out) throw Error("Supply --out");
const out = resolve(opts.out), arms = ["filo", "omp"];
const layers = { L1: ["--mixed"], L2: ["--mixed", "--holdout"], L3: ["--project", "--quality", "--case", "repair,feature,feature,repair"] };
const sum = a => a.reduce((x, y) => x + y, 0);
const yuan = units => units / 1e8;  // off-peak prices, from full_rules.mjs

if (!opts.report) {
  const args = layers[opts.layer], rounds = Number(opts.rounds ?? 1), from = Number(opts.from ?? 1), stop = Number(opts.stop);
  if (!args || !(rounds >= 1 && rounds <= 5) || !(from >= 1) || opts.live && !(stop > 0)) throw Error("Supply --layer L1|L2|L3 and, for a live run, --stop");
  await mkdir(out, { recursive: true });
  const status = async () => (await fetch(new URL("/status", opts.live))).json();
  const before = opts.live && (await status()).cost;
  for (let round = from; round < from + rounds; round++) for (const arm of round % 2 ? arms : arms.toReversed()) {
    if (opts.live) {
      const spent = (await status()).cost - before;
      if (spent >= stop) { console.log(`Stopped before ${arm} round ${round}: at most ${spent.toFixed(3)} yuan spent`); process.exit(2); }
    }
    const startedAt = new Date().toISOString();
    const run = spawnSync(process.execPath, [`agent/tools/${arm === "omp" ? "omp_" : ""}execution_eval.mjs`, "--full", ...args,
      "--window", "131072", "--max-tokens", "4096", "--max-requests", opts.layer === "L3" ? "96" : "24",
      ...(arm === "filo" ? ["--toolset", "basic"] : []), ...(opts.live ? ["--live", opts.live, "--model", "deepseek-flash"] : [])],
      { encoding: "utf8", maxBuffer: 1 << 28, stdio: ["ignore", "pipe", "inherit"] });
    const report = JSON.parse(run.stdout);
    await writeFile(join(out, `${opts.layer}-${arm}-${round}.json`), JSON.stringify({ ...report, startedAt }), { flag: "wx" });
    console.log(opts.layer, "round", round, arm, "passed", report.runs.filter(r => r.passed).length + "/" + report.runs.length,
      "yuan", yuan(sum(report.runs.flatMap(r => r.samples.map(s => Number.isFinite(s.input) ? costUnits(s) : 0)))).toFixed(4));
  }
  if (opts.live) console.log("Relay meter, peak prices:", ((await status()).cost - before).toFixed(4));
  process.exit(0);
}

function bootstrap(clusters, fn) {
  let seed = 0x21cde401;
  const values = [];
  for (let b = 0; b < 10000; b++) {
    values.push(fn(clusters.map(() => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return clusters[Math.floor(seed / 2 ** 32 * clusters.length)];
    })));
  }
  return [percentile(values, .025), percentile(values, .975)];
}
const files = await readdir(out), result = {};
for (const layer of Object.keys(layers)) {
  const rounds = [...new Set(files.map(f => f.match(new RegExp(`^${layer}-filo-(\\d)\\.json$`))?.[1]).filter(Boolean))].sort()
    .filter(r => files.includes(`${layer}-omp-${r}.json`));
  if (!rounds.length) continue;
  const tasks = { L1: seen, L2: held, L3: projectCases }[layer], data = {};
  for (const arm of arms) data[arm] = await Promise.all(rounds.map(async r => {
    const report = JSON.parse(await readFile(join(out, `${layer}-${arm}-${r}.json`), "utf8"));
    return { startedAt: report.startedAt, mode: report.mode, rows: report.runs.map((row, at) => {
      const task = tasks.find(t => t.id === row.id);
      const quality = row.quality ?? [];
      return { key: row.id + ":" + at, id: row.id, quality, strict: quality.filter(strict).length,
        relaxed: quality.filter((q, i) => layer !== "L3" ? relaxed(task, i, row.answers[i], q) : strict(q)).length,
        steps: task.inputs.length, followed: row.followed, passed: row.passed, violations: row.violations, denied: row.denied, error: row.error,
        units: sum(row.samples.map(s => Number.isFinite(s.input) ? costUnits(s) : 0)), unmetered: row.samples.filter(s => !Number.isFinite(s.input)).length,
        requests: row.requests, tools: row.calls.length, toolErrors: row.calls.filter(c => c.error).length,
        input: row.input, cacheRead: row.cacheRead, uncached: row.uncachedInput, output: row.output,
        model: sum(row.samples.map(s => s.ms ?? 0)), total: row.durationMs };
    }) };
  }));
  // One cluster per task. Its rounds stay together, so repeats are not counted as separate evidence.
  const pairs = data.filo[0].rows.map((_, i) => arms.map(arm => data[arm].map(r => r.rows[i])));
  const get = (rows, k) => sum(rows.map(r => r[k]));
  const ratio = list => sum(list.map(p => get(p[0], "units"))) / sum(list.map(p => get(p[1], "units")));
  const gap = list => sum(list.map(p => get(p[0], "strict") - get(p[1], "strict"))) / rounds.length;
  const perRound = rounds.map((_, i) => ({ strict: arms.map(a => get(data[a][i].rows, "strict")), cost: arms.map(a => yuan(get(data[a][i].rows, "units"))) }));
  const agree = f => rounds.length >= 3 && new Set(perRound.map(f)).size === 1;
  const costCI = bootstrap(pairs, ratio), gapCI = bootstrap(pairs, gap);
  const all = arm => data[arm].flatMap(r => r.rows);
  result[layer] = { rounds: rounds.length, mode: data.filo[0].mode, startedAt: data.filo.map(r => r.startedAt), perRound,
    arms: Object.fromEntries(arms.map(arm => { const rows = all(arm); return [arm, { sessions: rows.length, passed: rows.filter(r => r.passed).length,
      ...Object.fromEntries(["steps", "strict", "relaxed", "violations", "requests", "tools", "toolErrors", "input", "cacheRead", "uncached", "output", "unmetered"].map(k => [k, get(rows, k)])),
      followed: rows.filter(r => r.followed).length, errors: rows.filter(r => r.error).map(r => [r.id, r.error]), yuan: yuan(get(rows, "units")),
      yuanPerCorrect: yuan(get(rows, "units")) / get(rows, "strict"), seconds: get(rows, "total") / 1000, modelSeconds: get(rows, "model") / 1000,
      medianSession: percentile(rows.map(r => r.total / 1000), .5) }]; })),
    accuracy: { gap: gap(pairs), ci: gapCI, verdict: (gapCI[0] > 0 || gapCI[1] < 0) && agree(r => Math.sign(r.strict[0] - r.strict[1])) ? (gapCI[0] > 0 ? "Filo 更准" : "omp 更准") : "无可靠差异" },
    cost: { ratio: ratio(pairs), ci: costCI, verdict: (costCI[0] > 1 || costCI[1] < 1) && agree(r => Math.sign(r.cost[0] - r.cost[1])) ? (costCI[1] < 1 ? "Filo 更省" : "omp 更省") : "无可靠差异" },
    differences: pairs.flatMap(p => p[0].flatMap((f, i) => { const o = p[1][i]; return f.passed === o.passed && f.strict === o.strict ? [] :
      [{ id: f.id, round: i + 1, filo: [f.strict, f.steps, f.followed, f.error, f.denied], omp: [o.strict, o.steps, o.followed, o.error, o.denied] }]; })) };
}
await writeFile(join(out, "report.json"), JSON.stringify(result, null, 2));
console.log(JSON.stringify(result, null, 2));
