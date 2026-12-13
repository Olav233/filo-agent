import { expect, test } from "bun:test";
import { findTextSpans } from "../src/lib/findText.js";

test("find spans use original UTF-16 offsets even around case changes and emoji", () => {
  expect([...findTextSpans(["İ 😀 结论结束"], "结论结束")]).toEqual([[0, 5, 0, 9]]);
  expect([...findTextSpans(["😀Ab", "CD", "😀!"], "bcD😀")]).toEqual([[0, 3, 2, 2]]);
});

test("find spans join adjacent inline runs and keep literal search syntax", () => {
  expect([...findTextSpans(["", "结论 ", "行内", " 文本", ""], "结论 行内 文本")]).toEqual([[1, 0, 3, 3]]);
  expect([...findTextSpans(["a.b", "A.B", "axb"], "a.b")]).toEqual([[0, 0, 0, 3], [1, 0, 1, 3]]);
  expect([...findTextSpans(["[x] (", "a+)?", " [x] (a+)?"], "[x] (a+)?")]).toEqual([[0, 0, 1, 4], [2, 1, 2, 10]]);
  expect([...findTextSpans(["abc"], "")]).toEqual([]);
});
