<script setup>
import { computed, onBeforeUnmount, onMounted, reactive, ref } from "vue";
import { invoke } from "@tauri-apps/api/core";

const props = defineProps({
  settings: { type: Object, required: true },
  loading: Boolean,
  loadError: { type: String, default: "" },
});
const emit = defineEmits(["close", "updated", "retry"]);

const formats = [
  ["openai-completions", "OpenAI Chat Completions"],
  ["openai-responses", "OpenAI Responses"],
  ["anthropic-messages", "Anthropic Messages"],
];
const blankProvider = () => ({
  baseUrl: "",
  api: "openai-completions",
  hubModel: "",
  leadModel: "",
  workerModel: "",
  contextWindow: 128000,
  maxTokens: 8192,
  hasKey: false,
});
const form = reactive(blankProvider());
const apiKey = ref("");
const busy = ref("");
const errorText = ref("");
const saved = ref(false);
const baseUrlInput = ref(null);

function applyProvider(provider) {
  Object.assign(form, blankProvider(), provider ? {
    baseUrl: provider.baseUrl || "",
    api: provider.api || "openai-completions",
    hubModel: provider.hubModel || "",
    leadModel: provider.leadModel || "",
    workerModel: provider.workerModel || "",
    contextWindow: provider.contextWindow,
    maxTokens: provider.maxTokens,
    hasKey: Boolean(provider.hasKey),
  } : {});
  apiKey.value = "";
}
applyProvider(props.settings.provider);

const disabled = computed(() => Boolean(busy.value) || props.loading);
const readiness = computed(() => props.settings.dispatchReady
  ? "模型与项目已就绪"
  : props.settings.configurationIssue || "完成模型配置并登记项目后可新建中控");

function messageError(error) {
  return error?.message || String(error);
}
function validate() {
  if (!form.baseUrl.trim() || !form.hubModel.trim() || !form.leadModel.trim() || !form.workerModel.trim()) {
    return "请填写 API 地址和三个角色的模型 ID。";
  }
  if (!Number.isInteger(form.contextWindow) || form.contextWindow < 1000 || form.contextWindow > 10000000) {
    return "上下文窗口需为 1000 至 10000000 的整数。";
  }
  if (!Number.isInteger(form.maxTokens) || form.maxTokens < 1 || form.maxTokens > 1000000 || form.maxTokens >= form.contextWindow) {
    return "最大输出需为 1 至 1000000 的整数，且小于上下文窗口。";
  }
  return "";
}
async function save() {
  if (disabled.value) return;
  errorText.value = validate();
  saved.value = false;
  if (errorText.value) return;
  busy.value = "save";
  const config = {
    baseUrl: form.baseUrl.trim(),
    api: form.api,
    hubModel: form.hubModel.trim(),
    leadModel: form.leadModel.trim(),
    workerModel: form.workerModel.trim(),
    contextWindow: form.contextWindow,
    maxTokens: form.maxTokens,
  };
  const key = apiKey.value;
  if (key) config.apiKey = key;
  try {
    const result = await invoke("preview_provider_save", { config });
    apiKey.value = "";
    applyProvider(result.provider);
    saved.value = true;
    emit("updated", result);
  } catch (error) {
    errorText.value = messageError(error);
  } finally {
    busy.value = "";
  }
}
async function addProject() {
  if (disabled.value) return;
  busy.value = "add";
  errorText.value = "";
  saved.value = false;
  try {
    emit("updated", await invoke("preview_project_add"));
  } catch (error) {
    errorText.value = messageError(error);
  } finally {
    busy.value = "";
  }
}
async function removeProject(id) {
  if (disabled.value) return;
  busy.value = `remove:${id}`;
  errorText.value = "";
  saved.value = false;
  try {
    emit("updated", await invoke("preview_project_remove", { id }));
  } catch (error) {
    errorText.value = messageError(error);
  } finally {
    busy.value = "";
  }
}
function keydown(event) {
  if (event.key === "Escape") emit("close");
}
onMounted(() => {
  window.addEventListener("keydown", keydown);
  baseUrlInput.value?.focus();
});
onBeforeUnmount(() => window.removeEventListener("keydown", keydown));
</script>

<template>
  <Teleport to="body">
    <div class="settings-backdrop" @mousedown.self="emit('close')">
      <section class="settings-dialog" role="dialog" aria-modal="true" aria-labelledby="settings-title">
        <header class="settings-header">
          <h2 id="settings-title">设置</h2>
          <button type="button" class="close-button" aria-label="关闭设置" @click="emit('close')">关闭</button>
        </header>

        <div class="settings-scroll">
          <p v-if="loading" class="settings-state" role="status">正在读取设置…</p>
          <div v-else-if="loadError" class="settings-state error" role="alert">
            <span>{{ loadError }}</span><button type="button" @click="emit('retry')">重试</button>
          </div>
          <template v-else>
            <div class="readiness" :class="{ ready: settings.dispatchReady }" role="status">{{ readiness }}</div>
            <form class="provider-form" aria-label="模型供应商" @submit.prevent="save">
              <fieldset :disabled="disabled">
                <div class="section-heading"><h3>模型供应商</h3><span v-if="form.hasKey">已保存凭证</span></div>
                <div class="fields">
                  <label>协议
                    <select v-model="form.api" aria-label="协议">
                      <option v-for="[value, label] in formats" :key="value" :value="value">{{ label }}</option>
                    </select>
                  </label>
                  <label class="wide">API 地址
                    <input ref="baseUrlInput" v-model="form.baseUrl" type="url" required autocomplete="off" spellcheck="false" placeholder="https://api.example.com/v1" />
                  </label>
                  <label class="wide">API Key
                    <input v-model="apiKey" type="password" autocomplete="new-password" spellcheck="false" :placeholder="form.hasKey ? '留空沿用当前凭证' : '可选'" />
                  </label>
                  <label>中控模型<input v-model="form.hubModel" required autocomplete="off" spellcheck="false" /></label>
                  <label>项目主控模型<input v-model="form.leadModel" required autocomplete="off" spellcheck="false" /></label>
                  <label>执行模型<input v-model="form.workerModel" required autocomplete="off" spellcheck="false" /></label>
                  <label>上下文窗口<input v-model.number="form.contextWindow" type="number" min="1000" max="10000000" step="1" required /></label>
                  <label>最大输出<input v-model.number="form.maxTokens" type="number" min="1" max="1000000" step="1" required /></label>
                </div>
                <div class="form-footer">
                  <span v-if="saved" class="saved" role="status">模型配置已保存</span>
                  <button type="submit" class="primary-button" :disabled="disabled">{{ busy === 'save' ? "保存中…" : "保存模型配置" }}</button>
                </div>
              </fieldset>
            </form>

            <section class="projects" aria-labelledby="projects-title">
              <div class="section-heading">
                <h3 id="projects-title">项目</h3>
                <button type="button" :disabled="disabled" @click="addProject">{{ busy === 'add' ? "正在选择…" : "添加项目" }}</button>
              </div>
              <ul v-if="settings.projects.length" class="project-list">
                <li v-for="project in settings.projects" :key="project.id">
                  <div class="project-info"><strong>{{ project.name }}</strong><span :title="project.cwd">{{ project.cwd }}</span></div>
                  <button type="button" :disabled="disabled" :aria-label="`取消登记 ${project.name}`" @click="removeProject(project.id)">
                    {{ busy === `remove:${project.id}` ? "取消中…" : "取消登记" }}
                  </button>
                </li>
              </ul>
              <p v-else class="project-empty">尚未登记项目</p>
            </section>
          </template>
          <p v-if="errorText" class="error operation-error" role="alert">{{ errorText }}</p>
        </div>
      </section>
    </div>
  </Teleport>
</template>

<style scoped>
.settings-backdrop { position:fixed;z-index:20;inset:0;display:grid;place-items:center;padding:24px;background:rgba(0,0,0,.28); }
.settings-dialog { display:grid;grid-template-rows:auto minmax(0,1fr);width:min(640px,100%);max-height:min(760px,100%);overflow:hidden;border:1px solid var(--line-strong);border-radius:16px;background:var(--bg);box-shadow:0 20px 70px rgba(0,0,0,.22); }
.settings-header { display:flex;align-items:center;justify-content:space-between;padding:15px 20px;border-bottom:1px solid var(--line); }
h2,h3 { margin:0;font-weight:600; } h2 { font-size:15px; } h3 { font-size:13px; }
.close-button,.section-heading button { padding:4px 8px;border-radius:6px;color:var(--fg-2);font-size:12px; }
.close-button:hover,.section-heading button:hover { background:var(--bg-hover);color:var(--fg); }
.settings-scroll { overflow-y:auto;padding:18px 20px 22px; }
.settings-state { display:flex;align-items:center;justify-content:space-between;gap:12px;margin:0;color:var(--fg-2);font-size:13px; }
.settings-state button { color:var(--accent); }
.readiness { margin-bottom:18px;padding:8px 11px;border-radius:8px;background:var(--bg-soft);color:var(--fg-2);font-size:12px; }
.readiness.ready { color:var(--ok); }
fieldset { min-width:0;margin:0;padding:0;border:0; }
.section-heading { display:flex;align-items:center;justify-content:space-between;gap:10px;margin-bottom:11px; }
.section-heading > span { color:var(--fg-3);font-size:11px; }
.fields { display:grid;grid-template-columns:1fr 1fr;gap:12px; }
.fields label { display:grid;align-content:start;gap:5px;min-width:0;color:var(--fg-2);font-size:12px; }
.fields label.wide { grid-column:1 / -1; }
input,select { width:100%;min-width:0;height:34px;padding:5px 9px;border:1px solid var(--line-strong);border-radius:7px;outline:0;color:var(--fg);background:var(--bg-elev);font:inherit;font-size:12.5px; }
input:focus,select:focus { border-color:var(--focus-ring); }
.form-footer { display:flex;align-items:center;justify-content:flex-end;gap:12px;margin-top:14px; }
.primary-button { padding:6px 12px;border-radius:7px;color:var(--bg);background:var(--fg);font-size:12.5px;font-weight:550; }
.primary-button:disabled,button:disabled { opacity:.45; }
.saved { color:var(--ok);font-size:12px; }
.projects { margin-top:22px;padding-top:18px;border-top:1px solid var(--line); }
.project-list { display:grid;gap:7px;margin:0;padding:0;list-style:none; }
.project-list li { display:flex;align-items:center;gap:12px;padding:9px 11px;border:1px solid var(--line);border-radius:9px;background:var(--bg-elev); }
.project-info { display:grid;gap:1px;flex:1;min-width:0; }
.project-info strong { overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12.5px;font-weight:550; }
.project-info span { overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--fg-3);font-size:11px;direction:rtl;text-align:left;user-select:text; }
.project-list button { flex:none;color:var(--fg-2);font-size:12px; }
.project-list button:hover { color:var(--err); }
.project-empty { margin:0;color:var(--fg-3);font-size:12px; }
.error { color:var(--err); }
.operation-error { margin:14px 0 0;font-size:12px;overflow-wrap:anywhere; }
@media (max-width:520px) { .settings-backdrop { padding:10px; }.fields { grid-template-columns:1fr; }.fields label.wide { grid-column:auto; } }
</style>
