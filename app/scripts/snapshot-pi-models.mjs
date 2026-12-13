// Build-time snapshot of the Pi 1.7 desktop model definitions, without account or runtime access.
// Usage: node app/scripts/snapshot-pi-models.mjs <path to @earendil-works/pi-ai> [path to pi-coding-agent]
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const root = resolve(process.argv[2]);
const { version, name, license } = JSON.parse(readFileSync(join(root, "package.json")));
if (name !== "@earendil-works/pi-ai" || version !== "1.7.0" || license !== "MIT") throw Error("Expected pi-ai 1.7.0");
const { MODELS } = await import(pathToFileURL(join(root, "dist/models.generated.js")));
// Read the static table only. Loading the agent would also initialize user configuration.
const agent = resolve(process.argv[3] || join(root, "../../.."));
const manifest = JSON.parse(readFileSync(join(agent, "package.json")));
if (manifest.name !== "@earendil-works/pi-coding-agent" || manifest.version !== version || manifest.license !== "MIT") throw Error("Expected pi-coding-agent 1.7.0");
const resolver = readFileSync(join(agent, "dist/core/model-resolver.js"), "utf8");
const table = resolver.match(/export const defaultModelPerProvider = \{([\s\S]*?)\n\};/)?.[1];
const defaults = new Map([...table.matchAll(/^\s*"?([\w-]+)"?:\s*"([^"]+)",?$/gm)].map(([,id,model]) => [id,model]));
const catalog = [];
const formats = new Set(["openai-completions","openai-responses","anthropic-messages","google-generative-ai","google-vertex","azure-openai-responses","bedrock-converse-stream","mistral-conversations","pi-messages"]);
for (const [id, models] of Object.entries(MODELS)) {
  // ChatGPT plan models are discovered after authorization.
  if (id === "openai-codex") continue;
  const file = join(root,"dist/providers",id+".js");
  const source = existsSync(file) ? readFileSync(file,"utf8") : "";
  const title = source.match(/\bid:\s*"[^"]+",\s*name:\s*"([^"]+)"/)?.[1] || id;
  const routes = new Map();
  for (const m of Object.values(models)) {
    if (!formats.has(m.api) || (id !== "azure" && !m.baseUrl?.startsWith("https://"))) continue;
    const api = id === "azure" && m.api === "openai-completions" ? "azure-openai-completions" : m.api;
    const baseUrl = id === "azure" ? "https://{AZURE_RESOURCE}.openai.azure.com/openai/v1" :
      id === "google-vertex" ? "https://{REGION}aiplatform.googleapis.com/v1/projects/{PROJECT}/locations/{LOCATION}/publishers/google" :
      m.baseUrl.replace(/\/+$/,"") + (["anthropic-messages","mistral-conversations"].includes(m.api) ? "/v1" : "");
    const key = [api,baseUrl].join(" ");
    if (!routes.has(key)) routes.set(key, { api, baseUrl, models:[] });
    routes.get(key).models.push([m.id, m.name, m.contextWindow, m.maxTokens, m.input?.includes("image") ? 1 : 0, m.reasoning ? 1 : 0]);
  }
  if (routes.size) catalog.push({ id,name:id === "radius" ? "Radius" : title,routes:[...routes.values()] });
}
const selected = Object.fromEntries(catalog.map(({id,routes}) => {
  const model = defaults.get(id);
  if (!model || !routes.some(r => r.models.some(m => m[0] === model))) throw Error("Missing default model for "+id);
  return [id,model];
}));
writeFileSync(new URL("../src/lib/pi-models.json",import.meta.url), "[\n"+catalog.map(p=> JSON.stringify(p)).join(",\n")+"\n]\n");
writeFileSync(new URL("../src/lib/pi-defaults.json",import.meta.url), JSON.stringify(selected,null,2)+"\n");
console.log(catalog.length, "providers,", catalog.flatMap(p=>p.routes).flatMap(r=>r.models).length, "model definitions");
