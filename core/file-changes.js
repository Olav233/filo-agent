// Capture bounded text snapshots in the core; only the path and counts enter the session.
import { openSync, closeSync, readSync, fstatSync, constants } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, normalize, resolve } from "node:path";

const limit = 1024 * 1024;
export function snapshot(path) {
  let fd;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > limit) return null;
    const bytes = Buffer.alloc(stat.size + 1);
    if (readSync(fd, bytes, 0, bytes.length, 0) !== stat.size || bytes.subarray(0,stat.size).includes(0)) return null;
    return new TextDecoder("utf-8", {fatal:true,ignoreBOM:true}).decode(bytes.subarray(0,stat.size));
  } catch (e) {
    return e.code === "ENOENT" ? "" : null;
  } finally { if (fd !== undefined) closeSync(fd); }
}

// Longest common subsequence after trimming unchanged ends. Bound worst-case work.
export function lineDelta(before, after) {
  if (before === null || after === null) return null;
  if (before === after) return {add:0, del:0};
  const lines = text => text.match(/[^\n]*\n|[^\n]+$/g) || [];
  const a = lines(before), b = lines(after);
  let i = 0, x = a.length, y = b.length;
  while (i < x && i < y && a[i] === b[i]) i++;
  while (x > i && y > i && a[x-1] === b[y-1]) { x--; y--; }
  if (x === i || y === i) return {add:y-i, del:x-i};
  if ((x-i)*(y-i) > 2000000) return null;
  const row = new Uint32Array(y-i+1);
  for (let ai=i; ai<x; ai++) {
    let diagonal = 0;
    for (let bi=i; bi<y; bi++) {
      const j = bi-i+1, old = row[j];
      row[j] = a[ai] === b[bi] ? diagonal+1 : Math.max(old,row[j-1]);
      diagonal = old;
    }
  }
  const shared = row[y-i];
  return {add:y-i-shared,del:x-i-shared};
}

/** The changed lines with a little around them, as in a unified diff. The texts may be parts of a
 *  file, so no line numbers are given. */
export function linePatch(before, after, around = 3) {
  if (before === after) return "";
  const lines = text => text === "" ? [] : text.replace(/\r?\n$/, "").split(/\r?\n/);
  const a = lines(before), b = lines(after), rows = [];
  let i = 0, x = a.length, y = b.length;
  while (i < x && i < y && a[i] === b[i]) i++;
  while (x > i && y > i && a[x-1] === b[y-1]) { x--; y--; }
  for (const line of a.slice(0, i)) rows.push(" " + line);
  const n = x - i, m = y - i, width = m + 1;
  if (n * m > 2000000) rows.push(...a.slice(i, x).map(line => "-" + line), ...b.slice(i, y).map(line => "+" + line));
  else {
    // Longest common subsequence of what is left, from the end, so it reads off from the start.
    const best = new Uint32Array((n + 1) * width);
    for (let p = n - 1; p >= 0; p--) for (let q = m - 1; q >= 0; q--) {
      best[p*width+q] = a[i+p] === b[i+q] ? best[(p+1)*width+q+1] + 1 : Math.max(best[(p+1)*width+q], best[p*width+q+1]);
    }
    for (let p = 0, q = 0; p < n || q < m;) {
      if (p < n && q < m && a[i+p] === b[i+q]) { rows.push(" " + a[i+p]); p++; q++; }
      else if (p < n && (q === m || best[(p+1)*width+q] >= best[p*width+q+1])) rows.push("-" + a[i+p++]);
      else rows.push("+" + b[i+q++]);
    }
  }
  for (const line of a.slice(x)) rows.push(" " + line);
  const kept = new Set();
  rows.forEach((row, at) => { if (row[0] !== " ") for (let near = at - around; near <= at + around; near++) kept.add(near); });
  const out = [];
  rows.forEach((row, at) => { if (kept.has(at)) { if (!kept.has(at - 1) || !at) out.push("@@"); out.push(row); } });
  return out.join("\n");
}

function legacyStats(details) {
  const diff = details?.patch || details?.diff;
  if (typeof diff !== "string" || !diff) return null;
  let add = 0, del = 0, inHunk = !details.patch;
  for (const line of diff.split("\n")) {
    if (line.startsWith("@@")) inHunk = true;
    if (!inHunk) continue;
    if (line.startsWith("+")) add++;
    else if (line.startsWith("-")) del++;
  }
  return { add, del };
}

function count(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

export function fileChangeOf(item, cwd) {
  if (item.isError || !["write", "edit"].includes(item.tool) || !item.result) return null;
  const details = item.result.details;
  const raw = item.fileChange?.path || details?.fileChange?.path ||
    (Array.isArray(details?.paths) ? details.paths[0] : null) || item.filePath;
  if (typeof raw !== "string" || !raw || raw.includes("\0")) return null;
  const expanded = raw.replace(/^~(?=$|[/\\])/, () => homedir());
  if (!isAbsolute(expanded) && !cwd) return null;
  const path = isAbsolute(expanded) ? normalize(expanded) : resolve(cwd, expanded);
  const stats = item.fileChange ?? legacyStats(details) ?? details?.fileChange?.stats;
  return { path, add: count(stats?.add), del: count(stats?.del) };
}

export function childFileChangesOf(item, cwd) {
  const calls = item.result?.details?.childCalls;
  if (item.tool !== "run_code" || !Array.isArray(calls)) return [];
  return calls.flatMap(call => {
    const change = fileChangeOf({ tool: call?.tool, isError: call?.isError,
      result: { details: { fileChange: call?.fileChange } } }, cwd);
    return change ? [change] : [];
  });
}

export function mergeChange(previous, change) {
  for (const name of ["add", "del"]) {
    previous[name] = previous[name] === null || change[name] === null ? null : previous[name] + change[name];
  }
  return previous;
}

export function changesByTurn(items) {
  const summaries = new Map();
  let lastAssistant = null;
  let files = new Map();
  const finish = () => {
    if (lastAssistant && files.size) summaries.set(lastAssistant, [...files.values()]);
    lastAssistant = null;
    files = new Map();
  };
  for (const item of items) {
    if (item.kind === "user") finish();
    else if (item.kind === "assistant") lastAssistant = item.id;
    else {
      for (const change of item.fileChange ? [item.fileChange] : item.childFileChanges ?? []) {
        const previous = files.get(change.path);
        if (previous) mergeChange(previous, change);
        else files.set(change.path, { ...change });
      }
    }
  }
  finish();
  return summaries;
}

