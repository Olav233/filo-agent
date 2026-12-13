import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProjectNotes } from "../project-notes.js";

test("project note retries survive a restart and only an explicit request bypasses their delay", async () => {
  const directory = await mkdtemp(join(tmpdir(), "filo-note-retry-"));
  const file = join(directory, "projects.json");
  const request = { id: "documents", brief: { name: "Samples", entries: ["notes.pdf"], stable: true, empty: false } };
  const blank = '{"description":"","aliases":[]}';
  const notes = new ProjectNotes(file);
  const result = Promise.withResolvers();
  const running = notes.generate(request, () => result.promise, () => "");
  try {
    expect(notes.due(["documents", "other"])).toEqual(["other"]);
    expect(await notes.generate({ ...request, force: true })).toEqual({ status: "busy" });
    result.resolve(blank);
    expect(await running).toEqual({
      status: "candidate", note: { description: "「Samples」相关的文档资料。", aliases: [] },
    });
    expect(await readFile(file, "utf8")).not.toContain("Samples");
    const reopened = new ProjectNotes(file);
    await reopened.load();
    expect(await reopened.generate(request)).toEqual({ status: "deferred" });
    expect(await reopened.generate({ ...request, force: true, hasDescription: true }, () => blank, () => ""))
      .toEqual({ status: "insufficient" });
    await expect(reopened.generate({ ...request, force: true }, () => "unusable result", () => ""))
      .rejects.toThrow("模型返回的内容");
    const stored = JSON.parse(await readFile(file, "utf8"));
    expect(stored.noteAttempts.documents - Date.now()).toBeGreaterThan(9 * 60_000);
    expect(stored.noteAttempts.documents - Date.now()).toBeLessThanOrEqual(10 * 60_000);
  } finally {
    result.resolve(blank);
    await running.catch(() => {});
    await rm(directory, { recursive: true, force: true });
  }
});
