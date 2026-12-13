<script setup>
defineProps({
  items: { type: Array, default: () => [] },
  opening: Boolean,
  running: Boolean,
  hub: Boolean,
  hasCards: Boolean,
});

function kindLabel(kind) {
  return { user: "你", assistant: "Filo", reasoning: "思考", toolCall: "工具" }[kind] || "Filo";
}
</script>

<template>
  <div class="messages">
    <p v-if="opening && !items.length" class="empty-state">正在读取会话…</p>
    <div v-else-if="!items.length && !hasCards" class="empty-state">
      <span class="empty-mark" aria-hidden="true">f</span>
      <h2>{{ hub ? "派发一个项目需求" : "和 Filo 说点什么" }}</h2>
    </div>
    <article v-for="item in items" v-else :key="item.id" class="message" :class="item.kind">
      <div class="message-role">{{ kindLabel(item.kind) }}</div>
      <div class="message-text">{{ item.text }}</div>
    </article>
    <div v-if="running" class="thinking" role="status"><span aria-hidden="true" />正在回复</div>
    <slot />
  </div>
</template>

<style scoped>
.messages { width:100%;max-width:840px;min-height:100%;margin:0 auto;padding:24px 28px 32px; }
.empty-state { margin:0;padding-top:17vh;color:var(--fg-3);text-align:center;font-size:13px; }
.empty-mark { display:grid;place-items:center;width:38px;height:38px;margin:0 auto 14px;border-radius:12px;color:#fff;background:var(--brand);font:italic 700 25px/1 Georgia,serif; }
.empty-state h2 { margin:0 0 4px;color:var(--fg);font-size:20px;font-weight:550;letter-spacing:-.02em; }
.message { display:grid;grid-template-columns:64px minmax(0,1fr);gap:12px;padding:13px 0; }
.message + .message { border-top:1px solid var(--line); }
.message-role { padding-top:1px;color:var(--fg-3);font-size:12px;font-weight:550; }
.message.user .message-role { color:var(--fg-2); }
.message-text { min-width:0;color:var(--fg);font-size:14px;line-height:1.7;overflow-wrap:anywhere;white-space:pre-wrap;user-select:text;-webkit-user-select:text; }
.message.reasoning .message-text,.message.toolCall .message-text { color:var(--fg-2);font-size:13px; }
.thinking { display:flex;align-items:center;gap:8px;padding:12px 0 0 76px;color:var(--fg-3);font-size:12px; }
.thinking span { width:7px;height:7px;border-radius:50%;background:var(--accent);animation:pulse 1.2s ease-in-out infinite; }
@keyframes pulse { 50% { opacity:.3; } }
</style>
