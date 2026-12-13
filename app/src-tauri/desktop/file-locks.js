// File locks between requirements, the agent side (the app keeps the locks: src/lib/fileLocks.js).
// Installed for project leads and workers only. Before an edit or write, the call waits until the
// app grants this requirement the file; a read of a file another requirement holds gets a warning.
// Both go to the app through the extension dialog channel, like approvals. Installed right after
// the approval gate, so a call the user refuses never takes a lock and the file snapshot that
// file-changes.js takes is from after the wait.
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

/** The path the app locks: absolute, symlinks resolved (also for a file that does not exist yet). */
export function lockPath(raw, cwd) {
  const full = resolve(cwd, String(raw).replace(/^~(?=\/|$)/, () => homedir()));
  try { return realpathSync.native(full); } catch {}
  try { return join(realpathSync.native(dirname(full)), basename(full)); } catch { return full; }
}

function parse(reply) {
  try { return JSON.parse(reply); } catch { return null; }
}

export function staleReason(raw, by) {
  return `\`${raw}\` 刚被${by}改过，你之前看到的内容已经过时，这次修改没有执行。先重新读这个文件，再基于最新内容修改。`;
}

export function readWarning(by) {
  return `注意：这个文件正被${by}修改，下面可能是改到一半的内容。不要基于它做决定；需要它的最终版本时，先做别的部分，最后再读。`;
}

export function installFileLocks(pi) {
  pi.on("tool_call", async (event, ctx) => {
    if (!["edit", "write"].includes(event.toolName) || !ctx.hasUI) return;
    const raw = event.input?.path;
    if (typeof raw !== "string" || !raw) return;
    const path = lockPath(raw, ctx.cwd || process.cwd());
    const reply = parse(await ctx.ui.input(JSON.stringify({ piDesktopLock: 1, op: "write", path }), "", { signal: ctx.signal }));
    if (!reply) return { block: true, reason: "等待文件锁时被取消。" };
    if (reply.ok === false) return { block: true, reason: reply.reason };
    if (reply.changed) return { block: true, reason: staleReason(raw, reply.changed) };
  });

  pi.on("tool_result", async (event, ctx) => {
    if (event.toolName !== "read" || event.isError || !ctx.hasUI) return;
    const raw = event.input?.path;
    if (typeof raw !== "string" || !raw) return;
    const path = lockPath(raw, ctx.cwd || process.cwd());
    const reply = parse(await ctx.ui.input(JSON.stringify({ piDesktopLock: 1, op: "read", path }), "", { signal: ctx.signal }));
    if (!reply?.lockedBy) return;
    return { content: [{ type: "text", text: readWarning(reply.lockedBy) }, ...(event.content || [])] };
  });
}
