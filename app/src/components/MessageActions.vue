<script setup>
import { tr } from "../lib/i18n.js";
import { computed, onBeforeUnmount, ref } from "vue";
import Icon from "./Icon.vue";
import { state, agentBusy, changingSession, navigationBusy } from "../lib/store.js";
import { coreDesktop } from "../lib/coreDesktop.js";

const props = defineProps({ text: String, images: Array, question: Boolean, branch: Boolean, edit: Boolean, retry: Boolean, real: Boolean, locked: Boolean });
defineEmits(["fork", "edit", "retry", "real"]);
// Core pauses a conversation's own writes while something else is going on in it; pi keeps its
// own rules. Either way the buttons stay where they are and only stop answering.
const writeLocked = computed(() => coreDesktop ? props.locked : agentBusy.value || !state.running || !!state.exited);
const actLocked = computed(() => coreDesktop ? props.locked : navigationBusy.value || !state.running || !!state.exited);
const feedback = ref("");
let timer;
onBeforeUnmount(() => clearTimeout(timer));

async function imageAsPng(image) {
  const img = new Image();
  img.src = `data:${image.mimeType};base64,${image.data}`;
  await img.decode();
  const canvas = document.createElement("canvas");
  canvas.width = img.naturalWidth;
  canvas.height = img.naturalHeight;
  canvas.getContext("2d").drawImage(img, 0, 0);
  return new Promise((resolve, reject) => canvas.toBlob(blob => blob ? resolve(blob) : reject(new Error()), "image/png"));
}
async function copy() {
  try {
    if (props.text) await navigator.clipboard.writeText(props.text);
    else await navigator.clipboard.write(props.images.map(im => new ClipboardItem({ "image/png": imageAsPng(im) })));
    feedback.value = tr('已复制');
  } catch { feedback.value = tr('复制失败'); }
  clearTimeout(timer);
  timer = setTimeout(() => { feedback.value = ""; }, 1800);
}
</script>

<template>
  <div class="message-actions">
    <button v-if="text || images?.length" type="button" :aria-label="question ? tr('复制问题') : tr('复制回答')" :title="question ? tr('复制问题') : tr('复制回答')" @click="copy">
      <Icon :name="feedback === tr('已复制') ? 'check' : 'copy'" :size="14" />
    </button>
    <button v-if="retry" type="button" class="labeled" :aria-label="tr('重试')" :title="tr('重新请求这一轮')"
      :inert="changingSession" :disabled="writeLocked" @click="$emit('retry')"><Icon name="refresh" :size="14" />{{ tr('重试') }}</button>
    <button v-if="edit" type="button" :aria-label="tr('编辑后重新发送')" :title="tr('编辑后重新发送（在分支会话中）')"
      :inert="changingSession" :disabled="writeLocked" @click="$emit('edit')"><Icon name="pencil" :size="14" /></button>
    <button v-if="branch" type="button" :aria-label="tr('从此回答新建分支')" :title="tr('从此回答新建分支')"
      :inert="changingSession" :disabled="writeLocked" @click="$emit('fork')"><Icon name="branch" :size="15" /></button>
    <button v-if="real" type="button" class="labeled real" :title="tr('准备冻手！准备冻手！')"
      :disabled="actLocked" @click="$emit('real')"><Icon name="bolt" :size="13" />{{ tr('动手') }}</button>
    <span role="status">{{ feedback }}</span>
  </div>
</template>

<style scoped>
.message-actions { display:flex; align-items:center; gap:2px; margin-top:4px; color:var(--fg-3); }
button { display:grid; place-items:center; width:25px; height:25px; border-radius:6px; }
button:not(:disabled):hover, button:focus-visible { background:var(--bg-hover); color:var(--fg); }
button:disabled { opacity:.45; }
button.labeled { display:flex; gap:4px; width:auto; padding:0 8px; font-size:12px; color:var(--fg-2); border:1px solid var(--line); }
/* 动手 (Act): on hover (or keyboard focus) a rainbow border runs around the button, with a soft glow. */
@property --real-a { syntax:"<angle>"; inherits:false; initial-value:0deg; }
button.real { --real-colors:#ff6b6b, #ffb347, #ffe066, #5fd38d, #4fb3ff, #8b7bff, #e46bff, #ff6b6b;
  position:relative; isolation:isolate; margin-left:4px; transition:border-color .2s, color .2s; }
button.real::before, button.real::after { content:""; position:absolute; inset:-1px; border-radius:inherit; pointer-events:none;
  background:conic-gradient(from var(--real-a), var(--real-colors)); opacity:0; transition:opacity .25s; }
button.real::before { padding:1.5px; -webkit-mask:linear-gradient(#000 0 0) content-box, linear-gradient(#000 0 0); -webkit-mask-composite:xor; mask-composite:exclude; }
button.real::after { z-index:-1; inset:1px; filter:blur(7px); }
button.real:not(:disabled):is(:hover, :focus-visible) { border-color:transparent; color:var(--fg); background:var(--bg-elev); }
button.real:not(:disabled):focus-visible { outline:none; } /* the running border is the focus mark */
button.real:not(:disabled):is(:hover, :focus-visible)::before { opacity:1; animation:real-spin 2.2s linear infinite; }
button.real:not(:disabled):is(:hover, :focus-visible)::after { opacity:.35; animation:real-spin 2.2s linear infinite; }
@keyframes real-spin { to { --real-a:360deg; } }
@media (prefers-reduced-motion: reduce) { button.real::before, button.real::after { animation:none !important; } }
span { font-size:11.5px; }
span:empty { display:none; }
</style>
