// The second round: the ten requests of work_type_cases.mjs unchanged, and five the reworded rule
// was not written against. Frozen before the first paid run of this round. Two of the new ones
// must not be handed out: they show a lead that now hands out too much.
import { cases as first, judge as score, files, spare, types } from "./work_type_cases.mjs";
export { files, spare, types };

export const cases = [...first,
  { id: "confirm", title: "删除前先确认", ask: "删除按钮太容易误点了，点了先问一句再删。", expected: ["前端"], allowed: ["测试"] },
  { id: "empty", title: "拦住空标题", ask: "直接调接口能加进去空标题的待办，要拦住，返回 400。", expected: ["后端"], allowed: ["测试"] },
  { id: "intro", title: "扩写论文引言", ask: "论文引言只有一句话，扩成一段，别编数据和文献。", expected: ["论文写作"], allowed: [] },
  { id: "version", title: "补上版本号", ask: "package.json 里加上版本号 1.0.0。", expected: [], allowed: [] },
  // Page work, but the user keeps it with the lead.
  { id: "yourself", title: "改页面标题", ask: "页面标题「待办」改成「我的待办」，这个你直接改，不用派给别人。", expected: [], allowed: [] },
];

/** The same verdict on the types. The model counts only where something was handed out or named:
 *  `null` where there was nothing to check, which the first round counted as right. */
export function judge(task, seen) {
  const verdict = score(task, seen);
  const right = seen.workers.filter(worker => score({ ...task, named: false }, { ...seen, workers: [worker] }).model).length;
  return { ...verdict, model: seen.workers.length || task.named ? verdict.model : null, sent: seen.workers.length, right };
}
