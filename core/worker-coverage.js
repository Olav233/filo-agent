// Only a lead with an explicit assignment opts in. Never interpret arbitrary
// report prose, resolve paths or grant access based on a worker's answer.
const marker = "FILO_COVERAGE ";
const validKey = s => typeof s === "string" && s.trim() === s && s.length > 0 &&
  [...s].length <= 80 && !/[\u0000-\u001f\u007f]/.test(s);

export const expectedKeysSchema = {
  type: "array", minItems: 1, maxItems: 16, uniqueItems: true,
  items: { type: "string", minLength: 1, maxLength: 80 },
  description: "本任务逐项核对的稳定编号，如分支 ID。",
};

export function validAssignment(keys) {
  return Array.isArray(keys) && keys.length >= 1 && keys.length <= 16 &&
    keys.every(validKey) && new Set(keys).size === keys.length;
}

export function checklist(keys) {
  return keys ? "\n\n本任务核对编号 " + JSON.stringify(keys) +
    "。报告末尾另起一行写 " + marker + '[["编号","实际关联键","来源路径"],...]。' +
    "逐项填本次成功 read 的原始 path，未查到就留缺，不猜测。正文写明对应值和位置。" : "";
}

function parseRows(text) {
  const line = text.trimEnd().split("\n").at(-1).trim();
  if (!line.startsWith(marker) || Buffer.byteLength(line) > 16 * 1024) return;
  let rows;
  try { rows = JSON.parse(line.slice(marker.length)); } catch { return; }
  if (Array.isArray(rows) && rows.length <= 32 && rows.every(row =>
    Array.isArray(row) && row.length === 3 && validKey(row[0]) && validKey(row[1]) &&
    typeof row[2] === "string")) return rows;
}

// The worker thread is unique to this assignment. Include successful nested
// reads, never a sibling's reads, failed attempts or just proposed calls.
export function checkCoverage(expected, body, items, reports) {
  const rows = parseRows(body);
  if (!rows) return { hint: "无法核对清单，按派发编号补查原文。" };
  const paths = new Set();
  for (const item of items) {
    if (item.kind === "toolCall" && item.tool === "read" && item.isError === false) paths.add(item.input?.path);
  }
  const ids = new Set(), keys = new Set(), missing = new Set(expected);
  for (const report of reports) {
    for (const [id,key] of report.coverage ?? []) {
      ids.add(id);
      keys.add(key);
    }
  }
  const outside = new Set(), repeated = new Set(), aliases = new Set(), unseen = new Set();
  for (const [id,key,path] of rows) {
    missing.delete(id);
    if (!expected.includes(id)) outside.add(id);
    if (ids.has(id)) repeated.add(id);
    if (keys.has(key)) aliases.add(key);
    if (!path || !paths.has(path)) unseen.add(id);
    ids.add(id);
    keys.add(key);
  }
  const issues = [["缺项",missing],["重复编号",repeated],["重复关联键",aliases],
    ["清单外",outside],["无成功读取的编号",unseen]].filter(([,set])=>set.size);
  const hint = issues.length ? "请核对原文。" + issues.map(([label,set])=>label + JSON.stringify([...set])).join("，") : "";
  return { hint, coverage: rows.map(([id,key])=>[id,key]) };
}
