// What the other conversations have to say, for the cards at the foot of the sidebar
// (components/NoticeStack.vue). What was looked at is kept on this machine.
import { computed, ref, watch } from "vue";
import { core } from "./coreDesktop.js";
import { currentRound, otherNotices } from "./coreActivity.js";

const KEY = "filo.notices";
const saved = (() => { try { return JSON.parse(localStorage.getItem(KEY)); } catch { return null; } })();
// Rounds that ended before this machine first kept track are old news.
const since = Number(saved?.since) || Date.now();
const seen = ref(new Set(Array.isArray(saved?.seen) ? saved.seen : []));
const keep = () => { try { localStorage.setItem(KEY, JSON.stringify({ since, seen: [...seen.value] })); } catch {} };
if (!saved) keep();
export function seeNotices(keys) {
  const fresh = keys.filter(key => !seen.value.has(key));
  if (!fresh.length) return;
  seen.value = new Set([...seen.value, ...fresh].slice(-300));
  keep();
}

export const notices = computed(() => otherNotices({ requirements: core.requirements, requests: core.requests, threads: core.threads,
  here: core.selectedId, seen: seen.value, since, now: Date.now() }));

// Whatever ends in the conversation in front was seen there.
watch(() => core.requirements.map(currentRound).filter(round => round.hubThreadId === core.selectedId && ["done", "failed", "interrupted", "stopped"].includes(round.status)).map(round => round.cardKey).join("\n"),
  keys => { if (keys) seeNotices(keys.split("\n")); }, { immediate: true });
