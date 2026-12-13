import { readOnly as windowsReadOnly } from "./windows-scope.js";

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

