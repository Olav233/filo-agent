import { createHash, randomUUID } from "node:crypto";
import { readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { mergeChange } from "./file-changes.js";
import { RpcError } from "./rpc.js";
import { HUB_QUESTION, LEAD_QUESTION } from "./questions.js";
import { updateProjectMapTool } from "./project-maps.js";
import { attachmentNotes, attachmentTexts, describeAttachments, handoffMessage, sourceReferences } from "./hub-attachments.js";
import { Capabilities, deliveryPins, mergePins, pinNotes, pinWarnings, requestedPins, splitPins } from "./capabilities.js";
import { checkCoverage, checklist, expectedKeysSchema, validAssignment } from "./worker-coverage.js";
import { externalAgent } from "./external-agent.js";
import { nearestLevel } from "./thinking-levels.js";
import { delegationRule, modelNames, namedModel, offeredModels, pickedModel, planReminder, workerModels } from "./worker-models.js";

const ACTIVE = new Set(["queued", "starting", "running"]);
const REPORT_PREFIX = "项目回报 ";
// A user's reply to a report. Core has already delivered it; the hub only keeps the record.
const REPLY_PREFIX = "回复需求 ";
export const filed = text => text.startsWith(REPORT_PREFIX) || text.startsWith(REPLY_PREFIX);
const UNFINISHED = new Set(["failed", "interrupted", "stopped"]);
const lastRound = row => row.followUps?.at(-1) ?? row;
const READ_ONLY_TOOLS = ["read", "grep", "find", "ls", "bash"];
const THINKING = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
const invalid = message => new RpcError(-32602, message);

// Explicit UI choices replace just the named lists. An omitted list still comes from the
// user's original message. Paths, connection settings and grants never cross this boundary.
function confirmedPins(draft, changes) {
  const pins = mergePins(draft);
  for (const key of ["skills", "mcp"]) {
    if (!Object.hasOwn(changes, key)) continue;
    const names = changes[key];
    if (!Array.isArray(names) || names.length > 10 || names.length !== mergePins({ [key]: names })[key].length) {
      throw invalid("请为技能和 MCP 各选择最多 10 个不重复的有效名称。");
    }
    pins[key] = names.slice();
  }
  return pins;
}

class UnavailableModel extends RpcError {
  constructor(selection) {
    super(-32004, `所选模型 ${selection.id} 当前不可用，请在设置中选择可用的模型。`);
  }
}

function tool(name, label, description, properties, required) {
  return { name, label, description, parameters: { type: "object", properties, required },
    promptSnippet: description, promptGuidelines: [], readOnly: true, sequential: false };
}

const textField = { type: "string" };
const requirementFields = {
  constraints: { type: "string", description: "完整约束清单。追加时省略表示保留，空字符串表示清空。" },
  userMessageIds: { type: "array", items: textField, minItems: 1, maxItems: 32 },
  files: { type: "array", maxItems: 50, items: { type: "object", properties: {
    path: { type: "string", description: "原附件的路径。图片可用唯一的文件名。" },
    role: { type: "string", enum: ["modify", "reference"] },
  }, required: ["path", "role"] } },
  skills: { type: "array", maxItems: 10, items: textField, description: "用户明确点名的技能。" },
  mcp: { type: "array", maxItems: 10, items: textField, description: "用户明确点名的 MCP 服务器。" },
};
const questionField = { type: "boolean", description: "用户只是提问，要看项目才能回答时填 true。项目主控只读查看，不改动，不需要用户确认。" };
const taskTitle = { type: "string", description: "动作加对象的短标题，20 字以内，例如「补完椰子蟹网页」。不要照抄用户原话。" };
const propose = tool("propose_requirement", "提出需求",
  "提出需求，由核心按用户设置决定是否需要确认。每次给出项目匹配理由和把握。用原始用户消息的条目编号引用要求和附件。只在用户明确要求修改附件时标记 modify。", {
    project: { type: "string", description: "项目列表中的登记编号。" },
    title: taskTitle, requirement: textField, reason: textField,
    confidence: { type: "string", enum: ["high", "medium", "low"],
      description: "对项目归属的把握。只有用户明确指定，或需求与登记项目明确且唯一匹配时才填 high。" },
    question: questionField, ...requirementFields,
  }, ["project", "requirement", "userMessageIds"]);
const proposeNew = tool("propose_new_project", "新建项目",
  "工作区里没有适合的项目时，提议新建项目。用户确认后，宿主会创建空目录并登记，核心再派发。", {
    name: { type: "string", description: "项目目录名，只填一个目录名。" },
    description: textField, reason: textField, title: taskTitle, requirement: textField, ...requirementFields,
  }, ["name", "description", "reason", "requirement", "userMessageIds"]);
const followUp = tool("follow_up_requirement", "追加到需求",
  "续接已结束的需求，或用户明确要求在当前工作做完后追加下一步。调整运行中的工作用 steer_requirement。", {
    id: { type: "string", description: "已派需求编号，来自最近的需求、确认结果或项目回报。" },
    title: taskTitle, message: textField, question: questionField, ...requirementFields,
  }, ["id", "message", "userMessageIds"]);
const { title: _roundTitle, question: _question, ...steerFields } = followUp.parameters.properties;
const steerRequirement = { ...tool("steer_requirement", "调整当前需求",
  "将用户的纠正或补充送入正在执行的需求。选择准确的需求编号，引用用户原话。原有工具和授权范围不变。",
  steerFields, ["id", "message", "userMessageIds"]), sequential:true };
const requirementStatus = tool("requirement_status", "查询需求进度",
  "查看登记项目的需求、当前步骤、关键变更和执行进度。可按项目编号 project 或需求编号 id 查询。", { id:textField, project:textField }, []);
const stopRequirement = { ...tool("stop_requirement", "停止需求",
  "仅在用户明确要求停止整个需求时调用。每次指定一个运行中的需求编号，引用当前用户消息。调整部分工作用 steer_requirement。",
  { id:textField, userMessageIds:requirementFields.userMessageIds }, ["id","userMessageIds"]), sequential:true };
const runWorker = {...tool("run_worker", "派给执行 Agent",
  "写清目标、范围、约束、文件、依据和交付标准。默认同步。只读且另有工作或需先取快结果时可用 background=true，再用 collect_worker 收取。", {
    kind: { type: "string", enum: ["readonly", "modify"] }, task: textField, title: textField,
    background: { type: "boolean" }, expectedKeys: expectedKeysSchema,
    model: { type: "string", description: "派给哪个模型。规则里列出了模型时必填，填其中的名称，都不符合填 other。用户原话为这项工作点名了模型时，照抄用户的叫法。没有列出也没有点名时省略。" },
  }, ["kind", "task"]),
  promptSnippet:"有清单就分配互不重叠的 expectedKeys。",
};
const collectWorker = {...tool("collect_worker", "收取执行结果",
  "默认等最先完成的一项，填 job 则指定任务。poll 只收已完成项。steer 用 message 调整指定的只读任务，cancel 撤回指定任务。汇总前须全部收取或撤回。", {
    job: textField, action: { type: "string", enum: ["wait", "poll", "cancel", "steer"] }, message:textField,
  }, []), sequential: true };
collectWorker.parameters.additionalProperties = false;
const REPORT_PAGE = 960;
const readWorkerReport = tool("read_worker_report", "查回执行报告",
  "用本轮执行报告的 wr_ 引用补查缺失依据。字符偏移从 0 开始，续读用 nextOffset。原文很短、能精确定位、有冲突或来源变化时优先核对原文。", {
    ref: { type: "string", pattern: "^wr_[0-9a-f-]{36}$" },
    offset: { type: "integer", minimum: 0 },
    limit: { type: "integer", minimum: 1, maximum: REPORT_PAGE },
  }, ["ref"]);
readWorkerReport.parameters.additionalProperties = false;
const PLAN_STATUSES = ["pending", "in_progress", "done"];
const updatePlan = {
  ...tool("update_plan", "更新步骤", "公布或更新需求卡上的步骤，每次传入完整清单。", {
    changeSummary: { type:"string", description:"用户调整目标、约束或计划时，给中控的当前关键变更摘要，最多 240 字。省略内部聊天和敏感细节。" },
    steps: { type: "array", minItems: 1, maxItems: 12, items: { type: "object", required: ["title", "status"], properties: {
      title: textField, status: { type: "string", enum: PLAN_STATUSES },
      model: { type: "string", description: "这一步派给哪个模型。规则里列出了模型时必填，填其中的名称或 other。" },
    } } },
  }, ["steps"]),
  sequential: true,
  promptGuidelines: ["仅在关键进展、阻塞或计划变化时更新，可与下一项独立操作同轮提出。"],
};

// One project lead, two entrances (docs/decisions.md 2026-12-13): the hub hands a requirement to
// a lead, or the user opens a project session from the sidebar and talks to it directly.
// Both entrances use the same delegation rules.
const EXECUTION_RULES = [
  "独立操作同批提出，有依赖先看结果。复用有效的已有依据，失败只补缺项，要求重读用 read 或 forceFull。",
  "跨文件追踪时保留关联键。验算金额、去重和组合时核对版本、单位、取整和来源。",
  "按要求验证并交付，核对键名、方向、类型和顺序，说明阻塞。",
];
const leadRules = offered => [
  delegationRule(offered),
  ...EXECUTION_RULES,
  "独立只读可并行，修改一次只派一个。合并自查与回报，按总清单查重补漏，核对来源、键和值，写前反查目标文件。回报不能扩大授权。",
  "用 update_project_map 修正项目地图错误，记录值得复用的项目约定、文件用途和易错点。",
];
const NEXT_STEPS = "任务完成后，在结果末尾用「下一步建议」按顺序列出 1～3 个具体行动，首项说明优先做什么和原因。每条写成「1. **动作**：原因」，动作用十来个字说清做什么，会显示成可直接采纳的按钮。依据本次结果，不凑数，不自行执行建议。没有实际后续或用户限定输出格式时省略。";
const leadRole = offered => ["你是这个项目的项目主控。需求由中控转来，用户一般不在场。",
  // The requirement card follows this plan; its fixed stages are only a fallback.
  "开工前先用 update_plan 公布计划（2 到 6 步，正在做的标 in_progress），可与第一批读取同轮提出。简单任务也公布一步。",
  ...leadRules(offered),
  "用户或中控插话后，在当前需求内调整工作，保留未冲突的约束。目标、约束或计划变化时用 update_plan 的 changeSummary 同步关键变更。只对受影响的只读任务用 collect_worker 的 steer 或 cancel，其余继续收取。",
  "需要用户决定（选方案、改范围、有破坏性的操作）时用 ask_user 提问，不要猜。",
  "完成后向中控汇报，用户会直接看到这份回报。先写结果，再写需要用户决定或处理的事，最后简述怎么验证的。改动的文件由界面列出，不必逐个罗列。技能要求附在结尾的说明（例如引用了哪些指南）不写进回报，除非用户要求。",
  NEXT_STEPS].join("\n");
const actRole = offered => ["你是这个项目的项目主控，用户直接和你对话。", ...leadRules(offered),
  "需要用户决定（选方案、改范围、有破坏性的操作）时直接在回复里问，不要猜。",
  "做完后直接告诉用户：做了什么、改了哪些文件、怎么验证的。",
  NEXT_STEPS].join("\n");
export const ACT_ROLE = actRole([]);
const WORKER_ROLE = ["你是执行 Agent。用户原话供核对约束，只做主控分给你的部分。先简报结论、依据（来源位置、关联键和数值）和未解决事项，再附必要细节。",
  ...EXECUTION_RULES].join("\n");
// Another agent has its own tools, so only what the report needs is said.
const EXTERNAL_ROLE = ["你是 Filo 派出的执行 Agent，结果交给项目主控。用户原话供核对约束，只做分给你的部分，不提问，不提交 Git。",
  "最后的回复就是回报：先简报结论、依据（来源位置、关联键和数值）和未解决事项，再附必要细节。",
  "按要求验证并交付，说明阻塞和没有验证的部分。"].join("\n");
export const ACT_HOST_TOOLS = [runWorker, collectWorker, readWorkerReport, updatePlan, updateProjectMapTool];

// Reduced tool lists are kept for explicit historical replays outside the desktop.
const DIRECT_ROLE = "按用户要求直接完成任务。独立读取和互不依赖的修改同轮提出，有依赖先看结果。修改后按要求验证，说明未验证项。遵守权限和输出格式。";
export function projectBuiltins(toolset, approval) {
  const tools = approval === "plan" ? ["read", "grep", "find", "ls"] : ["read", "bash", "edit", "write"];
  if (toolset === "search") tools.push(...(approval === "plan" ? ["bash"] : ["grep", "find", "ls"]));
  return tools;
}
export function projectTools(toolset, approval) {
  if (toolset === undefined || toolset === "team") return { role: ACT_ROLE, hostTools: ACT_HOST_TOOLS };
  if (!["basic", "search"].includes(toolset)) throw invalid("Unknown project toolset");
  return {
    tools: projectBuiltins(toolset, approval), hostTools: [],
    role: DIRECT_ROLE,
  };
}

const plainText = value => value.replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/\*\*|__|`/g, "").replace(/\s+/g, " ").trim();

const TITLE_LIMIT = 40;

const shorten = (value, limit) => {
  const chars = [...value];
  return chars.length > limit ? chars.slice(0, limit - 1).join("") + "…" : value;
};

/**
 * The steps a report ends with (NEXT_STEPS), so each can be adopted with one click. Reading the
 * report costs no extra model turn; a report in another shape just offers no buttons.
 */
export function nextSteps(report) {
  const lines = String(report ?? "").replace(/^\s*(```|~~~)[\s\S]*?^\s*\1/gm, "").split(/\r?\n/);
  const start = lines.findLastIndex(line => /^(下一步建议|next steps)[:：]?$/i.test(line.replace(/[#*_\s]+/g, " ").trim()));
  if (start < 0) return [];
  const items = [];
  let blank = false;
  for (const line of lines.slice(start + 1)) {
    if (!line.trim()) { blank = true; continue; }
    const item = /^\s{0,3}(?:\d+[.、)]|[-*+])\s+(.+)$/.exec(line)?.[1];
    if (item) items.push(item);
    else if (items.length && (!blank || /^\s/.test(line))) items[items.length - 1] += " " + line.trim();
    else break;
    blank = false;
  }
  return items.slice(0, 3).map(item => {
    const text = plainText(item);
    const name = /^\*\*(.+?)\*\*/.exec(item)?.[1] ?? /^[^，。；：,;:]+/.exec(text)?.[0] ?? text;
    return { title: shorten(plainText(name).replace(/[，。；：,;:.]+$/, ""), 24), text: shorten(text, 500) };
  }).filter(step => step.title);
}

// Which report the user answers, in one line. The lead has the full text in its own session.
function reportExcerpt(text) {
  const body = text.split(/\r?\n/).slice(2).map(line => plainText(line.replace(/^\s*(?:#{1,6}|>|[-*+]|\d+\.)\s+/, "")));
  return shorten(body.find(Boolean) ?? "", 80);
}

// A round follows the latest message that adjusted it, so its report answers that message. Item ids
// belong to one conversation: a round shown in another hub stays where it is.
function moveRound(round, hubThreadId, itemId) {
  if (itemId && round.hubThreadId === hubThreadId) round.anchorItemId = itemId;
}

const quoted = (quote, requirement) => quote ? `针对回报「${quote}」\n\n${requirement}` : requirement;

/**
 * A round that only answers is no task (docs/decisions.md 2026-12-23). "question": the hub passed a
 * question on, so the round is read-only. "reply": the user's words to a report, which may ask for
 * anything; the round becomes a task once the lead does more than look.
 */
const answerOf = (row, follow) => follow ? follow.answer : row.initialAnswer;
const ANSWER_NOTE = {
  question: "用户只是提问。只读查看，不做任何改动，直接回答。不用列步骤，也不用写下一步建议。",
  reply: "如果用户只是提问，直接回答，不用列步骤，也不用写下一步建议。",
};

/** The steps of an update_plan call, cleaned for display and storage. */
export function planSteps(args) {
  const plan = (Array.isArray(args?.steps) ? args.steps.slice(0, 12) : []).map(step => ({
    title: typeof step?.title === "string" ? step.title.trim().split("\n", 1)[0].trimEnd().slice(0, 120) : "",
    status: PLAN_STATUSES.includes(step?.status) ? step.status : "pending",
  })).filter(step => step.title);
  if (!plan.length) throw invalid("请输入至少一个有名称的步骤。");
  return plan;
}

function text(value, field, limit) {
  if (typeof value !== "string" || !value.trim() || Buffer.byteLength(value) > limit) {
    throw invalid("Invalid " + field);
  }
  return value.trim();
}

function model(value) {
  return { provider: text(value?.provider, "provider", 256), id: text(value?.id, "model", 256) };
}

export function sameModel(left, right) {
  return left?.provider === right?.provider && left?.id === right?.id;
}

function roleModel(value) {
  if (value == null) return null;
  if (typeof value !== "object" || Array.isArray(value) || (value.thinking != null && !THINKING.has(value.thinking))) {
    throw invalid("Invalid role model or thinking level");
  }
  return { model: value.model == null ? null : model(value.model), thinking: value.thinking ?? null };
}

function modelPreferences(value, names) {
  if (value == null) value = {};
  if (typeof value !== "object" || Array.isArray(value) ||
      (value.projects != null && (typeof value.projects !== "object" || Array.isArray(value.projects)))) {
    throw invalid("Invalid model preferences");
  }
  const projects = new Map(Object.entries(value.projects ?? {}).map(([id, options]) => {
    if (!options || typeof options !== "object" || Array.isArray(options)) throw invalid("Invalid project models");
    return [id, { lead: options.lead == null ? null : model(options.lead),
      worker: options.worker == null ? null : model(options.worker) }];
  }));
  return { hub: roleModel(value.hub), lead: roleModel(value.lead), worker: roleModel(value.worker),
    workers: workerModels(value.workers, names).map(entry => ({ ...entry, ...roleModel(entry) })), projects,
    fallback: value.fallback == null ? null : model(value.fallback) };
}

async function directory(path) {
  if (typeof path !== "string" || !isAbsolute(path)) throw invalid("Expected an absolute project directory");
  const canonical = await realpath(path);
  if (!(await stat(canonical)).isDirectory()) throw invalid("Expected a project directory");
  return canonical;
}

function projectName(value) {
  const name = typeof value === "string" ? value : "";
  if (!name || name !== name.trim() || [...name].length > 64 || name.startsWith(".") || /[/\\:\x00]/.test(name)) {
    throw invalid("请输入有效的项目文件夹名称。");
  }
  return name;
}

// UTF-8 bytes are a conservative bound for the supported tokenizers.
function bound(value, limit, separator) {
  if (Buffer.byteLength(value) <= limit) return value;
  const { head, tail } = bookends(value, limit - Buffer.byteLength(separator));
  return head + separator + tail;
}

function bookends(value, available) {
  const chars = [...value];
  const budget = Math.floor(available / 2);
  let start = 0, end = chars.length, left = budget, right = budget;
  while (start < end && (left -= Buffer.byteLength(chars[start])) >= 0) start++;
  while (end > start && (right -= Buffer.byteLength(chars[end - 1])) >= 0) end--;
  return { head: chars.slice(0, start).join(""), tail: chars.slice(end).join(""), offset: start, omitted: end - start };
}

function title(value, fallback) {
  return shorten((typeof value === "string" && value.trim() ? value : fallback).trim().split("\n")[0], TITLE_LIMIT);
}

// A round without a title of its own (a typed reply, an edited card) is named by its first clause
// that says something: "好，再检查一次" is 再检查一次.
function clauseTitle(message, fallback) {
  const line = message.trim().split("\n")[0];
  return title(line.split(/[，。；：！？,;!?]+/).find(clause => [...clause.trim()].length >= 4)?.trim(), line || fallback);
}

// What the lead is told when the user retries a round that did not finish.
const retried = (retry, requirement) => retry
  ? [`上一轮没有完成（${{ failed: "失败", stopped: "已停止" }[retry.status] ?? "中断"}${retry.reason ? `：${retry.reason}` : ""}）。`
      + "用户要求重试。先核对已经完成的部分，接着做完，不要重复。"
      + (retry.missing ? "原消息的附件这次没有重新附上，需要而找不到时请说明。" : ""), requirement].join("\n\n")
  : requirement;

function hostResult(text, isError = false) {
  return { content: [{ type: "text", text }], isError };
}

function changesFor(row, turn) {
  return turn.follow ? (turn.follow.changedFiles ??= []) : (row.initialChanges ??= []);
}

function countChange(files, change, author) {
  const previous = files.find(file => file.path === change.path);
  if (!previous) files.push({ ...change, by: [author] });
  else {
    mergeChange(previous, change);
    if (!previous.by.includes(author)) previous.by.push(author);
  }
}

function changedFilesReport(files, root) {
  if (!files.length) return "";
  const lines = files.slice(0, 50).map(file => {
    const rel = relative(root, file.path);
    const name = isAbsolute(rel) || rel === ".." || rel.startsWith(".." + sep) ? file.path : rel.split(sep).join("/");
    const counts = file.add === null || file.del === null ? "" : ` (+${file.add} −${file.del})`;
    return `- ${name}${counts}`;
  });
  if (files.length > 50) lines.push(`- ……另有 ${files.length - 50} 个`);
  return `\n\n本次修改的文件（${files.length} 个）：\n${lines.join("\n")}`;
}

function visibleText(input) {
  return Array.isArray(input) ? input.filter(part => part?.type === "text").map(part => part.text).join("\n") : "";
}

// The text-only hub needs a description, but inserting it into the saved input
// would make copying or editing a photo act on a caption the user never wrote.
function imageNote(input, text) {
  return !text.trim() && Array.isArray(input) && input.some(part => part?.type === "image") ? "附上图片。" : "";
}

function reference(input) {
  const hash = createHash("sha256").update(visibleText(input));
  for (const part of input) {
    if (part?.type !== "image" || typeof part.data !== "string") continue;
    hash.update("\0image\0" + JSON.stringify([part.mimeType, part.name, part.sourcePath])).update(part.data);
  }
  return "filo-user:" + hash.digest("hex").slice(0, 24);
}

function hubInputReference(input, text) {
  return !text || filed(text) ? "" : "本条用户原话的引用编号是 " + reference(input)
    + "。提出、调整、追加或停止需求时在 userMessageIds 中使用该引用编号。";
}

function contextFor(requirement, role, notes) {
  const original = bound(requirement?.userMessages.map(item => item.text).join("\n\n") ?? "", 2000, "\n[…]\n");
  return { ...(notes && { hidden: notes }), sections: {
    role,
    ...(requirement && { "requirement-brief": ["用户原话", original,
      ...(requirement.constraints != null ? ["约束", requirement.constraints] : [])].join("\n") }),
  } };
}

function directBrief(input) {
  const body = sourceReferences(splitPins(visibleText(input)).body).body.trim();
  // A skill invocation can include the expanded skill source. Keep only its user arguments.
  const text = body.replace(/^<skill [^>]*>[\s\S]*?<\/skill>\s*/, "");
  return text ? { userMessages: [{ text }] } : null;
}

function latestChange(row) {
  return row.followUps?.findLast(follow => follow.changeSummary)?.changeSummary ?? row.changeSummary;
}

export class Dispatch {
  #rows = new Map();
  #live = new Map();
  #leadOrder = 0;
  #leadSlots = new Set();
  #waitingLeads = new Map();
  #direct = new Map(); // project session thread id -> its directly dispatched workers
  #background = new Map(); // live lead object -> uncollected jobs in its current report scope
  #active = new Set();
  #queue = [];
  #writes = Promise.resolve();
  #transitions = new Map();
  #deliveries = new Map();
  #generation = 0;
  #config = null;

  constructor({ file, publish, run, report, fileReply, release, onError, leadSession, sourceThread, availableModels, steer,
    capabilities = new Capabilities(), recordTask = () => Promise.resolve(), onFinish = () => {} }) {
    Object.assign(this, { file, publish, run, report, fileReply, release, onError, leadSession, sourceThread, availableModels, steer, capabilities, recordTask, onFinish });
  }

  async load() {
    try {
      const rows = JSON.parse(await readFile(this.file, "utf8"));
      for (const row of rows) {
        if (ACTIVE.has(row.status)) this.#interruptRow(row);
        if (row.delivery === "pending") row.delivery = "unavailable";
        if (row.initialResult?.delivery === "pending") row.initialResult.delivery = "unavailable";
        for (const follow of row.followUps ?? []) if (follow.delivery === "pending") follow.delivery = "unavailable";
        this.#rows.set(row.id, row);
      }
      await this.#save();
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }

  async prepareConfiguration({ hub, projects, workspaceRoot, leadModel, workerModel, workerLimit = 3, approvalMode = "ask",
    hubDispatch = "confirm", requirementLimit = 0, commandLimit = 0, repeatFailureThreshold, modelPreferences: preferences }, providers) {
    for (const limit of [requirementLimit, commandLimit]) {
      if (!Number.isSafeInteger(limit) || limit < 0) throw invalid("Invalid concurrency limit");
    }
    if (!Array.isArray(projects) || !Number.isInteger(workerLimit) || workerLimit < 1 || workerLimit > 6) {
      throw invalid("Invalid project catalog or worker limit");
    }
    if (!["ask", "plan", "edits", "full"].includes(approvalMode)) throw invalid("Invalid approval mode");
    if (!["auto", "confirm"].includes(hubDispatch)) throw invalid("Invalid hub dispatch mode");
    if (repeatFailureThreshold !== undefined && (!Number.isInteger(repeatFailureThreshold) ||
        repeatFailureThreshold < 0 || repeatFailureThreshold === 1 || repeatFailureThreshold > 0xffffffff)) {
      throw invalid("repeatFailureThreshold must be 0 (off) or an integer of at least 2");
    }
    const catalog = new Map(), relocations = new Map();
    for (const project of projects) {
      const id = text(project?.id, "project id", 256);
      if (catalog.has(id)) throw invalid("Duplicate project id");
      if (project.previousCwds !== undefined) {
        if (typeof project.cwd !== "string" || !Array.isArray(project.previousCwds) || project.previousCwds.some(path =>
          typeof path !== "string" || !isAbsolute(path) || dirname(path) !== dirname(project.cwd))) {
          throw invalid("Invalid previous project directory");
        }
        const paths = new Set(project.previousCwds);
        paths.delete(project.cwd);
        if (paths.size) relocations.set(id, paths);
      }
      const description = typeof project.description === "string"
        ? project.description.replace(/\s+/g, " ").trim().slice(0, 500) : "";
      const aliases = Array.isArray(project.aliases) ? project.aliases.filter(alias => typeof alias === "string")
        .slice(0, 10).map(alias => alias.replace(/\s+/g, " ").trim().slice(0, 80)).filter(Boolean) : [];
      catalog.set(id, { id, name: text(project.name, "project name", 256), cwd: await directory(project.cwd),
        ...(description && { description }), ...(aliases.length && { aliases }) });
    }
    return { projects: catalog, relocations, workspaceRoot: workspaceRoot == null ? null : await directory(workspaceRoot),
      workerLimit, requirementLimit, commandLimit, approvalMode, hubDispatch, repeatFailureThreshold,
      leadModel: model(leadModel), workerModel: model(workerModel),
      modelPreferences: modelPreferences(preferences, modelNames(providers)),
      hub: { cwd: await directory(hub?.cwd), model: model(hub?.model) } };
  }

  projectForRequirement(id) {
    return this.#rows.get(id)?.project.id;
  }

  installConfiguration(config) {
    this.#config = config;
    this.#drainLeads();
    if (!config?.relocations?.size) return;
    let moved = false;
    for (const row of this.#rows.values()) {
      if (!config.relocations.get(row.project.id)?.has(row.project.cwd)) continue;
      const { name, cwd } = config.projects.get(row.project.id);
      row.project = { ...row.project, name, cwd };
      moved = true;
      this.publish(this.#view(row));
    }
    if (moved) this.#save().catch(this.onError);
  }

  relocatingBusy(relocations) {
    const moving = ({ project }) => relocations.get(project.id)?.has(project.cwd);
    return [...this.#live.values()].some(run => moving(run.row)) ||
      [...this.#active].some(entry => moving(entry.run.row));
  }

  projectBusy(cwd) {
    return [...this.#live.values()].some(run => run.row.project.cwd === cwd) ||
      [...this.#active].some(entry => entry.run.row.project.cwd === cwd);
  }

  async configure(config) {
    this.installConfiguration(await this.prepareConfiguration(config));
    return null;
  }

  async hubOptions(current) {
    const config = this.#config;
    if (!config) throw new RpcError(-32001, "Dispatch is not configured");
    return { cwd: config.hub.cwd, ...await this.#roleOptions(config, "hub", current),
      persist: true, tools: [], basePrompt: "none", hostTools: [propose, proposeNew, steerRequirement, followUp, requirementStatus, stopRequirement, HUB_QUESTION] };
  }

  get #offered() { return offeredModels(this.#config?.modelPreferences); }

  /** What a lead is told: how it hands work out depends on the models the user offers. */
  actRole() { return actRole(this.#offered); }

  get #leadRole() { return leadRole(this.#offered); }

  /** The answer to a published plan, with a reminder of the steps no worker has yet. */
  planResult(args, handed) {
    return hostResult("步骤已更新。" + planReminder(args.steps.slice(0, 12), this.#offered, handed ?? []));
  }

  /** Starts one task on the model the lead picked, or on the one the user named for it. Only a
   *  model from outside the list has to wait for the catalog. */
  #assignment(args, texts, owner, start) {
    const offered = this.#offered, picked = pickedModel(args.model, offered);
    if (picked !== null) return start({ picked });
    const name = text(args.model, "model", 128);
    return this.availableModels(true).then(catalog => {
      const listed = this.#config?.modelPreferences?.workers ?? [];
      const named = namedModel(name, texts, catalog, owner.model?.provider, offered, listed);
      // One of the listed models keeps the thinking level it has there.
      const picked = listed.find(entry => sameModel(entry.model, named));
      return start({ picked, named });
    });
  }

  // `task` is one piece of work: the model named or picked for it comes before the role's.
  #roleOptions(config, role, current, project, task) {
    const preset = role === "hub" ? config.hub.model : config[role + "Model"];
    const preferences = config.modelPreferences;
    const choice = preferences[role];
    const own = project && preferences.projects.get(project.id), chosen = task?.named ?? task?.picked?.model;
    // The first model on the user's list does the work that none was picked for. A model set for
    // the role itself, as older hosts send it, comes before the general list.
    const standing = role !== "worker" || chosen ? undefined
      : own?.worker || choice?.model ? undefined : preferences.workers[0];
    const explicit = chosen ?? standing?.model ?? own?.[role] ?? choice?.model;
    if (!explicit && !choice && !preferences.fallback) return { model: preset };
    const requested = explicit ?? (choice ? current?.model : preset);
    const preferredLevels = [task?.picked?.thinking, standing?.thinking, choice?.thinking, explicit || choice ? current?.thinking : null];
    // Only work for another agent waits, and only for that one.
    return this.availableModels(externalAgent(requested)?.id ?? false).then(catalog => {
      const find = selected => selected && catalog.find(entry => sameModel(entry, selected));
      const available = find(requested);
      const selection = explicit ?? (available ? requested : preset);
      const selected = available ?? find(selection);
      const resolveThinking = entry => preferredLevels.find(level => entry?.thinkingLevels?.includes(level))
        ?? nearestLevel(entry, preferredLevels.find(Boolean));
      const alternate = !sameModel(selection, preferences.fallback) && find(preferences.fallback);
      const fallback = alternate ? { model: preferences.fallback, thinking: resolveThinking(alternate) } : undefined;
      if (!selected && fallback) {
        return { ...fallback, fallback: { ...fallback, unavailablePrimary: selection } };
      }
      if (explicit && !available) throw new UnavailableModel(explicit);
      return { model: selection, thinking: resolveThinking(selected), fallback };
    });
  }

  #projectRoleOptions(run, turn, role, task) {
    const { project } = run.row;
    const latest = this.#config;
    const config = latest?.projects.get(project.id)?.cwd === project.cwd ? latest : run.config;
    return this.#roleOptions(config, role, this.sourceThread?.(turn.hubThreadId), project, task);
  }

  /** A project session (opened with the project's "+") is a project lead the user talks to, so it
   *  runs the lead preference: the project's own lead model if set, else the role's. */
  async conversationOptions(role, { projectId, cwd, expectedProjectCwd, current }) {
    const config = this.#config;
    if (!config) throw new RpcError(-32001, "A model provider is required");
    if (role === "chat") {
      return { cwd, model: config.hub.model, tools: [], basePrompt: "none", approval: "plan" };
    }
    const project = config.projects.get(projectId);
    if (!project || (expectedProjectCwd && project.cwd !== expectedProjectCwd)) {
      throw invalid("Project is not registered or unavailable");
    }
    if (await directory(project.cwd).catch(() => null) !== project.cwd) {
      throw invalid("Project is not registered or unavailable");
    }
    return { cwd: project.cwd, approval: config.approvalMode,
      repeatFailureThreshold: config.repeatFailureThreshold, ...await this.#roleOptions(config, "lead", current, project) };
  }

  async conversationDefaults(role, current) {
    const config = this.#config;
    if (!config) return null;
    if (role === "chat") return { model: config.hub.model, approval: "plan" };
    if (role === "hub") return this.#roleOptions(config, role, current);
    if (role === "act") {
      const project = config.projects.get(current?.projectId);
      return project && project.cwd === current.cwd ? this.#roleOptions(config, "lead", current, project) : null;
    }
    return null;
  }

  hubContext() {
    const projects = [...this.#config.projects.values()].map(({ id, name, description, aliases }) =>
      [id, name, description, aliases?.join("、")].filter(Boolean).join(" · "));
    const recent = [...this.#rows.values()].filter(row => this.#config.projects.get(row.project.id)?.cwd === row.project.cwd)
      .sort((left, right) => (right.followUps?.at(-1)?.created ?? right.created) - (left.followUps?.at(-1)?.created ?? left.created))
      .slice(0, 16).map(row => [row.id, row.project.name, row.title, row.status, ACTIVE.has(row.status) && row.constraints, latestChange(row)]
        .filter(Boolean).join(" · ").replace(/\s+/g, " "));
    const available = [];
    let remaining = 3500;
    for (const line of recent) {
      const size = Buffer.byteLength(line) + 1;
      if (size > remaining) break;
      available.push(line);
      remaining -= size;
    }
    const root = this.#config.workspaceRoot;
    return { role: "你是 Filo 中控。用 propose_requirement 选择登记的项目，核心按用户设置决定是否需要确认。"
        + (root ? "没有合适的项目时可用 propose_new_project，等待用户确认目录和需求。"
          : projects.length ? "设置工作区后才可提议新建项目。" : "现在没有登记的项目，也没有工作区，只能对话。用户要求改动或新建时，请其先在设置的「工作区与项目」中选择工作区目录或添加项目。")
        + "每条消息都重新判断意图和目标。提问、讨论和比较方案直接回答，不派发。要看项目里的内容才能回答的提问，用 propose_requirement 或 follow_up_requirement 并填 question=true。用户要求改动、新建或执行时才当作需求派发。查询进度或不清楚状态用 requirement_status。按项目和具体需求匹配，勿默认最近项目。指代不清或多个目标匹配先 ask_user。"
        + "同一项目切到独立模块或新任务用 propose_requirement，在标题开头写明模块或任务。回到原模块时按项目、模块和具体目标查找原需求编号，不能默认选最近一条。线索不足先用 requirement_status 按项目查，仍不唯一就 ask_user。"
        + "纠正或补充正在执行的需求用 steer_requirement，保留未冲突约束。已结束的同一需求或用户明确说做完再做才用 follow_up_requirement。明确停止整个需求才用 stop_requirement。跨项目逐项处理，不影响无关任务。送达不代表已执行。"
        + "需求完成后，核心把项目回报原文记在对话里，直接给用户看，不会请你回复。用户之后说话时，结合这些回报回答；如果回报满足了用户已经提出的下一步的前置条件，可以提出那一步，继续引用用户的原始消息。不要把项目回报当作用户新增的要求。"
        + "以「回复需求」开头的消息是用户对某条回报的回复，或对进行中需求的补充，核心已直接送到该需求，不要再次派发。",
      "workspace-projects": [...(root ? [`工作区：${root}`] : []), ...projects].join("\n"),
      "active-constraints": available.length ? "最近的需求（编号 · 项目 · 标题 · 状态 · 进行中的约束）\n" + available.join("\n") : "" };
  }

  /** A hub whose model reads images gets them as they are; any other keeps them for display. */
  async #seesImages(current, activeTurn) {
    const model = activeTurn ? current?.model : (await this.#roleOptions(this.#config, "hub", current)).model;
    return (await this.availableModels(false)).find(entry => sameModel(entry, model))?.input?.includes("image") === true;
  }

  async hubInput(input, current, activeTurn) {
    if (!Array.isArray(input)) return { input, hidden: "" };
    const hide = input.some(part => part?.type === "image") && !await this.#seesImages(current, activeTurn);
    const routed = hide ? input.map(part => part?.type === "image" ? { ...part, displayOnly: true } : part) : input;
    const files = await describeAttachments([{ id: "current", input: routed }], this.#config.projects, undefined, [], this.#config.workspaceRoot);
    const text = visibleText(routed);
    const note = imageNote(routed, text);
    return { input: routed, hidden: [note, hubInputReference(routed, note || text), pinNotes(splitPins(text)), attachmentNotes(files),
      await attachmentTexts(files)].filter(Boolean).join("\n\n") };
  }

  async draft(thread, args, name = "propose_requirement") {
    if (thread.role !== "hub" || !this.#config) throw invalid("Only the hub may propose a requirement");
    const steering = name === "steer_requirement";
    const follow = name === "follow_up_requirement" || steering;
    let newProject;
    if (name === "propose_new_project") {
      if (!this.#config.workspaceRoot) throw invalid("请先在「工作区与项目」中选择工作区目录。");
      newProject = { root: this.#config.workspaceRoot, name: projectName(args.name),
        description: typeof args.description === "string" ? args.description.trim().slice(0, 500) : "" };
    }
    const targetId = follow ? text(args.id, "requirement id", 256) : null;
    const target = follow ? this.#rows.get(targetId) : null;
    const current = steering && this.#running(targetId);
    if (current && answerOf(target, current.current.follow) === "question") {
      throw invalid("这一轮只读回答提问，不能插话。要改动或继续提问请用 follow_up_requirement。");
    }
    const selectedProject = newProject ? null : this.#config.projects.get(follow ? target?.project.id : args.project);
    const project = selectedProject && (!target || selectedProject.cwd === target.project.cwd) ? selectedProject : null;
    const message = text(follow ? args.message : args.requirement, "requirement", 8000);
    let constraints = target?.constraints ?? "";
    if (args.constraints != null) constraints = args.constraints === "" ? "" : text(args.constraints, "constraints", 500);
    if (!Array.isArray(args.userMessageIds) || !args.userMessageIds.length || args.userMessageIds.length > 32) {
      throw invalid("Reference the original user messages");
    }
    const items = new Map();
    const aliases = new Map();
    for (const item of thread.items.values()) {
      if (item.kind !== "user") continue;
      const original = visibleText(item.input);
      if ((!original && !imageNote(item.input, original)) || filed(original)) continue;
      items.set(item.id, { id: item.id, text: original });
      aliases.set(reference(item.input), item.id);
    }
    const selected = new Set();
    for (const id of args.userMessageIds) {
      const itemId = aliases.get(id) ?? id;
      if (!items.has(itemId)) throw invalid("Reference the original user messages");
      selected.add(itemId);
    }
    const userMessages = [...items.values()].filter(item => selected.has(item.id));
    const pins = requestedPins(userMessages, args);
    const source = userMessages.map(item => thread.items.get(item.id));
    const files = await describeAttachments(source, this.#config.projects, project?.id, args.files, this.#config.workspaceRoot);
    const warnings = [];
    if (!project && !follow && !newProject) warnings.push("请选择已登记且参与派发的项目。");
    if (!project && target) warnings.push("原项目已停用或目录有变动。");
    const capabilityWarnings = project || newProject ? pinWarnings(pins, this.capabilities.forProject(project?.cwd)) : [];
    warnings.push(...capabilityWarnings);
    if (args.files != null && !this.#referencesAttachments(args.files, files)) {
      warnings.push("提案中的部分附件未能与用户消息中的附件匹配。");
    }
    const confidence = project && ["high", "medium"].includes(args.confidence) ? args.confidence : "low";
    const reason = typeof args.reason === "string" ? args.reason.trim().slice(0, 250) : "";
    return { hubThreadId: thread.threadId, project, title: target?.title ?? title(args.title, message), requirement: message,
      constraints, userMessages, files, warnings, capabilityWarnings, reason, confidence, ...pins,
      ...(steering && { steer:true, round:current.current.follow?.id ?? targetId }),
      ...(args.question === true && !steering && !newProject && { question: true }),
      ...(follow && { target: targetId, replaceConstraints: args.constraints != null }),
      ...(follow && !steering && { roundTitle: args.title?.trim?.() ? title(args.title, message) : clauseTitle(message, target?.title ?? "") }),
      ...(newProject && { newProject }) };
  }

  #referencesAttachments(requests, files) {
    if (!Array.isArray(requests) || requests.length > 50) return false;
    return requests.every(entry => {
      if (typeof entry?.path !== "string" || !entry.path || !["reference", "modify"].includes(entry.role)) return false;
      const matches = files.filter(file => file.path === entry.path || file.resolvedPath === entry.path ||
        (file.kind === "image" && file.name === entry.path));
      return matches.length === 1 && (entry.role === "reference" || matches[0].requestedRole === "modify");
    });
  }

  canAutoDispatch(draft, files = draft.files) {
    if (!this.#config || (this.#config.hubDispatch !== "auto" && !draft.question) || !draft.project || draft.newProject || draft.warnings?.length) return false;
    const project = this.#config.projects.get(draft.project.id);
    if (project?.cwd !== draft.project.cwd || files.some(file => file.owner.kind === "missing" ||
      (file.requestedRole === "modify" && file.role !== "modify"))) return false;
    if (pinWarnings(draft, this.capabilities.forProject(project.cwd)).length) return false;
    // A read-only look at the wrong project costs little, so a question needs less certainty.
    if (!draft.target) return draft.confidence === "high" || (draft.question === true && draft.confidence === "medium");
    const target = this.#rows.get(draft.target);
    return Boolean(target && (this.#live.has(target.id) || this.leadSession?.(target.leadThreadId)));
  }

  #recheckAutomaticDispatch(draft, files) {
    if (this.canAutoDispatch(draft, files)) return;
    draft.files = files;
    draft.warnings = [...new Set([...draft.warnings, ...pinWarnings(draft, this.capabilities.forProject(draft.project?.cwd))])];
    throw invalid("This proposal requires confirmation");
  }

  snapshot() {
    return [...this.#rows.values()].map(row => this.#view(row));
  }

  /** What a hub has handed out, oldest first, for its conversation title. */
  hubTasks(hubThreadId) {
    return [...this.#rows.values()].filter(row => row.hubThreadId === hubThreadId ||
        row.followUps?.some(follow => follow.hubThreadId === hubThreadId))
      .map(row => `${row.project.name}: ${row.title}`);
  }

  status(thread, { id, project } = {}) {
    if (thread.role !== "hub") throw invalid("仅中控可以查询需求。");
    const rows = [...this.#rows.values()].filter(row =>
      this.#config?.projects.get(row.project.id)?.cwd === row.project.cwd &&
      (id === undefined || id === row.id) && (project === undefined || project === row.project.id));
    if (id !== undefined && !rows.length) throw invalid("需求不存在或项目已停用。");
    const result = rows.sort((a,b) => Number(ACTIVE.has(b.status)) - Number(ACTIVE.has(a.status)) || b.created-a.created)
      .slice(0,32).map(row => {
        const turn = this.#live.get(row.id)?.current;
        const plan = (turn ? turn.follow ?? row : row.followUps?.at(-1) ?? row).plan ?? [];
        return { id:row.id, project:row.project.id, name:row.project.name, title:row.title,
          status:row.status, phase:row.phase, changeSummary:latestChange(row),
          steps:id ? plan : plan.filter(s=>s.status === "in_progress").slice(0,1),
          workers:row.workers.filter(w=>ACTIVE.has(w.status)).length,
          ...(id && { constraints:row.constraints, summary:row.summary }) };
      });
    return hostResult(JSON.stringify({requirements:result,total:rows.length}));
  }

  #running(id) {
    const run = this.#live.get(id);
    if (!run || run.abort.signal.aborted || this.#config?.projects.get(run.row.project.id)?.cwd !== run.row.project.cwd) {
      throw invalid("目标需求已结束、正在停止或项目已停用。请重新查询进度。");
    }
    return run;
  }

  stopRequest(thread, args) {
    const latest = [...thread.items.values()].findLast(item =>
      item.kind === "user" && !filed(visibleText(item.input)));
    if (thread.role !== "hub" || !latest || !Array.isArray(args.userMessageIds) ||
        !args.userMessageIds.some(id => id === latest.id || id === reference(latest.input))) {
      throw invalid("停止需求必须引用当前用户消息。");
    }
    const run = this.#running(args.id);
    const { row, current } = run;
    return { title:row.project.name + " · " + row.title, confirm:() => {
      if (this.#running(row.id) !== run || run.current !== current) throw invalid("需求轮次已变化，请重新确认。");
      // Report delivery waits for the hub to be idle. Never await it inside a hub tool.
      this.stop(row.id).catch(this.onError);
      return hostResult("已请求停止需求 " + row.id + "，可查询进度确认。");
    } };
  }

  async #sendSteer(thread, input, context, behavior = "steer") {
    const expectedTurnId = thread?.report?.turnId;
    if (!expectedTurnId || !thread.opened || this.sourceThread(thread.threadId) !== thread) {
      throw invalid("目标回合尚未启动或已结束，请刷新进度后重试。");
    }
    return this.steer(thread, {threadId:thread.threadId, expectedTurnId, input, behavior, context});
  }

  async #leadForSteer(run, turn) {
    // The requirement is visible before the agent has opened its first turn.
    // Its ready signal is independent of the requirement transition lock.
    if (turn.ready) {
      let timer;
      try {
        await Promise.race([turn.ready.promise, new Promise((_,reject) => {
          timer = setTimeout(() => reject(new RpcError(-32001, "项目主控仍在启动，请稍后重试。")), 5000);
        })]);
      } finally { clearTimeout(timer); }
    }
    const lead = this.sourceThread(run.row.leadThreadId);
    if (this.#running(run.row.id) !== run || run.current !== turn ||
        lead?.role !== "lead" || lead.direct || lead.requirementId !== run.row.id) {
      throw invalid("原项目主控未在执行此需求。");
    }
    return lead;
  }

  steerLead(thread, params) {
    if (!Array.isArray(params.input) || !params.input.some(part =>
      (part?.type === "text" && part.text?.trim()) || part?.type === "image")) throw invalid("请输入内容。");
    const run = this.#running(thread.requirementId);
    const turn = run.current;
    if (thread.role !== "lead" || thread.direct || thread.threadId !== run.row.leadThreadId ||
        (params.managed && params.managed !== (turn.follow?.id ?? run.row.id))) throw invalid("项目主控或需求轮次已变化，请重新确认。");
    return this.#transition(run.row.id, async () => {
      const lead = await this.#leadForSteer(run,turn);
      this.heard(thread, visibleText(params.input));
      return this.#sendSteer(lead, params.input, contextFor(turn.brief, this.#leadRole), params.behavior);
    });
  }

  /** What the user told a working lead directly: a reply to its question, or a message to it. */
  heard(thread, words) {
    const run = this.#live.get(thread.requirementId);
    if (run && thread.threadId === run.row.leadThreadId) (run.current.heard ??= []).push(words);
  }

  // A reload needs the latest operation even when the lead is not being viewed. Keep
  // transient text out of requirements.json, and never include tool bodies or command arguments.
  #view(row) {
    const turn = ACTIVE.has(row.status) && this.#live.get(row.id)?.current;
    const copy = structuredClone(row);
    copy.activity = turn?.activity ? { ...turn.activity } : null;
    copy.lastEventAt = turn?.lastEventAt ?? null;
    if (turn?.workerActivity?.size) {
      for (const worker of copy.workers) {
        const activity = turn.workerActivity.get(worker.threadId);
        if (activity && worker.status === "running") worker.activity = { ...activity };
      }
    }
    return copy;
  }

  /** The lead did more than look, so what began as a reply is a task after all. */
  worked(thread) {
    const run = this.#live.get(thread.requirementId);
    if (run && thread.role === "lead" && !thread.direct && thread.threadId === run.row.leadThreadId) this.#worked(run);
  }

  #worked(run) {
    const { row, current: { follow } } = run;
    if (answerOf(row, follow) !== "reply") return;
    if (follow) delete follow.answer;
    else delete row.initialAnswer;
    this.#changed(row);
  }

  #setPhase(run, phase) {
    run.row.phase = phase;
    if (run.current.follow) run.current.follow.phase = phase;
  }

  activity(thread, method, params) {
    const run = this.#live.get(thread.requirementId);
    if (!run || run.abort.signal.aborted) return;
    const { row, current } = run;
    const lead = thread.role === "lead" && thread.threadId === row.leadThreadId;
    if (lead && !thread.direct && method === "turn/started") current.ready?.resolve();
    if (!lead && !(thread.role === "worker" && row.workers.some(worker =>
      worker.threadId === thread.threadId && worker.status === "running"))) return;
    current.lastEventAt = Date.now();
    if (method === "tool/started") {
      const { tool, input } = params;
      const activity = { tool };
      if (["read", "write", "edit", "ls", "find", "grep"].includes(tool) && typeof input?.path === "string") {
        activity.path = input.path.slice(0, 512);
      }
      if (tool === "bash" && typeof input?.command === "string") {
        activity.program = input.command.trim().match(/^([a-zA-Z0-9_.-]{1,80})(?=\s|$)/)?.[1];
      }
      if (tool === "run_worker") activity.kind = input?.kind;
      if (lead) {
        current.activity = activity;
        // Without a published plan the stages are a fallback: changing files or running a command
        // is execution; reading, searching and browsing stay analysis (docs/decisions.md 2026-12-18).
        if (row.phase === "plan" && ["write", "edit", "bash"].includes(tool)) this.#setPhase(run, "exec");
      } else {
        (current.workerActivity ??= new Map()).set(thread.threadId, activity);
      }
    }
    this.publish(this.#view(row));
  }

  async #attachments(draft, thread, config, project) {
    const source = draft.userMessages.map(item => thread?.items.get(item.id)).filter(Boolean);
    if (draft.files?.length && source.length !== draft.userMessages.length) {
      throw invalid("Referenced attachments are no longer available");
    }
    const requested = (draft.files ?? []).map(file => ({ path: file.path, role: file.requestedRole }));
    const files = await describeAttachments(source, config.projects, project.id, requested, config.workspaceRoot);
    const images = source.flatMap(item => item.input ?? []).filter(part => part?.type === "image")
      .map(({ data, mimeType }) => ({ type: "image", data, mimeType }));
    return { files, images };
  }

  prepareNewProject(draft, changes) {
    const proposed = draft.newProject;
    if (!proposed || proposed.root !== this.#config?.workspaceRoot) throw invalid("工作区已变化，请重新提出新项目。");
    const name = projectName(changes.name ?? proposed.name);
    const requirement = changes.requirement === undefined ? draft.requirement : text(changes.requirement, "requirement", 8000);
    const workerLimit = changes.workerLimit ?? this.#config.workerLimit;
    if (!Number.isInteger(workerLimit) || workerLimit < 1 || workerLimit > 6) throw invalid("Invalid worker limit");
    const description = changes.description ?? proposed.description;
    if (typeof description !== "string" || description.length > 500) throw invalid("项目说明最多 500 字。");
    return { root: proposed.root, name, description: description.trim(), requirement, workerLimit, ...confirmedPins(draft, changes) };
  }

  async accept(draft, signal, options = {}, thread, creation) {
    if (!options.automatic) draft = { ...draft, ...confirmedPins(draft, options) };
    const config = this.#config;
    const project = config?.projects.get(options.projectId ?? draft.project?.id);
    if (!project || (options.projectId == null && project.cwd !== draft.project?.cwd) ||
        await directory(project.cwd).catch(() => null) !== project.cwd) {
      throw invalid("This project is no longer registered");
    }
    if (creation && (config.workspaceRoot !== creation.root || project.cwd !== join(creation.root, creation.name))) {
      throw invalid("新登记的项目与已确认的目录不符。");
    }
    const requirement = options.requirement === undefined ? draft.requirement : text(options.requirement, "requirement", 8000);
    const workerLimit = options.workerLimit ?? config.workerLimit;
    if (!Number.isInteger(workerLimit) || workerLimit < 1 || workerLimit > 6) throw invalid("Invalid worker limit");
    const { files, images } = await this.#attachments(draft, thread, config, project);
    if (signal.aborted) throw new RpcError(-32001, "Requirement proposal was withdrawn");
    if (this.#config?.projects.get(project.id)?.cwd !== project.cwd) throw invalid("This project is no longer registered");
    if (creation && this.#config.workspaceRoot !== creation.root) throw invalid("工作区已变化，请重新确认项目。");
    if (options.automatic) this.#recheckAutomaticDispatch(draft, files);
    const id = randomUUID();
    const { newProject, capabilityWarnings, question, ...proposal } = draft;
    const warnings = [...draft.warnings.filter(warning => !capabilityWarnings?.includes(warning)),
      ...pinWarnings(draft, this.capabilities.forProject(project.cwd))];
    const row = { ...proposal, id, project, requirement, files, warnings, workerLimit, leadThreadId: "lead-" + id, status: "starting", phase: "plan",
      workers: [], created: Date.now(), summary: "", delivery: null, ...(question && { initialAnswer: "question" }), ...(options.automatic && { automatic: true }) };
    if (this.#config.requirementLimit) {
      row.status = "queued";
      row.started = null;
    }
    const current = { order: ++this.#leadOrder, requirement, files, images, hubThreadId: row.hubThreadId, brief: draft, pins: mergePins(draft) };
    const run = { row, current, queue: [], config: { ...config, workerLimit }, abort: new AbortController() };
    this.#rows.set(id, row);
    this.#live.set(id, run);
    try { await this.#save(); } catch (error) {
      this.#live.delete(id);
      this.#rows.delete(id);
      throw error;
    }
    if (signal.aborted) {
      await this.stop(id);
      throw new RpcError(-32001, "Requirement proposal was withdrawn");
    }
    this.publish(this.#view(row));
    return structuredClone(row);
  }

  /**
   * The user answers one report, or adopts one of its suggestions. The report names the target, so
   * the hub model is not asked to route it and no card needs confirming. A reply joins the round
   * that is running; a suggestion is a next step and waits for it. Otherwise a new round starts.
   * A round still running has no report yet, so its card names the requirement instead.
   */
  async reply(hub, { itemId, requirementId, input, suggestion }) {
    const direct = requirementId !== undefined;
    if (direct && (itemId !== undefined || suggestion !== undefined)) throw invalid("请只指定一条回报或一个需求。");
    const report = visibleText(!direct && hub?.role === "hub" ? hub.items.get(itemId)?.input : null);
    const row = direct ? this.#rows.get(requirementId)
      : report.startsWith(REPORT_PREFIX) && this.#rows.get(report.slice(REPORT_PREFIX.length).split(/\r?\n/, 1)[0]);
    if (!row) throw invalid(direct ? "找不到这个需求。" : "找不到这条项目回报。");
    if (direct && (hub?.role !== "hub" || ![row, ...(row.followUps ?? [])].some(round => round.hubThreadId === hub.threadId))) {
      throw invalid("这个需求不属于当前对话。");
    }
    let roundTitle;
    if (suggestion !== undefined) {
      const round = [row.initialResult, ...(row.followUps ?? [])].find(entry => entry?.reportItemId === itemId);
      const step = Number.isInteger(suggestion) && round?.nextSteps?.[suggestion];
      if (!step) throw invalid("找不到这条建议。");
      input = [{ type: "text", text: step.text }];
      roundTitle = step.title;
    }
    const images = Array.isArray(input) ? input.filter(part => part?.type === "image") : [];
    const original = visibleText(input);
    if (!original.trim() && !images.length) throw invalid("请输入内容。");
    const item = { id: "reply-" + randomUUID(), kind: "user", input };
    const userMessages = [{ id: item.id, text: original }];
    const pins = requestedPins(userMessages, {});
    const quote = direct ? "" : reportExcerpt(report);
    const draft = { hubThreadId: hub.threadId, target: row.id, project: row.project, userMessages, warnings: [], ...pins,
      requirement: sourceReferences(splitPins(original).body).body.trim() || "查看附件。",
      files: await describeAttachments([item], this.#config.projects, row.project.id, undefined, this.#config.workspaceRoot),
      roundTitle, quote, ...(suggestion === undefined && { answer: "reply" }), ...(!direct && { source: { itemId, ...(suggestion !== undefined && { suggestion }) } }) };
    const send = change => this.append({ ...draft, ...change }, new AbortController().signal, {}, { items: new Map([[item.id, item]]) });
    const live = this.#live.get(row.id);
    const spoken = live ? live.current.follow : row.followUps?.at(-1);
    let result, joined = false;
    // A read-only answer cannot take on work, so what the user adds waits for a round of its own.
    if (suggestion === undefined && live && row.status === "running" && answerOf(row, live.current.follow) !== "question") {
      try {
        result = await send({ steer: true, round: live.current.follow?.id ?? row.id });
        joined = true;
      } catch (error) {
        // The round ended before it took the message, so nothing was delivered: open the next one.
        if (![-32000, -32602].includes(error?.code)) throw error;
      }
    }
    result ??= await send();
    const follow = !joined && row.followUps.find(entry => entry.messageIds?.includes(item.id));
    const label = direct ? `${row.project.name} · ${spoken?.title ?? row.title}` : report.split(/\r?\n/)[1];
    this.#deliver(hub.threadId, async () => {
      const filed = await this.fileReply(hub.threadId, [
        { type: "text", text: `${REPLY_PREFIX}${row.id}\n${label}\n${direct ? "" : `> ${quote}\n`}\n${original}` },
        ...images.map(part => ({ ...part, displayOnly: true }))]);
      if (typeof filed !== "string") return;
      // The round it started, or joined, is shown under the filed message.
      if (follow) follow.anchorItemId = filed;
      else {
        row.joinedItemIds = [...(row.joinedItemIds ?? []), filed].slice(-50);
        moveRound(spoken ?? row, hub.threadId, filed);
      }
      await this.#update(row, {});
    });
    return result;
  }

  /**
   * The user runs the latest round again after it failed or was cut short. It keeps its words, title
   * and hub, and resumes the lead's session when there is one, so finished work is not redone.
   */
  async retry(requirementId, sourceOf = () => null) {
    const row = this.#rows.get(requirementId);
    const round = row && lastRound(row);
    if (!round || this.#live.has(row.id) || !UNFINISHED.has((round === row ? row.initialResult ?? row : round).status)) {
      throw invalid("需求已有新的进展，无需重试。");
    }
    const follow = round === row ? null : round;
    const hubThreadId = follow?.hubThreadId ?? row.hubThreadId;
    const hub = sourceOf(hubThreadId);
    const ids = new Set(follow ? follow.messageIds ?? [] : row.userMessages.map(message => message.id));
    const userMessages = row.userMessages.filter(message => ids.has(message.id));
    // The original attachments are read again from the hub. Without them a resumed lead still has
    // what it was sent; a fresh one would work from less than the user gave it.
    const found = ids.size > 0 && userMessages.length === ids.size && userMessages.every(message => hub?.items.has(message.id));
    const attached = row.files?.length > 0;
    if (!found && attached && !(row.sessionRef ?? this.leadSession?.(row.leadThreadId))) {
      throw invalid("原消息的附件已无法读取，请重新发送需求。");
    }
    const items = found ? userMessages.map(message => hub.items.get(message.id)) : [];
    const files = await describeAttachments(items, this.#config.projects, row.project.id,
      row.files?.map(file => ({ path: file.path, role: file.requestedRole })), this.#config.workspaceRoot);
    const result = follow ?? row.initialResult ?? row;
    // The new attempt takes the failed one's place in the conversation.
    const anchorItemId = round.anchorItemId ?? result.reportItemId;
    const reason = plainText(result.summary ?? "").slice(0, 200);
    return this.append({ hubThreadId, target: row.id, project: row.project, userMessages: found ? userMessages : [], files, warnings: [],
      ...mergePins(follow ?? row), requirement: round.requirement, roundTitle: round.title ?? clauseTitle(round.requirement, row.title), anchorItemId,
      answer: answerOf(row, follow), retry: { round, status: result.status, reason, missing: !found && attached } },
    new AbortController().signal, {}, hub);
  }

  // A hub receives replies and reports in the order they happened, once it is idle.
  #deliver(hub, file) {
    const send = (this.#deliveries.get(hub) ?? Promise.resolve()).then(file).catch(this.onError).finally(() => {
      if (this.#deliveries.get(hub) === send) this.#deliveries.delete(hub);
    });
    this.#deliveries.set(hub, send);
  }

  async append(draft, signal, options, thread) {
    if (!options.automatic) draft = { ...draft, ...confirmedPins(draft, options) };
    return this.#transition(draft.target, async () => {
      const generation = this.#generation;
      const row = this.#rows.get(draft.target);
      const config = this.#config;
      const project = config?.projects.get(row?.project.id);
      if (!project || project.cwd !== row.project.cwd || await directory(project.cwd).catch(() => null) !== project.cwd) {
        throw invalid("原项目已停用或目录有变动。");
      }
      if ((options.projectId != null && options.projectId !== project.id) || options.workerLimit != null) {
        throw invalid("追加需沿用原项目和并发上限。");
      }
      const requirement = options.requirement === undefined ? draft.requirement : text(options.requirement, "requirement", 8000);
      const { files, images } = await this.#attachments(draft, thread, config, project);
      if (this.#config?.projects.get(project.id)?.cwd !== project.cwd) throw invalid("原项目已停用或目录有变动。");
      if (signal.aborted) throw new RpcError(-32001, "Requirement proposal was withdrawn");
      if (options.automatic) this.#recheckAutomaticDispatch(draft, files);
      const live = this.#live.get(row.id);
      if (draft.retry && (live || lastRound(row) !== draft.retry.round)) throw invalid("需求已有新的进展，无需重试。");
      if (live?.abort.signal.aborted) throw new RpcError(-32001, "需求正在停止，请稍后再发起追加。");
      if (draft.steer) {
        const turn = this.#running(row.id).current;
        if (draft.round !== (turn.follow?.id ?? row.id)) throw invalid("需求轮次已变化，不能插话。");
        const lead = await this.#leadForSteer(live,turn);
        if (signal.aborted) throw invalid("插话已撤回。");
        const delivery = deliveryPins(handoffMessage(quoted(draft.quote, requirement), project, files), draft, this.capabilities.forProject(project.cwd));
        const originals = new Map(turn.brief.userMessages.map(m=>[m.id,m]));
        for (const m of draft.userMessages) originals.set(m.id,m);
        const brief = { userMessages:[...originals.values()],
          constraints:draft.replaceConstraints ? draft.constraints : turn.brief.constraints };
        await this.#sendSteer(lead, [{type:"text",text:delivery.text}, ...images],
          contextFor(brief, this.#leadRole, delivery.notes));
        turn.brief = brief;
        turn.pins = mergePins(turn.pins, draft);
        const messages = new Map(row.userMessages.map(m=>[m.id,m]));
        for (const m of draft.userMessages) messages.set(m.id,m);
        row.userMessages = [...messages.values()];
        row.files = [...new Map([...row.files,...files].map(f=>[f.id,f])).values()];
        Object.assign(row, mergePins(row,draft));
        if (draft.replaceConstraints) row.constraints = draft.constraints;
        moveRound(turn.follow ?? row, draft.hubThreadId, draft.anchorItemId);
        this.#changed(row);
        return structuredClone(row);
      }
      // A round that failed before its lead opened left no session; only a retry may start a fresh one.
      const session = row.sessionRef ?? this.leadSession?.(row.leadThreadId);
      if (!live && !session && !draft.retry) {
        throw new RpcError(-32001, "原项目主控会话无法恢复。");
      }
      const { source } = draft;
      if (source?.suggestion !== undefined && row.followUps?.some(entry => entry.source?.itemId === source.itemId &&
          entry.source.suggestion === source.suggestion && !["failed", "stopped", "interrupted"].includes(entry.status))) {
        throw invalid("这条建议已经采纳。");
      }
      if (live?.queue.length >= 32) throw new RpcError(-32001, "需求的追加队列已满。");
      const roundTitle = draft.roundTitle && requirement === draft.requirement ? draft.roundTitle
        : clauseTitle(requirement, row.title);
      const follow = { id: randomUUID(), hubThreadId: draft.hubThreadId, title: roundTitle, requirement, created: Date.now(), phase: "plan",
        status: live || this.#config.requirementLimit ? "queued" : "starting", started: null,
        messageIds: draft.userMessages.map(message => message.id), ...(draft.anchorItemId && { anchorItemId: draft.anchorItemId }),
        ...mergePins(draft), ...(source && { source }), ...(draft.retry && { retry: true }), ...(options.automatic && { automatic: true }) };
      const answer = draft.question ? "question" : draft.answer;
      if (answer) follow.answer = answer;
      const constraints = draft.replaceConstraints ? draft.constraints : row.constraints;
      const originals = new Map(row.userMessages.map(message => [message.id, message]));
      for (const message of draft.userMessages) originals.set(message.id, message);
      const userMessages = [...originals.values()];
      const allFiles = new Map((row.files ?? []).map(file => [file.id, file]));
      for (const file of files) allFiles.set(file.id, file);
      const change = { userMessages, constraints, files: [...allFiles.values()], followUps: [...(row.followUps ?? []), follow],
        ...mergePins(row, draft) };
      if (!live) {
        if (!row.initialResult) {
          change.initialResult = { status: row.status, phase: row.phase, summary: row.summary, delivery: row.delivery };
        }
        Object.assign(change, { status: follow.status, phase: "plan", finished: null, summary: "", delivery: null });
      }
      const previous = Object.fromEntries(Object.keys(change).map(key => [key, row[key]]));
      Object.assign(row, change);
      try { await this.#save(); } catch (error) {
        Object.assign(row, previous);
        this.#changed(row);
        throw error;
      }
      if (generation !== this.#generation) {
        this.#interruptRow(row);
        this.#changed(row);
        throw new RpcError(-32001, "Agent 已断开，追加已中断。");
      }
      const turn = { order: ++this.#leadOrder, follow, requirement, quote: draft.quote, retry: draft.retry, images, files, brief: { userMessages, constraints },
        hubThreadId: draft.hubThreadId, resume: Boolean(live || session), pins: mergePins(draft) };
      if (live) {
        live.queue.push(turn);
      } else {
        this.#live.set(row.id, { row, current: turn, queue: [], config: { ...config, workerLimit: row.workerLimit },
          abort: new AbortController() });
      }
      this.publish(this.#view(row));
      return structuredClone(row);
    });
  }

  /**
   * A requirement's lead that the user types in is talked to like a project session: the same
   * prompt, tools and model as the project's "+" conversation, and nothing goes to the hub.
   * Returns the options to open it with, or null while the requirement itself runs.
   */
  async directLead(thread) {
    const row = thread?.role === "lead" ? this.#rows.get(thread.requirementId) : null;
    if (!row || row.leadThreadId !== thread.threadId) throw invalid("Unknown requirement lead");
    if (this.#live.has(row.id)) return null;
    const options = await this.conversationOptions("act", { projectId: row.project.id,
      expectedProjectCwd: row.project.cwd, current: thread });
    return { ...options, projectId: row.project.id };
  }

  #transition(id, apply) {
    const operation = (this.#transitions.get(id) ?? Promise.resolve()).catch(() => {}).then(apply);
    const release = () => {
      if (this.#transitions.get(id) === operation) this.#transitions.delete(id);
    };
    this.#transitions.set(id, operation);
    operation.then(release, release);
    return operation;
  }

  launch(id) {
    const run = this.#live.get(id);
    if (!run || run.operation) return;
    run.operation = this.#runLead(run).finally(() => {
      this.#leadSlots.delete(run);
      this.#drainLeads();
    });
    return run.operation;
  }

  #drainLeads() {
    const limit = this.#config?.requirementLimit || Infinity;
    if (!this.#waitingLeads.size || this.#leadSlots.size >= limit) return;
    // A follow-up can become ready later than a newer, independent requirement.
    const ready = [...this.#waitingLeads.keys()].sort((a, b) => a.current.order - b.current.order);
    for (const run of ready) {
      if (this.#leadSlots.size >= limit) break;
      if (run.abort.signal.aborted) continue;
      const resume = this.#waitingLeads.get(run);
      this.#waitingLeads.delete(run);
      this.#leadSlots.add(run);
      resume();
    }
  }

  async #waitForLead(run) {
    const { signal } = run.abort;
    const slot = Promise.withResolvers();
    this.#waitingLeads.set(run, slot.resolve);
    this.#drainLeads();
    if (this.#leadSlots.has(run)) return;
    // A waiting follow-up must not hold a file needed by the lead ahead of it.
    if (run.current.follow) this.release(run.row.id);
    signal.addEventListener("abort", slot.resolve, { once: true });
    await slot.promise;
    signal.removeEventListener("abort", slot.resolve);
    this.#waitingLeads.delete(run);
  }

  async #runLead(run) {
    const { row, abort } = run;
    while (!abort.signal.aborted) {
      await this.#waitForLead(run);
      if (abort.signal.aborted) return;
      const turn = run.current;
      if (this.#config?.projects.get(row.project.id)?.cwd !== row.project.cwd) {
        await this.#transition(row.id, () => this.#finish(run, "interrupted", "原项目已停用或目录有变动。"));
        return;
      }
      turn.ready = Promise.withResolvers();
      let result;
      try {
        const answer = answerOf(row, turn.follow);
        const words = retried(turn.retry, quoted(turn.quote, turn.requirement));
        const delivery = deliveryPins(handoffMessage(answer ? `${words}\n\n${ANSWER_NOTE[answer]}` : words, row.project, turn.files), turn.pins,
          this.capabilities.forProject(row.project.cwd));
        const readOnly = answer === "question";
        const { missingSkills, missingMcp } = delivery;
        Object.assign(turn, { missingSkills, missingMcp });
        row.missingSkills = [...new Set([...(row.missingSkills ?? []), ...missingSkills])];
        row.missingMcp = [...new Set([...(row.missingMcp ?? []), ...missingMcp])];
        if (turn.follow) turn.follow.status = "running";
        turn.lastEventAt = Date.now();
        (turn.follow ?? row).started = turn.lastEventAt;
        this.#setPhase(run, "plan");
        await this.#update(row, { status: "running" });
        result = await this.run({
          threadId: row.leadThreadId, cwd: row.project.cwd, ...(!turn.resume && { name: "需求 · " + row.title }),
          persist: true, ...await this.#projectRoleOptions(run, turn, "lead"),
          tools: readOnly ? READ_ONLY_TOOLS : undefined,
          repeatFailureThreshold: run.config.repeatFailureThreshold,
          hostTools: [runWorker, collectWorker, readWorkerReport, LEAD_QUESTION, updatePlan, updateProjectMapTool],
          // The user may have talked to the lead since, so resume its latest session.
          resume: turn.resume, sessionRef: this.leadSession?.(row.leadThreadId) ?? row.sessionRef,
        }, { role: "lead", requirementId: row.id, source: row.project.name, readOnly,
          approval: readOnly ? "plan" : this.#config?.approvalMode ?? "ask" }, delivery.text,
        contextFor(turn.brief, this.#leadRole, delivery.notes), abort.signal, turn.images);
      } catch (error) {
        result = { status: "failed", text: error instanceof UnavailableModel ? error.message : "项目主控执行失败。" };
      } finally {
        turn.ready.resolve();
        delete turn.ready;
      }
      const more = await this.#transition(row.id, () =>
        !abort.signal.aborted && this.#finish(run, result.status, result.text, result.sessionRef));
      if (!more) return;
      this.#leadSlots.delete(run);
    }
  }

  async updatePlan(thread, args, signal) {
    const run = this.#live.get(thread.requirementId);
    if (!run || thread.threadId !== run.row.leadThreadId || thread.role !== "lead") throw invalid("只能更新当前需求的步骤。");
    const plan = planSteps(args);
    const turn = run.current;
    return this.#transition(run.row.id, async () => {
      if (signal.aborted || run.abort.signal.aborted || this.#live.get(run.row.id) !== run || run.current !== turn) {
        throw new RpcError(-32001, "这轮需求已结束。");
      }
      const target = turn.follow ?? run.row;
      const previous = target.plan;
      const previousPhase = run.row.phase;
      const previousSummary = target.changeSummary;
      if (typeof args.changeSummary === "string" && args.changeSummary.trim()) {
        target.changeSummary = args.changeSummary.trim().slice(0,240);
      }
      target.plan = plan;
      if (previousPhase === "plan" && plan.some(step => step.status !== "pending")) this.#setPhase(run, "exec");
      try { await this.#save(); }
      catch {
        target.plan = previous;
        target.changeSummary = previousSummary;
        this.#setPhase(run, previousPhase);
        this.publish(this.#view(run.row));
        throw new RpcError(-32001, "暂时无法保存需求步骤，请重试。");
      }
      this.publish(this.#view(run.row));
      return this.planResult(args,
        run.row.workers.filter(worker => worker.followUpId === turn.follow?.id && worker.picked).map(worker => worker.picked));
    });
  }

  #reportsFor(thread) {
    if (!thread?.report?.workerReports || this.sourceThread?.(thread.threadId) !== thread) return;
    let projectId = thread.projectId;
    if (thread.role === "lead" && !thread.direct) {
      const run = this.#live.get(thread.requirementId);
      if (!run || run.abort.signal.aborted || run.row.leadThreadId !== thread.threadId) return;
      projectId = run.row.project.id;
    } else if (thread.role !== "act" && thread.role !== "lead") return;
    const project = this.#config?.projects.get(projectId);
    if (project && project.cwd === thread.cwd) return thread.report.workerReports;
  }

  readWorkerReport(thread, args) {
    const { ref, offset = 0, limit = REPORT_PAGE } = args ?? {};
    if (typeof ref !== "string" || !Number.isSafeInteger(offset) || offset < 0 ||
        !Number.isInteger(limit) || limit < 1 || limit > REPORT_PAGE ||
        Object.keys(args).some(key => !["ref", "offset", "limit"].includes(key))) {
      throw invalid("请提供报告引用和有效的读取范围。");
    }
    // Only the issuing turn knows the pair. Never resolve a model-supplied session or item ID.
    const target = this.#reportsFor(thread)?.get(ref);
    const child = target && this.sourceThread(target.threadId);
    const item = child?.items.get(target.itemId);
    const owned = child?.role === "worker" && (thread.role === "act" || thread.direct
      ? child.parentThreadId === thread.threadId && child.projectId === thread.projectId
      : child.requirementId === thread.requirementId);
    if (!owned || child.cwd !== thread.cwd || item?.kind !== "assistant" ||
        item.stopReason !== "stop" || !item.text) {
      throw invalid("报告引用无效或已过期，只能查回自己本轮派出的最终报告。");
    }
    let cursor = 0, page = "", more = false;
    for (const char of item.text) {
      if (cursor - offset === limit) { more = true; break; }
      if (cursor >= offset) page += char;
      cursor++;
    }
    if (!page) throw invalid("起始位置超出报告范围。");
    return hostResult(`[执行报告快照 offset=${offset} ${more ? "nextOffset=" + cursor : "已到末尾"}]\n${page}`);
  }

  #workerResult({ worker, owner, reports, run, changes = [], job, expectedKeys }, result) {
    const ok = worker.status === "done";
    let footer = "";
    if (ok && result?.itemId && reports && reports === this.#reportsFor(owner)) {
      const ref = "wr_" + randomUUID();
      const target = { threadId: worker.threadId, itemId: result.itemId };
      footer = "\n[本轮报告 " + ref + "]";
      if (expectedKeys) {
        const items = this.sourceThread(worker.threadId)?.items.values() ?? [];
        const { hint, coverage } = checkCoverage(expectedKeys, result.text, items, reports.values());
        if (coverage) target.coverage = coverage;
        if (hint) footer += "\n[清单核对 " + bound(hint, 720, "…") + "]";
      }
      reports.set(ref, target);
    }
    let body = result?.text || worker.summary || "执行 Agent 已结束。";
    // Reserve the collection header before computing the missing range in the original report.
    const budget = 4000 - Buffer.byteLength(footer) - (job ? 128 : 0);
    const files = bound(changedFilesReport(changes, run.row.project.cwd),
      Math.max(1000, budget - Buffer.byteLength(body)), "\n[…]\n");
    const available = budget - Buffer.byteLength(files);
    if (footer && Buffer.byteLength(body) > available) {
      // Reserve space for the largest cursor and page size, then suggest only the missing text.
      const marker = (offset, limit) => `\n[…已节选，查回用 offset=${offset} limit=${limit}…]\n`;
      const { head, tail, offset, omitted } = bookends(body, available - Buffer.byteLength(marker(4000, REPORT_PAGE)));
      body = head + marker(offset, Math.min(omitted, REPORT_PAGE)) + tail;
    } else body = bound(body, available, "\n[…已节选…]\n");
    return hostResult(body + footer + files, !ok);
  }

  #checkWorker(thread, args, signal) {
    if (args.expectedKeys !== undefined && !validAssignment(args.expectedKeys)) {
      throw invalid("expectedKeys 须为 1 到 16 个不同的编号，每个限 1 到 80 个字符。");
    }
    if (args.background === undefined || args.background === false) return;
    if (args.background !== true || args.kind !== "readonly") throw invalid("只有只读任务支持异步派发。");
    if (signal.aborted || !this.#reportsFor(thread)) throw invalid("当前主控回合已失效。");
  }

  // Keep the lifetime of an acknowledged job independent of its short hostTool/call request.
  endWorkerTurn(thread) {
    delete thread.report?.workerReports;
    const group = this.#background.get(thread);
    if (!group) return 0;
    this.#background.delete(thread);
    for (const job of group.jobs.values()) if (!job.result) job.abort.abort();
    group.wake?.();
    this.#drain();
    return group.jobs.size;
  }

  steeringQueued(thread) {
    this.#background.get(thread)?.wake?.();
    for (const entry of [...this.#queue, ...this.#active]) {
      if (entry.owner === thread) entry.yieldWait?.();
    }
  }

  async collectWorker(thread, args, signal) {
    const { action = "wait", job: id } = args ?? {};
    if (!args || typeof args !== "object" || Array.isArray(args) ||
        Object.keys(args).some(k => !["job", "action"].includes(k) && !(action === "steer" && k === "message")) ||
        !["wait", "poll", "cancel", "steer"].includes(action) ||
        (id !== undefined && (typeof id !== "string" || !id)) || (["cancel","steer"].includes(action) && !id)) {
      throw invalid("请指定有效的收取方式，撤回时必须填写任务编号。");
    }
    const group = this.#background.get(thread);
    const target = id && group?.jobs.get(id);
    if (!group || group.reports !== this.#reportsFor(thread) || (id && !target)) {
      throw invalid("任务编号无效、已收取或本轮没有可收取的任务。");
    }
    if (group.wake) throw invalid("已有收取请求正在等待。");
    signal.throwIfAborted();
    if (action === "steer") {
      const message = text(args.message, "worker steer", 8000);
      if (target.result || target.abort.signal.aborted) throw invalid("任务已结束，请收取结果。");
      if (target.worker.status === "queued") {
        target.worker.task = text(target.worker.task + "\n补充指示：" + message, "worker task", 8000);
      } else {
        const worker = this.sourceThread(target.worker.threadId);
        if (worker?.role !== "worker" || !worker.readOnly) throw invalid("无法调整该执行任务。");
        await this.#sendSteer(worker, [{type:"text",text:message}], contextFor(target.brief, WORKER_ROLE));
      }
      return hostResult("已送入只读任务 " + id + "，仍需收取结果。");
    }
    if (action === "cancel" && !target.result) {
      target.abort.abort();
      this.#drain();
    }
    // One serial collector, woken by completion, cancellation, or a change of grants.
    while (target ? !target.result : !group.ready.length) {
      if (action === "wait" && thread.queue?.steering?.length) {
        return hostResult("用户插话，暂停等待。保留未收取任务 " + [...group.jobs.keys()].join("、"));
      }
      if (action === "poll") return hostResult(`尚未完成，本轮待收取 ${group.jobs.size} 项。`);
      const { promise, resolve } = Promise.withResolvers();
      group.wake = resolve;
      signal.addEventListener("abort", resolve, { once: true });
      await promise;
      signal.removeEventListener("abort", resolve);
      delete group.wake;
      signal.throwIfAborted();
      if (this.#background.get(thread) !== group || group.reports !== this.#reportsFor(thread)) {
        throw invalid("回合已结束或权限已变化，任务已失效。");
      }
    }
    const selected = target ?? group.ready[0];
    group.ready.splice(group.ready.indexOf(selected), 1);
    group.jobs.delete(selected.id);
    if (!group.jobs.size) this.#background.delete(thread);
    const header = `[job=${selected.id} ${selected.worker.status} 剩余 ${group.jobs.size}]\n`;
    if (selected.abort.signal.aborted) return hostResult(header + "任务已撤回。");
    return hostResult(header + selected.result.content[0].text, selected.result.isError);
  }

  worker(thread, args, signal) {
    const run = this.#live.get(thread.requirementId);
    if (!run || thread.threadId !== run.row.leadThreadId || thread.role !== "lead" ||
        !["readonly", "modify"].includes(args.kind)) throw invalid("Invalid worker request");
    if (args.kind === "modify" && this.#config?.approvalMode === "plan") {
      throw new RpcError(-32001, "只读规划模式只能派发只读任务。");
    }
    if (args.kind === "modify" && answerOf(run.row, run.current.follow) === "question") {
      throw new RpcError(-32001, "这轮只回答提问，只能派发只读任务。");
    }
    this.#checkWorker(thread, args, signal);
    const task = text(args.task, "worker task", 8000);
    const turn = run.current;
    const said = [...turn.brief?.userMessages.map(message => message.text) ?? [], ...turn.heard ?? []];
    return this.#assignment(args, said, thread, assignment => {
      if (assignment.named && (signal.aborted || run.abort.signal.aborted || this.#live.get(run.row.id) !== run || run.current !== turn)) {
        throw new RpcError(-32001, "这轮需求已结束。");
      }
      return this.#startWorker(run, thread, task, args, signal, assignment);
    });
  }

  #startWorker(run, thread, task, args, signal, assignment) {
    const row = run.row;
    const worker = { threadId: row.leadThreadId + "-w" + (row.workers.length + 1),
      ...(run.current.follow && { followUpId: run.current.follow.id }),
      task, kind: args.kind, ...(assignment.picked && { picked: assignment.picked.model }), ...(assignment.named && { named: true }), title: title(args.title, task), status: "queued", summary: "" };
    row.workers.push(worker);
    this.#worked(run);
    this.#setPhase(run, "exec");
    this.#changed(row);
    return this.#enqueueWorker(run, thread, worker, signal, { ...args, assignment }, run.current);
  }

  /**
   * A worker for a project session the user opened directly. It has no requirement record:
   * the session's own thread stands in for the lead, and the worker shares its file locks.
   */
  directWorker(thread, args, signal) {
    const direct = thread.role === "act" || (thread.role === "lead" && thread.direct);
    if (!direct || !["readonly", "modify"].includes(args?.kind)) throw invalid("Invalid worker request");
    const config = this.#config;
    const project = config?.projects.get(thread.projectId);
    if (!project || project.cwd !== thread.cwd) throw invalid("Project is not registered or unavailable");
    if (args.kind === "modify" && (thread.approval ?? config.approvalMode) === "plan") {
      throw new RpcError(-32001, "只读规划模式只能派发只读任务。");
    }
    // "用 X 做" and "开始吧" may be separate messages, so the last few count, not the whole session.
    const spoken = [...thread.items.values()].filter(item => item.kind === "user").slice(-3).map(item => visibleText(item.input));
    this.#checkWorker(thread, args, signal);
    const task = text(args.task, "worker task", 8000);
    return this.#assignment(args, spoken, thread, assignment => {
      if (assignment.named) {
        if (signal.aborted) throw new RpcError(-32001, "当前主控回合已失效。");
        this.#checkWorker(thread, args, signal);
      }
      return this.#startDirectWorker(thread, project, task, args, signal, assignment);
    });
  }

  #startDirectWorker(thread, project, task, args, signal, assignment) {
    const config = this.#config;
    let run = this.#direct.get(thread.threadId);
    if (!run) this.#direct.set(thread.threadId, run = { count: 0, abort: new AbortController() });
    Object.assign(run, { config, row: { project: { id: project.id, name: project.name, cwd: project.cwd } } });
    let threadId;
    do threadId = thread.threadId + "-w" + ++run.count;
    while (this.sourceThread?.(threadId));
    const worker = { threadId, task, kind: args.kind, title: title(args.title, task), status: "queued", summary: "" };
    // Kept with the turn's report, so the next message starts over.
    if (assignment.picked && thread.report) (thread.report.handedOut ??= []).push(assignment.picked.model);
    return this.#enqueueWorker(run, thread, worker, signal, { ...args, assignment });
  }

  #enqueueWorker(run, owner, worker, signal, {background, expectedKeys, assignment}, turn) {
    const brief = turn ? turn.brief : directBrief(owner.report?.input);
    const reports = this.#reportsFor(owner);
    const entry = { run, turn, worker, signal, direct: !turn, brief, owner, reports, expectedKeys, assignment };
    if (!background && (worker.kind !== "readonly" || !reports)) return new Promise(resolve => {
      this.#queue.push({ ...entry, resolve });
      this.#drain();
    });
    // A synchronous read can hand back a job receipt on steering. Keep the
    // worker independent of the host call only after that handoff succeeds.
    const abort = new AbortController();
    entry.signal = abort.signal;
    if (!background) return new Promise(resolve => {
      const cancel = () => abort.abort();
      if (signal.aborted) cancel();
      else signal.addEventListener("abort", cancel, {once:true});
      entry.resolve = result => {
        signal.removeEventListener("abort", cancel);
        delete entry.yieldWait;
        resolve(result);
      };
      entry.yieldWait = () => {
        if (signal.aborted || reports !== this.#reportsFor(owner)) return;
        delete entry.yieldWait;
        signal.removeEventListener("abort", cancel);
        resolve(this.#trackJob(entry,abort));
      };
      if (owner.queue?.steering?.length) entry.yieldWait();
      this.#queue.push(entry);
      this.#drain();
    });
    const receipt = this.#trackJob(entry,abort);
    this.#queue.push(entry);
    this.#drain();
    return Promise.resolve(receipt);
  }

  #trackJob(entry,abort) {
    const {owner, reports, worker, brief} = entry;
    let group = this.#background.get(owner);
    if (!group) this.#background.set(owner, group = { reports, jobs: new Map(), ready: [] });
    const job = entry.job = { id: "wj_" + randomUUID(), abort, worker, brief };
    group.jobs.set(job.id, job);
    entry.resolve = result => {
      if (this.#background.get(owner) !== group) return;
      job.result = result;
      group.ready.push(job);
      group.wake?.();
    };
    return hostResult(`已接收 job=${job.id}。本轮用 collect_worker 收取或撤回。`);
  }

  /** A sub-agent went on with the fallback model, so its row shows what really did the work. */
  workerFellBack(thread) {
    const entry = [...this.#active].find(({ direct, worker }) => !direct && worker.threadId === thread.threadId);
    if (!entry) return;
    Object.assign(entry.worker, { model: thread.model, fallback: true });
    this.#changed(entry.run.row);
  }

  recordFileChange(thread, change) {
    const entry = thread.role === "worker" ? [...this.#active].find(candidate =>
      candidate.worker.threadId === thread.threadId && (candidate.direct
        ? candidate.owner.threadId === thread.parentThreadId : candidate.run.row.id === thread.requirementId)) : null;
    if (entry) countChange(entry.changes ??= [], change, entry.worker.title);
    if (thread.parentThreadId || !thread.requirementId) return;
    const run = entry?.run ?? this.#live.get(thread.requirementId);
    if (!run || (!entry && (thread.role !== "lead" || thread.threadId !== run.row.leadThreadId))) return;
    const { row } = run;
    const author = entry?.worker.title ?? "主控";
    countChange(row.changedFiles ??= [], change, author);
    countChange(changesFor(row, entry?.turn ?? run.current), change, author);
    // Where models are offered for work, a lead that edits files itself shows with its own model.
    if (!entry && thread.model && this.#offered.length) {
      const { provider, id } = thread.model;
      if (run.current.follow) run.current.follow.leadModel = { provider, id };
      else row.initialLeadModel = { provider, id };
    }
    this.#changed(row);
  }

  #drain() {
    for (const entry of [...this.#queue]) {
      const { run, worker, signal, resolve } = entry;
      const cancelled = run.abort.signal.aborted || signal.aborted;
      const active = [...this.#active];
      if (!cancelled && (active.filter(other => other.run === run).length >= run.config.workerLimit ||
          (worker.kind === "modify" && active.some(other => other.worker.kind === "modify" &&
            other.run.row.project.cwd === run.row.project.cwd)))) continue;
      this.#queue.splice(this.#queue.indexOf(entry), 1);
      if (cancelled) {
        worker.status = "stopped";
        resolve(hostResult("任务已撤回。", true));
        if (!entry.direct) this.#changed(run.row);
      } else {
        this.#active.add(entry);
        entry.operation = this.#runWorker(entry).finally(() => {
          this.#active.delete(entry);
          this.#drain();
        }).catch(this.onError);
      }
    }
  }

  async #runWorker(entry) {
    const { run, turn, worker, signal, direct, owner, brief } = entry;
    let result;
    const { row, config, abort } = run;
    const combined = AbortSignal.any([signal, abort.signal]);
    const readOnly = worker.kind === "readonly";
    worker.status = "running";
    if (!direct) this.#changed(row);
    try {
      const requested = splitPins(worker.task);
      const selection = direct ? this.#roleOptions(config, "worker", null, row.project, entry.assignment)
        : this.#projectRoleOptions(run, turn, "worker", entry.assignment);
      const options = selection instanceof Promise ? await selection : selection;
      combined.throwIfAborted();
      const catalog = this.capabilities.forProject(row.project.cwd);
      const deliver = model => deliveryPins(requested.body, mergePins(turn?.pins, requested),
        readOnly || externalAgent(model) ? { ...catalog, mcp: [] } : catalog);
      if (!direct) {
        worker.model = options.model;
        if (options.fallback?.unavailablePrimary) worker.fallback = true;
        this.#changed(row);
      }
      const identity = direct
        ? { parentThreadId: owner.threadId, projectId: row.project.id, lockOwner: owner.threadId }
        : { requirementId: row.id };
      const approval = direct ? owner.approval ?? config.approvalMode : this.#config?.approvalMode ?? "ask";
      const start = (options, delivery = deliver(options.model)) => this.run({
        threadId: worker.threadId, cwd: row.project.cwd, name: "执行 · " + worker.title, persist: true,
        ...options,
        tools: readOnly ? READ_ONLY_TOOLS : undefined,
        repeatFailureThreshold: config.repeatFailureThreshold,
      }, { role: "worker", ...identity, readOnly, approval: readOnly ? "plan" : approval }, delivery.text + checklist(entry.expectedKeys),
      contextFor(brief, externalAgent(options.model) ? EXTERNAL_ROLE : WORKER_ROLE, delivery.notes), combined);
      result = await start(options);
      // filo-agent changes to the fallback model by itself. Another agent cannot, so the work starts over.
      if (result.modelError?.unavailable && options.fallback && !combined.aborted) {
        const { model, thinking } = options.fallback;
        Object.assign(worker, { threadId: worker.threadId + "-f", ...(!direct && { model, fallback: true }) });
        if (!direct) this.#changed(row);
        result = await start({ ...options, model, thinking, fallback: undefined });
      }
      worker.status = combined.aborted ? "stopped" : result.status;
      if (!direct) {
        worker.summary = combined.aborted ? "" : bound(result.text || "", 4000, "\n[…节选，原文见执行会话…]\n");
        worker.sessionRef = result.sessionRef;
      }
    } catch (error) {
      worker.status = combined.aborted ? "stopped" : "failed";
      if (!combined.aborted && error instanceof UnavailableModel) worker.summary = error.message;
    } finally {
      if (!direct) {
        turn.workerActivity?.delete(worker.threadId);
        if (run.current === turn && !run.abort.signal.aborted && !row.workers.some(w => ACTIVE.has(w.status))) {
          this.#setPhase(run, "review");
          turn.activity = null;
          turn.lastEventAt = Date.now();
        }
        this.#changed(row);
      }
      entry.resolve(this.#workerResult(entry, result));
    }
  }

  async stop(id) {
    const run = this.#live.get(id);
    if (!run) throw new RpcError(-32001, "Requirement is not running");
    run.abort.abort();
    this.#drain();
    await Promise.allSettled([run.operation]);
    await this.#transition(id, () => this.#finish(run, "stopped", "需求已停止。"));
    return structuredClone(run.row);
  }

  cancelled() {
    this.#drain();
  }

  interrupt() {
    this.#generation++;
    for (const { row, abort } of this.#live.values()) {
      this.#interruptRow(row);
      abort.abort();
      this.release(row.id);
      this.#changed(row);
    }
    this.#live.clear();
    for (const thread of this.#background.keys()) this.endWorkerTurn(thread);
    this.#drain();
  }

  #interruptRow(row) {
    row.status = "interrupted";
    row.initialResult ??= { status: row.status, phase: row.phase, summary: row.summary, delivery: row.delivery };
    for (const worker of row.workers) if (ACTIVE.has(worker.status)) worker.status = "stopped";
    for (const follow of row.followUps ?? []) if (ACTIVE.has(follow.status)) follow.status = "interrupted";
  }

  async #finish(run, outcome, response, sessionRef) {
    const { row, current } = run;
    if (this.#live.get(row.id) !== run) return false;
    const status = outcome === "aborted" ? "stopped" : outcome;
    const next = ["stopped", "interrupted"].includes(status) ? null : run.queue.shift();
    if (next) {
      run.current = next;
    } else {
      this.#live.delete(row.id);
      run.abort.abort();
      for (const { follow } of run.queue) follow.status = status;
      this.#drain();
      await Promise.allSettled([...this.#active].filter(entry => entry.run === run).map(entry => entry.operation));
      this.release(row.id);
    }
    const summary = bound(response || "项目主控已结束。", 4000, "\n[…完整汇报见项目主控会话…]\n");
    const changed = changesFor(row, current);
    const roundTitle = current.follow?.title ?? row.title;
    if (status === "done" && this.#config?.approvalMode !== "plan" && !answerOf(row, current.follow)) {
      const paths = changed.filter(file => file.add !== 0 || file.del !== 0).map(file => file.path);
      await this.recordTask(row.project.cwd, roundTitle, paths)
        .catch(() => this.onError("无法保存项目地图中的最近任务。"));
    }
    const report = current.follow ?? (row.initialResult = {});
    const { missingSkills = [], missingMcp = [] } = current;
    // Each round keeps its own end, so the hub's cards can say how long each one ran.
    const finished = Date.now();
    const steps = status === "done" ? nextSteps(response) : [];
    Object.assign(report, { status, phase: row.phase, summary, delivery: "pending", missingSkills, missingMcp, finished,
      ...(steps.length && { nextSteps: steps }) });
    await this.#update(row, { ...(next ? { status: "queued" } : { status, finished }),
      ...(sessionRef && { sessionRef }), summary, delivery: "pending" }).catch(this.onError);
    if (!next) this.onFinish(row);
    const missing = [missingSkills.length ? `未加载的技能 ${missingSkills.join("、")}` : "",
      missingMcp.length ? `未加载的 MCP 服务器 ${missingMcp.join("、")}` : ""].filter(Boolean);
    // A busy hub may be awaiting a steer for this very row. Never hold the
    // row's transition lock while waiting for the hub to accept a report.
    const hub = current.hubThreadId;
    this.#deliver(hub, async () => {
      const receipt = await this.report(hub,
        REPORT_PREFIX + row.id + "\n" + row.project.name + " · " + roundTitle + "\n\n" + summary +
          (missing.length ? "\n\n" + missing.join("\n") : ""), row.leadThreadId).catch(() => false);
      report.delivery = receipt ? "submitted" : "unavailable";
      if (typeof receipt === "string") report.reportItemId = receipt;
      const latest = row.followUps?.findLast(f => f.summary !== undefined) ?? row.initialResult;
      await this.#update(row, latest === report && row.delivery === "pending" ? {delivery:report.delivery} : {});
    });
    return Boolean(next);
  }

  #update(row, change) {
    Object.assign(row, change);
    this.publish(this.#view(row));
    return this.#save();
  }

  #changed(row) {
    this.#update(row, {}).catch(this.onError);
  }

  #save() {
    const content = JSON.stringify([...this.#rows.values()]) + "\n";
    const write = this.#writes.catch(() => {}).then(async () => {
      const temporary = this.file + "." + randomUUID();
      try {
        await writeFile(temporary, content, { mode: 0o600 });
        await rename(temporary, this.file);
      } finally {
        await rm(temporary, { force: true });
      }
    });
    this.#writes = write;
    return write;
  }

  async flush() {
    await Promise.allSettled(this.#transitions.values());
    await Promise.allSettled(this.#deliveries.values());
    return this.#writes;
  }
}

export function dispatchError(error) {
  return hostResult(error instanceof RpcError ? error.message : "调度请求未完成。", true);
}
