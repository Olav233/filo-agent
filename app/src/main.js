import { createApp } from "vue";

import "./style.css";
import "./lib/preferences.js";
import { installTooltips } from "./lib/tooltip.js";

installTooltips();

// Scrollbars show only while something scrolls (style.css): mark the scrolling element for a moment.
const scrollTimers = new WeakMap();
document.addEventListener("scroll", e => {
  const el = e.target === document ? document.documentElement : e.target;
  if (!(el instanceof Element)) return;
  el.classList.add("is-scrolling");
  clearTimeout(scrollTimers.get(el));
  scrollTimers.set(el, setTimeout(() => el.classList.remove("is-scrolling"), 900));
}, { capture: true, passive: true });

// No webview menu (Reload, Inspect…) on right-click. Text fields and selected
// text keep theirs for copy and paste; our own menus call preventDefault themselves.
document.addEventListener("contextmenu", e => {
  if (e.defaultPrevented) return;
  const t = e.target instanceof Element ? e.target : null;
  if (t?.closest("input, textarea, [contenteditable]:not([contenteditable=false])")) return;
  if (String(getSelection() || "").trim()) return;
  e.preventDefault();
});

const root = new URLSearchParams(location.search).get("view") === "window-monitor"
  ? import("./components/CuaMonitor.vue") : import("./App.vue");
root.then(({ default: view }) => createApp(view).mount("#app"));
