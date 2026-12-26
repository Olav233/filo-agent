<script setup>
// inline: the line that opens the list sits among the other facts of a task card.
import { tr, unit } from "../lib/i18n.js";
import { computed, ref } from "vue";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import Icon from "./Icon.vue";
import { core, coreToast } from "../lib/coreDesktop.js";
import { openFile } from "../lib/preview.js";

const props = defineProps({ files: { type: Array, required: true }, cwd: String, collapsed: Boolean, inline: Boolean });
const open = ref(!props.collapsed && props.files.length <= 3);
const totals = computed(() => props.files.some(f => f.add == null || f.del == null) ? null : props.files.reduce((t, f) => ({ add: t.add + f.add, del: t.del + f.del }), { add: 0, del: 0 }));
const home = () => core.settings.homeDir || "";
const short = path => {
  const winPath = /^(?:[a-z]:[/\\]|\\\\)/i.test(path);
  if (winPath) path = path.replaceAll("\\", "/");
  const dir = props.cwd;
  const base = winPath ? dir?.replaceAll('\\', '/') : dir;
  if (base && path.startsWith(base + "/")) return path.slice(base.length + 1);
  const user = home().replaceAll("\\", "/");
  if (user && path.startsWith(user + "/")) return "~" + path.slice(user.length);
  return path;
};
const split = path => { const p = short(path); const i = p.lastIndexOf("/"); return { dir: i >= 0 ? p.slice(0, i + 1) : "", name: p.slice(i + 1) }; };
async function run(fn, path) {
  try { await fn(path); } catch (e) { coreToast(tr('无法打开：{0}', e?.message || e), "error"); }
}
</script>

<template>
  <div class="changes" :class="{ inline }">
    <button class="head" type="button" :aria-expanded="open" @click="open = !open">
      <span class="count"><Icon name="pencil" :size="12"/><template v-if="!inline">{{ tr('修改了') + ' ' }}</template>{{ files.length }} {{ unit('个文件', files.length) }}</span>
      <span class="totals">
        <span v-if="totals" class="stat"><b class="add">+{{ totals.add }}</b> <b class="del">−{{ totals.del }}</b></span>
        <Icon class="chev" name="chevron" :size="12"/>
      </span>
    </button>
    <ul v-if="open">
      <li v-for="f in files" :key="f.path">
        <button class="file" type="button" :title="tr('打开 ') + f.path" @click="openFile(f.path)">
          <span class="dir">{{ split(f.path).dir }}</span><span class="name">{{ split(f.path).name }}</span>
        </button>
        <span v-if="f.add != null && f.del != null" class="stat"><b class="add">+{{ f.add }}</b> <b class="del">−{{ f.del }}</b></span>
        <button class="icon-btn" type="button" :title="tr('在 Finder 中显示')" :aria-label="tr('在 Finder 中显示 ') + split(f.path).name" @click="run(revealItemInDir, f.path)"><Icon name="folder" :size="13"/></button>
      </li>
    </ul>
  </div>
</template>

<style scoped>
.changes { margin-top:10px;border:1px solid var(--line);border-radius:10px;background:var(--bg-elev);overflow:hidden;font-size:12.5px; }
.head { display:flex;align-items:center;gap:8px;width:100%;padding:7px 12px;color:var(--fg-2);text-align:left; }
.head:hover { background:var(--bg-hover);color:var(--fg); }
.count, .totals { display:inline-flex;align-items:center;gap:inherit; }
.totals { margin-left:auto; }
.chev { color:var(--fg-3);transition:transform .15s; } .head[aria-expanded=true] .chev { transform:rotate(90deg); }
.stat { flex:none;font:11.5px var(--mono); } .add { color:var(--ok);font-weight:500; } .del { color:var(--err);font-weight:500; }
ul { margin:0;padding:2px 0;list-style:none;border-top:1px solid var(--line); }
li { display:flex;align-items:center;gap:8px;padding:0 6px 0 12px; }
li:hover { background:var(--bg-hover); }
.file { flex:1;min-width:0;display:flex;padding:5px 0;text-align:left;font:12px var(--mono);overflow:hidden;white-space:nowrap; }
.file:hover .name { text-decoration:underline;text-underline-offset:2px; }
.dir { color:var(--fg-3);overflow:hidden;text-overflow:ellipsis;flex:0 1 auto;min-width:0; }
.name { flex:none;max-width:100%;overflow:hidden;text-overflow:ellipsis;color:var(--fg); }
.icon-btn { width:24px;height:24px; }
/* The parent lays out both parts: the line where it stands, the list below on a row of its own. */
.changes.inline { display:contents; }
.inline .head { width:auto;gap:7px;min-height:26px;margin-left:-6px;padding:0 6px;border-radius:7px; }
.inline .head:hover { background:var(--bg-soft); }
.inline .count { gap:6px; }
.inline .totals { margin-left:0;gap:6px; }
.inline .head .stat { font:inherit;font-variant-numeric:tabular-nums; } .inline .head .stat b { font-weight:400; }
.inline ul { flex:1 0 100%;min-width:0;border:1px solid var(--line);border-radius:10px; }
@container requirements (max-width: 320px) {
  .head { flex-wrap:wrap;gap:2px 5px;padding:6px 8px; }
  .stat { white-space:nowrap; }
  li { gap:5px;padding:0 4px 0 8px; }
}
@container requirements (max-width: 240px) {
  .count svg { display:none; }
}
</style>
