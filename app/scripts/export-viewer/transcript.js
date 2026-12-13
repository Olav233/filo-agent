import { highlight } from "../../src/lib/syntax.js";
import { render, summarize } from "./format.js";

export const t = (zh, en) => document.documentElement.lang === "en" ? en : zh;
const number = new Intl.NumberFormat(document.documentElement.lang);
const labels = {
  models: t("模型", "Models"), user: t("用户消息", "User messages"), assistant: t("助手消息", "Assistant messages"),
  calls: t("工具调用", "Tool calls"), tool: t("工具结果", "Tool results"), compact: t("压缩", "Compactions"),
  custom: t("自定义消息", "Custom messages"), branch: t("分支摘要", "Branch summaries"),
  input: t("输入", "Input"), output: t("输出", "Output"), read: t("缓存读取", "Cache read"),
  write: t("缓存写入", "Cache write"), cost: t("预估费用", "Est. cost"),
};
const date = new Date(document.querySelector("#stats").dataset.date);
const dateText = isNaN(date) ? "" : date.toLocaleString(document.documentElement.lang);

function cell(row, tag, value) {
  const item = document.createElement(tag);
  item.textContent = value;
  row.append(item);
  return item;
}

export function statsPanel(rows) {
  const total = summarize(Array.from(rows.values(), row => row.metrics));
  const panel = document.querySelector("#stats");
  const title = panel.querySelector("summary");
  title.textContent = t("会话统计", "Session stats");
  cell(title, "span", dateText);
  const format = (stats, key) => {
    if (key === "models") return stats.models.join(", ") || "—";
    if (key === "cost") return "$" + stats.cost.toFixed(3);
    return number.format(stats[key]);
  };
  return path => {
    const branched = path.size !== rows.size;
    const table = document.createElement("table");
    const header = table.createTHead().insertRow();
    cell(header, "th", "");
    cell(header, "th", t("全部记录", "All entries"));
    if (branched) cell(header, "th", t("当前分支", "Current branch"));
    const branch = branched && summarize(Array.from(path, row => row.metrics).reverse());
    const body = table.createTBody();
    for (const [key, name] of Object.entries(labels)) {
      if (!total[key] && ["custom", "branch", "compact"].includes(key)) continue;
      const row = body.insertRow();
      row.dataset.metric = key;
      cell(row, "th", name).scope = "row";
      cell(row, "td", format(total, key));
      if (branched) cell(row, "td", format(branch, key));
    }
    panel.querySelector("table").replaceWith(table);
  };
}

export async function copyText(button, text) {
  const label = button.textContent;
  try {
    await navigator.clipboard.writeText(text);
    button.textContent = t("已复制", "Copied");
    button.disabled = true;
    setTimeout(() => { button.textContent = label; button.disabled = false }, 1500);
  } catch {
    window.prompt(label, text);
  }
}

// Markdown input is always read from escaped text nodes. Only the renderer
// supplies markup. Keep links and images out of code blocks and tool output.
export function formatAnswer(pre) {
  const prose = document.createElement("div");
  prose.className = "prose";
  try {
    prose.innerHTML = render(pre.textContent);
  } catch {
    return;
  }
  for (const block of prose.querySelectorAll("pre.code")) {
    const bar = document.createElement("div");
    bar.className = "code-bar";
    cell(bar, "span", block.dataset.language);
    const copy = cell(bar, "button", t("复制代码", "Copy code"));
    copy.onclick = () => copyText(copy, block.textContent);
    block.before(bar);
  }
  pre.replaceWith(prose);
}

export function formatOutput(pre, language) {
  const text = pre.textContent;
  if (language && text.length <= 150000) pre.innerHTML = highlight(text, language.toLowerCase());
  const lines = text.trimEnd().split("\n").length;
  if (lines <= 10) return;
  pre.classList.add("long");
  const button = document.createElement("button");
  button.className = "expand";
  function expand(open) {
    pre.classList.toggle("folded", !open);
    button.setAttribute("aria-expanded", String(open));
    button.textContent = open ? t("收起", "Collapse") : t("展开全部 " + lines + " 行", "Show all " + lines + " lines");
  }
  expand(false);
  button.onclick = () => expand(pre.classList.contains("folded"));
  pre.after(button);
}
