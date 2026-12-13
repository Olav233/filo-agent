// Where a tool call writes, relative to the session's project (docs/dispatcher.md, 修改权限):
//
// - Changes outside the project folder (another project, elsewhere in the
//   workspace, anywhere else) need approval when the approval hook checks scope.
// - Deleting, moving or renaming a project folder (or a folder that contains
//   one) needs approval once per call in those modes.
//
// edit/write are judged by their path. bash is judged roughly: only commands
// that are not read-only, and only the path-like arguments written in the
// command. A command can still reach other places (cd, variables, scripts).
import { existsSync, readFileSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { windowsScope } from "./windows-scope.js";

const FILE_TOOLS = new Set(["edit", "write"]);
const REMOVE = new Set(["rm", "rmdir", "unlink", "trash", "srm"]);
const MOVE = new Set(["mv"]);

/** Resolve symlinks through the nearest existing ancestor; the rest of the path is kept. */
export function real(p) {
  let head = path.resolve(p);
  const rest = [];
  while (!existsSync(head)) {
    const up = path.dirname(head);
    if (up === head) break;
    rest.unshift(path.basename(head));
    head = up;
  }
  try { head = realpathSync(head); } catch {}
  return path.join(head, ...rest);
}

const inside = (p, dir) => p === dir || p.startsWith(dir.endsWith(path.sep) ? dir : dir + path.sep);

/** Project folders known to the app: the session folder, workspace projects, the workspace root. */
export function loadRoots(cwd, file = process.env.PI_DESKTOP_WORKSPACE_INDEX) {
  let index = null;
  try { index = file ? JSON.parse(readFileSync(file, "utf8")) : null; } catch {}
  // Folders not registered yet (still waiting for a description) are projects too.
  const listed = [...(Array.isArray(index?.projects) ? index.projects.map(p => p?.path) : []), ...(Array.isArray(index?.pending) ? index.pending : [])];
  const projects = [...new Set(listed.filter(p => typeof p === "string").map(real))];
  const workspace = typeof index?.root === "string" ? real(index.root) : null;
  return { project: real(cwd), projects, workspace };
}

const TEMP = () => [...new Set(["/tmp", "/private/tmp", "/var/tmp", os.tmpdir()].map(real))];
const DEVICES = /^\/dev\/(null|stdout|stderr|tty|fd\/\d+)$/;

// ---------- bash parsing (rough) ----------

/** Drop heredoc bodies: they are data (often code with path-like strings), not arguments. */
function stripHeredocs(command) {
  const lines = String(command || "").split("\n");
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    out.push(lines[i]);
    const m = /<<-?\s*(['"]?)([A-Za-z_][\w]*)\1/.exec(lines[i]);
    if (!m) continue;
    while (i + 1 < lines.length && lines[i + 1].trim() !== m[2]) i++;
    i++;
  }
  return out.join("\n");
}

/** Split into simple commands (&&, ||, ;, |, newlines), each a list of words with quotes removed. */
export function words(command) {
  const src = stripHeredocs(command);
  const segments = [[]];
  let word = null, quote = null;
  const end = () => { if (word !== null) segments.at(-1).push(word); word = null; };
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (quote) {
      if (c === quote) quote = null;
      else if (c === "\\" && quote === '"' && i + 1 < src.length) word += src[++i];
      else word += c;
      continue;
    }
    if (c === "'" || c === '"') { quote = c; word ??= ""; continue; }
    if (c === "\\" && i + 1 < src.length) { word = (word ?? "") + src[++i]; continue; }
    if (/\s/.test(c) && c !== "\n") { end(); continue; }
    if (c === "\n" || c === ";" || c === "|" || c === "&" || c === "(" || c === ")") {
      end();
      if (segments.at(-1).length) segments.push([]);
      continue;
    }
    if (c === ">" || c === "<") {
      // A redirection target is an argument of its own.
      end();
      while (src[i + 1] === ">" || src[i + 1] === "&") i++;
      continue;
    }
    word = (word ?? "") + c;
  }
  end();
  return segments.filter(s => s.length);
}

/** Program name and arguments of a simple command (leading VAR=value and sudo skipped). */
function split(segment) {
  let i = 0;
  while (i < segment.length && /^[A-Za-z_]\w*=/.test(segment[i])) i++;
  if (segment[i] === "sudo") i++;
  return { program: path.basename(segment[i] || ""), args: segment.slice(i + 1) };
}

/** A word that names a location: absolute, home-relative, or relative with a parent step. */
function pathOf(word, cwd) {
  let w = word;
  const eq = w.indexOf("=");
  if (w.startsWith("-")) {
    if (eq < 0) return null;
    w = w.slice(eq + 1); // --prefix=/somewhere
  }
  if (!w || w.includes("://")) return null;
  if (w === "~" || w.startsWith("~/")) w = path.join(os.homedir(), w.slice(1));
  else if (!(w.startsWith("/") || w === "." || w === ".." || w.startsWith("./") || w.startsWith("../") || w.includes("/../"))) return null;
  const abs = path.resolve(cwd, w);
  // "/api/orders" in a script argument is not a place on this disk.
  const first = abs.split(path.sep)[1];
  if (abs.startsWith("/") && first && !existsSync("/" + first)) return null;
  return abs;
}

// ---------- decisions ----------

/** The folder a session-wide grant covers for this target: its project, else its own folder. */
function grantFor(target, roots) {
  const project = roots.projects.filter(p => inside(target, p)).sort((a, b) => b.length - a.length)[0];
  if (project) return project;
  return existsSync(target) && !path.extname(target) ? target : path.dirname(target);
}

/**
 * Check one tool call. Returns null when the scope rules have nothing to say,
 * or { scope: "root" | "outside", targets, grant? }.
 * `granted` are folders the user already allowed for this session.
 */
export function checkScope(toolName, input, { cwd, roots, granted = [], readOnlyCommand = () => false }) {
  if (process.platform === "win32") return windowsScope(toolName, input, { cwd, roots, granted });
  const project = roots.project;
  const allowed = [project, ...TEMP(), ...granted];
  const outsideOf = p => !DEVICES.test(p) && !allowed.some(d => inside(p, d));

  if (FILE_TOOLS.has(toolName)) {
    if (typeof input?.path !== "string") return null;
    const target = real(path.resolve(cwd, input.path));
    return outsideOf(target) ? outside([target], roots) : null;
  }
  if (toolName !== "bash" || typeof input?.command !== "string") return null;

  const protectedDirs = [...new Set([project, ...roots.projects, roots.workspace, real(os.homedir())].filter(Boolean))];
  const hitsRoot = p => protectedDirs.some(dir => inside(dir, p)); // p is a project folder or contains one
  const roots_ = [];
  const targets = [];
  let here = cwd; // follows `cd` within the command
  for (const segment of words(input.command)) {
    const { program, args } = split(segment);
    const located = args.map(a => ({ word: a, path: pathOf(a, here) }));
    if (program === "cd") {
      const to = args.find(a => !a.startsWith("-"));
      const next = !to || to === "~" ? os.homedir() : located.find(a => a.word === to)?.path || path.resolve(here, to);
      targets.push(real(next)); // a change after cd-ing elsewhere is a change elsewhere
      here = next;
      continue;
    }
    if (REMOVE.has(program) || MOVE.has(program)) {
      const sources = MOVE.has(program) ? located.filter(a => !a.word.startsWith("-")).slice(0, -1) : located;
      for (const a of sources) {
        if (a.word.startsWith("-")) continue;
        // "dir/", "dir/." and "dir/*" all take the folder itself (or everything in it).
        let w = a.word === "~" || a.word.startsWith("~/") ? path.join(os.homedir(), a.word.slice(1)) : a.word;
        w = w.replace(/\/(\.|\*|\.\*)?$/, "");
        if (w === "") w = "/";
        if (w === "*" || w === ".*") w = ".";
        const target = real(path.resolve(here, w));
        if (hitsRoot(target)) roots_.push(target);
      }
    }
    for (const a of located) if (a.path) targets.push(real(a.path));
  }
  if (roots_.length) return { scope: "root", targets: [...new Set(roots_)] };
  if (readOnlyCommand(input.command)) return null;
  const out = [...new Set(targets.filter(outsideOf))];
  return out.length ? outside(out, roots) : null;
}

function outside(targets, roots) {
  const grants = [...new Set(targets.map(t => grantFor(t, roots)))];
  return { scope: "outside", targets, grants };
}

/** Show a folder the way people recognise it. */
export function shortPath(p) {
  const home = os.homedir();
  return p === home ? "~" : p.startsWith(home + "/") ? "~" + p.slice(home.length) : p;
}
