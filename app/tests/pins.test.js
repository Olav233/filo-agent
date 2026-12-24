// Skills and MCP servers the user names in the hub, as the composer and the transcript handle them.
import { expect, test } from "bun:test";
import { composerDraft } from "../src/lib/drafts.js";
import { joinPins, splitPins, splitSkillBlock } from "../src/lib/pins.js";

test("leading /skill: and /mcp: tokens are split off a message and put back", () => {
  const text = joinPins({ skills: ["pdf", "docx"], mcp: ["jira"] }, "把报告转成 PDF\n\n@docs/a.md");
  expect(text).toBe("/skill:pdf /skill:docx /mcp:jira\n把报告转成 PDF\n\n@docs/a.md");
  expect(splitPins(text)).toEqual({ skills: ["pdf", "docx"], mcp: ["jira"], body: "把报告转成 PDF\n\n@docs/a.md" });
  // Typed on one line with the request, as the /skill:name syntax allows.
  expect(splitPins("/skill:pdf 转成 PDF")).toEqual({ skills: ["pdf"], mcp: [], body: "转成 PDF" });
  // Only at the start; a path or a mention later in the text is not a pin.
  expect(splitPins("看一下 /skill:pdf").skills).toEqual([]);
  expect(splitPins("/skills/a.md 是什么").skills).toEqual([]);
  expect(joinPins({ skills: [], mcp: [] }, "x")).toBe("x");
});

test("an expanded skill block is recognised", () => {
  const msg = '<skill name="pdf" location="/s/pdf/SKILL.md">\nReferences are relative to /s/pdf.\n\nDo PDFs.\n</skill>\n\n需求正文';
  expect(splitSkillBlock(msg)).toEqual({ skill: { name: "pdf", path: "/s/pdf/SKILL.md" }, body: "需求正文" });
  expect(splitSkillBlock("普通消息").skill).toBeNull();
});

test("editing a hub request restores removable pins and keeps paths and photos separate", () => {
  const photo = { type: "image", name: "test.png", sourcePath: "/root/test.png", mimeType: "image/png", data: "YWJj" };
  const input = [{ type: "text", text: '/skill:review /mcp:docs /skill:review\n原文\n\n@"项目 文件.md"\n@folder/' },
    { ...photo, displayOnly: true }];
  expect(composerDraft(input, "/root", "hub")).toEqual({
    text: "原文", pins: { skills: ["review"], mcp: ["docs"] }, images: [photo],
    files: [{ path: "/root/项目 文件.md", dir: false, size: 0 }, { path: "/root/folder", dir: true, size: 0 }],
  });
  expect(composerDraft(input, "/root", "act").text).toBe("/skill:review /mcp:docs /skill:review\n原文");
  expect(composerDraft([photo], "/root", "hub")).toMatchObject({ text: "", images: [photo], files: [] });
  expect(composerDraft([{ type: "text", text: "/skill:review" }], "/root", "hub").pins.skills).toEqual(["review"]);
});

test("editing chat keeps the recorded inline name, bytes and text instead of rebasing it", () => {
  const text = '/skill:review 原文\n\n<file path="notes &amp; demo.txt">\n正文\n</file>';
  expect(composerDraft([{ type: "text", text }], "/workspace", "chat")).toEqual({
    text: "/skill:review 原文", pins: { skills: [], mcp: [] }, images: [],
    files: [{ path: "notes & demo.txt", text: "正文", dir: false, size: 6 }],
  });
});
