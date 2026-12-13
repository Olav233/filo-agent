<script setup>
import { tr } from "../lib/i18n.js";
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import { answerDialog } from "../lib/store.js";
import { core, coreAnswerQuestion } from "../lib/coreDesktop.js";

defineEmits(["defer"]);
const props = defineProps({ req: Object });
const value = ref(props.req.method === "editor" ? props.req.prefill || "" : "");
const dialog = ref(null);
const input = ref(null);
const busy = ref(false);
const error = ref("");
const schemaMarker = "\n\nEnter a JSON object matching this schema:\n";
const jsonForm = computed(() => props.req.coreRequest && props.req.method === "editor" &&
  props.req.message?.includes(schemaMarker));
const message = computed(() => jsonForm.value
  ? props.req.message.replace(schemaMarker, "\n\n" + tr('请按以下格式输入 JSON 对象') + "\n")
  : props.req.message);

onMounted(() => {
  dialog.value.showModal();
  if (props.req.coreRequest && ["confirm", "select"].includes(props.req.method)) dialog.value.focus();
  else input.value?.focus();
});
onBeforeUnmount(() => dialog.value?.close());

async function answer(fields) {
  const entry = props.req.coreRequest;
  if (!entry) return answerDialog(props.req, fields);
  if (busy.value || !core.requests.includes(entry)) return;
  busy.value = true;
  error.value = "";
  try {
    await coreAnswerQuestion(entry, fields);
  } catch {
    error.value = tr('回复发送失败，请重试');
  } finally {
    busy.value = false;
  }
}
const cancel = () => answer({ cancelled: true });
const confirm = yes => answer(props.req.coreRequest ? { value: yes } : { confirmed: yes });
function submit() {
  if (jsonForm.value) {
    let parsed;
    try { parsed = JSON.parse(value.value); } catch { parsed = null; }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      error.value = tr('请输入有效的 JSON 对象');
      return;
    }
  }
  answer({ value: value.value });
}
function onKey(e) {
  if (e.isComposing || e.keyCode === 229) return;
  if (e.key === "Escape") {
    e.preventDefault();
    cancel();
  } else if (e.key === "Enter" && e.target === input.value &&
    (props.req.method === "input" || (props.req.method === "editor" && (e.metaKey || e.ctrlKey)))) {
    e.preventDefault();
    submit();
  }
}
</script>

<template>
  <dialog ref="dialog" class="dlg" aria-labelledby="input-title" @keydown.stop="onKey" @cancel.prevent="cancel">
    <h3 id="input-title">{{ req.title }}</h3>
    <p v-if="req.source" class="source">{{ req.source }}</p>
    <p v-if="message" class="msg selectable">{{ message }}</p>

    <div v-if="req.method === 'select'" class="opts">
      <button v-for="(o, i) in req.options" :key="i" class="opt" type="button" :disabled="busy"
        :ref="i === 0 ? (el) => (input = el) : undefined" @click="answer({ value: o })">{{ o }}</button>
    </div>
    <input v-else-if="req.method === 'input'" ref="input" v-model="value" class="field" :readonly="busy"
      :placeholder="req.placeholder" aria-labelledby="input-title" @input="error = ''" />
    <textarea v-else-if="req.method === 'editor'" ref="input" v-model="value" class="field area" :readonly="busy"
      :placeholder="req.placeholder" aria-labelledby="input-title" @input="error = ''" />

    <p v-if="error" role="alert">{{ error }}</p>
    <div class="foot">
      <template v-if="req.method === 'confirm'">
        <button class="later" type="button" :disabled="busy" @click="$emit('defer')">{{ tr('稍后处理') }}</button>
        <button v-if="req.coreRequest" class="btn" type="button" :disabled="busy" @click="cancel">{{ tr('取消') }}</button>
        <button class="btn negative" type="button" :disabled="busy" @click="confirm(false)">{{ req.coreRequest ? tr('否') : tr('取消') }}</button>
        <button ref="input" class="btn primary" type="button" :disabled="busy" @click="confirm(true)">{{ req.coreRequest ? tr('是') : tr('确定') }}</button>
      </template>
      <template v-else>
        <button class="btn" type="button" :disabled="busy" @click="cancel">{{ tr('取消') }}</button>
        <button v-if="req.method !== 'select'" class="btn primary" type="button" :disabled="busy" @click="submit">{{ tr('确定') }}</button>
      </template>
    </div>
  </dialog>
</template>

<style scoped>
.dlg::backdrop { background: rgba(0, 0, 0, 0.28); }
.source { margin: 0 0 8px; color: var(--fg-2); font-size: 12px; }
[role=alert] { color: var(--err); margin: 8px 0 0; }
.dlg {
  margin: auto;
  color: var(--fg);
  overflow-wrap: anywhere;
  width: min(460px, calc(100vw - 32px));
  max-height: 80vh;
  overflow: auto;
  padding: 18px;
  border-radius: 14px;
  background: var(--bg-elev);
  box-shadow: var(--shadow);
  border: 1px solid var(--line);
  outline: none;
}
h3 {
  margin: 0 0 8px;
  font-size: 15px;
}
.msg {
  margin: 0 0 12px;
  color: var(--fg-2);
  white-space: pre-wrap;
}
.opts {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.opt {
  text-align: left;
  padding: 8px 12px;
  border-radius: 8px;
  border: 1px solid var(--line);
}
.opt:hover,
.opt:focus-visible {
  background: var(--bg-active);
  outline: none;
}
.later { margin-right: auto; font-size: 12px; color: var(--fg-2); }
.area {
  height: 220px;
  padding: 8px 10px;
  resize: vertical;
  font: 12.5px/1.5 var(--mono);
  user-select: text;
  -webkit-user-select: text;
}
.foot {
  display: flex;
  justify-content: flex-end;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 14px;
}
</style>
