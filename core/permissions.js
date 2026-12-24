import { availableParallelism } from "node:os";
import { basename, isAbsolute, relative, sep } from "node:path";
import { createFileLocks } from "./file-locks.js";
import { snapshot, lineDelta } from "./file-changes.js";
import { isReadOnlyCommand } from "./command-policy.js";
import { checkScope, loadRoots } from "./scope.js";

/** Whether a tool call only looks: a read, or a command known to change nothing. */
export const harmless = params => params.kind === "read" ||
  (params.tool === "bash" && isReadOnlyCommand(params.input?.command));

export class Permissions {
  #commands = new Set();
  #waiting = [];
  #snapshots = new Map();
  #projects = new Map(); // thread id -> files changed while it holds its whole project
  #roots = { projects: [], workspace: null };

  constructor({ limit = Math.max(2, Math.floor(availableParallelism() / 2)) } = {}) {
    this.defaultLimit = limit;
    this.limit = limit;
    this.files = createFileLocks();
  }

  configure(config) {
    this.limit = config?.commandLimit || this.defaultLimit;
    this.#drainCommands();
    const projects = config ? Array.from(config.projects.values(), project => project.cwd).sort() : [];
    const next = { projects, workspace: config?.workspaceRoot ?? null };
    const changed = JSON.stringify(next) !== JSON.stringify(this.#roots);
    this.#roots = next;
    return changed;
  }

  evaluate(thread, params) {
    const mode = thread.approval ?? "ask";
    const looks = harmless(params);
    // An agent that does not ask before each change takes the project before it starts.
    if (params.kind === "project") {
      return mode === "plan" ? { decision: "deny", reason: "只读规划模式不允许修改项目。" } : { decision: "allow" };
    }
    const scope = mode === "full" || !thread.cwd ? null :
      checkScope(params.tool, params.input, {
        cwd: thread.cwd, roots: { ...loadRoots(thread.cwd), ...this.#roots },
        granted: [...(thread.grantedDirectories ?? [])], readOnlyCommand: isReadOnlyCommand,
      });
    if (mode === "plan" && (!looks || scope?.scope === "root")) {
      return { decision: "deny", reason: "只读规划模式不允许此工具执行。" };
    }
    if (params.kind === "write" && (!thread.cwd || !params.paths?.length ||
        params.paths.some(path => typeof path !== "string" || !isAbsolute(path)))) {
      return { decision: "deny", reason: "写操作缺少已解析的绝对文件路径。" };
    }
    if (scope) return { decision: "ask", scope };
    // `outside`: it asks to leave its own sandbox. Full access does not stand for that.
    if (params.outside && !looks) return { decision: "ask" };
    if (looks || mode === "full" || (mode === "edits" && params.kind === "write")) return { decision: "allow" };
    return { decision: "ask" };
  }

  async allow(thread, params, note, signal, waiting) {
    // A requirement's lead and workers share locks; so do a project session and the workers it sent.
    const owner = { id: thread.lockOwner ?? thread.requirementId ?? thread.threadId, title: thread.name ?? thread.threadId,
      since: thread.startedAt ?? 0 };
    const key = this.#key(params);
    const paths = [...new Set(params.paths ?? [])].filter(path => typeof path === "string" && isAbsolute(path)).sort();
    if (signal.aborted) return null;
    if (params.kind === "read") {
      const owners = [...new Set(paths.map(path => this.files.read(owner, path).lockedBy).filter(Boolean))];
      const reasons = [note, ...owners.map(name => `此文件正在由${name}修改，读取结果可能不是最终版本。`)].filter(Boolean);
      return reasons.length ? { decision: "allow", annotate: reasons.join("\n") } : { decision: "allow" };
    }
    if (params.kind === "project") {
      const result = await this.files.acquire(owner, thread.cwd, signal, (holder, path) => {
        waiting("file-lock", { holderId: holder.id, title: holder.title, path: relative(thread.cwd, path) || basename(path) });
      }, thread.threadId);
      if (signal.aborted) return null;
      if (!result.ok) return { decision: "deny", reason: result.reason };
      this.#projects.set(thread.threadId, new Set());
    }
    if (params.kind === "write") {
      for (const path of paths) {
        const result = await this.files.acquire(owner, path, signal, holder => {
          const local = thread.cwd && relative(thread.cwd, path);
          waiting("file-lock", { holderId: holder.id, title: holder.title,
            path: local && local !== ".." && !local.startsWith(".." + sep) ? local : path });
        });
        if (signal.aborted) return null;
        if (!result.ok || result.changed) {
          return { decision: "deny", reason: result.reason ??
            `${result.changed}已修改此文件，请先重新读取。` };
        }
      }
      this.#snapshots.set(key, new Map(paths.map(path => [path, snapshot(path)])));
    }
    if (params.kind === "exec") {
      const usable = await this.#command(key, signal, waiting);
      if (!usable || signal.aborted) {
        this.#releaseCommand(key);
        return null;
      }
    }
    return note ? { decision: "allow", annotate: note } : { decision: "allow" };
  }

  #key(params) {
    return JSON.stringify([params.threadId, params.toolCallId]);
  }

  #command(key, signal, waiting) {
    if (signal.aborted) return Promise.resolve(false);
    if (this.#commands.size < this.limit) {
      this.#commands.add(key);
      return Promise.resolve(true);
    }
    return new Promise(resolve => {
      const request = { key, signal, resolve, cancel: () => {
        const index = this.#waiting.indexOf(request);
        if (index >= 0) this.#waiting.splice(index, 1);
        resolve(false);
      } };
      this.#waiting.push(request);
      signal.addEventListener("abort", request.cancel, { once: true });
      waiting("command-limit");
    });
  }

  #releaseCommand(key) {
    if (this.#commands.delete(key)) this.#drainCommands();
  }

  #drainCommands() {
    while (this.#commands.size < this.limit && this.#waiting.length) {
      const request = this.#waiting.shift();
      request.signal.removeEventListener("abort", request.cancel);
      if (request.signal.aborted) {
        request.resolve(false);
      } else {
        this.#commands.add(request.key);
        request.resolve(true);
      }
    }
  }

  complete(params) {
    const key = this.#key(params);
    this.#releaseCommand(key);
    const before = this.#snapshots.get(key);
    this.#snapshots.delete(key);
    const held = this.#projects.get(params.threadId);
    for (const path of before?.keys() ?? (params.fileChange ? [params.fileChange.path] : [])) held?.add(path);
    if (!before || params.isError || before.size !== 1) return params;
    const [[path, text]] = before;
    const actual = lineDelta(text, snapshot(path));
    return actual ? { ...params, fileChange: { path, ...actual } } : params;
  }

  releaseThread(thread) {
    for (const key of [...this.#commands]) if (JSON.parse(key)[0] === thread.threadId) this.#releaseCommand(key);
    for (const key of this.#snapshots.keys()) if (JSON.parse(key)[0] === thread.threadId) this.#snapshots.delete(key);
    const changed = this.#projects.get(thread.threadId);
    if (changed) {
      this.#projects.delete(thread.threadId);
      this.files.releaseProject(thread.threadId, changed);
    }
    if (!thread.requirementId && !thread.lockOwner) this.files.release(thread.threadId);
  }

  releaseRequirement(id) {
    this.files.release(id);
  }
}
