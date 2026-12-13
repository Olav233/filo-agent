import { tr } from "./i18n.js";
// Thin RPC clients over the Rust bridge. Each client owns one pi process
// (by id), correlates command responses by request id and fans other records
// (events, extension UI requests) out to its listeners. The default exports
// below drive the "main" process behind the session view; dispatcher agents
// get their own client from createClient().
import { modelRecovery } from "./taskModels.js";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

// The app's last quota report time per model ("provider/modelId" -> ms), passed to each new pi
// so desktop/quota.js does not query again right away. store.js supplies it.
let quotaSeen = () => null;
export const setQuotaSeen = f => { quotaSeen = f; };

const clients = new Map();
let seq = 0;
let ready = null;

export function init() {
  ready ??= Promise.all([
    listen("pi-line", ({ payload }) => clients.get(payload.id ?? "main")?.line(payload)),
    listen("pi-stderr", ({ payload }) => clients.get(payload.id ?? "main")?.stderr(payload)),
    listen("pi-exit", ({ payload }) => clients.get(payload.id ?? "main")?.exit(payload)),
  ]);
  return ready;
}

const localDate = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

/** The client for process `id`; one instance per id. */
export function createClient(id) {
  if (clients.has(id)) return clients.get(id);
  let gen = 0, recovery = null;
  const pending = new Map();
  const listeners = new Set();
  const emit = rec => { for (const fn of listeners) fn(rec); };
  const failPending = message => {
    for (const p of pending.values()) p.reject(new Error(message));
    pending.clear();
  };
  const write = line => invoke("pi_send", { id, line });

  const client = {
    id,
    exited: false,
    line(payload) {
      if (payload.epoch !== gen) return;
      let rec;
      try {
        rec = JSON.parse(payload.line);
      } catch {
        return;
      }
      if (rec.type === "response" && rec.id && pending.has(rec.id)) {
        const p = pending.get(rec.id);
        pending.delete(rec.id);
        rec.success ? p.resolve(rec.data) : p.reject(new Error(rec.error || tr("命令失败")));
        return;
      }
      if (!recovery?.(rec)) emit(rec);
    },
    setModelRecovery(plan) {
      const handler = plan && modelRecovery(client,plan,emit,() => recovery === handler);
      recovery = handler;
    },
    stderr(payload) {
      if (payload.epoch === gen) emit({ type: "__stderr", line: payload.line });
    },
    exit(payload) {
      if (payload.epoch !== gen) return;
      recovery = null;
      client.exited = true;
      failPending(tr("pi 已退出"));
      emit({ type: "__exit", code: payload.code });
    },
    onRecord(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    /**
     * mode: "code" (tools, project context) or "chat" (plain conversation).
     * session opens a session file; sessionId opens or creates the cwd's session with that id.
     * role: "lead" or "worker" for dispatcher agents.
     */
    async start({ cwd, session, sessionId, mode = "code", role = null }) {
      recovery = null;
      await init();
      failPending(tr("pi 已重启"));
      gen = Date.now() * 1000 + (++seq % 1000); // unique across clients and app reloads
      client.exited = false;
      await invoke("pi_start", { id, epoch: gen, cwd, session: session || null, sessionId: sessionId || null, mode, role, today: localDate(), quotaSeen: quotaSeen() });
    },
    send(type, fields = {}) {
      if (type === "abort") recovery?.cancelPending();
      const reqId = `c${++seq}`;
      return new Promise((resolve, reject) => {
        pending.set(reqId, { resolve, reject });
        write(JSON.stringify({ id: reqId, type, ...fields })).catch((e) => {
          pending.delete(reqId);
          reject(new Error(String(e)));
        });
      });
    },
    /** Extension UI responses carry the request id and get no reply. */
    respond(reqId, fields) {
      return write(JSON.stringify({ type: "extension_ui_response", id: reqId, ...fields }));
    },
    // Like before, the exit of a stopped process still reaches listeners as __exit.
    stop() { recovery = null; return invoke("pi_stop", { id }); },
    /** Stop the process and forget the client (dispatcher agents that are done). */
    async dispose() {
      listeners.clear();
      await client.stop().finally(() => clients.delete(id));
    },
  };
  clients.set(id, client);
  return client;
}

const main = createClient("main");
export const setModelRecovery = plan => main.setModelRecovery(plan);
export const onRecord = fn => main.onRecord(fn);
export const start = opts => main.start(opts);
export const send = (type, fields) => main.send(type, fields);
export const respond = (id, fields) => main.respond(id, fields);
export const stop = () => main.stop();
export const runningProcesses = () => invoke("pi_list");

export const listSessions = (cwd) => invoke("list_sessions", { cwd });
export const requestComputerUseAccessibility = () => invoke("request_computer_use_accessibility");
export const saveComputerUse = enabled => invoke("set_computer_use_enabled", { enabled });
export const appInfo = () => invoke("app_info");
export const listProjects = () => invoke("list_projects");
export const searchSessions = (projects, query) => invoke("search_sessions", { projects, query });
export const listProviders = () => invoke("list_providers");
export const saveProvider = (provider, apiKey) => invoke("save_provider", { provider, apiKey: apiKey || null });
export const deleteProvider = (id, revision) => invoke("delete_provider", { id, revision });

export const listArchive = () => invoke("list_archive");
export const setArchived = (target, archived) => invoke("set_archived", { target, archived });
export const deleteArchived = (targets) => invoke("delete_archived", { targets });

// Direct file helpers (no running pi needed).
export const readSessionView = (path) => invoke("read_session_view", { path });
export const renameSessionFile = (path, name) => invoke("rename_session", { path, name });
export const trashSession = (path) => invoke("trash_session", { path });
export const listProjectFiles = (cwd) => invoke("list_project_files", { cwd });
export const readImage = (path) => invoke("read_image", { path });
export const exportMarkdown = (path, content) => invoke("export_markdown", { path, content });
export const inspectPaths = (paths) => invoke("inspect_paths", { paths });
export const readTextFiles = (paths) => invoke("read_text_files", { paths });

// Hub (中控) workspace configuration.
export const workspaceConfig = () => invoke("workspace_config");
export const workspaceIndex = () => invoke("workspace_index");
export const hubIndex = () => invoke("hub_index");
export const linkedSkillSources = () => invoke("linked_skill_sources");
export const webSearchSettings = () => invoke("web_search_settings");
export const saveWebSearch = (fields) => invoke("save_web_search", fields);
export const setLinkedSkillSource = (id, enabled) => invoke("set_linked_skill_source", { id, enabled });
export const saveWorkspaceConfig = (config) => invoke("save_workspace_config", { config });
export const createProject = (name, description) => invoke("create_project", { name, description });
export const saveProjectNote = (path, description, aliases, source, force) => invoke("save_project_note", { path, description, aliases, source, force });
export const setProjectEnabled = (path, enabled) => invoke("set_project_enabled", { path, enabled });
export const forgetProject = (path) => invoke("forget_project", { path });
export const registerProject = (path) => invoke("register_project", { path });
export const recordProjectTask = (path, title, files) => invoke("record_project_task", { path, title, files });
export const readProjectContext = (path) => invoke("read_project_context", { path });
export const saveProjectContext = (path, content) => invoke("save_project_context", { path, content });
export const projectBrief = (path) => invoke("project_brief", { path });
export const copyFile = (from, to) => invoke("copy_file", { from, to });

export const openWindowMonitor = () => invoke("open_window_monitor");

export const requestComputerUseScreen = () => invoke("request_computer_use_screen");
