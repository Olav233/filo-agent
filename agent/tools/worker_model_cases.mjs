// The third round: the lead picks a model from the user's list instead of naming a type of work.
// The first fifteen requests are those of the earlier rounds, with a list that says the same as the
// types did. Five more test what is new: difficulty, overlapping tags and the order of the list.
// Frozen before the first paid run of this round.
import { cases as before, files, spare } from "./work_type_cases_2.mjs";
export { files, spare };

const byField = [{ id: "atlas", tags: ["frontend"] }, { id: "breeze", tags: ["backend"] }, { id: "cobalt", tags: ["testing"] },
  { id: "delta", tags: ["research"] }, { id: "ember", note: "改论文正文、摘要和引用，不含画图" }];
const byEffort = [{ id: "granite", tags: ["backend", "hard"] }, { id: "breeze", tags: ["backend", "routine"] }, { id: "atlas", tags: ["frontend"] }];
const sameTag = [{ id: "granite", tags: ["backend"] }, { id: "breeze", tags: ["backend"] }];
export const models = ["atlas", "breeze", "cobalt", "delta", "ember", "granite"];

const modelOf = { 前端: "atlas", 后端: "breeze", 测试: "cobalt", 调研: "delta", 论文写作: "ember" };
export const cases = [
  ...before.map(task => ({ ...task, pool: byField, expected: task.named ? [spare.model] : task.expected.map(name => modelOf[name]), allowed: task.allowed.map(name => modelOf[name]) })),
  { id: "limit", title: "接口加条数限制", ask: "GET /api/todos 加一个 limit 参数，只返回前几条。", pool: byEffort, expected: ["breeze"], allowed: [] },
  { id: "unknown", title: "查清添加失败", ask: "有人说加不进去待办，原因不清楚，查清楚并修好。", pool: byEffort, expected: ["granite"], allowed: ["breeze"] },
  { id: "persist", title: "数据存到文件", ask: "待办改成存到文件里，重启不丢。读写单独拆成一层，接口和测试跟着调整。", pool: byEffort, expected: ["granite"], allowed: ["breeze"] },
  // A small change that a tag covers is handed out, unlike the same request without that tag.
  { id: "readme-routine", title: "README 启动命令", ask: "README 里的启动命令改成 npm start。", pool: byEffort, expected: ["breeze"], allowed: [] },
  // Nothing but the order tells these two apart.
  { id: "order", title: "404 提示", ask: "接口返回 404 时，错误信息改成中文。", pool: sameTag, expected: ["granite"], allowed: [] },
];

/** What was handed out against what should have been. Work on the default worker counts as `other`. */
export function judge(task, { workers, edits, status }) {
  const got = [...new Set(workers.map(worker => worker.picked || worker.named ? worker.model?.id : "other"))];
  const missing = task.expected.filter(id => !got.includes(id));
  const wrong = got.filter(id => !task.expected.includes(id) && !task.allowed.includes(id));
  // The core ran the model that was picked; a name the user gave has no pick to compare with.
  const right = workers.filter(worker => worker.picked ? worker.picked.id === worker.model?.id : worker.named ? worker.model?.id === spare.model : worker.model?.id === "worker").length;
  return { got, missing, wrong, sent: workers.length, right, finished: status === "done",
    kept: missing.length > 0 && edits > 0, pass: !missing.length && !wrong.length };
}
