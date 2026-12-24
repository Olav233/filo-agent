import { tr } from "./i18n.js";
// Markdown for model output. Model text is untrusted and the webview can call
// Tauri commands, so raw HTML is escaped, link schemes are allow-listed, and
// remote images are shown as links instead of being fetched.
import { Marked } from "marked";
import { mathExtensions } from "./math.js";
import { lineOf, pathOf } from "./fileRefs.js";
import { escapeHtml, highlight } from "./syntax.js";
export { escapeHtml, highlight };

const SAFE_URL = /^(https?:|mailto:)/i;
// A file reference: FileRefs.vue checks it on disk and makes it a link if it exists.
const fileRef = (path, inner, tag, { line, image } = {}) =>
  `<${tag} class="file-ref" data-file="${escapeHtml(path)}"${line ? ` data-line="${line}"` : ""}${image ? " data-image" : ""}>${inner}</${tag}>`;
// Picture names often hold spaces, which a path in running text may not.
function imagePath(href) {
  try { href = decodeURI(href); } catch {}
  return pathOf(href) || (/^[^:<>"|]+\.(?:png|jpe?g|gif|webp|bmp|svg)$/i.test(href) ? href : null);
}

const md = new Marked({
  extensions: mathExtensions,
  gfm: true,
  breaks: false,
  renderer: {
    html({ text }) {
      return escapeHtml(text);
    },
    code({ text, lang }) {
      const l = (lang || "").trim().split(/\s+/)[0].toLowerCase();
      return `<div class="code"><div class="code-bar"><span>${escapeHtml(l)}</span><button class="copy" type="button">${tr("复制")}</button></div><pre><code>${highlight(text, l)}</code></pre></div>`;
    },
    codespan({ text }) {
      // marked hands the code text over unescaped here.
      const path = pathOf(text);
      return path ? fileRef(path, escapeHtml(text), "code", { line: lineOf(text) }) : `<code>${escapeHtml(text)}</code>`;
    },
    link({ href, title, tokens }) {
      const inner = this.parser.parseInline(tokens);
      if (!SAFE_URL.test(href || "")) {
        const path = pathOf(href);
        return path ? fileRef(path, inner, "span", { line: lineOf(href) }) : inner;
      }
      const t = title ? ` title="${escapeHtml(title)}"` : "";
      return `<a href="${escapeHtml(href)}"${t} data-external>${inner}</a>`;
    },
    image({ href, text }) {
      if (/^data:image\//i.test(href || "")) return `<img src="${escapeHtml(href)}" alt="${escapeHtml(text)}">`;
      if (!SAFE_URL.test(href || "")) {
        // FileRefs.vue shows it once the host has found it inside the user's projects.
        const path = imagePath(href || "");
        return path ? fileRef(path, escapeHtml(text || path), "span", { image: true }) : escapeHtml(text);
      }
      return `<a href="${escapeHtml(href)}" data-external>${escapeHtml(text || href)}</a>`;
    },
  },
});

export function renderMarkdown(src, breaks = false) {
  return md.parse(src || "", { async: false, breaks });
}
