// The project map the lead and workers read (src-tauri/desktop/project-map.js).
import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { NOTES_BUDGET, buildMap, formatNotes, installProjectMap, namedPaths, parseNotes, tree, writeSection } from "../src-tauri/desktop/project-map.js";

function repo() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "filo-map-"));
  const git = (...a) => execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...a], { cwd: dir, stdio: "ignore" });
  mkdirSync(path.join(dir, "src"));
  writeFileSync(path.join(dir, "src/app.js"), "1");
  writeFileSync(path.join(dir, "src/old.js"), "1");
  writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "demo", scripts: { dev: "vite" } }));
  git("init", "-q"); git("add", "."); git("commit", "-qm", "init");
  return dir;
}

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

test("the lead's tool writes a section and the map marks entries changed since", async () => {
  const dir = repo();
  const cwd = process.cwd();
  try {
    process.chdir(dir);
    const handlers = {}, tools = {};
    installProjectMap({ on: (e, f) => (handlers[e] ||= []).push(f), registerTool: t => { tools[t.name] = t; } }, "lead");
    await tools.update_project_map.execute("1", { section: "dirs", content: "- `src/app.js`：入口\n- `src/old.js`：旧逻辑\n- `package.json`：脚本" });
    expect(readFileSync(path.join(dir, ".filo/context.md"), "utf8")).toMatch(/## 目录与文件\n<!-- filo:commit \w+ -->\n- `src\/app.js`/);
    await expect(tools.update_project_map.execute("2", { section: "dirs", content: "x".repeat(1600) })).rejects.toThrow("太长");

    writeFileSync(path.join(dir, "src/app.js"), "2");
    rmSync(path.join(dir, "src/old.js"));
    const event = { systemPromptOptions: { sections: {} } };
    for (const h of handlers.before_agent_start) await h(event);
    const map = event.systemPromptOptions.sections["project-map"];
    expect(map).toContain("- `src/app.js`：入口（可能已过期：之后有改动）");
    expect(map).toContain("- `src/old.js`：旧逻辑（可能已过期：路径已不存在）");
    expect(map).toMatch(/^- `package\.json`：脚本$/m); // unchanged, so not marked
    expect(map).toContain("package.json（demo），脚本：\n    dev: vite");
    expect(map).not.toContain("old.js,"); // deleted files leave the tree
  } finally {
    process.chdir(cwd);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("workers see the map without recent tasks and get no update tool", () => {
  const dir = repo();
  try {
    writeFileSync(path.join(dir, "x.md"), "");
    mkdirSync(path.join(dir, ".filo"));
    writeFileSync(path.join(dir, ".filo/context.md"), "## 约定\n- 样式在 `src/`\n\n## 最近任务\n- 2026-12-07 首页\n");
    expect(buildMap(dir, { role: "lead" })).toContain("## 最近任务");
    const worker = buildMap(dir, { role: "worker" });
    expect(worker).toContain("## 约定");
    expect(worker).not.toContain("最近任务");
    const tools = [];
    installProjectMap({ on() {}, registerTool: t => tools.push(t.name) }, "worker");
    expect(tools).toEqual([]);
    expect(() => writeSection(dir, "tasks", "x")).toThrow("未知");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("over budget, the lead is told to compact the notes; workers and 最近任务 are left alone", async () => {
  const dir = repo();
  const cwd = process.cwd();
  try {
    process.chdir(dir);
    const tools = {};
    installProjectMap({ on() {}, registerTool: t => { tools[t.name] = t; } }, "lead");
    const line = n => `- 第 ${n} 条约定`.padEnd(90, "。");
    const fits = await tools.update_project_map.execute("1", { section: "dirs", content: Array.from({ length: 10 }, (_, n) => line(n)).join("\n") });
    expect(fits.content[0].text).not.toContain("压到");
    // A long 最近任务 does not count toward the budget.
    const file = path.join(dir, ".filo/context.md");
    writeFileSync(file, readFileSync(file, "utf8") + "\n## 最近任务\n" + "- 2026-12-09 任务\n".repeat(200));
    expect(buildMap(dir, { role: "lead" })).not.toContain("压到");

    await tools.update_project_map.execute("2", { section: "cautions", content: Array.from({ length: 10 }, (_, n) => line(n)).join("\n") });
    expect(buildMap(dir, { role: "lead" })).not.toContain("压到");
    const over = await tools.update_project_map.execute("3", { section: "conventions", content: Array.from({ length: 5 }, (_, n) => line(n)).join("\n") });
    expect(over.content[0].text).toContain(`超过 ${NOTES_BUDGET} 字`);
    expect(buildMap(dir, { role: "lead" })).toMatch(/^注意：项目地图的目录与文件、约定、注意事项三节合计 \d+ 字/m);
    expect(buildMap(dir, { role: "worker" })).not.toContain("压到");
  } finally {
    process.chdir(cwd);
    rmSync(dir, { recursive: true, force: true });
  }
});
