<script setup>
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from "vue";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import PreviewSidebar from "./components/PreviewSidebar.vue";
import ThreadHeader from "./components/ThreadHeader.vue";
import MessageList from "./components/MessageList.vue";
import MessageComposer from "./components/MessageComposer.vue";
import SettingsDialog from "./components/SettingsDialog.vue";
import RequirementDraftCard from "./components/RequirementDraftCard.vue";
import RequirementCard from "./components/RequirementCard.vue";
import PermissionCard from "./components/PermissionCard.vue";

const SELECTED_KEY = "filo.preview.selectedThread";
const hasBridge = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

const threads = ref([]);
const localDrafts = reactive(new Map());
const selectedId = ref("");
const composerText = ref("");
const composerDrafts = new Map();
const stores = reactive(new Map());
const needsResume = reactive(new Set());
const openingIds = reactive(new Set());
const pendingSends = reactive(new Set());
const pendingStops = reactive(new Set());
const connection = ref(hasBridge ? "connecting" : "unavailable");
const coreState = ref("restarting");
const agentState = ref("connecting");
const errorText = ref("");
const noticeText = ref("");
const scroller = ref(null);
const composer = ref(null);
const requests = ref([]);
const requirements = ref([]);
const pendingRequirementRequests = reactive(new Set());
const pendingPermissionAnswers = reactive(new Set());
const pendingRequirementStops = reactive(new Set());
const requestActions = new Map();
const settingsOpen = ref(false);
const settingsLoading = ref(false);
const settingsLoaded = ref(false);
const settingsError = ref("");
const settings = reactive({
  provider: null,
  projects: [],
  dispatchReady: false,
  configurationIssue: "",
});

let unlisten = null;
let disposed = false;
let eventSerial = 0;
let coreEpoch = 0;
let subscribePromise = null;
let subscribeRequest = 0;
const threadVersions = new Map();
const openGenerations = new Map();
const openPromises = new Map();
const openEpochs = new Map();
const requestVersions = new Map();
const requirementVersions = new Map();

const visibleThreads = computed(() => [
  ...localDrafts.values(),
  ...threads.value.filter((thread) => !thread.archived),
]);
const activeThread = computed(() =>
  localDrafts.get(selectedId.value) || threads.value.find((thread) => thread.threadId === selectedId.value),
);
const activeItems = computed(() => stores.get(selectedId.value)?.items || []);
const activeRole = computed(() => activeThread.value?.role || "");
const isReadOnly = computed(() => ["lead", "worker"].includes(activeRole.value));
const isRunning = computed(() => ["starting", "running"].includes(activeThread.value?.status));
const activeDraftRequests = computed(() => activeRole.value === "hub"
  ? requests.value.filter((request) => request.draft && String(request.draft.hubThreadId) === selectedId.value)
  : []);
const activeRequirements = computed(() => activeRole.value === "hub"
  ? requirements.value.filter((requirement) => String(requirement.hubThreadId) === selectedId.value)
  : []);
const permissionRequests = computed(() => requests.value.filter((request) => request.method === "tool/permission"));
const configurationMessage = computed(() => {
  if (activeRole.value !== "hub") return "";
  if (settingsLoading.value && !settingsLoaded.value) return "正在检查模型与项目配置…";
  if (settingsError.value && !settingsLoaded.value) return "无法读取模型与项目配置，请打开设置重试。";
  if (!settings.provider) return "尚未配置模型供应商，请在设置中完成。";
  if (!settings.projects.length) return "尚未登记项目，请在设置中添加。";
  if (!settings.dispatchReady) return settings.configurationIssue || "模型或项目配置尚未完成，请检查设置。";
  return "";
});
const isOpening = computed(() => openingIds.has(selectedId.value));
const isLocalDraft = computed(() => localDrafts.has(selectedId.value));
const canSend = computed(() => Boolean(
  hasBridge &&
  connection.value === "ready" &&
  agentState.value !== "connecting" &&
  selectedId.value &&
  composerText.value.trim() &&
  !isReadOnly.value &&
  (activeRole.value !== "hub" || settings.dispatchReady) &&
  !isRunning.value &&
  !pendingSends.has(selectedId.value) &&
  !pendingStops.has(selectedId.value)
));
const connectionLabel = computed(() => {
  if (connection.value === "ready") return agentState.value === "connecting" ? "Agent 连接中" : "核心已连接";
  if (connection.value === "error") return "核心连接失败";
  return "正在连接核心";
});
function messageError(error) {
  return error?.message || String(error);
}

function savedSelection() {
  try {
    return localStorage.getItem(SELECTED_KEY) || "";
  } catch {
    return "";
  }
}

function rememberSelection() {
  try {
    if (selectedId.value) localStorage.setItem(SELECTED_KEY, selectedId.value);
    else localStorage.removeItem(SELECTED_KEY);
  } catch {
    // Selection persistence is best-effort; core-owned history is unaffected.
  }
}

function getStore(threadId) {
  let store = stores.get(threadId);
  if (!store) {
    store = reactive({
      items: [],
      byId: new Map(),
      itemVersions: new Map(),
      loaded: false,
    });
    stores.set(threadId, store);
  }
  return store;
}

function noteThreadEvent(threadId) {
  const serial = ++eventSerial;
  threadVersions.set(threadId, serial);
  return serial;
}

function noteRequestEvent(id) {
  const serial = ++eventSerial;
  requestVersions.set(String(id), serial);
  return serial;
}

function noteRequirementEvent(id) {
  const serial = ++eventSerial;
  requirementVersions.set(String(id), serial);
  return serial;
}

function upsertRequest(request) {
  if (request?.id == null) return;
  const key = String(request.id);
  const index = requests.value.findIndex((entry) => String(entry.id) === key);
  if (index === -1) requests.value.push(request);
  else requests.value[index] = { ...requests.value[index], ...request, id: requests.value[index].id ?? request.id };
}

function upsertRequirement(requirement) {
  if (requirement?.id == null) return;
  const key = String(requirement.id);
  const index = requirements.value.findIndex((entry) => String(entry.id) === key);
  if (index === -1) requirements.value.push(requirement);
  else requirements.value[index] = { ...requirements.value[index], ...requirement, id: requirements.value[index].id ?? requirement.id };
}

function mergeSnapshot(current, incoming, versions, capturedVersions) {
  const previous = new Map(current.map((item) => [String(item.id), item]));
  const included = new Set();
  const next = [];
  for (const raw of Array.isArray(incoming) ? incoming : []) {
    if (raw?.id == null) continue;
    const key = String(raw.id);
    included.add(key);
    const changed = (versions.get(key) || 0) !== (capturedVersions.get(key) || 0);
    if (changed && !previous.has(key)) continue;
    next.push(changed ? { ...raw, ...previous.get(key), id: previous.get(key).id } : raw);
  }
  for (const item of current) {
    const key = String(item.id);
    if (!included.has(key) && (versions.get(key) || 0) > (capturedVersions.get(key) || 0)) next.push(item);
  }
  return next;
}

function upsertThread(summary) {
  if (!summary?.threadId) return;
  localDrafts.delete(summary.threadId);
  const index = threads.value.findIndex((thread) => thread.threadId === summary.threadId);
  if (index === -1) threads.value.push(summary);
  else threads.value[index] = { ...threads.value[index], ...summary };
}

function updateThreadStatus(threadId, status) {
  if (!status) return;
  const thread = threads.value.find((entry) => entry.threadId === threadId);
  if (thread) upsertThread({ ...thread, status });
  else upsertThread({ threadId, name: "会话", status });
}

function normalizeItem(item, fallbackKind = "assistant") {
  const inputText = Array.isArray(item?.input)
    ? item.input.filter((part) => part?.type === "text").map((part) => part.text || "").join("")
    : "";
  return {
    ...item,
    id: String(item.id),
    kind: item.kind || fallbackKind,
    text: typeof item.text === "string" ? item.text : inputText,
  };
}

function mergeEventItem(threadId, source, mode, deltaText = "") {
  const store = getStore(threadId);
  const id = String(source.id);
  const existing = store.byId.get(id);
  if (mode === "delta") {
    if (existing) existing.text = (existing.text || "") + deltaText;
    else {
      const item = normalizeItem({ id, kind: "assistant", text: deltaText });
      store.items.push(item);
      store.byId.set(id, item);
    }
  } else {
    const item = normalizeItem(source, existing?.kind);
    if (existing) {
      // A late started event must not erase deltas that arrived before it.
      if (mode === "started" && typeof source.text !== "string" && !Array.isArray(source.input)) {
        item.text = existing.text || "";
      }
      Object.assign(existing, item);
    } else {
      store.items.push(item);
      store.byId.set(id, item);
    }
  }
  store.itemVersions.set(id, eventSerial);
}

function applyOpenSnapshot(threadId, result, capturedItems, capturedThreadVersion, epoch) {
  if (epoch !== coreEpoch) return;
  const store = getStore(threadId);
  if (result.opened === false) needsResume.add(threadId);
  else needsResume.delete(threadId);

  if ((threadVersions.get(threadId) || 0) === capturedThreadVersion) {
    const existing = threads.value.find((thread) => thread.threadId === threadId);
    upsertThread({
      ...existing,
      threadId,
      sessionRef: result.sessionRef ?? existing?.sessionRef,
      status: result.status ?? existing?.status,
      name: result.name ?? existing?.name,
    });
  }

  if (!Array.isArray(result.items)) return;
  const merged = new Map();
  const snapshotIds = new Set();
  for (const raw of result.items) {
    if (!raw?.id) continue;
    const id = String(raw.id);
    snapshotIds.add(id);
    const existing = store.byId.get(id);
    const changed = (store.itemVersions.get(id) || 0) !== (capturedItems.get(id) || 0);
    merged.set(id, changed && existing ? existing : normalizeItem(raw, existing?.kind));
  }
  // Items received after the request began are newer than this snapshot.
  const extras = store.items.filter((item) =>
    !snapshotIds.has(item.id) &&
    (store.itemVersions.get(item.id) || 0) > (capturedItems.get(item.id) || 0)
  );
  store.items = [...merged.values(), ...extras];
  store.byId.clear();
  for (const item of store.items) store.byId.set(item.id, item);
  store.loaded = true;
}

function openThread(threadId) {
  if (!threadId || localDrafts.has(threadId)) return Promise.resolve(null);
  if (openPromises.has(threadId) && openEpochs.get(threadId) === coreEpoch) return openPromises.get(threadId);

  const generation = (openGenerations.get(threadId) || 0) + 1;
  openGenerations.set(threadId, generation);
  const epoch = coreEpoch;
  const store = getStore(threadId);
  const capturedItems = new Map(store.itemVersions);
  const capturedThreadVersion = threadVersions.get(threadId) || 0;
  openingIds.add(threadId);

  const promise = invoke("core_preview_request", {
    method: "ui/thread/open",
    params: { threadId },
  }).then((result) => {
    if (disposed || openGenerations.get(threadId) !== generation || epoch !== coreEpoch) return result;
    applyOpenSnapshot(threadId, result, capturedItems, capturedThreadVersion, epoch);
    // A switch can happen while open is in flight. Close only this UI subscription;
    // the core thread and any running turn continue untouched.
    if (selectedId.value !== threadId) closeThread(threadId);
    return result;
  }).finally(() => {
    if (openGenerations.get(threadId) === generation) {
      openingIds.delete(threadId);
      openPromises.delete(threadId);
      openEpochs.delete(threadId);
    }
  });
  openPromises.set(threadId, promise);
  openEpochs.set(threadId, epoch);
  return promise;
}

function closeThread(threadId) {
  if (!threadId || localDrafts.has(threadId)) return;
  invoke("core_preview_request", {
    method: "ui/thread/close",
    params: { threadId },
  }).catch(() => {
    // The next open refreshes the snapshot; closing must never stop the core turn.
  });
}

function applySubscribeSnapshot(result, captured, epoch) {
  if (epoch !== coreEpoch) return;
  const previous = new Map(threads.value.map((thread) => [thread.threadId, thread]));
  const included = new Set();
  const next = [];
  for (const summary of Array.isArray(result.threads) ? result.threads : []) {
    if (!summary?.threadId) continue;
    included.add(summary.threadId);
    const changed = (threadVersions.get(summary.threadId) || 0) !== (captured.threads.get(summary.threadId) || 0);
    next.push(changed && previous.has(summary.threadId) ? previous.get(summary.threadId) : summary);
  }
  // Keep list updates that arrived while the subscription snapshot was in flight.
  for (const thread of threads.value) {
    if (!included.has(thread.threadId) &&
      (threadVersions.get(thread.threadId) || 0) > (captured.threads.get(thread.threadId) || 0)) {
      next.push(thread);
    }
  }
  threads.value = next;
  requests.value = mergeSnapshot(requests.value, result.requests, requestVersions, captured.requests);
  requirements.value = mergeSnapshot(requirements.value, result.requirements, requirementVersions, captured.requirements);
  agentState.value = result.agent?.state || agentState.value;

  let id = selectedId.value;
  if (!id || (!localDrafts.has(id) && !visibleThreads.value.some((thread) => thread.threadId === id))) {
    const remembered = savedSelection();
    id = visibleThreads.value.some((thread) => thread.threadId === remembered)
      ? remembered
      : visibleThreads.value.find((thread) => !localDrafts.has(thread.threadId))?.threadId || "";
    if (id) selectThread(id);
    else if (!localDrafts.size) newDraft();
  } else if (!localDrafts.has(id)) {
    // Refresh and core restart both re-open the selected snapshot, without replaying input.
    openThread(id).catch((error) => {
      if (selectedId.value === id) errorText.value = messageError(error);
    });
  }
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function subscribeAttempt(epoch) {
  let lastError;
  for (let attempt = 0; attempt < 4; attempt++) {
    if (disposed || epoch !== coreEpoch) return false;
    const captured = {
      threads: new Map(threadVersions),
      requests: new Map(requestVersions),
      requirements: new Map(requirementVersions),
    };
    try {
      const result = await invoke("core_preview_request", {
        method: "ui/subscribe",
        params: {},
      });
      if (epoch !== coreEpoch) return false;
      const recovered = connection.value === "error";
      coreState.value = "started";
      connection.value = "ready";
      if (recovered) {
        errorText.value = "";
        noticeText.value = "核心连接已恢复";
      }
      applySubscribeSnapshot(result, captured, epoch);
      return true;
    } catch (error) {
      lastError = error;
      if (attempt < 3) await wait(250 * (attempt + 1));
    }
  }
  if (epoch === coreEpoch && !disposed) {
    connection.value = "error";
    errorText.value = messageError(lastError);
  }
  return false;
}

function subscribeCore() {
  const request = ++subscribeRequest;
  if (subscribePromise) return subscribePromise;
  subscribePromise = (async () => {
    let current = request;
    while (!disposed) {
      const epoch = coreEpoch;
      const completedRequest = subscribeRequest;
      await subscribeAttempt(epoch);
      current = subscribeRequest;
      if (current === completedRequest && epoch === coreEpoch) break;
    }
  })().finally(() => {
    subscribePromise = null;
  });
  return subscribePromise;
}

function handleCoreEvent(event) {
  const payload = event.payload;
  const method = payload?.method;
  const params = payload?.params || {};

  if (method === "ui/core/status") {
    coreState.value = params.state;
    if (params.state === "started") {
      coreEpoch += 1;
      connection.value = "connecting";
      subscribeCore();
    } else if (params.state === "restarting") {
      coreEpoch += 1;
      connection.value = "connecting";
    }
    return;
  }
  if (method === "ui/agent/status") {
    agentState.value = params.agent?.state || params.state || agentState.value;
    return;
  }
  if (method === "ui/thread/updated") {
    const summary = params.thread || params;
    if (!summary.threadId) return;
    noteThreadEvent(summary.threadId);
    upsertThread(summary);
    return;
  }
  if (method === "ui/request/added") {
    const request = params.request || params;
    if (request.id == null) return;
    noteRequestEvent(request.id);
    upsertRequest(request);
    return;
  }
  if (method === "ui/request/updated") {
    if (params.id == null) return;
    noteRequestEvent(params.id);
    upsertRequest(params);
    return;
  }
  if (method === "ui/request/removed") {
    if (params.id == null) return;
    const key = String(params.id);
    const removed = requests.value.find((request) => String(request.id) === key);
    const action = requestActions.get(key);
    noteRequestEvent(params.id);
    requests.value = requests.value.filter((request) => String(request.id) !== key);
    requestActions.delete(key);
    if (removed?.draft || action) noticeText.value = action === "confirm" ? "需求已确认" : "需求已撤回";
    return;
  }
  if (method === "ui/requirement/updated") {
    const requirement = params;
    if (requirement.id == null) return;
    noteRequirementEvent(requirement.id);
    upsertRequirement(requirement);
    if (["需求已确认", "停止需求请求已提交"].includes(noticeText.value)) noticeText.value = "";
    return;
  }

  const threadId = params.threadId;
  if (!threadId) return;
  if (["item/started", "item/completed", "item/delta", "turn/started", "turn/settled"].includes(method)) {
    noteThreadEvent(threadId);
  }
  if ((method === "item/started" || method === "item/completed") && params.item?.id) {
    mergeEventItem(threadId, params.item, method === "item/started" ? "started" : "completed");
  } else if (method === "item/delta" && params.itemId) {
    mergeEventItem(threadId, { id: params.itemId }, "delta", params.text || "");
  } else if (method === "turn/started") {
    updateThreadStatus(threadId, "running");
  } else if (method === "turn/settled") {
    updateThreadStatus(threadId, params.status);
  }
}

function saveComposer(threadId) {
  if (threadId) composerDrafts.set(threadId, composerText.value);
}

function selectThread(threadId) {
  if (!threadId || threadId === selectedId.value) return;
  const previous = selectedId.value;
  saveComposer(previous);
  selectedId.value = threadId;
  composerText.value = composerDrafts.get(threadId) || "";
  rememberSelection();
  errorText.value = "";
  noticeText.value = "";
  if (previous) closeThread(previous);
  if (!localDrafts.has(threadId)) {
    openThread(threadId).catch((error) => {
      if (selectedId.value === threadId) errorText.value = messageError(error);
    });
  }
}

function newDraft(role = "") {
  const previous = selectedId.value;
  saveComposer(previous);
  const threadId = crypto.randomUUID();
  localDrafts.set(threadId, {
    threadId,
    name: role === "hub" ? "新中控" : "新会话",
    role: role || undefined,
    status: "idle",
    local: true,
  });
  selectedId.value = threadId;
  composerText.value = composerDrafts.get(threadId) || "";
  rememberSelection();
  errorText.value = "";
  noticeText.value = "";
  if (previous) closeThread(previous);
  nextTick(() => composer.value?.focus());
}

function newHub() {
  if (!settings.dispatchReady) {
    openSettings();
    return;
  }
  newDraft("hub");
}

function draftName(text) {
  const firstLine = text.trim().split(/\r?\n/, 1)[0].trim();
  return [...firstLine].slice(0, 28).join("") || "新会话";
}

function restoreComposer(threadId, sentText) {
  const current = selectedId.value === threadId ? composerText.value : composerDrafts.get(threadId) || "";
  const restored = current ? `${sentText}\n\n${current}` : sentText;
  if (selectedId.value === threadId) composerText.value = restored;
  else composerDrafts.set(threadId, restored);
}

async function send() {
  if (!canSend.value) return;
  const threadId = selectedId.value;
  const text = composerText.value.trim();
  const draft = localDrafts.get(threadId);
  const wasLocal = Boolean(draft);
  composerText.value = "";
  pendingSends.add(threadId);
  errorText.value = "";
  noticeText.value = "";
  try {
    if (wasLocal) {
      const params = { threadId, name: draftName(text) };
      if (draft.role === "hub") params.role = "hub";
      const result = await invoke("core_preview_request", {
        method: "ui/thread/start",
        params,
      });
      noteThreadEvent(threadId);
      localDrafts.delete(threadId);
      upsertThread({
        ...result.thread,
        role: result.thread?.role || draft.role,
        sessionRef: result.sessionRef ?? result.thread?.sessionRef,
      });
    }

    await openThread(threadId);
    // A persisted snapshot is read-only until the user actually sends. Resume only here,
    // then open again as required by the core protocol. Never resume merely on selection.
    if (needsResume.has(threadId)) {
      const result = await invoke("core_preview_request", {
        method: "ui/thread/resume",
        params: { threadId },
      });
      noteThreadEvent(threadId);
      upsertThread({ ...result.thread, sessionRef: result.sessionRef ?? result.thread?.sessionRef });
      await openThread(threadId);
    }

    await invoke("core_preview_request", {
      method: "ui/turn/start",
      params: {
        threadId,
        input: [{ type: "text", text }],
        context: { sections: {} },
      },
    });
  } catch (error) {
    restoreComposer(threadId, text);
    errorText.value = messageError(error);
  } finally {
    pendingSends.delete(threadId);
  }
}

async function stop() {
  const threadId = selectedId.value;
  if (!threadId || !isRunning.value || pendingStops.has(threadId) || connection.value !== "ready") return;
  pendingStops.add(threadId);
  errorText.value = "";
  try {
    await invoke("core_preview_request", {
      method: "ui/turn/abort",
      params: { threadId },
    });
  } catch (error) {
    errorText.value = messageError(error);
  } finally {
    pendingStops.delete(threadId);
  }
}

function applySettings(result) {
  const provider = result?.provider;
  settings.provider = provider ? {
    baseUrl: provider.baseUrl || "",
    api: provider.api || "openai-completions",
    hubModel: provider.hubModel || "",
    leadModel: provider.leadModel || "",
    workerModel: provider.workerModel || "",
    contextWindow: provider.contextWindow,
    maxTokens: provider.maxTokens,
    hasKey: Boolean(provider.hasKey),
  } : null;
  settings.projects = Array.isArray(result?.projects)
    ? result.projects.map((project) => ({ id: project.id, name: project.name, cwd: project.cwd }))
    : [];
  settings.dispatchReady = Boolean(result?.dispatchReady);
  settings.configurationIssue = result?.configurationIssue || "";
  settingsLoaded.value = true;
  settingsError.value = "";
}

async function loadSettings() {
  if (settingsLoading.value) return;
  settingsLoading.value = true;
  try {
    applySettings(await invoke("preview_settings_get"));
  } catch (error) {
    settingsError.value = messageError(error);
  } finally {
    settingsLoading.value = false;
  }
}

function openSettings() {
  settingsOpen.value = true;
  loadSettings();
}

function removeRequest(id) {
  const key = String(id);
  noteRequestEvent(id);
  requests.value = requests.value.filter((request) => String(request.id) !== key);
  requestActions.delete(key);
}

async function confirmRequirement(request) {
  const key = String(request.id);
  if (pendingRequirementRequests.has(key)) return;
  if (!String(request.draft?.requirement || "").trim()) {
    errorText.value = "需求为空，无法派发。";
    return;
  }
  pendingRequirementRequests.add(key);
  requestActions.set(key, "confirm");
  errorText.value = "";
  try {
    await invoke("core_preview_request", {
      method: "ui/requirement/start",
      params: { requestId: request.id },
    });
    removeRequest(request.id);
    noticeText.value = "需求已确认";
  } catch (error) {
    requestActions.delete(key);
    errorText.value = messageError(error);
  } finally {
    pendingRequirementRequests.delete(key);
  }
}

async function dismissRequirement(request) {
  const key = String(request.id);
  if (pendingRequirementRequests.has(key)) return;
  pendingRequirementRequests.add(key);
  requestActions.set(key, "dismiss");
  errorText.value = "";
  try {
    await invoke("core_preview_request", {
      method: "ui/requirement/dismiss",
      params: { requestId: request.id },
    });
    removeRequest(request.id);
    noticeText.value = "需求已撤回";
  } catch (error) {
    requestActions.delete(key);
    errorText.value = messageError(error);
  } finally {
    pendingRequirementRequests.delete(key);
  }
}

async function stopRequirement(requirement) {
  const key = String(requirement.id);
  if (pendingRequirementStops.has(key)) return;
  pendingRequirementStops.add(key);
  errorText.value = "";
  try {
    await invoke("core_preview_request", {
      method: "ui/requirement/stop",
      params: { requirementId: requirement.id },
    });
    noticeText.value = "停止需求请求已提交";
  } catch (error) {
    errorText.value = messageError(error);
  } finally {
    pendingRequirementStops.delete(key);
  }
}

async function answerPermission(request, decision) {
  const key = String(request.id);
  if (pendingPermissionAnswers.has(key) || (request.waiting && request.waiting !== "answer")) return;
  pendingPermissionAnswers.add(key);
  errorText.value = "";
  try {
    await invoke("core_preview_request", {
      method: "ui/request/answer",
      params: {
        id: request.id,
        result: decision === "allow"
          ? { decision: "allow" }
          : { decision: "deny", reason: "用户拒绝了该工具操作。" },
      },
    });
    removeRequest(request.id);
  } catch (error) {
    errorText.value = messageError(error);
  } finally {
    pendingPermissionAnswers.delete(key);
  }
}

function requestThreadName(request) {
  const threadId = request.params?.threadId;
  return threads.value.find((thread) => thread.threadId === threadId)?.name || "";
}

function openRelatedThread(threadId, role, name, requirementId) {
  if (!threadId) return;
  const existing = threads.value.find((thread) => thread.threadId === threadId);
  if (!existing) upsertThread({ threadId, role, name, requirementId, status: "idle" });
  else if (!existing.role) upsertThread({ ...existing, role, requirementId: existing.requirementId || requirementId });
  selectThread(threadId);
}

function reload() {
  location.reload();
}

watch(composerText, (text) => {
  if (selectedId.value) composerDrafts.set(selectedId.value, text);
});
watch(
  () => [
    selectedId.value,
    activeItems.value.length,
    activeItems.value.at(-1)?.text,
    activeDraftRequests.value.length,
    activeRequirements.value.length,
    activeRequirements.value.at(-1)?.status,
    activeRequirements.value.at(-1)?.summary,
  ],
  () => nextTick(() => {
    if (scroller.value) scroller.value.scrollTop = scroller.value.scrollHeight;
  }),
);

onMounted(async () => {
  if (!hasBridge) return;
  try {
    // Events may precede the first snapshot, so the listener is always installed first.
    unlisten = await listen("filo-core-event", handleCoreEvent);
    await Promise.all([subscribeCore(), loadSettings()]);
  } catch (error) {
    connection.value = "error";
    errorText.value = messageError(error);
  }
});

onBeforeUnmount(() => {
  disposed = true;
  unlisten?.();
});
</script>

<template>
  <div v-if="!hasBridge" class="bridge-missing">
    <strong>请在 Filo 预览版中打开</strong>
    <button type="button" class="button" @click="reload">重新加载界面</button>
  </div>

  <div v-else class="app-shell">
    <PreviewSidebar
      :threads="visibleThreads"
      :selected-id="selectedId"
      :connection="connection"
      :connection-label="connectionLabel"
      @new-session="newDraft()"
      @new-hub="newHub"
      @select="selectThread"
      @settings="openSettings"
    />

    <main class="conversation">
      <ThreadHeader :thread="activeThread" :opening="isOpening" @reload="reload" />
      <div ref="scroller" class="message-scroll" :aria-busy="isOpening">
        <MessageList
          :items="activeItems"
          :opening="isOpening"
          :running="isRunning"
          :hub="activeRole === 'hub'"
          :has-cards="Boolean(activeDraftRequests.length || activeRequirements.length || noticeText)"
        >
          <p v-if="noticeText" class="request-notice" role="status" aria-live="polite">{{ noticeText }}</p>
          <RequirementDraftCard
            v-for="request in activeDraftRequests"
            :key="String(request.id)"
            :draft="request.draft"
            :busy="pendingRequirementRequests.has(String(request.id))"
            @confirm="confirmRequirement(request)"
            @dismiss="dismissRequirement(request)"
          />
          <RequirementCard
            v-for="requirement in activeRequirements"
            :key="String(requirement.id)"
            :requirement="requirement"
            :busy="pendingRequirementStops.has(String(requirement.id))"
            @open-thread="openRelatedThread($event.threadId, $event.role, $event.name, $event.requirementId)"
            @stop="stopRequirement(requirement)"
          />
        </MessageList>
      </div>

      <div class="bottom-area">
        <div v-if="permissionRequests.length" class="permission-list" aria-label="待处理工具许可">
          <PermissionCard
            v-for="request in permissionRequests"
            :key="String(request.id)"
            :request="request"
            :thread-name="requestThreadName(request)"
            :busy="pendingPermissionAnswers.has(String(request.id))"
            @answer="answerPermission(request, $event)"
          />
        </div>
        <MessageComposer
          ref="composer"
          v-model="composerText"
          :role="activeRole"
          :connected="connection === 'ready'"
          :connecting="agentState === 'connecting'"
          :running="isRunning"
          :opening="isOpening"
          :sending="pendingSends.has(selectedId)"
          :stopping="pendingStops.has(selectedId)"
          :can-send="canSend"
          :local="isLocalDraft"
          :configuration-message="configurationMessage"
          :error="errorText"
          @send="send"
          @stop="stop"
          @settings="openSettings"
        />
      </div>
    </main>

    <SettingsDialog
      v-if="settingsOpen"
      :settings="settings"
      :loading="settingsLoading"
      :load-error="settingsError"
      @close="settingsOpen = false"
      @updated="applySettings"
      @retry="loadSettings"
    />
  </div>
</template>

<style scoped>
.app-shell {
  display: grid;
  grid-template-columns: 248px minmax(0, 1fr);
  width: 100%;
  height: 100%;
  background: var(--bg);
}

.sidebar {
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
  border-right: 1px solid var(--line);
  background: var(--bg-side);
}

.brand {
  display: flex;
  align-items: center;
  gap: 8px;
  height: 56px;
  padding: 0 18px;
  flex: none;
  font-size: 16px;
  font-weight: 650;
  letter-spacing: -0.02em;
}

.brand-mark,
.empty-mark {
  display: grid;
  place-items: center;
  color: #fff;
  background: var(--brand);
  font: italic 700 19px/1 Georgia, serif;
}

.brand-mark {
  width: 25px;
  height: 25px;
  border-radius: 8px;
}

.new-thread {
  display: flex;
  align-items: center;
  gap: 8px;
  margin: 0 12px 10px;
  padding: 8px 10px;
  border: 1px solid var(--line);
  border-radius: 9px;
  background: var(--bg-elev);
  font-size: 13px;
  font-weight: 550;
  text-align: left;
}

.new-thread span {
  color: var(--fg-2);
  font-size: 17px;
  line-height: 1;
}

.new-thread:hover,
.thread-row:hover {
  background: var(--bg-hover);
}

.thread-list {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 0 8px 12px;
}

.thread-row {
  display: flex;
  align-items: center;
  gap: 6px;
  width: 100%;
  min-height: 36px;
  margin-bottom: 2px;
  padding: 7px 9px;
  border-radius: 8px;
  text-align: left;
}

.thread-row.selected {
  background: var(--bg-active);
}

.thread-name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 13px;
}

.running-dot,
.unread-dot {
  display: inline-block;
  width: 7px;
  height: 7px;
  margin-right: 6px;
  border-radius: 50%;
  vertical-align: 1px;
}

.running-dot {
  background: var(--accent);
  animation: pulse 1.2s ease-in-out infinite;
}

.unread-dot {
  background: var(--err);
}

.draft-label,
.thread-state {
  flex: none;
  color: var(--fg-3);
  font-size: 11px;
}

.list-empty {
  padding: 8px 10px;
  color: var(--fg-3);
  font-size: 12px;
}

.sidebar-foot {
  display: flex;
  align-items: center;
  gap: 7px;
  min-height: 40px;
  padding: 8px 16px;
  border-top: 1px solid var(--line);
  color: var(--fg-2);
  font-size: 11.5px;
}

.connection-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--fg-3);
}

.connection-dot.ready {
  background: #1f883d;
}

.connection-dot.connecting {
  background: #b07a0c;
  animation: pulse 1.2s ease-in-out infinite;
}

.connection-dot.error {
  background: var(--err);
}

.conversation {
  display: grid;
  grid-template-rows: auto minmax(0, 1fr) auto;
  min-width: 0;
  min-height: 0;
}

.header {
  display: flex;
  align-items: center;
  gap: 16px;
  min-height: 56px;
  padding: 0 22px;
  border-bottom: 1px solid var(--line);
}

.heading {
  display: flex;
  align-items: baseline;
  gap: 10px;
  flex: 1;
  min-width: 0;
}

h1 {
  margin: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 13px;
  font-weight: 600;
}

.turn-status {
  flex: none;
  color: var(--fg-3);
  font-size: 11.5px;
}

.reload-button,
.button {
  flex: none;
  padding: 5px 9px;
  border: 1px solid var(--line);
  border-radius: 7px;
  color: var(--fg-2);
  background: var(--bg-elev);
  font-size: 12px;
}

.reload-button:hover,
.button:hover {
  color: var(--fg);
  background: var(--bg-hover);
}

.message-scroll {
  min-height: 0;
  overflow-y: auto;
}

.bottom-area {
  flex: none;
}

.permission-list {
  width: 100%;
  max-width: 840px;
  max-height: 260px;
  margin: 0 auto;
  padding: 8px 24px 0;
  overflow-y: auto;
}

.request-notice {
  margin: 14px 0 0 76px;
  padding: 8px 11px;
  border-radius: 8px;
  color: var(--fg-2);
  background: var(--bg-soft);
  font-size: 12px;
}

.messages {
  width: 100%;
  max-width: 800px;
  min-height: 100%;
  margin: 0 auto;
  padding: 26px 28px 32px;
}

.empty-state {
  margin: 0;
  padding-top: 20vh;
  color: var(--fg-3);
  text-align: center;
  font-size: 13px;
}

.empty-state .empty-mark {
  width: 38px;
  height: 38px;
  margin: 0 auto 14px;
  border-radius: 12px;
  font-size: 25px;
}

.empty-state h2 {
  margin: 0 0 4px;
  color: var(--fg);
  font-size: 20px;
  font-weight: 550;
  letter-spacing: -0.02em;
}

.message {
  display: grid;
  grid-template-columns: 64px minmax(0, 1fr);
  gap: 12px;
  padding: 13px 0;
}

.message + .message {
  border-top: 1px solid var(--line);
}

.message-role {
  padding-top: 1px;
  color: var(--fg-3);
  font-size: 12px;
  font-weight: 550;
}

.message.user .message-role {
  color: var(--fg-2);
}

.message-text {
  min-width: 0;
  color: var(--fg);
  font-size: 14px;
  line-height: 1.7;
  overflow-wrap: anywhere;
  white-space: pre-wrap;
  user-select: text;
  -webkit-user-select: text;
}

.message.reasoning .message-text,
.message.toolCall .message-text {
  color: var(--fg-2);
  font-size: 13px;
}

.thinking {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 12px 0 0 76px;
  color: var(--fg-3);
  font-size: 12px;
}

.thinking span {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--accent);
  animation: pulse 1.2s ease-in-out infinite;
}

.composer-area {
  padding: 0 0 10px;
}

.composer-width {
  width: 100%;
  max-width: 800px;
  margin: 0 auto;
  padding: 0 24px;
}

.composer-box {
  overflow: hidden;
  border: 1px solid var(--line-strong);
  border-radius: 18px;
  background: var(--bg-elev);
  box-shadow: var(--shadow);
}

.composer-box:focus-within {
  border-color: var(--focus-ring);
}

.composer-box.disabled {
  opacity: 0.65;
}

textarea {
  display: block;
  width: 100%;
  min-height: 58px;
  max-height: 180px;
  padding: 12px 14px 4px;
  resize: none;
  border: 0;
  outline: 0;
  background: transparent;
  line-height: 1.55;
  user-select: text;
  -webkit-user-select: text;
}

textarea::placeholder {
  color: var(--fg-3);
}

.composer-actions {
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 3px 8px 8px 13px;
}

.shortcut {
  color: var(--fg-3);
  font-size: 11px;
}

.action-space {
  flex: 1;
}

.send-button,
.stop-button {
  min-width: 52px;
  height: 30px;
  padding: 0 12px;
  border-radius: 8px;
  font-size: 12.5px;
  font-weight: 550;
}

.send-button {
  color: var(--bg);
  background: var(--fg);
}

.stop-button {
  border: 1px solid var(--line);
  color: var(--fg-2);
  background: var(--bg-soft);
}

.send-button:disabled,
.stop-button:disabled {
  opacity: 0.4;
}

.local-status {
  display: flex;
  justify-content: space-between;
  gap: 12px;
  padding: 6px 5px 0;
  color: var(--fg-3);
  font-size: 11px;
}

.error {
  margin: 0 2px 7px;
  color: var(--err);
  font-size: 12px;
  overflow-wrap: anywhere;
  user-select: text;
  -webkit-user-select: text;
}

.bridge-missing {
  display: grid;
  place-content: center;
  justify-items: center;
  gap: 16px;
  width: 100%;
  height: 100%;
  background: var(--bg);
}

.bridge-missing strong {
  font-size: 15px;
  font-weight: 550;
}

@keyframes pulse {
  50% { opacity: 0.3; }
}

@media (max-width: 700px) {
  .app-shell { grid-template-columns: 204px minmax(0, 1fr); }
  .header { padding-inline: 16px; }
  .messages { padding-inline: 20px; }
  .composer-width { padding-inline: 16px; }
  .message { grid-template-columns: 48px minmax(0, 1fr); gap: 8px; }
  .thinking { padding-left: 56px; }
}

@media (max-width: 520px) {
  .app-shell { grid-template-columns: 168px minmax(0, 1fr); }
  .brand { padding-inline: 14px; }
  .new-thread { margin-inline: 8px; }
  .reload-button { padding-inline: 6px; font-size: 11px; }
  .shortcut { display: none; }
}
</style>
