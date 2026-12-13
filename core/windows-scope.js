// Git Bash and native file tools use different spellings for the same path.
// Only infer scope when the spelling and shell operation are unambiguous.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

function resolveTarget(cwd, raw) {
  if (/^~[^/\\]/.test(raw) || /[\[\]]/.test(raw) || /[^/\\.][^/\\]*[/\\](?:\.\.[/\\]|\.\.$)/.test(raw)) throw Error("ambiguous path");
  // pi only expands POSIX drive aliases written entirely with forward slashes.
  if (/^[/\\](?![/\\])/.test(raw) && raw.includes("\\")) throw Error("ambiguous drive path");
  let p = raw.replaceAll("\\", "/");
  if (p === "~" || p.startsWith("~/")) p = os.homedir().replaceAll("\\", "/") + p.slice(1);
  p = p.replace(/^\/(?:mnt\/|cygdrive\/)?([a-z])(?:\/|$)/i, (_, d) => d + ":/");
  if (!p || /^\/\/[?.]\//.test(p) || /^[a-z]:(?!\/)/i.test(p) ||
      /^\/(?!\/)/.test(p) || /[:*?"<>|\x00-\x1f]/.test(p.replace(/^[a-z]:/i, "")) ||
      p.split("/").some(s => s !== "." && s !== ".." && (/[ .]$/.test(s) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(s)))) {
    throw Error("ambiguous path");
  }
  // Don't probe an unrelated network share merely to display an approval.
  if (p.startsWith("//") && path.parse(p).root.toLowerCase() !== path.parse(cwd).root.toLowerCase().replaceAll("\\", "/")) {
    throw Error("external share");
  }
  return canonical(path.resolve(cwd, p));
}

export function canonical(absolute) {
  const tail = [];
  let head = absolute;
  for (;;) {
    try { fs.lstatSync(head); break; }
    catch (e) {
      const parent = path.dirname(head);
      if (e.code !== "ENOENT" || parent === head) throw e;
      tail.unshift(path.basename(head));
      head = parent;
    }
  }
  // Existing but inaccessible or dangling reparse points require confirmation.
  return path.join(fs.realpathSync.native(head), ...tail);
}

const inside = (p, dir) => p === dir || p.startsWith(dir.endsWith("\\") ? dir : dir + "\\");
const unknown = target => ({ scope: "unresolved", targets: [String(target || "?")] });

function httpRead(args) {
  let url;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (/^-[qfsSLI]+$/.test(arg) || ["--silent", "--show-error", "--fail", "--location", "--head"].includes(arg)) continue;
    if (arg === "--max-time" || arg === "--connect-timeout") {
      if (!/^\d+(?:\.\d+)?$/.test(args[++i] ?? "")) return false;
      continue;
    }
    if (url || !/^https?:\/\/[^/\s]+(?:[/?#][^\s]*)?$/i.test(arg)) return false;
    url = arg;
  }
  return !!url;
}

// Recognize a literal UTF-8 file read followed only by printing text or match
// excerpts. Validate the entire JS argument; never execute it to classify it.
function printsFileText(script) {
  const read = /^\s*const\s+(\w+)\s*=\s*require\(\s*(['"])(?:node:)?fs\2\s*\)\.readFileSync\(\s*(?:process\.env\.TEMP\s*\+\s*)?(['"])[^'"\\\r\n]+\3\s*,\s*(['"])utf-?8\4\s*\)\s*;\s*/.exec(script);
  if (!read) return false;
  const rest = script.slice(read[0].length);
  const print = /^console\.log\(\s*(\w+)(?:\.slice\(\s*\d+\s*,\s*\d+\s*\))?\s*\)\s*;?\s*$/.exec(rest);
  if (print) return print[1] === read[1];

  // for (const m of [...text.matchAll(/term/gi)].slice(0, limit))
  //   console.log(text.slice(m.index - before, m.index + after));
  const loop = /^for\s*\(\s*const\s+(\w+)\s+of\s+\[\s*\.\.\.(\w+)\.matchAll\(\s*\/[\p{L}\p{N} _|.-]+\/[gimu]+\s*\)\s*\]\.slice\(\s*0\s*,\s*\d+\s*\)\s*\)\s*/u.exec(rest);
  if (!loop || loop[2] !== read[1]) return false;
  let body = rest.slice(loop[0].length).trim();
  if (body.startsWith("{") && body.endsWith("}")) body = body.slice(1, -1).trim();
  const excerpt = /^console\.log\(\s*(\w+)\.slice\(\s*(\w+)\.index\s*-\s*\d+\s*,\s*(\w+)\.index\s*\+\s*\d+\s*\)\s*\)\s*;?$/.exec(body);
  return !!excerpt && excerpt[1] === read[1] && excerpt[2] === loop[1] && excerpt[3] === loop[1];
}

const queryFlags = {
  ls: /^-[alhAd1tSr]+$/, cat: /^-[bEnsTtv]+$/, wc: /^-[clmwL]+$/,
  grep: /^-[RrniEFHhlwxcov]+$/, sort: /^-[unrfbV]+$/,
};

function gitRead(args) {
  if (args[0] === "-C" && args[1]) args = args.slice(2);
  const [verb, ...rest] = args;
  switch (verb) {
    case "status":
      return rest.every(a => !a.startsWith("-") || /^-[sb]+$/.test(a) || ["--short", "--branch", "--porcelain", "--"].includes(a));
    case "diff":
      return rest.length === 1 && rest[0] === "--check";
    case "ls-files":
    case "ls-tree":
    case "rev-parse":
      return rest.every(a => !a.startsWith("-") || ["--", "--name-only", "--short", "--show-toplevel", "--is-inside-work-tree"].includes(a));
    case "remote":
      return rest.length === 0 || rest.length === 1 && rest[0] === "-v" ||
        rest.length === 2 && rest[0] === "get-url" && !rest[1].startsWith("-");
    default: return false;
  }
}

function readOnlyWords([program, ...args]) {
  if (program === "curl") return httpRead(args);
  if (program === "node" && args.length === 2 && ["-e", "--eval"].includes(args[0])) return printsFileText(args[1]);
  if (Object.hasOwn(queryFlags, program)) {
    return args.every(arg => !arg.startsWith("-") || arg === "-" || arg === "--" || queryFlags[program].test(arg));
  }
  if (["command", "type", "which", "where.exe"].includes(program)) {
    if (program === "command" && !["-v", "-V"].includes(args.shift())) return false;
    if (program === "type" && ["-a", "-p", "-P", "-t"].includes(args[0])) args.shift();
    if (program === "which" && args[0] === "-a") args.shift();
    return args.length > 0 && args.every(arg => /^[\w.][\w.+-]*$/.test(arg));
  }
  if (program === "head" || program === "tail") {
    for (let i = 0; i < args.length; i++) {
      if (["-c", "-n", "--lines", "--bytes"].includes(args[i])) {
        if (!/^\d+$/.test(args[++i] ?? "")) return false;
      } else if (args[i].startsWith("-") && !/^(?:--?|-([cn])?\d+)$/.test(args[i])) return false;
    }
    return true;
  }
  if (program === "rg") {
    for (let i = 0; i < args.length; i++) {
      const arg = args[i];
      if (["--max-count", "--max-depth", "-m", "-A", "-B", "-C", "--context"].includes(arg)) {
        if (!/^\d+$/.test(args[++i] ?? "")) return false;
      } else if (arg.startsWith("-") && !/^-[oinFHhSlswxc]+$/.test(arg) &&
        !["--", "--files", "--hidden", "--line-number", "--ignore-case", "--fixed-strings", "--files-with-matches"].includes(arg)) return false;
    }
    return true;
  }
  if (args.length === 0) return ["pwd", "whoami"].includes(program);
  if (args.length === 1 && args[0] === "--version") return ["node", "bun", "cargo", "rustc", "git", "python", "python3"].includes(program);
  return program === "git" && gitRead(args);
}

// Accept a chain only if every word is literal and every command is read-only.
// A pipe inside a quoted search pattern is data. Shell expansions and unknown
// options (such as rg --pre) fall back to the usual scope check.
function literalCommands(command) {
  if (typeof command !== "string") return null;
  const token = /[ \t]+|(?:2?>[ \t]*\/dev\/null)(?=[ \t\n;&|]|$)|(\n|;|&&|\|\|?)|(?:([\w./:@%+,=-]+)|'([^'\r\n]*)'|"([^"\\$\x60!\r\n]*)")(?=[ \t\n;&|]|$)/gy;
  const parts = [];
  let words = [];
  let complete = false;
  while (token.lastIndex < command.length) {
    const match = token.exec(command);
    if (!match) return null;
    const [, separator, bare, singleQuoted, doubleQuoted] = match;
    if (separator) {
      if (separator === "\n" && !words.length) continue;
      if (!words.length) return null;
      parts.push(words);
      words = [];
      complete = separator === ";" || separator === "\n";
    } else if (bare !== undefined || singleQuoted !== undefined || doubleQuoted !== undefined) {
      words.push(bare ?? singleQuoted ?? doubleQuoted);
    }
  }
  return words.length ? [...parts, words] : complete ? parts : null;
}

export function readOnly(command) {
  return literalCommands(command)?.every(readOnlyWords) ?? false;
}

function cloneTarget(words) {
  if (!words || words[0] !== "git" || words[1] !== "clone") return null;
  let args = words.slice(2);
  if (args[0] === "--depth" && /^\d+$/.test(args[1])) args = args.slice(2);
  if (args.length !== 2 || !/^https?:\/\/[^/\s]+\/[^\s]+$/i.test(args[0]) || !args[1] || args[1].startsWith("-")) return null;
  return args[1];
}

function shellOperation(command) {
  // Quotes are supported around individual path operands. Anything needing
  // expansion or ambiguous Bash backslash escaping gets a per-call prompt.
  if (/[$\x60;&|<()*?!{}\r\n]/.test(command)) return null;
  const tokens = [];
  const source = command.trim();
  const word = /(?:'[^']*'|"[^"]*"|>>?|[^\s'">]+)(?=\s|$)/gy;
  for (let offset = 0; offset < source.length;) {
    word.lastIndex = offset;
    const match = word.exec(source);
    if (!match) return null;
    tokens.push(match[0]);
    offset = word.lastIndex;
    while (/\s/.test(source[offset] || "\0")) offset++;
  }
  const [program, ...args] = tokens;
  if (!["touch","mkdir","rm","rmdir","mv","cp","echo"].includes(program)) return null;
  const paths = [];
  let redirect = false;
  for (const token of args) {
    if (token === ">" || token === ">>") { redirect = true; continue; }
    const quoted = /^(['"]).*\1$/.test(token);
    if (token.includes("\\") && (!quoted || token.startsWith('"') && /\\["\\]/.test(token))) return null;
    const word = quoted ? token.slice(1,-1) : token;
    if (word.startsWith("-") && !redirect) {
      if (!/^(?:--|-[rfipv]+)$/.test(word)) return null;
      continue;
    }
    if (program !== "echo" || redirect) paths.push(word);
    redirect = false;
  }
  return { paths, protect: ["rm","rmdir","mv"].includes(program) };
}

export function windowsScope(tool, input, { cwd, roots, granted = [] }) {
  const command = input?.command;
  if (tool === "powershell") return unknown(command);
  let paths, protect = false;
  if (tool === "bash") {
    const parts = literalCommands(command);
    if (parts?.every(readOnlyWords)) return null;
    const dest = parts?.length === 1 && cloneTarget(parts[0]);
    const op = dest ? { paths: [dest], protect: false } : shellOperation(String(command || ""));
    if (!op || op.paths.some(p => /^\/(?:mnt|cygdrive)\//i.test(p))) return unknown(command);
    ({ paths, protect } = op);
  } else if (tool === "write" || tool === "edit") {
    if (typeof input?.path !== "string") return unknown(input?.path);
    // Match pi's file-tool expansion before resolving symlinks.
    paths = [input.path.replace(/[\u00a0\u2000-\u200a\u202f\u205f\u3000]/g, " ").replace(/^@/, "")];
  } else return null;

  try {
    const project = canonical(cwd);
    const protectedDirs = [project, os.homedir(), roots.workspace, ...roots.projects].filter(Boolean).map(canonical);
    const allowed = [project, canonical(os.tmpdir()), ...granted];
    const outside = new Set(), root = new Set();
    for (const raw of paths) {
      const target = resolveTarget(cwd, raw);
      if (protect && protectedDirs.some(p => inside(p, target))) root.add(target);
      if (!allowed.some(d => inside(target, d))) outside.add(target);
    }
    if (root.size) return { scope: "root", targets: [...root] };
    if (outside.size) {
      const grants = [...new Set([...outside].map(p => {
        const project = roots.projects.find(dir => inside(p, dir));
        return project || (fs.existsSync(p) && fs.statSync(p).isDirectory() ? p : path.dirname(p));
      }))];
      return { scope: "outside", targets: [...outside], grants: grants.some(p => p === path.parse(p).root) ? [] : grants };
    }
    return null;
  } catch {
    return unknown(command || input?.path);
  }
}
