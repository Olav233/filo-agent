// Tokenize formulas before Markdown consumes backslashes and underscores.
// Code fences and code spans stay with Marked's native tokenizers.
import katex from "katex";

const openMath = /\\(?:\(|\[)|\$/;
const openBlock = /(?:^|\n) {0,3}(?:\\\[|\$\$)/;
const delimiters = [
  { open: "\\[", close: "\\]", display: true },
  { open: "$$", close: "$$", display: true },
  { open: "\\(", close: "\\)", display: false },
  { open: "$", close: "$", display: false },
];

function mathToken(source) {
  const delimiter = delimiters.find(d => source.startsWith(d.open));
  if (!delimiter) return;
  const { open, close, display } = delimiter;
  const singleDollar = open === "$";
  if (singleDollar && /\s/.test(source[1] || " ")) return;
  for (let end = open.length; end < source.length; end++) {
    if (source.startsWith(close, end)) {
      // Avoid treating a pair of prices like "$5 and $10" as a formula.
      if (singleDollar && (/\s/.test(source[end - 1]) || /\d/.test(source[end + 1] || ""))) return;
      const tex = source.slice(open.length, end).trim();
      if (!tex) return;
      // With no spaces, the next formula's opener can look like a closing
      // dollar after a price ("$12.50，计算$x$"). Keep numeric math intact.
      if (singleDollar && /^\d[\d,.]*[，。；：、！？]/.test(tex) &&
          /\S/.test(source[end + 1] || "") && source.indexOf("$", end + 1) !== -1) return;
      return { raw: source.slice(0, end + close.length), tex, display };
    }
    if (source[end] === "\\") end++;
    else if (source[end] === "\n" && !display) return;
    else if (singleDollar && source[end] === "`") return;
  }
}

function escapeText(s) {
  return s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function renderMath({ raw, tex, display }) {
  try {
    // WKWebView has native MathML layout; all rendering stays inside the app.
    const html = katex.renderToString(tex, { output: "mathml", displayMode: display, trust: false, maxSize: 20, strict: "ignore" });
    return display ? `<span class="display-math">${html}</span>` : html;
  } catch {
    return escapeText(raw.trim());
  }
}

export const mathExtensions = [
  {
    name: "blockMath", level: "block",
    start(source) { return source.search(openBlock); },
    tokenizer(source) {
      const leading = source.match(/^ {0,3}(?=\\\[|\$\$)/);
      if (!leading) return;
      const token = mathToken(source.slice(leading[0].length));
      if (!token) return;
      const size = leading[0].length + token.raw.length;
      const ending = /^[ \t]*(?:\n|$)/.exec(source.slice(size));
      if (ending) return { ...token, type: "blockMath", raw: source.slice(0, size + ending[0].length) };
    },
    renderer: renderMath,
  },
  {
    name: "inlineMath", level: "inline",
    start(source) { return source.search(openMath); },
    tokenizer(source) {
      const token = mathToken(source);
      if (token) return { ...token, type: "inlineMath" };
      // A streamed display opener must be consumed as a pair until closed.
      if (source.startsWith("$$")) return { type: "text", raw: "$$", text: "$$" };
    },
    renderer: renderMath,
  },
];
