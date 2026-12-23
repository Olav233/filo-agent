import { expect, test } from "bun:test";
import { dayGroups } from "../src/lib/dayGroups.js";

test("rows fall into calendar days, keep their order and leave no empty group", () => {
  const now = new Date(2026, 11, 22, 9).getTime();
  const at = (day, hour) => new Date(2026, 11, day, hour).getTime();
  const rows = [
    { id: "running", time: Infinity }, { id: "morning", time: at(22, 0) }, { id: "late", time: at(21, 23) },
    { id: "week", time: at(16, 12) }, { id: "old", time: at(1, 12) - 60 * 86400000 }, { id: "unknown", time: undefined },
  ];
  const groups = dayGroups(rows, row => row.time, text => text, now);
  expect(groups.map(group => [group.label, group.recent, group.rows.map(row => row.id)])).toEqual([
    ["今天", true, ["running", "morning"]], ["昨天", true, ["late"]], ["7 天内", false, ["week"]], ["更早", false, ["old", "unknown"]],
  ]);
});
