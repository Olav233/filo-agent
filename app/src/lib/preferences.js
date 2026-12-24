import { invoke, isTauri } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { shortcut, windows } from "./platform.js";
import { locale, systemLocale } from "./i18n.js";
import { reactive, watch } from "vue";

import { MAX_TASK_WORKERS } from "./workerLimits.js";

export const choices = {
  language: [["system", "跟随系统"], ["zh-CN", "简体中文"], ["en", "English"]],
  workerLimit: Array.from({ length: MAX_TASK_WORKERS }, (_, i) => [i + 1, String(i + 1)]),
  theme: [["system", "跟随系统"], ["light", "浅色"], ["dark", "深色"]],
  textSize: [["small", "小"], ["normal", "标准"], ["large", "大"]],
  codeSize: [["small", "小"], ["normal", "标准"], ["large", "大"]],
  transcript: [["compact", "简略"], ["standard", "标准"], ["thinking", "展开思考"], ["detailed", "展开全部"]],
  steps: [["fold", "完成后收起"], ["open", "始终展开"]],
  earlyLimit: [["engine", "自动"], ["70", "70%"], ["80", "80%"], ["90", "90%"]],
  sendKey: [["enter", "Enter"], ["command", shortcut("⌘ Enter")]],
  notify: [["on", "开启"], ["off", "关闭"]],
  approval: [["plan", "只读规划"], ["ask", "每步批准"], ["edits", "自动改文件"], ["full", "完全访问"]],
  hubDispatch: [["auto", "自动派发"], ["confirm", "每次确认"]],
};
const defaults = { language: "system", hubDispatch: "auto", workerLimit: MAX_TASK_WORKERS, theme: "system", textSize: "normal", codeSize: "normal", sendKey: "enter", transcript: "standard", steps: "fold", earlyLimit: "engine", notify: "on", approval: "full", chatGptPlanConfirmed: false };
const storageKey = "pi.desktop.preferences";
let saved;
try { saved = JSON.parse(localStorage.getItem(storageKey)); } catch {}
export const preferences = reactive({ ...defaults });
if (saved?.chatGptPlanConfirmed === true) preferences.chatGptPlanConfirmed = true;
for (const [key, options] of Object.entries(choices)) {
  if (options.some(([value]) => value === saved?.[key])) preferences[key] = saved[key];
}

const systemDark = window.matchMedia("(prefers-color-scheme: dark)");
const nativeCaption = windows && isTauri() && ["main", "preview"].includes(getCurrentWindow().label);
const forcedColors = nativeCaption && window.matchMedia("(forced-colors: active)");
function syncCaption() {
  const style = getComputedStyle(document.documentElement);
  const color = name => forcedColors.matches ? null : style.getPropertyValue(name).trim();
  invoke("set_caption_colors", { background: color("--bg-side"), foreground: color("--fg") })
    .catch(error => console.warn("Could not update the title bar colors", error));
}
if (nativeCaption) forcedColors.addEventListener("change", syncCaption);
function applyAppearance() {
  locale.value = preferences.language === "system" ? systemLocale() : preferences.language;
  document.documentElement.lang = locale.value;
  const theme = preferences.theme === "system" ? (systemDark.matches ? "dark" : "light") : preferences.theme;
  if (document.documentElement.dataset.theme !== theme) {
    document.documentElement.dataset.theme = theme;
    if (nativeCaption) syncCaption();
  }
  document.documentElement.dataset.textSize = preferences.textSize;
  document.documentElement.dataset.codeSize = preferences.codeSize;
}
systemDark.addEventListener("change", applyAppearance);
window.addEventListener("languagechange", applyAppearance);
let applyingStoredPreferences = false;
watch(preferences, () => {
  applyAppearance();
  if (applyingStoredPreferences) return;
  try { localStorage.setItem(storageKey, JSON.stringify(preferences)); } catch {}
}, { flush: "sync" });
applyAppearance();

// After the line above, so the host hears the language in use only.
if (isTauri() && getCurrentWindow().label === "preview") {
  watch([locale, () => preferences.notify], ([language, notify]) => {
    invoke("preview_set_language", { language, notifications:notify === "on" })
      .catch(error => console.warn("Could not sync native preferences", error));
  }, { immediate: true });
}

// A separate window monitor shares the interface language with the main window.
window.addEventListener("storage", event => {
  if (event.key !== storageKey) return;
  try {
    const next = JSON.parse(event.newValue) || {};
    applyingStoredPreferences = true;
    for (const [key, options] of Object.entries(choices)) {
      preferences[key] = options.some(([id]) => id === next[key]) ? next[key] : defaults[key];
    }
    preferences.chatGptPlanConfirmed = next.chatGptPlanConfirmed === true;
  } catch {} finally { applyingStoredPreferences = false; }
});
