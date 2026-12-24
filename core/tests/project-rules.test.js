import { expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { projectRules, RULES_LIMIT } from "../project-rules.js";

async function inProject(run) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "filo-rules-")));
  const cwd = join(root, "project");
  try {
    await mkdir(cwd);
    await run(cwd, (name, text) => writeFile(join(cwd, name), text), root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("AGENTS.md wins, and CLAUDE.md is used when it is missing or empty", () => inProject(async (cwd, write) => {
  expect(await projectRules(cwd)).toBe("");
  await write("CLAUDE.md", "Use tabs.");
  expect(await projectRules(cwd)).toContain("Use tabs.");
  await write("AGENTS.md", " \n");
  expect(await projectRules(cwd)).toContain("Use tabs.");
  await write("AGENTS.md", "\uFEFFUse spaces.");
  const rules = await projectRules(cwd);
  expect(rules).toContain("项目规则（AGENTS.md）");
  expect(rules).toEndWith("\n\nUse spaces.");
  expect(rules).not.toContain("Use tabs.");
}));

test("long rules are cut at a line and point to the file", () => inProject(async (cwd, write) => {
  await write("AGENTS.md", "首行规则\n" + "每条规则都要遵守。\n".repeat(3000));
  const rules = await projectRules(cwd);
  expect(Buffer.byteLength(rules)).toBeLessThan(RULES_LIMIT + 500);
  expect(rules).toContain("首行规则");
  expect(rules).toMatch(/每条规则都要遵守。\n\n\[…AGENTS\.md 较长/);
  expect(rules).not.toContain("\uFFFD");
}));

test.skipIf(process.platform === "win32")("a link inside the project is followed, one leading out is ignored", () => inProject(async (cwd, write, root) => {
  await writeFile(join(root, "outside.md"), "outside-text");
  await symlink("../outside.md", join(cwd, "AGENTS.md"));
  expect(await projectRules(cwd)).toBe("");
  await write("rules.md", "Linked rule.");
  await symlink("rules.md", join(cwd, "CLAUDE.md"));
  expect(await projectRules(cwd)).toContain("Linked rule.");
}));

test("an unreadable file is an error, so a running conversation can keep its rules", () => inProject(async (cwd) => {
  await writeFile(join(cwd, "AGENTS.md"), Buffer.from([0xff, 0xfe, 0x00]));
  await expect(projectRules(cwd)).rejects.toThrow();
}));
