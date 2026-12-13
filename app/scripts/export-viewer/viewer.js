import { copyText, formatAnswer, formatOutput, statsPanel, t } from "./transcript.js";

const $ = selector => document.querySelector(selector);
const mobile = matchMedia("(max-width:720px)");
const tree = $("aside"), nav = $("nav"), query = $("#query"), filter = $("#filter");
const dialog = $("dialog"), divider = $("#divider");
const rows = new Map(), roots = [], original = $("#leaf").dataset.id;
const modes = [
  ["default",t("默认","Default")],["plain",t("隐藏工具","No tools")],
  ["user",t("仅用户","User only")],["labels",t("仅标记","Labeled only")],["all",t("所有条目","All entries")]
];
for (const [value,name] of modes) filter.add(new Option(name,value));
filter.setAttribute("aria-label",t("筛选","Filter"));
query.placeholder = t("搜索会话","Search session");
query.setAttribute("aria-label",query.placeholder);
$("#close").setAttribute("aria-label",t("关闭","Close"));
function sidebar(open) {
  tree.hidden = divider.hidden = !open;
  $("#menu").setAttribute("aria-expanded",String(open));
}
$("#menu").onclick = () => sidebar(tree.hidden);
$("#close").onclick = () => sidebar(false);
mobile.onchange = () => sidebar(!mobile.matches);
sidebar(!mobile.matches);
function resize(width) {
  const size = Math.round(Math.max(210,Math.min(innerWidth * .48,width)));
  document.documentElement.style.setProperty("--width",size+"px");
  divider.setAttribute("aria-valuenow",size);
}
divider.onpointerdown = e => divider.setPointerCapture(e.pointerId);
divider.onpointermove = e => { if (divider.hasPointerCapture(e.pointerId)) resize(e.clientX) };
divider.onkeydown = e => {
  if (["ArrowLeft","ArrowRight"].includes(e.key)) resize(tree.offsetWidth+(e.key==="ArrowLeft"?-20:20));
};
for (const el of document.querySelectorAll("article")) {
  const parent = rows.get(el.dataset.parent);
  const kind = el.dataset.kind, label = el.querySelector("mark")?.textContent;
  const time = el.querySelector("time"), date = new Date(time.textContent);
  if (!isNaN(date)) time.textContent = date.toLocaleString(document.documentElement.lang);
  const button = document.createElement("button"), title = document.createElement("b");
  title.textContent = el.querySelector("b").textContent;
  if (label) {
    const tag = document.createElement("em");
    tag.textContent = "★ "+label;
    button.append(tag);
  }
  const call = rows.get(el.dataset.source)?.calls[el.dataset.slot];
  const detail = call?.lastChild?.textContent.trim().slice(0,120);
  if (detail) {
    const summary = el.querySelector(".output summary");
    summary.textContent += " · " + detail;
  }
  const preview = detail || Array.from(el.querySelectorAll("pre"),p=>p.textContent.trim().slice(0,120)).join(" ").slice(0,120);
  button.append(title, preview);
  button.onclick = () => { navigate(el.id); if (mobile.matches) sidebar(false) };
  const calls = el.querySelectorAll(":scope > .call");
  const metrics = { ...el.dataset, calls: calls.length };
  const row = {el,button,parent,children:[],kind,label,search:el.textContent.toLowerCase(),metrics,calls,call};
  if (kind==="assistant") {
    for (const pre of el.querySelectorAll(":scope > pre:not(.call,.error),.thought > pre")) formatAnswer(pre);
  }
  for (const pre of el.querySelectorAll(".output > pre")) {
    formatOutput(pre, pre.dataset.language || (title.textContent==="read" && call?.dataset.language));
  }
  if (metrics.model) {
    const model = document.createElement("span");
    model.className="model";
    model.textContent=metrics.model;
    time.before(model);
  }
  const copy = document.createElement("button");
  copy.textContent=t("复制链接","Copy link");
  copy.onclick=()=>{
    const link=new URL(location.href);
    link.hash=el.id;
    copyText(copy,link.href);
  };
  el.querySelector("header").append(copy);
  rows.set(el.id,row);
  (parent?.children || roots).push(row);
}
const showStats = statsPanel(rows);
const stack = roots.slice().reverse().map(row => [row,"",""]);
while (stack.length) {
  const [row,indent,connector] = stack.pop();
  if (indent || connector) {
    const prefix=document.createElement("span");
    prefix.className="lines";
    prefix.setAttribute("aria-hidden","true");
    prefix.textContent=indent+connector;
    row.button.prepend(prefix);
  }
  nav.append(row.button);
  const continuation = (indent+(connector==="├─"?"│ ":connector?"  ":"")).slice(-14);
  const children = row.children;
  for (let i=children.length-1;i>=0;i--) {
    stack.push([children[i],continuation,children.length===1?"":i===children.length-1?"└─":"├─"]);
  }
}
function refresh() {
  const terms = query.value.toLowerCase().trim().split(/\s+/);
  let count=0;
  for (const {el,button,kind,label,search} of rows.values()) {
    const include = filter.value==="all" || (filter.value==="labels" ? label :
      filter.value==="user" ? kind==="user" : kind!=="setting" && (filter.value!=="plain" || kind!=="tool"));
    button.hidden = !include || !terms.every(term=>search.includes(term));
    if (!button.hidden) count++;
    el.hidden = !button.classList.contains("path") || (kind==="setting" && filter.value!=="all" && !button.hasAttribute("aria-current"));
  }
  $("output").textContent = count+" / "+rows.size;
}
query.oninput = filter.onchange = refresh;
query.onkeydown = e => { if (e.key==="Enter") nav.querySelector("button:not([hidden])")?.click() };
function navigate(id,initial=false) {
  const target = rows.get(id) || rows.get(original);
  if (!target) { showStats(new Set());refresh();return }
  let leaf = target;
  while (leaf.children.length) leaf = leaf.children.find(child=>child.button.classList.contains("path")) || leaf.children.at(-1);
  const path = new Set();
  for (let item=leaf;item;item=item.parent) path.add(item);
  for (const row of rows.values()) {
    row.button.classList.toggle("path",path.has(row));
    row.button.toggleAttribute("aria-current",row===target);
  }
  showStats(path);
  for (const row of path) {
    for (const call of row.calls) call.dataset.status="pending";
  }
  for (const row of path) {
    if (row.call) row.call.dataset.status=row.el.querySelector("header .error")?"error":"done";
  }
  refresh();
  if (!initial) {
    for (const d of target.el.querySelectorAll("details")) d.open=true;
    if (query.value.trim()) for (const button of target.el.querySelectorAll(".expand[aria-expanded=false]")) button.click();
    target.el.scrollIntoView({block:"start"});
  }
  if (!initial && location.hash!=="#"+target.el.id) location.hash=target.el.id;
}
window.onhashchange = () => navigate(location.hash.slice(1),!location.hash);
navigate(location.hash.slice(1)||original,!location.hash);
for (const [key,name] of [["thought",t("思考","Thinking")],["output",t("工具输出","Tool outputs")]]) {
  const button = $("#"+key), items = Array.from(document.querySelectorAll("details."+key));
  button.hidden = !items.length;
  button.textContent = name;
  button.setAttribute("aria-keyshortcuts",key==="thought"?"T":"O");
  const sync = () => button.setAttribute("aria-pressed", String(items.every(item => item.open)));
  for (const item of items) item.ontoggle = sync;
  sync();
  button.onclick = () => {
    const open = items.some(item=>!item.open);
    for (const item of items) {
      item.open=open;
      if (open) for (const more of item.querySelectorAll(".expand[aria-expanded=false]")) more.click();
    }
  };
}
for (const button of document.querySelectorAll(".picture")) {
  button.onclick = () => { dialog.querySelector("img").src=button.firstElementChild.src;dialog.showModal() };
}
dialog.onclick = () => dialog.close();
document.addEventListener("keydown",e=>{
  if (dialog.open || e.ctrlKey || e.metaKey || e.altKey || e.isComposing) return;
  if (document.activeElement!==query && document.activeElement!==filter && !e.repeat) {
    if (e.key.toLowerCase()==="t") $("#thought").click();
    if (e.key.toLowerCase()==="o") $("#output").click();
  }
  if (e.key==="Escape" && !tree.hidden) sidebar(false);
  if (e.key==="/" && document.activeElement!==query) { e.preventDefault();sidebar(true);query.focus() }
});
