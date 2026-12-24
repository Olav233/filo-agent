// The thinking levels above "off", lowest first. Both the core and the page use this.
export const LEVELS = ["minimal", "low", "medium", "high", "xhigh", "max"];
/** The level to use where `model` does not offer `wanted`: the next higher one, else the next lower
 *  one. A model without "off" always thinks. There "off" has meant its own default, which no catalog
 *  names, so it becomes the level nearest to medium. Another agent's model keeps that default. */
export function nearestLevel(model, wanted) {
  const offered = model?.thinkingLevels ?? [], has = level => offered.includes(level);
  if (has(wanted)) return wanted;
  const at = LEVELS.indexOf(LEVELS.includes(wanted) || model?.external || has("off") ? wanted : "medium");
  return (at >= 0 && (LEVELS.slice(at).find(has) ?? LEVELS.slice(0, at).findLast(has))) || "off";
}
