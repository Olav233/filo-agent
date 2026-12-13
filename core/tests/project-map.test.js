import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProjectMaps } from "../project-maps.js";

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
