// Stand-ins for the agents that run one process per conversation: `fake-agents.js acp|claude|pi`.
// The task text says what they do, one step per line:
//   run <command> · edit <path> · say <text> · fail <message> · crash · hang
import { appendFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { join } from "node:path";

const [, , kind, ...args] = process.argv, { env } = process, cwd = process.cwd();
const send = message => process.stdout.write(JSON.stringify(message) + "\n");
const log = entry => { if (env.FAKE_LOG) appendFileSync(env.FAKE_LOG, JSON.stringify(entry) + "\n"); };
log({ args, permission: env.OPENCODE_CONFIG_CONTENT && JSON.parse(env.OPENCODE_CONFIG_CONTENT).permission });
const waiting = new Map();
const answered = (id, message) => { send(message); return new Promise(done => waiting.set(id, done)); };
let calls = 0, stop = () => {};

/** Runs the steps of one task. `face` is how this kind of agent reports them. */
async function work(text, face) {
  let stopped = false;
  stop = () => { stopped = true; face.end("stopped"); };
  for (const line of text.split("\n")) {
    const [, step, rest] = /^(run|edit|say|fail|crash|hang) ?(.*)$/.exec(line) ?? [], id = "call-" + (++calls);
    if (step === "say") face.say(rest);
    else if (step === "fail") return face.end("failed", rest);
    else if (step === "crash") process.exit(3);
    else if (step === "hang") return;
    else if (step) {
      const path = join(cwd, rest), ok = await face.ask(id, step, step === "run" ? rest : path);
      if (stopped) return;
      if (ok && step === "edit") writeFileSync(path, "one\ntwo\n");
      if (ok || !env.FAKE_SILENT_WHEN_REFUSED) face.done(id, step, ok);
      if (!ok && (env.FAKE_STOPS_WHEN_REFUSED || env.FAKE_SILENT_WHEN_REFUSED)) return face.end("done");
    }
  }
  face.end("done");
}

const kinds = {
  acp() {
    const modes = [{ value: "yolo", name: "YOLO" }, ...(env.FAKE_NO_ASKING ? [] : [{ value: "default", name: "Manual" }])];
    if (env.FAKE_MODE) modes.push({ value: env.FAKE_MODE, name: "Own" });
    const configOptions = [{ id: env.FAKE_MODE_ID ?? "mode", category: "mode", currentValue: "yolo", options: modes },
      { id: "model", category: "model", currentValue: "small", options: [{ value: "small", name: "Small", ...(env.FAKE_EFFORTS && { _meta: { effortOptions: [{ value: "low" }, { value: "high" }] } }) }, { name: "More", options: [{ value: "big", name: "Big" }] }] }];
    // As OpenCode does: the levels of the picked model, and no such option when it has none.
    const levels = { id: "effort", category: "thought_level", currentValue: "low", options: ["default", "low", "high", "max"].map(value => ({ value, name: value })) };
    const update = entry => send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s", update: entry } });
    const face = turn => ({
      say: text => update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } }),
      async ask(id, step, what) {
        const about = step === "run" ? { kind: "execute", title: what, rawInput: { command: what } }
          : { kind: "edit", title: "Write", content: [{ type: "diff", path: what, oldText: null, newText: "one\ntwo\n" }] };
        if (env.FAKE_BLANK) update({ sessionUpdate: "tool_call", toolCallId: id, status: "in_progress", kind: "other", title: "Tool", rawInput: {} });
        update({ sessionUpdate: "tool_call", toolCallId: id, status: "pending", ...about, ...(!env.FAKE_UNASKED && { rawInput: {} }) });
        if (env.FAKE_UNASKED) return true;
        // The request itself names little, as omp's do.
        const { result } = await answered(id, { jsonrpc: "2.0", id, method: "session/request_permission", params: { sessionId: "s",
          toolCall: { toolCallId: id, ...(about.rawInput && { rawInput: about.rawInput }) },
          options: [{ optionId: "ever", kind: "allow_always" }, { optionId: "once", kind: "allow_once" }, { optionId: "no", kind: "reject_once" }] } });
        log({ chosen: result.outcome });
        return result.outcome.optionId === "once";
      },
      done: (id, step, ok) => update({ sessionUpdate: "tool_call_update", toolCallId: id, status: ok ? "completed" : "failed", content: [{ type: "content", content: { type: "text", text: ok ? "ran" : "refused" } }] }),
      end: (how, message) => send(how === "failed" ? { jsonrpc: "2.0", id: turn, error: { code: -32603, message } }
        : { jsonrpc: "2.0", id: turn, result: { stopReason: how === "stopped" ? "cancelled" : "end_turn", usage: { inputTokens: 10, cachedReadTokens: 4, outputTokens: 2, totalTokens: 12 } } }),
    });
    return ({ id, method, params, result }) => {
      if (method === undefined) return waiting.get(id)?.({ result });
      const reply = value => send({ jsonrpc: "2.0", id, result: value });
      if (method === "initialize") reply({ protocolVersion: 1, agentCapabilities: {} });
      else if (method === "session/new") env.FAKE_SIGNED_OUT ? send({ jsonrpc: "2.0", id, error: { code: -32000, message: "Authentication required" } }) : reply({ sessionId: "s", configOptions });
      else if (method === "session/set_config_option") { log({ set: [params.configId, params.value] }); reply({ configOptions: params.value === "big" ? [...configOptions, levels] : configOptions }); }
      else if (method === "session/prompt") void work(params.prompt.map(part => part.text).join("\n"), face(id));
      else if (method === "session/cancel") stop();
    };
  },
  claude() {
    const face = {
      say(text) {
        send({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text } } });
        send({ type: "assistant", message: { content: [{ type: "text", text }], usage: { input_tokens: 6, cache_read_input_tokens: 4, output_tokens: 2 } } });
      },
      async ask(id, step, what) {
        const name = step === "run" ? "Bash" : "Write", input = step === "run" ? { command: what } : { file_path: what, content: "one\ntwo\n" };
        send({ type: "assistant", message: { content: [{ type: "tool_use", id, name, input }] } });
        return (await answered(id, { type: "control_request", request_id: id, request: { subtype: "can_use_tool", tool_name: name, input, tool_use_id: id } })).behavior === "allow";
      },
      done: (id, step, ok) => send({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content: ok ? "ran" : "refused", is_error: !ok }] } }),
      end: (how, message) => send({ type: "result", subtype: how === "done" ? "success" : "error_during_execution", is_error: how !== "done", result: message,
        modelUsage: { m: { inputTokens: 6, cacheReadInputTokens: 4, outputTokens: 2, contextWindow: 1000 } } }),
    };
    return ({ type, request_id: id, request, response, message }) => {
      const reply = value => send({ type: "control_response", response: { subtype: "success", request_id: id, response: value } });
      if (type === "control_response") waiting.get(response.request_id)?.(response.response);
      else if (type === "user") void work(message.content.map(part => part.text).join("\n"), face);
      else if (request.subtype === "interrupt") { stop(); reply({}); }
      else if (request.subtype === "initialize") reply({ account: { apiProvider: "firstParty", tokenSource: env.FAKE_SIGNED_OUT ? "none" : "claude.ai" }, models: [
        { value: "default", resolvedModel: "claude-opus-5-5", displayName: "Default" }, { value: "opus", resolvedModel: "claude-opus-5-5", displayName: "Opus" },
        { value: "big", resolvedModel: "claude-sonnet-4-6", displayName: "Sonnet", supportedEffortLevels: ["low", "ultra"] }] });
    };
  },
  pi() {
    const face = {
      say(text) { send({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: text } }); send({ type: "message_end", message: { role: "assistant", stopReason: "stop" } }); },
      async ask(id, step, what) {
        const toolName = step === "run" ? "bash" : "write", input = step === "run" ? { command: what } : { path: what, content: "one\ntwo\n" };
        send({ type: "tool_execution_start", toolCallId: id, toolName, args: input });
        return (await answered("ui-" + id, { type: "extension_ui_request", id: "ui-" + id, method: "confirm", title: "filo-gate", message: JSON.stringify({ id, tool: toolName, input }) })).confirmed;
      },
      done: (id, step, ok) => send({ type: "tool_execution_end", toolCallId: id, toolName: step === "run" ? "bash" : "write", result: { content: [{ type: "text", text: ok ? "ran" : "refused" }] }, isError: !ok }),
      end(how, message) {
        if (how === "failed") send({ type: "message_end", message: { role: "assistant", stopReason: "error", errorMessage: message } });
        send({ type: "agent_settled", aborted: how === "stopped" });
      },
    };
    if (!env.FAKE_NO_ASKING) send({ type: "extension_ui_request", id: "0", method: "setStatus", statusKey: "filo-gate", statusText: "on" });
    const answers = {
      get_available_models: () => ({ models: env.FAKE_SIGNED_OUT ? [] : [{ provider: "p", id: "a/big", name: "Big", reasoning: true, thinkingLevelMap: { medium: null, max: "max" }, input: ["text"] }, { provider: "q", id: "small", name: "Big", input: ["text"] }] }),
      get_state: () => ({ model: { provider: "q", id: "small" } }),
      get_session_stats: () => ({ tokens: { input: 6, output: 2, cacheRead: 4, cacheWrite: 0 }, contextUsage: { tokens: 12, contextWindow: 1000 } }),
      set_model: ({ provider, modelId }) => { log({ set: [provider, modelId] }); return {}; },
      abort: () => { stop(); return {}; },
      prompt: ({ message }) => { setTimeout(work, 0, message, face); return {}; },
    };
    return message => {
      if (message.type === "extension_ui_response") return waiting.get(message.id)?.(message);
      send({ type: "response", id: message.id, command: message.type, success: true, data: answers[message.type]?.(message) ?? {} });
    };
  },
};
if (env.FAKE_CRASHES) process.exit(3);
const take = kinds[kind]();
createInterface({ input: process.stdin }).on("line", line => take(JSON.parse(line))).on("close", () => process.exit());
