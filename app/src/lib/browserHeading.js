import { tr } from "./i18n.js";
const names = { click: "点击", type: "输入", press: "按键", select: "选择", claim: "认领标签页" };
export function browserHeading(browser) {
  const target = browser.url || browser.tab_id;
  return [tr("浏览器"), [tr(names[browser.action] || browser.action), browser.element].filter(Boolean).join(" "), target].filter(Boolean).join(" · ");
}
