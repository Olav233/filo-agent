// An external agent that runs one process per conversation. A crash or a stop concerns that
// conversation only, and what the process may do is set when it starts.
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { lineDelta, linePatch } from "./file-changes.js";
import { CALL_MS, clipped, ExternalAgent, output } from "./external-agent.js";
import { RpcError, readLines } from "./rpc.js";

const EXIT_MS = 3000;

export class ProcessAgent extends ExternalAgent {
  freshMs = 30 * 60_000;
  retryMs = 5 * 60_000; // the settings can ask again at any time

  /** Runs `use(link)` with a process that only answers questions about itself. */
  async briefly(open) {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    const probe = { cwd: this.dir, probing: true, readOnly: true, calls: new Map(), items: [] };
    try { return await open(probe); } finally { await this.leave(probe); }
  }

  /** Starts the process of `thread`. Its end fails whatever is still waiting for it. */
  async launchFor(thread, args, env) {
    // Its process held the conversation. A new one would go on without knowing what came before.
    if (thread.launched) throw new RpcError(-32001, `${this.name} 的会话已经中断。`);
    const child = await this.spawn(args, { cwd: thread.cwd, env });
    thread.launched = true;
    const link = thread.link = { child, closed: false };
    link.gone = new Promise(done => { child.once("error", done); child.once("exit", done); }).then(() => {
      link.closed = true;
      if (thread.link === link) thread.link = null;
      link.lost?.(Object.assign(new RpcError(-32001, `${this.name} 意外退出。`), { unavailable: true }));
    });
    return link;
  }

  async leave(thread) {
    const { link } = thread;
    if (!link) return;
    thread.link = null;
    link.child.stdin.end();
    link.child.kill();
    const force = setTimeout(() => link.child.kill("SIGKILL"), EXIT_MS);
    await link.gone;
    clearTimeout(force);
  }

  // ---- What the subclasses share in reading a tool call

  path(thread, value) { return typeof value === "string" && value ? resolve(thread.cwd, value) : null; }
  /** The changed files of one call, as the thread view shows them. */
  edited(thread, id, { tool, input, paths, diffs = [], patch, text, isError }) {
    isError ||= thread.declined.has(id);
    const files = paths.length ? paths : [null];
    files.forEach((path, index) => {
      const own = diffs.filter(diff => diff.path === path);
      const change = !isError && path && { path, ...own.map(diff => lineDelta(diff.oldText ?? "", diff.newText ?? "")).filter(Boolean)
        .reduce((sum, { add, del }) => ({ add: sum.add + add, del: sum.del + del }), { add: 0, del: 0 }) };
      // Most agents hand over the text before and after. The thread view shows lines.
      const lines = (!index && patch) || own.map(diff => linePatch(diff.oldText ?? "", diff.newText ?? "")).filter(Boolean).join("\n");
      this.completed(thread, index ? `${id}:${index}` : id, { tool, input: path ? { path } : input,
        result: output(index ? "" : text, change && { ...(lines && { patch: clipped(lines) }), fileChange: { path, stats: { add: change.add, del: change.del } } }),
        isError, ...(change && { fileChange: change }) });
    });
  }
}

/** JSON lines both ways, for agents that do not speak JSON-RPC. `take(message)` handles what they
 *  send; `ask(message, answers)` sends one and waits for the message that `answers` accepts. */
export function jsonLines(link, take) {
  const waiting = new Set();
  const fail = error => { for (const wait of [...waiting]) wait.fail(error); };
  const lost = link.lost;
  link.lost = error => { lost?.(error); fail(error); };
  readLines(link.child.stdout, line => {
    let message;
    try { message = JSON.parse(line); } catch { return; }
    if (!message || typeof message !== "object") return;
    for (const wait of [...waiting]) if (wait.answers(message)) wait.done(message);
    take(message);
  });
  link.send = message => { if (!link.closed && link.child.stdin.writable) link.child.stdin.write(JSON.stringify(message) + "\n"); };
  link.wait = (answers, ms) => new Promise((done, failed) => {
    const wait = { answers };
    const end = settle => value => { waiting.delete(wait); clearTimeout(timer); settle(value); };
    const timer = ms && setTimeout(() => wait.fail(new RpcError(-32002, "没有回应。")), ms);
    wait.done = end(done);
    wait.fail = end(failed);
    waiting.add(wait);
    if (link.closed) wait.fail(new RpcError(-32001, "已退出。"));
  });
  link.ask = (message, answers, ms = CALL_MS) => { const answer = link.wait(answers, ms); link.send(message); return answer; };
  return link;
}
export const textOf = content => typeof content === "string" ? content
  : (Array.isArray(content) ? content : []).map(part => part?.text ?? part?.content?.text ?? "").filter(Boolean).join("\n");
/** What the user's words come with, for an agent that takes no separate instructions. */
export const preface = (context, sections = true) =>
  [...(sections ? Object.values(context?.sections ?? {}) : []), context?.hidden].filter(Boolean).join("\n\n");
