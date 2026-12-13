// The app sends this process the enabled catalog through a private socket.
// Reopen the inherited Darwin descriptor with O_CLOEXEC before running any tools.
import { closeSync, constants, openSync, readSync, writeSync } from "node:fs";

const channel = Symbol.for("com.olav.pidesk.provider-channel");
function socket() {
  if (globalThis[channel] !== undefined) return globalThis[channel];
  if (process.platform === "win32") {
    const name = process.env.PI_DESKTOP_PROVIDER_PIPE;
    if (!name) return null;
    delete process.env.PI_DESKTOP_PROVIDER_PIPE;
    const fd = openSync(name, constants.O_RDWR);
    globalThis[channel] = fd;
    return fd;
  }
  const inherited = process.env.PI_DESKTOP_PROVIDER_FD;
  if (!inherited) return null;
  const fd = Number(inherited);
  const privateFd = openSync(`/dev/fd/${fd}`, constants.O_RDWR | 0x1000000);
  closeSync(fd);
  delete process.env.PI_DESKTOP_PROVIDER_FD;
  globalThis[channel] = privateFd;
  return privateFd;
}
function readBytes(fd, length) {
  const bytes = Buffer.alloc(length);
  let offset = 0;
  while (offset < length) {
    const n = readSync(fd, bytes, offset, length - offset);
    if (!n) throw new Error("桌面供应商通道已关闭。");
    offset += n;
  }
  return bytes;
}
export function installProviders(pi, refreshQuota) {
  const registered = new Map();
  function reload() {
    const fd = socket();
    if (fd === null) return [];
    writeSync(fd, Buffer.from([1]));
    const packet = JSON.parse(readBytes(fd, readBytes(fd, 4).readUInt32BE()).toString("utf8"));
    if (packet.error) throw new Error(packet.error);
    const enabled = new Set();
    for (const { provider, key } of packet.providers) {
      const id = "pi-desktop-" + provider.id;
      enabled.add(id);
      if (registered.get(id) === provider.revision) continue;
      pi.registerProvider(id, {
        name: provider.name, baseUrl: provider.baseUrl, api: provider.api,
        // pi interprets $ and a leading ! in config strings. Desktop keys are literals.
        apiKey: key.replaceAll("$", () => "$$").replace(/^!/, () => "$!"),
        models: provider.models.map(m => ({
          id: m.id, name: m.name || m.id, reasoning: m.reasoning, input: m.vision ? ["text","image"] : ["text"],
          contextWindow: m.contextWindow, maxTokens: m.maxTokens,
          cost: { input:0, output:0, cacheRead:0, cacheWrite:0 },
        })),
      });
      registered.set(id, provider.revision);
    }
    for (const id of registered.keys()) {
      if (!enabled.has(id)) { pi.unregisterProvider(id); registered.delete(id); }
    }
    return packet.warnings || [];
  }
  try {
    const warnings = reload();
    if (warnings.length) pi.on("session_start", (_, ctx) => ctx.ui.notify(warnings.join("\n"), "warning"));
  }
  catch (e) { pi.on("session_start", (_, ctx) => ctx.ui.notify(`读取第三方供应商失败：${e.message}`, "error")); }
  pi.registerCommand("pi-desktop-reload-providers", {
    description: "刷新桌面供应商",
    async handler(request, ctx) {
      const { token, authRefresh } = JSON.parse(request);
      for (const warning of reload()) ctx.ui.notify(warning, "warning");
      if (authRefresh) {
        await ctx.modelRegistry.refresh({ ...(authRefresh.provider ? { providers:[authRefresh.provider] } : {}), allowNetwork:!!authRefresh.network,
          signal:AbortSignal.timeout(15000) });
      }
      refreshQuota(ctx);
      ctx.ui.setStatus("pi.desktop.catalog", token);
    },
  });
  pi.registerCommand("pi-desktop-test-provider", {
    description: "测试第三方模型连接",
    async handler(args, ctx) {
      const { provider, modelId, token } = JSON.parse(args);
      const model = registered.has(provider) && ctx.modelRegistry.find(provider, modelId);
      let status = "模型尚未启用";
      if (model) {
        try {
          const result = await ctx.modelRegistry.complete(model, { messages: [
            { role:"user", content:[{type:"text", text:"Reply OK."}], timestamp:Date.now() },
          ] }, { maxTokens:16, signal:AbortSignal.timeout(20000) });
          if (result.stopReason === "error" || result.stopReason === "aborted") throw new Error(result.errorMessage);
          status = "ok";
        } catch (e) {
          const code = /\b(4\d\d|5\d\d)\b/.exec(e.message || "")?.[1];
          status = code ? "HTTP " + code : "连接失败，请检查地址、协议、模型 ID 和密钥。";
        }
      }
      ctx.ui.setStatus("pi.desktop.provider-test", JSON.stringify({ token, status }));
    },
  });
}
