import { reactive } from "vue";
import { invoke } from "@tauri-apps/api/core";
import { openPath } from "@tauri-apps/plugin-opener";
import { tr } from "./i18n.js";
import { coreToast } from "./coreDesktop.js";
import { fileKind } from "./fileRefs.js";

// The file card beside the conversation. It only ever shows files: nothing here writes one.
const TABS = 6;
const IMAGES = new Set(["png", "jpg", "jpeg", "gif", "webp", "bmp", "ico", "svg"]);
const extension = path => (/\.([^./\\]+)$/.exec(path)?.[1] || "").toLowerCase();

/** "image", "markdown", "pdf" or "text"; null for what only another app can show. */
export function previewKind(path, dir) {
  const ext = extension(path);
  if (dir) return null;
  if (IMAGES.has(ext)) return "image";
  if (ext === "md" || ext === "markdown") return "markdown";
  const kind = fileKind(path, false);
  return kind === "pdf" ? "pdf" : kind === "text" || kind === "web" ? "text" : null;
}

// tabs: { key, path?, name, kind, line?, src? }. An image sent with a message has only its data.
export const preview = reactive({ tabs: [], active: "", asked: 0 });

function show(tab) {
  const at = preview.tabs.findIndex(entry => entry.key === tab.key);
  if (at >= 0) preview.tabs[at] = { ...preview.tabs[at], ...tab };
  else preview.tabs = [...preview.tabs, tab].slice(-TABS);
  preview.active = tab.key;
  // Asking again for the file on screen reads it again and goes to its line again.
  preview.asked += 1;
}
export const openOutside = path => openPath(path).catch(e => coreToast(tr("无法打开：{0}", e?.message || e), "error"));
/** Shows a file here when it can be shown, else hands it to its own app. */
export function openFile(path, { dir = false, line = null } = {}) {
  const kind = previewKind(path, dir);
  if (!kind) return openOutside(path);
  show({ key: path, path, name: path.split(/[/\\]/).pop(), kind, line });
}
export function openImage(image) {
  if (image.sourcePath) return openFile(image.sourcePath);
  const src = `data:${image.mimeType};base64,${image.data}`;
  show({ key: `image:${image.name || ""}:${image.data.length}:${image.data.slice(-48)}`, name: image.name || tr("图片"), kind: "image", src });
}
export function closeTab(key) {
  const at = preview.tabs.findIndex(tab => tab.key === key);
  if (at < 0) return;
  preview.tabs.splice(at, 1);
  if (preview.active === key) preview.active = (preview.tabs[at] ?? preview.tabs.at(-1))?.key ?? "";
}
export function closePreview() { preview.tabs = []; preview.active = ""; }

export const readPreview = path => invoke("preview_read_file", { path });

// Images a message shows by itself. The host answers only for the user's projects and workspace.
const inline = new Map();
export function inlineImage(path) {
  let loading = inline.get(path);
  if (!loading) {
    loading = invoke("preview_inline_image", { path }).then(image => `data:${image.mimeType};base64,${image.data}`);
    inline.set(path, loading);
    loading.catch(() => inline.delete(path));
    if (inline.size > 24) inline.delete(inline.keys().next().value);
  }
  return loading;
}
export const forgetInlineImages = () => inline.clear();
