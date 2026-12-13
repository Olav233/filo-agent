// Loaded explicitly in a dedicated, sessionless pi process. Its stdin is reserved
// for auth replies; neither prompts nor replies pass through the chat protocol.
import { ModelRuntime, SettingsManager, getAgentDir, CredentialSynchronizationError } from "@earendil-works/pi-coding-agent";
import { createWriteStream } from "node:fs";
import { createInterface } from "node:readline";

export default async function () {
  const action = process.env.PI_DESKTOP_ACCOUNT_ACTION;
  if (!action) return;
  const output = createWriteStream(null, { fd: 1, autoClose: false });
  const send = event => output.write(JSON.stringify({ accountEvent: event }) + "\n");
  const lines = createInterface({ input: process.stdin, terminal: false });
  const controller = new AbortController();
  let pending, seq = 0;
  lines.on("close", () => controller.abort());
  lines.on("line", line => {
    let reply;
    try { reply = JSON.parse(line); } catch { return; }
    if (reply.cancel) controller.abort();
    else if (reply.id === pending?.id && typeof reply.value === "string") pending.resolve(reply.value);
  });

  function prompt({ signal, ...field }) {
    const scope = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    scope.throwIfAborted();
    const id = ++seq;
    return new Promise((resolve, reject) => {
      const abort = () => {
        if (pending?.id === id) pending = undefined;
        send({ type: "dismiss", id });
        reject(new Error("cancelled"));
      };
      pending = { id, resolve(value) {
        scope.removeEventListener("abort", abort);
        pending = undefined;
        resolve(value);
      } };
      scope.addEventListener("abort", abort, { once: true });
      send({ type: "prompt", id, field });
    });
  }

  try {
    const runtime = await ModelRuntime.create({ modelsPath: null, refreshOnCreate: false });
    const providers = runtime.getProviders();
    const provider = providers.find(p => p.id === process.env.PI_DESKTOP_ACCOUNT_PROVIDER);
    if (action === "list") {
      const stored = new Map((await runtime.listCredentials()).map(c => [c.providerId, c.type]));
      const rows = await Promise.all(providers.map(async p => {
        const check = await runtime.checkAuth(p.id, { signal: controller.signal }).catch(() => undefined);
        return { id: p.id, name: p.name || p.id, apiKey: !!p.auth.apiKey?.login, oauth: !!p.auth.oauth,
          external: p.auth.apiKey?.name, stored: stored.get(p.id), configured: !!check };
      }));
      send({ type: "providers", rows: rows.sort((a,b) => a.name.localeCompare(b.name)) });
    } else if (action === "logout" && provider) {
      await runtime.logout(provider.id);
      send({ type: "done" });
    } else if (action === "login" && provider) {
      await runtime.login(provider.id, process.env.PI_DESKTOP_ACCOUNT_METHOD, {
        prompt, notify: event => send({ type: "notice", event }), signal: controller.signal,
      }, { getDeviceId: () => SettingsManager.create(process.cwd(), getAgentDir()).getOrCreateDeviceId() });
      send({ type: "done" });
    } else throw new Error("invalid action");
  } catch (error) {
    // Provider errors may contain request headers or redirect URLs.
    const reason = String(error?.message || "");
    let message = "操作失败，请检查凭据文件、授权信息或网络后重试。";
    if (controller.signal.aborted) message = "已取消认证。";
    else if (error instanceof CredentialSynchronizationError) message = "凭据已更改，请刷新模型列表。";
    else if (/port .*in use|EADDRINUSE/i.test(reason)) message = "登录回调端口正在使用，请关闭其他进行中的登录后重试。";
    else if (/state mismatch/i.test(reason)) message = "回调地址与本次登录不符，请复制本次授权的完整地址。";
    else if (/expired|access_denied|authorization was denied/i.test(reason)) message = "授权已过期或未获批准，请重新开始登录。";
    send({ type: "error", message });
  }
  // This helper owns the entire process. Wait until its final event has been written.
  await new Promise(resolve => output.end(resolve));
  process.exit(0);
}
