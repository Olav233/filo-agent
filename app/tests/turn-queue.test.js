import { expect, test } from "bun:test";
import { queueItems, restoreQueue } from "../src/lib/turnQueue.js";

test("clearing queued inputs preserves images, named commands and the newer unsent draft", () => {
  const rest = { files: [], pins: { skills: [], mcp: [] } };
  const image = { type:"image", mimeType:"image/png", data:"fixture", name:"a.png" };
  const q = { steering:[{input:[{type:"text",text:'<skill name="inspect" location="a">\nbody\n</skill>\n\nthis'}, image]}],
    followUp:[{input:[{type:"text",text:"later"}]}] };
  expect(queueItems(q).map(x=>x.kind)).toEqual(["steering","followUp"]);
  expect(restoreQueue(q, {text:"draft",images:[image]})).toEqual({...rest,text:"/skill:inspect this\n\nlater\n\ndraft",images:[image,image]});
  expect(restoreQueue({}, {text:"draft"})).toBeNull();
  expect(restoreQueue({steering:[{input:[image]}]})).toEqual({...rest,text:"",images:[image]});
});

const text = text => ({ type: "text", text });
const row = (...input) => ({ input });
const image = { type: "image", sourcePath: "/ws/A/图.png", name: "图.png", data: "YWJj", mimeType: "image/png" };

test("hub recovery restores each row before merging the newer draft", () => {
  const queue = {
    steering: [row(text('/skill:review /mcp:foo\n第一条\n\n@"/ws/A/文 档.md"'), { ...image, displayOnly: true })],
    followUp: [row(text("/mcp:foo /skill:check\n第二条\n\n@/ws/A/src/")), row(text('/mcp:bar 末条\n\n@"/ws/A/文 档.md"'))],
  };
  const draft = { text: "尚未发送", images: [image], files: [{ path: "/ws/B/b.md", dir: false, size: 5 }],
    pins: { skills: ["review", "plan"], mcp: ["db"] } };
  const original = structuredClone([queue, draft]);
  expect(restoreQueue(queue, draft, "hub", "/ws")).toEqual({
    text: "第一条\n\n第二条\n\n末条\n\n尚未发送", images: [image, image],
    pins: { skills: ["review", "check", "plan"], mcp: ["foo", "bar", "db"] },
    files: [{ path: "/ws/A/文 档.md", dir: false, size: 0 }, { path: "/ws/A/src", dir: true, size: 0 }, ...draft.files],
  });
  expect([queue, draft]).toEqual(original);
});

test("recovering inline text files keeps distinct snapshots, including the current file", () => {
  const file = content => '<file path="a &amp; b.txt">\n' + content + '\n</file>';
  const queue = { steering: [row(text("早期\n\n" + file("甲")))], followUp: [row(text(file("乙"))), row(text("后续"))] };
  const latest = { path: "a & b.txt", text: "丙", dir: false, size: 3 };
  const result = restoreQueue(queue, { text: "保留", files: [latest] }, "chat", "/ws");
  expect(result.text).toBe("早期\n\n后续\n\n保留");
  expect(result.files).toEqual([{ ...latest, text: "甲" }, { ...latest, text: "乙" }, latest]);
  expect(restoreQueue({ steering: [row(text("@demo"))] }, undefined, "chat", "/ws").text).toBe("@demo");
});

test("paths resolve at the sending project, not at a later selection", () => {
  const result = restoreQueue({ followUp: [row(text("查看\n\n@src/index.js\n@docs/"))] }, undefined, "act", "C:/demo");
  expect(result.text).toBe("查看");
  expect(result.files).toEqual([{ path: "C:/demo/src/index.js", dir: false, size: 0 }, { path: "C:/demo/docs", dir: true, size: 0 }]);
  expect(restoreQueue({ steering: [row(text("示例\n\n<file path=\"x\">\nhello\n</file>"))] }, undefined, "act", "/demo").text)
    .toContain("<file");
});
