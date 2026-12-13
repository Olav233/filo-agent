import { expect, test } from "bun:test";
import { renderMarkdown } from "../src/lib/markdown.js";

function expressions(html) {
  return [...html.matchAll(/<annotation encoding="application\/x-tex">([\s\S]*?)<\/annotation>/g)].map(match => match[1]);
}

test("questions and answers render both inline and both block delimiters offline", () => {
  const source = "求 $x_1$ 与 \\(\\frac{1}{2}\\)\n\n$$\nx^2+y^2\n$$\n\n\\[z_1+z_2\\]";
  for (const breaks of [true, false]) {
    const html = renderMarkdown(source, breaks);
    expect(expressions(html)).toEqual(["x_1", "\\frac{1}{2}", "x^2+y^2", "z_1+z_2"]);
    expect(html.match(/class="display-math"/g)).toHaveLength(2);
    expect(html).toContain("<mfrac>");
    expect(html).not.toMatch(/<(script|img|link)\b/);
  }
});

test("partial display fences never reinterpret the second dollar as inline math", () => {
  for (const prefix of ["", "回答\n\n", "公式为 "]) {
    for (const raw of ["$$", "$$x", "$$x^2$"]) {
      const html = renderMarkdown(prefix + raw);
      expect(expressions(html)).toEqual([]);
      expect(html).toContain(raw);
    }
    expect(renderMarkdown(prefix + "$$x^2$$")).toContain('class="display-math"');
  }
});

test("a dollar price does not consume code delimiters or the next formula", () => {
  for (const breaks of [true, false]) {
    const html = renderMarkdown("价格 $5 和 $10，示例 `$z$`。\n\n```text\n$$raw$$\n```", breaks);
    expect(expressions(html)).toEqual([]);
    expect(html).toContain("$5 和 $10，示例 <code>$z$</code>");
    expect(html).toContain("$$raw$$");
    expect(expressions(renderMarkdown("花费$12.50，计算$x_2$和$y$。", breaks))).toEqual(["x_2", "y"]);
    expect(expressions(renderMarkdown("共$5，结果$$a^2$$。", breaks))).toEqual(["a^2"]);
  }
});

test("numeric expressions, literal dollars, invalid input and adjacent math stay distinct", () => {
  const html = renderMarkdown("\\$5 and $10 to $15. $1+2$、$2x$、$2$和$3$。 $a$$b$ 与 $\\text{\\$5}$");
  expect(expressions(html)).toEqual(["1+2", "2x", "2", "3", "a", "b", "\\text{\\$5}"]);
  expect(html).toContain("$5 and $10 to $15.");
  expect(renderMarkdown("$\\unknown{<em>}$")).toContain("$\\unknown{&lt;em&gt;}$");
});
