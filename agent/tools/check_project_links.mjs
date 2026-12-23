// Offline diagnostic for the two survey answers. Never used for live scoring.
import { readFile } from "node:fs/promises";
import { basename } from "node:path";
import { isDeepStrictEqual } from "node:util";

const isView = x => typeof x === "string" && /^v\d\d$/.test(x);
const isPolicy = p => Array.isArray(p) && p.length === 8 && typeof p[0] === "string" &&
  Number.isInteger(p[1]) && Number.isInteger(p[2]) && p.slice(3).every(isView);

// The fixture has five views per channel. Use only the model's own observations.
function inspect({ decodedDependencies: deps, decodedPolicies: policies }) {
  const successors = new Map(), fees = new Map();
  for (const [child, parents] of Object.entries(deps)) {
    if (!isView(child) || !Array.isArray(parents) || parents.length !== 1 || !isView(parents[0])) continue;
    const parent = parents[0];
    if (!successors.has(parent)) successors.set(parent, []);
    successors.get(parent).push(child);
  }
  for (const p of Object.values(policies)) {
    if (!isPolicy(p)) continue;
    if (!fees.has(p[7])) fees.set(p[7], new Set());
    fees.get(p[7]).add(p[2]);
  }
  const conflicts = [], unavailable = [], proposals = new Map();
  for (const [name, p] of Object.entries(policies)) {
    if (!isPolicy(p) || p.slice(4).some(id => !Array.isArray(deps[id]) || deps[id].length !== 1)) {
      unavailable.push(name);
      continue;
    }
    if (p.slice(4).every((id, i) => deps[id][0] === p[i + 3])) continue;
    conflicts.push(name);
    const chain = [p[3]];
    while (chain.length < 5) {
      const next = successors.get(chain.at(-1));
      if (next?.length !== 1 || chain.includes(next[0])) break;
      chain.push(next[0]);
    }
    const rates = fees.get(chain.at(-1));
    if (chain.length === 5 && rates?.size === 1) {
      proposals.set(name, [p[0], p[1], ...rates, ...chain]);
    }
  }
  return { conflicts, unavailable, proposals };
}

function summarize(runs, reference) {
  const totals = { channels: 0, original: 0, unavailable: 0, conflicts: 0, proposed: 0,
    recovered: 0, regressed: 0, after: 0 };
  for (const { investigation } of runs) {
    if (!investigation) continue;
    const { conflicts, unavailable, proposals } = inspect(investigation);
    for (const [name, expected] of Object.entries(reference)) {
      const actual = investigation.decodedPolicies[name];
      const before = isDeepStrictEqual(actual, expected);
      const after = isDeepStrictEqual(proposals.get(name) ?? actual, expected);
      totals.channels++;
      totals.original += Number(before);
      totals.unavailable += Number(actual === undefined || unavailable.includes(name));
      totals.conflicts += Number(conflicts.includes(name));
      totals.proposed += Number(proposals.has(name));
      totals.recovered += Number(!before && after);
      totals.regressed += Number(before && !after);
      totals.after += Number(after);
    }
  }
  return totals;
}

const files = process.argv.slice(2);
if (!files.length) throw Error("Supply one or more long-task JSON reports.");
for (const file of files) {
  const report = JSON.parse(await readFile(file, "utf8"));
  for (const engine of ["filo", "pi"]) {
    if (!report[engine]) continue;
    const totals = summarize(report[engine].runs, report.reference.policies);
    console.log(JSON.stringify({ report: basename(file), engine, ...totals }));
  }
}
