import { presets, isCopilotEndpoint } from "./providerPresets.js";

// Format, model name and account label are not provider identities.
const services = new Map(Object.entries({
  "amazon-bedrock": "bedrock-color",
  "ant-ling": "ling-color",
  "anthropic": "anthropic",
  "azure": "azure-color",
  "baseten": "baseten",
  "cerebras": "cerebras-color",
  "cloudflare-ai-gateway": "cloudflare-color",
  "cloudflare-workers-ai": "cloudflare-color",
  "deepseek": "deepseek-color",
  "fireworks": "fireworks-color",
  "github-copilot": "githubcopilot",
  "google": "google-color",
  "google-vertex": "vertexai-color",
  "groq": "groq",
  "huggingface": "huggingface-color",
  "kimi-coding": "kimi-color",
  "meta": "meta-color",
  "minimax": "minimax-color",
  "minimax-cn": "minimax-color",
  "mistral": "mistral-color",
  "moonshotai": "moonshot",
  "moonshotai-cn": "moonshot",
  "nvidia": "nvidia-color",
  "openai": "openai",
  "opencode": "opencode",
  "opencode-go": "opencode",
  "openrouter": "openrouter",
  "qwen-token-plan": "qwen-color",
  "qwen-token-plan-cn": "qwen-color",
  "qwen-token-plan-individual": "qwen-color",
  "qwen-token-plan-individual-cn": "qwen-color",
  "radius": null,
  "together": "together-color",
  "vercel-ai-gateway": "vercel",
  "xai": "xai",
  "xiaomi": "xiaomimimo",
  "xiaomi-token-plan-ams": "xiaomimimo",
  "xiaomi-token-plan-cn": "xiaomimimo",
  "xiaomi-token-plan-sgp": "xiaomimimo",
  "zai": "zai",
  "zai-coding-cn": "zai",
  "chatgpt": "openai"
}));
const hosts = new Map();
const labels = new Map();
for (const preset of presets) {
  const brand = services.get(preset.service);
  labels.set(preset.name.toLowerCase(), brand);
  if (!preset.baseUrl.includes("{")) hosts.set(new URL(preset.baseUrl).hostname, brand);
}

// First match wins, so the more specific names come first (Vertex before Google, Groq before Grok).
const rules = [
  [/vertex/, "vertexai-color"],
  [/bedrock|amazon/, "bedrock-color"],
  [/gemini|generativelanguage/, "gemini-color"],
  [/google/, "google-color"],
  [/anthropic|claude/, "anthropic"],
  [/azure/, "azure-color"],
  [/baseten/, "baseten"],
  [/cerebras/, "cerebras-color"],
  [/cloudflare/, "cloudflare-color"],
  [/deepseek/, "deepseek-color"],
  [/fireworks/, "fireworks-color"],
  [/copilot/, "githubcopilot"],
  [/groq/, "groq"],
  [/hugging ?face|hf\.co/, "huggingface-color"],
  [/kimi/, "kimi-color"],
  [/moonshot/, "moonshot"],
  [/ant[ -]ling|\bling\b/, "ling-color"],
  [/\bmeta\b|llama/, "meta-color"],
  [/minimax/, "minimax-color"],
  [/mistral/, "mistral-color"],
  [/nvidia/, "nvidia-color"],
  [/openrouter/, "openrouter"],
  [/opencode/, "opencode"],
  [/openai|codex|chatgpt/, "openai"],
  [/qwen|dashscope|bailian|aliyun/, "qwen-color"],
  [/together/, "together-color"],
  [/vercel/, "vercel"],
  [/\bx\.?ai\b|grok/, "xai"],
  [/xiaomi|mimo/, "xiaomimimo"],
  [/\bz\.?ai\b|bigmodel/, "zai"],
  [/zhipu|glm/, "zhipu-color"],
];

function host(url) {
  try { return new URL(url).hostname; } catch { return ""; }
}

export function providerBrand({ id = "", name = "", baseUrl = "", service, preset } = {}, custom = false) {
  const key = preset?.service || service || (!custom && id?.split(":")[0]);
  if (services.has(key)) return services.get(key);
  const domain = host(baseUrl);
  if (hosts.has(domain)) return hosts.get(domain);
  if (isCopilotEndpoint(baseUrl)) return "githubcopilot";
  if (/^[a-z0-9-]+\.openai\.azure\.com$/.test(domain)) return "azure-color";
  if (/^(?:[a-z0-9-]+-)?aiplatform\.googleapis\.com$/.test(domain)) return "vertexai-color";
  const label = name.trim().toLowerCase();
  if (labels.has(label)) return labels.get(label);
  return rules.find(([re]) => re.test(label))?.[1] ?? null;
}
