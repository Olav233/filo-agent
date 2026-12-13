// A message paragraph can span several Markdown text nodes. Return DOM offsets in
// the original strings, since changing case first can change their UTF-16 length.
export function* findTextSpans(parts, term) {
  if (!term) return;
  const literal = term.replace(/[.*+?^$()|[\]{}\\]/g, "\\$&");
  const pattern = new RegExp(literal, "giu");
  let index = 0, base = 0;
  for (const match of parts.join("").matchAll(pattern)) {
    while (base + parts[index].length <= match.index) base += parts[index++].length;
    const start = index, offset = match.index - base;
    const end = match.index + match[0].length;
    while (base + parts[index].length < end) base += parts[index++].length;
    yield [start, offset, index, end - base];
  }
}

function* textRuns(root) {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let block, nodes = [];
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const parent = node.parentElement;
    const next = parent.closest("button, .find-skip, script, style, .katex-mathml, math annotation") ? null :
      parent.closest("p, div, pre, li, h1, h2, h3, h4, h5, h6, th, td, summary, blockquote") || root;
    if (next !== block && nodes.length) {
      yield nodes;
      nodes = [];
    }
    block = next;
    if (block) nodes.push(node);
  }
  if (nodes.length) yield nodes;
}

export function* findRanges(root, term) {
  for (const nodes of textRuns(root)) {
    for (const [first, from, last, to] of findTextSpans(nodes.map(n => n.data), term)) {
      const range = new Range();
      range.setStart(nodes[first], from);
      range.setEnd(nodes[last], to);
      yield range;
    }
  }
}
