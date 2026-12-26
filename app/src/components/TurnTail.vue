<script setup>
import { tr } from "../lib/i18n.js";
// What stands below the last message of a conversation. shell: the command its user started, as core
// reports it, waiting for a slot or running with its output so far. error: why the turn failed, when
// no message of its own says so (unshownTurnError).
defineProps({ shell: Object, error: Object });
</script>

<template>
  <div v-if="shell" class="shell-live selectable">
    <div class="cmdline">$ {{ shell.command }}<span v-if="shell.state === 'waiting'">{{ tr('排队中') }}</span><span v-else class="spinner" :aria-label="tr('运行中')"/></div>
    <pre v-if="shell.output">{{ shell.output }}</pre>
  </div>
  <div v-if="error" class="core-turn-error selectable" role="alert">
    <strong>{{ tr('本轮请求失败') }}</strong><p v-if="error.text">{{ error.text }}</p>
  </div>
</template>

<style scoped>
.core-turn-error { margin:12px 0;padding:10px 12px;border:1px solid color-mix(in srgb, var(--err) 45%, var(--line));border-radius:10px;background:color-mix(in srgb, var(--err) 7%, var(--bg-elev));color:var(--err);font-size:12.5px; }
.core-turn-error strong { font-weight:600; }
.core-turn-error p { margin:5px 0 0;line-height:1.55;white-space:pre-wrap;overflow-wrap:anywhere; }
.shell-live { margin:14px 0;border:1px solid var(--line);border-radius:10px;background:var(--code-bg);overflow:hidden; }
.shell-live .cmdline { display:flex;align-items:center;gap:8px;padding:7px 12px;font:12.5px var(--mono);border-bottom:1px solid var(--line); }
.shell-live pre { margin:0;padding:8px 12px;max-height:320px;overflow:auto;font:12px/1.5 var(--mono);white-space:pre-wrap; }
.shell-live .spinner { width:11px;height:11px;border-radius:50%;border:2px solid var(--line-strong);border-top-color:var(--fg-2);animation:spin .8s linear infinite; }
@keyframes spin { to { transform:rotate(360deg); } }
</style>
