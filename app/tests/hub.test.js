// What the hub model is told after the app answers one of its cards.
import { expect, test } from "bun:test";
const { decisionText } = await import("../src-tauri/desktop/hub.js");

test("the hub learns whether a card was confirmed or dispatched automatically", () => {
  const project = { name: "backend", path: "/w/backend" };
  expect(decisionText(JSON.stringify({ action: "start", id: "r1", project }))).toStartWith("用户已确认");
  expect(decisionText(JSON.stringify({ action: "start", id: "r1", project, auto: true }))).toStartWith("app 已按设置自动派发");
  expect(decisionText(JSON.stringify({ action: "sent", id: "r1", project, auto: true }))).toContain("已按设置自动交给需求 r1");
  expect(decisionText(JSON.stringify({ action: "sent", id: "r1", project }))).toContain("补充已交给需求 r1");
});
