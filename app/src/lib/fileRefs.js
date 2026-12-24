// File paths in model text (`src/app.js`, [index.html](./index.html)) are marked
// by the Markdown renderer as file references. FileRefs.vue resolves them to
// absolute paths on disk; only those that exist look and act like links.

const EXT = /\.[A-Za-z][A-Za-z0-9]{0,9}$/;
const BAD = /[(){}<>=,;|"'*?`$\\[\]]/;

/** The path part of a reference: no `file://`, no `:line:col` or `#L12` suffix. Null when it is not a path. */
export function pathOf(text) {
  let t = String(text || "").trim();
  if (!t || t.length > 400) return null;
  if (/^file:\/\//i.test(t)) { try { t = decodeURIComponent(t.slice(7)); } catch { return null; } }
  else if (!/^[a-z]:[/\\]/i.test(t) && /^[a-z][a-z0-9+.-]*:/i.test(t)) return null; // other schemes
  if (/^(?:\/?[a-z]:[/\\]|\\\\)/i.test(t)) t = t.replace(/^\/(?=[a-z]:)/i, "").replaceAll("\\", "/");
  t = t.replace(/#L\d+(-L?\d+)?$/, "").replace(/:\d+(:\d+)?$/, "");
  const absolute = /^[a-z]:\//i.test(t) || t.startsWith("/") || t.startsWith("~/");
  if (!absolute && /\s/.test(t)) return null; // relative paths with spaces read too much like prose
  if (BAD.test(t) || t.startsWith("-") || /^\.+$/.test(t) || /^[\d.]+$/.test(t)) return null;
  const last = t.replace(/\/+$/, "").split("/").pop() || "";
  if (!t.includes("/") && !EXT.test(last)) return null;
  if (!/[A-Za-z一-鿿]/.test(t)) return null;
  return t;
}

/** The line a reference names: `a.js:42`, `a.js:42:7` or `a.js#L42`. */
export function lineOf(text) {
  const found = /(?:#L(\d+)(?:-L?\d+)?|[^:/\\]:(\d+)(?::\d+)?)$/.exec(String(text || "").trim());
  return Number(found?.[1] ?? found?.[2]) || null;
}

const join = (base, rel) => (base.replace(/\/+$/, "") + "/" + rel.replace(/^\.\//, "")).replace(/\/\.\//g, "/");
function normalize(p) {
  p = p.replaceAll("\\", "/");
  const root = p.match(/^(?:[a-z]:\/|\/\/[^/]+\/[^/]+\/?)/i)?.[0] || "/";
  const out = [];
  p = p.slice(root.length);
  for (const part of p.split("/")) {
    if (part === "..") out.pop();
    else if (part && part !== ".") out.push(part);
  }
  return root + out.join("/") + (p.endsWith("/") && out.length ? "/" : "");
}

/**
 * Where a reference could live, most likely first: the message's own base
 * (a project report), the open project, the workspace root. Other projects are
 * tried last and count only when exactly one of them has the file.
 */
export function candidates(path, { base = "", cwd = "", root = "", home = "", projects = [] } = {}) {
  if (/^[a-z]:\//i.test(path) || path.startsWith("/")) return { first: [normalize(path)], others: [] };
  if (path.startsWith("~/")) return { first: home ? [normalize(join(home, path.slice(2)))] : [], others: [] };
  const uniq = list => [...new Set(list.filter(Boolean))];
  const first = uniq([base, cwd, root]).map(b => normalize(join(b, path)));
  const others = uniq(projects).filter(p => ![base, cwd, root].includes(p)).map(b => normalize(join(b, path)));
  return { first, others };
}

/**
 * Resolve references to absolute paths that exist: { [key]: { path, dir } | null }.
 * refs: [{ key, path, base }]; inspect(paths) → [{ path, exists, dir }].
 */
export async function resolveRefs(refs, ctx, inspect) {
  const plans = refs.map(r => ({ r, ...candidates(r.path, { ...ctx, base: r.base }) }));
  const all = [...new Set(plans.flatMap(p => [...p.first, ...p.others]))];
  const found = new Map((all.length ? await inspect(all) : []).filter(i => i.exists).map(i => [i.path, i]));
  const out = {};
  for (const { r, first, others } of plans) {
    const hit = first.find(p => found.has(p));
    const elsewhere = others.filter(p => found.has(p));
    const path = hit || (elsewhere.length === 1 ? elsewhere[0] : null);
    out[r.key] = path ? { path, dir: !!found.get(path).dir } : null;
  }
  return out;
}

/** Apps offered under 打开方式, shown when installed. Names are what `open -a` takes (and the opener scope allows). */
export const OPEN_WITH = [
  { name: "Visual Studio Code", app: "/Applications/Visual Studio Code.app", kinds: ["text", "dir"] },
  { name: "Cursor", app: "/Applications/Cursor.app", kinds: ["text", "dir"] },
  { name: "Zed", app: "/Applications/Zed.app", kinds: ["text", "dir"] },
  { name: "Sublime Text", app: "/Applications/Sublime Text.app", kinds: ["text", "dir"] },
  { name: "Xcode", app: "/Applications/Xcode.app", kinds: ["text"] },
  { name: "TextEdit", label: "文本编辑", app: "/System/Applications/TextEdit.app", kinds: ["text"] },
  { name: "Safari", app: "/Applications/Safari.app", kinds: ["web", "image", "pdf"] },
  { name: "Google Chrome", app: "/Applications/Google Chrome.app", kinds: ["web", "image", "pdf"] },
  { name: "Preview", label: "预览", app: "/System/Applications/Preview.app", kinds: ["image", "pdf"] },
];

/** What kind of file it is, for 打开方式 and 复制文件内容. */
export function fileKind(path, dir) {
  if (dir) return "dir";
  const ext = (path.match(/\.([^./]+)$/)?.[1] || "").toLowerCase();
  if (["html", "htm", "svg"].includes(ext)) return "web";
  if (["png", "jpg", "jpeg", "gif", "webp", "bmp", "tiff", "heic", "ico"].includes(ext)) return "image";
  if (ext === "pdf") return "pdf";
  if (["zip", "gz", "tgz", "dmg", "docx", "xlsx", "pptx", "mp4", "mov", "mp3", "wav", "woff", "woff2", "ttf", "otf", "exe", "bin", "o", "a", "so", "dylib", "jar", "class", "sqlite", "db"].includes(ext)) return "binary";
  return "text";
}
export const appsFor = (kind, installed) => OPEN_WITH.filter(a => installed.has(a.app) && (a.kinds.includes(kind) || (kind === "web" && a.kinds.includes("text"))));
