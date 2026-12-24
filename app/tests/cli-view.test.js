import { expect, test } from "bun:test";
import AGENTS from "../../core/external-agents.json";
import { cliMark, cliStep, plainCommand } from "../src/lib/cliView.js";
import { wordmark } from "../src/lib/wordmark.js";

test("a command is shown without the shell that ran it", () => {
  expect(plainCommand("/bin/zsh -lc 'git status'")).toBe("git status");
  expect(plainCommand("/bin/zsh -lc ls")).toBe("ls");
  expect(plainCommand(String.raw`/bin/zsh -lc "echo \"a b\" \$HOME"`)).toBe('echo "a b" $HOME');
  expect(plainCommand(String.raw`bash -lc 'it'\''s'`)).toBe("it's");
  expect(plainCommand(String.raw`/bin/zsh -lc "if a "'!= b; then'" c"`)).toBe("if a != b; then c");
  expect(plainCommand("cd '/a b' && /bin/zsh -lc 'make x'")).toBe("cd '/a b' && make x");
});

test("a line that is more than one quoted command is shown whole", () => {
  for (const line of ["git status", "/bin/zsh -lc 'a' && rm b", '/bin/zsh -lc "echo $HOME"', "/bin/zsh -lc 'open", "/bin/zsh -lc a;b", "", undefined]) expect(plainCommand(line)).toBe(line ?? "");
});

test("each step says what it did and to what", () => {
  const line = (name, input, status) => Object.values(cliStep({ name, arguments: input }, status, "/w/p")).join(" ");
  expect(line("bash", { command: "/bin/zsh -lc 'make'" }, "running")).toBe("Running make");
  expect(line("bash", { command: "make" }, "skipped")).toBe("Run make");
  expect(line("edit", { path: "/w/p/src/a.js" })).toBe("Edited src/a.js");
  expect(line("write", { path: "/w/pq/a.js" })).toBe("Added /w/pq/a.js");
  expect(line("web_search", { query: "rust" })).toBe("Searched the web rust");
  expect(line("mcp__docs__find", { q: 1 })).toBe('Called docs.find({"q":1})');
  expect(line("glob", { pattern: "*.js" })).toBe("Searched *.js");
  expect(line("other", null)).toBe("Called other");
});

test("every agent has a mark that can be drawn, and one without it does not fail", () => {
  for (const agent of AGENTS) {
    const art = wordmark(cliMark(agent).word);
    expect(art.height).toBe(120);
    expect(art.blocks + art.lines).not.toMatch(/undefined|NaN/);
  }
  expect([cliMark({ id: "new-cli" }), cliMark(null), wordmark("PI!"), wordmark("")]).toEqual([null, null, null, null]);
});

test("the letters are whole: six rows of one width each", () => {
  // PI is P (8 wide) next to I (3 wide).
  expect(wordmark("PI").width).toBe(110);
  expect(wordmark("I").blocks).toBe("M0 0h20v20h-20zM0 20h20v20h-20zM0 40h20v20h-20zM0 60h20v20h-20zM0 80h20v20h-20z");
  expect(wordmark("I").lines.startsWith("M20 8.5H26.5V20M20 11.5H23.5V20")).toBe(true);
});
