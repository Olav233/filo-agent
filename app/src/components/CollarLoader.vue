<script setup>
import { tr } from "../lib/i18n.js";

// The collar ring from the app logo; its green tag orbits the ring while the model is working.
// Motion, all in SMIL so it runs without JS timers:
// - the tag eases: it drifts slowly along the back of the ring (top) and swings fast across the front (bottom);
// - a fading green trail follows the tag and stretches with its speed;
// - the tag is smaller at the back and larger at the front, for depth;
// - the ring is a thick line that narrows on both sides into the tag, and that pinch travels with
//   the tag (the line itself never pulses as a whole);
// - the whole collar sways its tilt gently and floats up and down, each on its own slower beat.

const DUR = "1.5s";
const SAMPLES = 36;
const SLOW = 0.45; // 0 = constant speed; larger = more contrast between back and front

// Position p (0..1 along the ring, starting at the left end, clockwise) reached at time t(p).
// dt/dp = 1 + SLOW·sin(2πp): slowest at p = .25 (top), fastest at p = .75 (bottom).
const pts = Array.from({ length: SAMPLES + 1 }, (_, i) => i / SAMPLES);
const time = (p) => p + (SLOW * (1 - Math.cos(2 * Math.PI * p))) / (2 * Math.PI);
const speed = (p) => 1 / (1 + SLOW * Math.sin(2 * Math.PI * p));
const fmt = (n) => +n.toFixed(4);

const keyTimes = pts.map((p) => fmt(time(p))).join(";");
const keyPoints = pts.map(fmt).join(";");
const radius = pts.map((p) => fmt(2.5 - 0.45 * Math.sin(2 * Math.PI * p))).join(";");
// Ring path (pathLength 100) and its widths: full along the ring, thin where it meets the tag.
const RING = "M3.5 10a12.5 6 0 1 1 25 0a12.5 6 0 1 1-25 0";
const RING_W = 2;
const PINCH_W = 0.6;
const PINCH = 13; // % of the ring on each side of the tag over which the line narrows

// The pinch: a thin base line plus stacked dashes that leave a gap centred on the tag. Wider
// layers leave wider gaps, so the line narrows smoothly (sine profile) towards the tag on both
// sides. A dash of length 100 − g whose gap is centred at p starts at 100p + g/2, i.e.
// dashoffset −g/2 − 100p.
const LAYERS = 8;
const pinch = Array.from({ length: LAYERS }, (_, i) => {
  const step = (i + 1) / LAYERS;
  const gap = 2 * PINCH * step;
  return {
    width: fmt(PINCH_W + (RING_W - PINCH_W) * Math.sin((Math.PI / 2) * step) ** 2),
    dash: `${fmt(100 - gap)} ${fmt(gap)}`,
    offset: pts.map((p) => fmt(-gap / 2 - 100 * p)).join(";"),
  };
});

// The green trail: a thin line inside the pinch behind the tag, stretching with its speed.
// Longer layers are fainter, so it fades off behind the tag.
const trail = [
  { k: 7, width: 0.5, opacity: 0.45 },
  { k: 4.5, width: 0.6, opacity: 0.75 },
  { k: 2.5, width: 0.7, opacity: 1 },
].map(({ k, width, opacity }) => {
  const len = pts.map((p) => k * speed(p));
  return {
    width,
    opacity,
    dash: len.map((l) => `${fmt(l)} ${fmt(100 - l)}`).join(";"),
    offset: len.map((l, i) => fmt(l - 100 * pts[i])).join(";"),
  };
});

const reduced = typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
</script>

<template>
  <div class="collar-loader" role="status" :aria-label="tr('思考')">
    <svg viewBox="0 0 32 20" width="32" height="20" aria-hidden="true">
      <g>
        <animateTransform v-if="!reduced" attributeName="transform" type="translate" dur="2.4s" repeatCount="indefinite"
          values="0 1.2;0 -1.2;0 1.2" keyTimes="0;0.5;1" calcMode="spline" keySplines=".45 0 .55 1;.45 0 .55 1" />
        <g transform="rotate(-8 16 10)">
          <animateTransform v-if="!reduced" attributeName="transform" type="rotate" dur="3s" repeatCount="indefinite"
            values="-10 16 10;-5 16 10;-10 16 10" keyTimes="0;0.5;1" calcMode="spline" keySplines=".45 0 .55 1;.45 0 .55 1" />
          <path class="ring" :d="RING" :stroke-width="reduced ? RING_W : PINCH_W" />
          <template v-if="!reduced">
            <path v-for="(w, i) in pinch" :key="'p' + i" class="ring pinch" :d="RING" pathLength="100"
              :stroke-width="w.width" :stroke-dasharray="w.dash">
              <animate attributeName="stroke-dashoffset" :dur="DUR" repeatCount="indefinite" :values="w.offset" :keyTimes="keyTimes" />
            </path>
            <path v-for="(t, i) in trail" :key="i" class="trail" :d="RING" pathLength="100" :stroke-opacity="t.opacity" :stroke-width="t.width">
              <animate attributeName="stroke-dasharray" :dur="DUR" repeatCount="indefinite" :values="t.dash" :keyTimes="keyTimes" />
              <animate attributeName="stroke-dashoffset" :dur="DUR" repeatCount="indefinite" :values="t.offset" :keyTimes="keyTimes" />
            </path>
            <circle class="tag" r="2.5">
              <animateMotion :dur="DUR" repeatCount="indefinite" :path="RING" :keyPoints="keyPoints" :keyTimes="keyTimes" calcMode="linear" />
              <animate attributeName="r" :dur="DUR" repeatCount="indefinite" :values="radius" :keyTimes="keyTimes" />
            </circle>
          </template>
          <circle v-else class="tag still" cx="16" cy="16" r="2.8" />
        </g>
      </g>
    </svg>
  </div>
</template>

<style scoped>
.collar-loader {
  display: flex;
  padding: 7px 0;
}
svg {
  display: block;
  overflow: visible;
}
.ring {
  fill: none;
  stroke: #444; /* the logo's outline grey */
}
/* #444 nearly vanishes on the dark background, so lift it to a mid grey there. */
:root[data-theme="dark"] .ring {
  stroke: #8a8a88;
}
.pinch {
  stroke-linecap: round;
}
.trail {
  fill: none;
  stroke: #6dba8f;
  stroke-linecap: round;
  stroke-dasharray: 0 100;
}
.tag {
  fill: #6dba8f; /* the collar tag green from the logo */
}
.still {
  animation: pulse 1.6s ease-in-out infinite;
}
</style>
