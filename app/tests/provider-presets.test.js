import { expect, test } from "bun:test";
import { presets, providerChoices, presetForProvider, presetModels, resolveProviderUrl, supportsProviderLogin, isCopilotEndpoint } from "../src/lib/providerPresets.js";

test("Pi 1.7 catalog presets follow the native protocols and save as valid model groups", () => {
  expect(new Set(presets.map(p=>p.id)).size).toBe(presets.length);
  const original = presets.filter(p=>!isCopilotEndpoint(p.baseUrl) && ["anthropic-messages","openai-completions","openai-responses"].includes(p.api));
  expect(new Set(original.map(p=>p.name)).size).toBe(34);
  expect(original.flatMap(p=>p.models).length).toBe(1299);
  expect(new Set(presets.map(p=>p.name)).size).toBe(41);
  expect(presets.find(p=>p.name==="Anthropic").baseUrl).toBe("https://api.anthropic.com/v1");
  expect(presets.find(p=>p.name==="DeepSeek").api).toBe("openai-completions");
  expect(presets.every(p=>["anthropic-messages","openai-completions","openai-responses","google-generative-ai","google-vertex","azure-openai-responses","azure-openai-completions","bedrock-converse-stream","mistral-conversations","pi-messages"].includes(p.api))).toBe(true);
  for (const preset of presets) {
    const models = presetModels(preset);
    expect(new Set(models.map(m=>m.id)).size).toBe(models.length);
    expect(models.length).toBeGreaterThan(0);
    expect(models.length).toBeLessThanOrEqual(512);
    expect(models.filter(m=>!m.id || !m.name || m.contextWindow < 1000 || m.contextWindow > 10_000_000 ||
      m.maxTokens > 1_000_000 || m.maxTokens < 1 || m.maxTokens >= m.contextWindow)).toEqual([]);
  }
});

test("native provider presets select the intended cloud endpoints and preserve model IDs", () => {
  const vertex=presets.find(p=>p.api==="google-vertex");
  const google=presets.find(p=>p.id==="google:google-generative-ai");
  const azure=presets.find(p=>p.api==="azure-openai-responses");
  expect(vertex.models.length).toBe(17);
  expect(google.models.length).toBe(24);
  expect(azure.models.length).toBe(41);
  expect(resolveProviderUrl(azure.baseUrl,{resource:"sample"})).toBe("https://sample.openai.azure.com/openai/v1");
  expect(resolveProviderUrl(vertex.baseUrl,{project:"sample",location:"global"})).toBe("https://aiplatform.googleapis.com/v1/projects/sample/locations/global/publishers/google");
  expect(resolveProviderUrl(vertex.baseUrl,{project:"sample",location:"us-east1"})).toBe("https://us-east1-aiplatform.googleapis.com/v1/projects/sample/locations/us-east1/publishers/google");
  expect(resolveProviderUrl(google.baseUrl,{})).toBe("https://generativelanguage.googleapis.com/v1beta");
  expect(presetModels(azure)[0].id).toBe(azure.models[0][0]);
});

test("Bedrock separates AWS regions in both the picker and saved URLs",()=>{
  const groups=presets.filter(p=>p.api==="bedrock-converse-stream");
  expect(groups.flatMap(g=>g.models).length).toBe(204);
  expect(new Set(groups.map(g=>g.label)).size).toBe(2);
  for(const region of ["us-east-1","eu-central-1"]){
    const group=groups.find(g=>g.label.includes(region));
    expect(group.baseUrl).toBe("https://bedrock-runtime."+region+".amazonaws.com");
    expect(group.method).toContain(region);
  }
});

test("Mistral and Radius point to the matching API version",()=>{
  const mistral=presets.find(p=>p.api==="mistral-conversations");
  const radius=presets.find(p=>p.api==="pi-messages");
  expect(mistral.models.length).toBe(23);
  expect(radius.models.length).toBe(39);
  expect(mistral.baseUrl).toBe("https://api.mistral.ai/v1");
  expect(radius.baseUrl).toBe("https://radius.pi.dev/v1");
});

test("OpenRouter authorization is available only at its original API endpoint",()=>{
  const endpoints=presets.filter(supportsProviderLogin);
  expect(endpoints.length).toBe(2);
  expect(endpoints.every(p=>p.name==="OpenRouter")).toBe(true);
  expect(supportsProviderLogin({...endpoints[0],baseUrl:"https://openrouter.ai.test/api/v1"})).toBe(false);
  expect(supportsProviderLogin({...endpoints[0],api:"google-vertex"})).toBe(false);
});

test("all three Copilot model families have distinct endpoints and labels",()=>{
  const groups=presets.filter(p=>isCopilotEndpoint(p.baseUrl));
  expect(groups.map(p=>p.api).sort()).toEqual(["anthropic-messages","openai-completions","openai-responses"]);
  expect(groups.flatMap(g=>g.models).length).toBe(33);
  expect(groups.every(p=>p.method.includes("Copilot API Token"))).toBe(true);
  expect(isCopilotEndpoint("https://api.githubcopilot.com.example/v1")).toBe(false);
});

test("device login appears only for a matching route published by this build", () => {
  const services = presets.filter(p=>/^(github-copilot|kimi-coding|xai|meta|radius):/.test(p.id));
  expect(services).toHaveLength(7);
  for (const preset of services) {
    const routes = [{ api:preset.api, baseUrl:preset.baseUrl }];
    expect(supportsProviderLogin(preset, [])).toBe(false);
    expect(supportsProviderLogin(preset, routes)).toBe(true);
    expect(supportsProviderLogin({ ...preset, baseUrl:preset.baseUrl + "/" }, routes)).toBe(true);
    expect(supportsProviderLogin({ ...preset, baseUrl:preset.baseUrl + ".invalid" }, routes)).toBe(false);
    expect(supportsProviderLogin({ ...preset, api:"google-vertex" }, routes)).toBe(false);
  }
});

test("the picker lists each service once and preselects the original desktop default", () => {
  expect(providerChoices).toHaveLength(41);
  expect(new Set(providerChoices.map(p => p.name)).size).toBe(41);
  expect(providerChoices.flatMap(p => p.routes.map(r => r.id)).sort()).toEqual(presets.map(p => p.id).sort());
  for (const choice of providerChoices) {
    expect(choice.models.some(m => m[0] === choice.defaultModel)).toBe(true);
    expect(choice.method).not.toContain(" · ");
  }
  for (const [name, id] of [["DeepSeek","deepseek-v4-pro"],["Google","gemini-4-argon"],["OpenRouter","moonshotai/kimi-k2.7-code"]]) {
    const p = providerChoices.find(p => p.name === name);
    expect(p.defaultModel).toBe(id);
    const saved = { api:p.api, baseUrl:p.baseUrl + "/", catalog:{ name, models:presetModels(p) } };
    expect(presetForProvider(saved)?.id).toBe(p.id);
    expect(presetForProvider({ ...saved, baseUrl:"https://example.invalid/v1" })).toBeUndefined();
    expect(presetForProvider({ ...saved, catalog:{ ...saved.catalog, name:"My relay" } })).toBeUndefined();
  }
  const existing = presets.find(p => p.name === "OpenRouter" && p.api === "anthropic-messages");
  expect(presetForProvider({ ...existing, catalog:{ name:existing.label, models:presetModels(existing) } })?.id).toBe(existing.id);
});

test("a single sign-in exposes every protocol of a service without combining regions", () => {
  const grouped = providerChoices.filter(p => new Set(p.routes.map(r => r.api)).size > 1);
  expect(grouped).toHaveLength(7);
  for (const service of grouped) {
    const models = presetModels(service);
    expect(models.length).toBe(service.routes.reduce((total, route) => total + route.models.length, 0));
    expect(new Set(models.map(m => m.id)).size).toBe(models.length);
    expect(models.length).toBeLessThanOrEqual(512);
    for (const route of service.routes) {
      const choices=models.filter(m => (m.api || service.api) === route.api);
      expect(choices.map(m=>m.id)).toEqual(route.models.map(m=>m[0]));
      expect(choices.every(m=>!("baseUrl" in m))).toBe(true);
    }
  }
  expect(presetModels(providerChoices.find(p => p.name === "OpenRouter"))).toHaveLength(415);
  expect(presetModels(providerChoices.find(p => p.name === "Amazon Bedrock"))).toHaveLength(187);
});

test("saved cloud presets keep a short form only when the resolved endpoint matches", () => {
  for (const p of providerChoices.filter(p => p.baseUrl.includes("{"))) {
    for (const location of ["global","us-east1"]) {
      const baseUrl=resolveProviderUrl(p.baseUrl,{cloudAccount:"test_a",gateway:"sample",resource:"fixture",project:"project",location});
      const saved={baseUrl,api:p.api,catalog:{name:p.name,models:presetModels(p)}};
      expect(presetForProvider(saved)?.id).toBe(p.id);
      expect(presetForProvider({...saved,baseUrl:baseUrl+"/other"})).toBeUndefined();
      if (p.api === "google-vertex") {
        const mismatch = baseUrl.replace("/locations/"+location+"/", "/locations/us-west1/");
        expect(presetForProvider({...saved,baseUrl:mismatch})).toBeUndefined();
      }
    }
  }
});

test("provider logos stay with the service across protocols, saved rows, and account names", async () => {
  const { providerBrand } = await import("../src/lib/providerBrand.js");
  const { existsSync } = await import("node:fs");
  for (const service of providerChoices) {
    const brand = providerBrand(service);
    if (service.service === "radius") expect(brand).toBeNull();
    else expect(existsSync(new URL(`../src/assets/providers/${brand}.svg`, import.meta.url))).toBe(true);
    for (const preset of service.routes) {
      expect(providerBrand(preset)).toBe(brand);
      expect(providerBrand({ id:"saved", name:"OpenAI", preset }, true)).toBe(brand);
      expect(providerBrand({ id:preset.id, name:preset.label })).toBe(brand);
    }
  }
  for (const [id, asset] of Object.entries({
    "qwen-token-plan":"qwen-color", "xiaomi-token-plan-cn":"xiaomimimo", "minimax-cn":"minimax-color",
    "github-copilot":"githubcopilot", "zai":"zai", "xai":"xai", "together":"together-color",
    "vercel-ai-gateway":"vercel", "google":"google-color", "google-vertex":"vertexai-color",
  })) expect(providerBrand({ id:id + ":openai-completions" })).toBe(asset);
  expect(providerBrand({ id:"chatgpt:fixture", name:"anthropic@example.invalid" })).toBe("openai");
  expect(providerBrand({ name:"OpenAI", baseUrl:"https://api.minimaxi.com/v1" }, true)).toBe("minimax-color");
  expect(providerBrand({ name:"Private API", baseUrl:"https://api.openai.com.example.invalid" }, true)).toBeNull();
});
