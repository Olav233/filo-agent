import { expect, test } from "bun:test";
import { appsFor, candidates, fileKind, lineOf, pathOf, resolveRefs } from "../src/lib/fileRefs.js";
import { renderMarkdown } from "../src/lib/markdown.js";

test("paths in model text are recognised, code and prose are not", () => {
  for (const p of ["minimax-m4-page/index.html", "index.html", "./index.html", "src/api.js:42", "/Users/me/a b/c.md", "~/notes/x.txt", "file:///tmp/a.png", "docs/"]) expect(pathOf(p)).not.toBeNull();
  expect(pathOf("src/api.js:42")).toBe("src/api.js");
  expect(pathOf("file:///tmp/a%20b.png")).toBe("/tmp/a b.png");
  for (const p of ["foo()", "1.7.0", "a < b", "npm run build", "https://x.dev/a.js", "and/or then", "--flag", "x=1", "README", "..", "<script>"]) expect(pathOf(p)).toBeNull();
});

test("Markdown marks references and still escapes code", () => {
  const html = renderMarkdown("文件 `minimax-m4-page/index.html`，见 [首页](./index.html)，`<b>x</b>`，[x](javascript:alert(1))");
  expect(html).toContain('<code class="file-ref" data-file="minimax-m4-page/index.html">minimax-m4-page/index.html</code>');
  expect(html).toContain('<span class="file-ref" data-file="./index.html">首页</span>');
  expect(html).toContain("<code>&lt;b&gt;x&lt;/b&gt;</code>");
  expect(html).not.toContain("javascript:");
});

test("a reference resolves near its message first; elsewhere only when unambiguous", async () => {
  const disk = new Set(["/w/root/minimax/index.html", "/w/root/a/index.html", "/w/root/b/index.html", "/w/root/b/only.css", "/proj/src/x.js", "/home/me/n.txt"]);
  const inspect = async paths => paths.map(p => ({ path: p, exists: disk.has(p), dir: false }));
  const ctx = { cwd: "/proj", root: "/w/root", home: "/home/me", projects: ["/w/root/a", "/w/root/b", "/w/root/minimax"] };
  const out = await resolveRefs([
    { key: 1, path: "minimax/index.html" },          // relative to the workspace root
    { key: 2, path: "index.html", base: "/w/root/a" }, // a report of project a
    { key: 3, path: "index.html" },                  // in several projects: not linked
    { key: 4, path: "only.css" },                     // in one project only
    { key: 5, path: "src/x.js" },                     // the open project
    { key: 6, path: "~/n.txt" },
    { key: 7, path: "missing.md" },
    { key: 8, path: "../root/b/only.css", base: "/w/root/a" },
  ], ctx, inspect);
  expect(out[1].path).toBe("/w/root/minimax/index.html");
  expect(out[2].path).toBe("/w/root/a/index.html");
  expect(out[3]).toBeNull();
  expect(out[4].path).toBe("/w/root/b/only.css");
  expect(out[5].path).toBe("/proj/src/x.js");
  expect(out[6].path).toBe("/home/me/n.txt");
  expect(out[7]).toBeNull();
  expect(out[8].path).toBe("/w/root/b/only.css"); // not beside project a, but from the workspace root
  expect(pathOf("C:\\Project\\some file.md:42")).toBe("C:/Project/some file.md");
  expect(candidates("src/a.js", { cwd: "C:\\Project" }).first).toEqual(["C:/Project/src/a.js"]);
  expect(candidates("//server/share/dir/../x.md").first).toEqual(["//server/share/x.md"]);
  expect(candidates("/abs/x.md").first).toEqual(["/abs/x.md"]);
});

test("打开方式 lists installed apps that fit the file", () => {
  const installed = new Set(["/Applications/Visual Studio Code.app", "/Applications/Google Chrome.app", "/System/Applications/Preview.app"]);
  expect(appsFor(fileKind("a/index.html", false), installed).map(a => a.name)).toEqual(["Visual Studio Code", "Google Chrome"]);
  expect(appsFor(fileKind("a.png", false), installed).map(a => a.name)).toEqual(["Google Chrome", "Preview"]);
  expect(appsFor(fileKind("src", true), installed).map(a => a.name)).toEqual(["Visual Studio Code"]);
  expect(fileKind("x.zip", false)).toBe("binary");
});

test("a reference keeps the line it names, and a local picture is marked for the host to check", async () => {
  for (const [text, line] of [["src/api.js:42", 42], ["src/api.js:42:7", 42], ["a.js#L12-L20", 12], ["src/api.js", null], ["C:\\Project\\a.md:3", 3], ["C:/x", null]]) expect(lineOf(text)).toBe(line);
  const { renderMarkdown } = await import("../src/lib/markdown.js");
  expect(renderMarkdown("`src/api.js:42`")).toContain('data-file="src/api.js" data-line="42"');
  expect(renderMarkdown("![流程](images/a%20b.png)")).toContain('data-file="images/a b.png" data-image>流程<');
  expect(renderMarkdown("![x](https://x.dev/a.png)")).not.toContain("<img");
  expect(renderMarkdown('![x](a"onerror=1.png)')).not.toContain("<img");
});
