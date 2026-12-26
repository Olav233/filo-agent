// Public catalogs contain names and paths, never MCP launch arguments or credentials.
import { computed, reactive, watch } from "vue";
import { invoke } from "@tauri-apps/api/core";
import { core, coreActiveProject, coreActiveRole, coreActiveThread, coreOnScreen, coreOpening, coreProjectUsable, coreThread, coreThreadProject } from "./coreDesktop.js";
import { tr } from "./i18n.js";

const empty = { skills: [], prompts: [], mcp: [] };
export const catalogs = reactive({ sources: [], projects: [], user: empty, thread: null, threadId: null, error: "", loading: false });
const threadId = () => coreActiveThread.value?.local ? null : core.selectedId;
let version = 0;
const rpc = (method, params) => invoke("core_preview_request", { method, params });

export async function loadCapabilities() {
  if (core.connection !== "ready") return;
  const serial = ++version;
  const id = threadId();
  catalogs.loading = true;
  try {
    const value = await rpc("ui/capability/list", { threadId: id });
    if (serial !== version || id !== threadId()) return;
    Object.assign(catalogs, { ...value, threadId: id, error: "" });
  } catch (error) {
    if (serial === version) catalogs.error = error?.message || String(error);
  } finally {
    if (serial === version) catalogs.loading = false;
  }
}

export function watchCapabilities() {
  watch([() => core.connection, threadId, coreOpening, () => core.capabilityRevision,
    () => core.settings.projects.map(p => p.id + ":" + p.enabled).join(",")], () => {
    if (core.connection !== "ready") {
      version++;
      Object.assign(catalogs, { thread: null, threadId: null, loading: false });
    } else if (!coreOpening.value) loadCapabilities();
  }, { immediate: true });
}

export const catalogFor = id => catalogs.projects.find(p => p.id === id) || catalogs.user;
export const threadCatalog = computed(() => catalogs.threadId === threadId() ? catalogs.thread : null);
export const activeCatalog = computed(() => threadCatalog.value || catalogFor(coreActiveProject.value?.id));
export const coreCommands = computed(() => commandsFor(coreActiveRole.value, coreActiveProject.value?.id));
export function commandsFor(role, projectId) {
  const { skills, prompts, mcp } = role === "act" ? activeCatalog.value : catalogFor(projectId);
  return [
    // Match the legacy command list before the composer limits it to eight rows.
    ...(mcp.length ? [{ name: "mcp", source: "extension", description: tr('管理 MCP 服务器') }] : []),
    ...prompts.filter(p => p.name !== "mcp").map(p => ({ name: p.name, source: "prompt", description: [p.argumentHint, p.description].filter(Boolean).join(" · ") })),
    ...skills.map(s => ({ name: "skill:" + s.name, source: "skill", description: s.description })),
  ];
}

export function hubCapabilities() {
  const list = new Map();
  function add(kind, entry, project) {
    const key = kind + ":" + entry.name;
    const row = list.get(key);
    if (row) {
      if (row.projects.length && project && !row.projects.includes(project)) row.projects.push(project);
      if (entry.enabled !== false) row.enabled = true;
    } else list.set(key, { key, kind, name: entry.name, description: entry.description || "",
      origin: entry.origin, enabled: entry.enabled !== false, projects: project ? [project] : [] });
  }
  for (const scope of [catalogs.user, ...catalogs.projects.filter(p => core.settings.projects.some(s => s.id === p.id && coreProjectUsable(s)))]) {
    for (const skill of scope.skills) add("skill", skill, scope.name);
    for (const server of scope.mcp) add("mcp", server, scope.name);
  }
  return [...list.values()];
}

export async function commandServers(id, projectId) {
  const catalog = await rpc("ui/capability/list", { threadId: core.localDrafts.has(id) ? null : id });
  const project = catalog.projects.find(p => p.id === projectId);
  if (!coreOnScreen(id) || coreThreadProject(coreThread(id))?.id !== projectId || !project ||
      (catalog.thread?.id && catalog.thread.id !== projectId)) {
    throw new Error(tr('配置已改变，请刷新后重试。'));
  }
  return (catalog.thread || project).mcp;
}

export async function setSkillSource(id, enabled) {
  await invoke("preview_set_linked_skill_source", { id, enabled });
  await loadCapabilities();
}

export async function setServer(projectId, server, preference) {
  await invoke("preview_set_mcp_preference", { projectId, server, preference });
  await loadCapabilities();
}

export async function reconnectServer(server) {
  await rpc("ui/capability/reconnect", { threadId: threadId(), server });
  await loadCapabilities();
}

export function serverStatus(server) {
  if (!server.enabled) return tr('已关闭');
  if (server.issue === "missing_environment") return tr('缺少环境变量');
  if (server.connection === "connected") return tr('已连接 · {0} 个工具', server.toolCount || 0);
  if (server.connection === "authorization_required") return tr('需要授权');
  if (server.connection === "unavailable" || server.status !== "ready") return tr('不可用');
  return tr('已启用');
}
