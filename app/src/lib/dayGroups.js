/** Splits rows, already in order, into 今天 / 昨天 / 7 天内 / 30 天内 / 更早 and drops empty groups.
 *  timeOf returns milliseconds; Infinity keeps a row in the first group, an unknown time goes last. */
export function dayGroups(rows, timeOf, tr, now = Date.now()) {
  const start = new Date(now); start.setHours(0, 0, 0, 0);
  const day = 86400000, today = start.getTime();
  const bounds = [[tr('今天'), today], [tr('昨天'), today - day], [tr('7 天内'), today - 7 * day], [tr('30 天内'), today - 30 * day], [tr('更早'), -Infinity]];
  const groups = bounds.map(([label], index) => ({ label, recent: index < 2, rows: [] }));
  for (const row of rows) {
    const time = timeOf(row);
    const index = bounds.findIndex(([, from]) => time >= from);
    groups.at(index).rows.push(row);
  }
  return groups.filter(group => group.rows.length);
}
