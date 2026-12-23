<script setup>
import { tr } from "../lib/i18n.js";
// A question the hub (中控) asks when a request is unclear (hub.js, ask_user): one choice (radio)
// or several (checkboxes). Recommended options start selected, so the likely answer is one key away.
// The last choice, 「其他」, takes a written answer; 跳过 lets the hub go on with its best reading.
import { computed, nextTick, onMounted, ref } from "vue";
import { state, answerHubCard } from "../lib/store.js";
import { windows } from "../lib/platform.js";
import { core, coreActiveDraftRequests, coreAnswerQuestion, coreDesktop, coreHubSource } from "../lib/coreDesktop.js";

const props = defineProps({ card: Object });
const options = computed(() => props.card.options || []);
const multiple = computed(() => props.card.multiple === true);
const OTHER = options.value.length; // index of 「其他」
const first = options.value.findIndex(o => o.recommended);
const chosen = ref(new Set(multiple.value ? options.value.flatMap((o, i) => o.recommended ? [i] : []) : [first >= 0 ? first : 0]));
const note = ref("");
const busy = ref(false);
const error = ref("");
const root = ref(null);
const otherOn = computed(() => chosen.value.has(OTHER));
const labels = () => [...chosen.value].filter(i => i !== OTHER).sort((a, b) => a - b).map(i => options.value[i].label);
// Core keeps the card on screen until it reports the request removed, so it stays locked from the
// first answer until then; a failure unlocks it with the choice and the written note untouched.
const coreRequest = computed(() => props.card.coreRequest || null);
const locked = computed(() => busy.value || (coreDesktop && core.pendingQuestionAnswers.has(String(coreRequest.value?.id))));
const moreCount = computed(() => coreDesktop ? coreActiveDraftRequests.value.length : state.hubCards.length);
// With checkboxes an empty 「其他」 is just left out; on its own it needs text.
const canSubmit = computed(() => !locked.value && (labels().length > 0 || (otherOn.value && !!note.value.trim())));

const boxes = () => [...(root.value?.querySelectorAll(".choice > input") || [])];
const source = computed(() => coreDesktop ? coreHubSource(coreRequest.value) : "");
onMounted(() => nextTick(() => {
  if (!source.value) (boxes().find(b => b.checked) || boxes()[0])?.focus();
}));

async function choose(i, on = true) {
  const next = new Set(multiple.value ? chosen.value : []);
  if (on) next.add(i); else next.delete(i);
  chosen.value = next;
  if (i === OTHER && on) { await nextTick(); root.value?.querySelector("input.note")?.focus(); }
}

async function act(reply) {
  if (locked.value) return;
  busy.value = true;
  error.value = "";
  try {
    if (coreDesktop) await coreAnswerQuestion(coreRequest.value, reply);
    else await answerHubCard(props.card, reply);
  }
  catch (e) { error.value = e?.message || String(e); busy.value = false; }
}
function submit() {
  if (!canSubmit.value) return;
  const picked = labels(), text = otherOn.value ? note.value.trim() : "";
  act({ action: "answer", ...(multiple.value ? { choices: picked } : picked.length ? { choice: picked[0] } : {}), ...(text ? { note: text } : {}) });
}
const skip = () => act({ action: "skip" });

function onKey(e) {
  if (e.isComposing) return;
  const box = e.target.matches?.(".choice > input");
  if (e.key === "Enter" && (e.metaKey || e.ctrlKey || e.target.matches?.("input.note") || box)) {
    e.preventDefault();
    submit();
  } else if (box && /^[1-9]$/.test(e.key) && Number(e.key) - 1 <= OTHER) {
    // Number keys pick (or, with checkboxes, toggle) the option with that number.
    const i = Number(e.key) - 1;
    choose(i, multiple.value ? !chosen.value.has(i) : true);
    if (i !== OTHER) boxes()[i]?.focus();
  }
}
</script>

<template>
  <div ref="root" class="question" role="group" :aria-label="card.question" :aria-busy="locked" @keydown="onKey">
    <div class="status">
      <i aria-hidden="true"/>{{ tr('需要你的输入') }}
      <span v-if="source" class="hub-source" :title="source">{{ source }}</span>
      <span v-if="moreCount > 1" class="more">{{ tr('还有 {0} 张', moreCount - 1) }}</span>
    </div>
    <p class="ask selectable">{{ card.question }}</p>
    <div class="choices" :role="multiple ? 'group' : 'radiogroup'" :aria-label="card.question">
      <label v-for="(o, i) in [...options, { label: tr('其他') }]" :key="o.label" class="choice" :class="{ on: chosen.has(i) }">
        <input :type="multiple ? 'checkbox' : 'radio'" name="hub-question" :checked="chosen.has(i)" :disabled="locked" @change="choose(i, $event.target.checked)"/>
        <span class="text">
          <span class="label">{{ o.label }}<b v-if="o.recommended" class="pick">{{ tr('推荐') }}</b></span>
          <span v-if="o.description" class="desc">{{ o.description }}</span>
          <input v-if="i === OTHER && otherOn" v-model="note" class="note" maxlength="500" :aria-label="tr('其他')" :disabled="locked"/>
        </span>
      </label>
    </div>
    <p v-if="error" class="error" role="alert">{{ error }}</p>
    <div class="actions">
      <button class="btn" type="button" :disabled="locked" @click="skip">{{ tr('跳过') }}</button>
      <button class="btn primary" type="button" :disabled="!canSubmit" @click="submit">{{ tr('提交') }}<kbd>{{ windows ? 'Ctrl' : '⌘' }}</kbd><kbd>↵</kbd></button>
    </div>
  </div>
</template>

<style scoped>
.question { max-width:800px;margin:0 auto 8px;border:1px solid var(--line-strong);border-radius:16px;background:var(--bg-elev);box-shadow:var(--shadow);overflow:hidden; }
.status { display:flex;align-items:center;gap:7px;padding:12px 16px 0;color:var(--warn);font-size:12px;font-weight:550; }
.hub-source { min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:400;color:var(--fg-2); }
.status i { width:7px;height:7px;border-radius:50%;background:var(--warn);box-shadow:0 0 0 3px color-mix(in srgb, var(--warn) 22%, transparent); }
.more { margin-left:auto;color:var(--fg-3);font-weight:400; }
.ask { margin:6px 0 0;padding:0 16px 12px;font-size:14px;font-weight:550;line-height:1.5;color:var(--fg);border-bottom:1px solid var(--line); }
.choices { display:grid; }
.choice { display:flex;align-items:flex-start;gap:11px;padding:10px 16px;border-bottom:1px solid var(--line);cursor:pointer; }
.choice:last-child { border-bottom:0; }
.choice:hover { background:var(--bg-hover); }
/* Same marks as the app's other checkboxes (WorkspaceSettings .check). */
.choice > input { appearance:none;-webkit-appearance:none;position:relative;flex:none;width:16px;height:16px;margin:2px 0 0;border:1.5px solid var(--line-strong);background:var(--bg-elev); }
.choice > input:hover:not(:disabled) { border-color:color-mix(in srgb, var(--fg) 40%, transparent); }
.choice > input[type=radio] { border-radius:50%;transition:border-width .12s, border-color .12s; }
.choice > input[type=radio]:checked { border:5px solid var(--switch-on); }
.choice > input[type=checkbox] { border-radius:5px; }
.choice > input[type=checkbox]:checked { border-color:var(--switch-on);background:var(--switch-on); }
.choice > input[type=checkbox]:checked::after { content:"";position:absolute;left:4.5px;top:1.5px;width:4px;height:8px;border:solid var(--bg-elev);border-width:0 1.8px 1.8px 0;transform:rotate(45deg); }
.choice > input:focus-visible { outline:2px solid var(--focus-ring);outline-offset:2px; }
.text { display:grid;gap:2px;min-width:0;flex:1; }
.label { font-size:13.5px;color:var(--fg); }
.pick { margin-left:8px;padding:0 6px;border-radius:5px;background:var(--bg-soft);color:var(--fg-2);font:500 11px/17px var(--sans);vertical-align:1px; }
.desc { font-size:12.5px;line-height:1.5;color:var(--fg-2); }
.note { margin-top:5px;width:100%;padding:5px 8px;border:1px solid var(--line);border-radius:8px;background:var(--bg);color:var(--fg);font:inherit;font-size:13px;user-select:text; }
.note:focus { outline:0;border-color:var(--focus-line); }
.error { margin:8px 16px 0;color:var(--err);font-size:12px; }
.actions { display:flex;justify-content:flex-end;gap:8px;padding:10px 14px 12px;border-top:1px solid var(--line); }
.btn { font-size:12.5px; }
kbd { display:inline-grid;place-items:center;min-width:17px;height:17px;padding:0 3px;margin-left:2px;border:1px solid color-mix(in srgb, var(--bg) 35%, transparent);border-radius:4px;font:10.5px var(--sans);color:inherit;opacity:.85; }
kbd:first-of-type { margin-left:6px; }
@media (prefers-reduced-motion: reduce) { .choice > input[type=radio] { transition:none; } }
</style>
