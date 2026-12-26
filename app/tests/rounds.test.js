import { expect, test } from "bun:test";
import { ref, shallowRef } from "vue";
import { endedRounds, placeRounds, roundBoards, roundStates } from "../src/lib/rounds.js";
import { useTranscript } from "../src/lib/transcript.js";

const user = (itemId, text = itemId) => ({ _k: "k-" + itemId, role: "user", itemId, content: [{ type: "text", text }] });
const says = id => ({ _k: "k-" + id, role: "assistant", itemId: id, content: [{ type: "text", text: id }] });
const report = (itemId, id, summary) => user(itemId, `项目回报 ${id}\nCrab · Page\n\n${summary}`);
const round = (id, key, status, more = {}) => ({ id, cardKey: `${id}:${key}`, status, title: "Page", project: { name: "Crab" }, ...more });
const keys = result => result.messages.map(m => m.round ?? m._k);

test("a card stands under its message, after what the hub said, and the report lands in it", () => {
  const cache = new Map();
  const place = (messages, cards) => placeRounds(messages, cards, "hub", cache);
  const said = [user("q1"), says("a1"), user("q2"), says("a2")];
  const live = place(said, [round("r1", "initial", "running", { anchorItemId: "q1" }), round("r2", "initial", "queued", { anchorItemId: "q1" })]);
  expect(keys(live)).toEqual(["k-q1", "k-a1", "r1:initial", "r2:initial", "k-q2", "k-a2"]);
  expect(live.messages[2]).toMatchObject({ role: "user", content: [], itemId: undefined });
  // The hub is still writing: its words stay above the card.
  expect(keys(place([user("q1")], [round("r1", "initial", "running", { anchorItemId: "q1" })]))).toEqual(["k-q1", "r1:initial"]);

  // The report is filed at the end, a moment before the requirement names it. It never shows twice.
  const filed = [...said, report("rep", "r1", "Built.")];
  const pending = place(filed, [round("r1", "initial", "done", { anchorItemId: "q1", summary: "Built.", delivery: "pending" })]);
  const done = place(filed, [round("r1", "initial", "done", { anchorItemId: "q1", summary: "Built.", delivery: "submitted", reportItemId: "rep" })]);
  for (const result of [pending, done]) {
    expect(keys(result)).toEqual(["k-q1", "k-a1", "r1:initial", "k-q2", "k-a2"]);
    expect(result.messages[2]).toMatchObject({ _k: live.messages[2]._k, itemId: "rep", content: filed.at(-1).content });
    expect(result.targets.get("r1:initial")).toBe(live.messages[2]._k);
  }
  expect(done.messages[2]).toBe(pending.messages[2]);
});

test("a retry takes over the failed card, also one whose report was filed before cards", () => {
  const failed = more => round("r1", "initial", "failed", { summary: "HTTP 400", delivery: "submitted", reportItemId: "rep", ...more });
  const again = (status, more) => round("r1", "follow:f1", status, { retry: true, ...more });
  const messages = [user("q1"), report("rep", "r1", "HTTP 400"), user("q2"), says("a2")];
  const placed = placeRounds(messages, [failed({ anchorItemId: "q1" }), again("running", { anchorItemId: "q1" })], "hub");
  expect(keys(placed)).toEqual(["k-q1", "r1:follow:f1", "k-q2", "k-a2"]);
  expect(placed.targets.get("r1:initial")).toBe(placed.targets.get("r1:follow:f1"));
  // An old round has no place of its own: its report stays where it is until it is retried.
  expect(placeRounds(messages, [failed()], "hub").messages).toBe(messages);
  const old = placeRounds([...messages, report("rep2", "r1", "Built.")],
    [failed(), again("done", { anchorItemId: "rep", summary: "Built.", delivery: "submitted", reportItemId: "rep2" })], "hub");
  expect(keys(old)).toEqual(["k-q1", "r1:follow:f1", "k-q2", "k-a2"]);
  expect(old.messages[1].itemId).toBe("rep2");
});

test("a card waits at the end until a busy hub has filed the message it answers", () => {
  const messages = [user("q1"), says("a1")];
  expect(keys(placeRounds(messages, [round("r1", "follow:f", "running")], "hub"))).toEqual(["k-q1", "k-a1", "r1:follow:f"]);
  // One that ended without a report shows what is known; without a place it is left to the list.
  const cut = round("r1", "initial", "interrupted", { anchorItemId: "q1", summary: "", delivery: "unavailable" });
  expect(placeRounds(messages, [cut], "hub").messages.at(-1).content[0].text).toBe("项目回报 r1\nCrab · Page\n\n");
  expect(placeRounds(messages, [{ ...cut, anchorItemId: undefined }], "hub").messages).toBe(messages);
  // Nothing is shown before the conversation itself was read.
  expect(placeRounds([], [round("r1", "initial", "running")], "hub").messages).toEqual([]);
});

test("cards end the turn above them without ending the answer still being written", () => {
  const messages = shallowRef(placeRounds([user("q1"), says("a1")], [round("r1", "initial", "running", { anchorItemId: "q1" })], "hub").messages);
  const feed = useTranscript(messages, ref(true), () => ({ fold: true }));
  expect(feed.value.groups.map(group => [group.messages.length, group.running])).toEqual([[2, true], [1, false]]);
  expect(feed.value.groups[1].navigation.value).toEqual([]);
});

test("only a round that ended on its own is news", () => {
  const row = (status, followUps) => [{ id: "r1", title: "Page", project: { name: "Crab" }, hubThreadId: "hub", status, followUps }];
  const news = (before, now) => endedRounds(roundStates(before), roundStates(now)).map(entry => [entry.cardKey, entry.status, entry.label]);
  expect(news([], row("done"))).toEqual([]);
  expect(news(row("running"), row("done"))).toEqual([["r1:initial", "done", "Crab · Page"]]);
  expect(news(row("running"), row("stopped"))).toEqual([]);
  const follow = status => [{ ...row(status, [{ id: "f", title: "Sources", hubThreadId: "hub", status }])[0], initialResult: { status: "done" } }];
  expect(news(follow("running"), follow("failed"))).toEqual([["r1:follow:f", "failed", "Crab · Sources"]]);
});

test("cards right after each other share a board, words between them part them", () => {
  const at = key => ({ _k: key, role: "user", round: "r:" + key });
  const board = messages => { const boards = roundBoards(messages); return messages.map(m => boards.get(m) ?? ""); };
  expect(board([user("q"), at("a"), at("b"), at("c"), says("x")])).toEqual(["", "first", "middle", "last", ""]);
  expect(board([at("a"), says("x"), at("b"), at("c")])).toEqual(["", "", "first", "last"]);
});
