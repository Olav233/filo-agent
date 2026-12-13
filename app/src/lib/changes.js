// Files changed by edit/write tool calls, grouped by user turn.
export function diffStats(result) {
  const diff = result?.details?.patch || result?.details?.diff;
  if (typeof diff !== "string" || !diff) return result?.details?.fileChange?.stats || null;
  let add = 0, del = 0, inHunk = false;
  for (const line of diff.split("\n")) {
    if (line.startsWith("@@")) inHunk = true;
    if (result.details.patch && !inHunk) continue;
    if (line.startsWith("+")) add++;
    else if (line.startsWith("-")) del++;
  }
  return {add,del};
}

export function resolvePath(path, cwd, home) {
  if (!path) return "";
  const full = path.replace(/^~(?=\/|$)/, () => home);
  const parts = [];
  for (const part of (full.startsWith("/") ? full : cwd + "/" + full).split("/")) {
    if (part === "..") parts.pop();
    else if (part && part !== ".") parts.push(part);
  }
  return "/" + parts.join("/");
}

export function mergeChange(file, stats) {
  for (const key of ["add","del"]) {
    file[key] = Number.isFinite(file[key]) && Number.isFinite(stats?.[key]) ? file[key] + stats[key] : null;
  }
  return file;
}

/** Map from the last assistant message of each turn to the files that turn changed. */
export function changesByTurn(messages, results, { cwd, home }) {
  const turns = new Map();
  let files = new Map(), lastAssistant = null;
  const flush = () => {
    if (lastAssistant && files.size) turns.set(lastAssistant, [...files.values()]);
    files = new Map(); lastAssistant = null;
  };
  for (const m of messages) {
    if (m.role === "user") { flush(); continue; }
    if (m.role !== "assistant") continue;
    lastAssistant = m;
    for (const b of Array.isArray(m.content) ? m.content : []) {
      if (b?.type !== "toolCall" || (b.name !== "edit" && b.name !== "write")) continue;
      const result = results[b.id];
      if (!result || result.isError) continue;
      const full = resolvePath(result.details?.fileChange?.path || b.arguments?.path, cwd, home);
      if (!full) continue;
      const prev = files.get(full) || {path:full, add:0, del:0};
      files.set(full, mergeChange(prev,diffStats(result)));
    }
  }
  flush();
  return turns;
}
