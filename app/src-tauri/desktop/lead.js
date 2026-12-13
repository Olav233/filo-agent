// Project lead (项目主控): a coding agent in one project that received a
// requirement from the hub. Besides pi's usual tools it can hand subtasks to
// worker agents and ask the user. Both go to the app through the extension UI
// dialog channel and wait (no timeout) for its answer.
export const ROLE = process.env.PI_DESKTOP_ROLE || "";

/** What the lead sees after the app ran a worker. */
export function workerResult(reply) {
  let r;
  try { r = JSON.parse(reply); } catch { r = null; }
  if (!r) throw new Error("执行 agent 被取消，没有结果。");
  if (!r.ok) throw new Error(`执行 agent 失败：${r.summary || "没有说明"}`);
  return r.summary || "执行 agent 已完成，没有给出汇报。";
}

export function askResult(reply) {
  if (reply === undefined || reply === null) return "用户没有回答（问题被关闭）。按最稳妥的方式继续，或在汇总里说明需要用户决定的地方。";
  return `用户回答：${String(reply).trim() || "（空）"}`;
}

export function installLead(pi) {
  // The app reads the steps from the tool call itself and shows them on the requirement's card.
  pi.registerTool({
    name: "update_plan",
    label: "更新步骤",
    description: "公布或更新这个需求的步骤清单，显示在用户看到的需求卡片上。每次传完整清单。",
    promptSnippet: "公布或更新需求的步骤清单，显示在需求卡片上",
    annotations: { readOnlyHint: true },
    promptGuidelines: [
      "Call update_plan before working on anything that takes more than a couple of steps, and again whenever a step finishes or the plan changes.",
      "Keep exactly one step in_progress while working; mark the last one done before the final summary.",
    ],
    parameters: {
      type: "object",
      properties: {
        steps: {
          type: "array",
          description: "完整的步骤清单，3 到 7 步，按执行顺序",
          items: {
            type: "object",
            properties: {
              title: { type: "string", description: "这一步要做什么，用户的语言，一句短语" },
              status: { type: "string", enum: ["pending", "in_progress", "done"] },
            },
            required: ["title", "status"],
          },
        },
      },
      required: ["steps"],
    },
    async execute() {
      return { content: [{ type: "text", text: "步骤已更新。" }], details: {} };
    },
  });

  pi.registerTool({
    name: "run_worker",
    label: "派给执行 agent",
    description: "把本项目的一个子任务交给执行 agent，等它完成后返回它的汇报。kind=readonly 的调研任务可以在同一条回复里同时派出多个，它们只读、并行执行；kind=modify 的修改任务会排队，一次只执行一个。",
    promptSnippet: "把本项目的子任务交给执行 agent，返回它的汇报",
    // The tool itself changes nothing; the worker's own edits go through its approval mode.
    annotations: { readOnlyHint: true },
    promptGuidelines: [
      "Use run_worker only for subtasks large enough to deserve their own context; do small tasks yourself.",
      "Each run_worker task must be self-contained: the worker sees only the task text, not this conversation.",
    ],
    parameters: {
      type: "object",
      properties: {
        title: { type: "string", description: "子任务的简短标题，不超过 12 个字，显示在列表里" },
        task: { type: "string", description: "完整、独立的子任务说明：目标、相关文件、完成标准、需要汇报什么" },
        kind: { type: "string", enum: ["readonly", "modify"], description: "readonly：只读调研；modify：会修改文件" },
      },
      required: ["task", "kind"],
    },
    async execute(toolCallId, params, signal, _onUpdate, ctx) {
      if (!ctx.hasUI) throw new Error("没有可用的界面来运行执行 agent。");
      const request = JSON.stringify({ piDesktopDispatch: 1, toolCallId, kind: params.kind === "modify" ? "modify" : "readonly", title: String(params.title || "").trim().slice(0, 40), task: String(params.task || "").trim() });
      const reply = await ctx.ui.input(request, "", { signal });
      return { content: [{ type: "text", text: workerResult(reply) }], details: {} };
    },
  });

  pi.registerTool({
    name: "ask_user",
    label: "问用户",
    description: "需要用户做决定时向用户提问（例如在两种实现方案之间选择）。问题会显示在中控里，用户的回答原样返回。",
    promptSnippet: "需要用户决定时提问，返回用户的回答",
    annotations: { readOnlyHint: true },
    executionMode: "sequential",
    parameters: {
      type: "object",
      properties: {
        question: { type: "string", description: "一个简短、具体的问题" },
        options: { type: "array", items: { type: "string" }, description: "可选的答案，最多 4 个；用户也可以自己输入" },
      },
      required: ["question"],
    },
    async execute(_id, params, signal, _onUpdate, ctx) {
      if (!ctx.hasUI) throw new Error("没有可用的界面来提问。");
      const options = (Array.isArray(params.options) ? params.options : []).map(String).filter(Boolean).slice(0, 4);
      const reply = await ctx.ui.input(JSON.stringify({ piDesktopAsk: 1, question: String(params.question || "").trim(), options }), "", { signal });
      return { content: [{ type: "text", text: askResult(reply) }], details: {} };
    },
  });
}
