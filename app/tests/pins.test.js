// Skills and MCP servers the user names in the hub, from the composer to the project lead's first message.
import { expect, test } from "bun:test";
import { joinPins, pinList, splitPins, splitSkillBlock } from "../src-tauri/desktop/pins.js";
const { cardPins, capabilitiesOf, followUpCard, pinNote, pinWarnings, requirementCard } = await import("../src-tauri/desktop/hub.js");
const { pinnedMessage } = await import("../src/lib/dispatch.js");

test("leading /skill: and /mcp: tokens are split off a message and put back", () => {
  const text = joinPins({ skills: ["pdf", "docx"], mcp: ["jira"] }, "把报告转成 PDF\n\n@docs/a.md");
  expect(text).toBe("/skill:pdf /skill:docx /mcp:jira\n把报告转成 PDF\n\n@docs/a.md");
  expect(splitPins(text)).toEqual({ skills: ["pdf", "docx"], mcp: ["jira"], body: "把报告转成 PDF\n\n@docs/a.md" });
  // Typed on one line with the request, as pi's own /skill:name syntax.
  expect(splitPins("/skill:pdf 转成 PDF")).toEqual({ skills: ["pdf"], mcp: [], body: "转成 PDF" });
  // Only at the start; a path or a mention later in the text is not a pin.
  expect(splitPins("看一下 /skill:pdf").skills).toEqual([]);
  expect(splitPins("/skills/a.md 是什么").skills).toEqual([]);
  expect(joinPins({ skills: [], mcp: [] }, "x")).toBe("x");
});

test("names from the model are cleaned", () => {
  expect(pinList(["/skill:pdf", "pdf", " docx ", "two words", "", null])).toEqual(["pdf", "docx"]);
});

test("pi's expanded skill block is recognised", () => {
  const msg = '<skill name="pdf" location="/s/pdf/SKILL.md">\nReferences are relative to /s/pdf.\n\nDo PDFs.\n</skill>\n\n需求正文';
  expect(splitSkillBlock(msg)).toEqual({ skill: { name: "pdf", path: "/s/pdf/SKILL.md" }, body: "需求正文" });
  expect(splitSkillBlock("普通消息").skill).toBeNull();
});

const index = {
  root: "/w",
  projects: [
    { name: "app", path: "/w/app", skills: [{ name: "deploy" }], mcp: [{ name: "docs", enabled: true }, { name: "jira", enabled: false }] },
    { name: "web", path: "/w/web", skills: [], mcp: [{ name: "docs", enabled: true }] },
  ],
  user: { skills: [{ name: "pdf" }], mcp: [{ name: "docs", enabled: true }] },
};

test("a project lead can use the user's skills plus the project's own", () => {
  expect(capabilitiesOf(index, { path: "/w/app" }).skills.map(s => s.name)).toEqual(["deploy", "pdf"]);
  expect(capabilitiesOf(index, null).skills.map(s => s.name)).toEqual(["pdf"]);
});

test("a card carries what the user named this turn even if the model left it out", () => {
  const turn = { skills: ["pdf"], mcp: [] };
  expect(cardPins({ skills: ["deploy"] }, turn)).toEqual({ skills: ["deploy", "pdf"], mcp: [] });
  const card = requirementCard({ project: "app", requirement: "导出 PDF", reason: "r", confidence: "high" }, index, "/w", turn);
  expect(card.skills).toEqual(["pdf"]);
  expect(card.warnings).toEqual([]);
  expect(followUpCard({ id: "r1", message: "再加一页", mcp: ["docs"] }, index).mcp).toEqual(["docs"]);
});

test("unknown or switched-off names are warned about, which stops auto dispatch", () => {
  const card = requirementCard({ project: "web", requirement: "x", reason: "r", confidence: "high", skills: ["deploy"], mcp: ["jira"] }, index, "/w");
  expect(card.warnings).toEqual(["项目 web 没有技能 deploy。", "项目 web 没有配置 MCP 服务器 jira。"]);
  expect(pinWarnings({ skills: [], mcp: ["jira"] }, capabilitiesOf(index, { path: "/w/app" }), "项目 app ")).toEqual(["MCP 服务器 jira 在项目 app 是关闭的。"]);
  expect(pinNote({ skills: ["pdf"], mcp: ["docs"] })).toContain("技能：pdf；MCP 服务器：docs");
});

const commands = [
  { name: "pi-desktop-approval", source: "extension" },
  { name: "skill:pdf", source: "skill", sourceInfo: { path: "/s/pdf/SKILL.md" } },
  { name: "skill:docx", source: "skill", sourceInfo: { path: "/s/docx/SKILL.md" } },
];

test("the lead's message starts with the first loaded skill and lists the rest before the attachments", () => {
  const { message, missing } = pinnedMessage("把报告转成 PDF\n\n@docs/a.md", { skills: ["pdf", "docx", "deploy"], mcp: ["docs"] }, commands);
  expect(missing).toEqual(["deploy"]);
  expect(message.startsWith("/skill:pdf 把报告转成 PDF\n")).toBe(true);
  expect(message).toContain("- docx：/s/docx/SKILL.md");
  expect(message).toContain("技能 deploy 在本项目没有加载");
  expect(message).toContain("MCP 服务器：docs");
  expect(message.endsWith("\n\n@docs/a.md")).toBe(true);
});

test("without pins the message is unchanged, and a missing only skill is not put in front", () => {
  expect(pinnedMessage("需求", { skills: [], mcp: [] }, commands).message).toBe("需求");
  const { message } = pinnedMessage("需求", { skills: ["deploy"], mcp: [] }, commands);
  expect(message.startsWith("需求")).toBe(true);
});

test("auto dispatch keeps the card's pins", async () => {
  const { autoAnswer } = await import("../src/lib/dispatch.js");
  const card = { piDesktopHub: "requirement", project: { name: "app", path: "/w/app" }, confidence: "high", warnings: [], requirement: "x", skills: ["pdf"], mcp: [] };
  expect(autoAnswer(card, { mode: "auto", workerLimit: 2 })).toMatchObject({ action: "start", skills: ["pdf"], mcp: [] });
});

test("editing a hub request restores removable pins and keeps paths and photos separate", async () => {
  const { composerDraft } = await import("../src/lib/drafts.js");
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

test("editing chat keeps the recorded inline name, bytes and text instead of rebasing it", async () => {
  const { composerDraft } = await import("../src/lib/drafts.js");
  const text = '/skill:review 原文\n\n<file path="notes &amp; demo.txt">\n正文\n</file>';
  expect(composerDraft([{ type: "text", text }], "/workspace", "chat")).toEqual({
    text: "/skill:review 原文", pins: { skills: [], mcp: [] }, images: [],
    files: [{ path: "notes & demo.txt", text: "正文", dir: false, size: 6 }],
  });
});
