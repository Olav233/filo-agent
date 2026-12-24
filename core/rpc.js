import { StringDecoder } from "node:string_decoder";

/** One call per line of JSON. Unlike node:readline it splits at "\n" only: U+2028 and U+2029 are
 *  legal inside JSON strings, and a message cut there would be lost. */
export function readLines(stream, onLine, onClose) {
  const decoder = new StringDecoder("utf8");
  let rest = [], open = true;
  const close = () => { if (open) { open = false; stream.off("data", data); onClose?.(); } };
  const data = chunk => {
    const parts = decoder.write(chunk).split("\n");
    while (open && parts.length > 1) {
      rest.push(parts.shift());
      const line = rest.join("");
      rest = [];
      onLine(line);
    }
    if (parts[0]) rest.push(parts[0]);
  };
  stream.on("data", data);
  for (const event of ["end", "close", "error"]) stream.on(event, close);
  return { close };
}

export class RpcError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

export class RpcPeer {
  #next = 0;
  #pending = new Map();
  #closed = false;
  #lines;

  // `bare`: the other side leaves out the "jsonrpc" field, as Codex does.
  constructor(input, output, { onRequest, onEvent, onClose, bare = false } = {}) {
    this.bare = bare;
    this.output = output;
    this.onRequest = onRequest;
    this.onEvent = onEvent;
    this.onClose = onClose;
    this.#lines = readLines(input, line => this.#receive(line), () => this.close());
    output.on("error", () => this.close());
  }

  send(message) {
    if (this.#closed) throw new RpcError(-32001, "RPC connection closed");
    this.output.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
  }

  request(method, params = {}, timeoutMs) {
    const id = "core-" + (++this.#next);
    return new Promise((resolve, reject) => {
      const timer = timeoutMs && setTimeout(() => {
        if (this.#pending.delete(id)) reject(new RpcError(-32002, "Agent handshake timed out"));
      }, timeoutMs);
      this.#pending.set(id, { resolve, reject, timer });
      try {
        this.send({ id, method, params });
      } catch (error) {
        this.#pending.delete(id);
        clearTimeout(timer);
        reject(error);
      }
    });
  }

  #receive(line) {
    let message;
    try { message = JSON.parse(line); } catch { return; }
    if (message?.jsonrpc !== "2.0" && !(this.bare && message && typeof message === "object")) return;
    const { id, method, params, result, error } = message;
    try {
      if (typeof method === "string") {
        if (Object.hasOwn(message, "id")) {
          this.onRequest?.({ id, method, params: params ?? {} }, this);
        } else {
          this.onEvent?.({ method, params: params ?? {} });
        }
        return;
      }
      const pending = this.#pending.get(id);
      if (!pending) return;
      this.#pending.delete(id);
      clearTimeout(pending.timer);
      if (error) pending.reject(new RpcError(error.code, error.message));
      else if (Object.hasOwn(message, "result")) pending.resolve(result);
      else pending.reject(new RpcError(-32603, "Invalid RPC response"));
    } catch {
      this.close();
    }
  }

  close() {
    if (this.#closed) return;
    this.#closed = true;
    for (const { reject, timer } of this.#pending.values()) {
      clearTimeout(timer);
      reject(new RpcError(-32001, "RPC connection closed"));
    }
    this.#pending.clear();
    this.#lines.close();
    this.onClose?.();
  }
}
