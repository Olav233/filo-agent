import { tr } from "./i18n.js";
// Dispatch selects an explicit provider/model on the process that will run the task.
export class TaskModelError extends Error {}
const reason = e => e?.message || String(e);
const keyOf = m => m?.provider && m?.id ? m.provider + "/" + m.id : "";
const failure = (primary, fallback, why) => new TaskModelError(
  fallback ? tr("{0}；兜底模型 {1}：{2}", primary, fallback, why) : tr("{0}；未配置兜底模型。", primary)
);

async function select(client, key) {
  const slash = key.indexOf("/");
  if (slash < 1 || slash === key.length-1) throw new Error(tr("未指定可用模型"));
  const selected = await client.send("set_model",{provider:key.slice(0,slash), modelId:key.slice(slash+1)});
  if (keyOf(selected) !== key) throw new Error(tr("引擎未确认选择"));
  return selected;
}

export async function selectTaskModel(client, primary, fallback, current = null) {
  if (!primary && !fallback) throw new TaskModelError(tr("请先选择可用模型。"));
  let problem = "";
  let selected;
  try {
    selected = primary && keyOf(current) === primary ? current : await select(client,primary);
  } catch (e) {
    problem = tr("首选模型 {0}：{1}", primary || tr("（未设置）"), reason(e));
    if (!fallback || fallback === primary) throw failure(problem,fallback,tr("与首选模型相同"));
    try { selected = await select(client,fallback); }
    catch (err) { throw failure(problem,fallback,reason(err)); }
  }
  client.setModelRecovery?.({primary, fallback, problem});
  return selected;
}

// A provider may accept set_model but reject the actual request. Wait for pi's
// final settled event, then continue the same history once with the fallback.
export function modelRecovery(client, plan, emit, active) {
  let lastError = "";
  let switching = false;
  let attempt = 0;
  function failed(rec,error) {
    if (active()) emit({...rec,modelError:error.message});
  }
  async function recover(rec) {
    const {primary,fallback} = plan;
    if (plan.problem) return failed(rec,failure(plan.problem,fallback,lastError));
    plan.problem = tr("首选模型 {0}：{1}", primary, lastError);
    if (!fallback || fallback === primary) return failed(rec,failure(plan.problem,fallback,tr("与首选模型相同")));
    switching = true;
    const token = ++attempt;
    try {
      const model = await select(client,fallback);
      if (!active() || token !== attempt) return;
      switching = false;
      emit({type:"__fallback_model",model,reason:plan.problem});
      lastError = "";
      await client.send("prompt",{message:"上一次模型请求失败。请沿用本会话已有的需求和工具结果继续，跳过已经完成的操作。"});
    } catch (e) { if (token === attempt) failed(rec,failure(plan.problem,fallback,reason(e))); }
    finally { switching = false; }
  }
  const handle = rec => {
    if (rec.type === "agent_start") lastError = "";
    if (rec.type === "message_end" && rec.message?.role === "assistant") {
      lastError = rec.message.stopReason === "error" ? rec.message.errorMessage || tr("模型请求失败") : "";
    }
    if (rec.type === "agent_settled" && !rec.aborted && lastError) {
      void recover(rec);
      return true;
    }
    return false;
  };
  handle.cancelPending = () => {
    if (switching) {
      ++attempt;
      switching = false;
      emit({type:"agent_settled",aborted:true});
    }
  };
  return handle;
}
