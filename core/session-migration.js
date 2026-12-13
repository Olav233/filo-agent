import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { chmod, copyFile, link, lstat, mkdir, open, readdir, realpath, rm } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";

const MAX_HEADER = 65536;

function beneath(parent, child) {
  const path = relative(parent, child);
  return path === "" || (!isAbsolute(path) && path !== ".." && !path.startsWith(".." + sep));
}

async function digest(file, length) {
  const hash = createHash("sha256");
  for await (const block of createReadStream(file, length === undefined ? {} : { end: length - 1 })) hash.update(block);
  return hash.digest("hex");
}

async function header(source) {
  const file = await open(source, "r");
  try {
    const buffer = Buffer.alloc(MAX_HEADER);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    const text = buffer.subarray(0, bytesRead).toString("utf8");
    const end = text.indexOf("\n");
    if (end < 0 && bytesRead === MAX_HEADER) return null;
    try {
      const header = JSON.parse(end === -1 ? text : text.slice(0, end));
      return header?.type === "session" && typeof header.id === "string" && header.id
        && typeof header.cwd === "string" && header.cwd ? header : null;
    } catch { return null; }
  } finally {
    await file.close();
  }
}

async function targetFolder(root, path) {
  let current = root;
  for (const part of relative(root,path).split(sep).filter(Boolean)) {
    current = join(current,part);
    try { await mkdir(current,{mode:0o700}); }
    catch (error) {if (error.code !== "EEXIST") throw error;}
    if (!(await lstat(current)).isDirectory()) throw new Error("Destination path is not a real directory");
  }
  return current;
}

/** Copy Pi JSONL files without modifying the source or overwriting a destination. */
export async function copySessions(sourceDir, destinationDir) {
  if (!isAbsolute(sourceDir) || !isAbsolute(destinationDir)) {
    throw new Error("Session directories must be absolute");
  }
  const source = await realpath(sourceDir);
  await mkdir(destinationDir, { recursive: true, mode: 0o700 });
  const destination = await realpath(destinationDir);
  if (beneath(source, destination) || beneath(destination, source)) {
    throw new Error("Source and destination session directories must be separate");
  }
  const copied = [];
  const skipped = [];
  async function walk(dir) {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const from = join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(from);
      } else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
        const legacyRef = relative(source, from).split(sep).join("/");
        const before = await lstat(from);
        const data = await header(from);
        if (!data) { skipped.push({ legacyRef, reason: "invalid_header" }); continue; }
        const candidate = join(destination, legacyRef);
        const folder = await targetFolder(destination,dirname(candidate));
        if (!beneath(destination, folder)) throw new Error("Destination session path leaves its directory");
        const staging = join(folder, ".import-" + randomUUID());
        try {
          await copyFile(from, staging);
          if (process.platform !== "win32") await chmod(staging, 0o600);
          const after = await lstat(from);
          if (after.ino !== before.ino || after.size !== before.size || after.mtimeMs !== before.mtimeMs) {
            skipped.push({ legacyRef, reason: "source_changed" });
            continue;
          }
          const hash = await digest(staging);
          let target = join(folder, basename(candidate));
          let collision = false;
          while (true) {
            try {
              await link(staging, target);
              break;
            } catch (error) {
              if (error.code !== "EEXIST") throw error;
              const current = await lstat(target);
              if (current.isFile() && current.size >= before.size && await digest(target,before.size) === hash) break;
              if (collision) throw new Error("Conflicting copy for an identical session fingerprint");
              target = join(folder, basename(candidate, ".jsonl") + "--" + hash + ".jsonl");
              collision = true;
            }
          }
          copied.push({ legacyRef, sessionRef: relative(destination, target).split(sep).join("/"), id: data.id });
        } finally {
          await rm(staging, { force: true });
        }
      }
    }
  }
  await walk(source);
  return { copied, skipped };
}
