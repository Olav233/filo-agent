import { isAbsolute } from "node:path";
import { desktopStream } from "./desktop-stream.js";
import { Core } from "./core.js";
import { ALL_AGENTS } from "./external-agents.js";
import { RpcError, RpcPeer } from "./rpc.js";

const [binary, dataDir, sessionsDir, browserBinary] = process.argv.slice(2);
const computer = process.env.FILO_CUA_ADAPTER && {
  binary: process.env.FILO_CUA_ADAPTER,
  driver: process.env.FILO_CUA_DRIVER,
  setting: process.env.FILO_CUA_SETTING,
  socket: process.env.FILO_CUA_SOCKET,
  selection: process.env.FILO_CUA_SELECTION,
};
if (![binary, dataDir, sessionsDir, ...(browserBinary === undefined ? [] : [browserBinary])]
    .every(value => typeof value === "string" && isAbsolute(value))) {
  console.error("Usage: filo-core <absolute agent path> <absolute core data directory> <absolute sessions directory> [absolute browser service path]");
  process.exit(2);
}

let stopping = false;
async function shutdown() {
  if (stopping) return;
  stopping = true;
  try { await core.stop(); }
  finally { peer.close(); process.stdin.pause(); }
}

const desktop = desktopStream((method, params) => {
  try { peer.send({ method, params }); } catch { /* The host has disconnected. */ }
});

const core = new Core({
  binary, dataDir, sessionsDir,
  browser: browserBinary && { binary: browserBinary },
  computer,
  agents: ALL_AGENTS,
  emit: desktop.emit,
});

const ready = core.start();
let catalogReady = Promise.resolve();
const peer = new RpcPeer(process.stdin, process.stdout, {
  onRequest: async ({ id, method, params }, channel) => {
    try {
      await ready;
      if (method === "ui/stream/ack") {
        desktop.ack(params.through);
        channel.send({ id, result: null });
        return;
      }
      if (method === "host/shutdown") {
        desktop.flush();
        channel.send({id,result:null});
        await shutdown();
        return;
      }
      if (method === "host/providers/set" || method === "host/runtime/configure" || method === "host/tools/configure") {
        const installed = catalogReady.catch(() => {}).then(() => core.call(method, params));
        catalogReady = installed;
        channel.send({ id, result: await installed });
        return;
      }
      if (["ui/subscribe", "ui/sidebar/search", "ui/model/list", "ui/capability/list", "ui/capability/reconnect", "ui/thread/start", "ui/thread/resume", "ui/thread/fork", "ui/thread/edit", "ui/thread/handoff",
        "ui/turn/start", "ui/turn/retry", "ui/shell/run", "ui/requirement/start", "ui/requirement/reply", "ui/requirement/retry",
        "host/requirement/create/prepare", "host/requirement/create/finish", "host/project/note/generate",
        "host/archive/delete"].includes(method)) {
        await catalogReady.catch(() => {});
      }
      if (method === "ui/subscribe") desktop.subscribe(params.streamAck);
      const result = await core.call(method, params);
      // A snapshot already includes the pending suffix. Do not append it after the reply.
      if (method === "ui/thread/open" || method === "ui/thread/close") desktop.flush();
      channel.send({ id, result });
    } catch (error) {
      try {
        channel.send({ id, error: error instanceof RpcError
          ? { code: error.code, message: error.message }
          : { code: -32603, message: "Core operation failed" } });
      } catch { /* The host closed the connection. */ }
    }
  },
  onClose: () => shutdown().catch(() => { process.exitCode = 1; }),
});
process.on("SIGINT", () => shutdown().catch(() => { process.exitCode = 1; }));
process.on("SIGTERM", () => shutdown().catch(() => { process.exitCode = 1; }));
ready.catch(() => {
  console.error("Core could not initialize its data directory");
  process.exitCode = 1;
  peer.close();
});
