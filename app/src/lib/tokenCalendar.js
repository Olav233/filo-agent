// Calendar arithmetic uses UTC midnight for already-local day keys, including across DST.
const DAY = 86400000;
const iso = day => new Date(day * DAY).toISOString().slice(0, 10);
const dayNumber = key => Date.parse(key + "T00:00:00Z") / DAY;
const monday = day => day - ((day + 3) % 7 + 7) % 7;
export const localDay = (date = new Date()) => [date.getFullYear(), String(date.getMonth() + 1).padStart(2, "0"), String(date.getDate()).padStart(2, "0")].join("-");

export function usageSummary(days, today) {
  const dates = Object.keys(days).filter(k => days[k] > 0 && k <= today).sort();
  let total = 0, peak = 0, longest = 0, streak = 0, previous = -Infinity;
  for (const key of dates) {
    const day = dayNumber(key);
    total += days[key];
    peak = Math.max(peak, days[key]);
    streak = previous + 1 === day ? streak + 1 : 1;
    longest = Math.max(longest, streak);
    previous = day;
  }
  return { total, peak, active: dates.length, longest, current: previous === dayNumber(today) ? streak : 0 };
}

export function calendarWeeks(days, year, today, compact = false) {
  const lastDay = compact ? dayNumber(today) : dayNumber(year + "-12-31");
  const firstDay = compact ? monday(lastDay) - 15 * 7 : dayNumber(year + "-01-01");
  const weeks = [];
  for (let start = monday(firstDay); start <= lastDay; start += 7) {
    const cells = Array.from({ length: 7 }, (_, i) => {
      const key = iso(start + i);
      return { key, value: days[key] || 0, available: start + i >= firstDay && start + i <= lastDay && key <= today, inRange: start + i >= firstDay && start + i <= lastDay };
    });
    weeks.push(cells);
  }
  return weeks;
}
