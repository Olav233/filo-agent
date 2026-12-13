<script setup>
import { tr } from "../lib/i18n.js";
// File references in rendered Markdown (lib/markdown.js marks them, lib/fileRefs.js
// resolves them): the ones that exist on disk become links. Hover shows the
// absolute path, click opens it, right-click (or the context-menu key) offers
// 打开 / 打开方式 / 另存为 / 复制路径 / 复制文件内容 / 在 Finder 中显示.
import { nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { openPath, revealItemInDir } from "@tauri-apps/plugin-opener";
import { save } from "@tauri-apps/plugin-dialog";
import Icon from "./Icon.vue";
import { state, toast } from "../lib/store.js";
import { dispatch } from "../lib/dispatch.js";
import * as pi from "../lib/pi.js";
import { core, coreActiveProject, coreActiveThread, coreDesktop, coreInspectPaths, coreReadFileReference, coreSaveFileReference, coreToast } from "../lib/coreDesktop.js";
import { OPEN_WITH, appsFor, fileKind, resolveRefs } from "../lib/fileRefs.js";

const menu = ref(null); // { x, y, path, dir, kind, apps }
const sub = ref(false);
const box = ref(null);

let root = null; // workspace folder, read once
const cache = new Map(); // `${base}|${cwd}|${path}` -> { at, hit }
const MISS_TTL = 10000; // a file named before it exists may appear soon
let epoch = 0; // bumped whenever what was resolved no longer belongs to the context on screen
let signature = "";
let installed = null; // the installed apps 打开方式 offers, read once per context
let anchor = null; // the reference the open menu belongs to
let request = 0; // the open request allowed to draw; a later one supersedes it
let pending = false; // an open request is still waiting for the app list

const notify = (text, kind) => (coreDesktop ? coreToast(text, kind) : toast(text, kind));
const inspect = paths => (coreDesktop ? coreInspectPaths(paths) : pi.inspectPaths(paths));

async function context() {
  if (coreDesktop) {
    return {
      // An archived project, a project lead and a worker keep the directory of their own thread.
      cwd: coreActiveThread.value?.cwd || coreActiveProject.value?.cwd || "",
      root: core.settings.workspaceRoot || "",
      home: core.settings.homeDir || "",
      projects: [...core.settings.projects.map(project => project.cwd),
        ...core.requirements.map(requirement => requirement.project?.cwd)].filter(Boolean),
    };
  }
  if (root === null) root = (await pi.workspaceConfig().catch(() => ({}))).root || "";
  const projects = [...state.projects, ...Object.values(dispatch.requirements).map(r => r.project?.path)].filter(Boolean);
  return { cwd: state.preview?.cwd || state.cwd || "", root, home: state.home || "", projects };
}

let timer = null;
function schedule() { clearTimeout(timer); timer = setTimeout(scan, 120); }

function clearMarks(el) {
  delete el.dataset.state;
  delete el.dataset.abs;
  delete el.dataset.dir;
  el.removeAttribute("title");
  el.removeAttribute("tabindex");
  el.removeAttribute("role");
}
// Whatever was resolved, read or opened under a context that is no longer on screen says nothing
// about the one that replaced it.
function invalidate() {
  epoch += 1;
  cache.clear();
  installed = null;
  for (const el of document.querySelectorAll(".file-ref[data-state]")) clearMarks(el);
  close();
}

async function scan() {
  if (menu.value && !anchor?.isConnected) close();
  let els = [...document.querySelectorAll(".file-ref:not([data-state])")];
  if (!els.length) return;
  const ctx = await context();
  const next = JSON.stringify([ctx.cwd, ctx.root, ctx.home, ctx.projects]);
  if (next !== signature) {
    signature = next;
    invalidate();
    els = [...document.querySelectorAll(".file-ref:not([data-state])")];
    if (!els.length) return;
  }
  const at = epoch;
  const now = Date.now();
  const todo = [];
  for (const el of els) {
    if (el.closest("[hidden]")) continue;
    el.dataset.state = "pending";
    const base = el.closest("[data-base]")?.dataset.base || "";
    const key = `${base}|${ctx.cwd}|${el.dataset.file}`;
    const c = cache.get(key);
    if (c && (c.hit || now - c.at < MISS_TTL)) apply(el, c.hit);
    else todo.push({ el, key, path: el.dataset.file, base });
  }
  if (!todo.length) return;
  const found = await resolveRefs(todo, ctx, inspect).catch(() => ({}));
  if (at !== epoch) return; // a newer context answered for these: this receipt is stale
  for (const t of todo) {
    const hit = found[t.key] || null;
    cache.set(t.key, { at: now, hit });
    apply(t.el, hit);
  }
}

function apply(el, hit) {
  if (!hit) { el.dataset.state = "none"; return; }
  el.dataset.state = "found";
  el.dataset.abs = hit.path;
  el.dataset.dir = hit.dir ? "1" : "0";
  el.title = hit.path;
  el.tabIndex = 0;
  el.setAttribute("role", "link");
}

const refAt = target => target?.closest?.('.file-ref[data-state="found"]');
const open = path => openPath(path).catch(e => notify(tr('无法打开：{0}', e?.message || e), "error"));

async function showMenu(el, x, y) {
  const at = epoch, ticket = ++request;
  const path = el.dataset.abs, dir = el.dataset.dir === "1";
  // A receipt only counts while this request is still the current one, the context and the
  // reference it was asked for are still on screen, and the reference still resolves to this path.
  const live = () => ticket === request && at === epoch && el.isConnected && el.dataset.abs === path;
  pending = true;
  if (!installed) {
    const rows = await inspect(OPEN_WITH.map(a => a.app)).catch(() => []);
    // The app list is shared by every request of one context, however late it arrives; the menu is not.
    if (at === epoch) installed = new Set(rows.filter(r => r.exists).map(r => r.path));
  }
  if (!live()) { if (ticket === request) pending = false; return; }
  pending = false;
  const kind = fileKind(path, dir);
  anchor = el;
  sub.value = false;
  menu.value = { x, y, path, dir, kind, apps: appsFor(kind, installed) };
  await nextTick();
  if (!live() || !menu.value) return;
  // Keep it on screen.
  const r = box.value?.getBoundingClientRect();
  if (r) menu.value = { ...menu.value, x: Math.min(x, innerWidth - r.width - 8), y: Math.min(y, innerHeight - r.height - 8) };
  box.value?.querySelector("button")?.focus();
}
// Closing also cancels an open request that has not drawn yet, so its late receipt cannot pop up.
const close = () => { request += 1; pending = false; menu.value = null; sub.value = false; anchor = null; };

function onClick(e) {
  if (pending || (menu.value && !box.value?.contains(e.target))) close();
  const el = refAt(e.target);
  if (!el) return;
  e.preventDefault();
  e.stopPropagation();
  open(el.dataset.abs);
}
function onContext(e) {
  const el = refAt(e.target);
  if (!el) { if (pending || (menu.value && !box.value?.contains(e.target))) close(); return; }
  e.preventDefault();
  showMenu(el, e.clientX, e.clientY);
}
function onKey(e) {
  if (e.key === "Escape") {
    if (menu.value) { e.stopPropagation(); close(); return; }
    if (pending) close();
  }
  const el = refAt(e.target);
  if (!el) return;
  if (e.key === "Enter") { e.preventDefault(); open(el.dataset.abs); }
  if (e.key === "ContextMenu" || (e.shiftKey && e.key === "F10")) {
    e.preventDefault();
    const r = el.getBoundingClientRect();
    showMenu(el, r.left, r.bottom + 4);
  }
}

async function act(what, app) {
  const m = menu.value;
  close();
  if (!m) return;
  try {
    if (what === "open") await openPath(m.path);
    else if (what === "with") await openPath(m.path, app);
    else if (what === "reveal") await revealItemInDir(m.path);
    else if (what === "path") { await navigator.clipboard.writeText(m.path); notify(tr('已复制路径')); }
    else if (what === "content") {
      if (coreDesktop) await navigator.clipboard.writeText(await coreReadFileReference(m.path));
      else {
        const [f] = await pi.readTextFiles([m.path]);
        if (f?.text == null) throw new Error(f?.error || tr('无法读取文件'));
        await navigator.clipboard.writeText(f.text);
      }
      notify(tr('已复制文件内容'));
    } else if (what === "save") {
      // Core's host owns the save dialog; it answers false when the user cancelled it.
      if (coreDesktop) { if (await coreSaveFileReference(m.path)) notify(tr('已另存')); }
      else {
        const to = await save({ defaultPath: m.path.split(/[/\\]/).pop() });
        if (to) { await pi.copyFile(m.path, to); notify(tr('已另存')); }
      }
    }
  } catch (e) { notify(e?.message || String(e), "error"); }
}

let observer = null;
// A context change can leave the rendered references untouched, so it is watched as well: what
// was resolved under the old one is dropped at once instead of at the next scan.
const contextKey = () => coreDesktop
  ? JSON.stringify([core.selectedId, coreActiveThread.value?.cwd, coreActiveProject.value?.cwd,
    core.settings.workspaceRoot, core.settings.homeDir,
    core.settings.projects.map(project => project.cwd), core.requirements.map(requirement => requirement.project?.cwd)])
  : JSON.stringify([state.cwd, state.preview?.cwd, state.home, state.projects,
    Object.values(dispatch.requirements).map(r => r.project?.path)]);
watch(contextKey, () => { invalidate(); schedule(); });
onMounted(() => {
  observer = new MutationObserver(schedule);
  observer.observe(document.body, { childList: true, subtree: true, attributeFilter: ["hidden"] });
  schedule();
  document.addEventListener("click", onClick, true);
  document.addEventListener("contextmenu", onContext);
  document.addEventListener("keydown", onKey, true);
  addEventListener("blur", close);
  addEventListener("resize", close);
  document.addEventListener("scroll", close, true);
});
onBeforeUnmount(() => {
  close();
  observer?.disconnect();
  clearTimeout(timer);
  document.removeEventListener("click", onClick, true);
  document.removeEventListener("contextmenu", onContext);
  document.removeEventListener("keydown", onKey, true);
  removeEventListener("blur", close);
  removeEventListener("resize", close);
  document.removeEventListener("scroll", close, true);
});
</script>

<template>
  <div v-if="menu" ref="box" class="file-menu" role="menu" :aria-label="menu.path" :style="{ left: menu.x + 'px', top: menu.y + 'px' }" @contextmenu.prevent>
    <button type="button" role="menuitem" @click="act('open')">{{ menu.dir ? tr('打开文件夹') : tr('打开文件') }}</button>
    <div v-if="menu.apps.length" class="has-sub" @mouseenter="sub = true" @mouseleave="sub = false">
      <button type="button" role="menuitem" aria-haspopup="menu" :aria-expanded="sub" @click="sub = !sub" @keydown.right.prevent="sub = true">{{ tr('打开方式') }}<Icon class="chev" name="chevron" :size="11"/></button>
      <div v-if="sub" class="file-menu sub" role="menu" :aria-label="tr('打开方式')" @keydown.left.prevent="sub = false">
        <button v-for="a in menu.apps" :key="a.name" type="button" role="menuitem" @click="act('with', a.name)">{{ a.label ? tr(a.label) : a.name }}</button>
      </div>
    </div>
    <hr>
    <button v-if="!menu.dir" type="button" role="menuitem" @click="act('save')">{{ tr('另存为…') }}</button>
    <button type="button" role="menuitem" @click="act('path')">{{ tr('复制路径') }}</button>
    <button v-if="menu.kind === 'text' || menu.kind === 'web'" type="button" role="menuitem" @click="act('content')">{{ tr('复制文件内容') }}</button>
    <button type="button" role="menuitem" @click="act('reveal')">{{ tr('在 Finder 中显示') }}</button>
  </div>
</template>

<style scoped>
.file-menu { position:fixed;z-index:60;display:grid;min-width:176px;padding:5px;border:1px solid var(--line-strong);border-radius:11px;background:var(--bg-elev);box-shadow:var(--shadow);font-size:13px; }
.file-menu button { display:flex;align-items:center;justify-content:space-between;gap:10px;width:100%;padding:6px 10px;border-radius:7px;text-align:left;color:var(--fg); }
.file-menu button:hover,.file-menu button:focus-visible { background:var(--bg-hover);outline:none; }
.file-menu hr { margin:4px 6px;border:0;border-top:1px solid var(--line); }
.has-sub { position:relative; }
.sub { position:absolute;left:100%;top:-5px;margin-left:2px; }
.chev { color:var(--fg-3); }
</style>
