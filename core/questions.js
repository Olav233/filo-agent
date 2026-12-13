import { RpcError } from "./rpc.js";

const textField = { type: "string" };
const questionTool = {
  name: "ask_user", label: "提问", sequential: true, readOnly: true,
  promptSnippet: "需要用户做决定时提问，等待用户回答。",
  promptGuidelines: ["只问会影响结果的决定，一次只问一个问题。"],
};

export const HUB_QUESTION = {
  ...questionTool,
  description: "需求不明确时用一张选择题卡询问用户。支持多选，界面会附上其他和跳过。",
  parameters: { type: "object", required: ["question", "options"], properties: {
    question: textField,
    multiple: { type: "boolean", description: "用户可同时选择多个选项时设为 true。" },
    options: { type: "array", minItems: 2, maxItems: 4, items: { type: "object", required: ["label"], properties: {
      label: textField, description: textField, recommended: { type: "boolean" },
    } } },
  } },
};

export const LEAD_QUESTION = {
  ...questionTool,
  description: "需要用户决定时提问。可以提供最多四个选项，用户也可以直接输入回答。",
  parameters: { type: "object", required: ["question"], properties: {
    question: textField, options: { type: "array", maxItems: 4, items: textField },
  } },
};

const clipped = (value, count) => typeof value === "string" ? value.trim().slice(0, count) : "";

export function prepareQuestion(args, role, source) {
  const text = clipped(args?.question, 200).replace(/\s*\r?\n\s*/g, " ");
  const hub = role === "hub";
  const multiple = hub && args?.multiple === true;
  const options = [];
  const labels = new Set(hub ? ["其他", "Other"] : []);
  for (const entry of Array.isArray(args?.options) ? args.options : []) {
    const label = clipped(typeof entry === "string" ? entry : entry?.label, 40);
    if (!label || labels.has(label)) continue;
    labels.add(label);
    options.push({ label, description: clipped(entry?.description, 120),
      recommended: entry?.recommended === true && (multiple || !options.some(option => option.recommended)) });
    if (options.length === (hub ? 5 : 4)) break;
  }
  if (!text || (hub && options.length < 2)) {
    throw new RpcError(-32602, hub ? "请填写一个问题和至少两个不同的选项。" : "请输入问题。");
  }
  return { role, text, options, multiple, ...(source && { source }) };
}

export function questionResult(question, reply) {
  const invalid = () => new RpcError(-32602, "回答与当前提问不符，请重新选择或输入答案。");
  if (!["answer", "skip"].includes(reply?.action)) throw invalid();
  const hub = question.role === "hub";
  let text = hub
    ? "用户跳过了这个问题。按最合理的理解继续，这一点可交给项目主控决定。不要再问同一个问题。"
    : "用户跳过了这个问题。请按最稳妥的方式继续，或在汇总里说明待决定事项。";
  if (reply.action === "answer") {
    if (reply.note !== undefined && (typeof reply.note !== "string" || reply.note.length > 500)) throw invalid();
    const note = reply.note?.trim() ?? "";
    const labels = question.options.map(option => option.label);
    const chosen = question.multiple ? (reply.choices ?? []) : (reply.choice === undefined ? [] : [reply.choice]);
    if (!Array.isArray(chosen) || chosen.length > labels.length || chosen.some(choice => !labels.includes(choice)) ||
        (!question.multiple && reply.choices !== undefined) || (question.multiple && reply.choice !== undefined) ||
        (!hub && chosen.length) || (!chosen.length && !note)) throw invalid();
    const selected = labels.filter(label => chosen.includes(label));
    text = selected.length
      ? `用户选择了${selected.map(label => `「${label}」`).join("、")}。${note ? `补充：${note}` : ""}`
      : `用户回答：${note}`;
    if (hub) text += "\n按用户回答继续，需求清楚后提出需求卡。";
  }
  return { isError: false, content: [question.text, text].map(text => ({ type: "text", text })) };
}
