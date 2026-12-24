// Brings a provider's model list up to date with the online one (host: preview_models.rs). What the
// user has stays as it is, except for the thinking levels, which the service decides. New models are
// added with the wire format their service uses for them, and a listed model goes only when the
// service's own public list no longer has it.
import { LEVELS } from "../../../core/thinking-levels.js";
import { presets, presetForProvider, presetModel } from "./providerPresets.js";

// No public source lists these with the sizes Filo needs.
const unlisted = new Set(["qwen-token-plan-individual", "qwen-token-plan-individual-cn", "radius"]);
export const hasOnlineModels = service => !!service && !unlisted.has(service);
/** The built-in service a saved provider belongs to, also when the user has renamed it. */
export function serviceOf(provider) {
  if (!provider?.baseUrl) return;
  return (presetForProvider(provider) ??
    presets.find(p => presetForProvider({ ...provider, catalog: { ...provider.catalog, name: p.name } })?.id === p.id))?.service;
}

const formats = {
  "@ai-sdk/anthropic": "anthropic-messages",
  "@ai-sdk/openai": "openai-responses",
  "@ai-sdk/google": "google-generative-ai",
};
// Both sides leave account parts open, each in its own way.
const address = url => url.replace(/\$?\{[^}]+\}/g, "*").replace("//api.individual.", "//api.").replace(/\/+$/, "");

/** The route a model of the online list belongs to, or nothing when Filo has no route for it. */
function routeFor(service, id, model, npm, routes) {
  const own = model.provider ?? {};
  // Vertex serves other vendors at addresses of their own; Filo has the Google one.
  if (service === "google-vertex") return Object.keys(own).length ? undefined : routes[0];
  if (own.api && !routes.some(route => address(route.baseUrl) === address(own.api))) return;
  if (service === "amazon-bedrock") return routes.find(route => route.baseUrl.includes(".eu-") === id.startsWith("eu."));
  const apis = new Set(routes.map(route => route.api));
  if (apis.size === 1) return routes[0];
  let api = formats[own.npm ?? npm] ?? "openai-completions";
  if (service === "azure") api = own.shape === "completions" || own.npm === "@ai-sdk/openai-compatible" ? "azure-openai-completions" : "azure-openai-responses";
  if (service === "openrouter" && /^~?anthropic\//.test(id)) api = "anthropic-messages";
  return routes.find(route => route.api === api);
}

// Cloudflare's gateway takes the vendors' own IDs on their routes, and only its own on the shared one.
function nativeId(service, id) {
  if (service !== "cloudflare-ai-gateway") return id;
  if (id.startsWith("anthropic/")) return id.slice(10).replaceAll(".", "-");
  if (id.startsWith("openai/")) return id.slice(7);
  return id.startsWith("workers-ai/") ? id : undefined;
}

/** What the online list says about thinking, by model ID: the efforts it names, in the order the
 *  settings keep them, and whether the model always thinks. */
function thinkingOf(service, online) {
  return new Map(Object.entries(online.models).filter(([, model]) => model.reasoning).map(([name, model]) => {
    const levels = ["none", ...LEVELS].filter(level => model.levels?.includes(level));
    return [nativeId(service, name), { ...(levels.length && { reasoningLevels:levels }), ...(model.always && { reasoningAlways:true }) }];
  }));
}
/** The model with the thinking levels of the online list, or the same object when nothing changes. */
function relevel(model, thinking) {
  const listed = thinking.get(model.id);
  if (!listed) return model;
  const { reasoningAlways, ...rest } = model, next = { ...rest, ...listed };
  const shown = entry => String([entry.reasoningLevels ?? "", Boolean(entry.reasoningAlways)]);
  return shown(next) === shown(model) ? model : next;
}
/** The listed models whose thinking levels are out of date, with the current ones. */
export function outdatedLevels({ service, models }, online) {
  const thinking = thinkingOf(service, online);
  return models.flatMap(model => {
    const next = relevel(model, thinking);
    return next === model ? [] : [{ id:model.id, levels:next.reasoningLevels ?? [], always:Boolean(next.reasoningAlways) }];
  });
}

/** `models` are the form's entries. `api` is the provider's own format: only models of another one
 *  carry theirs. `mixed` says whether the provider may hold models of other formats at all. */
export function updateModels({ service, api, baseUrl, mixed, models }, online) {
  const all = presets.filter(preset => preset.service === service);
  const served = online.served && new Set(online.served);
  // A suffix such as ":free" picks a variant of a listed model.
  // OpenRouter's own router is not a model, so its list leaves it out.
  const gone = id => served && id !== "auto" && !served.has(id) && !served.has(id.replace(/:[^:/]+$/, ""));
  // An ID from neither list is the user's own, perhaps a private one: that is not for us to judge.
  const listed = new Set([...all.flatMap(preset => preset.models.map(([id]) => id)), ...Object.keys(online.models)]);
  const thinking = thinkingOf(service, online);
  const releveled = [];
  const kept = models.filter(model => !listed.has(model.id) || !gone(model.id)).map(model => {
    const next = relevel(model, thinking);
    if (next !== model) releveled.push(model.id);
    return next;
  });
  const known = new Set(models.map(model => model.id));
  const added = [];
  for (const [name, model] of Object.entries(online.models)) {
    const id = nativeId(service, name), output = model.modalities?.output ?? [];
    if (!id || known.has(id) || kept.length + added.length >= 512) continue;
    if (!model.toolCall || model.status === "deprecated" || !output.includes("text") || output.includes("audio") || gone(name)) continue;
    const route = routeFor(service, name, model, online.npm, all);
    if (!route || (route.api !== api && !mixed) || (service === "amazon-bedrock" && route.baseUrl !== baseUrl)) continue;
    let { context, output: most } = model.limit ?? {};
    if (!(context >= 1000) || !(most > 0)) continue;
    // Beyond this OpenAI charges a higher rate for the whole request, so the bundled list stops here too.
    if (service === "openai") context = Math.min(context, 272_000);
    added.push({ ...presetModel([id, model.name || id, Math.min(context, 10_000_000), most, model.modalities.input?.includes("image"), model.reasoning,
      ...(route.api === api ? [] : [route.api])]), ...thinking.get(id) });
  }
  // Never leaves a provider without a model: such an answer is not believable.
  const next = kept.some(model => model.id) || added.length ? [...kept, ...added] : models;
  const ids = new Set(next.map(model => model.id));
  return { models: next, added, releveled, removed: models.filter(model => !ids.has(model.id)) };
}
