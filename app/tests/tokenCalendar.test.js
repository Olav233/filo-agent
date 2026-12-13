import { expect, test } from "bun:test";
import { calendarWeeks, usageSummary } from "../src/lib/tokenCalendar.js";

test("streaks span year boundaries and finish on the last active calendar day", () => {
  const days = { "2025-12-31": 5, "2026-01-01": 9, "2026-01-03": 3 };
  expect(usageSummary(days, "2026-01-03")).toEqual({ total: 17, active: 3, peak: 9, longest: 2, current: 1 });
  expect(usageSummary(days, "2026-01-04").current).toBe(0);
  expect(usageSummary({}, "2026-01-04").total).toBe(0);
});

test("the annual calendar covers leap day and excludes adjacent years", () => {
  const days = { "2023-12-31": 99, "2024-02-29": 10 };
  const cells = calendarWeeks(days, 2024, "2025-01-01").flat().filter(c => c.available);
  expect(cells).toHaveLength(366);
  expect(cells.reduce((total,c) => total+c.value,0)).toBe(10);
  const mini = calendarWeeks(days, 2024, "2024-03-01", true);
  expect(mini).toHaveLength(16);
  expect(mini.flat().filter(c => c.available).at(-1).key).toBe("2024-03-01");
});
