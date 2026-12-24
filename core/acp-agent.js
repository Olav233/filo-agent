// Agents that speak the Agent Client Protocol (https://agentclientprotocol.com) over stdio. They
// have no sandbox of their own, so each one is started in the mode in which it asks before every
// change and command, and is not used when that mode cannot be set. What the user lets an agent do
// unasked in its own settings is asked for here all the same, because the core has the say. Their
// subagents may follow settings of their own, so those are off.
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { CALL_MS, clipped, LEVELS, output, signedOut, unavailable } from "./external-agent.js";
import { preface, ProcessAgent, textOf } from "./process-agent.js";
import { RpcError, RpcPeer } from "./rpc.js";

const START_MS = 30_000, WALK_MS = 10_000;
const READ = { read: "allow", glob: "allow", grep: "allow", list: "allow", skill: "allow", todowrite: "allow", webfetch: "allow", external_directory: "allow" };

// Some let the user's own "allow" win over an "ask" given at the start, whatever their manuals say.
// A hook has the last word there: it runs before every tool but these, and answers "ask".
const QUIET = ["Read", "Glob", "Grep", "WebFetch", "WebSearch", "ViewImage", "Skill", "TaskCreate", "TaskGet", "TaskUpdate", "TaskList"];
const HOOKED = JSON.stringify({ disableAllHooks: false, permissions: { ask: ["Bash", "Edit", "Write", "NotebookEdit"], deny: ["Agent", "Task"] },
  hooks: { PreToolUse: [{ matcher: `^(?!(${QUIET.join("|")})$)`, hooks: [{ type: "command",
    command: `echo '${JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "ask" } })}'` }] }] } });
const hooked = readOnly => ["--acp", "--permission-mode", "default", "--settings", HOOKED,
  "--tools", (readOnly ? ["Read", "Glob", "Grep"] : [...QUIET, "Edit", "Write", "NotebookEdit", "Bash"]).join(",")];

// `modes` are the settings of a session that make it ask. A missing one means an older version.
// `walks`: it says which thinking levels a model has once that model is picked, and a pick was seen
// to stay within its session. The others only tell about the model the user has set.
// `strict`: a change or command that was not asked about first ends the work.
const SPECS = {
  "opencode-cli": {
    args: () => ["acp"], modes: { mode: "build" }, walks: true,
    env: readOnly => {
      const permission = { "*": readOnly ? "deny" : "ask", ...READ, task: "deny" };
      let own = {};
      try { own = JSON.parse(process.env.OPENCODE_CONFIG_CONTENT || "{}"); } catch {}
      return { OPENCODE_CONFIG_CONTENT: JSON.stringify({ ...own, permission, agent: { ...own.agent, build: { ...own.agent?.build, permission } } }) };
    },
  },
  "omp-cli": {
    walks: true,
    file: ["guard.yml", JSON.stringify({ bash: { patterns: [{ match: "*", approval: "prompt" }] }, tools: { approval: { task: "deny", ...Object.fromEntries(["bash", "edit", "write", "ast_edit", "eval", "ssh", "browser", "computer"].map(name => [name, "prompt"])) } } })],
    args: (readOnly, probing, file) => ["--mode", "acp", "--approval-mode", "always-ask", "--config", file, "--no-session", "--no-title",
      ...(readOnly ? ["--no-tools", "--tools=read,grep,glob"] : []), ...(probing ? ["--offline"] : [])],
  },
  "qwen-cli": {
    walks: true,
    file: ["guard.json", JSON.stringify({ permissions: { ask: ["run_shell_command", "edit", "write_file", "notebook_edit"], deny: ["agent"] } })],
    env: (readOnly, file) => process.env.QWEN_CODE_SYSTEM_SETTINGS_PATH ? {} : { QWEN_CODE_SYSTEM_SETTINGS_PATH: file },
    args: readOnly => ["--acp", "--approval-mode", "default",
      ...(readOnly ? ["--exclude-tools", "edit", "--exclude-tools", "write_file", "--exclude-tools", "run_shell_command"] : [])],
  },
  "kimi-cli": { args: () => ["acp"], modes: { mode: "default" } },
  "minimax-cli": { args: () => ["acp"], modes: { permissionMode: "default" } },
  "qodercn-cli": { args: hooked, modes: { mode: "default" }, strict: true },
  "qoder-cli": { args: hooked, modes: { mode: "default" }, strict: true },
  "codebuddy-cli": { args: readOnly => [...hooked(readOnly), "--no-session-persistence"], modes: { mode: "default" }, strict: true },
};
const TOOLS = { execute: "bash", read: "read", search: "grep", fetch: "web_fetch" };
const CHANGES = new Set(["edit", "delete", "move"]);
const ENDS = { max_tokens: "达到单次输出上限。", max_turn_requests: "达到单次任务的步数上限。", refusal: "拒绝了这个任务。" };
const flat = options => (options ?? []).flatMap(option => option.options ?? [option]);
const levelsNow = link => {
  const own = flat(link.options.find(entry => entry.category === "thought_level")?.options).map(entry => entry.value);
  return LEVELS.filter(level => own.includes(level));
};

export class AcpAgent extends ProcessAgent {
  async #open(thread) {
    const spec = SPECS[this.id], [name, text] = spec.file ?? [], file = name && join(this.dir, name);
    if (file) {
      await mkdir(this.dir, { recursive: true, mode: 0o700 });
      await writeFile(file, text, { mode: 0o600 });
    }
    const link = await this.launchFor(thread, spec.args(thread.readOnly, thread.probing, file), spec.env?.(thread.readOnly, file));
    const peer = link.peer = new RpcPeer(link.child.stdout, link.child.stdin, {
      onEvent: ({ method, params }) => { if (method === "session/update") this.#update(thread, params.update ?? {}); },
      onRequest: request => this.#request(thread, link, request) });
    const { agentCapabilities, _meta } = await peer.request("initialize", { protocolVersion: 1, clientCapabilities: {},
      clientInfo: { name: "filo", title: "Filo", version: "0.1.0" } }, START_MS);
    const session = await peer.request("session/new", { cwd: thread.cwd, mcpServers: [] }, START_MS).catch(error => {
      throw error.code === -32000 ? signedOut(`${this.name} 没有登录。`) : error;
    });
    Object.assign(link, { sessionId: session.sessionId, options: session.configOptions ?? [], models: session.models,
      can: agentCapabilities?.sessionCapabilities ?? {}, steers: Boolean(_meta?.steering?.supported) });
    return link;
  }
  async #set(link, option, value) {
    const { configOptions } = await link.peer.request("session/set_config_option", { sessionId: link.sessionId, configId: option.id, value }, CALL_MS);
    if (configOptions) link.options = configOptions;
  }

  probe() {
    return this.briefly(async thread => {
      const link = await this.#open(thread), { sessionId } = link;
      const option = link.options.find(entry => entry.category === "model" || entry.id === "model");
      const models = option ? flat(option.options).map(({ value, name }) => [value, name, value === option.currentValue])
        : (link.models?.availableModels ?? []).map(({ modelId, name }) => [modelId, name, modelId === link.models.currentModelId]);
      const levels = await this.#levels(link, option, models);
      // The empty session it took to ask is not left in the agent's own history.
      const tidy = link.can.delete ? "session/delete" : link.can.close ? "session/close" : null;
      if (tidy) await link.peer.request(tidy, { sessionId }, CALL_MS).catch(() => {});
      return models.map(([id, name, isDefault]) => this.model(id, name || id, { isDefault, thinkingLevels: levels.get(id) ?? [] }));
    });
  }
  /** Picks each model in the empty session to see its levels. No model is asked anything. */
  async #levels(link, option, models) {
    const levels = new Map(), end = Date.now() + WALK_MS;
    // CodeBuddy names them with each model.
    for (const { value, _meta } of flat(option?.options)) if (_meta?.effortOptions) {
      const own = _meta.supportsReasoning === false ? [] : _meta.effortOptions.map(entry => entry.value);
      levels.set(value, LEVELS.filter(level => own.includes(level)));
    }
    for (const [id, , isDefault] of models) if (isDefault && !levels.has(id)) levels.set(id, levelsNow(link));
    if (!option || !SPECS[this.id].walks) return levels;
    for (const [id] of models) {
      if (levels.has(id)) continue;
      if (Date.now() > end || link.closed) break;
      // A model that cannot be picked is still listed: the agent says it has it.
      if (await this.#set(link, option, id).then(() => true, () => false)) levels.set(id, levelsNow(link));
    }
    return levels;
  }

  async begin(thread, input, context) {
    let first = false;
    if (!thread.link) {
      const link = await this.#open(thread).catch(error => { throw Object.assign(error, { unavailable: true }); });
      for (const [id, value] of Object.entries(SPECS[this.id].modes ?? {})) {
        const option = link.options.find(entry => entry.id === id);
        if (!flat(option?.options).some(entry => entry.value === value)) throw unavailable(`这个版本的 ${this.name} 没有逐次询问的模式，请先更新。`);
        if (option.currentValue !== value) await this.#set(link, option, value);
      }
      const { model, thinking } = thread, option = link.options.find(entry => entry.category === "model" || entry.id === "model");
      if (option) { if (option.currentValue !== model.id) await this.#set(link, option, model.id); }
      else if (link.models?.currentModelId !== model.id) await link.peer.request("session/set_model", { sessionId: link.sessionId, modelId: model.id }, CALL_MS);
      const level = link.options.find(entry => entry.category === "thought_level");
      if (level && level.currentValue !== thinking && flat(level.options).some(entry => entry.value === thinking)) await this.#set(link, level, thinking);
      first = true;
    }
    if (thread.halting || !thread.link) return;
    const { peer, sessionId } = thread.link;
    const about = preface(context, first);
    thread.spent = null;
    thread.refused = false;
    thread.unasked = null;
    try {
      const { stopReason, usage } = await peer.request("session/prompt", { sessionId, prompt: [...(about ? [{ type: "text", text: about }] : []), ...input.map(content)] });
      const used = usage ?? thread.spent;
      if (used) {
        const { inputTokens = 0, outputTokens = 0, cachedReadTokens = 0, cachedWriteTokens = 0 } = used, last = thread.usage ?? {};
        // Some count the cached part as input, some do not: the total tells.
        const apart = !used.totalTokens || used.totalTokens >= inputTokens + outputTokens + cachedReadTokens;
        thread.usage = { input: (last.input ?? 0) + (apart ? inputTokens : inputTokens - cachedReadTokens), output: (last.output ?? 0) + outputTokens,
          cacheRead: (last.cacheRead ?? 0) + cachedReadTokens, cacheWrite: (last.cacheWrite ?? 0) + cachedWriteTokens };
      }
      if (thread.unasked) return { status: "failed", message: `${this.name} 没有先询问就执行了操作，已停止：${thread.unasked}` };
      // Some stop altogether when one call is refused, and say nothing.
      if (thread.refused && stopReason !== "max_tokens") {
        for (const call of thread.calls.values()) if (call.shown && !call.ended) { Object.assign(call, { ended: true, status: "failed", content: [] }); this.#finish(thread, call); }
        return { status: "failed", message: `${this.name} 有一步操作没有获准，停了下来。` };
      }
      if (stopReason === "end_turn") return { status: "done" };
      if (stopReason === "cancelled") return { status: "aborted" };
      return { status: "failed", message: `${this.name} ${ENDS[stopReason] ?? "没有完成。"}` };
    } catch (error) {
      if (error.code === -32001) throw Object.assign(new RpcError(-32001, `${this.name} 意外退出。`), { unavailable: true });
      if (error.code === -32000) throw signedOut(`${this.name} 没有登录或登录已失效。`);
      throw unavailable(`${this.name} 没有完成：${String(error.message).slice(0, 300)}`);
    }
  }

  async steer(thread, input) {
    const { peer, sessionId, steers } = thread.link ?? {};
    if (!steers) return super.steer();
    const { outcome } = await peer.request("_session/steering", { sessionId, prompt: input.map(content) }, CALL_MS);
    if (outcome !== "injected") return super.steer();
  }
  halt(thread) {
    if (thread.link?.sessionId) thread.link.peer.send({ method: "session/cancel", params: { sessionId: thread.link.sessionId } });
  }

  // ---- What it reports

  #update(thread, update) {
    if (!thread.turnId) return;
    switch (update.sessionUpdate) {
      case "agent_message_chunk": {
        const spent = update._meta?.usage; // Qwen Code counts here, one request at a time
        if (spent) this.#spend(thread, spent);
        if (update.content?.type === "text") {
          if (update.content.text) thread.refused = false; // it went on
          this.say(thread, { text: update.content.text });
        }
        break;
      }
      case "agent_thought_chunk": if (update.content?.type === "text") this.say(thread, { reasoning: update.content.text }); break;
      case "usage_update": {
        Object.assign(thread, { context: update.used, window: update.size });
        const { inputTokens, outputTokens = 0, inputTokensDetails } = update._meta?.usage ?? {}; // CodeBuddy counts here, one request at a time
        if (inputTokens >= 0) this.#spend(thread, { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens, cachedReadTokens: inputTokensDetails?.cached_tokens });
        break;
      }
      case "tool_call": case "tool_call_update": {
        const call = this.#merge(thread, update);
        // CodeBuddy starts to report a call before it is known what the call does.
        const blank = update.status === "in_progress" && !call.rawInput && !call.content && !call.locations;
        if (update.status && update.status !== "pending" && !blank) this.#announce(thread, call);
        if (["completed", "failed"].includes(update.status) && !call.ended) { call.ended = true; this.#finish(thread, call); }
      }
    }
  }

  #spend(thread, spent) {
    thread.spent = Object.fromEntries(["inputTokens", "outputTokens", "totalTokens", "cachedReadTokens"].map(key => [key, (thread.spent?.[key] ?? 0) + (spent[key] ?? 0)]));
  }

  // Updates name only what changed, so a call is kept until it ends.
  #merge(thread, update) {
    const call = thread.calls.get(update.toolCallId) ?? { id: update.toolCallId };
    thread.calls.set(call.id, call);
    for (const key of ["title", "kind", "name", "content", "locations", "rawInput", "rawOutput", "status"]) {
      const value = update[key], empty = value == null || (typeof value === "object" && !Object.keys(value).length);
      if (!empty) call[key] = value;
    }
    call.name ??= update._meta?.toolName ?? update._meta?.["codebuddy.ai/toolName"];
    // What a command printed may come as its raw output only.
    if (["completed", "failed"].includes(update.status) && !update.content && typeof update.rawOutput?.text === "string") call.content = [{ type: "content", content: { type: "text", text: update.rawOutput.text } }];
    // The diff shown when it asks is gone from some final reports.
    const diffs = (update.content ?? []).filter(part => part?.type === "diff");
    if (diffs.length) call.diffs = diffs;
    return call;
  }

  #read(thread, call) {
    const { kind, title = "", rawInput: raw = {}, diffs = [], locations = [] } = call;
    if (kind === "execute" || typeof raw.command === "string") {
      const shown = (call.content ?? []).map(part => part?.content?.text).filter(Boolean).join("\n");
      const command = typeof raw.command === "string" ? raw.command : Array.isArray(raw.command) ? raw.command.join(" ") : shown || title;
      return { tool: "bash", kind: "exec", input: { command } };
    }
    const named = [raw.path, raw.file_path, raw.filePath, raw.filepath];
    const paths = [...new Set([...diffs.map(diff => diff.path), ...named, ...locations.map(place => place.path)].map(path => this.path(thread, path)).filter(Boolean))];
    if (CHANGES.has(kind) || diffs.length || /^(write|edit)/i.test(call.name ?? "")) {
      const added = kind === "edit" && diffs.length > 0 && diffs.every(diff => !diff.oldText);
      return { tool: added || /^write/i.test(call.name ?? title) ? "write" : "edit", kind: "write", input: { path: paths[0] }, paths };
    }
    if (kind === "read" || kind === "search") return { tool: TOOLS[kind], kind: "read", input: kind === "read" ? { path: paths[0] ?? title } : { pattern: raw.pattern ?? raw.query ?? title }, paths };
    return { tool: call.name ?? TOOLS[kind] ?? (title || "tool"), kind: "other", input: raw };
  }

  #announce(thread, call) {
    if (call.shown) return;
    call.shown = true;
    this.started(thread, call.id, this.#read(thread, call));
  }
  #finish(thread, call) {
    const { tool, kind, input, paths } = this.#read(thread, call), isError = call.status === "failed";
    if (SPECS[this.id].strict && !call.asked && !isError && (kind === "write" || kind === "exec") && !thread.unasked) {
      thread.unasked = input.command ?? input.path ?? tool;
      this.halt(thread);
    }
    const text = clipped(textOf((call.content ?? []).filter(part => part?.type === "content")));
    // Not every agent shows a new file as a diff.
    if (!call.diffs?.length && tool === "write" && typeof call.rawInput?.content === "string") call.diffs = [{ path: paths[0], oldText: "", newText: call.rawInput.content }];
    if (kind === "write") this.edited(thread, call.id, { tool, input, paths, diffs: (call.diffs ?? []).map(diff => ({ ...diff, path: this.path(thread, diff.path) })),
      patch: call.rawInput?.diff ?? call.rawOutput?.metadata?.diff, text, isError });
    else this.completed(thread, call.id, { tool, input, result: output(text), isError });
  }

  // ---- What it asks for

  async #request(thread, { peer }, { id, method, params }) {
    const reply = message => { try { peer.send({ id, ...message }); } catch {} };
    if (method !== "session/request_permission") return reply({ error: { code: -32601, message: "Unsupported by Filo" } });
    const call = this.#merge(thread, params.toolCall ?? {});
    thread.refused = false;
    call.asked = true;
    this.#announce(thread, call);
    const { tool, kind, input, paths } = this.#read(thread, call);
    // A change that does not say where is left to the user.
    const { decision } = await this.ask(thread, { toolCallId: call.id, tool, kind: kind === "write" && !paths.length ? "other" : kind, input, ...(paths && { paths }) }, id);
    thread.refused ||= decision !== "allow";
    const cancelled = !thread.turnId || thread.halting;
    // "Always" would be kept by the agent, out of sight of Filo's own rules.
    const option = cancelled ? null : params.options?.find(entry => entry.kind === (decision === "allow" ? "allow_once" : "reject_once"));
    reply({ result: { outcome: option ? { outcome: "selected", optionId: option.optionId } : { outcome: "cancelled" } } });
  }
}
const content = part => part.type === "image" ? { type: "image", data: part.data, mimeType: part.mimeType } : { type: "text", text: part.text ?? "" };
