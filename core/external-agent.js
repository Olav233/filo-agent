// What every other coding agent on this computer has in common when Filo hands it work
// (docs/decisions.md 2026-12-23 and 2026-12-24). A subclass drives the user's own program and
// speaks the Filo agent protocol towards the core, so permissions, file locks, changed files and
// the thread view treat it like filo-agent. Each program signs itself in; nothing here reads its
// credentials.
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { access, constants, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import AGENTS from "./external-agents.json" with { type: "json" };
import { RpcError } from "./rpc.js";

export { AGENTS };
export { LEVELS } from "./thinking-levels.js";
/** The other agent behind this model, by its provider id. Only the list of worker models holds one. */
export const externalAgent = model => AGENTS.find(agent => agent.id === model?.provider);
export const CALL_MS = 15_000;
const FRESH_MS = 5 * 60_000, RETRY_MS = 30_000, HALT_MS = 5000, OUTPUT_LIMIT = 50_000;
const ID = /^[0-9a-f-]{36}$/;

export const output = (text, details) => ({ content: text ? [{ type: "text", text }] : [], ...(details && { details }) });
export const clipped = text => text.length > OUTPUT_LIMIT ? "[…]\n" + text.slice(-OUTPUT_LIMIT) : text;
/** A failure whose cause is the agent's account or service: another model may do the work. */
export const unavailable = message => Object.assign(new RpcError(-32004, message), { unavailable: true });
export const signedOut = message => Object.assign(unavailable(message), { signedOut: true });

const run = (command, args) => new Promise(done =>
  execFile(command, args, { timeout: 5000, windowsHide: true }, (error, stdout) => done(error ? "" : stdout)));
/** "codex-cli 0.180.0", "omp/19.8.11" and "2.1.283 (Claude Code)" → the number alone. */
export const versionIn = text => /\d+\.\d+[\w.+-]*/.exec(text)?.[0];
const usable = path => access(path, constants.X_OK).then(() => true, () => false);
let shellPath; // asked once: the login shell can take a second
const loginPath = env => shellPath ??= process.platform === "win32" || !isAbsolute(env.SHELL ?? "") ? Promise.resolve("")
  : run(env.SHELL, ["-lic", 'printf "\\n%s" "$PATH"']).then(text => text.split("\n").at(-1));

/** The user's own program and the PATH it runs with. An app started from the Dock has a bare PATH,
 *  so the login shell is asked as well. */
export async function findProgram(command, env = process.env) {
  const name = process.platform === "win32" ? command + ".exe" : command;
  let path = env.PATH ?? "";
  const within = async list => {
    for (const folder of list.split(delimiter)) if (isAbsolute(folder) && await usable(join(folder, name))) return join(folder, name);
    return null;
  };
  let binary = await within(path);
  if (!binary) {
    path = await loginPath(env) || path;
    binary = await within(path);
  }
  binary ??= await within(["/opt/homebrew/bin", "/usr/local/bin", join(homedir(), ".local/bin"),
    ...(command === "codex" ? ["/Applications/Codex.app/Contents/Resources"] : [])].join(delimiter));
  return binary && { binary, path };
}

export class ExternalAgent {
  threads = new Map(); // Filo thread id → its state
  stopping = false;
  #catalog = null; // { at, status, models }
  #probing = null;

  /** `launch` is for tests: { binary, args, env }. A `disabled` one offers no models. */
  constructor(id, { dir, handlers, launch, trash, disabled = false }) {
    const { name, command } = AGENTS.find(agent => agent.id === id);
    Object.assign(this, { id, name, command, dir, handlers, launch, disabled });
    this.trash = trash ?? (process.platform === "darwin" ? join(homedir(), ".Trash") : join(dir, "deleted"));
  }

  has(threadId) { return this.threads.has(threadId); }
  owns(reference) { return typeof reference === "string" && reference.startsWith(this.id + ":"); }

  // ---- For subclasses: probe() → models · begin(thread, input, context) → how the turn ended ·
  // steer(thread, input) · halt(thread) makes begin() return · leave(thread) · shutdown()

  steer() { throw new RpcError(-32000, `${this.name} 正在工作，请稍后再发送。`); }
  leave() {}
  shutdown() {}

  async spawn(args, { cwd, env } = {}) {
    if (this.stopping) throw new RpcError(-32001, "Core is shutting down");
    const found = this.launch ? { binary: this.launch.binary, path: process.env.PATH } : await findProgram(this.command);
    if (!found) throw Object.assign(unavailable(`没有找到 ${this.name}。`), { missing: true });
    if (this.stopping) throw new RpcError(-32001, "Core is shutting down");
    const child = spawn(found.binary, [...this.launch?.args ?? [], ...args], { cwd, stdio: ["pipe", "pipe", "ignore"], windowsHide: true,
      env: { ...process.env, PATH: found.path, ...env, ...this.launch?.env } });
    child.on("error", () => {});
    child.stdin.on("error", () => {});
    return child;
  }

  // ---- Its models

  /** What it can run now, and nothing while it is missing or signed out. With `known` it only
   *  gives what was read before: asking an agent about its account can take seconds. */
  async models({ known: only = false, refresh = false } = {}) {
    if (this.disabled || only) return this.#catalog?.models ?? [];
    const known = this.#catalog, usable = known?.models.length > 0;
    if (!refresh && known && Date.now() - known.at < (usable ? this.freshMs ?? FRESH_MS : this.retryMs ?? RETRY_MS)) return known.models;
    this.#probing ??= Promise.all([this.probe(), this.#version()]).then(([models, version]) => ({ status: models.length ? "ready" : "empty", models: models.map(model => ({ ...model, ...(version && { version }) })) }),
      error => ({ status: error.missing ? "missing" : error.signedOut ? "signed-out" : "failed", models: [],
        ...(!error.missing && !error.signedOut && { detail: String(error.message).slice(0, 200) }) })).then(result => {
      this.#catalog = { at: Date.now(), ...result };
      return result.models;
    }).finally(() => { this.#probing = null; });
    // An old list still serves while it is read again.
    return usable && !refresh ? known.models : this.#probing;
  }
  async state(options) {
    const models = await this.models(options);
    return { id: this.id, status: this.disabled ? "missing" : this.#catalog?.status ?? "missing", models: models.length,
      ...(this.#catalog?.detail && { detail: this.#catalog.detail }) };
  }
  /** What the program calls its version, or nothing. */
  async #version() {
    if (this.launch) return this.launch.version;
    const { binary } = await findProgram(this.command) ?? {};
    return binary && versionIn(await run(binary, ["--version"]));
  }
  model(id, name, more) {
    return { provider: this.id, id, name: `${this.name} · ${name}`, external: true, input: ["text"], thinkingLevels: [], ...more };
  }

  // ---- Calls of the core

  async call(method, params) {
    switch (method) {
      case "thread/start": return this.#openThread(params);
      case "turn/start": return this.#turn(params);
      case "turn/abort": return this.#interrupt(this.#thread(params));
      case "thread/close": return this.#close(this.#thread(params));
      case "thread/stats": return this.stats(this.#thread(params));
      case "queue/clear": return { steering: [], followUp: [] };
      case "thread/read": {
        const { name, items, stats } = await this.#record(params.sessionRef);
        return { name, items, stats };
      }
      case "thread/rename": {
        if (!params.sessionRef) return null;
        await this.#write(params.sessionRef, { ...await this.#record(params.sessionRef), name: params.name });
        return null;
      }
      case "thread/delete": {
        await mkdir(this.trash, { recursive: true });
        for (const reference of params.sessionRefs ?? [params.sessionRef]) {
          const file = this.#file(reference);
          await rename(file, join(this.trash, `${this.name} ${file.slice(-41)}`)).catch(error => { if (error.code !== "ENOENT") throw error; });
        }
        return null;
      }
      default: throw new RpcError(-32000, `${this.name} 会话不支持这个操作。`);
    }
  }

  #thread({ threadId }) {
    const thread = this.threads.get(threadId);
    if (!thread) throw new RpcError(-32001, `${this.name} 会话已结束。`);
    return thread;
  }

  async #openThread({ threadId, cwd, name, model, thinking, external }) {
    if (this.threads.has(threadId)) throw new RpcError(-32000, "Thread ID is already in use");
    const thread = { threadId, cwd, name, model, thinking, ...external, reference: `${this.id}:${randomUUID()}`, created: Date.now(),
      items: [], turnId: null, calls: new Map(), requests: new Map(), declined: new Set(), usage: null, context: null, window: null, saying: null, saving: Promise.resolve() };
    this.threads.set(threadId, thread);
    try { await this.save(thread); } catch (error) { this.threads.delete(threadId); throw error; }
    return { threadId, sessionRef: thread.reference, model, thinking };
  }

  async #turn({ threadId, input, context, behavior }) {
    const thread = this.#thread({ threadId });
    if (thread.turnId) {
      if (behavior !== "steer") throw new RpcError(-32000, `${this.name} 正在工作，请稍后再发送。`);
      await this.steer(thread, input);
      this.item(thread, { id: randomUUID(), kind: "user", input });
      return { turnId: thread.turnId };
    }
    const turnId = thread.turnId = randomUUID();
    this.emit(thread, "turn/started", {});
    this.item(thread, { id: randomUUID(), kind: "user", input });
    // The core answers for the start only. What goes wrong from here on ends the turn.
    thread.work = this.#work(thread, turnId, input, context).catch(error => ({ status: "failed", message: error.message, unavailable: error.unavailable }))
      .then(outcome => { if (thread.turnId === turnId) this.#settle(thread, outcome); });
    return { turnId };
  }

  async #work(thread, turnId, input, context) {
    // It does not ask before each change, or not for all of them, so the whole project is taken
    // for it beforehand.
    if (!thread.readOnly) {
      const { decision, reason } = await this.ask(thread, { toolCallId: turnId, tool: this.command, kind: "project", input: {}, paths: [thread.cwd] });
      if (thread.turnId !== turnId) return;
      if (decision !== "allow") throw new RpcError(-32000, reason || "没有获准修改这个项目。");
    }
    return this.begin(thread, input, context);
  }

  // The project stays taken until the agent has really stopped.
  async #interrupt(thread) {
    if (!thread.turnId || thread.halting) return thread.halting ?? null;
    for (const id of [...thread.requests.keys()]) this.withdraw(thread, id);
    thread.halting = (async () => {
      const halted = Promise.resolve(this.halt(thread)).catch(() => {});
      await Promise.race([Promise.all([halted, thread.work]), new Promise(done => setTimeout(done, HALT_MS).unref?.())]);
      if (thread.turnId) await this.leave(thread);
      this.#settle(thread, { status: "aborted" });
      thread.halting = null;
      return null;
    })();
    return thread.halting;
  }

  async #close(thread) {
    await this.#interrupt(thread);
    await this.save(thread).catch(() => {});
    this.threads.delete(thread.threadId);
    await this.leave(thread);
    return null;
  }

  async stop() {
    this.stopping = true;
    await Promise.all([...this.threads.values()].map(thread => this.save(thread).catch(() => {})));
    await Promise.all([...this.threads.values()].map(thread => this.leave(thread)));
    await this.shutdown();
  }

  // ---- What it reports

  emit(thread, method, params) {
    this.handlers.onEvent({ method, params: { threadId: thread.threadId, turnId: thread.turnId, ...params } });
  }
  item(thread, item) {
    const at = thread.items.findIndex(entry => entry.id === item.id);
    item = { timestamp: thread.items[at]?.timestamp ?? Date.now(), ...item };
    if (at < 0) thread.items.push(item); else thread.items[at] = item;
    this.emit(thread, "item/completed", { item: structuredClone(item) });
  }
  /** A piece of what it says or thinks. The pieces make one message, up to its next tool call. */
  say(thread, piece) {
    if (!thread.turnId || !(piece.text || piece.reasoning)) return;
    if (!thread.saying) {
      thread.saying = { id: randomUUID(), text: "", reasoning: "" };
      this.emit(thread, "item/started", { item: { id: thread.saying.id, kind: "assistant", text: "" } });
    }
    for (const part of ["text", "reasoning"]) thread.saying[part] += piece[part] ?? "";
    this.emit(thread, "item/delta", { itemId: thread.saying.id, ...piece });
  }
  said(thread, stopReason = "tool_calls") {
    const { id, text, reasoning } = thread.saying ?? {};
    thread.saying = null;
    if (id) this.item(thread, { id, kind: "assistant", text, ...(reasoning && { reasoning }), stopReason });
  }
  started(thread, id, { tool, input }) {
    this.said(thread);
    this.emit(thread, "tool/started", { toolCallId: id, tool, input });
  }
  completed(thread, id, call) {
    // Refused, so it never ran, however the agent words it.
    if (thread.declined.has(id)) call = { ...call, isError: true, result: { ...call.result, details: { ...call.result.details, declined: true } } };
    thread.items.push({ id: randomUUID(), kind: "toolCall", toolCallId: id, ...call });
    this.emit(thread, "tool/completed", { toolCallId: id, ...call });
    void this.save(thread).catch(() => {});
  }

  #settle(thread, { status, message, unavailable } = { status: "done" }) {
    if (!thread.turnId) return;
    for (const id of [...thread.requests.keys()]) this.withdraw(thread, id);
    if (thread.halting) status = "aborted";
    // Kept with the conversation, so that whoever opens it later sees why it ended.
    if (status === "failed" && message) {
      const { id = randomUUID(), text = "", reasoning } = thread.saying ?? {};
      thread.saying = null;
      this.item(thread, { id, kind: "assistant", text, ...(reasoning && { reasoning }), stopReason: "error", errorMessage: message });
    } else this.said(thread, status === "done" ? "stop" : status);
    // Work already done is not done again by another model.
    const untouched = !thread.items.some(item => item.kind === "toolCall");
    this.emit(thread, "turn/settled", { status,
      ...(status === "failed" && message && { error: message, modelError: { code: this.command, message, unavailable: Boolean(unavailable && untouched) } }) });
    thread.turnId = null;
    thread.calls.clear();
    thread.declined.clear();
    void this.save(thread).catch(() => {});
  }

  // ---- What it asks for

  ask(thread, params, key = params.toolCallId) {
    const id = `${this.id}/${randomUUID()}`;
    if (!thread.turnId || thread.halting) return Promise.resolve({ decision: "deny" });
    return new Promise(answer => {
      thread.requests.set(key, { id, answer });
      this.handlers.onRequest({ id, method: "tool/permission", params: { threadId: thread.threadId, ...params } }, {
        send: ({ result }) => { if (thread.requests.get(key)?.id === id) thread.requests.delete(key); answer(result ?? { decision: "deny" }); },
      });
    }).then(result => {
      if (result.decision !== "allow") thread.declined.add(params.toolCallId);
      return result;
    });
  }
  withdraw(thread, key) {
    const request = thread.requests.get(key);
    if (!request) return;
    thread.requests.delete(key);
    this.handlers.onEvent({ method: "$/cancelRequest", params: { id: request.id } });
    request.answer({ decision: "deny" });
  }

  // ---- Its conversations, kept by the core. Where it can, the agent itself keeps none.

  #file(reference) {
    const id = this.owns(reference) && reference.slice(this.id.length + 1);
    if (!ID.test(id)) throw new RpcError(-32602, `Invalid ${this.name} session`);
    return join(this.dir, id + ".json");
  }
  async #record(reference) {
    try { return JSON.parse(await readFile(this.#file(reference), "utf8")); }
    catch (error) { throw error instanceof RpcError ? error : new RpcError(-32004, `找不到这个 ${this.name} 会话的记录。`); }
  }
  async #write(reference, record) {
    const file = this.#file(reference), temporary = `${file}.${randomUUID()}`;
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    try {
      await writeFile(temporary, JSON.stringify(record), { mode: 0o600 });
      await rename(temporary, file);
    } finally { await rm(temporary, { force: true }); }
  }
  save(thread) {
    const { reference, cwd, name, model, thinking, created } = thread;
    return thread.saving = thread.saving.catch(() => {}).then(() => this.#write(reference,
      { cwd, name, model, thinking, created, modified: Date.now(), items: thread.items, stats: this.stats(thread) }));
  }
  /** `usage` is { input, output, cacheRead, cacheWrite }, with `input` without the cached part. */
  stats({ usage, context, window }) {
    const { input = 0, output = 0, cacheRead = 0, cacheWrite = 0 } = usage ?? {};
    return { usage: { input: Math.max(0, input), output, cacheRead, cacheWrite, totalTokens: Math.max(0, input) + output + cacheRead + cacheWrite, cost: 0 },
      context: { estimatedInputTokens: context ?? null, window: window ?? null, composition: null }, cache: null };
  }
  /** Saved conversations as thread/list gives them. */
  async list({ cwd, cwds } = {}) {
    const wanted = cwds ?? (cwd ? [cwd] : null);
    const names = await readdir(this.dir).catch(() => []);
    const rows = await Promise.all(names.filter(name => name.endsWith(".json") && ID.test(name.slice(0, -5))).map(async name => {
      const sessionRef = `${this.id}:${name.slice(0, -5)}`, record = await this.#record(sessionRef).catch(() => null);
      return record && { sessionRef, source: this.command, cwd: record.cwd, name: record.name, preview: "", messageCount: record.items.length,
        created: new Date(record.created).toISOString(), modified: new Date(record.modified).toISOString() };
    }));
    return rows.filter(row => row && (!wanted || wanted.includes(row.cwd)));
  }
}
