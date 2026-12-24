// Filo's own agent and the other agents on this computer, behind the one interface the core calls.
import { join } from "node:path";
import { AcpAgent } from "./acp-agent.js";
import { ClaudeAgent } from "./claude-agent.js";
import { CodexAgent } from "./codex-agent.js";
import { AGENTS } from "./external-agent.js";
import { PiAgent } from "./pi-agent.js";

const OWN = { "codex-cli": CodexAgent, "claude-cli": ClaudeAgent, "pi-cli": PiAgent };
const AT_ONCE = 3; // each question starts a program

/** `options` holds what differs per agent id. An agent without an entry is off. */
export const createExternalAgents = (dataDir, handlers, options = {}) => AGENTS.map(({ id }) => {
  const shared = { dir: id === "codex-cli" ? join(dataDir, "codex") : join(dataDir, "agents", id), handlers, disabled: !options[id], ...options[id] };
  return OWN[id] ? new OWN[id](shared) : new AcpAgent(id, shared);
});
/** Every agent, as the desktop app runs them. */
export const ALL_AGENTS = Object.fromEntries(AGENTS.map(({ id }) => [id, {}]));

export class AgentRouter {
  constructor(agent, others) { this.agent = agent; this.others = others; }
  get handlers() { return this.agent.handlers; }
  start() { return this.agent.start(); }
  status() { return this.agent.status(); }
  setProviders(providers) { return this.agent.setProviders(providers); }
  async stop() { await Promise.all(this.others.map(other => other.stop())); await this.agent.stop(); }

  async #each(ask, others = this.others) {
    const results = [], queue = [...others.entries()];
    await Promise.all(Array.from({ length: AT_ONCE }, async () => {
      for (let next; (next = queue.shift());) results[next[0]] = await ask(next[1]);
    }));
    return results;
  }

  async call(method, params = {}) {
    const { agent, others } = this;
    if (method === "agent/list") return this.#each(other => other.state({ refresh: params.refresh === true }), others.filter(other => !params.id || other.id === params.id));
    if (method === "model/list") {
      // `wait`: true for every agent, false for none, or the ids of those that matter.
      const { wait = true, ...own } = params;
      const [mine, more] = await Promise.all([agent.call(method, own),
        this.#each(other => other.models({ known: wait !== true && ![wait].flat().includes(other.id) }))]);
      return [...mine, ...more.flat()];
    }
    if (method === "thread/start") {
      const { external, ...own } = params, other = others.find(entry => entry.id === params.model?.provider);
      return other ? other.call(method, params) : agent.call(method, own);
    }
    if (method === "thread/list" && !params.sources) {
      return [...await agent.call(method, params), ...(await Promise.all(others.map(other => other.list(params)))).flat()];
    }
    if (method === "thread/delete" && params.sessionRefs) {
      const rest = params.sessionRefs.filter(reference => !others.some(other => other.owns(reference)));
      if (rest.length) await agent.call(method, { sessionRefs: rest });
      for (const other of others) {
        const own = params.sessionRefs.filter(reference => other.owns(reference));
        if (own.length) await other.call(method, { sessionRefs: own });
      }
      return null;
    }
    const other = others.find(entry => entry.has(params.threadId) || entry.owns(params.sessionRef));
    return (other ?? agent).call(method, params);
  }
}
