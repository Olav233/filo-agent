import { expect, test } from "bun:test";
import { ref, shallowRef } from "vue";
import { unshownTurnError, useTranscript } from "../src/lib/transcript.js";

test("a live body and new tail items leave history projections intact", () => {
  const live = ref(true);
  const body = ref("first");
  let reads = 0;
  const first = { _k: "1", role: "user", content: "Question" };
  const messages = shallowRef([first, { _k:"2", role:"assistant",
    get content() { reads++; return [{ type:"text", text:"Answer" }]; } },
    { _k:"3", role:"user", content:"More" },
    { _k:"4", role:"assistant", get content() { return [{type:"text", text:body.value}]; } }]);
  const feed = useTranscript(messages,live,() => ({compact:true,fold:true}));
  const history = feed.value.groups[0];
  expect(history.plan.value.actions.size).toBe(1);
  expect(history.navigation.value[0].answer).toBe("Answer");
  const before = reads;
  body.value = "second";
  expect(feed.value.groups[1].navigation.value[0].answer).toBe("second");
  messages.value = [...messages.value, { _k:"5", role:"assistant", content:[{type:"text",text:"Done"}] }];
  expect(feed.value.groups[0]).toBe(history);
  expect(feed.value.groups[0].plan.value.actions.size).toBe(1);
  expect(feed.value.groups[1].plan.value.actions.size).toBe(0);
  live.value = false;
  expect(feed.value.groups[1].plan.value.actions.size).toBe(1);
  expect(reads).toBe(before);
  messages.value = [{...first,content:"Replaced"},...messages.value.slice(1)];
  expect(feed.value.groups[0].navigation.value[0].question).toBe("Replaced");
});

test("a turn's failure is told once: by the answer it left, else below the messages", () => {
  const error = { text: "HTTP 400" }, asked = { role: "user", itemId: "u2" }, failed = { role: "assistant", stopReason: "error" };
  expect(unshownTurnError(null, [asked])).toBeNull();
  expect(unshownTurnError(error, [asked])).toBe(error);
  expect(unshownTurnError(error, [asked, failed])).toBeNull();
  // Folded away it says nothing, and an earlier round's failure is not this one's.
  expect(unshownTurnError(error, [asked, failed], () => false)).toBe(error);
  expect(unshownTurnError(error, [failed, asked])).toBe(error);
});
