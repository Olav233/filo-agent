// Which commands only read, which paths a call may change, and what each approval mode does with both.
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmdirSync, symlinkSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { Permissions } from "../permissions.js";
import { checkScope, loadRoots } from "../scope.js";
import { readOnly } from "../windows-scope.js";

const windowsTest = test.skipIf(process.platform !== "win32");
const KINDS = { read: "read", write: "write", edit: "write", bash: "exec" };
const project = path.join(homedir(), "filo-approval-fixture", "project");

function evaluate(approval, tool, input, cwd = project) {
  const paths = input.path ? [path.resolve(cwd, input.path)] : [];
  return new Permissions().evaluate({ approval, cwd }, { tool, input, kind: KINDS[tool] ?? "other", paths });
}
const decide = (...args) => evaluate(...args).decision;

test("each mode decides reads, changes, commands and other tools inside the project", () => {
  const matrix = [
    ["read", { path: "a.txt" }, ["allow", "allow", "allow", "allow"]],
    ["bash", { command: "pwd" }, ["allow", "allow", "allow", "allow"]],
    ["write", { path: "a.txt" }, ["deny", "ask", "allow", "allow"]],
    ["bash", { command: 'node -e "console.log(6*7)"' }, ["deny", "ask", "ask", "allow"]],
    ["mcp__docs__publish", {}, ["deny", "ask", "ask", "allow"]],
  ];
  for (const [tool, input, expected] of matrix) {
    expect(["plan", "ask", "edits", "full"].map(mode => decide(mode, tool, input))).toEqual(expected);
  }
});

test("changes outside the project and moving its folder are asked about, except under full access", () => {
  // Fixture calls only: no file or shell tool is executed.
  for (const [tool, input, scope] of [
    ["write", { path: "../other/example.txt" }, "outside"],
    ["bash", { command: "mv . ../renamed" }, "root"],
  ]) {
    for (const mode of ["ask", "edits"]) {
      expect(evaluate(mode, tool, input)).toMatchObject({ decision: "ask", scope: { scope } });
    }
    expect(decide("plan", tool, input)).toBe("deny");
    expect(evaluate("full", tool, input)).toEqual({ decision: "allow" });
  }
});

const projectSearch = "git status --short; rg --files; rg -n -i 'bubble|sort|冒泡' src tests README.md pyproject.toml";
const inspectDocs = "curl -LsS --max-time 12 https://platform.minimaxi.com/docs/guides/models-intro | head -c 180; node --version; python --version; ls -a .filo";
const excerptScript = "const s=require('fs').readFileSync(process.env.TEMP+'/minimax-models.html','utf8'); for(const m of [...s.matchAll(/MiniMax-M4/gi)].slice(0,22)) console.log(s.slice(m.index-110,m.index+290));";
const readExcerpt = 'node -e "' + excerptScript + '"';
const inspectTools = "ls 'E:/test/Filo Agent/desktop'; ls .filo; command -v python; command -v node; ls 'C:/Program Files (x86)/Microsoft/Edge/Application'";

test("environment and repository inspection stays read-only only when every command is a query", () => {
  for (const command of [inspectTools, "command -v py; type -P python3; which -a uv; where.exe node; git diff --check",
    "rg -n --max-count 12 '需求' README.md | sort -u", "git -C app remote get-url origin",
    "command -v python 2>/dev/null ||\n  command -v py;\n\nls .filo\n",
    "git ls-files; grep -RniE 'bubble|sort' src tests", "git -C docs rev-parse --short HEAD"]) {
    expect(readOnly(command)).toBe(true);
    if (process.platform === "win32") {
      for (const mode of ["plan", "ask", "edits", "full"]) expect(decide(mode, "bash", { command })).toBe("allow");
    }
  }
  for (const command of ["command rm file", "command -p bash", "where.exe tool && cmd.exe /c other",
    "rg --max-count 2 --pre=tool .", "sort -o results input", "git -C docs remote set-url origin new",
    "git ls-files; grep -RniE text src > result", "command -v python; bash job.sh",
    "command -v node 2>/dev/null.log", "command -v node 2>/dev/null\nnode job.js", "pwd &&\n"]) {
    expect(readOnly(command)).toBe(false);
  }
});

test("Windows document queries accept literal reads and reject side effects anywhere in the chain", () => {
  for (const command of [inspectDocs, readExcerpt, "cat 'docs/my file.md' | head -n 3",
    "rg -oi 'MiniMax-M4' page.html | wc -l", 'node --eval "const page = require(\'node:fs\').readFileSync(\'docs/file\', \'utf-8\'); console.log(page.slice(0, 100))"']) {
    expect(readOnly(command)).toBe(true);
  }
  for (const command of [inspectDocs.replace("-LsS", "-LsSO"), inspectDocs.replace("--max-time 12", "-K settings"),
    inspectDocs.replace("-LsS", "--data @secrets"), inspectDocs.replace("https://", "file://"),
    inspectDocs + " > log", inspectDocs + "; node script.js", readExcerpt.replace("readFileSync", "writeFileSync"),
    readExcerpt.replace("console.log", "other.log"), readExcerpt.replace("s.slice(m.index", "s.slice(sideEffect(),m.index"),
    readExcerpt.replace("m.index+290", "m.index+290); other.run("), 'node -e "' + excerptScript + ' other.run()"',
    'node -e "const s=require(\'fs\').readFileSync(getPath(),\'utf8\');console.log(s)"']) {
    expect(readOnly(command)).toBe(false);
  }
});

test("Windows shell recognizes literal search chains and checks every command and option", () => {
  for (const command of [projectSearch, 'rg -n "a;b|c" src && git status', "rg --files | rg -i README"]) {
    expect(readOnly(command)).toBe(true);
  }
  for (const command of [projectSearch + "; rm -rf .", "rg --files > log", "rg --pre=helper word",
    'rg "$(whoami)"', "rg a; '", "rg a\nrm file", "rg -n x | unknown", "rg x &&"]) {
    expect(readOnly(command)).toBe(false);
  }
});

windowsTest("native and Git Bash paths check the actual project and junction targets", () => {
  const cwd = mkdtempSync(path.join(process.cwd(), ".filo-scope-"));
  const sibling = cwd + "-other";
  mkdirSync(sibling);
  const link = path.join(cwd, "linked");
  try {
    symlinkSync(sibling, link, "junction");
    const opts = { cwd, roots: loadRoots(cwd) };
    const check = p => checkScope("write", { path:p }, opts)?.scope;
    const gitPath = p => "/" + p[0].toLowerCase() + p.slice(2).replaceAll("\\", "/");
    expect(check(cwd.toUpperCase() + "/file")).toBeUndefined();
    for (const p of [sibling + "/file", gitPath(sibling) + "/file", link + "/file", "/mnt" + gitPath(sibling) + "/file", "../" + path.basename(sibling) + "/file"]) {
      expect(check(p)).toBe("outside");
    }
    for (const p of ["/c/dir\\\\file", "\\\\c\\\\dir", "C:relative", "\\\\server\\share\\file", "\\\\?\\C:\\device", "file:stream"]) {
      expect(check(p)).toBe("unresolved");
    }
    const bash = command => checkScope("bash", { command }, opts)?.scope;
    expect(bash("pwd")).toBeUndefined();
    const clone = "git clone --depth 1 https://example.test/repo.git ";
    expect(bash(clone + "sample")).toBeUndefined();
    expect(bash(clone + "../" + path.basename(sibling) + "/sample")).toBe("outside");
    expect(bash(clone + "linked/sample")).toBe("outside");
    expect(bash(clone + "sample && ./sample/setup.sh")).toBe("unresolved");
    expect(bash("git clone -c core.hooksPath=hook https://example.test/repo.git sample")).toBe("unresolved");
    expect(decide("plan", "bash", {command:clone + "sample"})).toBe("deny");
    expect(decide("ask", "bash", {command:clone + "sample"})).toBe("ask");
    expect(bash("touch '" + sibling + "\\new file'")).toBe("outside");
    expect(bash("echo test > " + gitPath(sibling) + "/new")).toBe("outside");
    expect(bash("rm -r .")).toBe("root");
    expect(bash("cd ../other && touch new")).toBe("unresolved");
  } finally {
    try { rmdirSync(link); } finally { rmdirSync(sibling); rmdirSync(cwd); }
  }
});

windowsTest("planning only permits known read-only shell operations", () => {
  for (const command of ["git status", "pwd", "ls -la"]) expect(decide("plan", "bash", { command })).toBe("allow");
  for (const command of ["powershell Get-ChildItem", "ls > file", "git status; echo x", "cmd.exe /c dir"]) {
    expect(decide("plan", "bash", { command })).toBe("deny");
  }
  expect(decide("plan", "write", {})).toBe("deny");
  expect(decide("plan", "powershell", { command:"Get-ChildItem" })).toBe("deny");
});
