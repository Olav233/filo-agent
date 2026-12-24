<script setup>
import { browserHeading } from "../lib/browserHeading.js";
import { tr } from "../lib/i18n.js";
import { computed, nextTick, onMounted, ref } from "vue";
import Icon from "./Icon.vue";
import { core, coreAnswerPermission, coreExternalAgent, coreRequestThreadName } from "../lib/coreDesktop.js";
import { lockLabel } from "../lib/coreActivity.js";

const props = defineProps({ request: Object });
const allow = ref(null);
const r = computed(() => props.request);
const tool = computed(() => r.value.params?.tool || "");
const kind = computed(() => r.value.params?.kind || "");
const isCommand = computed(() => ["bash", "powershell"].includes(tool.value));
const isFile = computed(() => ["files", "file", "edit", "write", "read"].includes(kind.value));
// scope: "outside" (changes outside this project) or "root" (deleting or moving a project folder), see core/scope.js.
// Core may send null, a string, or { scope, targets }; its own classification wins.
const scopeEntry = computed(() => r.value.params?.scope ?? r.value.scope);
const scope = computed(() => {
  const entry = scopeEntry.value;
  return (typeof entry === "string" ? entry : entry?.scope) || "";
});
// Another agent does its own work. In full access Codex asks only to leave its sandbox.
const external = computed(() => coreExternalAgent(core.threads.find(thread => thread.threadId === r.value.params?.threadId)?.model)?.name);
const heading = computed(() => external.value && r.value.params.outside ? tr('{0} 想要越出沙箱执行', external.value) : external.value ? ownHeading.value.replace("Filo Agent", external.value) : ownHeading.value);
const ownHeading = computed(() => r.value.browser ? browserHeading(r.value.browser) : scope.value === "root" ? tr('Filo Agent 想要删除或移动项目目录')
  : scope.value === "unresolved" ? tr('无法确认修改范围，需要批准此操作')
  : scope.value === "outside" ? (isCommand.value ? tr('Filo Agent 想要在本项目以外执行修改') : tr('Filo Agent 想要修改本项目以外的文件'))
  : isCommand.value ? tr('Filo Agent 想要执行命令') : isFile.value ? (tool.value === "write" ? tr('Filo Agent 想要写入文件') : tr('Filo Agent 想要修改文件')) : tr('Filo Agent 想要使用工具 {0}', tool.value));
const always = computed(() => isCommand.value ? tr('本会话内命令都允许') : isFile.value ? tr('本会话内改文件都允许') : tr('本会话内都允许'));
const options = [{ id: "allow" }, { id: "deny" }];
const ALLOW = options[0], DENY = options.at(-1);
const sessionGrant = computed(() => (!r.value.waiting || r.value.waiting === "answer") &&
  ["website", "application", "files", "commands", "tool", "directories"].includes(r.value.grantScope?.kind)
  ? r.value.grantScope
  : null);
const sessionGrantLabel = computed(() => {
  switch (sessionGrant.value?.kind) {
    case "website": return tr('本会话内对这个网站都允许');
    case "application": return tr('本会话内对这个应用都允许');
    case "directories": return tr('本会话内允许修改这些位置');
    case "tool": return tr('本会话内允许此工具');
    default: return always.value;
  }
});
const targets = computed(() => {
  if (Array.isArray(scopeEntry.value?.targets)) return scopeEntry.value.targets;
  if (Array.isArray(r.value.params?.paths) && r.value.params.paths.length) return r.value.params.paths;
  if (isFile.value && r.value.params?.input?.path) return [r.value.params.input.path];
  return Array.isArray(r.value.targets) ? r.value.targets : [];
});
const threadName = computed(() => coreRequestThreadName(r.value));
const corePermissionCount = computed(() => core.requests.filter(request => request.method === "tool/permission").length);
const waitingText = computed(() => ({
  "file-lock": lockLabel(r.value.lock, core.requirements, tr) || tr('等待文件锁，无需重复批准'),
  "command-limit": tr('等待命令名额，无需重复批准'),
}[r.value.waiting] || ""));
const blocked = computed(() => core.pendingPermissionAnswers.has(String(r.value.id)) || (r.value.waiting && r.value.waiting !== "answer"));
const command = computed(() => {
  const input = r.value.params?.input;
  if (typeof input === "string") return input;
  if (typeof input?.command === "string") return input.command;
  return input == null || isFile.value ? "" : JSON.stringify(input, null, 2);
});
const localError = ref("");
async function answer(option, remember = false) {
  if (blocked.value) return;
  localError.value = "";
  try { await coreAnswerPermission(props.request, option === ALLOW ? "allow" : "deny", remember); }
  catch (error) { localError.value = error?.message || String(error); }
}
onMounted(() => nextTick(() => allow.value?.focus()));
</script>

<template>
  <div class="approval-card" :class="{ danger: scope === 'root' }" role="alertdialog" :aria-label="heading" :aria-busy="core.pendingPermissionAnswers.has(String(r.id))">
    <div class="head">
      <span class="icon" aria-hidden="true"><Icon :name="isCommand ? 'terminal' : isFile ? 'pencil' : 'tool'" :size="14"/></span>
      <strong>{{ heading }}</strong>
      <span v-if="corePermissionCount > 1" class="more">{{ tr('还有 {0} 项', corePermissionCount - 1) }}</span>
    </div>
    <div class="core-thread"><span>{{ tr('执行线程') }}</span><strong>{{ threadName }}</strong><span v-if="waitingText" class="waiting">{{ waitingText }}</span></div>
    <div v-if="sessionGrant?.label && sessionGrant.kind !== 'tool'" class="detail path selectable"><span v-if="sessionGrant.kind === 'directories'" class="grant-label">{{ tr('本会话授权范围') }}</span>{{ sessionGrant.label }}</div>
    <pre v-if="r.browser?.text" class="detail selectable">{{ r.browser.text }}</pre>
    <pre v-if="command" class="detail selectable">{{ command }}</pre>
    <ul v-if="targets.length" class="targets selectable" :aria-label="scope === 'root' ? tr('项目目录') : scope === 'outside' ? tr('本项目以外') : tr('操作路径')">
      <li v-for="t in targets" :key="t">{{ t }}</li>
    </ul>
    <p v-if="localError" class="error" role="alert">{{ localError }}</p>
    <div class="actions">
      <button class="btn quiet" type="button" :disabled="blocked" @click="answer(DENY)">{{ tr('拒绝') }}</button>
      <span class="grow"/>
      <button v-if="sessionGrant" class="btn" type="button" :disabled="blocked" :title="sessionGrant.label" @click="answer(ALLOW, true)">{{ sessionGrantLabel }}</button>
      <button ref="allow" class="btn primary" type="button" :disabled="blocked" @click="answer(ALLOW)">{{ tr('允许') }}</button>
    </div>
  </div>
</template>

<style scoped>
.approval-card { max-width:800px;margin:0 auto 8px;padding:12px 14px;border:1px solid color-mix(in srgb, var(--warn) 45%, var(--line));border-radius:16px;background:var(--bg-elev);box-shadow:var(--shadow); }
.head { display:flex;align-items:center;gap:8px;font-size:13px; }
.icon { display:grid;place-items:center;width:24px;height:24px;border-radius:7px;background:color-mix(in srgb, var(--warn) 16%, transparent);color:var(--warn); }
.more { margin-left:auto;font-size:12px;color:var(--fg-3); }
.detail { margin:10px 0 0;padding:8px 10px;border-radius:9px;background:var(--code-bg);font:12.5px/1.5 var(--mono);white-space:pre-wrap;word-break:break-all;max-height:160px;overflow:auto; }
.path span { margin-left:10px;color:var(--fg-3);font-family:var(--sans);font-size:12px; }
.path .grant-label { display:block;margin:0 0 3px; }
.targets { margin:8px 0 0;padding:0;list-style:none;font:12.5px/1.6 var(--mono);color:var(--fg-2);word-break:break-all; }
.targets li::before { content:"→ ";color:var(--fg-3); }
.core-thread { display:flex;align-items:center;gap:7px;flex-wrap:wrap;margin-top:9px;color:var(--fg-3);font-size:12px; }
.core-thread strong { color:var(--fg-2);font-weight:550; }
.core-thread .waiting { color:var(--warn); }
.error { margin:9px 0 0;color:var(--err);font-size:12px;overflow-wrap:anywhere; }
.danger { border-color:color-mix(in srgb, var(--err) 50%, var(--line)); }
.danger .icon { background:color-mix(in srgb, var(--err) 14%, transparent);color:var(--err); }
.actions { display:flex;align-items:center;gap:8px;margin-top:12px; }
.grow { flex:1; }
.btn { font-size:12.5px; }
.btn.quiet:hover { color:var(--err); }
</style>
