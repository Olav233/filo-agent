// Which catalog models the pickers offer. Hidden models are kept for this window's profile.
import { shallowRef } from "vue";
import { tr } from "./i18n.js";
import { coreToast } from "./coreDesktop.js";

const storageKey = "pi.desktop.hiddenModels"; // kept from earlier versions, so choices carry over
function savedHidden() {
  try {
    const keys = JSON.parse(localStorage.getItem(storageKey));
    return Array.isArray(keys) ? keys.filter(key => typeof key === "string") : [];
  } catch { return []; }
}
const hiddenModels = shallowRef(new Set(savedHidden()));
const visibilityId = model => JSON.stringify([model.provider, model.id]);
export const isModelVisible = model => !hiddenModels.value.has(visibilityId(model));

export function groupModels(models) {
  const groups = new Map();
  for (const model of models) {
    if (!groups.has(model.provider)) groups.set(model.provider, []);
    groups.get(model.provider).push(model);
  }
  return groups;
}

export function setModelsVisible(models, visible) {
  const next = new Set(hiddenModels.value);
  for (const model of models) {
    const key = visibilityId(model);
    if (visible) next.delete(key);
    else next.add(key);
  }
  try {
    localStorage.setItem(storageKey, JSON.stringify([...next]));
    hiddenModels.value = next;
  } catch { coreToast(tr('无法保存模型显示设置。'), "error"); }
}
