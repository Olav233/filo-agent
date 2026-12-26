<script setup>
// News from the other conversations, at the foot of the sidebar: one card lies over the next and
// they spread out when pointed at or focused. The words lead to the task, the button settles it.
import { computed, ref } from "vue";
import { tr } from "../lib/i18n.js";
import { core, coreAnswerPermission, coreRetryRequirement, coreToast } from "../lib/coreDesktop.js";
import { notices, seeNotices } from "../lib/notices.js";
import Icon from "./Icon.vue";
import RoundMark from "./RoundMark.vue";

const emit = defineEmits(["locate"]);
const HEIGHT = 58, PEEK = 9, GAP = 6, SHOWN = 5;
const open = ref(false), root = ref(null);
const list = computed(() => notices.value.slice(0, SHOWN));
const title = notice => ({ wait: tr('{0}等你批准', notice.project), failed: tr('{0}没做完', notice.project), done: tr('{0}做完了', notice.project) })[notice.kind];
const rest = computed(() => list.value.length ? HEIGHT + Math.min(list.value.length - 1, 2) * PEEK : 0);
const full = computed(() => list.value.length * (HEIGHT + GAP) - GAP);
const place = at => ({ zIndex: 10 - at, height: HEIGHT + "px", "--at": open.value ? `translateY(${-at * (HEIGHT + GAP)}px)` : `translateY(${-Math.min(at, 2) * PEEK}px) scale(${1 - Math.min(at, 2) * .05})`, "--seen": at > 2 && !open.value ? 0 : 1 });
const focusable = at => open.value || !at ? 0 : -1;
const busy = notice => notice.request && (core.pendingPermissionAnswers.has(String(notice.request.id)) || !!notice.request.waiting && notice.request.waiting !== "answer") || core.pendingRequirementRetries.has(notice.id);
async function approve(notice) {
  try { await coreAnswerPermission(notice.request, "allow"); }
  catch (error) { coreToast(error?.message || String(error), "error"); }
}
function go(notice) {
  if (notice.kind !== "wait") seeNotices([notice.cardKey]);
  emit("locate", notice);
}
function left(event) { if (!root.value?.contains(event.relatedTarget)) open.value = false; }
</script>

<template>
  <div ref="root" class="notices" role="region" :aria-label="tr('其他对话的消息')" :class="{ open }" :style="{ height: rest + 'px', marginBottom: rest ? '10px' : 0 }"
    @pointerenter="open = true" @pointerleave="open = false" @focusin="open = true" @focusout="left">
    <span v-if="open && list.length" class="reach" :style="{ height: full + 'px' }" />
    <TransitionGroup name="notice">
      <div v-for="(notice, at) in list" :key="notice.cardKey + notice.kind" class="notice" :class="[notice.kind, { front: !at }]" :style="place(at)" :aria-hidden="!open && at ? true : undefined">
        <RoundMark :state="notice.kind" />
        <button type="button" class="words" :title="notice.body" :tabindex="focusable(at)" @click="go(notice)"><b>{{ title(notice) }}</b><span>{{ notice.body }}</span></button>
        <button v-if="notice.kind === 'wait'" type="button" class="act" :tabindex="focusable(at)" :disabled="busy(notice)" @click="approve(notice)">{{ tr('批准') }}</button>
        <button v-else-if="notice.retry" type="button" class="act" :tabindex="focusable(at)" :disabled="busy(notice)" @click="coreRetryRequirement(notice.id)">{{ tr('重试') }}</button>
        <button v-else type="button" class="x" :tabindex="focusable(at)" :aria-label="tr('关闭 {0}', title(notice))" @click="seeNotices([notice.cardKey])"><Icon name="x" :size="14" /></button>
      </div>
    </TransitionGroup>
  </div>
</template>

<style scoped>
.notices { position:relative;z-index:3;flex:none;margin:0 10px 0 8px;transition:height .3s var(--ease-out),margin-bottom .3s var(--ease-out); }
/* Keeps the pointer inside while it moves between the cards. */
.reach { position:absolute;inset:auto 0 0; }
.notice { position:absolute;inset:auto 0 0;display:flex;align-items:center;gap:10px;padding:0 9px 0 12px;border-radius:14px;background:var(--bg-elev);box-shadow:0 0 0 1px var(--line),var(--shadow);
  opacity:var(--seen);transform:var(--at);transform-origin:50% 0;transition:transform .32s var(--ease-out),opacity .2s ease-out,background-color .22s; }
.notices:not(.open) .notice:not(.front) { background:color-mix(in srgb,var(--fg) 4%,var(--bg-elev));box-shadow:0 0 0 1px var(--line); }
.notice > * { transition:opacity .22s; }
.notices:not(.open) .notice:not(.front) > * { opacity:0; }
.words { flex:1;min-width:0;display:grid;border-radius:6px;line-height:1.4;text-align:left; }
.words > * { overflow:hidden;text-overflow:ellipsis;white-space:nowrap; }
.words b { font-size:13px;font-weight:600; }
.words span { color:var(--fg-2);font-size:12px; }
.act { flex:none;height:26px;padding:0 10px;border-radius:8px;background:var(--fg);color:var(--bg);font-size:12.5px;font-weight:600; }
.act:hover { background:color-mix(in srgb,var(--fg) 86%,var(--bg)); }
.act:disabled { opacity:.55; }
.x { flex:none;display:grid;place-items:center;width:24px;height:24px;border-radius:7px;color:var(--fg-3); }
.x:hover { background:var(--bg-hover);color:var(--fg); }
.notice-enter-from { opacity:0;transform:translateY(24px); }
.notice-leave-active { transition:transform .2s ease-in,opacity .2s ease-in; }
.notice-leave-to { opacity:0;transform:translateX(60px); }
@media (prefers-reduced-motion: reduce) { .notices, .notice, .notice > * { transition:none; } }
</style>
