<script setup>
import { tr } from "../lib/i18n.js";
// The 对话 / 动手 switch in the window's top row: in the sidebar beside the window buttons, or in the
// conversation's title bar while the sidebar is folded away. The labels always show; the icons only
// where there is room (a container query on the row that holds it). In the sidebar it stretches
// with the row.
import { computed } from "vue";
import Icon from "./Icon.vue";
import { shortcut } from "../lib/platform.js";
import { vSegment } from "../lib/segment.js";
import { state, agentBusy, changingSession, switchMode } from "../lib/store.js";
import { core, coreDesktop, coreSwitchMode } from "../lib/coreDesktop.js";

const shownMode = computed(() => coreDesktop ? core.mode : state.nextMode || state.mode);
const modes = computed(() => [["chat", tr('对话'), "chat", shortcut("⌘1")], ["code", tr('动手'), "bolt", shortcut("⌘2")]]);
const busy = computed(() => !coreDesktop && agentBusy.value);
function choose(id) {
  if (coreDesktop) coreSwitchMode(id === "chat" ? "chat" : "act");
  else if (!changingSession.value) switchMode(id);
}
</script>

<template>
  <div v-segment class="modes" role="radiogroup" :aria-label="tr('模式')" :title="busy ? tr('当前任务结束后可切换') : ''">
    <button v-for="[id, label, icon, key] in modes" :key="id" type="button" role="radio" :aria-checked="shownMode === id || (coreDesktop && id === 'code' && shownMode === 'act')" :title="busy ? '' : `${label} (${key})`"
      :disabled="!coreDesktop && (!state.chatDir || (busy && shownMode !== id))" :aria-disabled="!coreDesktop && changingSession || undefined"
      @click="choose(id)"><Icon :name="icon" :size="13" />{{ label }}</button>
  </div>
</template>

<style scoped>
.modes { --seg-r: 6px; --seg-t: .24s; --seg-shadow: 0 1px 2px rgba(0,0,0,.08), 0 0 0 .5px var(--line-strong);
  flex: none; display: grid; grid-auto-flow: column; grid-auto-columns: 1fr; gap: 2px; padding: 2px; border-radius: 8px; background: color-mix(in srgb, var(--fg) 6%, transparent); }
.modes button { display: flex; align-items: center; justify-content: center; gap: 5px; height: 24px; padding: 0 9px; border-radius: 6px; color: var(--fg-2); font-size: 12.5px; font-weight: 550; white-space: nowrap; }
.modes button:not(:disabled):hover { color: var(--fg); }
.modes button[aria-checked="true"] { color: var(--fg); }
.modes button:disabled { opacity: .45; }
/* In the sidebar the switch takes the room the row leaves, so it widens and narrows with the
   sidebar as it is dragged; a little of the row stays free for dragging the window. */
@container top-row (min-width: 0px) { .modes { container: modes / inline-size; flex: 100 1 auto; min-width: 0; max-width: 340px; } }
/* Too narrow for icons: text only, slightly tighter, down to the sidebar's 220px minimum. */
@container modes (max-width: 136px) { .modes :deep(svg) { display: none; } .modes button { padding: 0 6px; } }
</style>
