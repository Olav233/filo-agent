import { composerDraft, mergeSelections } from "./drafts.js";
import { splitPins, splitSkillBlock } from "../../src-tauri/desktop/pins.js";

function visibleText(part) {
  const { skill, body } = splitSkillBlock(part.text);
  return skill ? ["/skill:" + skill.name, body].filter(Boolean).join(" ") : body;
}

export function queueItems(queue) {
  return ["steering", "followUp"].flatMap(kind => (queue?.[kind] || []).map(({ input }) => ({
    kind,
    text: (input || []).filter(p => p.type === "text").map(visibleText).join("\n\n"),
    images: (input || []).filter(p => p.type === "image"),
  })));
}

// The clear response, not the earlier queue preview, tells us what was still waiting at abort.
export function restoreQueue(queue, draft, role, cwd) {
  const rows = queueItems(queue);
  if (!rows.length) return null;
  // Parse before joining: a path at the end of the first row and a named
  // skill at the start of the next would otherwise become ordinary text.
  const restored = rows.map(row => composerDraft([{ type: "text", text: row.text }, ...row.images], cwd, role));
  const typed = role === "hub" ? splitPins(draft?.text) : { body: draft?.text };
  const files = [];
  for (const file of [...restored.flatMap(row => row.files), ...(draft?.files || [])]) {
    // Same-name chat attachments may be different revisions of the same file.
    if (!files.some(f => f.path === file.path && f.dir === file.dir && f.text === file.text)) files.push(file);
  }
  return {
    text: [...restored.map(row => row.text), typed.body].filter(Boolean).join("\n\n"),
    images: [...restored.flatMap(row => row.images), ...(draft?.images || [])],
    files,
    pins: mergeSelections(...restored.map(row => row.pins), draft?.pins, typed),
  };
}
