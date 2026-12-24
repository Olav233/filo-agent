// A worker run by another agent's CLI is shown the way a terminal shows it, so that it is plain who
// is at work. There is one look for all of them. Only the mark above the first line differs: its
// word and its colour (lib/wordmark.js draws it). An agent without one just has its name.
const MARKS = {
  "codex-cli": ["CODEX", "#6e7681"], "claude-cli": ["CLAUDE", "#d97757"], "opencode-cli": ["OPENCODE", "#8a8078"], "pi-cli": ["PI", "#3f8f8a"],
  "omp-cli": ["OMP", "#c2549d"], "qwen-cli": ["QWEN", "#7a5bc4"], "kimi-cli": ["KIMI", "#3b82f6"], "minimax-cli": ["MINIMAX", "#e5484d"],
  "qodercn-cli": ["QODER CN", "#2ea56b"], "qoder-cli": ["QODER", "#2ea56b"], "codebuddy-cli": ["WORKBUDDY", "#4f6ef7"],
};
export function cliMark(agent) {
  const [word, color] = MARKS[agent?.id] ?? [];
  return word ? { word, color } : null;
}

/** What a shell was asked to run: `/bin/zsh -lc "git status"` → `git status`. For reading only; the
 *  permission rules judge the line as it was sent. Whatever cannot be read exactly stays as it is. */
export function plainCommand(line = "") {
  const found = /^(cd (?:'[^']*'|\S+) && )?\S*\b(?:zsh|bash|sh) -l?c ([\s\S]+)$/.exec(line);
  if (!found) return line;
  let rest = found[2], text = "";
  while (rest) {
    const part = /^'([^']*)'/.exec(rest) ?? /^"((?:[^"\\$`]|\\[\s\S])*)"/.exec(rest) ?? /^((?:[^\s'"\\$`;&|<>()*?#~]|\\[\s\S])+)/.exec(rest);
    if (!part) return line;
    text += rest[0] === "'" ? part[1] : rest[0] === '"' ? part[1].replace(/\\([$`"\\])/g, "$1").replace(/\\\n/g, "") : part[1].replace(/\\([\s\S])/g, "$1");
    rest = rest.slice(part[0].length);
  }
  return (found[1] ?? "") + text;
}

// Under way, done, and never begun.
const SEARCH = ["Searching", "Searched", "Search"];
const VERBS = { bash: ["Running", "Ran", "Run"], edit: ["Editing", "Edited", "Edit"], write: ["Adding", "Added", "Add"], read: ["Reading", "Read", "Read"], ls: ["Listing", "Listed", "List"],
  grep: SEARCH, find: SEARCH, glob: SEARCH, powershell: ["Running", "Ran", "Run"], web_search: SEARCH.map(verb => verb + " the web"), web_fetch: ["Fetching", "Fetched", "Fetch"] };
const TENSE = { running: 0, skipped: 2 };

/** The line a step gets: what is being or was done, and to what. Paths inside `cwd` are shortened. */
export function cliStep({ name, arguments: input }, status, cwd = "") {
  const a = input && typeof input === "object" ? input : {}, mcp = /^mcp__(.+?)__(.+)$/.exec(name);
  const path = typeof a.path === "string" ? cwd && a.path.startsWith(cwd.replace(/[/\\]$/, "") + "/") ? a.path.slice(cwd.replace(/[/\\]$/, "").length + 1) : a.path : "";
  const what = name === "bash" ? plainCommand(String(a.command ?? "")) : mcp ? `${mcp[1]}.${mcp[2]}(${Object.keys(a).length ? JSON.stringify(a) : ""})`
    : [a.pattern, a.query, a.url, path].filter(value => typeof value === "string" && value).join(" ");
  return { verb: (VERBS[name] ?? ["Calling", "Called", "Call"])[TENSE[status] ?? 1], what: what || (VERBS[name] ? "" : name) };
}
