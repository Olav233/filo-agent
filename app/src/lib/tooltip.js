// App-wide tooltips. Elements keep using the `title` attribute; while the pointer is over one,
// its title moves aside (so the webview's own tooltip never shows) and, after a 1-second rest,
// an app-styled card (style.css, .app-tip) shows the text. The title goes back when the pointer leaves.
// The element under the pointer comes from elementFromPoint, so disabled buttons get tips too.
const DELAY = 1000;
const GAP = 6, EDGE = 8;

let tip = null;       // the card element, created on first use
let cur = null;       // element whose title is held aside
let text = "";        // its title text
let timer = 0, frame = 0, x = 0, y = 0;
const watch = new MutationObserver(() => {
  // The app changed the title while the pointer is over it: take the new text.
  if (!cur?.hasAttribute("title")) return;
  text = cur.getAttribute("title") || "";
  cur.removeAttribute("title");
  if (tip?.classList.contains("on")) text.trim() ? place() : hide();
});

function card() {
  if (!tip) {
    tip = document.createElement("div");
    tip.className = "app-tip";
    tip.setAttribute("role", "tooltip");
    document.body.append(tip);
  }
  return tip;
}

function place() {
  if (!cur?.isConnected || !text.trim()) return hide();
  const t = card();
  t.textContent = text;
  const r = cur.getBoundingClientRect(), w = t.offsetWidth, h = t.offsetHeight;
  let top = r.bottom + GAP;
  if (top + h > innerHeight - EDGE) top = Math.max(EDGE, r.top - GAP - h);
  const left = Math.min(Math.max(EDGE, r.left + r.width / 2 - w / 2), innerWidth - w - EDGE);
  t.style.left = left + "px";
  t.style.top = top + "px";
  t.classList.add("on");
}

function hide() {
  clearTimeout(timer);
  tip?.classList.remove("on");
}

function enter(el) {
  cur = el;
  text = el.getAttribute("title") || "";
  el.removeAttribute("title");
  watch.observe(el, { attributes: true, attributeFilter: ["title"] });
  if (text.trim()) timer = setTimeout(place, DELAY);
}

function leave() {
  hide();
  watch.disconnect();
  if (cur && !cur.hasAttribute("title")) cur.setAttribute("title", text);
  cur = null;
  text = "";
}

function check() {
  frame = 0;
  const hit = document.elementFromPoint(x, y);
  const el = hit?.closest("[title]") || null;
  // Still over the current element (and not over a titled element inside it).
  if (cur && hit && cur.contains(hit) && !(el && el !== cur && cur.contains(el))) return;
  if (el === cur) return;
  leave();
  if (el) enter(el);
}

export function installTooltips() {
  addEventListener("mousemove", e => {
    x = e.clientX; y = e.clientY;
    frame ||= requestAnimationFrame(check);
  }, { capture: true, passive: true });
  document.documentElement.addEventListener("mouseleave", leave);
  // A click or key press hides the tip; it comes back only after the pointer leaves and returns.
  addEventListener("mousedown", hide, true);
  addEventListener("keydown", hide, true);
  addEventListener("wheel", hide, { capture: true, passive: true });
  addEventListener("scroll", hide, { capture: true, passive: true });
  addEventListener("blur", leave);
}
