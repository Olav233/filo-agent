import { invoke } from "@tauri-apps/api/core";
import workerUrl from "pdfjs-dist/legacy/build/pdf.worker.min.mjs?url";
import { tr } from "./i18n.js";

// Loaded with the first PDF. The legacy build runs on the oldest WebKit the app supports.
let library = null;
const load = () => library ??= import("pdfjs-dist/legacy/build/pdf.min.mjs").then(pdfjs => {
  pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;
  return pdfjs;
}).catch(e => { library = null; throw e; });

// Tells whether a file read again is still the one on screen.
function fingerprint(bytes) {
  let hash = bytes.length;
  for (let i = 0; i < bytes.length; i++) hash = Math.imul(hash ^ bytes[i], 16777619);
  return hash;
}
/** Opens a PDF of this computer: { document, TextLayer, mark, close() }; null while it is still the `known` one. */
export async function openPdf(path, known = null) {
  const [pdfjs, read] = await Promise.all([load(), invoke("preview_read_pdf", { path })]);
  const bytes = new Uint8Array(read), mark = fingerprint(bytes);
  if (mark === known) return null;
  const files = name => new URL(`pdfjs/${name}/`, document.baseURI).href; // see vite.config.js
  const task = pdfjs.getDocument({
    data: bytes,
    cMapUrl: files("cmaps"), standardFontDataUrl: files("standard_fonts"), wasmUrl: files("wasm"),
    // The window's policy allows neither WebAssembly nor a worker's own requests.
    useWasm: false, useWorkerFetch: false,
  });
  try {
    return { document: await task.promise, TextLayer: pdfjs.TextLayer, mark, close: () => task.destroy().catch(() => {}) };
  } catch (e) {
    task.destroy().catch(() => {});
    throw new Error(e?.name === "PasswordException" ? tr("这份 PDF 有密码，请用其他应用打开。") : tr("无法读取这份 PDF。"));
  }
}
