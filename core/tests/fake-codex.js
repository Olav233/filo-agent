// A stand-in for `codex app-server`. The task text says what it does, one step per line:
//   run <command> · edit <path> · say <text> · fail <codexErrorInfo> · hang
import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { join } from "node:path";

const send = message => process.stdout.write(JSON.stringify(message) + "\n");
const waiting = new Map();
let calls = 0, cwd, policy, stopped;
const ask = (method, params) => new Promise(done => {
  const id = ++calls;
  waiting.set(id, done);
  send({ id, method, params: { threadId: "codex-thread", turnId: "codex-turn", ...params } });
});
const note = (method, params) => send({ method, params: { threadId: "codex-thread", turnId: "codex-turn", ...params } });

async function work(text) {
  const end = (status, error = null) => note("turn/completed", { turn: { id: "codex-turn", status, error, items: [] } });
  stopped = () => end("interrupted");
  note("turn/started", { turn: { id: "codex-turn", status: "inProgress", items: [] } });
  for (const line of text.split("\n")) {
    const [, step, rest] = /^(run|edit|say|fail|hang) ?(.*)$/.exec(line) ?? [];
    const id = "item-" + (++calls);
    if (step === "run") {
      const item = { type: "commandExecution", id, command: `/bin/zsh -lc '${rest}'`, cwd, status: "inProgress", commandActions: [] };
      note("item/started", { item });
      const ok = policy === "never" || (await ask("item/commandExecution/requestApproval", { itemId: id, command: item.command, cwd })).decision === "accept";
      note("item/completed", { item: { ...item, status: ok ? "completed" : "declined", exitCode: ok ? 0 : null, aggregatedOutput: ok ? "ran" : null } });
    } else if (step === "edit") {
      const item = { type: "fileChange", id, status: "inProgress", changes: [{ path: join(cwd, rest), kind: { type: "add" }, diff: "one\ntwo\n" }] };
      note("item/started", { item });
      const ok = policy === "on-request" || (await ask("item/fileChange/requestApproval", { itemId: id })).decision === "accept";
      if (ok) writeFileSync(join(cwd, rest), "one\ntwo\n");
      note("item/completed", { item: { ...item, status: ok ? "completed" : "declined" } });
    } else if (step === "say") {
      note("item/completed", { item: { type: "agentMessage", id, text: rest } });
    } else if (step === "fail") return end("failed", { message: "limit", codexErrorInfo: rest });
    else if (step === "hang") return;
  }
  note("thread/tokenUsage/updated", { tokenUsage: { modelContextWindow: 1000, last: { totalTokens: 12 },
    total: { inputTokens: 10, cachedInputTokens: 4, outputTokens: 2, totalTokens: 12 } } });
  end("completed");
}

const answers = {
  initialize: () => ({}),
  "account/read": () => ({ account: process.env.FAKE_SIGNED_OUT ? null : { type: "chatgpt" }, requiresOpenaiAuth: true }),
  "model/list": () => ({ data: [{ id: "gpt-test", displayName: "GPT-Test", hidden: false, isDefault: true, inputModalities: ["text"],
    supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "ultra" }] }] }),
  "thread/start": params => { ({ cwd, approvalPolicy: policy } = params); return { thread: { id: "codex-thread" } }; },
  "turn/start": params => { setTimeout(work, 0, params.input.map(part => part.text).join("\n")); return { turn: { id: "codex-turn" } }; },
  "turn/interrupt": () => { stopped?.(); return {}; },
};
createInterface({ input: process.stdin }).on("line", line => {
  const { id, method, params, result } = JSON.parse(line);
  if (method === undefined) { waiting.get(id)?.(result); waiting.delete(id); return; }
  if (id === undefined) return;
  const answer = answers[method];
  if (answer) send({ id, result: answer(params) });
  else send({ id, error: { code: -32601, message: method } });
}).on("close", () => process.exit());
