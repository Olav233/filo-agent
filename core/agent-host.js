import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { realpath, stat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { RpcError, RpcPeer } from "./rpc.js";

const HANDSHAKE_MS = 5000;
const RETRY_MIN_MS = 100;
const RETRY_MAX_MS = 2000;

export class AgentHost {
  #agent = null;
  #starting = null;
  #retry = null;
  #delay = RETRY_MIN_MS;
  #stopping = false;
  #providers = [];

  constructor(config, handlers) {
    this.config = config;
    this.handlers = handlers;
  }

  start() {
    if (this.#stopping) return Promise.reject(new RpcError(-32001, "Core is shutting down"));
    if (this.#starting) return this.#starting;
    if (this.#agent?.ready) return Promise.resolve(this.#agent);
    clearTimeout(this.#retry);
    this.#starting = this.#launch().finally(() => { this.#starting = null; });
    return this.#starting;
  }

  async #launch() {
    const { binary, dataDir, sessionsDir } = this.config;
    try {
      if (!isAbsolute(binary)) throw new RpcError(-32602, "Agent executable must be an absolute path");
      const path = await realpath(binary);
      if (!(await stat(path)).isFile()) throw new RpcError(-32602, "Agent executable must be a file");
      if (this.#stopping) throw new RpcError(-32001, "Core is shutting down");
      const child = spawn(path, [], { stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
      const process = { child, path, ready: false, peer: null, version: null };
      this.#agent = process;
      // Agent request numbers start over on every launch. A delayed UI answer
      // must never identify a new request, even after a complete core restart.
      const connection = randomUUID();
      const requestKey = id => connection + "/" + JSON.stringify(id);
      const peer = new RpcPeer(child.stdout, child.stdin, {
        onRequest: ({ id, method, params }, channel) => {
          if (this.#agent !== process) return;
          this.handlers.onRequest?.({ id: requestKey(id), method, params }, {
            send: response => channel.send({ ...response, id }),
          });
        },
        onEvent: event => {
          if (this.#agent !== process) return;
          if (event.method === "$/cancelRequest") {
            event = { ...event, params: { ...event.params, id: requestKey(event.params.id) } };
          }
          this.handlers.onEvent?.(event);
        },
        onClose: () => this.#lost(process),
      });
      process.peer = peer;
      child.once("error", () => this.#lost(process));
      child.once("exit", () => this.#lost(process));
      const reply = await peer.request("initialize", {
        protocolVersion: 1, client: { name: "filo-core" }, dataDir, sessionsDir,
      }, HANDSHAKE_MS);
      if (reply?.agent !== "filo-agent") throw new RpcError(-32603, "Unexpected agent identity");
      process.version = reply.version;
      // Repeat after a crash using the current proxy catalog. Never return it to the UI.
      await peer.request("providers/set", { providers: this.#providers }, HANDSHAKE_MS);
      if (this.#agent !== process || this.#stopping) throw new RpcError(-32001, "Agent exited during startup");
      process.ready = true;
      this.#delay = RETRY_MIN_MS;
      this.handlers.onStatus?.(this.status());
      return process;
    } catch (error) {
      if (this.#agent) this.#lost(this.#agent);
      else this.#schedule();
      throw error;
    }
  }

  #lost(process) {
    if (this.#agent !== process) return;
    this.#agent = null;
    process.peer?.close();
    if (process.child.exitCode === null && process.child.signalCode === null) process.child.kill();
    if (!this.#stopping) {
      this.handlers.onExit?.();
      this.handlers.onStatus?.(this.status());
      this.#schedule();
    }
  }

  #schedule() {
    if (this.#stopping) return;
    clearTimeout(this.#retry);
    this.#retry = setTimeout(() => {
      this.start().catch(() => {});
    }, this.#delay);
    this.#delay = Math.min(RETRY_MAX_MS, this.#delay * 2);
  }

  async call(method, params) {
    return (await this.start()).peer.request(method, params);
  }

  async setProviders(providers) {
    if (!Array.isArray(providers)) throw new RpcError(-32602, "providers must be an array");
    const process = await this.start();
    await process.peer.request("providers/set", { providers });
    this.#providers = structuredClone(providers);
  }

  status() {
    const process = this.#agent;
    return process?.ready
      ? { state: "ready", path: process.path, pid: process.child.pid, version: process.version }
      : { state: this.#stopping ? "stopped" : "connecting" };
  }

  async stop() {
    if (this.#stopping) return;
    this.#stopping = true;
    clearTimeout(this.#retry);
    const process = this.#agent;
    if (!process) return;
    const { child } = process;
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exiting = new Promise(resolve => child.once("close", resolve));
    const timer = setTimeout(() => child.kill(), 3000);
    try {
      if (process.ready) await this.handlers.onShutdown?.(process.peer);
    } finally {
      child.stdin.end();
      await exiting;
      clearTimeout(timer);
    }
  }
}
