import { installBrowser } from "./browser.js";
// Commands used by Filo Agent.app; registered only in its bundled RPC process.
import { installFileChanges } from "./file-changes.js";
import { installQuota } from "./quota.js";
import { installProviders } from "./providers.js";
import { installComputerUse } from "./computer-use.js";
import { installApproval } from "./approval.js";
import { CHAT_MODE, installChatGuard } from "./chat-guard.js";
import { HUB_MODE, installHub } from "./hub.js";
import { ROLE, installLead } from "./lead.js";
import { installProjectMap } from "./project-map.js";
import { installFileLocks } from "./file-locks.js";

export default function (pi) {
  const refreshQuota = installQuota(pi);
  installProviders(pi, refreshQuota);
  pi.registerCommand("pi-desktop-refresh-quota", {
    description:"重新查询当前模型的额度",
    async handler(_,ctx) { await refreshQuota(ctx,true); },
  });
  if (CHAT_MODE) installChatGuard(pi);
  else if (HUB_MODE) installHub(pi);
  else {
    installApproval(pi);
    // Right after the approval gate (file-locks.js says why).
    if (ROLE === "lead" || ROLE === "worker") installFileLocks(pi);
    installBrowser(pi);
    installFileChanges(pi);
    if (ROLE === "lead") installLead(pi);
    // Project sessions read the project map; only a lead may update it (project-map.js).
    installProjectMap(pi, ROLE || "session");
    if (ROLE !== "worker" && process.env.FILO_CUA_DRIVER && process.env.FILO_CUA_SETTING) {
      installComputerUse(pi, process.env.FILO_CUA_DRIVER, process.env.FILO_CUA_SETTING, process.env.FILO_CUA_HOST);
    }
  }
  pi.registerCommand("pi-desktop-context-window", {
    description: "应用桌面端设置的上下文长度",
    async handler(args, ctx) {
      const { provider, id, tokens } = JSON.parse(args);
      const active = ctx.model;
      if (!active || active.provider !== provider || active.id !== id || active.api === "pi-virtual") {
        throw new Error("当前模型已改变，请重新设置上下文长度。");
      }
      const base = ctx.modelRegistry.find(provider, id);
      if (!base || !Number.isSafeInteger(tokens) || tokens < 1 || tokens > base.contextWindow) {
        throw new Error("上下文长度超出模型范围。");
      }
      const thinking = ctx.thinkingLevel;
      if (!await pi.setModel({ ...active, contextWindow: tokens, maxTokens: Math.min(base.maxTokens, tokens) })) {
        throw new Error("pi 未能更新当前模型。");
      }
      if (pi.getThinkingLevel() !== thinking) pi.setThinkingLevel(thinking);
    },
  });

  pi.registerCommand("pi-desktop-fork-answer", {
    description: "从指定回答创建分支会话",
    async handler(args, ctx) {
      const { sessionId, index, timestamp, responseId } = JSON.parse(args);
      const manager = ctx.sessionManager;
      if (sessionId !== manager.getSessionId()) throw new Error("当前会话已切换，请重新选择回答。");
      // get_messages and the UI include projected messages (after compaction or context edits).
      // Resolve their assistant ordinal against that same projection, not the raw JSONL order.
      const transcript = manager.buildSessionProjection().entries.flatMap(({ messages, sourceEntry }) =>
        messages.map(message => ({ message, entryId: sourceEntry.id })));
      const target = transcript.filter(item => item.message.role === "assistant")[index];
      if (!target || target.message.timestamp !== timestamp || target.message.responseId !== responseId) {
        throw new Error("会话记录已更新，请重新选择回答。");
      }
      let end = target.entryId;
      const blocks = Array.isArray(target.message.content) ? target.message.content : [];
      const calls = new Set(blocks.filter(b => b?.type === "toolCall").map(b => b.id));
      // Providers require a result for every tool call before accepting the next user prompt.
      for (let i = transcript.indexOf(target) + 1; calls.size && i < transcript.length; i++) {
        const { message, entryId } = transcript[i];
        if (message.role === "user" || message.role === "assistant") break;
        if (message.role === "toolResult" && calls.delete(message.toolCallId)) end = entryId;
      }
      if (calls.size) throw new Error("这条回答的工具结果不完整，请从其他回答创建分支。");
      const result = await ctx.fork(end, { position: "at" });
      if (result.cancelled) ctx.ui.notify("已取消创建分支。", "info");
    },
  });
}
