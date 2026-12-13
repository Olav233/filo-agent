// Mode switch motion: chat sits left of code in the sidebar switch, so moving to code slides
// content in from the right and moving to chat from the left. Skipped under reduced motion.
const reduced = () => matchMedia("(prefers-reduced-motion: reduce)").matches;

export function slideIn(els, toCode) {
  if (reduced()) return;
  const dx = toCode ? 14 : -14;
  for (const el of els) {
    el?.animate([{ opacity: 0, transform: `translateX(${dx}px)` }, { opacity: 1, transform: "none" }],
      { duration: 260, easing: "cubic-bezier(.2, .8, .2, 1)" });
  }
}
