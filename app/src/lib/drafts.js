import { shallowReactive } from "vue";
import { absolutePath, splitAttachments } from "./attachments.js";
import { emptyPins, splitPins } from "../../src-tauri/desktop/pins.js";

// Unsent composer content (text, images, files, hub pins), kept per conversation for the app's run.
// A conversation with no messages yet is "new" in its folder: a restart gives it another session id,
// and a mode switch or a new conversation makes another one, yet each should find the same draft.
// Only membership is needed by the sidebar. Leave file and image payloads untouched.
export const drafts = shallowReactive(new Map());

// Several reads can finish in any order, including after navigation to another composer.
const reads = shallowReactive(new Map());
export const loadingAttachments = key => reads.has(key);
export function beginAttachmentRead(key) {
  reads.set(key, (reads.get(key) || 0) + 1);
  return () => {
    const remaining = reads.get(key) - 1;
    if (remaining) reads.set(key, remaining);
    else reads.delete(key);
  };
}

/** The same project may have two drafts when an earlier first send failed in the background.
 *  Prefer the open one, then the newest available one. Never merge their contents. */
export function reusableDraft(rows, role, projectId, selectedId, busy) {
  let latest;
  for (const row of rows) {
    if (row.role !== role || (role === "act" && row.projectId !== projectId) || busy(row.threadId)) continue;
    if (row.threadId === selectedId) return row;
    latest = row;
  }
  return latest;
}

export const newDraftKey = cwd => JSON.stringify([cwd, "new"]);

/** The draft key of the conversation on screen. */
export const draftKeyOf = s => (s.messages?.length || (s.sessionId && s.sessionId === s.ideaDraftSession)) ? JSON.stringify([s.cwd, s.sessionId || s.sessionFile]) : newDraftKey(s.cwd);

// A chat's inline files are snapshots. Only path references need the original
// working directory. Skill and MCP prefixes are removable pins in the hub.
export function composerDraft(input, cwd, role) {
  const parts = Array.isArray(input) ? input : [];
  const text = parts.filter(part => part?.type === "text").map(part => part.text || "").join("\n");
  const images = parts.filter(part => part?.type === "image" && part.data).map(part => ({
    type: "image",
    data: part.data,
    mimeType: part.mimeType,
    ...(part.name ? { name: part.name } : {}),
    ...(part.sourcePath ? { sourcePath: part.sourcePath } : {}),
  }));
  const parsed = splitAttachments(text);
  // A chat can contain literal @names. Projects can discuss inline XML. Only
  // undo the attachment encoding the composer actually used for this role.
  const { body, paths, inline } = (role === "chat" ? parsed.inline.length : !parsed.inline.length)
    ? parsed : { body: text, inline: [], paths: [] };
  const files = inline.length
    ? inline.map(file => ({ path: file.path, dir: false, size: new Blob([file.text]).size, text: file.text }))
    : paths.map(path => ({ path: absolutePath(path, cwd).replace(/\/$/, ""), dir: path.endsWith("/"), size: 0 }));
  const { body: draftText, ...pins } = role === "hub" ? splitPins(body) : { body, ...emptyPins() };
  return { text: draftText, images, files, pins };
}

export function mergeSelections(...selections) {
  const unique = key => [...new Set(selections.flatMap(selection => selection?.[key] || []))];
  return { skills: unique("skills"), mcp: unique("mcp") };
}
