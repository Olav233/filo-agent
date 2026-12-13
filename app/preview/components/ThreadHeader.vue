<script setup>
import { computed } from "vue";

const props = defineProps({
  thread: { type: Object, default: null },
  opening: Boolean,
});
const emit = defineEmits(["reload"]);
const roleLabel = computed(() => ({ hub: "中控", lead: "项目主控", worker: "执行线程" }[props.thread?.role] || "会话"));
const statusLabel = computed(() => ({
  starting: "正在启动",
  running: "正在回复",
  aborted: "已停止",
  failed: "回复失败",
  interrupted: "已中断",
}[props.thread?.status] || ""));
</script>

<template>
  <header class="header">
    <div class="heading">
      <span class="thread-role">{{ roleLabel }}</span>
      <h1>{{ thread?.name || "Filo 联调预览" }}</h1>
      <span v-if="statusLabel" class="turn-status" role="status">{{ statusLabel }}</span>
      <span v-else-if="opening" class="turn-status" role="status">正在读取</span>
    </div>
    <button type="button" class="reload-button" @click="emit('reload')">重新加载界面</button>
  </header>
</template>

<style scoped>
.header { display:flex;align-items:center;gap:16px;min-height:58px;padding:0 22px;border-bottom:1px solid var(--line); }
.heading { display:flex;align-items:center;gap:9px;flex:1;min-width:0; }
.thread-role { flex:none;color:var(--fg-3);font-size:11px; }
h1 { margin:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:13px;font-weight:600; }
.turn-status { flex:none;color:var(--fg-3);font-size:11.5px; }
.reload-button { flex:none;padding:5px 9px;border:1px solid var(--line);border-radius:7px;color:var(--fg-2);background:var(--bg-elev);font-size:12px; }
.reload-button:hover { color:var(--fg);background:var(--bg-hover); }
</style>
