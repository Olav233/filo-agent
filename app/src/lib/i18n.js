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
export function tr(source, ...values) {
  if (windows && Object.hasOwn(windowsStrings, source)) source = windowsStrings[source];
  const translated = locale.value === "en" ? (Object.hasOwn(english, source) ? english[source] : source) : source;
  const text = source === '设置 (⌘,)' || source === 'Enter 换行，⌘ Enter 发送。' ? shortcut(translated) : translated;
  return values.length ? text.replace(/\{(\d+)\}/g, (_, i) => String(values[i])) : text;
}

// Approval replies must still send the exact option supplied by the extension.
export function grantLabel(option) {
  const prefix = "本会话内允许修改 ";
  return option?.startsWith(prefix) ? tr("本会话内允许修改 {0}", option.slice(prefix.length)) : tr(option);
}
