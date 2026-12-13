<script setup>
import { tr } from "../lib/i18n.js";

// The collar ring from the app logo; its green tag orbits the ring while the model is working.
// Motion, all in SMIL so it runs without JS timers:
// - the tag eases: it drifts slowly along the back of the ring (top) and swings fast across the front (bottom);
// - a fading green trail follows the tag and stretches with its speed;
// - the tag is smaller at the back and larger at the front, for depth;
// - the ring is thicker where the tag swings across the front and thinner while it is at the back;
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
// Ring stroke follows the tag: 1.45 at the back (top), 2.55 at the front (bottom). The trail scales with it.
const RING_W = 2;
const ringScale = pts.map((p) => 1 - 0.275 * Math.sin(2 * Math.PI * p));
const ringWidth = ringScale.map((k) => fmt(RING_W * k)).join(";");

// Ring path (pathLength 100) and the trail layers: each is one dash that ends at the tag.
// Longer layers are thinner and fainter, so the trail tapers off behind the tag.
const RING = "M3.5 10a12.5 6 0 1 1 25 0a12.5 6 0 1 1-25 0";
const trail = [
  { k: 16, width: 0.8, opacity: 0.6 },
  { k: 10, width: 1.4, opacity: 0.85 },
  { k: 5, width: 2, opacity: 1 },
].map(({ k, width, opacity }) => {
  const len = pts.map((p) => k * speed(p));
  return {
    width: ringScale.map((s) => fmt(width * s)).join(";"),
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
          <path class="ring" :d="RING" :stroke-width="RING_W">
            <animate v-if="!reduced" attributeName="stroke-width" :dur="DUR" repeatCount="indefinite" :values="ringWidth" :keyTimes="keyTimes" />
          </path>
          <template v-if="!reduced">
            <path v-for="(t, i) in trail" :key="i" class="trail" :d="RING" pathLength="100" :stroke-opacity="t.opacity">
              <animate attributeName="stroke-width" :dur="DUR" repeatCount="indefinite" :values="t.width" :keyTimes="keyTimes" />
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
