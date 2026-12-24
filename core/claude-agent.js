// Claude Code as a worker agent, through the user's own `claude` program as it is. The user signs
// in there. Filo neither offers a sign-in nor sees the credentials (docs/decisions.md 2026-12-24).
import { randomUUID } from "node:crypto";
import { CALL_MS, clipped, LEVELS, output, signedOut } from "./external-agent.js";
import { jsonLines, preface, ProcessAgent, textOf } from "./process-agent.js";
import { RpcError } from "./rpc.js";

const START_MS = 30_000;
const LOOKS = ["Read", "Grep", "Glob", "WebFetch", "WebSearch"];
const BASE = ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--include-partial-messages",
  "--permission-prompt-tool", "stdio", "--permission-mode", "default", "--no-session-persistence",
  // An "ask" rule comes before what the user's own settings allow: here the core has the say.
  "--settings", JSON.stringify({ permissions: { ask: ["Bash", "PowerShell", "Edit", "Write", "NotebookEdit", "mcp__*"] } })];

/** "claude-opus-5-5[1m]" → "Opus 5.5 (1M)": the version is what the user knows a model by. */
export function modelName(id, fallback) {
  const [, family, major, minor] = /^claude-([a-z]+)-(\d{1,2})(?!\d)(?:-(\d{1,2})(?!\d))?/.exec(id ?? "") ?? [];
  return family ? `${family[0].toUpperCase()}${family.slice(1)} ${major}${minor ? "." + minor : ""}${/\[1m\]/i.test(id) ? " (1M)" : ""}` : fallback;
}
const patchOf = hunks => (Array.isArray(hunks) ? hunks : []).map(({ oldStart, oldLines, newStart, newLines, lines }) =>
  `@@ -${oldStart},${oldLines} +${newStart},${newLines} @@\n${lines.join("\n")}`).join("\n");

export class ClaudeAgent extends ProcessAgent {
  constructor(options) { super("claude-cli", options); }

  async #open(thread, args) {
    const link = jsonLines(await this.launchFor(thread, [...BASE, ...args]), message => this.#take(thread, link, message));
    const { response } = await link.ask({ type: "control_request", request_id: "init", request: { subtype: "initialize", hooks: null } },
      message => message.type === "control_response" && message.response?.request_id === "init", START_MS);
    if (response.subtype !== "success") throw new RpcError(-32000, "Claude Code 没有启动。");
    const { account, models } = response.response;
    if (account?.apiProvider === "firstParty" && (account.tokenSource ?? "none") === "none" && !account.apiKeySource) throw signedOut("Claude Code 没有登录。");
    return { link, models: models ?? [] };
  }

  probe() {
    return this.briefly(async thread => {
      const { models } = await this.#open(thread, ["--strict-mcp-config"]);
      const usual = models.find(model => model.value === "default")?.resolvedModel;
      const named = models.filter(model => model.value !== "default" || !models.some(other => other !== model && other.resolvedModel === usual));
      return named.map(model => this.model(model.value, modelName(model.resolvedModel, model.displayName), { isDefault: model.resolvedModel === usual,
        input: ["text", "image"], thinkingLevels: (model.supportedEffortLevels ?? []).filter(level => LEVELS.includes(level)) }));
    });
  }

  async begin(thread, input, context) {
    if (!thread.link) {
      const about = Object.values(context?.sections ?? {}).filter(Boolean).join("\n\n");
      await this.#open(thread, ["--model", thread.model.id, ...(LEVELS.includes(thread.thinking) ? ["--effort", thread.thinking] : []),
        ...(about ? ["--append-system-prompt", about] : []),
        // Looking needs no more than these, so nothing else is there to be asked for.
        ...(thread.readOnly ? ["--tools", LOOKS.join(), "--strict-mcp-config"] : [])]).catch(error => { throw Object.assign(error, { unavailable: true }); });
    }
    if (thread.halting || !thread.link) return;
    const { link } = thread, about = preface(context, false);
    const ended = link.wait(message => message.type === "result");
    this.#send(link, [...(about ? [{ type: "text", text: about }] : []), ...input.map(content)]);
    const { subtype, is_error: isError, result, errors, modelUsage } = await ended;
    const used = Object.values(modelUsage ?? {}), sum = key => used.reduce((total, entry) => total + (entry[key] ?? 0), 0);
    if (used.length) {
      thread.usage = { input: sum("inputTokens"), output: sum("outputTokens"), cacheRead: sum("cacheReadInputTokens"), cacheWrite: sum("cacheCreationInputTokens") };
      thread.window = Math.max(...used.map(entry => entry.contextWindow ?? 0)) || null;
    }
    if (subtype === "success" && !isError) return { status: "done" };
    const detail = result || errors?.join("\n") || "";
    return { status: "failed", unavailable: true, message: "Claude Code 没有完成" + (detail ? "：" + detail.slice(0, 300) : "。") };
  }
  #send(link, parts) { link.send({ type: "user", session_id: "", parent_tool_use_id: null, message: { role: "user", content: parts } }); }

  steer(thread, input) { if (!thread.link) return super.steer(); this.#send(thread.link, input.map(content)); }
  async halt(thread) {
    const id = randomUUID();
    await thread.link?.ask?.({ type: "control_request", request_id: id, request: { subtype: "interrupt" } },
      message => message.type === "control_response" && message.response?.request_id === id, CALL_MS);
  }

  #take(thread, link, message) {
    if (message.type === "control_request") return void this.#request(thread, link, message);
    if (message.type === "control_cancel_request") return this.withdraw(thread, message.request_id);
    if (!thread.turnId) return;
    const own = !message.parent_tool_use_id; // what its subagents say stays with them
    if (message.type === "stream_event" && own) {
      const { delta } = message.event ?? {};
      if (delta?.type === "text_delta") this.say(thread, { text: delta.text });
      else if (delta?.type === "thinking_delta") this.say(thread, { reasoning: delta.thinking });
    } else if (message.type === "assistant") {
      const { usage, content: parts = [] } = message.message;
      if (own && usage) thread.context = ["input_tokens", "cache_read_input_tokens", "cache_creation_input_tokens", "output_tokens"].reduce((total, key) => total + (usage[key] ?? 0), 0);
      for (const part of parts) {
        if (part.type === "text" && own) { if (!thread.saying?.text) this.say(thread, { text: part.text }); } // not streamed, such as an error
        else if (part.type === "tool_use" && !thread.calls.has(part.id)) {
          const call = this.#read(thread, part.name, part.input);
          thread.calls.set(part.id, call);
          this.started(thread, part.id, call);
        }
      }
    } else if (message.type === "user" && Array.isArray(message.message?.content)) {
      for (const part of message.message.content) {
        const call = part.type === "tool_result" && thread.calls.get(part.tool_use_id);
        if (!call) continue;
        thread.calls.delete(part.tool_use_id);
        const text = clipped(textOf(part.content)), isError = Boolean(part.is_error);
        if (call.kind === "write") this.edited(thread, part.tool_use_id, { ...call, diffs: call.diffs, patch: patchOf(message.tool_use_result?.structuredPatch), text, isError });
        else this.completed(thread, part.tool_use_id, { tool: call.tool, input: call.input, result: output(text), isError });
      }
    }
  }

  #read(thread, name, input = {}) {
    const path = this.path(thread, input.file_path ?? input.notebook_path ?? input.path);
    switch (name) {
      case "Bash": case "PowerShell": return { tool: name.toLowerCase(), kind: "exec", input: { command: input.command ?? "" } };
      case "Write": return { tool: "write", kind: "write", input: { path }, paths: [path].filter(Boolean), diffs: [{ path, oldText: "", newText: input.content }] };
      case "Edit": case "MultiEdit": case "NotebookEdit": return { tool: "edit", kind: "write", input: { path }, paths: [path].filter(Boolean),
        diffs: (input.edits ?? [input]).map(edit => ({ path, oldText: edit.old_string, newText: edit.new_string ?? edit.new_source })) };
      case "Read": return { tool: "read", kind: "read", input: { path }, paths: [path].filter(Boolean) };
      case "Grep": case "Glob": return { tool: name.toLowerCase(), kind: "read", input, paths: [] };
      default: return { tool: name, kind: "other", input };
    }
  }

  async #request(thread, link, { request_id: id, request }) {
    const reply = response => link.send({ type: "control_response", response: { subtype: "success", request_id: id, response } });
    if (request.subtype !== "can_use_tool") {
      return link.send({ type: "control_response", response: { subtype: "error", request_id: id, error: "Unsupported by Filo" } });
    }
    if (["AskUserQuestion", "ExitPlanMode", "EnterPlanMode"].includes(request.tool_name)) {
      return reply({ behavior: "deny", message: "这里没有人回答。按现有信息自行判断，把不确定的地方写进结果。" });
    }
    const { tool, kind, input, paths } = this.#read(thread, request.tool_name, request.input);
    const { decision, reason } = await this.ask(thread, { toolCallId: request.tool_use_id, tool, kind, input, ...(paths && { paths }) }, id);
    reply(decision === "allow" ? { behavior: "allow", updatedInput: request.input } : { behavior: "deny", message: reason || "没有获准执行。" });
  }
}
const content = part => part.type === "image" ? { type: "image", source: { type: "base64", media_type: part.mimeType, data: part.data } } : { type: "text", text: part.text ?? "" };
