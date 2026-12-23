// Static model metadata from the original desktop runtime. See scripts/snapshot-pi-models.mjs.
import catalog from "./pi-models.json";
import defaults from "./pi-defaults.json";

export const nativeFormats = {
  "mistral-conversations":"Mistral Chat",
  "pi-messages":"Radius · Pi Messages",
  "bedrock-converse-stream":"Amazon Bedrock",
  "google-generative-ai":"Google Gemini",
  "google-vertex":"Google Vertex AI",
  "azure-openai-responses":"Azure OpenAI Responses",
  "azure-openai-completions":"Azure OpenAI Chat Completions",
};
const protocols = { ...nativeFormats, "anthropic-messages":"Anthropic Messages", "openai-responses":"OpenAI Responses", "openai-completions":"OpenAI Chat Completions" };
export const presets = catalog.flatMap(provider => provider.routes.map(({ api, baseUrl, models }) => {
  const region = api === "bedrock-converse-stream" && new URL(baseUrl).hostname.split(".")[1];
  const variant = region || (provider.routes.length > 1 && protocols[api]);
  const label = !variant ? provider.name : variant.startsWith(provider.name + " ") ? variant : provider.name + " · " + variant;
  const auth = provider.id === "github-copilot" ? "Copilot API Token" : provider.id === "openrouter" ? "OAuth / API Key" : region ? "API Key / AWS IAM" : api === "google-vertex" ? "OAuth 2.0" : "API Key";
  return {
    id:[provider.id,api,region].filter(Boolean).join(":"), name:provider.name, api, baseUrl, models, label,
    service:provider.id, defaultModel:defaults[provider.id], auth, variant,
    method:[auth,variant].filter(Boolean).join(" · "),
  };
}));
// One menu item per service. Keep alternate catalogs available in the editor.
export const providerChoices = catalog.map(({ id }) => {
  const routes = presets.filter(p => p.service === id);
  const primary = routes.find(p => p.models.some(([model]) => model === p.defaultModel)) || routes[0];
  const mixed = routes.length > 1 && new Set(routes.map(p => p.api)).size === routes.length;
  // Regions are separate user choices. Multiple wire formats at one service share a credential.
  const models = mixed ? [primary, ...routes.filter(p => p !== primary)].flatMap(p =>
    p === primary ? p.models : p.models.map(model => [...model, p.api])) : primary.models;
  return { ...primary, method:primary.auth, routes, mixed, models };
});

function matchesEndpoint(template, url) {
  if (!template.includes("{")) return template === url;
  if (template.includes("{PROJECT}")) {
    const match = url.match(/\/projects\/([a-zA-Z0-9-]+)\/locations\/([a-z0-9-]+)\//);
    return !!match && resolveProviderUrl(template, { project:match[1], location:match[2] }) === url;
  }
  const [prefix, ...parts] = template.split(/\{[A-Z_]+\}/g);
  if (!url.startsWith(prefix)) return false;
  let rest = url.slice(prefix.length);
  for (const literal of parts) {
    const end = rest.indexOf(literal);
    if (end < 0 || !/^[\w-]+$/.test(rest.slice(0, end))) return false;
    rest = rest.slice(end + literal.length);
  }
  return !rest;
}

export function presetForProvider({ catalog, api, baseUrl }) {
  if (!catalog?.models?.length || !baseUrl) return;
  const url = baseUrl.trim().replace(/\/+$/, "");
  return presets.find(p => p.api === api && (catalog.name === p.label || catalog.name === p.name) &&
    matchesEndpoint(p.baseUrl, url));
}

/** One entry of a preset as the form and the host keep it. */
export const presetModel = ([id,name,contextWindow,maxTokens,vision,reasoning,api]) => ({
  id, name, enabled: true, contextWindow, vision: !!vision, reasoning: !!reasoning,
  ...(api ? { api } : {}),
  // Leave room for input even when the source advertises the entire window as output.
  maxTokens: Math.min(1_000_000, contextWindow - 1, maxTokens),
});
export const presetModels = preset => preset.models.map(presetModel);

export function resolveProviderUrl(baseUrl, { cloudAccount="", gateway="", project="", location="", resource="" }) {
  return baseUrl.trim()
    .replace("{CLOUDFLARE_ACCOUNT_ID}",cloudAccount.trim()).replace("{CLOUDFLARE_GATEWAY_ID}",gateway.trim())
    .replace("{REGION}", !location || location === "global" ? "" : location + "-")
    .replace("{LOCATION}", location).replace("{PROJECT}",project).replace("{AZURE_RESOURCE}",resource);
}

export function supportsProviderLogin({ baseUrl, api }, deviceLogins) {
  const target = baseUrl.trim().replace(/\/+$/, "");
  if (Array.isArray(deviceLogins) && deviceLogins.some(route => route.api === api && route.baseUrl === target)) return true;
  return ["openai-completions","anthropic-messages"].includes(api)
    && target === "https://openrouter.ai/api/v1";
}

export function isCopilotEndpoint(baseUrl) {
  try {
    const url = new URL(baseUrl);
    return url.protocol === "https:" && !url.port && /^api\.(?:(?:individual|business|enterprise)\.)?githubcopilot\.com$/.test(url.hostname);
  } catch { return false; }
}
