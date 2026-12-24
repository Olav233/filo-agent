<script setup>
import { tr } from "../lib/i18n.js";
// A question from a project lead working in the background. Shown in every view.
import { computed, nextTick, onMounted, ref } from "vue";
import Icon from "./Icon.vue";
import { core, coreAnswerQuestion, coreLeadQuestions, coreToast } from "../lib/coreDesktop.js";

const props = defineProps({ request: Object });
const reply = ref("");
const first = ref(null);
const busy = ref(false);
onMounted(() => nextTick(() => first.value?.focus()));
// Core keeps the card until it reports the request removed, so it stays locked from the first
// answer until then; a failure unlocks it with the typed answer still in place.
const coreRequest = computed(() => props.request.coreRequest);
const locked = computed(() => busy.value || core.pendingQuestionAnswers.has(String(coreRequest.value.id)));
const moreCount = computed(() => coreLeadQuestions.value.length);

// Core takes the option or the written text as the note of one answer; not answering is a skip.
async function send(answer) {
  if (locked.value) return;
  busy.value = true;
  try {
    await coreAnswerQuestion(coreRequest.value, answer);
  } catch (error) {
    coreToast(error?.message || String(error), "error");
    busy.value = false;
  }
}
const answer = note => send({ action: "answer", note });
const submitText = () => { if (reply.value.trim()) answer(reply.value.trim()); };
</script>

<template>
  <div class="agent-card" role="alertdialog" :aria-label="`${request.source}：${request.question}`">
    <div class="head">
      <span class="icon" aria-hidden="true"><Icon name="chat" :size="14"/></span>
      <span class="source">{{ request.source }}</span>
      <span v-if="moreCount > 1" class="more">{{ tr('还有 {0} 项', moreCount - 1) }}</span>
    </div>
    <p class="question selectable">{{ request.question }}</p>
    <div v-if="request.options.length" class="choices">
      <button v-for="(o, i) in request.options" :key="o" :ref="el => { if (i === 0) first = el; }" class="btn" type="button" :disabled="locked" @click="answer(o)">{{ o }}</button>
    </div>
    <form class="reply" @submit.prevent="submitText">
      <input :ref="el => { if (!request.options.length) first = el; }" v-model="reply" :maxlength="500" :placeholder="tr('输入回答')" :aria-label="tr('回答')" :disabled="locked" />
      <button class="btn primary" type="submit" :disabled="!reply.trim() || locked">{{ tr('回答') }}</button>
    </form>
    <div class="actions">
      <button class="btn quiet" type="button" :disabled="locked" @click="send({ action: 'skip' })">{{ tr('不回答') }}</button>
    </div>
  </div>
</template>

<style scoped>
.agent-card { max-width:800px;margin:0 auto 8px;padding:12px 14px;border:1px solid color-mix(in srgb, var(--warn) 45%, var(--line));border-radius:16px;background:var(--bg-elev);box-shadow:var(--shadow); }
.head { display:flex;align-items:center;gap:8px;font-size:12.5px;color:var(--fg-2); }
.icon { display:grid;place-items:center;width:24px;height:24px;border-radius:7px;background:color-mix(in srgb, var(--warn) 16%, transparent);color:var(--warn); }
.source { font-weight:550;color:var(--fg-2); }
.more { margin-left:auto;font-size:12px;color:var(--fg-3); }
.question { margin:8px 0 0;font-size:13.5px;font-weight:600;line-height:1.5; }
.choices { display:flex;flex-wrap:wrap;gap:6px;margin-top:10px; }
.reply { display:flex;gap:8px;margin-top:10px;align-items:flex-start; }
.reply input { flex:1;min-width:0;padding:6px 9px;border:1px solid var(--line);border-radius:8px;background:var(--bg);color:var(--fg);font:inherit;font-size:13px;user-select:text; }
.reply input:focus { outline:0;border-color:var(--focus-line); }
.actions { display:flex;align-items:center;gap:8px;margin-top:12px; }
.btn { font-size:12.5px; }
.btn.quiet:hover { color:var(--err); }
</style>
