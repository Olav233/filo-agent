// pi as a worker agent, through its RPC mode. pi never asks before a tool call, so Filo loads one
// small extension that does, and gives it no work until that extension has answered.
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { CALL_MS, clipped, LEVELS, output } from "./external-agent.js";
import { jsonLines, preface, ProcessAgent, textOf } from "./process-agent.js";
import { RpcError } from "./rpc.js";

const START_MS = 30_000;
const LOOKS = ["read", "grep", "find", "ls"];
const GATE = `export default pi => {
  const looks = ${JSON.stringify(LOOKS)};
  pi.on("session_start", (event, ctx) => { ctx.ui.setStatus("filo-gate", "on"); });
  pi.on("tool_call", async (event, ctx) => {
    if (looks.includes(event.toolName)) return;
    const allowed = await ctx.ui.confirm("filo-gate", JSON.stringify({ id: event.toolCallId, tool: event.toolName, input: event.input }));
    if (!allowed) return { block: true, reason: "没有获准执行。" };
  });
};
`;

// pi's own rule: null takes a level away, and the two highest exist only where they are named.
const levelsOf = (map = {}) => LEVELS.filter(level => map[level] !== null && (map[level] !== undefined || !["xhigh", "max"].includes(level)));

export class PiAgent extends ProcessAgent {
  constructor(options) { super("pi-cli", options); }

  async #open(thread, args) {
    const gate = join(this.dir, "gate.js");
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    await writeFile(gate, GATE, { mode: 0o600 });
    const all = ["--mode", "rpc", "--no-session", "--no-approve", "-e", gate, ...args];
    const link = jsonLines(await this.launchFor(thread, all), message => this.#take(thread, link, message));
    await link.wait(message => message.type === "extension_ui_request" && message.method === "setStatus" && message.statusKey === "filo-gate", START_MS);
    return link;
  }
  async #command(link, type, params = {}) {
    const id = randomUUID();
    const { success, data, error } = await link.ask({ id, type, ...params }, message => message.type === "response" && message.id === id);
    if (!success) throw new RpcError(-32000, "pi：" + String(error ?? type).slice(0, 300));
    return data;
  }

  probe() {
    return this.briefly(async thread => {
      const link = await this.#open(thread, ["--no-mcp"]);
      const [{ models }, state] = await Promise.all([this.#command(link, "get_available_models"), this.#command(link, "get_state")]);
      const names = new Map();
      for (const { name } of models) names.set(name, (names.get(name) ?? 0) + 1);
      return models.map(({ provider, id, name, input, reasoning, thinkingLevelMap }) => this.model(`${provider}/${id}`, names.get(name) > 1 || !name ? `${name || id} (${provider})` : name, {
        isDefault: state.model?.provider === provider && state.model?.id === id, input: input ?? ["text"], thinkingLevels: reasoning ? levelsOf(thinkingLevelMap) : [] }));
    });
  }

  async begin(thread, input, context) {
    if (!thread.link) {
      const about = Object.values(context?.sections ?? {}).filter(Boolean).join("\n\n");
      const { id } = thread.model, at = id.indexOf("/");
      try {
        const link = await this.#open(thread, [...(about ? ["--append-system-prompt", about] : []), ...(thread.readOnly ? ["--no-mcp", "--tools", LOOKS.join()] : [])]);
        await this.#command(link, "set_model", { provider: id.slice(0, at), modelId: id.slice(at + 1) });
        if (LEVELS.includes(thread.thinking) || thread.thinking === "off") await this.#command(link, "set_thinking_level", { level: thread.thinking });
      } catch (error) { throw Object.assign(error, { unavailable: true }); }
    }
    if (thread.halting || !thread.link) return;
    const { link } = thread, about = preface(context, false);
    thread.problem = null;
    const ended = link.wait(message => message.type === "agent_settled");
    ended.catch(() => {});
    await this.#command(link, "prompt", said(input, about));
    const { aborted } = await ended;
    const stats = await this.#command(link, "get_session_stats").catch(() => null);
    if (stats) {
      thread.usage = stats.tokens;
      thread.context = stats.contextUsage?.tokens ?? null;
      thread.window = stats.contextUsage?.contextWindow ?? null;
    }
    return aborted ? { status: "aborted" } : thread.problem ? { status: "failed", unavailable: true, message: "pi 没有完成：" + thread.problem.slice(0, 300) } : { status: "done" };
  }

  async steer(thread, input) {
    if (!thread.link) return super.steer();
    await this.#command(thread.link, "prompt", { ...said(input), streamingBehavior: "steer" });
  }
  async halt(thread) { if (thread.link?.ask) await this.#command(thread.link, "abort"); }

  #take(thread, link, message) {
    if (message.type === "extension_ui_request") return void this.#dialog(thread, link, message);
    if (!thread.turnId) return;
    switch (message.type) {
      case "message_update": {
        const { type, delta } = message.assistantMessageEvent ?? {};
        if (type === "text_delta") this.say(thread, { text: delta });
        else if (type === "thinking_delta") this.say(thread, { reasoning: delta });
        break;
      }
      case "message_end":
        // It tries again by itself, so only the last answer counts.
        if (message.message.role === "assistant") thread.problem = message.message.stopReason === "error" ? message.message.errorMessage || "模型请求失败。" : null;
        break;
      case "tool_execution_start": {
        const call = this.#read(thread, message.toolName, message.args);
        thread.calls.set(message.toolCallId, call);
        this.started(thread, message.toolCallId, call);
        break;
      }
      case "tool_execution_end": {
        const call = thread.calls.get(message.toolCallId) ?? this.#read(thread, message.toolName, message.args);
        const text = clipped(textOf(message.result?.content)), isError = Boolean(message.isError);
        thread.calls.delete(message.toolCallId);
        if (call.kind === "write") this.edited(thread, message.toolCallId, { ...call, text, isError });
        else this.completed(thread, message.toolCallId, { tool: call.tool, input: call.input, result: output(text), isError });
      }
    }
  }
  #read(thread, tool, input = {}) {
    const path = this.path(thread, input.path);
    if (["bash", "powershell"].includes(tool)) return { tool, kind: "exec", input: { command: input.command ?? "" } };
    if (["edit", "write"].includes(tool) && path) {
      const edits = tool === "write" ? [{ oldText: "", newText: input.content }] : input.edits ?? [input];
      return { tool, kind: "write", input: { path }, paths: [path], diffs: edits.map(({ oldText, newText }) => ({ path, oldText, newText })) };
    }
    return { tool, kind: LOOKS.includes(tool) ? "read" : "other", input };
  }

  async #dialog(thread, link, { id, method, title, message }) {
    if (!["select", "confirm", "input", "editor"].includes(method)) return;
    // A question of another extension has nobody to answer it.
    if (method !== "confirm" || title !== "filo-gate") return link.send({ type: "extension_ui_response", id, cancelled: true });
    let confirmed = false;
    try {
      const call = JSON.parse(message), { tool, kind, input, paths } = this.#read(thread, call.tool, call.input);
      confirmed = (await this.ask(thread, { toolCallId: call.id, tool, kind, input, ...(paths && { paths }) }, id)).decision === "allow";
    } finally { link.send({ type: "extension_ui_response", id, confirmed }); }
  }
}
const said = (input, about) => {
  const images = input.filter(part => part.type === "image").map(({ data, mimeType }) => ({ type: "image", data, mimeType }));
  return { message: [about, ...input.filter(part => part.type !== "image").map(part => part.text)].filter(Boolean).join("\n\n"), ...(images.length && { images }) };
};
