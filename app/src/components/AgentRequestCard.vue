<script setup>
import { browserHeading } from "../lib/browserHeading.js";
import { grantLabel, tr } from "../lib/i18n.js";
// A dialog from a background agent (project lead or worker): an approval, a
// question for the user, or another extension prompt. Shown in every view.
import { computed, nextTick, onMounted, ref } from "vue";
import Icon from "./Icon.vue";
import { dispatch, answerRequest } from "../lib/dispatch.js";
import { core, coreAnswerQuestion, coreDesktop, coreLeadQuestions, coreToast } from "../lib/coreDesktop.js";

const props = defineProps({ request: Object });
const r = computed(() => props.request);
const reply = ref(r.value.prefill || "");
const first = ref(null);
const busy = ref(false);
onMounted(() => nextTick(() => first.value?.focus()));
// Core keeps the card until it reports the request removed, so it stays locked from the first
// answer until then; a failure unlocks it with the typed answer still in place.
const coreRequest = computed(() => r.value.coreRequest || null);
const locked = computed(() => busy.value || (coreDesktop && core.pendingQuestionAnswers.has(String(coreRequest.value?.id))));
const moreCount = computed(() => coreDesktop ? coreLeadQuestions.value.length : dispatch.requests.length);

const isCommand = computed(() => ["bash", "powershell"].includes(r.value.tool));
const isFile = computed(() => r.value.toolKind === "files");
const heading = computed(() => {
  if (r.value.browser) return browserHeading(r.value.browser);
  if (r.value.toolKind === "desktop") return tr('想要使用电脑操作');
  if (r.value.kind === "ask") return r.value.question;
  if (r.value.kind === "dialog") return r.value.title || tr('需要确认');
  if (r.value.scope === "unresolved") return tr('无法确认修改范围，需要批准此操作');
  if (r.value.scope === "root") return tr('想要删除或移动项目目录');
  if (r.value.scope === "outside") return isCommand.value ? tr('想要在本项目以外执行修改') : tr('想要修改本项目以外的文件');
  return isCommand.value ? tr('想要执行命令') : isFile.value ? (r.value.tool === "write" ? tr('想要写入文件') : tr('想要修改文件')) : tr('想要使用工具 {0}', r.value.tool);
});
const always = computed(() => r.value.scope ? grantLabel(r.value.options[1]) : isCommand.value ? tr('本会话内命令都允许') : isFile.value ? tr('本会话内改文件都允许') : tr('本会话内都允许'));
const hasAlways = computed(() => r.value.kind === "approval" && r.value.options.length > 2);
const targets = computed(() => r.value.scope && r.value.scope !== "unresolved" && (r.value.scope === "root" || isCommand.value) ? r.value.targets || [] : []);
const icon = computed(() => r.value.kind === "ask" ? "chat" : isCommand.value ? "terminal" : isFile.value ? "pencil" : "tool");
const textEntry = computed(() => r.value.kind === "ask" || (r.value.kind === "dialog" && ["input", "editor"].includes(r.value.method)));

const answer = fields => answerRequest(props.request, fields);
// Core's lead question takes the option or the written text as the note of one answer; not
// answering is a skip.
async function answerCore(fields) {
  if (locked.value) return;
  busy.value = true;
  try {
    await coreAnswerQuestion(coreRequest.value, fields.cancelled ? { action: "skip" } : { action: "answer", note: fields.value });
  } catch (error) {
    coreToast(error?.message || String(error), "error");
    busy.value = false;
  }
}
const send = fields => (coreDesktop ? answerCore(fields) : answer(fields));
const submitText = () => { if (reply.value.trim()) send({ value: reply.value.trim() }); };
</script>

<template>
  <div class="agent-card" :class="{ danger: request.scope === 'root' }" role="alertdialog" :aria-label="`${request.source}：${heading}`">
    <div class="head">
      <span class="icon" aria-hidden="true"><Icon :name="icon" :size="14"/></span>
      <span class="source">{{ request.source }}</span>
      <span v-if="moreCount > 1" class="more">{{ tr('还有 {0} 项', moreCount - 1) }}</span>
    </div>
    <p class="question selectable">{{ heading }}</p>
    <p v-if="request.kind === 'dialog' && request.message" class="message selectable">{{ request.message }}</p>
    <pre v-if="r.browser?.text" class="detail selectable">{{ r.browser.text }}</pre>
    <pre v-if="request.kind === 'approval' && request.command" class="detail selectable">{{ request.command }}</pre>
    <div v-else-if="request.kind === 'approval' && request.path" class="detail path selectable">{{ request.path }}<span v-if="request.edits > 1">{{ request.edits }} {{ tr('处修改') }}</span></div>
    <ul v-if="targets.length" class="targets selectable" :aria-label="request.scope === 'root' ? tr('项目目录') : tr('本项目以外')">
      <li v-for="t in targets" :key="t">{{ t }}</li>
    </ul>

    <div v-if="request.kind === 'ask' && request.options.length" class="choices">
      <button v-for="(o, i) in request.options" :key="o" :ref="el => { if (i === 0) first = el; }" class="btn" type="button" :disabled="locked" @click="send({ value: o })">{{ o }}</button>
    </div>
    <form v-if="textEntry" class="reply" @submit.prevent="submitText">
      <textarea v-if="request.method === 'editor'" v-model="reply" rows="4" :aria-label="tr('回答')" />
      <input v-else :ref="el => { if (!request.options?.length) first = el; }" v-model="reply" :maxlength="coreDesktop ? 500 : undefined" :placeholder="request.kind === 'ask' ? tr('输入回答') : request.placeholder || ''" :aria-label="tr('回答')" :disabled="locked" />
      <button class="btn primary" type="submit" :disabled="!reply.trim() || locked">{{ tr('回答') }}</button>
    </form>

    <div class="actions">
      <template v-if="request.kind === 'approval'">
        <button class="btn quiet" type="button" @click="answer({ value: request.options.at(-1) })">{{ tr('拒绝') }}</button>
        <span class="grow"/>
        <button v-if="hasAlways" class="btn" type="button" @click="answer({ value: request.options[1] })">{{ always }}</button>
        <button ref="first" class="btn primary" type="button" @click="answer({ value: request.options[0] })">{{ tr('允许') }}</button>
      </template>
      <template v-else-if="request.kind === 'dialog' && request.method === 'confirm'">
        <button class="btn quiet" type="button" @click="answer({ confirmed: false })">{{ tr('取消') }}</button>
        <span class="grow"/>
        <button ref="first" class="btn primary" type="button" @click="answer({ confirmed: true })">{{ tr('确认') }}</button>
      </template>
      <template v-else-if="request.kind === 'dialog' && request.method === 'select'">
        <button class="btn quiet" type="button" @click="answer({ cancelled: true })">{{ tr('取消') }}</button>
        <span class="grow"/>
        <button v-for="(o, i) in request.options" :key="o" :ref="el => { if (i === 0) first = el; }" class="btn" type="button" @click="answer({ value: o })">{{ o }}</button>
      </template>
      <button v-else class="btn quiet" type="button" :disabled="locked" @click="send({ cancelled: true })">{{ request.kind === 'ask' ? tr('不回答') : tr('取消') }}</button>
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
.message { margin:4px 0 0;font-size:12.5px;color:var(--fg-2);white-space:pre-wrap; }
.detail { margin:10px 0 0;padding:8px 10px;border-radius:9px;background:var(--code-bg);font:12.5px/1.5 var(--mono);white-space:pre-wrap;word-break:break-all;max-height:160px;overflow:auto; }
.path span { margin-left:10px;color:var(--fg-3);font-family:var(--sans);font-size:12px; }
.targets { margin:8px 0 0;padding:0;list-style:none;font:12.5px/1.6 var(--mono);color:var(--fg-2);word-break:break-all; }
.targets li::before { content:"→ ";color:var(--fg-3); }
.danger { border-color:color-mix(in srgb, var(--err) 50%, var(--line)); }
.danger .icon { background:color-mix(in srgb, var(--err) 14%, transparent);color:var(--err); }
.choices { display:flex;flex-wrap:wrap;gap:6px;margin-top:10px; }
.reply { display:flex;gap:8px;margin-top:10px;align-items:flex-start; }
.reply input, .reply textarea { flex:1;min-width:0;padding:6px 9px;border:1px solid var(--line);border-radius:8px;background:var(--bg);color:var(--fg);font:inherit;font-size:13px;user-select:text; }
.reply input:focus, .reply textarea:focus { outline:0;border-color:var(--focus-line); }
.actions { display:flex;align-items:center;gap:8px;margin-top:12px; }
.grow { flex:1; }
.btn { font-size:12.5px; }
.btn.quiet:hover { color:var(--err); }
</style>
