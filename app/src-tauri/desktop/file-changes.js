// Capture bounded text snapshots in the engine; only the path and counts enter the session.
import { openSync, closeSync, readSync, fstatSync, constants, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { homedir } from "node:os";

const limit = 1024 * 1024;
function snapshot(path) {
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

export function installFileChanges(pi) {
  const pending = new Map();
  pi.on("tool_call", (e,ctx) => {
    if (e.toolName !== "write" || typeof e.input?.path !== "string") return;
    const path = resolve(ctx.cwd, e.input.path.replace(/^~(?=\/|$)/, () => homedir()));
    let canonical = path;
    try { canonical = realpathSync.native(path); } catch {}
    const overlaps = [...pending.values()].filter(other => other.canonical === canonical);
    for (const other of overlaps) other.before = null;
    pending.set(e.toolCallId,{path,canonical,before:overlaps.length ? null : snapshot(path)});
  });
  pi.on("tool_result", e => {
    if (e.isError || !["edit","write"].includes(e.toolName)) return;
    const raw = e.input?.path;
    if (!raw) return;
    const record = pending.get(e.toolCallId);
    const path = record?.path || resolve(process.cwd(),raw.replace(/^~(?=\/|$)/, () => homedir()));
    let canonical;
    try { canonical = realpathSync.native(path); } catch { canonical = path; }
    const fileChange = {path:canonical};
    if (record?.before != null) fileChange.stats = lineDelta(record.before,snapshot(path));
    return {details:{...e.details, fileChange}};
  });
  pi.on("tool_execution_end", e => { pending.delete(e.toolCallId); });
  pi.on("session_shutdown", () => pending.clear());
}
