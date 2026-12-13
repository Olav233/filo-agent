// How full the context is, measured against where compaction starts: the desktop's early limit
// (Settings, a percentage) or pi's own trigger, which keeps 16384 tokens in reserve
// (pi-coding-agent compaction.js, DEFAULT_COMPACTION_SETTINGS.reserveTokens).
const ENGINE_RESERVE = 16384;

/** { percent, trigger, tokens, window, tone: "ok" | "warn" | "full" }, or null without a reading. */
export function contextLevel(usage, earlyLimit = "engine") {
  const window = usage?.contextWindow;
  if (!(window > 0) || !Number.isFinite(usage?.percent)) return null;
  const percent = Math.max(0, Math.min(100, usage.percent));
  const trigger = earlyLimit !== "engine" && Number(earlyLimit) > 0 ? Number(earlyLimit) : Math.max(1, (window - ENGINE_RESERVE) / window * 100);
  const share = percent / trigger;
  return { percent, trigger, tokens: usage.tokens, window, tone: share >= 0.9 ? "full" : share >= 0.7 ? "warn" : "ok" };
}
