// Skills and MCP servers the user names in the hub, on their way to the project lead.
import { expect, test } from "bun:test";
import { deliveryPins, pinWarnings, requestedPins, splitPins } from "../capabilities.js";

const catalog = {
  skills: [{ name: "pdf", path: "/s/pdf/SKILL.md" }, { name: "docx", path: "/s/docx/SKILL.md" }], prompts: [],
  mcp: [{ name: "docs", status: "configured", spec: { url: "https://example.test" } }, { name: "jira", status: "disabled" }],
};

test("leading /skill: and /mcp: tokens are split off a message, nothing later in it", () => {
  expect(splitPins("/skill:pdf /skill:docx /mcp:jira\n把报告转成 PDF\n\n@docs/a.md"))
    .toEqual({ skills: ["pdf", "docx"], mcp: ["jira"], body: "把报告转成 PDF\n\n@docs/a.md" });
  expect(splitPins("看一下 /skill:pdf").skills).toEqual([]);
  expect(splitPins("/skills/a.md 是什么").skills).toEqual([]);
});

test("a card carries what the user named, and the model alone cannot add a name", () => {
  expect(requestedPins([{ text: "/skill:pdf 导出" }], {})).toEqual({ skills: ["pdf"], mcp: [] });
  expect(requestedPins([{ text: "用 docx 技能导出" }], { skills: ["docx", "deploy"], mcp: ["docs"] })).toEqual({ skills: ["docx"], mcp: [] });
});

test("unknown and switched-off names are warned about", () => {
  expect(pinWarnings({ skills: ["pdf"], mcp: ["docs"] }, catalog)).toEqual([]);
  expect(pinWarnings({ skills: ["deploy"], mcp: ["jira", "none"] }, catalog)).toEqual([
    "当前项目没有加载技能 deploy。", "MCP 服务器 jira 在当前项目已关闭。", "MCP 服务器 none 在当前项目不可用。"]);
});

test("the lead's message starts with the first loaded skill; the rest go in the notes", () => {
  const sent = deliveryPins("把报告转成 PDF", { skills: ["deploy", "pdf", "docx"], mcp: ["docs"] }, catalog);
  expect(sent.text).toBe("/skill:pdf\n把报告转成 PDF");
  expect(sent.missingSkills).toEqual(["deploy"]);
  expect(sent.notes).toContain("- docx (/s/docx/SKILL.md)");
  expect(sent.notes).toContain("MCP 服务器 docs");
  expect(deliveryPins("需求", { skills: ["deploy"], mcp: [] }, catalog).text).toBe("需求");
  expect(deliveryPins("需求", { skills: [], mcp: [] }, catalog)).toMatchObject({ text: "需求", notes: "" });
});
