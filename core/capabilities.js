import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { dirname, isAbsolute } from "node:path";

const EMPTY = { skills: [], prompts: [], mcp: [] };
const KIND = ["skills", "mcp"];
const HEADER = /^\/(skill|mcp):([^\s/\\]+)(?:\s+|$)/;

function names(value) {
  return [...new Set(value.filter(name => typeof name === "string" && name.length <= 128 &&
    name && !/[\s/\\\x00-\x1f]/.test(name)))].slice(0, 10);
}

export function mergePins(...groups) {
  return Object.fromEntries(KIND.map(kind => [kind, names(groups.flatMap(group => group?.[kind] ?? []))]));
}

export function splitPins(text) {
  const pins = { skills: [], mcp: [] };
  let body = text;
  for (let match = HEADER.exec(body); match; match = HEADER.exec(body)) {
    pins[match[1] === "skill" ? "skills" : "mcp"].push(match[2]);
    body = body.slice(match[0].length);
  }
  return { ...mergePins(pins), body };
}

export function requestedPins(userMessages, args) {
  const typed = mergePins(...userMessages.map(({ text }) => splitPins(text)));
  // A model can identify an explicit name written in prose. Tool arguments alone cannot select it.
  const verbal = Object.fromEntries(KIND.map(kind => [kind, names(Array.isArray(args[kind]) ? args[kind] : []).filter(name =>
    userMessages.some(({ text }) => new RegExp(`(?:^|[^A-Za-z0-9_-])${escapePattern(name)}(?=$|[^A-Za-z0-9_-])`, "u").test(text)))]));
  return mergePins(typed, verbal);
}

const escapePattern = name => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function publicCatalog(catalog, connections) {
  const { id, name, cwd, trusted, skills, prompts, mcp } = catalog;
  return { id, name, cwd, trusted, skills, prompts, mcp: mcp.map(({ name, description, enabled, scope, status, transport, exposure, oauthAvailable, issue }) =>
    ({ name, description, enabled, scope, status, transport, exposure, oauthAvailable,
      ...(issue === "missing_environment" ? { issue } : {}), ...connections?.get(name) })) };
}

export class Capabilities {
  #user = EMPTY;
  #projects = new Map();
  #sources = [];

  replace(value) {
    this.#user = value?.user ?? EMPTY;
    this.#projects = new Map((value?.projects ?? []).map(project => [project.cwd, project]));
    this.#sources = value?.sources ?? [];
  }

  forProject(cwd) {
    return this.#projects.get(cwd) ?? this.#user;
  }

  view(thread) {
    return { sources: this.#sources, user: publicCatalog(this.#user),
      projects: [...this.#projects.values()].map(project => publicCatalog(project)),
      thread: thread?.capabilities ? publicCatalog(thread.capabilities, thread.opened ? thread.mcpStatus : undefined) : null };
  }
}

export function pinAvailability(pins, catalog) {
  const skills = new Map(catalog.skills.map(skill => [skill.name, skill]));
  const servers = new Map(catalog.mcp.map(server => [server.name, server]));
  return { skills: (pins.skills ?? []).map(name => skills.get(name)).filter(Boolean),
    missingSkills: (pins.skills ?? []).filter(name => !skills.has(name)),
    mcp: (pins.mcp ?? []).filter(name => servers.get(name)?.spec),
    missingMcp: (pins.mcp ?? []).filter(name => !servers.get(name)?.spec) };
}

export function pinWarnings(pins, catalog) {
  const { missingSkills, missingMcp } = pinAvailability(pins, catalog);
  return [missingSkills.length ? `当前项目没有加载技能 ${missingSkills.join("、")}。` : "",
    ...missingMcp.map(name => `MCP 服务器 ${name} 在当前项目${catalog.mcp.find(server => server.name === name)?.status === "disabled" ? "已关闭" : "不可用"}。`)].filter(Boolean);
}

export function pinNotes(pins) {
  return [pins.skills?.length ? `用户指定技能 ${pins.skills.join("、")}。` : "",
    pins.mcp?.length ? `用户指定 MCP 服务器 ${pins.mcp.join("、")}。` : ""].filter(Boolean).join("\n");
}

export function deliveryPins(text, pins, catalog) {
  const { skills, missingSkills, mcp, missingMcp } = pinAvailability(pins, catalog);
  const first = skills[0]?.name;
  const notes = [
    skills.length > 1 ? "用户还指定了以下技能，开始前读取并遵循各自文件。\n" +
      skills.slice(1).map(skill => `- ${skill.name} (${skill.path})`).join("\n") : "",
    mcp.length ? `使用用户指定的 MCP 服务器 ${mcp.join("、")}。工具名为 mcp__<服务器>__<工具>，也可以用 tool_search 查找。若无法连接或缺少所需工具，请在回报中说明。` : "",
    ...pinWarnings(pins, catalog),
  ].filter(Boolean).join("\n");
  return { text: first ? `/skill:${first}\n${text}` : text, notes, missingSkills, missingMcp };
}

async function readBody(path) {
  const normalized = value => process.platform === "win32"
    ? value.replace(/^\\\\\?\\UNC\\/i, "\\\\").replace(/^\\\\\?\\/, "").toLowerCase() : value;
  if (!isAbsolute(path) || normalized(await realpath(path)) !== normalized(path)) throw new Error("Capability file changed");
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0));
  try {
    const stat = await file.stat();
    const limit = 256 * 1024;
    if (!stat.isFile() || stat.size > limit) throw new Error("Capability file is too large");
    const content = Buffer.alloc(stat.size + 1);
    const { bytesRead } = await file.read(content, 0, content.length, 0);
    if (bytesRead !== stat.size) throw new Error("Capability file changed");
    const text = new TextDecoder("utf-8", { fatal: true }).decode(content.subarray(0, bytesRead)).replace(/\r\n?/g, "\n");
    // Only trim when a complete header is present. A plain template can start with indented code.
    const header = /^---[\t ]*\n(?:[^\n]*\n)*?---[\t ]*(?:\n|$)/.exec(text);
    return header ? text.slice(header[0].length).trim() : text;
  } finally {
    await file.close();
  }
}

function splitArguments(text) {
  const args = [];
  let rest = text.trimStart();
  while (rest) {
    const quote = rest[0];
    let value = "";
    if (quote === "\"" || quote === "'") {
      let cursor = 1;
      for (; cursor < rest.length; cursor++) {
        if (rest[cursor] === quote) break;
        if (rest[cursor] === "\\" && rest[cursor + 1] === quote) cursor++;
        value += rest[cursor];
      }
      if (cursor < rest.length) rest = rest.slice(cursor + 1);
      else value = "";
    }
    const tail = /^\S*/.exec(rest)[0];
    args.push(value + tail);
    rest = rest.slice(tail.length).trimStart();
  }
  return args;
}

export function populateTemplate(content, args) {
  const items = splitArguments(args);
  const all = items.join(" ");
  const arg = key => key === "@" || key === "ARGUMENTS" ? all : items[Number(key) - 1] ?? "";
  return content.replace(/\$\{(\d+|@|ARGUMENTS):-([^}]*)\}|\$\{@:(\d+)(?::(\d+))?\}|\$(ARGUMENTS|@|\d+)/g,
    (_, target, fallback, start, count, key) => {
      if (target) return arg(target) || fallback;
      if (!start) return arg(key);
      const from = Math.max(0, Number(start) - 1);
      return items.slice(from, count === undefined ? undefined : from + Number(count)).join(" ");
    });
}

const attribute = value => value.replace(/[&"<>]/g, char => ({ "&": "&amp;", '"': "&quot;", "<": "&lt;", ">": "&gt;" })[char]);

export async function expandCommand(input, catalog) {
  if (!Array.isArray(input)) return input;
  const index = input.findIndex(part => part?.type === "text");
  const text = input[index]?.text;
  const match = typeof text === "string" && /^\/([^\s]+)(?:\s+([\s\S]*))?$/.exec(text);
  if (!match) return input;
  const [, command, args = ""] = match;
  const skill = command.startsWith("skill:") && catalog.skills.find(row => row.name === command.slice(6));
  const entry = skill || catalog.prompts.find(row => row.name === command);
  if (!entry) return input;
  const body = await readBody(entry.path);
  const expanded = skill
    ? `<skill name="${attribute(skill.name)}" location="${attribute(skill.path)}">\nReferences are relative to ${dirname(skill.path)}.\n\n${body.trim()}\n</skill>` + (args ? `\n\n${args}` : "")
    : populateTemplate(body, args);
  return input.with(index, { ...input[index], text: expanded });
}
