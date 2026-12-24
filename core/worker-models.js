// Which models may run worker agents, and what each is for. The user lists them with tags and a
// note; the project lead picks one by name for each piece of work, and the core checks the pick.
import { RpcError } from "./rpc.js";
import { AGENTS, externalAgent } from "./external-agent.js";
// One list for the core, the host and the settings page. A tag the user added is its own name.
import TAGS from "./worker-tags.json" with { type: "json" };

const invalid = message => new RpcError(-32602, message);
const line = value => typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
const key = model => JSON.stringify([model.provider, model.id]);

/** The user's list, in the user's order. `names` maps a model key to its display name. */
export function workerModels(value, names = new Map()) {
  if (value == null) return [];
  if (!Array.isArray(value)) throw invalid("Invalid worker models");
  const used = new Map(), seen = new Set();
  return value.map(entry => {
    const provider = line(entry?.model?.provider), id = line(entry?.model?.id), tags = entry?.tags ?? [];
    const model = { provider, id };
    if (!provider || !id || seen.has(key(model)) || !Array.isArray(tags)) throw invalid("Invalid worker models");
    seen.add(key(model));
    // The lead answers with this name, so two sources of one model must not share it.
    const name = names.get(key(model)) || (externalAgent(model) ? `${externalAgent(model).name} · ${id}` : id), count = (used.get(name) ?? 0) + 1;
    used.set(name, count);
    return { model, thinking: entry.thinking ?? null, name: count > 1 ? `${name}（${count}）` : name,
      tags: [...TAGS.filter(tag => tags.includes(tag.id)), ...ownTags(tags)], note: line(entry.note) };
  });
}
const ownTags = tags => [...new Set(tags.map(line))].filter(name => name && !TAGS.some(tag => tag.id === name)).map(name => ({ id: name, name }));
export const modelNames = providers => new Map((Array.isArray(providers) ? providers : []).flatMap(provider =>
  (provider?.models ?? []).map(model => [key({ provider: provider.id, id: model.id }), line(model.name)])));

/** What the lead chooses from. A model without a tag or a note gives it nothing to go by, so only
 *  the user can name that one. */
export const offeredModels = preferences =>
  (preferences?.workers ?? []).filter(entry => entry.tags.length || entry.note);

/** When the lead hands work out. The two versions replace each other: told both to do small tasks
 *  itself and to hand assigned ones out, a lead kept them (docs/learning/work-type-eval-1223.md). */
export function delegationRule(offered) {
  if (!offered.length) return "简单任务自己做。遵循用户分工要求。仅当独立核对能降低关键错配风险且值得交接时派发，勿仅因文件多或可并行就派发。";
  return ["用户指定了下列模型执行工作。符合其中标签或说明的工作不论大小，都用 run_worker 派出，model 填名称：",
    ...offered.map(({ name, tags, note }) => `- ${name}：${[...tags.map(tag => tag.when ? `${tag.name}（${tag.when}）` : tag.name), ...(note ? [`用户说明：${note}`] : [])].join("；")}`),
    ...(offered.length > 1 ? ["几个模型都符合时，选标签和说明更贴切的，分不出就选排在前面的。查清情况后发现选错了，改派合适的。"] : []),
    "动手前用 update_plan 列出步骤，每步按交付物标 model。为别的步骤做准备的读取、衔接和验收填 other。",
    "混合任务按模型拆开，先定好接口和先后再派。验收时发现的几行小问题可以自己改。用户明确要求你自己做的，照做。",
    "其他工作自己做，只有独立核对能降低关键错配风险且值得交接时才派，model 填 other。"].join("\n");
}

const OTHER = "other";
const isOther = value => line(value).toLowerCase() === OTHER;
const find = (value, offered) => {
  const said = line(value).toLowerCase();
  // Two sources can offer the same id. The name tells them apart.
  return said ? offered.find(entry => entry.name.toLowerCase() === said) ?? offered.find(entry => entry.model.id.toLowerCase() === said) : undefined;
};
const choices = offered => `${offered.map(entry => entry.name).join("、")} 或 ${OTHER}`;

/** The model the lead picked from the list, or `undefined` for the default worker. With models on
 *  offer, a task without one would silently run on the wrong model, so the lead has to say. A name
 *  that is not on the list is `null`: only the user can have asked for it. */
export function pickedModel(value, offered) {
  if (isOther(value)) return undefined;
  if (line(value)) return find(value, offered) ?? null;
  if (!offered.length) return undefined;
  throw invalid(`请用 model 说明派给哪个模型：${choices(offered)}。`);
}

/** Answers update_plan with the steps still to be handed out. `handed` lists the models this round
 *  already gave work, one entry per worker. It only reminds: nothing is refused. */
export function planReminder(steps, offered, handed) {
  if (!offered.length) return "";
  const due = [], blank = [], busy = new Map();
  const count = (model, by) => busy.set(key(model), (busy.get(key(model)) ?? 0) + by);
  for (const model of handed) count(model, 1);
  // Workers beyond the finished steps are on the next ones.
  for (const step of steps) if (step?.status === "done") { const entry = find(step.model, offered); if (entry) count(entry.model, -1); }
  steps.forEach((step, index) => {
    if (step?.status === "done" || isOther(step?.model)) return;
    const entry = find(step?.model, offered);
    if (entry && busy.get(key(entry.model)) > 0) count(entry.model, -1);
    else if (entry) due.push(`第 ${index + 1} 步（${entry.name}）`);
    // A name the user gave in the conversation is checked when the work is handed out.
    else if (!line(step?.model)) blank.push(`第 ${index + 1} 步`);
  });
  return (due.length ? `${due.join("、")}该由用户指定的模型来做，请用 run_worker 派出，用户要求你自己做的除外。` : "")
    + (blank.length ? `${blank.join("、")}没有标明模型，请用 model 补上：${choices(offered)}。` : "");
}

const tokens = value => String(value).toLowerCase().match(/\d+|[a-z]+|[^\x00-\x7f]+/g) ?? [];
const digit = value => /^\d/.test(value ?? "");

// The user must have written this name, and in full: "Opus 5" is not what "Opus 5.6" says.
function said(texts, name) {
  const parts = tokens(name);
  if (!parts.length) return false;
  const pattern = new RegExp(`(?<![a-z0-9])${parts.map(part => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("[\\s._:/-]*")}(?![a-z]|[\\s._-]*\\d)`, "i");
  return texts.some(text => pattern.test(text));
}

// What follows the name may only be a version it leaves open: "sonnet" can be sonnet-5-6, while
// "gpt-5" is neither gpt-5.1 nor gpt-5-mini.
function names(candidate, wanted) {
  const all = tokens(candidate);
  for (let at = 0; at + wanted.length <= all.length; at++) {
    if (!wanted.every((part, index) => all[at + index] === part)) continue;
    const rest = all.slice(at + wanted.length);
    if (!rest.length || (!digit(wanted.at(-1)) && rest.every(digit))) return true;
  }
  return false;
}

function matching(catalog, wanted) {
  const exact = catalog.filter(entry => [entry.id, entry.name].some(label => tokens(label).join(" ") === wanted.join(" ")));
  return exact.length ? exact : catalog.filter(entry => [entry.id, entry.name].some(label => names(label ?? "", wanted)));
}

/** The model the user named for one task. `texts` are the user's own words for this round. */
export function namedModel(name, texts, catalog, preferredProvider, offered = [], listed = offered) {
  const wanted = tokens(name);
  if (!said(texts, name)) throw invalid(`model 只能填${offered.length ? `${choices(offered)}，或` : ""}用户在本轮原话里点名的完整模型名。${offered.length ? "" : "用户没有点名时省略。"}`);
  // "让 Codex 做" names the agent and leaves the model to it.
  const agent = AGENTS.find(({ name, aliases }) => [name, ...aliases].some(label => tokens(label).join() === wanted.join()));
  if (agent) {
    const own = catalog.filter(entry => entry.provider === agent.id);
    const { provider, id } = listed.find(entry => entry.model.provider === agent.id && own.some(model => model.id === entry.model.id))?.model
      ?? own.find(entry => entry.isDefault) ?? own[0] ?? {};
    if (!id) throw invalid(`${agent.name} 当前不可用，请告诉用户先在本机安装并登录 ${agent.name}。`);
    return { provider, id };
  }
  // Other agents offer many of the same models under their own ids. One that is not on the user's
  // list counts only when nothing else has the name.
  const near = catalog.filter(entry => !entry.external || listed.some(used => key(used.model) === key(entry)));
  const found = matching(near, wanted).length ? matching(near, wanted) : matching(catalog, wanted);
  if (new Set(found.map(entry => entry.id)).size !== 1) {
    const options = (found.length ? found : catalog.filter(entry => tokens(`${entry.id} ${entry.name ?? ""}`).includes(wanted[0])))
      .map(entry => entry.name || entry.id);
    throw invalid(`${found.length ? "有多个模型符合" : "没有找到模型"}「${name}」，请向用户确认。${options.length ? `可选：${[...new Set(options)].slice(0, 8).join("、")}。` : ""}`);
  }
  const { provider, id } = found.find(entry => entry.provider === preferredProvider) ?? found[0];
  return { provider, id };
}
