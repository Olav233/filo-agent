import { open, realpath, stat } from "node:fs/promises";
import { basename, isAbsolute, relative, sep } from "node:path";

const ATTACHMENT = /^@(?:"([^"]+)"|(\S+))$/;
const INLINE_FILE = /<file path="([^"]*)">\n[\s\S]*?\n<\/file>/g;

function trailingReferences(text) {
  const lines = text.trimEnd().split("\n");
  const paths = [];
  let index = lines.length - 1;
  for (; index >= 0; index--) {
    const match = ATTACHMENT.exec(lines[index].trim());
    const path = match?.[1] || match?.[2];
    if (!path) break;
    paths.unshift(path);
  }
  if (!paths.length || (index >= 0 && lines[index].trim())) return { body: text, paths: [] };
  return { body: lines.slice(0, Math.max(index, 0)).join("\n").trimEnd(), paths };
}

export function sourceReferences(text) {
  const inline = [...text.matchAll(INLINE_FILE)];
  for (const [index, match] of inline.entries()) {
    const body = text.slice(0, match.index);
    if (body.trim() && !/\n[ \t]*\n\s*$/.test(body)) continue;
    if (text.slice(match.index).replace(INLINE_FILE, "").trim()) continue;
    return { body: body.trimEnd(), paths: inline.slice(index).map(file => file[1].replace(/&quot;/g, '"').replace(/&amp;/g, "&")) };
  }
  return trailingReferences(text);
}

export function formatReferences(paths) {
  return paths.map(path => /\s/.test(path) ? `@"${path}"` : `@${path}`).join("\n");
}

function attachedPaths(input) {
  const text = input.filter(part => part?.type === "text").map(part => part.text).join("\n");
  const { paths } = trailingReferences(text);
  return paths.every(path => isAbsolute(path) && !path.includes("\0")) ? paths : [];
}

function inside(path, root) {
  const suffix = relative(root, path);
  return suffix !== ".." && !suffix.startsWith(".." + sep) && !isAbsolute(suffix);
}

function candidates(items) {
  const seen = new Set();
  const attachments = [];
  for (const item of items) {
    const input = Array.isArray(item.input) ? item.input : [];
    for (const path of attachedPaths(input)) {
      if (seen.has(path)) continue;
      seen.add(path);
      attachments.push({ id: "file:" + path, kind: "file", path, name: basename(path) || path });
    }
    for (const [index, part] of input.entries()) {
      if (part?.type !== "image") continue;
      const path = typeof part.sourcePath === "string" && isAbsolute(part.sourcePath) ? part.sourcePath : "";
      const name = (path && basename(path)) || (typeof part.name === "string" && basename(part.name)) || "图片";
      attachments.push({ id: `${item.id}:image:${index}`, kind: "image", path, name });
    }
  }
  return attachments;
}

async function location(path, projects, workspaceRoot) {
  if (!path) return { owner: { kind: "clipboard" } };
  try {
    const resolvedPath = await realpath(path);
    const dir = (await stat(resolvedPath)).isDirectory();
    const project = projects.find(entry => inside(resolvedPath, entry.cwd));
    const owner = project
      ? { kind: "project", id: project.id, name: project.name, path: project.cwd, dir, whole: relative(project.cwd, resolvedPath) === "" }
      : { kind: workspaceRoot && inside(resolvedPath, workspaceRoot) ? "workspace" : "external", dir };
    return { resolvedPath, owner };
  } catch {
    return { owner: { kind: "missing" } };
  }
}

export async function describeAttachments(items, projects, projectId, requested = [], workspaceRoot) {
  const ordered = [...projects.values()].sort((left, right) => right.cwd.length - left.cwd.length);
  const modifications = new Set((Array.isArray(requested) ? requested : [])
    .filter(file => file?.role === "modify" && typeof file.path === "string" && file.path).map(file => file.path));
  const files = candidates(items);
  return Promise.all(files.map(async file => {
    const { resolvedPath, owner } = await location(file.path, ordered, workspaceRoot);
    const namedImage = file.kind === "image" && file.path && modifications.has(file.name) && files.filter(item => item.name === file.name).length === 1;
    const requestedRole = modifications.has(file.path) || modifications.has(resolvedPath) || namedImage ? "modify" : "reference";
    const role = owner.id === projectId && owner.kind === "project" && requestedRole === "modify" ? "modify" : "reference";
    return { ...file, ...(resolvedPath && { resolvedPath }), owner, requestedRole, role };
  }));
}

function ownerLabel(owner) {
  if (owner.kind === "project") return `项目 ${owner.name}${owner.whole ? "（整个项目）" : ""}`;
  if (owner.kind === "clipboard") return "剪贴板";
  if (owner.kind === "workspace") return "工作区内，未登记";
  return owner.kind === "missing" ? "原路径不存在" : "未登记项目";
}

export function attachmentNotes(files) {
  if (!files.length) return "";
  return "附件归属（由核心判定）\n" + files.map(file => {
    const name = file.kind === "image" ? `图片 ${file.name}` : file.path;
    return `- ${name} · ${ownerLabel(file.owner)}`;
  }).join("\n");
}

// What the hub may read of the files attached to one message, all of them together.
const TEXT_BUDGET = 48_000;

/** The hub has no file tools, so the text of an attached file travels with the message. */
export async function attachmentTexts(files) {
  const parts = [];
  let budget = TEXT_BUDGET;
  for (const file of files) {
    if (file.kind !== "file" || !file.resolvedPath || file.owner.dir) continue;
    if (budget <= 0) { parts.push(`${file.path}：未附正文，附件总长已达上限。`); continue; }
    const handle = await open(file.resolvedPath, "r").catch(() => null);
    if (!handle) continue;
    try {
      const info = await handle.stat();
      if (!info.isFile()) continue;
      const { bytesRead, buffer } = await handle.read(Buffer.alloc(Math.min(info.size, budget)), 0, undefined, 0);
      const bytes = buffer.subarray(0, bytesRead), cut = bytesRead < info.size;
      if (bytes.includes(0)) continue;
      let text;
      // A cut can fall inside a character, which only the streaming decoder lets pass.
      try { text = new TextDecoder("utf-8", { fatal: true }).decode(bytes, { stream: cut }); } catch { continue; }
      budget -= bytesRead;
      parts.push(`<file path="${file.path}">\n${text}\n</file>${cut ? "\n（文件较长，只附了开头。）" : ""}`);
    } catch { /* An unreadable file keeps its path in the message. */ }
    finally { await handle.close(); }
  }
  return parts.length ? "附件正文\n" + parts.join("\n\n") : "";
}

export function handoffMessage(requirement, project, files) {
  const available = files.filter(file => file.resolvedPath).map(file => {
    const path = file.owner.id === project.id ? relative(project.cwd, file.resolvedPath) || "." : file.resolvedPath;
    const displayPath = sep === "\\" ? path.replaceAll("\\", "/") : path;
    return { ...file, referencePath: displayPath.replace(/\/?$/, file.owner.dir ? "/" : "") };
  });
  if (!available.length) return requirement;
  const references = available.filter(file => file.role === "reference");
  const note = references.length ? "以下附件只作参考：\n" + references.map(file =>
    `- ${file.referencePath} · ${ownerLabel(file.owner)}`).join("\n") : "";
  const paths = [...new Set(available.map(file => file.referencePath))];
  return [requirement, note, formatReferences(paths)].filter(Boolean).join("\n\n");
}
