// The word next to the collar loader while the model is thinking. Each time the loader appears it
// picks one at random, never the same as the last one. The two lists have the same length (they are
// not translations of each other), so a picked index stays valid after a language switch.

const ZH = [
  "思考中", "琢磨中", "捣鼓中", "盘算中", "掂量中", "酝酿中",
  "冥思苦想", "绞尽脑汁", "头脑风暴", "转转脑筋", "小火慢炖", "打个腹稿",
  "理理思路", "抓耳挠腮", "掐指一算", "憋个大招", "摸摸下巴", "灵感加载中",
];

const EN = [
  "thinking", "pondering", "mulling", "noodling", "brewing", "percolating",
  "tinkering", "scheming", "musing", "simmering", "cogitating", "ruminating",
  "marinating", "puzzling", "conjuring", "untangling", "wrangling", "stewing",
];

export const THINKING_WORDS = { zh: ZH, en: EN };

export function thinkingWords(locale) {
  return locale === "en" ? EN : ZH;
}

/** A random index other than `previous` (any index when there is none). */
export function nextThinkingIndex(previous, random = Math.random) {
  const count = ZH.length;
  if (!(previous >= 0 && previous < count)) return Math.floor(random() * count);
  const index = Math.floor(random() * (count - 1));
  return index >= previous ? index + 1 : index;
}

let last = -1;
export function pickThinkingIndex() {
  last = nextThinkingIndex(last);
  return last;
}
