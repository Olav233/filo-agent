import { expect, test } from "bun:test";
import { hasOnlineModels, outdatedLevels, serviceOf, updateModels } from "../src/lib/modelCatalog.js";
import { presets, presetModels, providerChoices } from "../src/lib/providerPresets.js";

const entry = (over = {}) => ({ name:"New", limit:{ context:200000, output:8000 }, modalities:{ input:["text"], output:["text"] }, toolCall:true, ...over });
const choice = service => providerChoices.find(p => p.service === service);
const run = (service, models, over = {}, options = {}) => {
  const p = options.route ?? choice(service);
  return updateModels({ service, api:p.api, baseUrl:p.baseUrl, mixed:!!p.mixed, models:options.models ?? presetModels(p) }, { npm:"@ai-sdk/openai-compatible", served:null, models, ...over });
};
const formats = result => Object.fromEntries(result.added.map(m => [m.id, m.api]));

test("an update adds what is new, drops what is gone and leaves the rest as the user set it", () => {
  const mine = [
    { id:"glm-5.3", name:"My GLM", enabled:false, contextWindow:1234, maxTokens:99, vision:true, reasoning:false },
    { id:"kimi-k2.7-code", name:"Old", enabled:true, contextWindow:2000, maxTokens:99, vision:false, reasoning:false },
    { id:"", name:"", enabled:true, contextWindow:2000, maxTokens:99, vision:false, reasoning:false },
    { id:"my-private", name:"Mine", enabled:true, contextWindow:2000, maxTokens:99, vision:false, reasoning:false },
  ];
  const online = {
    "glm-5.3":entry({ name:"GLM-5.3" }),
    "glm-5.4":entry({ name:"GLM-5.4", limit:{ context:1000000, output:1000000 }, modalities:{ input:["text","image"], output:["text"] }, reasoning:true }),
    "muse":entry({ provider:{ npm:"@ai-sdk/openai", api:"https://opencode.ai/inference/go/openai/v1" } }),
    "claude":entry({ provider:{ npm:"@ai-sdk/anthropic", api:"https://opencode.ai/inference/go/anthropic/v1" } }),
    "elsewhere":entry({ provider:{ api:"https://other.example/v1" } }),
    "old":entry({ status:"deprecated" }), "embedding":entry({ toolCall:false }), "unserved":entry(),
    "voice":entry({ modalities:{ input:["text"], output:["text","audio"] } }), "unsized":entry({ limit:{ context:0, output:0 } }),
  };
  const served = Object.keys(online).filter(id => id !== "unserved");
  const result = run("opencode-go", online, { served }, { models:mine });
  expect(result.models.slice(0, 3)).toEqual([mine[0], mine[2], mine[3]]);
  expect(result.models[0]).toBe(mine[0]);
  expect(result.removed).toEqual([mine[1]]);
  expect(formats(result)).toEqual({ "glm-5.4":undefined, muse:"openai-responses", claude:"anthropic-messages" });
  expect(result.added[0]).toEqual({ id:"glm-5.4", name:"GLM-5.4", enabled:true, contextWindow:1000000, maxTokens:999999, vision:true, reasoning:true });
  // Without the service's own list, nothing counts as gone.
  expect(run("opencode-go", online, {}, { models:mine }).removed).toEqual([]);
  // A second update finds nothing to do.
  expect(run("opencode-go", online, { served }, { models:result.models })).toMatchObject({ added:[], removed:[] });
  // An answer that would leave no model at all is not believed.
  expect(run("opencode-go", {}, { served:["x"] }, { models:[mine[1]] })).toEqual({ models:[mine[1]], added:[], releveled:[], removed:[] });
});

test("the thinking levels follow the online list, for listed models too", () => {
  const model = { id:"glm-5.3", name:"My GLM", enabled:false, contextWindow:1234, maxTokens:99, vision:true, reasoning:true };
  const online = { "glm-5.3":entry({ reasoning:true, levels:["low", "high", "max"] }), "toggled":entry({ reasoning:true, levels:null }) };
  const result = run("opencode-go", online, {}, { models:[model] });
  expect(result.models[0]).toEqual({ ...model, reasoningLevels:["low", "high", "max"] });
  expect(result).toMatchObject({ releveled:["glm-5.3"], removed:[] });
  expect(result.added[0]).not.toHaveProperty("reasoningLevels");
  // A model that always thinks says so, until the list names a way to turn it off.
  const always = run("opencode-go", { "glm-5.3":entry({ reasoning:true, always:true, levels:["low", "high", "max"] }), fresh:entry({ reasoning:true, always:true }) }, {}, { models:result.models.slice(0, 1) });
  expect(always.models[0]).toEqual({ ...result.models[0], reasoningAlways:true });
  expect(always).toMatchObject({ releveled:["glm-5.3"], added:[{ id:"fresh", reasoningAlways:true }] });
  expect(run("opencode-go", online, {}, { models:always.models.slice(0, 1) }).models[0]).toEqual(result.models[0]);
  // What is up to date, or not named online, stays as it is.
  expect(run("opencode-go", online, {}, { models:result.models }).releveled).toEqual([]);
  expect(run("opencode-go", { "glm-5.3":entry({ reasoning:true, levels:null }) }, {}, { models:[result.models[0]] }).models[0]).toBe(result.models[0]);
});

test("saved models take over the current thinking levels on their own", () => {
  const models = [{ id:"kimi", reasoning:true }, { id:"glm", reasoning:true, reasoningLevels:["none", "high"] }, { id:"mine", reasoning:true }, { id:"stuck", reasoning:true, reasoningLevels:["low"], reasoningAlways:true }];
  const online = { npm:"", served:["kimi"], models:{
    kimi:entry({ reasoning:true, always:true, levels:["low", "high", "max"] }), glm:entry({ reasoning:true, levels:["high", "none", "turbo"] }),
    stuck:entry({ reasoning:true, levels:["low"] }), added:entry({ reasoning:true, levels:["low"] }) } };
  const outdated = outdatedLevels({ service:"opencode-go", models }, online);
  expect(outdated).toEqual([{ id:"kimi", levels:["low", "high", "max"], always:true }, { id:"stuck", levels:["low"], always:false }]);
});

test("a provider set to one format gets only the models of that format", () => {
  const route = presets.find(p => p.service === "opencode-go" && p.api === "anthropic-messages");
  const result = run("opencode-go", { claude:entry({ provider:{ npm:"@ai-sdk/anthropic" } }), glm:entry() }, {}, { route });
  expect(formats(result)).toEqual({ claude:undefined });
});

test("services with rules of their own", () => {
  const ids = (service, models, over, options) => run(service, models, over, options).added.map(m => m.id);
  expect(formats(run("openrouter", { "anthropic/claude-new":entry(), "z-ai/glm-new":entry() }))).toEqual({ "anthropic/claude-new":"anthropic-messages", "z-ai/glm-new":undefined });
  // A variant of a listed model stays, and so does OpenRouter's own router.
  const kept = ["auto", "z-ai/glm-new:free", "z-ai/glm-5.3-gone", "google/gemini-2.5-pro"].map(id => ({ id }));
  expect(run("openrouter", {}, { served:["z-ai/glm-new"] }, { models:kept }).removed).toEqual([kept[3]]);
  expect(formats(run("cloudflare-ai-gateway", { "anthropic/claude-new-9.9":entry({ provider:{ npm:"@ai-sdk/anthropic" } }), "openai/gpt-9.9":entry({ provider:{ npm:"@ai-sdk/openai" } }), "xai/grok-new":entry() })))
    .toEqual({ "claude-new-9-9":choice("cloudflare-ai-gateway").api === "anthropic-messages" ? undefined : "anthropic-messages", "gpt-9.9":choice("cloudflare-ai-gateway").api === "openai-responses" ? undefined : "openai-responses" });
  expect(ids("google-vertex", { "gemini-new":entry(), "claude-new":entry({ provider:{ npm:"@ai-sdk/google-vertex/anthropic" } }) })).toEqual(["gemini-new"]);
  expect(run("openai", { "gpt-new":entry({ limit:{ context:1050000, output:128000 } }) }).added[0].contextWindow).toBe(272000);
  expect(formats(run("azure", { "gpt-new":entry(), "grok-new":entry({ provider:{ shape:"completions" } }) }, { npm:"@ai-sdk/azure" }))).toEqual({ "gpt-new":undefined, "grok-new":"azure-openai-completions" });
  const [us, eu] = ["us-east-1", "eu-central-1"].map(region => presets.find(p => p.baseUrl.includes(region)));
  const regions = { "eu.new":entry(), "us.new":entry(), "new":entry() };
  expect(ids("amazon-bedrock", regions, {}, { route:us })).toEqual(["us.new", "new"]);
  expect(ids("amazon-bedrock", regions, {}, { route:eu })).toEqual(["eu.new"]);
});

test("a saved provider is matched to its service, renamed or not", () => {
  const p = choice("opencode-go");
  const saved = name => ({ api:p.api, baseUrl:p.baseUrl + "/", catalog:{ name, models:presetModels(p) } });
  expect(serviceOf(saved(p.name))).toBe("opencode-go");
  expect(serviceOf(saved("Work"))).toBe("opencode-go");
  expect(serviceOf({ ...saved("Work"), baseUrl:"https://models.example/v1" })).toBeUndefined();
  expect(serviceOf(null)).toBeUndefined();
  expect(providerChoices.map(c => c.service).filter(id => !hasOnlineModels(id))).toEqual(["qwen-token-plan-individual", "qwen-token-plan-individual-cn", "radius"]);
});
