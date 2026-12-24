import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatNotes, namedPaths, NOTES_BUDGET, parseNotes, tree } from "../project-map-format.js";
import { ProjectMaps } from "../project-maps.js";

test.skipIf(process.platform === "win32")("plain folders skip Git, nested worktrees still use its file list", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "filo-map-git-")));
  const cwd = join(root, "nested");
  try {
    await mkdir(cwd);
    await writeFile(join(cwd, "main.js"), "");
    await writeFile(join(root, "git"), '#!/bin/sh\necho ran >> ../calls\ncase "$*" in *--cached*) printf "tracked.js\\0";; esac\n', { mode: 0o700 });
    const render = async (extra = {}) => {
      const proc = Bun.spawn([process.execPath, "-e",
        'import {ProjectMaps} from ' + JSON.stringify(join(import.meta.dir, "../project-maps.js")) +
        '; console.log(await new ProjectMaps().context(process.cwd(), "act"))'],
      { cwd, env: { PATH: root, ...extra }, stdout: "pipe" });
      const text = await new Response(proc.stdout).text();
      expect(await proc.exited).toBe(0);
      return text;
    };
    expect(await render()).toContain("main.js");
    await expect(readFile(join(root, "calls"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await render({ GIT_DIR: root })).toContain("tracked.js");
    await writeFile(join(root, ".git"), "gitdir: ../fixture");
    expect(await render()).toContain("tracked.js");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("project memory reserves room for constraints and topics ahead of generated files", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "filo-map-budget-")));
  const maps = new ProjectMaps();
  try {
    await mkdir(join(root, ".filo/memory"), { recursive: true });
    const note = join(root, ".filo/memory/冷启动验收.md");
    await writeFile(note, "Only read this on demand: GINKGO-618.");
    await writeFile(join(root, ".filo/memory/private.tmp"), "not a topic");
    await writeFile(join(root, ".filo/memory/.hidden.md"), "hidden");
    const scripts = Object.fromEntries(Array.from({ length: 8 }, (_, i) => [i, "x".repeat(100)]));
    for (let i = 0; i < 10; i++) {
      await mkdir(join(root, "module" + i));
      await writeFile(join(root, "module" + i, "package.json"), JSON.stringify({ scripts }));
    }
    await maps.update(root, { section: "conventions", content: "- Keep public names stable." });
    await maps.update(root, { section: "cautions", content: "- Do not publish." });
    await maps.record(root, "Retired test task", []);
    for (const role of ["act", "lead", "worker"]) {
      const map = await maps.context(root, role);
      expect(map.length).toBeLessThanOrEqual(3500);
      expect(map).toContain("Keep public names stable.");
      expect(map).toContain("Do not publish.");
      expect(map).toContain(".filo/memory/冷启动验收.md");
      expect(map).not.toContain("GINKGO-618");
      expect(map).not.toContain("private.tmp");
      expect(map).not.toContain(".hidden.md");
      if (role === "worker") expect(map).not.toContain("Retired test task");
    }
    const first = await maps.context(root, "lead");
    await writeFile(note, "Only the detail changed.");
    expect(await maps.context(root, "lead")).toBe(first);
    expect((await maps.read(root)).text).not.toContain("冷启动验收");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test.skipIf(process.platform === "win32")("topic discovery ignores linked files and directories", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "filo-map-links-")));
  try {
    const project = join(root, "project");
    const folder = join(project, ".filo/memory");
    await mkdir(join(project, ".filo"), { recursive: true });
    await mkdir(join(root, "outside"));
    const other = join(root, "outside/foreign.md");
    await writeFile(other, "outside");
    await symlink(join(root, "outside"), folder);
    const maps = new ProjectMaps();
    expect(await maps.context(project, "lead")).not.toContain("foreign.md");
    await rm(folder);
    await mkdir(folder);
    await symlink(other, join(folder, "foreign.md"));
    await writeFile(join(folder, "local.md"), "local topic body");
    const map = await maps.context(project, "lead");
    expect(map).not.toContain("foreign.md");
    expect(map).toContain(".filo/memory/local.md");
    expect(map).not.toContain("local topic body");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a project with only topic notes reports their scope and lists bounded complete filenames", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "filo-topics-")));
  try {
    const folder = join(root, ".filo/memory");
    await mkdir(folder, { recursive: true });
    for (let n = 30; n > 0; n--) {
      await writeFile(join(folder, "topic-" + String(n).padStart(2, "0") + ".md"), "Unloaded body");
    }
    const map = await new ProjectMaps().context(root, "lead");
    expect(map).toContain("不含 .filo/");
    expect(map).toContain(".filo/memory/topic-01.md");
    expect(map).toContain("更多专题见 .filo/memory/");
    expect(map).not.toContain("topic-30.md");
    expect(map).not.toContain("Unloaded body");
    expect(map).not.toContain("还没有目录说明、约定和注意事项");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("the lead, recent tasks, and manual edits share the same project map", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "filo-project-map-")));
  const maps = new ProjectMaps();
  try {
    await mkdir(join(root, "src"));
    await writeFile(join(root, "src", "main.js"), "");
    await writeFile(join(root, "package.json"), '{"name":"map-fixture","scripts":{"test":"bun test"}}');
    const empty = await maps.read(root);
    await maps.save(root, "# Workspace notes\n\n## 本地补充\n- A manual note\n", empty.revision);
    const before = await maps.read(root);
    await Promise.all([
      maps.update(root, { section: "dirs", content: "- `src/main.js` is the entry point" }),
      maps.record(root, "Finished fixture", [join(root, "src", "main.js")]),
      maps.update(root, { section: "conventions", content: "- Keep existing public names" }),
    ]);
    await expect(maps.save(root, "Overwrite with a stale edit", before.revision)).rejects.toThrow("已更新");
    const saved = await readFile(join(root, ".filo", "context.md"), "utf8");
    expect(saved).toContain("# Workspace notes");
    expect(saved).toContain("A manual note");
    expect(saved).toContain("Finished fixture — `src/main.js`");
    expect(saved).toContain("Keep existing public names");
    expect(saved.indexOf("## 约定")).toBeLessThan(saved.indexOf("## 最近任务"));
    const lead = await maps.context(root, "lead");
    const worker = await maps.context(root, "worker");
    expect(lead).toContain("package.json（map-fixture）");
    expect(lead).toContain("Finished fixture");
    expect(worker).toContain("is the entry point");
    expect(worker).not.toContain("Finished fixture");
    await rm(join(root, "src", "main.js"));
    expect(await maps.context(root, "worker")).toContain("可能已过期：路径已不存在");
    await expect(maps.update(root, { section: "tasks", content: "replace" })).rejects.toThrow();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test.skipIf(process.platform === "win32")("a project map cannot overwrite a symlink target outside the project", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "filo-map-scope-")));
  const outside = join(root, "outside");
  const project = join(root, "project");
  const maps = new ProjectMaps();
  try {
    await Promise.all([mkdir(outside), mkdir(project)]);
    const note = join(outside, "context.md");
    await writeFile(note, "preserve outside data");
    await symlink(outside, join(project, ".filo"));
    await expect(maps.update(project, { section: "dirs", content: "changed" })).rejects.toThrow();
    expect(await readFile(note, "utf8")).toBe("preserve outside data");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("notes keep their sections, commits and order", () => {
  const text = formatNotes([
    { title: "最近任务", commit: "", body: "- 2026-12-07 首页" },
    { title: "目录与文件", commit: "abc1234", body: "- `src/`：源码" },
  ]);
  const back = parseNotes(text);
  expect(back.map(s => s.title)).toEqual(["目录与文件", "最近任务"]);
  expect(back[0]).toEqual({ title: "目录与文件", commit: "abc1234", body: "- `src/`：源码" });
});

test("paths in backticks are what staleness checks", () => {
  expect(namedPaths("- `src/app.js` 和 `src/components/`，命令 `npm`、`-v`")).toEqual(["src/app.js", "src/components/"]);
});

test("the tree lists two levels with counts", () => {
  const lines = tree(["a.js", "src/x.js", "src/lib/y.js", "src/lib/z.js"]);
  expect(lines).toEqual(["src/ （3 个文件）", "  lib/ （2）", "  x.js", "a.js"]);
});

test("entries are marked once their files change after the section was written", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "filo-map-stale-")));
  const git = (...args) => execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd: root, stdio: "ignore" });
  const maps = new ProjectMaps();
  try {
    await mkdir(join(root, "src"));
    for (const name of ["src/app.js", "src/old.js"]) await writeFile(join(root, name), "1");
    await writeFile(join(root, "package.json"), '{"name":"demo","scripts":{"dev":"vite"}}');
    git("init", "-q"); git("add", "."); git("commit", "-qm", "init");
    await maps.update(root, { section: "dirs", content: "- `src/app.js`：入口\n- `src/old.js`：旧逻辑\n- `package.json`：脚本" });
    expect((await maps.read(root)).text).toMatch(/## 目录与文件\n<!-- filo:commit \w+ -->\n- `src\/app.js`/);
    await writeFile(join(root, "src/app.js"), "2");
    await rm(join(root, "src/old.js"));
    const map = await maps.context(root, "lead");
    expect(map).toContain("- `src/app.js`：入口（可能已过期：之后有改动）");
    expect(map).toContain("- `src/old.js`：旧逻辑（可能已过期：路径已不存在）");
    expect(map).toMatch(/^- `package\.json`：脚本$/m);
    expect(map).not.toContain("old.js,");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("over budget, the lead is told to compact its sections; recent tasks do not count", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "filo-map-budget-")));
  const maps = new ProjectMaps();
  const lines = count => Array.from({ length: count }, (_, n) => `- 第 ${n} 条约定`.padEnd(90, "。")).join("\n");
  try {
    await maps.update(root, { section: "dirs", content: lines(10) });
    const { text, revision } = await maps.read(root);
    await maps.save(root, text + "\n## 最近任务\n" + "- 2026-12-09 任务\n".repeat(200), revision);
    expect(await maps.context(root, "lead")).not.toContain("压到");
    expect(await maps.update(root, { section: "cautions", content: lines(10) })).not.toContain("压到");
    expect(await maps.update(root, { section: "conventions", content: lines(5) })).toContain(`超过 ${NOTES_BUDGET} 字`);
    expect(await maps.context(root, "lead")).toMatch(/^注意：项目地图的目录与文件、约定、注意事项三节合计 \d+ 字/m);
    expect(await maps.context(root, "worker")).not.toContain("压到");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
