import { browserApproval, browserTool } from "./browser.js";
// Approval modes for Filo Agent.app. pi itself runs every tool call without asking
// (docs/security.md); these modes gate calls through the tool_call hook, the
// same mechanism as pi's permission-gate and plan-mode example extensions.
//
//   plan  – read only: edit/write are disabled, bash only runs read-only commands
//   ask   – file changes and non-read-only commands wait for approval
//   edits – file changes run; non-read-only commands wait for approval
//   full  – pi's default: everything runs without asking
//
// In ask and edits modes, changes outside the project and moves or deletions of
// project folders also require scope approval (scope.js).
import { cuaTool } from "./computer-use.js";
import { checkScope, loadRoots, shortPath } from "./scope.js";

import { readOnly as windowsReadOnly } from "./windows-scope.js";

export const MODES = ["plan", "ask", "edits", "full"];
const STATUS = "pi.desktop.approval";
const FILE_TOOLS = new Set(["edit", "write"]);
const READ_TOOLS = new Set(["read", "grep", "find", "ls"]);
export const ALLOW = "允许", ALWAYS = "本会话内都允许", DENY = "拒绝";

// From pi's plan-mode example: commands that only inspect the system.
const DESTRUCTIVE = [
  /\brm\b/i, /\brmdir\b/i, /\bmv\b/i, /\bcp\b/i, /\bmkdir\b/i, /\btouch\b/i, /\bchmod\b/i, /\bchown\b/i, /\bchgrp\b/i,
  /\bln\b/i, /\btee\b/i, /\btruncate\b/i, /\bdd\b/i, /\bshred\b/i, /(^|[^<])>(?!>)/, />>/,
  /\b(npm|yarn|pnpm|bun)\s+(install|uninstall|update|ci|link|publish|add|remove|run|exec|x)\b/i, /\bnpx\b/i,
  /\bpip3?\s+(install|uninstall)/i, /\bbrew\s+(install|uninstall|upgrade)/i,
  /\bgit\s+(add|commit|push|pull|merge|rebase|reset|checkout|switch|restore|clean|branch\s+-[dD]|stash|cherry-pick|revert|tag|init|clone)/i,
  /\bsudo\b/i, /\bsu\b/i, /\b(kill|pkill|killall|reboot|shutdown)\b/i, /\bsed\s+-i/i, /\b(vim?|nano|emacs|code|subl|open)\b/i,
  /\bcurl\b.*\s-(o|O)\b/i, /\bwget\b/i, /\s-delete\b/, /\s-exec(dir)?\b/, /\s-ok\b/,
];
const SAFE = [
  /^\s*(cat|head|tail|less|more|grep|rg|egrep|fgrep|find|fd|ls|pwd|echo|printf|wc|sort|uniq|diff|file|stat|du|df|tree|which|whereis|type|env|printenv|uname|whoami|id|date|cal|uptime|ps|jq|sed|awk|cut|tr|basename|dirname|realpath|readlink|md5|shasum|sha256sum|cmp)\b/,
  /^\s*git\s+(status|log|diff|show|branch|remote|config\s+--get|ls-files|blame|rev-parse|describe)\b/i,
  /^\s*(node|python3?|ruby|go|cargo|rustc|bun|npm|pnpm|yarn)\s+(-v|--version)\b/i,
  /^\s*npm\s+(ls|list|view|outdated)\b/i,
];
export function isReadOnlyCommand(command) {
  if (process.platform === "win32") return windowsReadOnly(command);
  const parts = String(command || "").split(/&&|\|\||;|\||\n/).map(s => s.trim()).filter(Boolean);
  return parts.length > 0 && !DESTRUCTIVE.some(p => p.test(command)) && parts.every(part => SAFE.some(p => p.test(part)));
}

const BROWSER_READ = new Set(["tabs","open","snapshot","screenshot","scroll","wait","console","network","viewport","close"]);

/** Decide what a tool call needs in a mode: "run", "ask" or "block". */
export function decide(mode, toolName, input, readOnlyTool) {
  if (browserTool(toolName)) return mode === "full" || BROWSER_READ.has(toolName.split("__").at(-1)) ? "run" : mode === "plan" ? "block" : "ask";
  if (cuaTool(toolName)) return mode === "full" ? "run" : mode === "plan" ? "block" : "ask";
  if (mode === "full" || READ_TOOLS.has(toolName) || readOnlyTool) return "run";
  if (toolName === "bash") {
    if (isReadOnlyCommand(input?.command)) return "run";
    return mode === "plan" ? "block" : "ask";
  }
  if (FILE_TOOLS.has(toolName)) return mode === "plan" ? "block" : mode === "edits" ? "run" : "ask";
  return mode === "plan" ? "block" : "ask";
}

const kindOf = toolName => toolName === "bash" ? "bash" : FILE_TOOLS.has(toolName) ? "files" : `tool:${toolName}`;

export function installApproval(pi) {
  let mode = "full";
  let allowed = new Set(); // kinds approved for the rest of the session
  let granted = []; // folders outside the project approved for the rest of the session
  let toolsBeforePlan;

  function applyTools() {
    const active = pi.getActiveTools();
    if (mode === "plan") {
      toolsBeforePlan ??= active;
      pi.setActiveTools(active.filter(name => !FILE_TOOLS.has(name)));
    } else if (toolsBeforePlan) {
      pi.setActiveTools([...new Set([...toolsBeforePlan, ...active])]);
      toolsBeforePlan = undefined;
    }
  }

  pi.registerCommand("pi-desktop-approval", {
    description: "设置桌面端的批准模式",
    async handler(args, ctx) {
      const next = String(args || "").trim();
      if (!MODES.includes(next)) throw new Error(`未知的批准模式：${next}`);
      if (next !== mode) allowed = new Set();
      mode = next;
      applyTools();
      ctx.ui.setStatus(STATUS, mode);
    },
  });

  pi.on("session_start", async (_event, ctx) => {
    allowed = new Set();
    granted = [];
    toolsBeforePlan = undefined;
    applyTools();
    ctx.ui.setStatus(STATUS, mode);
  });

  pi.on("before_agent_start", async event => {
    if (mode === "full") return;
    if (process.platform === "win32" && event.systemPromptOptions?.sections) {
      event.systemPromptOptions.sections["windows-file-inspection"] =
        "For file inspection on Windows, prefer the available read and search tools. For matches in long single-line files, rg -o can print just the matching text and nearby characters. Keep inspection separate from commands that modify files.";
    }
    if (mode !== "plan" || event.messageType !== "user") return;
    return {
      message: {
        customType: "pi-desktop-plan-mode",
        display: false,
        content: "[只读规划模式] 当前为只读模式：edit 和 write 工具不可用，bash 只能运行只读命令。请先阅读和分析，给出编号的实施计划，不要尝试修改文件。",
      },
    };
  });

  async function askScope(found, event, ctx) {
    if (!ctx.hasUI) return { block: true, reason: "需要用户批准，但当前没有可用的界面。" };
    const input = event.input || {};
    const grant = found.scope === "outside" && found.grants.length
      ? found.grants.length === 1 ? `本会话内允许修改 ${shortPath(found.grants[0])}` : "本会话内允许修改这些位置"
      : null;
    const options = grant ? [ALLOW, grant, DENY] : [ALLOW, DENY];
    const request = JSON.stringify({
      piDesktopApproval: 1, tool: event.toolName, kind: kindOf(event.toolName), scope: found.scope,
      targets: found.targets.map(shortPath),
      command: typeof input.command === "string" ? input.command : undefined,
      path: typeof input.path === "string" ? input.path : undefined,
      edits: Array.isArray(input.edits) ? input.edits.length : undefined,
    });
    const choice = await ctx.ui.select(request, options, { signal: ctx.signal });
    if (grant && choice === grant) { granted.push(...found.grants); return; }
    if (choice === ALLOW) return;
    if (found.scope === "unresolved") return { block: true, reason: "此命令的修改范围无法确认，用户已拒绝。" };
    return { block: true, reason: found.scope === "root"
      ? "用户没有批准删除或移动项目目录。不要再尝试，询问用户如何继续。"
      : "用户拒绝了在本项目以外修改。只修改本项目内的文件，或询问用户如何继续。" };
  }

  pi.on("tool_call", async (event, ctx) => {
    if (mode === "full") return; // Leave this call to pi, including operations outside the project.
    const meta = pi.getAllTools().find(t => t.name === event.toolName);
    const guarded = process.platform === "win32" && ["bash", "powershell", "write", "edit"].includes(event.toolName);
    const readOnlyTool = !guarded && meta?.annotations?.readOnlyHint === true;
    const verdict = decide(mode, event.toolName, event.input, readOnlyTool);
    if (verdict === "block") {
      return { block: true, reason: `只读规划模式下不能执行此操作（${event.toolName}）。请先给出计划，等用户切换模式后再修改。` };
    }
    if (!readOnlyTool && !READ_TOOLS.has(event.toolName)) {
      const cwd = ctx.cwd || process.cwd();
      const found = checkScope(event.toolName, event.input, { cwd, roots: loadRoots(cwd), granted, readOnlyCommand: isReadOnlyCommand });
      if (found) return askScope(found, event, ctx);
    }
    if (verdict === "run") return;
    const kind = kindOf(event.toolName);
    if (allowed.has(kind)) return;
    if (!ctx.hasUI) return { block: true, reason: "需要用户批准，但当前没有可用的界面。" };
    const input = event.input || {};
    const request = JSON.stringify({
      piDesktopApproval: 1, tool: event.toolName, kind, browser: browserApproval(pi,event.toolName,input),
      command: typeof input.command === "string" ? input.command : undefined,
      path: typeof input.path === "string" ? input.path : undefined,
      edits: Array.isArray(input.edits) ? input.edits.length : undefined,
    });
    if (cuaTool(event.toolName)) {
      const detail = [event.toolName.split("__").pop(), input.app, input.key || input.direction].filter(Boolean).join(" · ");
      const desktopRequest = JSON.stringify({ piDesktopApproval: 1, kind: "desktop", tool: event.toolName, command: detail });
      const choice = await ctx.ui.select(desktopRequest, [ALLOW, DENY], { signal: ctx.signal });
      return choice === ALLOW ? undefined : { block: true, reason: "用户已拒绝本次桌面操作。" };
    }
    const choice = await ctx.ui.select(request, [ALLOW, ALWAYS, DENY], { signal: ctx.signal });
    if (choice === ALWAYS) { allowed.add(kind); return; }
    if (choice === ALLOW) return;
    return { block: true, reason: "用户拒绝了这次操作。请换一种方式，或询问用户如何继续。" };
  });
}
