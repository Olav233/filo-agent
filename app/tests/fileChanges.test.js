import { expect, test } from "bun:test";
import { lineDelta } from "../src-tauri/desktop/file-changes.js";
import { changesByTurn, diffStats, resolvePath } from "../src/lib/changes.js";

test("count inserted and removed lines from actual snapshots, preserving terminators", () => {
  expect(lineDelta("", "first\n")).toEqual({add:1,del:0});
  expect(lineDelta("a\nb\n","replacement\n")).toEqual({add:1,del:2});
  expect(lineDelta("a\nb\nc\n","x\nb\ny\n")).toEqual({add:2,del:2});
  expect(lineDelta("a\r\n","a\r\n")).toEqual({add:0,del:0});
  expect(lineDelta(null,"new")).toBeNull();
  expect(lineDelta("a\n".repeat(2000),"b\n".repeat(2000))).toBeNull();
});
test("turn summaries merge aliases; missing historical write details never invent counts", () => {
  const cwd="/work/demo", home="/work";
  expect(resolvePath("~/demo/./sub/../item.txt",cwd,home)).toBe("/work/demo/item.txt");
  const message={role:"assistant",content:["./item.txt","sub/../item.txt"].map((path,i)=>({id:String(i),type:"toolCall",name:"write",arguments:{path,content:"new\n"}}))};
  const results={0:{details:{fileChange:{stats:{add:1,del:2}}}},1:{}};
  expect(changesByTurn([message],results,{cwd,home}).get(message)).toEqual([{path:"/work/demo/item.txt",add:null,del:null}]);
  expect(diffStats({details:{patch:"--- a\n+++ b\n@@ -1 +1 @@\n---old\n+++new\n"}})).toEqual({add:1,del:1});
});
