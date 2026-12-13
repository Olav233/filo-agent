// Match Core's bounded tail. Offsets count UTF-16 code units, including discarded output.
function joinOutput(first, last) {
  const left = first?.output || "";
  const right = last.output || "";
  const end = first?.outputEnd ?? left.length;
  const outputEnd = last.outputEnd ?? end + right.length;
  const start = outputEnd - right.length;
  if (end > outputEnd || (end === outputEnd && left.length >= right.length)) return { output: left, outputEnd: end };
  const prefix = start <= end && start > end - left.length ? left.slice(0, left.length + start - end) : "";
  return { output: (prefix + right).slice(-50 * 1024), outputEnd };
}

export function mergeToolSnapshot(snapshot, newer) {
  const merged = { ...snapshot, ...newer };
  if (newer.result || newer.skipped) {
    merged.running = false;
    delete merged.output;
    delete merged.outputEnd;
  } else if (newer.output != null) Object.assign(merged, joinOutput(snapshot, newer));
  return merged;
}

export function toolEventItem(method, params, previous) {
  const item = { kind: "toolCall", id: params.itemId ?? `result-${params.turnId}-${params.toolCallId}` };
  for (const key of ["tool", "turnId", "toolCallId", "timestamp", "input", "durationMs"]) {
    if (params[key] != null) item[key] = params[key];
  }
  if (method === "tool/completed") {
    return { ...item, running: false, result: params.result, isError: params.isError, output: "", outputEnd: 0 };
  }
  if (previous?.result || previous?.skipped) return null;
  item.running = true;
  if (typeof params.partial?.text === "string") {
    Object.assign(item, joinOutput(previous, { output: params.partial.text, outputEnd: params.outputEnd }));
  }
  return item;
}

// The hub has dedicated controls for requirement drafts and questions.
const hubTools = new Set(["ask_user", "propose_requirement", "propose_new_project", "follow_up_requirement"]);
export function toolBlock(item, id) {
  const name = item.tool || item.name;
  if (!name || hubTools.has(name)) return null;
  const result = item.result;
  return {
    type: "toolCall", id, name,
    arguments: item.input,
    _raw: item.toolArgs,
    coreLive: {
      status: item.skipped || item.stopReason ? "skipped" : item.running ? "running" : "pending",
      partial: item.output ? { content: [{ type: "text", text: item.output }] } : null,
      durationMs: item.durationMs,
    },
    coreResult: result ? {
      ...result, isError: item.isError === true || result.isError === true,
      content: Array.isArray(result.content) ? result.content.filter(Boolean) : [],
    } : null,
  };
}

// Unified patches have two file labels. Inside a hunk, "---" or "+++" may
// instead be the removal or addition of a line starting with two signs.
export function patchRows(patch) {
  const lines = patch.replace(/\r?\n$/, "").split(/\r?\n/);
  const labels = lines[0].startsWith("--- ") && lines[1]?.startsWith("+++ ");
  return lines.map((t, index) => {
    if (labels && index < 2) return { t, c: "meta" };
    if (t.startsWith("@@")) return { t, c: "hunk" };
    return { t, c: t.startsWith("+") ? "add" : t.startsWith("-") ? "del" : "" };
  });
}
