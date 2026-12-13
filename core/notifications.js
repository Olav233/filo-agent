// Only send a small, displayable payload to the desktop host. No raw tool
// arguments, remote error responses, session identifiers or JSON-RPC envelopes.
function clip(text, limit) {
  if (typeof text !== "string") return "";
  return [...text.slice(0, limit * 2)].slice(0, limit).join("").replaceAll("\0", "");
}

function alert(kind, subject, body) {
  return { kind, subject:clip(subject, 100), body:clip(body, 180) };
}

export function requestAlert(request, subject) {
  if (request.waiting && request.waiting !== "answer") return null;
  const { draft, question, method, params } = request;
  if (question) return alert("input", subject, question.text);
  if (draft) return draft.newProject ? alert("newProject", draft.newProject.name, draft.requirement)
    : alert("taskCard", draft.project?.name, draft.requirement);
  if (method === "tool/permission") return alert("approval", subject, params?.kind);
  if (method === "tool/question" || method === "user/input") return alert("answer", subject, params?.question);
  return null;
}

export function projectAlert(row) {
  const kind = { done:"reported", stopped:"stopped", failed:"projectFailed" }[row.status];
  return kind ? alert(kind, row.project.name, row.title) : null;
}

export function turnAlert(thread, status) {
  if (!["chat", "act", "hub"].includes(thread.role)) return null;
  const title = thread.titleJob?.text ?? thread.name;
  if (status === "failed" || status === "error") return alert("failed", title);
  if (status !== "done") return null;
  let user, answer;
  if (thread.viewing || thread.role === "hub") {
    for (const item of thread.items.values()) {
      if (item.kind === "user") {
        user = item;
        answer = null;
      } else if (item.kind === "assistant") answer = item.text;
    }
  }
  // Dispatch already reported the project. A synthetic receipt is not another user task.
  const prompt = user?.input?.[0]?.text ?? user?.text;
  if (thread.role === "hub" && /^项目回报 \S+\r?\n/.test(prompt)) return null;
  return alert("completed", title, thread.viewing ? answer?.trim().split(/\r?\n/, 1)[0] : "");
}
