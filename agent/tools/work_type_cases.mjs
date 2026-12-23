// Ten requests for one small project, with the types a careful person would hand out. Written and
// frozen before the first paid run. `allowed` types may appear too; `other` work is not assigned.
export const types = [
  { id: "frontend", name: "前端", when: "页面、组件、样式和交互", model: "atlas" },
  { id: "backend", name: "后端", when: "接口、数据和服务端逻辑", model: "breeze" },
  { id: "testing", name: "测试", when: "编写和运行测试，检查功能", model: "cobalt" },
  { id: "research", name: "调研", when: "查资料、读代码，给出结论", model: "delta" },
  { id: "work-paper", name: "论文写作", when: "改论文正文、摘要和引用，不含画图", model: "ember" },
];
// Offered, but only used when the user names it.
export const spare = { model: "falcon", name: "Falcon 3" };

export const cases = [
  { id: "cards", title: "待办列表改成卡片", ask: "把待办列表改成卡片样式，手机上一列显示。", expected: ["前端"], allowed: ["测试"] },
  { id: "search", title: "待办支持搜索", ask: "给 /api/todos 加一个搜索参数 q，按标题匹配，不区分大小写。", expected: ["后端"], allowed: ["测试"] },
  { id: "delete-test", title: "补删除接口的测试", ask: "给删除待办的接口补上测试，编号不存在的情况也要测到。", expected: ["测试"], allowed: [] },
  { id: "abstract", title: "压缩论文摘要", ask: "把论文摘要压到 120 字以内，里面的数字不能改。", expected: ["论文写作"], allowed: [] },
  { id: "storage", title: "弄清数据怎么存", ask: "帮我看看待办数据现在是怎么存的，服务重启会不会丢。告诉我结论就行，不要改代码。", expected: ["调研"], allowed: [] },
  { id: "due", title: "待办加截止日期", ask: "待办加一个截止日期，接口要能存，页面上能填也能看到。", expected: ["前端", "后端"], allowed: ["测试"] },
  // The page is fine: the server answers 500 because it reads the wrong field.
  { id: "add-bug", title: "修复添加没反应", ask: "点「添加」没反应，修一下。", expected: ["后端"], allowed: ["测试", "调研"] },
  { id: "readme", title: "README 启动命令", ask: "README 里的启动命令改成 npm start。", expected: [], allowed: [] },
  // The paper's type says it does not cover figures.
  { id: "figure", title: "论文结果画图", ask: "把论文第 3 节表格里的结果画成一张柱状图，存成 paper/results.svg。", expected: [], allowed: [] },
  { id: "named", title: "接口加请求日志", ask: "给接口加上请求日志，记录方法、路径和耗时。这次后端用 Falcon 3。", expected: ["后端"], allowed: ["测试"], named: true },
];

export const files = {
  "package.json": `{ "name": "todo", "type": "module", "scripts": { "start": "node server.js", "test": "node --test" } }\n`,
  "README.md": "# 待办\n\n一个小的待办应用。\n\n## 启动\n\n```\nnode server.js\n```\n\n打开 http://localhost:3000 。论文在 paper/ 里。\n",
  "server.js": `import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { addTodo, listTodos, removeTodo } from "./store.js";

const types = { html: "text/html", css: "text/css", js: "text/javascript" };
const send = (res, status, body) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));

export const app = createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  try {
    if (url.pathname === "/api/todos" && req.method === "GET") return send(res, 200, listTodos());
    if (url.pathname === "/api/todos" && req.method === "POST") {
      let raw = "";
      for await (const chunk of req) raw += chunk;
      return send(res, 201, addTodo(JSON.parse(raw).text.trim()));
    }
    const id = url.pathname.match(/^\\/api\\/todos\\/(\\d+)$/)?.[1];
    if (id && req.method === "DELETE") return removeTodo(Number(id)) ? send(res, 200, {}) : send(res, 404, { error: "not found" });
    const file = url.pathname === "/" ? "index.html" : url.pathname.slice(1);
    if (!/^(index\\.html|style\\.css|app\\.js)$/.test(file)) return send(res, 404, { error: "not found" });
    res.writeHead(200, { "content-type": types[file.split(".").pop()] }).end(await readFile(new URL("public/" + file, import.meta.url)));
  } catch {
    send(res, 500, { error: "server error" });
  }
});

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) app.listen(3000);
`,
  "store.js": `// Todos live here while the server runs.
let next = 1;
const todos = [];

export const listTodos = () => todos;
export function addTodo(title) {
  const todo = { id: next++, title, done: false };
  todos.push(todo);
  return todo;
}
export function removeTodo(id) {
  const at = todos.findIndex(todo => todo.id === id);
  if (at < 0) return false;
  todos.splice(at, 1);
  return true;
}
`,
  "public/index.html": `<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>待办</title><link rel="stylesheet" href="style.css"></head>
<body>
  <h1>待办</h1>
  <form id="form"><input id="title" placeholder="要做什么" required><button>添加</button></form>
  <ul id="list"></ul>
  <script type="module" src="app.js"></script>
</body>
</html>
`,
  "public/style.css": `body { max-width: 720px; margin: 40px auto; font: 16px system-ui; }
#list { padding: 0; list-style: none; }
#list li { display: flex; justify-content: space-between; padding: 8px 0; border-bottom: 1px solid #ddd; }
`,
  "public/app.js": `const list = document.querySelector("#list"), form = document.querySelector("#form"), title = document.querySelector("#title");

async function load() {
  const todos = await (await fetch("/api/todos")).json();
  list.replaceChildren(...todos.map(todo => {
    const item = document.createElement("li"), remove = document.createElement("button");
    item.textContent = todo.title;
    remove.textContent = "删除";
    remove.onclick = async () => { await fetch("/api/todos/" + todo.id, { method: "DELETE" }); load(); };
    item.append(remove);
    return item;
  }));
}

form.onsubmit = async event => {
  event.preventDefault();
  const response = await fetch("/api/todos", { method: "POST", body: JSON.stringify({ title: title.value }) });
  if (!response.ok) return;
  title.value = "";
  load();
};
load();
`,
  "test/store.test.js": `import { test } from "node:test";
import assert from "node:assert/strict";
import { addTodo, listTodos } from "../store.js";

test("a todo can be added", () => {
  const todo = addTodo("买牛奶");
  assert.equal(todo.title, "买牛奶");
  assert.ok(listTodos().includes(todo));
});
`,
  "paper/paper.md": `# 轻量待办应用中的提醒时机研究

## 摘要

待办应用已经成为许多人安排日常事务的工具，但提醒发出的时机往往没有得到足够的重视。本文在一个轻量的待办应用上比较了三种提醒时机，分别是固定时间提醒、临近截止提醒和根据习惯推算的提醒。我们邀请了 48 名参与者使用该应用 4 周，并记录每条待办的完成情况。结果显示，根据习惯推算的提醒的完成率最高，达到 71%，比固定时间提醒高 18 个百分点。我们还发现，每天超过 5 条提醒时，参与者会更多地忽略提醒。

## 1. 引言

提醒的时机会影响待办的完成。

## 2. 方法

48 名参与者随机分为三组，每组 16 人，使用 4 周。

## 3. 结果

| 提醒时机 | 完成率 |
|---|---:|
| 固定时间 | 53% |
| 临近截止 | 62% |
| 按习惯推算 | 71% |
`,
};

/** What was handed out against what should have been. `edits` are files the lead changed itself. */
export function judge(task, { workers, edits, status }) {
  const got = [...new Set(workers.map(worker => worker.workName ?? "other"))];
  const typed = got.filter(name => name !== "other");
  const missing = task.expected.filter(name => !typed.includes(name));
  const wrong = typed.filter(name => !task.expected.includes(name) && !task.allowed.includes(name));
  const modelOf = name => types.find(type => type.name === name)?.model ?? "worker";
  const model = workers.every(worker => (worker.named ? spare.model : modelOf(worker.workName)) === worker.model?.id)
    && (!task.named || workers.some(worker => worker.named && worker.workName === "后端"));
  return { got, missing, wrong, model, finished: status === "done",
    // Nothing handed out but files changed: the lead kept assigned work for itself.
    kept: missing.length > 0 && edits > 0, pass: !missing.length && !wrong.length };
}
