import { createHash, randomUUID } from "node:crypto";
import { readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { mergeChange } from "./file-changes.js";
import { RpcError } from "./rpc.js";
import { HUB_QUESTION, LEAD_QUESTION } from "./questions.js";
import { updateProjectMapTool } from "./project-maps.js";
import { attachmentNotes, describeAttachments, handoffMessage } from "./hub-attachments.js";
import { Capabilities, deliveryPins, mergePins, pinNotes, pinWarnings, requestedPins, splitPins } from "./capabilities.js";

const ACTIVE = new Set(["starting", "running"]);
const WORKER_ACTIVE = new Set(["queued", ...ACTIVE]);
const REPORT_PREFIX = "项目回报 ";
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
const propose = tool("propose_requirement", "提出需求",
  "提出需求，由核心按用户设置决定是否需要确认。每次给出项目匹配理由和把握。用原始用户消息的条目编号引用要求和附件。只在用户明确要求修改附件时标记 modify。", {
    project: { type: "string", description: "项目列表中的登记编号。" },
    title: textField, requirement: textField, reason: textField,
    confidence: { type: "string", enum: ["high", "medium", "low"],
      description: "对项目归属的把握。只有用户明确指定，或需求与登记项目明确且唯一匹配时才填 high。" },
    ...requirementFields,
  }, ["project", "requirement", "userMessageIds"]);
const proposeNew = tool("propose_new_project", "新建项目",
  "工作区里没有适合的项目时，提议新建项目。用户确认后，宿主会创建空目录并登记，核心再派发。", {
    name: { type: "string", description: "项目目录名，只填一个目录名。" },
    description: textField, reason: textField, title: textField, requirement: textField, ...requirementFields,
  }, ["name", "description", "reason", "requirement", "userMessageIds"]);
const followUp = tool("follow_up_requirement", "追加到需求",
  "用户追问、补充或修改已派出的同一个需求时使用。核心按用户设置交给原项目主控。只在用户明确要求修改附件时标记 modify。", {
    id: { type: "string", description: "已派需求编号，来自最近的需求、确认结果或项目回报。" },
    message: textField, ...requirementFields,
  }, ["id", "message", "userMessageIds"]);
const runWorker = tool("run_worker", "派给执行 Agent",
  "把一项写全的子任务交给执行 Agent，等待并返回执行结果。只派值得单独开上下文的大任务，小任务自己做。执行 Agent 只看得到任务文本。", {
    kind: { type: "string", enum: ["readonly", "modify"] }, task: textField, title: textField,
  }, ["kind", "task"]);
const PLAN_STATUSES = ["pending", "in_progress", "done"];
const updatePlan = {
  ...tool("update_plan", "更新步骤", "公布或更新需求卡上的步骤，每次传入完整清单。", {
    steps: { type: "array", minItems: 1, maxItems: 12, items: { type: "object", required: ["title", "status"], properties: {
      title: textField, status: { type: "string", enum: PLAN_STATUSES },
    } } },
  }, ["steps"]),
  sequential: true,
  promptGuidelines: ["多步骤任务开工前先公布步骤。完成一步或计划变化时更新清单。工作期间通常只有一步在进行中。"],
};

// One project lead, two entrances (docs/decisions.md 2026-12-13): the hub hands a requirement to
// a lead, or the user opens a project session from the sidebar and talks to it directly.
// Both divide the work the same way; only where the request comes from and where the result goes differ.
const LEAD_RULES = [
  "简单任务自己做：改一处代码、解释一段代码、修一个容易定位的问题，都直接动手，不派执行 Agent。",
  "大任务才拆开交给执行 Agent（run_worker）。只读调研可以在同一次回复里一起派出，并行进行；修改任务一次只派一个，上一个结果回来后再派下一个。",
  "执行 Agent 只看得到任务文本，任务要写全：目标、从项目地图里点名的起始文件、约束和完成标准。",
  "执行 Agent 的结果先核对再采用。",
  "确定做法后用 update_plan 公布 3 到 7 个具体步骤，做完一步更新一次；一两步就能做完的事不用公布。",
  "学到值得留给下次的项目知识（目录和文件的用途、约定、容易出错的地方），或发现项目地图有误时，用 update_project_map 更新对应小节。",
];
const LEAD_ROLE = ["你是这个项目的项目主控。需求由中控转来，用户一般不在场。", ...LEAD_RULES,
  "需要用户决定（选方案、改范围、有破坏性的操作）时用 ask_user 提问，不要猜。",
  "完成后写简短汇总：做了什么、改了哪些文件、怎么验证的、还要用户决定或处理什么。核心会把汇总转回中控，向中控汇报。"].join("\n");
export const ACT_ROLE = ["你是这个项目的项目主控，用户直接和你对话。", ...LEAD_RULES,
  "需要用户决定（选方案、改范围、有破坏性的操作）时直接在回复里问，不要猜。",
  "做完后直接告诉用户：做了什么、改了哪些文件、怎么验证的。"].join("\n");
const WORKER_ROLE = "你是执行 Agent。完成子任务后向项目主控汇报。";
export const ACT_HOST_TOOLS = [runWorker, updatePlan, updateProjectMapTool];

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

function modelPreferences(value) {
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
  return { hub: roleModel(value.hub), lead: roleModel(value.lead), worker: roleModel(value.worker), projects,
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
  const chars = [...value];
  const budget = Math.floor((limit - Buffer.byteLength(separator)) / 2);
  const take = chars => {
    let used = 0;
    let out = "";
    for (const char of chars) {
      used += Buffer.byteLength(char);
      if (used > budget) break;
      out += char;
    }
    return out;
  };
  return take(chars) + separator + [...take(chars.reverse())].reverse().join("");
}

function title(value, fallback) {
  const line = (typeof value === "string" && value.trim() ? value : fallback).trim().split("\n")[0];
  return [...line].slice(0, 30).join("");
}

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
  return !text || text.startsWith(REPORT_PREFIX) ? "" : "本条用户原话的引用编号是 " + reference(input)
    + "。提出需求或追加时在 userMessageIds 中使用该引用编号。";
}

function contextFor(requirement, role, notes) {
  const original = bound(requirement.userMessages.map(item => item.text).join("\n\n"), 2000, "\n[…]\n");
  return { ...(notes && { hidden: notes }), sections: {
    role,
    "requirement-brief": ["用户原话", original, "约束", requirement.constraints].join("\n"),
  } };
}

export class Dispatch {
  #rows = new Map();
  #live = new Map();
  #direct = new Map(); // project session thread id -> its directly dispatched workers
  #active = new Set();
  #queue = [];
  #writes = Promise.resolve();
  #transitions = new Map();
  #generation = 0;
  #config = null;

  constructor({ file, publish, run, report, release, onError, leadSession, sourceThread, availableModels,
    capabilities = new Capabilities(), recordTask = () => Promise.resolve(), onFinish = () => {} }) {
    Object.assign(this, { file, publish, run, report, release, onError, leadSession, sourceThread, availableModels, capabilities, recordTask, onFinish });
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
    hubDispatch = "confirm", ptc = false, modelPreferences: preferences }) {
    if (!Array.isArray(projects) || !Number.isInteger(workerLimit) || workerLimit < 1 || workerLimit > 6) {
      throw invalid("Invalid project catalog or worker limit");
    }
    if (!["ask", "plan", "edits", "full"].includes(approvalMode)) throw invalid("Invalid approval mode");
    if (!["auto", "confirm"].includes(hubDispatch)) throw invalid("Invalid hub dispatch mode");
    if (typeof ptc !== "boolean") throw invalid("Invalid PTC setting");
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
      workerLimit, approvalMode, hubDispatch, ptc, leadModel: model(leadModel), workerModel: model(workerModel),
      modelPreferences: modelPreferences(preferences),
      hub: { cwd: await directory(hub?.cwd), model: model(hub?.model) } };
  }

  projectForRequirement(id) {
    return this.#rows.get(id)?.project.id;
  }

  installConfiguration(config) {
    this.#config = config;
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
      persist: true, tools: [], basePrompt: "none", hostTools: [propose, proposeNew, followUp, HUB_QUESTION] };
  }

  #roleOptions(config, role, current, project) {
    const preset = role === "hub" ? config.hub.model : config[role + "Model"];
    const preferences = config.modelPreferences;
    const choice = preferences[role];
    const explicit = (project && preferences.projects.get(project.id)?.[role]) ?? choice?.model;
    if (!explicit && !choice && !preferences.fallback) return { model: preset };
    const requested = explicit ?? (choice ? current?.model : preset);
    const preferredLevels = [choice?.thinking, explicit || choice ? current?.thinking : null];
    return this.availableModels().then(catalog => {
      const find = selected => selected && catalog.find(entry => sameModel(entry, selected));
      const available = find(requested);
      const selection = explicit ?? (available ? requested : preset);
      const selected = available ?? find(selection);
      const resolveThinking = entry => preferredLevels.find(level => entry?.thinkingLevels?.includes(level)) ?? "off";
      const alternate = !sameModel(selection, preferences.fallback) && find(preferences.fallback);
      const fallback = alternate ? { model: preferences.fallback, thinking: resolveThinking(alternate) } : undefined;
      if (!selected && fallback) {
        return { ...fallback, fallback: { ...fallback, unavailablePrimary: selection } };
      }
      if (explicit && !available) throw new UnavailableModel(explicit);
      return { model: selection, thinking: resolveThinking(selected), fallback };
    });
  }

  #projectRoleOptions(run, turn, role) {
    const { project } = run.row;
    const latest = this.#config;
    const config = latest?.projects.get(project.id)?.cwd === project.cwd ? latest : run.config;
    return this.#roleOptions(config, role, this.sourceThread?.(turn.hubThreadId), project);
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
    return { cwd: project.cwd, approval: config.approvalMode, ...await this.#roleOptions(config, "lead", current, project) };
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
      .slice(0, 16).map(row => [row.id, row.project.name, row.title, row.status, ACTIVE.has(row.status) && row.constraints]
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
        + (root ? "没有合适的项目时可用 propose_new_project，等待用户确认目录和需求。" : "设置工作区后才可提议新建项目。")
        + "同一项目、同一件事的追问、补充或修改用 follow_up_requirement，进行中和已回报的需求都可以追加。"
        + "核心会投递项目回报，请向用户汇总。如果回报满足了用户已经提出的下一步的前置条件，可以提出那一步，继续引用用户的原始消息。不要把项目回报当作用户新增的要求。",
      "workspace-projects": [...(root ? [`工作区：${root}`] : []), ...projects].join("\n"),
      "active-constraints": available.length ? "最近的需求（编号 · 项目 · 标题 · 状态 · 进行中的约束）\n" + available.join("\n") : "" };
  }

  async hubInput(input) {
    if (!Array.isArray(input)) return { input, hidden: "" };
    const routed = input.map(part => part?.type === "image" ? { ...part, displayOnly: true } : part);
    const files = await describeAttachments([{ id: "current", input: routed }], this.#config.projects, undefined, [], this.#config.workspaceRoot);
    const text = visibleText(routed);
    const note = imageNote(routed, text);
    return { input: routed, hidden: [note, hubInputReference(routed, note || text), pinNotes(splitPins(text)), attachmentNotes(files)]
      .filter(Boolean).join("\n\n") };
  }

  async draft(thread, args, name = "propose_requirement") {
    if (thread.role !== "hub" || !this.#config) throw invalid("Only the hub may propose a requirement");
    const follow = name === "follow_up_requirement";
    let newProject;
    if (name === "propose_new_project") {
      if (!this.#config.workspaceRoot) throw invalid("请先在「工作区与项目」中选择工作区目录。");
      newProject = { root: this.#config.workspaceRoot, name: projectName(args.name),
        description: typeof args.description === "string" ? args.description.trim().slice(0, 500) : "" };
    }
    const targetId = follow ? text(args.id, "requirement id", 256) : null;
    const target = follow ? this.#rows.get(targetId) : null;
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
      if ((!original && !imageNote(item.input, original)) || original.startsWith(REPORT_PREFIX)) continue;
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
      ...(follow && { target: targetId, replaceConstraints: args.constraints != null }), ...(newProject && { newProject }) };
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
    if (this.#config?.hubDispatch !== "auto" || !draft.project || draft.newProject || draft.warnings?.length) return false;
    const project = this.#config.projects.get(draft.project.id);
    if (project?.cwd !== draft.project.cwd || files.some(file => file.owner.kind === "missing" ||
      (file.requestedRole === "modify" && file.role !== "modify"))) return false;
    if (pinWarnings(draft, this.capabilities.forProject(project.cwd)).length) return false;
    if (!draft.target) return draft.confidence === "high";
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

  #setPhase(run, phase) {
    run.row.phase = phase;
    if (run.current.follow) run.current.follow.phase = phase;
  }

  activity(thread, method, params) {
    const run = this.#live.get(thread.requirementId);
    if (!run || run.abort.signal.aborted) return;
    const { row, current } = run;
    const lead = thread.role === "lead" && thread.threadId === row.leadThreadId;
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
        if (row.phase === "plan" && (tool === "write" || tool === "edit")) this.#setPhase(run, "exec");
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
    const { newProject, capabilityWarnings, ...proposal } = draft;
    const warnings = [...draft.warnings.filter(warning => !capabilityWarnings?.includes(warning)),
      ...pinWarnings(draft, this.capabilities.forProject(project.cwd))];
    const row = { ...proposal, id, project, requirement, files, warnings, workerLimit, leadThreadId: "lead-" + id, status: "starting", phase: "plan",
      workers: [], created: Date.now(), summary: "", delivery: null, ...(options.automatic && { automatic: true }) };
    const current = { requirement, files, images, hubThreadId: row.hubThreadId, brief: draft, pins: mergePins(draft) };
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
      if (live?.abort.signal.aborted) throw new RpcError(-32001, "需求正在停止，请稍后再发起追加。");
      if (!live && !(row.sessionRef ?? this.leadSession?.(row.leadThreadId))) {
        throw new RpcError(-32001, "原项目主控会话无法恢复。");
      }
      if (live?.queue.length >= 32) throw new RpcError(-32001, "需求的追加队列已满。");
      const follow = { id: randomUUID(), hubThreadId: draft.hubThreadId, requirement, created: Date.now(), phase: "plan",
        status: live ? "queued" : "starting", ...mergePins(draft), ...(options.automatic && { automatic: true }),
        ...(draft.direct && { direct: true }) };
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
        Object.assign(change, { status: "starting", phase: "plan", finished: null, summary: "", delivery: null });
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
      const turn = { follow, requirement, images, files, brief: { userMessages, constraints },
        hubThreadId: draft.hubThreadId, resume: true, pins: mergePins(draft) };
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
   * What the user types in a requirement's lead thread is a follow-up on that requirement, as if
   * the hub had appended it: it queues behind a running turn or resumes the lead, keeps the
   * requirement's record, and its result is reported to the requirement's hub conversation.
   */
  async followUpInLead(thread, input) {
    const row = thread?.role === "lead" ? this.#rows.get(thread.requirementId) : null;
    if (!row || row.leadThreadId !== thread.threadId) throw invalid("只能在需求的项目主控里追加。");
    const typed = visibleText(input);
    const { body, ...pins } = splitPins(typed);
    const message = body.trim() || imageNote(input, body);
    if (!message) throw invalid("请输入要追加的内容。");
    if (Buffer.byteLength(message) > 8000) throw invalid("追加内容过长。");
    const id = "lead-input:" + randomUUID();
    const draft = { hubThreadId: row.hubThreadId, project: row.project, title: row.title, requirement: message,
      constraints: row.constraints ?? "", userMessages: [{ id, text: typed }], files: [], target: row.id,
      replaceConstraints: false, direct: true, ...pins };
    // The typed message stands in for the hub items a follow-up normally takes its attachments from.
    const source = { items: new Map([[id, { id, kind: "user", input }]]) };
    const queued = this.#live.has(row.id);
    const updated = await this.append(draft, new AbortController().signal, {}, source);
    this.launch(row.id)?.catch(this.onError);
    return { requirementId: row.id, queued, requirement: updated };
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
    run.operation = this.#runLead(run);
    return run.operation;
  }

  async #runLead(run) {
    const { row, abort } = run;
    while (!abort.signal.aborted) {
      const turn = run.current;
      let result;
      try {
        const delivery = deliveryPins(handoffMessage(turn.requirement, row.project, turn.files), turn.pins,
          this.capabilities.forProject(row.project.cwd));
        const { missingSkills, missingMcp } = delivery;
        Object.assign(turn, { missingSkills, missingMcp });
        row.missingSkills = [...new Set([...(row.missingSkills ?? []), ...missingSkills])];
        row.missingMcp = [...new Set([...(row.missingMcp ?? []), ...missingMcp])];
        if (turn.follow) turn.follow.status = "running";
        turn.lastEventAt = Date.now();
        this.#setPhase(run, "plan");
        await this.#update(row, { status: "running" });
        result = await this.run({
          threadId: row.leadThreadId, cwd: row.project.cwd, ...(!turn.resume && { name: "需求 · " + row.title }),
          persist: true, ...await this.#projectRoleOptions(run, turn, "lead"),
          hostTools: [runWorker, LEAD_QUESTION, updatePlan, updateProjectMapTool],
          resume: turn.resume, sessionRef: row.sessionRef,
        }, { role: "lead", requirementId: row.id, source: row.project.name, approval: this.#config?.approvalMode ?? "ask" }, delivery.text,
        contextFor(turn.brief, LEAD_ROLE, delivery.notes), abort.signal, turn.images);
      } catch (error) {
        result = { status: "failed", text: error instanceof UnavailableModel ? error.message : "项目主控执行失败。" };
      }
      const more = await this.#transition(row.id, () =>
        !abort.signal.aborted && this.#finish(run, result.status, result.text, result.sessionRef));
      if (!more) return;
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
      target.plan = plan;
      if (previousPhase === "plan" && plan.some(step => step.status !== "pending")) this.#setPhase(run, "exec");
      try { await this.#save(); }
      catch {
        target.plan = previous;
        this.#setPhase(run, previousPhase);
        this.publish(this.#view(run.row));
        throw new RpcError(-32001, "暂时无法保存需求步骤，请重试。");
      }
      this.publish(this.#view(run.row));
      return hostResult("步骤已更新。");
    });
  }

  worker(thread, args, signal) {
    const run = this.#live.get(thread.requirementId);
    if (!run || thread.threadId !== run.row.leadThreadId || thread.role !== "lead" ||
        !["readonly", "modify"].includes(args.kind)) throw invalid("Invalid worker request");
    if (args.kind === "modify" && this.#config?.approvalMode === "plan") {
      throw new RpcError(-32001, "只读规划模式只能派发只读任务。");
    }
    const task = text(args.task, "worker task", 8000);
    const row = run.row;
    const worker = { threadId: row.leadThreadId + "-w" + (row.workers.length + 1),
      ...(run.current.follow && { followUpId: run.current.follow.id }),
      task, kind: args.kind, title: title(args.title, task), status: "queued", summary: "" };
    row.workers.push(worker);
    this.#setPhase(run, "exec");
    this.#changed(row);
    return new Promise(resolve => {
      this.#queue.push({ run, turn: run.current, worker, signal, resolve });
      this.#drain();
    });
  }

  /**
   * A worker for a project session the user opened directly. It has no requirement record:
   * the session's own thread stands in for the lead, and the worker shares its file locks.
   */
  directWorker(thread, args, signal) {
    if (thread.role !== "act" || !["readonly", "modify"].includes(args?.kind)) throw invalid("Invalid worker request");
    const config = this.#config;
    const project = config?.projects.get(thread.projectId);
    if (!project || project.cwd !== thread.cwd) throw invalid("Project is not registered or unavailable");
    if (args.kind === "modify" && (thread.approval ?? config.approvalMode) === "plan") {
      throw new RpcError(-32001, "只读规划模式只能派发只读任务。");
    }
    const task = text(args.task, "worker task", 8000);
    let run = this.#direct.get(thread.threadId);
    if (!run) this.#direct.set(thread.threadId, run = { direct: thread, count: 0, abort: new AbortController() });
    Object.assign(run, { direct: thread, config, row: { project: { id: project.id, name: project.name, cwd: project.cwd } } });
    let threadId;
    do threadId = thread.threadId + "-w" + ++run.count;
    while (this.sourceThread?.(threadId));
    const worker = { threadId, task, kind: args.kind, title: title(args.title, task), status: "queued", summary: "", changes: [] };
    return new Promise(resolve => {
      this.#queue.push({ run, worker, signal, resolve, direct: true });
      this.#drain();
    });
  }

  recordFileChange(thread, change) {
    if (thread.parentThreadId) {
      const entry = [...this.#active].find(candidate => candidate.direct && candidate.worker.threadId === thread.threadId);
      if (entry) countChange(entry.worker.changes, change, entry.worker.title);
      return;
    }
    if (!thread.requirementId) return;
    const entry = thread.role === "worker" ? [...this.#active].find(candidate =>
      candidate.worker.threadId === thread.threadId && candidate.run.row.id === thread.requirementId) : null;
    const run = entry?.run ?? this.#live.get(thread.requirementId);
    if (!run || (!entry && (thread.role !== "lead" || thread.threadId !== run.row.leadThreadId))) return;
    const { row } = run;
    const author = entry?.worker.title ?? "主控";
    countChange(row.changedFiles ??= [], change, author);
    countChange(changesFor(row, entry?.turn ?? run.current), change, author);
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
        entry.operation = (entry.direct ? this.#runDirectWorker(entry) : this.#runWorker(entry)).finally(() => {
          this.#active.delete(entry);
          this.#drain();
        }).catch(this.onError);
      }
    }
  }

  async #runWorker({ run, turn, worker, signal, resolve }) {
    const { row, config, abort } = run;
    const combined = AbortSignal.any([signal, abort.signal]);
    const readOnly = worker.kind === "readonly";
    worker.status = "running";
    this.#changed(row);
    try {
      const requested = splitPins(worker.task);
      const catalog = this.capabilities.forProject(row.project.cwd);
      const delivery = deliveryPins(requested.body, mergePins(turn.pins, requested), readOnly ? { ...catalog, mcp: [] } : catalog);
      const selection = this.#projectRoleOptions(run, turn, "worker");
      const options = selection instanceof Promise ? await selection : selection;
      combined.throwIfAborted();
      const result = await this.run({
        threadId: worker.threadId, cwd: row.project.cwd, name: "执行 · " + worker.title, persist: true,
        ...options,
        tools: readOnly ? READ_ONLY_TOOLS : undefined, ptc: readOnly && config.ptc,
      }, { role: "worker", requirementId: row.id, readOnly,
        approval: readOnly ? "plan" : this.#config?.approvalMode ?? "ask" }, delivery.text,
      contextFor(turn.brief, WORKER_ROLE, delivery.notes), combined);
      worker.status = combined.aborted ? "stopped" : result.status;
      worker.summary = bound(result.text, 4000, "\n[…完整汇报见执行会话…]\n");
      worker.sessionRef = result.sessionRef;
    } catch (error) {
      worker.status = combined.aborted ? "stopped" : "failed";
      if (!combined.aborted && error instanceof UnavailableModel) worker.summary = error.message;
    } finally {
      turn.workerActivity?.delete(worker.threadId);
      if (run.current === turn && !run.abort.signal.aborted && !row.workers.some(w => WORKER_ACTIVE.has(w.status))) {
        this.#setPhase(run, "review");
        turn.activity = null;
        turn.lastEventAt = Date.now();
      }
      this.#changed(row);
      resolve(hostResult(worker.summary || "执行 Agent 已结束。", worker.status !== "done"));
    }
  }

  async #runDirectWorker({ run, worker, signal, resolve }) {
    const { direct: thread, config, row: { project } } = run;
    const readOnly = worker.kind === "readonly";
    worker.status = "running";
    try {
      const requested = splitPins(worker.task);
      const catalog = this.capabilities.forProject(project.cwd);
      const delivery = deliveryPins(requested.body, mergePins(requested), readOnly ? { ...catalog, mcp: [] } : catalog);
      const options = await this.#roleOptions(config, "worker", null, project);
      signal.throwIfAborted();
      const result = await this.run({
        threadId: worker.threadId, cwd: project.cwd, name: "执行 · " + worker.title, persist: true,
        ...options, tools: readOnly ? READ_ONLY_TOOLS : undefined, ptc: readOnly && config.ptc,
      }, { role: "worker", parentThreadId: thread.threadId, projectId: project.id, lockOwner: thread.threadId, readOnly,
        approval: readOnly ? "plan" : thread.approval ?? config.approvalMode }, delivery.text,
      { ...(delivery.notes && { hidden: delivery.notes }), sections: { role: WORKER_ROLE } }, signal);
      worker.status = signal.aborted ? "stopped" : result.status;
      worker.summary = bound(result.text || "", 4000, "\n[…完整汇报见执行会话…]\n");
    } catch (error) {
      worker.status = signal.aborted ? "stopped" : "failed";
      if (!signal.aborted && error instanceof UnavailableModel) worker.summary = error.message;
    } finally {
      const report = (worker.summary || "执行 Agent 已结束。") + changedFilesReport(worker.changes, project.cwd);
      resolve(hostResult(report, worker.status !== "done"));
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
    this.#drain();
  }

  #interruptRow(row) {
    row.status = "interrupted";
    row.initialResult ??= { status: row.status, phase: row.phase, summary: row.summary, delivery: row.delivery };
    for (const worker of row.workers) if (WORKER_ACTIVE.has(worker.status)) worker.status = "stopped";
    for (const follow of row.followUps ?? []) if (WORKER_ACTIVE.has(follow.status)) follow.status = "interrupted";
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
    if (status === "done" && this.#config?.approvalMode !== "plan") {
      const taskTitle = current.follow ? title(current.requirement, row.title) : row.title;
      const paths = changed.filter(file => file.add !== 0 || file.del !== 0).map(file => file.path);
      await this.recordTask(row.project.cwd, taskTitle, paths)
        .catch(() => this.onError("无法保存项目地图中的最近任务。"));
    }
    const report = current.follow ?? (row.initialResult = {});
    const { missingSkills = [], missingMcp = [] } = current;
    Object.assign(report, { status, phase: row.phase, summary, delivery: "pending", missingSkills, missingMcp });
    await this.#update(row, { ...(!next && { status, finished: Date.now() }),
      ...(sessionRef && { sessionRef }), summary, delivery: "pending" }).catch(this.onError);
    if (!next) this.onFinish(row);
    const missing = [missingSkills.length ? `未加载的技能 ${missingSkills.join("、")}` : "",
      missingMcp.length ? `未加载的 MCP 服务器 ${missingMcp.join("、")}` : ""].filter(Boolean);
    const submitted = await this.report(current.hubThreadId,
      REPORT_PREFIX + row.id + "\n" + row.project.name + " · " + row.title + "\n\n" + summary +
        changedFilesReport(changed, row.project.cwd) + (missing.length ? "\n\n" + missing.join("\n") : "")).catch(() => false);
    const delivery = submitted ? "submitted" : "unavailable";
    report.delivery = delivery;
    await this.#update(row, { delivery }).catch(this.onError);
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
    return this.#writes;
  }
}

export function dispatchError(error) {
  return hostResult(error instanceof RpcError ? error.message : "调度请求未完成。", true);
}
