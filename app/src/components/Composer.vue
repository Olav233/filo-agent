<script setup>
import { beginAttachmentRead, drafts, loadingAttachments, mergeSelections } from "../lib/drafts.js";
import { shortcut, windows } from "../lib/platform.js";
import { tr } from "../lib/i18n.js";
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { invoke } from "@tauri-apps/api/core";
import Icon from "./Icon.vue";
import { preferences } from "../lib/preferences.js";
import McpCommand from "./McpCommand.vue";
import { parseMcpCommand } from "../lib/mcpCommands.js";
import ModelControls from "./ModelControls.vue";
import ApprovalMode from "./ApprovalMode.vue";
import DispatchMode from "./DispatchMode.vue";
import { fileKind, formatSize, joinAttachments, joinInlineFiles, relativePath } from "../lib/attachments.js";
import { emptyPins, joinPins, splitPins } from "../lib/pins.js";
import { catalogs, commandsFor, hubCapabilities, loadCapabilities } from "../lib/coreCapabilities.js";
import { queueItems, restoreQueue } from "../lib/turnQueue.js";
import {
  core, coreConversation, coreProjectArchived, coreSend, coreShellBusy, coreStop, coreStopRequirement,
  coreProjectSession, coreThreadProjectId, coreRunShell, coreAbortShell, coreToast, hasCoreBridge,
} from "../lib/coreDesktop.js";

// threadId: the lead beside the conversation (ThreadPane.vue). Without it this is the page's composer,
// which writes to whatever is selected.
const props = defineProps({ threadId: String, pendingInputs: { type: Number, default: 0 } });
const emit = defineEmits(["review-approval", "settings", "drag", "sent"]);
const id = computed(() => props.threadId || core.selectedId);
const here = coreConversation(() => id.value);
const imageTypes = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
const maxImageSize = 20 * 1024 * 1024;
const text = ref("");
const images = ref([]); // { type: "image", data, mimeType }
const files = ref([]); // { path, dir, size, text? }: referenced by path (code) or inlined as text (chat)
// Hub only: skills and MCP servers the user names for the project lead, sent as leading /skill: and /mcp: tokens.
const pins = ref(emptyPins());
const pinItems = computed(() => [...pins.value.skills.map(name => ({ kind: "skill", name })), ...pins.value.mcp.map(name => ({ kind: "mcp", name }))]);
function unpin(item) {
  const list = pins.value[item.kind === "skill" ? "skills" : "mcp"];
  list.splice(list.indexOf(item.name), 1);
}
// The project report (MessageView.vue) or running round (RoundProgress.vue) the next hub message goes to. Kept until it is sent or removed.
const quote = computed(() => here.role === "hub" ? core.quotes.get(id.value) : null);
function removeQuote() {
  core.quotes.delete(id.value);
  ta.value?.focus();
}
const ta = ref(null);
const sel = ref(0);
// Draft text and attachments, kept per conversation in lib/drafts.js as they change.
const draftKey = computed(() => JSON.stringify(["core", id.value || "new"]));
const mcpCommand = ref(null);
watch(draftKey, () => { mcpCommand.value = null; });
function closeMcpCommand() {
  mcpCommand.value = null;
  nextTick(() => ta.value?.focus());
}
const filled = d => !!(d.text || d.images.length || d.files.length || d.pins.skills.length || d.pins.mcp.length);
function saveDraft(key) {
  const d = { text: text.value, images: images.value, files: files.value, pins: pins.value };
  if (filled(d)) drafts.set(key, kept = d); else drafts.delete(key);
}
function loadDraft(key) {
  const draft = drafts.get(key);
  text.value = draft?.text || "";
  images.value = draft?.images || [];
  files.value = draft?.files || [];
  pins.value = draft?.pins || emptyPins();
}
let kept, gone = false;
// Whether the box still shows this draft. What comes in later belongs with the draft, not in a box that has moved on or is gone.
const showing = key => !gone && key === draftKey.value;
watch(draftKey, (key, old) => {
  // The new conversation just got its first message: it is the same conversation, so the box keeps
  // whatever was typed meanwhile.
  if (JSON.parse(old)[1] === "new") { drafts.delete(old); saveDraft(key); return; }
  saveDraft(old);
  loadDraft(key);
});
if (props.threadId) loadDraft(draftKey.value);
// A lead's own page and its card share one draft, so what one leaves behind the other picks up.
watch(() => drafts.get(draftKey.value), draft => { if (draft && draft !== kept) loadDraft(draftKey.value); });
watch([text, images, files, pins], () => saveDraft(draftKey.value), { deep: true });
const sendShortcut = computed(() => preferences.sendKey === "command" ? shortcut("⌘ Enter") : "Enter");
const coreSettingsSection = computed(() => core.settings.modelReady ? "workspace" : "models");
const coreAttachments = computed(() => ["chat", "act", "lead", "hub"].includes(here.role));
// A requirement's lead works like the project's "+" session.
const coreProjectRole = computed(() => ["act", "lead"].includes(here.role));
const coreCwd = computed(() => here.thread?.cwd || here.project?.cwd || "");

// Keep keyboard focus while the host accepts a send so Esc can cancel the running turn.
const sending = computed(() => core.pendingSends.has(id.value));
const ready = computed(() => here.canCompose);
// A hub conversation a handoff opened without finishing its send keeps core's own message here,
// next to the draft it left behind, until the user sends it.
const coreSendError = computed(() => core.handoffErrors.get(id.value) || "");
const shellCommand = computed(() => {
  // Only a standalone project session takes a manual command; a chat, the hub and any input that
  // carries attachments keep sending an ordinary message.
  if (!coreProjectRole.value) return null;
  const m = /^(!!?)\s*([\s\S]*\S)\s*$/.exec(text.value);
  return m && !images.value.length && !files.value.length ? { command: m[2], exclude: m[1] === "!!" } : null;
});
const canSend = computed(() => (shellCommand.value ? here.ready : here.canCompose) && !loadingAttachments(draftKey.value) && !coreShellBusy(id.value) && (!!text.value.trim() || (coreAttachments.value && !!(images.value.length || files.value.length))));

// "/name" at the start of an otherwise single-word input opens the command menu.
const slashQuery = computed(() => {
  const m = /^\/(\S*)$/.exec(text.value);
  return m ? m[1].toLowerCase() : null;
});
// "@path" anywhere before the caret opens project file completion.
const caret = ref(0);
const menuDismissed = ref(false);
watch(text, () => { menuDismissed.value = false; });
// The registered project a core act session may look files up in. A chat, the hub, a read-only
// lead or worker window, an archived session and a project that is archived or no longer
// registered get no menu and no query at all.
const coreFileScope = computed(() => {
  const thread = here.thread;
  if (!coreProjectSession(thread) || thread.archived || coreProjectArchived(thread)) return null;
  const project = core.settings.projects.find(entry => String(entry.id) === String(coreThreadProjectId(thread)));
  if (!project || project.missing || project.enabled === false) return null;
  const cwd = project.cwd || thread.cwd || "";
  return cwd ? { id: project.id, cwd } : null;
});
const mention = computed(() => {
  if (menuDismissed.value) return null;
  if (!coreFileScope.value) return null;
  const m = /(^|\s)@([^\s@]*)$/.exec(text.value.slice(0, caret.value));
  return m ? { query: m[2].toLowerCase(), start: caret.value - m[2].length - 1 } : null;
});
const fileList = ref([]);
// Core reads the candidates of the selected project once per opened menu: a command that just
// ended may have created files, so nothing survives a closed menu. The cache and the request in
// flight are keyed by the project id and its exact directory, and a receipt is only read while the
// same menu is still open on that same project.
const coreFileCache = { key: "", list: [], loading: null };
const coreFileKey = computed(() => { const scope = coreFileScope.value; return scope ? `${String(scope.id)}\u0000${scope.cwd}` : ""; });
// While the candidates are still on their way an Enter must not send what is only half an @path.
const coreFilePending = ref(false);
let coreFileToken = 0;
function closeCoreFiles() {
  coreFileToken++;
  coreFilePending.value = false;
  coreFileCache.key = "";
  coreFileCache.list = [];
  coreFileCache.loading = null;
  fileList.value = [];
}
async function loadCoreFiles() {
  const scope = coreFileScope.value;
  if (!scope) return;
  const key = coreFileKey.value;
  if (coreFileCache.key === key) { fileList.value = coreFileCache.list; return; }
  if (coreFileCache.loading?.key === key) return coreFileCache.loading.promise;
  const token = coreFileToken;
  coreFilePending.value = true;
  const promise = invoke("preview_project_files", { id: scope.id }).then(result => {
    if (token !== coreFileToken || !mention.value || coreFileKey.value !== key) return;
    if (String(result?.id) !== String(scope.id) || result?.cwd !== scope.cwd) return;
    const list = (Array.isArray(result?.files) ? result.files : []).filter(path => typeof path === "string");
    coreFileCache.key = key;
    coreFileCache.list = list;
    fileList.value = list;
  }).catch(error => {
    // What was typed stays; the menu can be opened again.
    if (token === coreFileToken && mention.value) coreToast(error?.message || String(error), "error");
  }).finally(() => {
    // Only the request of the menu that is still open may clear what it registered.
    if (token !== coreFileToken) return;
    if (coreFileCache.loading?.key === key) coreFileCache.loading = null;
    coreFilePending.value = false;
  });
  coreFileCache.loading = { key, promise };
  return promise;
}
watch(() => !!mention.value, on => {
  if (on) loadCoreFiles(); else closeCoreFiles();
});
watch(coreFileKey, () => {
  closeCoreFiles();
  if (mention.value) loadCoreFiles();
});
function rankFile(path, q) {
  const p = path.toLowerCase(), base = p.slice(p.lastIndexOf("/") + 1);
  if (!q) return 3;
  if (base.startsWith(q)) return 0;
  if (base.includes(q)) return 1;
  if (p.includes(q)) return 2;
  return -1;
}
const matches = computed(() => {
  if (mention.value) {
    const q = mention.value.query;
    return fileList.value.map(path => ({ path, r: rankFile(path, q) })).filter(x => x.r >= 0)
      .sort((a, b) => a.r - b.r || a.path.length - b.path.length).slice(0, 8)
      .map(({ path }) => ({ kind: "file", name: path, description: "" }));
  }
  if (slashQuery.value == null || menuDismissed.value) return [];
  const q = slashQuery.value;
  if (here.role === "hub") {
    // The hub has no skills of its own: offer what the project leads can load.
    // Every match, in a scrolling list: there can be a few hundred skills.
    const kindLabel = { skill: tr('技能'), mcp: "MCP" };
    const originLabel = { codex: "Codex", claude: "Claude Code" };
    return hubCapabilities().filter(c => c.key.toLowerCase().includes(q) || c.description.toLowerCase().includes(q))
      .map(c => ({ kind: c.kind, name: c.key, pin: c.name,
        description: [kindLabel[c.kind], originLabel[c.origin], c.projects.length ? tr('仅 {0}', c.projects.join("、")) : "", c.enabled ? "" : tr('已关闭'), c.description].filter(Boolean).join(" · ") }));
  }
  if (!coreProjectRole.value) return [];
  const commands = commandsFor(here.role, here.project?.id);
  // A similarly named skill must not capture the management command in an empty project.
  if (q === "mcp" && !commands.some(c => c.name === "mcp")) {
    return [{ name: "mcp", source: "extension", description: tr('管理 MCP 服务器') }];
  }
  return commands.filter((c) => c.name.toLowerCase().includes(q)).slice(0, 8);
});
watch(slashQuery, (q, previous) => {
  if (q == null || previous != null) return;
  loadCapabilities();
});
// A catalog refresh can shorten or reorder the open menu without changing the query.
watch([slashQuery, () => mention.value?.query, matches], ([slash, file, rows], [lastSlash, lastFile, previous]) => {
  const selected = slash === lastSlash && file === lastFile && previous?.[sel.value];
  sel.value = selected ? Math.max(0, rows.findIndex(row => row.name === selected.name && row.kind === selected.kind)) : 0;
});
const awaitingCommands = computed(() => !menuDismissed.value && slashQuery.value != null &&
  ["hub", "act", "lead"].includes(here.role) && catalogs.loading);
// Keep the highlighted row visible while arrowing through a long list.
const menu = ref(null);
watch(sel, i => nextTick(() => menu.value?.children[i]?.scrollIntoView({ block: "nearest" })));
const trackCaret = () => { caret.value = ta.value?.selectionStart ?? text.value.length; };

function autosize() {
  const el = ta.value;
  if (!el) return;
  el.style.height = "auto";
  el.style.height = Math.min(el.scrollHeight, window.innerHeight * 0.4) + "px";
}
watch(text, () => nextTick(autosize));

function quotePath(path) { return /\s/.test(path) ? `"${path}"` : path; }
function pick(c) {
  if (c.kind === "file") {
    const { start } = mention.value;
    const insert = `@${quotePath(c.name)} `;
    text.value = text.value.slice(0, start) + insert + text.value.slice(caret.value);
    const at = start + insert.length;
    nextTick(() => { ta.value?.focus(); ta.value?.setSelectionRange(at, at); trackCaret(); });
    return;
  }
  if (c.kind === "skill" || c.kind === "mcp") {
    const list = pins.value[c.kind === "skill" ? "skills" : "mcp"];
    if (!list.includes(c.pin)) list.push(c.pin);
    text.value = "";
    ta.value?.focus();
    return;
  }
  text.value = `/${c.name} `;
  ta.value?.focus();
}

async function submit(mode = "prompt") {
  if (!canSend.value) return;
  // The menu is still reading its candidates: nothing is sent until the user picks or dismisses it.
  if (coreFilePending.value) return;
  const key = draftKey.value;
  const management = coreProjectRole.value && parseMcpCommand(text.value);
  if (management) {
    if (management.action === "invalid") {
      coreToast(tr('用法：/mcp 或 /mcp login|logout|reconnect [服务器名]'), "error");
      return;
    }
    if (management.action === "reconnect" && !here.ready) {
      coreToast(tr('请在项目会话空闲时重连。'), "error");
      return;
    }
    mcpCommand.value = { ...management, threadId: id.value, projectId: here.thread.projectId };
    text.value = "";
    return;
  }
  if (shellCommand.value) {
    // Core takes the command from here; what it reports afterwards is only shown. Until it
    // accepts the request nothing ran, so a failure puts the command back with the session it
    // was typed in, ahead of whatever was written since.
    const { command, exclude } = shellCommand.value;
    const draftBody = text.value;
    text.value = "";
    try { if (!await coreRunShell(command, exclude, id.value)) throw new Error(); }
    catch {
      const active = showing(key);
      const draft = active ? { text: text.value, images: images.value, files: files.value, pins: pins.value } : drafts.get(key);
      const restored = {
        text: [draftBody, draft?.text].filter(Boolean).join("\n\n"),
        images: draft?.images || [],
        files: draft?.files || [],
        pins: draft?.pins || emptyPins(),
      };
      if (active) {
        text.value = restored.text;
        images.value = restored.images;
        files.value = restored.files;
        pins.value = restored.pins;
      } else drafts.set(key, restored);
    }
    return;
  }
  const role = here.role;
  const cwd = coreCwd.value;
  const draftBody = text.value;
  const named = pins.value;
  const typed = role === "hub" ? splitPins(draftBody.trim()) : { body: draftBody.trim(), ...emptyPins() };
  const body = role === "hub" ? joinPins(mergeSelections(named, typed), typed.body) : typed.body;
  const attached = files.value;
  const imgs = images.value;
  const withAttachments = ["chat", "act", "lead", "hub"].includes(role);
  const msg = role === "chat"
    ? joinInlineFiles(body, withAttachments ? attached.filter(f => typeof f.text === "string") : [])
    : role === "act" || role === "lead" || role === "hub"
      ? joinAttachments(body, withAttachments ? attached.map(f => (role === "hub" ? f.path : relativePath(f.path, cwd)).replace(/\/?$/, f.dir ? "/" : "")) : [])
      : body;
  const to = id.value;
  emit("sent");
  const title = body ? "" : attached.length ? fileKind(attached[0].path, attached[0].dir).name : tr('图片');
  text.value = "";
  images.value = [];
  files.value = [];
  pins.value = emptyPins();
  try { if (!await coreSend(msg, withAttachments ? imgs : [], title, mode, to)) throw new Error(); }
  catch {
    const active = showing(key);
    const draft = active ? { text: text.value, images: images.value, files: files.value, pins: pins.value } : drafts.get(key);
    const restored = {
      text: [draftBody, draft?.text].filter(Boolean).join("\n\n"),
      images: [...imgs, ...(draft?.images || [])],
      files: [...attached, ...(draft?.files || [])],
      pins: mergeSelections(named, draft?.pins || emptyPins()),
    };
    if (active) {
      text.value = restored.text;
      images.value = restored.images;
      files.value = restored.files;
      pins.value = restored.pins;
    } else drafts.set(key, restored);
  }
}

function onKey(e) {
  if (e.isComposing || e.keyCode === 229) return;
  const sendOnEnter = preferences.sendKey === "enter" || e.metaKey || e.ctrlKey;
  if (coreProjectRole.value && text.value === "/mcp" &&
      e.key === "Enter" && !e.shiftKey && sendOnEnter && (!matches.value.length || matches.value[sel.value]?.name === "mcp")) {
    e.preventDefault();
    return submit();
  }
  if (matches.value.length) {
    if (e.key === "ArrowDown") {
      sel.value = (sel.value + 1) % matches.value.length;
      return e.preventDefault();
    }
    if (e.key === "ArrowUp") {
      sel.value = (sel.value - 1 + matches.value.length) % matches.value.length;
      return e.preventDefault();
    }
    if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey && sendOnEnter)) {
      pick(matches.value[sel.value]);
      return e.preventDefault();
    }
  }
  if (e.key === "Enter" && !e.shiftKey && sendOnEnter) {
    e.preventDefault();
    submit(e.altKey ? "followUp" : "prompt");
  } else if (e.key === "Escape" && (mention.value || awaitingCommands.value || matches.value.length)) {
    // A menu that is still reading its candidates closes just as a full one does.
    e.preventDefault();
    menuDismissed.value = true;
  } else if (e.key === "Escape" && here.shell) {
    e.preventDefault();
    coreAbortShell(id.value).catch(() => {});
  } else if (e.key === "Escape" && here.running) {
    e.preventDefault();
    stopTurn();
  } else if (e.key === "Escape" && matches.value.length) {
    e.preventDefault();
    menuDismissed.value = true;
  }
}

async function attach(files) {
  if (!ready.value || !files.length) return;
  const candidates = Array.from(files);
  const selected = candidates.filter(file => imageTypes.has(file.type) && file.size <= maxImageSize);
  if (candidates.some(file => !imageTypes.has(file.type))) coreToast(tr('支持 PNG、JPEG、WebP 和 GIF 图片'), "warning");
  if (candidates.some(file => imageTypes.has(file.type) && file.size > maxImageSize)) coreToast(tr('单张图片不能超过 20 MiB'), "warning");
  const key = draftKey.value;
  const finishRead = beginAttachmentRead(key);
  try {
    const loaded = await Promise.all(selected.map(file => new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve({ type: "image", data: String(reader.result).split(",")[1], mimeType: file.type,
        ...(file.name ? { name: file.name } : {}) });
      reader.onerror = () => reject(new Error(tr('无法读取图片：{0}', file.name)));
      reader.readAsDataURL(file);
    })));
    if (showing(key)) images.value.push(...loaded);
    else {
      const draft = drafts.get(key) || { text: "", images: [] };
      drafts.set(key, { ...draft, images: [...draft.images, ...loaded] });
    }
  } catch (e) { coreToast(e.message, "error"); }
  finally { finishRead(); }
  if (showing(key)) nextTick(() => ta.value?.focus());
}

async function addCoreAttachments(makeRequest, key = draftKey.value, role = here.role) {
  if (!coreAttachments.value || !ready.value) return;
  const finishRead = beginAttachmentRead(key);
  try {
    const items = await makeRequest(role);
    const loadedImages = [], loadedFiles = [], rejected = [];
    for (const item of Array.isArray(items) ? items : []) {
      if (item?.kind === "image") {
        loadedImages.push({ type: "image", data: item.data, mimeType: item.mimeType,
          ...(item.path ? { sourcePath: item.path, name: fileKind(item.path).name } : {}) });
      } else if (item?.kind === "file") {
        loadedFiles.push({ path: item.path, dir: item.dir === true, size: item.size || 0,
          ...(role === "chat" && typeof item.text === "string" ? { text: item.text } : {}) });
      } else if (item?.kind === "error") {
        const name = item.path ? fileKind(item.path, item.dir).name : tr('附件');
        rejected.push(`${name}：${item.error || tr('无法读取')}`);
      }
    }
    if (rejected.length) coreToast(tr('无法读取附件：{0}', rejected.join("；")), "warning");
    if (!loadedImages.length && !loadedFiles.length) return;
    const add = (list, items) => [...list, ...items.filter(f => !list.some(x => x.path === f.path))];
    if (showing(key)) {
      images.value.push(...loadedImages);
      files.value = add(files.value, loadedFiles);
    } else {
      const draft = drafts.get(key) || { text: "", images: [], files: [], pins: emptyPins() };
      drafts.set(key, { ...draft, images: [...draft.images, ...loadedImages], files: add(draft.files || [], loadedFiles) });
    }
  } catch (e) {
    coreToast(tr('无法读取附件：{0}', e?.message || String(e)), "error");
  } finally {
    finishRead();
  }
  if (showing(key)) nextTick(() => ta.value?.focus());
}
async function chooseFiles() {
  const key = draftKey.value, role = here.role, cwd = coreCwd.value || undefined;
  return addCoreAttachments(mode => invoke("preview_pick_attachments", { mode, cwd }), key, role);
}
// The window reports a drop to every composer: it is for the one on the side it lands. macOS gives
// the place in points already.
function dropsHere(position) {
  const scale = windows ? devicePixelRatio : 1;
  const beside = document.elementFromPoint(position.x / scale, position.y / scale)?.closest(".writes");
  return props.threadId ? !!beside : !beside;
}
let unlistenDrop;
let dropListenerDisposed = false;
onMounted(async () => {
  try {
    const unlisten = await getCurrentWebview().onDragDropEvent(({ payload }) => {
      const canDrop = ready.value && coreAttachments.value && payload.type !== "leave" && dropsHere(payload.position);
      if (payload.type === "enter" || payload.type === "over") emit("drag", canDrop);
      else if (payload.type === "leave") emit("drag", false);
      else if (payload.type === "drop") {
        emit("drag", false);
        if (!canDrop) return;
        const key = draftKey.value, role = here.role;
        addCoreAttachments(mode => invoke("preview_read_dropped_attachments", { mode, paths: payload.paths || [] }), key, role);
      }
    });
    if (dropListenerDisposed) unlisten();
    else unlistenDrop = unlisten;
  } catch {}
});
onBeforeUnmount(() => {
  gone = true;
  dropListenerDisposed = true; unlistenDrop?.(); emit("drag", false);
  // A receipt still on its way belongs to a menu that is no longer on screen.
  coreFileToken++;
});
const tiles = computed(() => files.value.map(f => ({ ...f, ...fileKind(f.path, f.dir),
  shown: (here.role === "chat") ? f.path : relativePath(f.path, coreCwd.value) })));

function onPaste(e) {
  if (!coreAttachments.value) return;
  const files = Array.from(e.clipboardData?.files || []).filter(file => file.type.startsWith("image/"));
  if (!files.length) return;
  e.preventDefault();
  attach(files);
}

function mergeIntoDraft(key, queue, role, cwd) {
  const active = showing(key);
  const draft = active
    ? { text: text.value, images: images.value, files: files.value, pins: pins.value }
    : drafts.get(key);
  const restored = restoreQueue(queue, draft, role, cwd);
  if (!restored) return false;
  if (active) {
    text.value = restored.text;
    images.value = restored.images;
    files.value = restored.files;
    pins.value = restored.pins;
  } else drafts.set(key, restored);
  return active;
}
async function stopTurn() {
  // While its requirement runs, a lead stops with it, as the stop on the requirement's card does.
  if (here.role === "lead" && here.live) {
    await coreStopRequirement(here.requirement.id).catch(() => {});
    return;
  }
  const key = draftKey.value, role = here.role, cwd = coreCwd.value;
  let restored = false;
  await coreStop(queue => { restored = mergeIntoDraft(key, queue, role, cwd); }, id.value).catch(() => {});
  if (!restored) return;
  // Stopping temporarily disables the input. Do not steal focus from another
  // composer, a menu, or a dialog opened while the stop was in flight.
  await nextTick();
  if (showing(key) && document.activeElement === document.body) ta.value?.focus();
}
const interruptedQueue = computed(() => core.interruptedQueues.get(id.value));
function recoverInterruptedQueue() {
  if (!interruptedQueue.value) return;
  mergeIntoDraft(draftKey.value, interruptedQueue.value, here.role, coreCwd.value);
  core.interruptedQueues.delete(id.value);
  nextTick(() => ta.value?.focus());
}
const queued = computed(() => queueItems(core.queues.get(id.value)).map(row => ({
  t: row.text || row.images.map(image => image.name || tr('图片')).join("、"),
  k: row.kind === "steering" ? tr('插话') : tr('稍后'),
})));

// Errors of the page's conversation are the page's; one beside it has its own.
const errorText = computed(() => props.threadId ? core.threadErrors.get(id.value) : core.errorText);
const placeholder = computed(() => quote.value ? (quote.value.requirementId ? tr('补充指示') : tr('回复这条回报'))
  : here.live || here.running ? tr('补充指示')
  : here.role === "hub" ? tr('说需求，或者直接问')
  : props.threadId ? tr('给项目主控发消息')
  : coreProjectRole.value ? tr('和 Filo Agent 一起工作，@ 引用文件，! 执行命令') : tr('给 Filo Agent 发消息'));
defineExpose({ focus: () => ta.value?.focus() });
</script>

<template>
  <div class="composer">
    <McpCommand v-if="mcpCommand" :command="mcpCommand" @close="closeMcpCommand" />
    <div v-if="here.configurationMessage" class="core-notice" role="status">
      <span>{{ here.configurationMessage }}</span><button type="button" @click="$emit('settings', coreSettingsSection)">{{ tr('设置') }}</button>
    </div>
    <p v-if="errorText" class="core-error" role="alert">{{ errorText }}</p>
    <p v-if="coreSendError" class="core-error" role="alert">{{ coreSendError }}</p>
    <div v-if="interruptedQueue || here.thread?.status === 'interrupted'" class="core-notice interrupted" role="status">
      <template v-if="interruptedQueue">
        <span>{{ tr('连接已中断，请核对排队消息是否已处理。') }}</span>
        <button type="button" @click="recoverInterruptedQueue">{{ tr('取回到草稿') }}</button>
        <button type="button" @click="core.interruptedQueues.delete(id)">{{ tr('忽略') }}</button>
      </template>
      <span v-else>{{ tr('上轮已中断，可在此继续。') }}</span>
    </div>
    <div v-if="queued.length" class="queue">
      <div v-for="(q, i) in queued" :key="i" class="chip"><b>{{ q.k }}</b>{{ q.t }}</div>
    </div>

    <div class="box" :class="{ disabled: !hasCoreBridge || core.connection !== 'ready' }">
      <ul v-if="matches.length" ref="menu" class="menu">
        <li v-for="(c, i) in matches" :key="c.name" :class="{ on: i === sel, file: c.kind === 'file' }" @mousedown.prevent="pick(c)" @mouseenter="sel = i">
          <template v-if="c.kind === 'file'">
            <Icon name="file" :size="13"/><span class="cn">{{ c.name.slice(c.name.lastIndexOf('/') + 1) }}</span><span class="cd">{{ c.name.slice(0, c.name.lastIndexOf('/') + 1) }}</span>
          </template>
          <template v-else>
            <span class="cn" :class="c.kind">/{{ c.name }}</span>
            <span class="cd">{{ c.description }}</span>
          </template>
        </li>
      </ul>

      <div v-if="quote" class="quote-ref">
        <Icon name="reply" :size="13"/><span :title="quote.label">{{ quote.requirementId ? tr('补充给：{0}', quote.label) : quote.label }}</span>
        <button type="button" :aria-label="quote.requirementId ? tr('取消') : tr('取消引用')" :title="quote.requirementId ? tr('取消') : tr('取消引用')" @click="removeQuote"><Icon name="x" :size="11" /></button>
      </div>

      <div v-if="here.role === 'hub' && pinItems.length" class="pins" :aria-label="tr('指定给项目主控')">
        <span v-for="p in pinItems" :key="p.kind + p.name" class="pin" :class="p.kind" :title="p.kind === 'skill' ? tr('项目主控会加载这个技能') : tr('项目主控会使用这个 MCP 服务器')">
          <Icon :name="p.kind === 'skill' ? 'tool' : 'hub'" :size="12"/>{{ p.kind === 'skill' ? tr('技能') : 'MCP' }} · {{ p.name }}
          <button type="button" :aria-label="tr('移除 ') + p.name" :title="tr('移除')" @click="unpin(p)"><Icon name="x" :size="10" /></button>
        </span>
      </div>

      <div v-if="images.length || files.length" class="atts">
        <div v-for="(im, i) in images" :key="'i' + i" class="att">
          <img :src="`data:${im.mimeType};base64,${im.data}`" alt="" />
          <button class="rm" type="button" :title="tr('移除')" :aria-label="tr('移除图片')" @click="images.splice(i, 1)"><Icon name="x" :size="11" /></button>
        </div>
        <div v-for="(f, i) in tiles" :key="i + f.path" class="att file-tile" :title="f.path">
          <span class="ficon" :style="{ '--c': f.color }" aria-hidden="true"><Icon :name="f.dir ? 'folder' : 'file'" :size="18"/><b v-if="f.ext">{{ f.ext }}</b></span>
          <span class="fmeta"><span class="fname">{{ f.name }}</span><small>{{ f.label }}<template v-if="f.size && !f.dir"> · {{ formatSize(f.size) }}</template></small></span>
          <button class="rm" type="button" :aria-label="tr('移除 ') + f.name" :title="tr('移除')" @click="files.splice(i, 1)"><Icon name="x" :size="11" /></button>
        </div>
      </div>

      <textarea
        ref="ta"
        v-model="text"
        rows="1"
        :placeholder="placeholder"
        :aria-label="tr('消息')"
        :readonly="sending"
        :disabled="!ready && !sending"
        :class="{ shell: shellCommand }"
        @keydown="onKey"
        @keyup="trackCaret"
        @click="trackCaret"
        @input="trackCaret"
        @paste="onPaste"
      />

      <div class="actions" role="group" :aria-label="tr('输入设置')">
        <!-- Input added from a requirement's lead is text only. -->
        <button class="tool-btn add" type="button" :disabled="!coreAttachments || !ready" :title="!coreAttachments ? tr('当前核心尚未提供附件接口。') : tr('添加图片或文件')" :aria-label="tr('添加图片或文件')" @click="chooseFiles"><Icon name="plus" :size="18" /></button>
        <DispatchMode v-if="here.role === 'hub'" />
        <!-- The hub's dispatch policy is fixed by core; only a direct Act session edits this default. -->
        <ApprovalMode v-if="['act', 'lead', 'hub'].includes(here.role)" />
        <button v-if="pendingInputs" class="approval pending" type="button" :title="tr('查看待确认请求')" @click="$emit('review-approval')">{{ tr('待确认 ·') }} {{ pendingInputs }}</button>
        <!-- One line to the end: short of room, the model name gives way. -->
        <div class="end">
          <ModelControls :thread-id="id" @settings="$emit('settings', $event)" />
          <slot name="meter" />
          <span v-if="shellCommand" class="shell-hint">{{ shellCommand.exclude ? tr('执行命令 · 不加入上下文') : tr('执行命令') }}</span>
          <button v-if="here.shell" class="round stop" type="button" :title="tr('中止命令 (Esc)')" :aria-label="tr('中止命令')" @click="coreAbortShell(id).catch(() => {})"><Icon name="stop" :size="14" /></button>
          <button v-else-if="here.running" class="round stop" type="button" :title="tr('停止 (Esc)')" :aria-label="tr('停止')" @click="stopTurn"><Icon name="stop" :size="14" /></button>
          <button :disabled="!canSend" class="round send" type="button" :title="shellCommand ? tr('执行 ({0})', sendShortcut) : tr('发送 ({0})', sendShortcut)" :aria-label="shellCommand ? tr('执行命令') : tr('发送')" @click="submit()"><Icon :name="shellCommand ? 'terminal' : 'send'" :size="17" /></button>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.core-notice { display:flex;align-items:center;gap:10px;margin:0 4px 7px;color:var(--fg-2);font-size:12px;line-height:1.5; }
.core-notice span { flex:1;min-width:0; }
.core-notice button { flex:none;padding:3px 8px;border-radius:6px;color:var(--accent); }
.core-notice button:hover { background:var(--bg-hover); }
.core-error { margin:0 4px 7px;color:var(--err);font-size:12px;overflow-wrap:anywhere;user-select:text; }
.quote-ref { display:flex;align-items:center;gap:6px;margin:10px 14px 0;padding:5px 6px 5px 9px;border-radius:8px;background:var(--bg-soft);color:var(--fg-2);font-size:12px; }
.quote-ref span { flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap; }
.quote-ref button { display:grid;place-items:center;flex:none;width:20px;height:20px;border-radius:5px;color:var(--fg-3); }
.quote-ref button:hover, .quote-ref button:focus-visible { background:var(--bg-hover);color:var(--fg); }
.queue {
  display: flex;
  flex-direction: column;
  gap: 4px;
  margin-bottom: 6px;
}
.chip {
  font-size: 12.5px;
  color: var(--fg-2);
  padding: 5px 10px;
  border-radius: 8px;
  background: var(--bg-soft);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.chip b {
  font-weight: 600;
  margin-right: 8px;
  color: var(--fg-3);
}
.box {
  position: relative;
  display: flex;
  flex-direction: column;
  border: 1px solid var(--line-strong);
  border-radius: 18px;
  background: var(--bg-elev);
  box-shadow: var(--shadow);
  transition: border-color .12s;
}
/* WebKit does not focus a clicked button, so a press inside the box and any menu it has open count
   as focus too: the edge would flicker as a menu opens. */
.box:focus-within, .box:active, .box:has([aria-expanded="true"]) { border-color: var(--focus-line); }
.file-tile { display: flex; align-items: center; gap: 9px; height: 56px; width: 190px; padding: 0 12px 0 8px; border: 1px solid var(--line); border-radius: 10px; background: var(--bg-soft); }
.ficon { position: relative; flex: none; display: grid; place-items: center; width: 36px; height: 40px; border-radius: 8px; background: color-mix(in srgb, var(--c) 14%, var(--bg-elev)); color: var(--c); }
.ficon b { position: absolute; bottom: -3px; right: -5px; padding: 0 3px; border-radius: 4px; background: var(--c); color: #fff; font: 700 8.5px/13px var(--sans); letter-spacing: .02em; max-width: 34px; overflow: hidden; }
.fmeta { display: grid; min-width: 0; line-height: 1.35; }
.fname { font-size: 12.5px; font-weight: 550; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.fmeta small { font-size: 11px; color: var(--fg-3); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
textarea.shell { font-family: var(--mono); font-size: 13px; }
.shell-hint { flex: none; font-size: 11.5px; color: var(--fg-3); margin-right: 4px; }
.menu li.file { align-items: center; gap: 8px; color: var(--fg-2); }
.pins { display: flex; flex-wrap: wrap; gap: 6px; padding: 10px 12px 0; }
.pin { display: inline-flex; align-items: center; gap: 5px; max-width: 100%; padding: 3px 4px 3px 8px; border-radius: 99px; font-size: 12px; color: var(--accent); background: color-mix(in srgb, var(--accent) 12%, transparent); }
.pin.mcp { color: var(--fg-2); background: var(--bg-soft); }
.pin button { display: grid; place-items: center; width: 16px; height: 16px; border-radius: 50%; color: inherit; }
.pin button:hover { background: color-mix(in srgb, currentColor 18%, transparent); }
.menu li.file .cn { font-family: var(--sans); color: var(--fg); }
.menu li.file .cd { font-family: var(--mono); font-size: 11px; }
.box.disabled {
  opacity: 0.6;
}
textarea {
  resize: none;
  border: 0;
  outline: none;
  background: transparent;
  padding: 12px 14px 0;
  border-radius: 17px 17px 0 0;
  min-height: 34px;
  max-height: 40vh;
  line-height: 1.55;
  user-select: text;
  -webkit-user-select: text;
}
textarea::placeholder {
  color: var(--fg-3);
}
.actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 2px;
  margin-top: 10px;
  padding: 0 10px 8px 8px;
  min-width: 0;
}
.end { display: flex; flex: 1 1 190px; align-items: center; justify-content: flex-end; gap: inherit; min-width: 0; }
.tool-btn, .round { display: inline-grid; place-items: center; flex: none; }
.tool-btn { width: 28px; height: 28px; border-radius: 7px; color: var(--fg-2); }
.tool-btn:not(:disabled):hover, .approval:not(:disabled):hover { background: var(--bg-hover); }
.tool-btn:disabled, .round:disabled { opacity: .45; }
.approval { flex: none; border-radius: 6px; padding: 4px; font-size: 12.5px; font-weight: 550; color: var(--fg-3); }
.approval.pending { color: var(--accent); }
.round { height: 30px; width: 30px; border-radius: 50%; }
.send { margin-left: 6px; color: var(--bg); background: var(--fg); }
.send:not(:disabled):hover { background: var(--fg-2); }
.send:disabled { opacity: 1; color: var(--fg-3); background: var(--bg-active); }
.stop { color: var(--bg); background: var(--fg); }
.atts {
  display: flex;
  flex-wrap: wrap;
  gap: 10px 8px;
  padding: 12px 12px 4px;
  max-width: 100%;
  max-height: 190px;
  overflow-y: auto;
}
.att {
  flex: none;
  position: relative;
}
.att img {
  height: 56px;
  max-width: 110px;
  object-fit: cover;
  border-radius: 8px;
  border: 1px solid var(--line);
  display: block;
}
.rm {
  position: absolute;
  top: -6px;
  right: -6px;
  width: 18px;
  height: 18px;
  display: grid;
  place-items: center;
  border-radius: 50%;
  background: var(--fg);
  color: var(--bg);
}
.menu {
  position: absolute;
  left: 0;
  right: 0;
  bottom: calc(100% + 6px);
  margin: 0;
  padding: 4px;
  list-style: none;
  background: var(--bg-elev);
  border: 1px solid var(--line-strong);
  border-radius: 12px;
  box-shadow: var(--shadow);
  z-index: 5;
  max-height: min(340px, 45vh);
  overflow-y: auto;
  overscroll-behavior: contain;
}
.menu li {
  display: flex;
  gap: 12px;
  align-items: baseline;
  padding: 6px 10px;
  border-radius: 8px;
}
.menu li.on {
  background: var(--bg-active);
}
.cn {
  font: 12.5px var(--mono);
  flex: none;
}
.cd {
  font-size: 12px;
  color: var(--fg-3);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
</style>
