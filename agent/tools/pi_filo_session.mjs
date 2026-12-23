// Companion to pi_filo_demo.py. The only provider is a loopback replay.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const { createAgentSession, createExtensionRuntime, ModelRuntime, SettingsManager, SessionManager } =
  await import(pathToFileURL(join(process.argv[2], "dist/index.js")));

let input = "";
process.stdin.setEncoding("utf8");
for await (const chunk of process.stdin) input += chunk;
const { port, role, files, prompts, padding } = JSON.parse(input);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error("Invalid replay port");

const modelRuntime = await ModelRuntime.create({
  modelsPath: null, allowModelNetwork: false, refreshOnCreate: false,
});
const provider = "controlled-replay";
const id = "deepseek-flash";
modelRuntime.registerProvider(provider, {
  baseUrl: `http://127.0.0.1:${port}/v1`, api: "openai-completions", apiKey: "fixture",
  models: [{
    id, name: "DeepSeek V4.1 Flash", contextWindow: 262144, maxTokens: 8192, reasoning: false,
    input: ["text"], cost: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 },
  }],
});
const model = modelRuntime.getModel(provider, id);
if (!model) throw Error("Replay model unavailable");
const cwd = process.cwd();
const sessionManager = SessionManager.inMemory(cwd);
const { session } = await createAgentSession({
  cwd, agentDir: process.env.PI_CODING_AGENT_DIR, model, thinkingLevel: "off",
  modelRuntime, tools: ["read"], sessionManager,
  settingsManager: SettingsManager.inMemory({ retry: { enabled: false } }),
  resourceLoader: {
    getExtensions: () => ({ extensions: [], errors: [], runtime: createExtensionRuntime() }),
    getSkills: () => ({ skills: [], diagnostics: [] }),
    getPrompts: () => ({ prompts: [], diagnostics: [] }),
    getThemes: () => ({ themes: [], diagnostics: [] }),
    getAgentsFiles: () => ({ agentsFiles: [] }),
    getSystemPrompt: () => role,
    getSystemPromptSource: () => undefined,
    getAppendSystemPrompt: () => [],
    getAppendSystemPromptSources: () => [],
    extendResources: () => {},
    reload: async () => {},
  },
});

try {
  if (session.getActiveToolNames().join(",") !== "read") throw Error("Unexpected Pi tool set");
  for (const [i, prompt] of prompts.entries()) {
    const body = files[i < 3 ? 0 : 1];
    if (i === 0 || i === 3) writeFileSync("batch.txt", body, { flag: i === 0 ? "wx" : "w" });
    if (i === 4) {
      for (let n = 0; n < 2; n++) {
        sessionManager.appendMessage({
          role: "user", content: [{ type: "text", text: padding }], timestamp: Date.now(),
        });
      }
      const checkpoint = await session.compact();
      if (!checkpoint.summary.includes("Fixture checkpoint")) throw Error("Pi compaction failed");
    }
    const offset = sessionManager.getEntries().length;
    await session.prompt(prompt);
    const messages = sessionManager.getEntries().slice(offset)
      .filter(e => e.type === "message").map(e => e.message);
    const results = messages.filter(m => m.role === "toolResult" && m.toolName === "read");
    if (results.length !== 1 || results[0].isError || results[0].content[0]?.text !== body ||
        messages.at(-1)?.stopReason !== "stop") throw Error("Pi read or reply failed");
  }
} finally {
  session.dispose();
}
