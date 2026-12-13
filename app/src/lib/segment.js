// v-segment: a segmented control whose selection highlight slides between options.
// The host draws the highlight as its ::before (style.css, [data-seg]); this places it under
// the selected option: a checked radio's label text, or a button with aria-pressed / aria-checked.
// A host can restyle the highlight with --seg-r (radius), --seg-shadow and --seg-t (slide time).
const SELECTED = "input:checked + span, [aria-pressed='true'], [aria-checked='true']";

function place(el) {
  const on = el.querySelector(SELECTED);
  if (!on) return el.style.setProperty("--seg-w", "0px");
  const host = el.getBoundingClientRect(), r = on.getBoundingClientRect();
  el.style.setProperty("--seg-x", r.left - host.left - el.clientLeft + "px");
  el.style.setProperty("--seg-y", r.top - host.top - el.clientTop + "px");
  el.style.setProperty("--seg-w", r.width + "px");
  el.style.setProperty("--seg-h", r.height + "px");
}

export const vSegment = {
  mounted(el) {
    el.dataset.seg = "";
    place(el);
    el._segPlace = () => place(el);
    el.addEventListener("change", el._segPlace);
    el._segResize = new ResizeObserver(el._segPlace);
    el._segResize.observe(el);
    // Start sliding only after the first placement, so opening the page does not animate.
    requestAnimationFrame(() => requestAnimationFrame(() => { el.dataset.seg = "ready"; }));
  },
  updated: place,
  unmounted(el) {
    el.removeEventListener("change", el._segPlace);
    el._segResize?.disconnect();
  },
};
