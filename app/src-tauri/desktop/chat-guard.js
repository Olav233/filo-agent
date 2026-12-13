// Chat mode starts pi with --no-tools. Other extensions can still turn tools
// back on with pi.setActiveTools, so in chat mode this guard keeps the tool
// list to what chat may use and refuses every other tool call that reaches
// execution anyway. With web search on (web-search.js), that is its two tools.
import { WEB_SEARCH, WEB_TOOLS, installWebSearch } from "./web-search.js";

export const CHAT_MODE = process.env.PI_DESKTOP_MODE === "chat";
const REASON = "对话模式没有工具权限，不能读取、修改文件或执行命令。";

export function installChatGuard(pi) {
  const allowed = WEB_SEARCH ? WEB_TOOLS : [];
  if (WEB_SEARCH) installWebSearch(pi);
  const keep = () => {
    const active = pi.getActiveTools();
    if (active.length !== allowed.length || !allowed.every(t => active.includes(t))) pi.setActiveTools(allowed);
  };
  pi.on("session_start", keep);
  pi.on("before_agent_start", keep);
  pi.on("tool_call", event => allowed.includes(event.toolName) ? undefined : { block: true, reason: REASON });
}
