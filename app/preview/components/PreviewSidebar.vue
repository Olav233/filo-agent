<script setup>
defineProps({
  threads: { type: Array, default: () => [] },
  selectedId: { type: String, default: "" },
  connection: { type: String, default: "connecting" },
  connectionLabel: { type: String, default: "" },
});

const emit = defineEmits(["new-session", "new-hub", "select", "settings"]);
const roleLabels = { hub: "中控", lead: "主控", worker: "执行" };
</script>

<template>
  <aside class="sidebar">
    <div class="brand"><span class="brand-mark" aria-hidden="true">f</span><span>Filo</span></div>
    <div class="new-actions">
      <button type="button" class="new-thread primary" @click="emit('new-hub')">
        <span aria-hidden="true">＋</span>新建中控
      </button>
      <button type="button" class="new-thread" @click="emit('new-session')">新建会话</button>
    </div>

    <nav class="thread-list" aria-label="会话列表">
      <button
        v-for="thread in threads"
        :key="thread.threadId"
        type="button"
        class="thread-row"
        :class="{ selected: thread.threadId === selectedId }"
        :aria-current="thread.threadId === selectedId ? 'page' : undefined"
        @click="emit('select', thread.threadId)"
      >
        <span class="thread-name">
          <i v-if="['starting', 'running'].includes(thread.status)" class="running-dot" aria-label="正在运行" />
          <i v-else-if="thread.unread" class="unread-dot" aria-label="有新结果" />
          {{ thread.name || (thread.role === "hub" ? "新中控" : "新会话") }}
        </span>
        <span v-if="roleLabels[thread.role]" class="role-label">{{ roleLabels[thread.role] }}</span>
        <span v-else-if="thread.local" class="draft-label">草稿</span>
        <span v-else-if="['starting', 'running'].includes(thread.status)" class="thread-state">运行中</span>
      </button>
      <p v-if="!threads.length" class="list-empty">暂无会话</p>
    </nav>

    <div class="sidebar-tools">
      <button type="button" class="settings-button" aria-label="设置" @click="emit('settings')">
        <span aria-hidden="true">⚙</span>设置
      </button>
      <div class="connection" role="status" aria-live="polite">
        <span class="connection-dot" :class="connection" aria-hidden="true" />
        {{ connectionLabel }}
      </div>
    </div>
  </aside>
</template>

<style scoped>
.sidebar { display:flex;flex-direction:column;min-width:0;min-height:0;border-right:1px solid var(--line);background:var(--bg-side); }
.brand { display:flex;align-items:center;gap:8px;height:58px;padding:0 18px;flex:none;font-size:16px;font-weight:650;letter-spacing:-.02em; }
.brand-mark { display:grid;place-items:center;width:25px;height:25px;border-radius:8px;color:#fff;background:var(--brand);font:italic 700 19px/1 Georgia,serif; }
.new-actions { display:grid;grid-template-columns:1fr 1fr;gap:6px;margin:0 12px 12px; }
.new-thread { min-width:0;padding:7px 9px;border:1px solid var(--line);border-radius:8px;background:var(--bg-elev);font-size:12.5px;font-weight:550;white-space:nowrap; }
.new-thread.primary { border-color:var(--line-strong); }
.new-thread span { margin-right:3px;color:var(--fg-2);font-size:15px;line-height:1; }
.new-thread:hover,.thread-row:hover,.settings-button:hover { background:var(--bg-hover); }
.thread-list { flex:1;min-height:0;overflow-y:auto;padding:0 8px 12px; }
.thread-row { display:flex;align-items:center;gap:6px;width:100%;min-height:37px;margin-bottom:2px;padding:7px 9px;border-radius:8px;text-align:left; }
.thread-row.selected { background:var(--bg-active); }
.thread-name { flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:13px; }
.running-dot,.unread-dot { display:inline-block;width:7px;height:7px;margin-right:6px;border-radius:50%;vertical-align:1px; }
.running-dot { background:var(--accent);animation:pulse 1.2s ease-in-out infinite; }
.unread-dot { background:var(--err); }
.role-label,.draft-label,.thread-state { flex:none;color:var(--fg-3);font-size:10.5px; }
.role-label { padding:0 5px;border:1px solid var(--line);border-radius:4px;line-height:17px; }
.list-empty { padding:8px 10px;color:var(--fg-3);font-size:12px; }
.sidebar-tools { flex:none;border-top:1px solid var(--line); }
.settings-button { display:flex;align-items:center;gap:7px;width:calc(100% - 16px);margin:8px 8px 3px;padding:6px 9px;border-radius:7px;color:var(--fg-2);font-size:12.5px;text-align:left; }
.connection { display:flex;align-items:center;gap:7px;min-height:34px;padding:5px 16px 9px;color:var(--fg-2);font-size:11.5px; }
.connection-dot { width:7px;height:7px;border-radius:50%;background:var(--fg-3); }
.connection-dot.ready { background:var(--ok); }
.connection-dot.connecting { background:var(--warn);animation:pulse 1.2s ease-in-out infinite; }
.connection-dot.error { background:var(--err); }
@keyframes pulse { 50% { opacity:.3; } }
</style>
