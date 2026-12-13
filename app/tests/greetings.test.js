import { expect, test } from "bun:test";
import { GREETINGS, pickGreeting } from "../src/lib/greetings.js";

const { WORKDAY, WEEKEND, HOLIDAY, MAKEUP, PRE_HOLIDAY, HOLIDAY_LAST_DAY } = GREETINGS;
// Local time, as the app sees it.
const at = (date, hour, minute = 0) => {
  const [y, m, d] = date.split("-").map(Number);
  return new Date(y, m - 1, d, hour, minute);
};
const slot = (slots, i) => slots[i].lines;

test("workdays use the line set of the time slot", () => {
  expect(slot(WORKDAY, 0)).toContain(pickGreeting(at("2027-03-10", 8)));
  expect(slot(WORKDAY, 2)).toContain(pickGreeting(at("2027-03-10", 12, 30)));
  expect(slot(WORKDAY, 4)).toContain(pickGreeting(at("2027-03-10", 18)));
});

test("a day starts at 06:00, so after midnight is still the night before", () => {
  // Saturday 01:00 belongs to Friday night, Monday 01:00 to Sunday night.
  expect(slot(WORKDAY, 6)).toContain(pickGreeting(at("2027-03-13", 1)));
  expect(slot(WEEKEND, 3)).toContain(pickGreeting(at("2027-03-15", 1)));
});

test("weekends use the weekend slots", () => {
  expect(slot(WEEKEND, 0)).toContain(pickGreeting(at("2027-03-13", 9)));
  expect(slot(WEEKEND, 2)).toContain(pickGreeting(at("2027-03-14", 20)));
});

test("a line holds for the whole slot and changes the next day, without repeating for five days", () => {
  expect(pickGreeting(at("2027-03-10", 6))).toBe(pickGreeting(at("2027-03-10", 9, 59)));
  const week = ["2027-03-08", "2027-03-09", "2027-03-10", "2027-03-11", "2027-03-12"].map(d => pickGreeting(at(d, 8)));
  expect(new Set(week).size).toBe(5);
});

test("public holidays use their own lines", () => {
  expect(HOLIDAY.春节).toContain(pickGreeting(at("2027-02-07", 10)));
  expect(HOLIDAY.国庆).toContain(pickGreeting(at("2027-10-03", 15)));
  // One-day holidays keep their own lines instead of the last-day ones.
  expect(HOLIDAY.端午).toContain(pickGreeting(at("2027-06-09", 10)));
  expect(HOLIDAY.中秋).toContain(pickGreeting(at("2027-09-15", 21)));
  // Unknown names fall back to the generic holiday lines.
  const calendar = { holidays: [{ name: "公司年假", from: "2027-03-10", to: "2027-03-12" }], makeupWorkdays: [] };
  expect(HOLIDAY.默认).toContain(pickGreeting(at("2027-03-10", 10), calendar));
});

test("the last day of a longer break gets the back-to-work lines", () => {
  for (const day of ["2027-01-03", "2027-02-13", "2027-04-05", "2027-05-05", "2027-10-07"]) {
    expect(HOLIDAY_LAST_DAY).toContain(pickGreeting(at(day, 14)));
  }
  // Still the holiday at 01:00 the next morning.
  expect(HOLIDAY_LAST_DAY).toContain(pickGreeting(at("2027-10-08", 1)));
});

test("the workday before a holiday gets the pre-holiday lines", () => {
  for (const day of ["2026-12-31", "2027-02-04", "2027-04-02", "2027-04-30", "2027-06-08", "2027-09-14", "2027-09-30"]) {
    expect(PRE_HOLIDAY).toContain(pickGreeting(at(day, 15)));
  }
});

test("makeup workdays on weekends get the makeup lines", () => {
  for (const day of ["2027-01-31", "2027-02-14", "2027-05-08", "2027-09-26", "2027-10-09"]) {
    expect(MAKEUP).toContain(pickGreeting(at(day, 10)));
  }
});

test("every hour of the day has a line", () => {
  for (let h = 0; h < 24; h++) {
    expect(typeof pickGreeting(at("2027-03-10", h))).toBe("string");
    expect(typeof pickGreeting(at("2027-03-13", h))).toBe("string");
  }
});
