<script setup>
import { tr } from "../lib/i18n.js";
// The context in use, as a ring beside the model: quiet while there is room,
// amber as it fills, red close to where compaction starts. Clicking it opens the context card;
// before the first reading it is an empty grey ring, so the card stays reachable.
import { computed } from "vue";
import { contextLevel } from "../lib/contextLevel.js";
import { coreActiveCompacting, coreActiveUsage } from "../lib/coreDesktop.js";

defineProps({ expanded: Boolean });
defineEmits(["open"]);
const R = 6, C = 2 * Math.PI * R;
// Core reports tokens and the window only, so the share in use is computed here; a reading that
// is not known yet stays unknown and the ring stays out.
const usage = computed(() => {
  const contextUsage = coreActiveUsage.value?.contextUsage;
  return contextUsage?.contextWindow > 0 && Number.isFinite(contextUsage.tokens)
    ? { ...contextUsage, percent: contextUsage.tokens / contextUsage.contextWindow * 100 }
    : null;
});
const level = computed(() => contextLevel(usage.value, "engine"));
const compacting = computed(() => coreActiveCompacting.value);
const k = n => n >= 1000 ? (n / 1000).toFixed(n >= 100000 ? 0 : 1).replace(/\.0$/, "") + "k" : String(n);
const label = computed(() => {
  const l = level.value;
  if (!l) return tr('上下文');
  const used = Number.isFinite(l.tokens) ? ` · ${k(l.tokens)} / ${k(l.window)}` : "";
  const share = tr('上下文 {0}%', Math.round(l.percent)) + used;
  // Core sends no trigger share, so its tip states what is used and what is left, nothing more.
  return share;
});
</script>

<template>
  <button class="ring" :class="[level?.tone || 'unknown', { compacting }]" type="button" :title="expanded ? undefined : label" :aria-label="label"
    aria-haspopup="dialog" :aria-expanded="expanded" aria-controls="context-card" @click="$emit('open')">
    <svg width="17" height="17" viewBox="0 0 16 16" aria-hidden="true">
      <circle class="track" cx="8" cy="8" :r="R"/>
      <circle v-if="level" class="fill" cx="8" cy="8" :r="R" :stroke-dasharray="`${C * level.percent / 100} ${C}`"/>
    </svg>
  </button>
</template>

<style scoped>
.ring { display:inline-grid;place-items:center;width:28px;height:28px;border-radius:8px;--tone:var(--fg-2); }
.ring:hover, .ring[aria-expanded="true"] { background:var(--bg-hover); }
.ring.unknown { --tone:var(--fg-3); }
.ring.warn { --tone:var(--warn); }
.ring.full { --tone:var(--err); }
svg { transform:rotate(-90deg); }
circle { fill:none;stroke-width:2; }
.track { stroke:var(--line-strong); }
:is(.warn, .full) .track { stroke:color-mix(in srgb, var(--tone) 24%, transparent); }
.fill { stroke:var(--tone);stroke-linecap:round;transition:stroke-dasharray .3s; }
.compacting svg { animation:pulse 1.6s infinite; }
@media (prefers-reduced-motion: reduce) { .fill { transition:none; } .compacting svg { animation:none; } }
</style>
