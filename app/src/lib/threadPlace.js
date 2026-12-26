// Where a conversation belongs and when it was last used, in words.
import { locale, tr } from "./i18n.js";

/** Conversations without a project of their own. Older ones are chats, new ones are hubs. */
export const isConversation = thread => ["hub", "chat"].includes(thread?.role || "chat");
export const folderName = path => path ? path.split(/[/\\]/).filter(Boolean).pop() || "/" : tr('中控');
/** Only a session that works in a project has a place worth naming. */
export const placeName = thread => isConversation(thread) ? "" : folderName(thread.cwd || "");
export function ago(ms) {
  const s = (Date.now() - ms) / 1000;
  if (s < 60) return tr('刚刚');
  if (s < 3600) return tr('{0} 分钟前', Math.floor(s / 60));
  if (s < 86400) return tr('{0} 小时前', Math.floor(s / 3600));
  if (s < 86400 * 7) return tr('{0} 天前', Math.floor(s / 86400));
  return new Date(ms).toLocaleDateString(locale.value, { month: "short", day: "numeric" });
}
