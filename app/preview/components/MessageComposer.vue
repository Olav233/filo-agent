<script setup>
import { computed, nextTick, ref, watch } from "vue";

const props = defineProps({
  modelValue: { type: String, default: "" },
  role: { type: String, default: "" },
  connected: Boolean,
  connecting: Boolean,
  running: Boolean,
  opening: Boolean,
  sending: Boolean,
  stopping: Boolean,
  canSend: Boolean,
  local: Boolean,
  configurationMessage: { type: String, default: "" },
  error: { type: String, default: "" },
});
const emit = defineEmits(["update:modelValue", "send", "stop", "settings"]);
const composer = ref(null);
const readOnly = computed(() => props.role === "lead" || props.role === "worker");
const unavailable = computed(() => !props.connected || props.connecting);
const placeholder = computed(() => props.role === "hub" ? "描述要派发的项目需求" : "给 Filo 发消息");

function resize() {
  const element = composer.value;
  if (!element) return;
  element.style.height = "auto";
  element.style.height = `${Math.min(element.scrollHeight, 180)}px`;
}
function keydown(event) {
  if (event.isComposing || event.keyCode === 229) return;
  if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
    event.preventDefault();
    emit("send");
  }
}
watch(() => props.modelValue, () => nextTick(resize));
defineExpose({ focus: () => composer.value?.focus() });
</script>

<template>
  <footer class="composer-area">
    <div class="composer-width">
      <div v-if="error" class="error" role="alert">{{ error }}</div>
      <div v-if="readOnly" class="read-only" role="status">
        {{ role === "lead" ? "项目主控仅供查看" : "执行线程仅供查看" }}
      </div>
      <template v-else>
        <div v-if="role === 'hub' && configurationMessage" class="configuration" role="status">
          <span>{{ configurationMessage }}</span>
          <button type="button" @click="emit('settings')">前往设置</button>
        </div>
        <div class="composer-box" :class="{ disabled: unavailable || configurationMessage }">
          <textarea
            ref="composer"
            :value="modelValue"
            rows="1"
            aria-label="消息"
            :placeholder="placeholder"
            :disabled="unavailable || (role === 'hub' && !!configurationMessage)"
            @input="emit('update:modelValue', $event.target.value)"
            @keydown="keydown"
          />
          <div class="composer-actions">
            <span class="shortcut">⌘ Enter 发送</span>
            <span class="action-space" />
            <button type="button" class="stop-button" :disabled="!running || stopping || !connected" @click="emit('stop')">
              {{ stopping ? "停止中" : "停止" }}
            </button>
            <button type="button" class="send-button" :disabled="!canSend" @click="emit('send')">
              {{ sending ? "发送中" : "发送" }}
            </button>
          </div>
        </div>
        <div class="composer-status">
          <span v-if="!role">本地回声</span>
          <span v-else-if="role === 'hub' && !configurationMessage">项目需求将在确认后派发</span>
          <span v-if="opening">正在同步会话</span>
        </div>
      </template>
    </div>
  </footer>
</template>

<style scoped>
.composer-area { padding:0 0 10px; }
.composer-width { width:100%;max-width:840px;margin:0 auto;padding:0 24px; }
.composer-box { overflow:hidden;border:1px solid var(--line-strong);border-radius:16px;background:var(--bg-elev);box-shadow:var(--shadow); }
.composer-box:focus-within { border-color:var(--focus-ring); }
.composer-box.disabled { opacity:.65; }
textarea { display:block;width:100%;min-height:56px;max-height:180px;padding:12px 14px 4px;resize:none;border:0;outline:0;background:transparent;line-height:1.55;user-select:text;-webkit-user-select:text; }
textarea::placeholder { color:var(--fg-3); }
.composer-actions { display:flex;align-items:center;gap:7px;padding:3px 8px 8px 13px; }
.shortcut { color:var(--fg-3);font-size:11px; }
.action-space { flex:1; }
.send-button,.stop-button { min-width:52px;height:30px;padding:0 12px;border-radius:8px;font-size:12.5px;font-weight:550; }
.send-button { color:var(--bg);background:var(--fg); }
.stop-button { border:1px solid var(--line);color:var(--fg-2);background:var(--bg-soft); }
.send-button:disabled,.stop-button:disabled { opacity:.4; }
.composer-status { display:flex;justify-content:space-between;gap:12px;min-height:20px;padding:5px 5px 0;color:var(--fg-3);font-size:11px; }
.error { margin:0 2px 7px;color:var(--err);font-size:12px;overflow-wrap:anywhere;user-select:text;-webkit-user-select:text; }
.configuration { display:flex;align-items:center;gap:12px;margin:0 2px 8px;padding:8px 11px;border:1px solid var(--line);border-radius:9px;background:var(--bg-soft);color:var(--fg-2);font-size:12px; }
.configuration span { flex:1;min-width:0; }
.configuration button { flex:none;color:var(--accent);font-weight:550; }
.read-only { padding:10px 12px;border:1px solid var(--line);border-radius:10px;background:var(--bg-soft);color:var(--fg-2);font-size:12.5px;text-align:center; }
</style>
