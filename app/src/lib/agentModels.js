// Model and thinking level for each dispatcher role (docs/dispatcher.md):
// the hub, project leads and worker agents. An empty value follows the model
// of the session on screen, which is what the app did before these settings.
// Projects can override the lead's and the workers' model.
import { reactive, watch } from "vue";

const storageKey = "pi.desktop.agentModels";
export const roles = [["hub", "中控"], ["lead", "项目主控"], ["worker", "执行 agent"]];
export const thinkingLabels = { off: "关闭", minimal: "最低", low: "低", medium: "中", high: "高", xhigh: "极高", max: "最大" };
const allLevels = Object.keys(thinkingLabels);

const blank = () => ({ model: "", thinking: "" });
export const agentModels = reactive({ hub: blank(), lead: blank(), worker: blank(), fallback: "", projects: {} });

try {
  const saved = JSON.parse(localStorage.getItem(storageKey));
  if (typeof saved?.fallback === "string") agentModels.fallback = saved.fallback;
  for (const [role] of roles) {
    const r = saved?.[role];
    if (r && typeof r === "object") agentModels[role] = { model: String(r.model || ""), thinking: allLevels.includes(r.thinking) ? r.thinking : "" };
  }
  if (saved?.projects && typeof saved.projects === "object") {
    for (const [path, p] of Object.entries(saved.projects)) {
      const lead = String(p?.lead || ""), worker = String(p?.worker || "");
      if (lead || worker) agentModels.projects[path] = { lead, worker };
    }
  }
} catch {}

watch(agentModels, () => {
  // Drop empty project overrides so the stored object stays small.
  for (const [path, p] of Object.entries(agentModels.projects)) if (!p.lead && !p.worker) delete agentModels.projects[path];
  try { localStorage.setItem(storageKey, JSON.stringify(agentModels)); } catch {}
}, { deep: true, flush: "sync" });

export const modelKey = m => (m ? `${m.provider}/${m.id}` : "");

/** The configured model key ("" = follow the current session) and thinking level for a role. */
export function agentSetting(role, projectPath = "") {
  const base = agentModels[role] || blank();
  const override = role !== "hub" && projectPath ? agentModels.projects[projectPath]?.[role] : "";
  return { model: override || base.model, thinking: base.thinking, overridden: !!override };
}

export function setProjectModel(path, role, key) {
  const p = agentModels.projects[path] || { lead: "", worker: "" };
  agentModels.projects[path] = { ...p, [role]: key };
}

/** Thinking levels a model accepts, from its catalog entry. */
export function levelsFor(model) {
  if (!model) return allLevels;
  if (!model.reasoning) return ["off"];
  const map = model.thinkingLevelMap || {};
  return allLevels.filter(l => map[l] !== null && (!["xhigh", "max"].includes(l) || l in map));
}
