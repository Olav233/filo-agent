// Codex as a worker agent (docs/decisions.md 2026-12-23), through the user's own `codex
// app-server`. One server runs all its threads, and its sandbox stays on.
import { resolve } from "node:path";
import { CALL_MS, clipped, ExternalAgent, LEVELS, output, signedOut } from "./external-agent.js";
import { RpcError, RpcPeer } from "./rpc.js";

export const CODEX = "codex-cli";
const IDLE_MS = 60_000;
// Before any work was done, these mean that another model has to do it.
const UNAVAILABLE = new Set(["usageLimitExceeded", "rateLimitExceeded", "serverOverloaded", "unauthorized",
  "httpConnectionFailed", "responseStreamConnectionFailed", "responseTooManyFailedAttempts"]);
const PROBLEMS = { usageLimitExceeded: "Codex 的用量已用完。", rateLimitExceeded: "Codex 请求过于频繁。",
  serverOverloaded: "Codex 服务繁忙。", unauthorized: "Codex 没有登录或登录已失效。",
  contextWindowExceeded: "Codex 的上下文已用完。" };

// `/bin/zsh -lc 'git status'` → `git status`. Whatever is not exactly that stays as it is, so the
// permission rules judge the whole line.
export function shellCommand(line) {
  const found = /^\S*\/?(?:zsh|bash|sh) -l?c ([\s\S]+)$/.exec(line ?? "");
  if (!found) return line ?? "";
  let rest = found[1], text = "";
  while (rest) {
    const part = /^'([^']*)'/.exec(rest) ?? /^"([^"\\$`]*)"/.exec(rest) ?? /^([A-Za-z0-9_@%+=:,./-]+)/.exec(rest) ?? /^\\(')/.exec(rest);
    if (!part) return line;
    text += part[1];
    rest = rest.slice(part[0].length);
  }
  return text;
}
const quoted = path => `'${path.replaceAll("'", "'\\''")}'`;

function changed({ kind, diff = "" }) {
  const lines = diff.replace(/\n$/, "").split("\n");
  if (kind?.type === "add" || kind?.type === "delete") {
    const count = diff ? lines.length : 0;
    return kind.type === "add" ? { add: count, del: 0 } : { add: 0, del: count };
  }
  let add = 0, del = 0, inside = false;
  for (const line of lines) {
    if (line.startsWith("@@")) inside = true;
    else if (inside && line.startsWith("+")) add++;
    else if (inside && line.startsWith("-")) del++;
  }
  return { add, del };
}

const parts = input => input.map(part => part.type === "image"
  ? { type: "image", url: `data:${part.mimeType};base64,${part.data}` } : { type: "text", text: part.text ?? "", text_elements: [] });

export class CodexAgent extends ExternalAgent {
  #server = null; // { child, peer, ready }
  #idle = null;

  constructor(options) { super(CODEX, options); }

  // ---- The process

  #start() {
    if (this.stopping) return Promise.reject(new RpcError(-32001, "Core is shutting down"));
    clearTimeout(this.#idle);
    this.#server ??= this.#open();
    return this.#server.ready;
  }

  #open() {
    const server = { child: null, peer: null };
    server.ready = (async () => {
      const child = server.child = await this.spawn(this.launch ? [] : ["app-server"]);
      const lost = () => this.#lost(server);
      child.once("error", lost);
      child.once("exit", lost);
      server.peer = new RpcPeer(child.stdout, child.stdin, {
        onEvent: event => this.#event(event), onRequest: request => this.#request(request, server), onClose: lost, bare: true });
      await server.peer.request("initialize", { clientInfo: { name: "filo", title: "Filo", version: "0.1.0" } }, CALL_MS);
      server.peer.send({ method: "initialized" });
      return server.peer;
    })();
    server.ready.catch(() => this.#lost(server));
    return server;
  }

  #lost(server) {
    if (this.#server !== server) return;
    this.#server = null;
    server.child?.kill();
    server.peer?.close();
    for (const thread of this.threads.values()) thread.ended?.({ status: "failed", message: "Codex 意外退出。" });
  }

  // Codex is only kept running while it works.
  #rest() {
    clearTimeout(this.#idle);
    if (this.threads.size || !this.#server) return;
    this.#idle = setTimeout(() => { if (!this.threads.size && this.#server) this.#lost(this.#server); }, IDLE_MS);
    this.#idle.unref?.();
  }

  shutdown() {
    clearTimeout(this.#idle);
    if (this.#server) this.#lost(this.#server);
  }

  async probe() {
    try {
      const peer = await this.#start();
      const { account, requiresOpenaiAuth } = await peer.request("account/read", {}, CALL_MS);
      if (!account && requiresOpenaiAuth) throw signedOut("Codex 没有登录。");
      const { data } = await peer.request("model/list", {}, CALL_MS);
      return data.filter(model => !model.hidden).map(model => this.model(model.id, model.displayName, { isDefault: model.isDefault,
        input: ["text", ...(model.inputModalities?.includes("image") ? ["image"] : [])],
        thinkingLevels: model.supportedReasoningEfforts.map(level => level.reasoningEffort).filter(level => LEVELS.includes(level)) }));
    } finally { this.#rest(); }
  }

  // ---- A turn

  async begin(thread, input, context) {
    const peer = await this.#start(), current = () => thread.turnId && !thread.halting;
    if (!current()) return;
    const ended = new Promise(done => { thread.ended = done; });
    if (!thread.codexId) {
      const sections = Object.values(context?.sections ?? {}).filter(Boolean);
      const opened = await peer.request("thread/start", {
        cwd: thread.cwd, model: thread.model.id, ephemeral: true, approvalsReviewer: "user",
        // Its sandbox stays on in every mode. What it may do within is asked for as the mode says.
        sandbox: thread.readOnly ? "read-only" : "workspace-write",
        approvalPolicy: thread.readOnly ? "never" : thread.approval === "full" ? "on-request" : "untrusted",
        ...(sections.length && { developerInstructions: sections.join("\n\n") }),
      }, CALL_MS).catch(error => { throw Object.assign(error, { unavailable: true }); });
      thread.codexId = opened.thread.id;
      if (!current()) return;
    }
    const hidden = context?.hidden ? [{ type: "text", text: context.hidden, text_elements: [] }] : [];
    const { turn } = await peer.request("turn/start", { threadId: thread.codexId, input: [...hidden, ...parts(input)],
      ...(LEVELS.includes(thread.thinking) && { effort: thread.thinking }) }, CALL_MS).catch(error => { throw Object.assign(error, { unavailable: true }); });
    thread.codexTurn = turn.id;
    if (thread.halting) void this.halt(thread).catch(() => {});
    return ended.finally(() => { thread.codexTurn = thread.ended = null; });
  }

  async steer(thread, input) {
    if (!thread.codexTurn) return super.steer();
    const peer = await this.#start();
    await peer.request("turn/steer", { threadId: thread.codexId, expectedTurnId: thread.codexTurn, input: parts(input) }, CALL_MS);
  }
  async halt(thread) {
    if (thread.codexTurn) await this.#server?.peer?.request("turn/interrupt", { threadId: thread.codexId, turnId: thread.codexTurn }, CALL_MS);
  }
  leave(thread) {
    if (thread.codexId) this.#server?.peer?.request("thread/unsubscribe", { threadId: thread.codexId }, CALL_MS).catch(() => {});
    this.#rest();
  }

  // ---- What Codex reports

  #event({ method, params }) {
    const thread = this.#find(params);
    if (!thread?.turnId) return;
    switch (method) {
      case "turn/started":
        thread.codexTurn = params.turn.id;
        break;
      case "item/agentMessage/delta":
        this.emit(thread, "item/delta", { itemId: params.itemId, text: params.delta });
        break;
      case "item/reasoning/summaryTextDelta":
        this.emit(thread, "item/delta", { itemId: params.itemId, reasoning: params.delta });
        break;
      case "item/commandExecution/outputDelta":
        this.emit(thread, "tool/progress", { toolCallId: params.itemId, partial: { text: params.delta } });
        break;
      case "item/started": this.#started(thread, params.item); break;
      case "item/completed": this.#completed(thread, params.item); break;
      case "thread/tokenUsage/updated": {
        const { inputTokens = 0, cachedInputTokens = 0, cacheWriteInputTokens = 0, outputTokens = 0 } = params.tokenUsage.total;
        thread.usage = { input: inputTokens - cachedInputTokens - cacheWriteInputTokens, output: outputTokens, cacheRead: cachedInputTokens, cacheWrite: cacheWriteInputTokens };
        thread.context = params.tokenUsage.last.totalTokens;
        thread.window = params.tokenUsage.modelContextWindow;
        break;
      }
      case "serverRequest/resolved": this.withdraw(thread, params.requestId); break;
      case "turn/completed": {
        const { status, error } = params.turn, info = error?.codexErrorInfo, code = typeof info === "string" ? info : Object.keys(info ?? {})[0];
        thread.ended?.(status === "completed" ? { status: "done" } : status === "interrupted" ? { status: "aborted" }
          : { status: "failed", unavailable: UNAVAILABLE.has(code),
            message: PROBLEMS[code] ?? (error?.message ? "Codex 没有完成：" + error.message.slice(0, 300) : "Codex 没有完成。") });
        break;
      }
    }
  }
  #find(params) { return [...this.threads.values()].find(entry => entry.codexId && entry.codexId === params?.threadId); }

  // One Codex item as the tool calls it stands for: [{ id, tool, input, result?, isError?, fileChange? }].
  #calls(thread, item) {
    switch (item.type) {
      case "commandExecution": {
        const failed = item.status !== "completed" || (item.exitCode ?? 0) !== 0;
        const text = clipped(item.aggregatedOutput ?? "");
        const note = item.status === "declined" ? "没有获准执行。" : item.exitCode ? `\n退出码 ${item.exitCode}` : "";
        return [{ id: item.id, tool: "bash", input: { command: this.#command(thread, item) }, result: output((item.exitCode ? text.replace(/\n$/, "") : text) + note, item.status === "declined" && { declined: true }), isError: failed }];
      }
      case "fileChange":
        return item.changes.map((change, index) => {
          const path = resolve(thread.cwd, change.path), failed = item.status !== "completed";
          return { id: index ? `${item.id}:${index}` : item.id, tool: change.kind?.type === "add" ? "write" : "edit", input: { path },
            result: output(failed ? "没有修改。" : "", { patch: clipped(change.diff ?? ""), fileChange: { path, stats: changed(change) } }), isError: failed,
            ...(!failed && { fileChange: { path, ...changed(change) } }) };
        });
      case "mcpToolCall": return [{ id: item.id, tool: `mcp__${item.server}__${item.tool}`, input: item.arguments ?? {},
        result: { content: item.result?.content ?? output(item.error?.message ?? "").content }, isError: item.status === "failed" || Boolean(item.error) }];
      case "webSearch": return [{ id: item.id, tool: "web_search", input: { query: item.query ?? "" }, result: output(""), isError: false }];
      default: return [];
    }
  }
  #command(thread, { command, cwd }) {
    const text = shellCommand(command);
    return cwd && resolve(cwd) !== resolve(thread.cwd) ? `cd ${quoted(cwd)} && ${text}` : text;
  }

  #started(thread, item) {
    if (item.type === "agentMessage" || item.type === "reasoning") {
      this.emit(thread, "item/started", { item: { id: item.id, kind: "assistant", text: "" } });
      return;
    }
    if (item.type === "fileChange") thread.calls.set(item.id, item); // its approval request names only the item
    for (const { id, tool, input } of this.#calls(thread, item)) this.emit(thread, "tool/started", { toolCallId: id, tool, input });
  }

  #completed(thread, item) {
    if (item.type === "agentMessage" && item.text.trim()) {
      this.item(thread, { id: item.id, kind: "assistant", text: item.text, stopReason: "stop" });
    } else if (item.type === "reasoning") {
      const reasoning = item.summary.join("\n\n");
      if (reasoning) this.item(thread, { id: item.id, kind: "assistant", text: "", reasoning, stopReason: "tool_calls" });
    }
    for (const { id, ...call } of this.#calls(thread, item)) this.completed(thread, id, call);
  }

  // ---- What Codex asks for

  async #request({ id, method, params }, server) {
    const reply = result => { try { server.peer.send({ id, result }); } catch {} };
    const thread = this.#find(params);
    const allowed = async request => thread?.turnId ? (await this.ask(thread, request, id)).decision === "allow" : false;
    switch (method) {
      case "item/commandExecution/requestApproval": {
        // In full access Codex asks only to leave its sandbox, which the mode alone does not grant.
        const command = this.#command(thread ?? { cwd: params.cwd ?? "/" }, params);
        reply({ decision: await allowed({ toolCallId: params.itemId, tool: "bash", kind: "exec", outside: thread?.approval === "full",
          input: { command: command || params.reason || "" } }) ? "accept" : "decline" });
        return;
      }
      case "item/fileChange/requestApproval": {
        const changes = thread?.calls.get(params.itemId)?.changes ?? [];
        const paths = changes.flatMap(change => [change.path, change.kind?.move_path]).filter(Boolean).map(path => resolve(thread.cwd, path));
        reply({ decision: paths.length && await allowed({ toolCallId: params.itemId, tool: "edit", kind: "write",
          outside: thread.approval === "full", input: { path: paths[0] }, paths }) ? "accept" : "decline" });
        return;
      }
      case "item/permissions/requestApproval":
        reply({ permissions: await allowed({ toolCallId: params.itemId, tool: "codex", kind: "other", outside: true,
          input: { reason: params.reason, permissions: params.permissions } }) ? params.permissions : {}, scope: "turn" });
        return;
      case "mcpServer/elicitation/request": {
        // Approving a tool call is a form without questions. Anything else needs Codex itself.
        const plain = params.mode === "form" && !Object.keys(params.requestedSchema?.properties ?? {}).length;
        const accepted = plain && await allowed({ toolCallId: "mcp-" + id, tool: `mcp__${params.serverName}`, kind: "other", outside: true,
          input: { message: params.message } });
        reply({ action: accepted ? "accept" : "decline", content: accepted ? {} : null, _meta: null });
        return;
      }
      default:
        try { server.peer.send({ id, error: { code: -32601, message: "Unsupported by Filo" } }); } catch {}
    }
  }
}
