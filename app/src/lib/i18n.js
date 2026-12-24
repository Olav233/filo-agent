// Translate interface strings only. Inserted values (project names, paths and user text) stay verbatim.
import { ref } from "vue";
import english from "./en.json" with { type: "json" };

import { windows, shortcut } from "./platform.js";

const windowsStrings = {
  "在 Finder 中显示": "在资源管理器中显示",
  "在 Finder 中显示 ": "在资源管理器中显示 ",
  "已删除 {0} 项，会话记录已移到废纸篓": "已删除 {0} 项，会话记录已移到回收站",
  "已删除，会话记录已移到废纸篓": "已删除，会话记录已移到回收站",
  "会话已移到废纸篓": "会话已移到回收站",
};

export const locale = ref("zh-CN");
/** The interface language for what the system prefers: the first one there is, else English. */
export const systemLocale = (languages = globalThis.navigator?.languages ?? []) =>
  languages.map(language => /^zh\b/i.test(language) ? "zh-CN" : /^en\b/i.test(language) ? "en" : null).find(Boolean) ?? "en";
export function tr(source, ...values) {
  if (windows && Object.hasOwn(windowsStrings, source)) source = windowsStrings[source];
  const translated = locale.value === "en" ? (Object.hasOwn(english, source) ? english[source] : source) : source;
  const text = source === '设置 (⌘,)' || source === 'Enter 换行，⌘ Enter 发送。' ? shortcut(translated) : translated;
  return values.length ? text.replace(/\{(\d+)\}/g, (_, i) => String(values[i])) : text;
}

/** The unit after a number: "2 workers", "1 worker". */
export const unit = (source, count) => locale.value === "en" && count === 1 ? tr(source).replace(/s$/, "") : tr(source);

/** The core names the threads it starts (core/dispatch.js). Only its prefix is interface text. */
export function threadName(name) {
  const [, prefix, rest] = /^(需求|执行) · ([\s\S]+)$/.exec(name ?? "") ?? [];
  return prefix ? tr(prefix + " · {0}", rest) : name;
}

// Approval replies must still send the exact option supplied by the extension.
export function grantLabel(option) {
  const prefix = "本会话内允许修改 ";
  return option?.startsWith(prefix) ? tr("本会话内允许修改 {0}", option.slice(prefix.length)) : tr(option);
}
