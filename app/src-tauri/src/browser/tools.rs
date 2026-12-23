use super::*;
use chromiumoxide::{
    Command, Page,
    cdp::{
        browser_protocol::{
            accessibility::*, dom::*, dom_snapshot::CaptureSnapshotParams as DomSnapshotParams,
            input::*, page::*, target::*,
        },
        js_protocol::runtime as rt,
    },
};
use serde::{Serialize, de::DeserializeOwned};
use serde_json::{Value as V, json};
const STALE: &str = "编号已过期，请重新获取结构树";
async fn cdp<T: Command + DeserializeOwned>(page: &Page, args: V) -> Res<V>
where
    T::Response: Serialize,
{
    let cmd = serde_json::from_value::<T>(args).map_err(err)?;
    serde_json::to_value(page.execute(cmd).await.map_err(err)?.result).map_err(err)
}
fn string<'a>(args: &'a V, key: &str) -> Res<&'a str> {
    args[key].as_str().ok_or_else(|| format!("缺少 {key}"))
}
async fn frame(p: &Page) -> Res<(String, String)> {
    let f = cdp::<GetFrameTreeParams>(p, json!({})).await?;
    let frame = &f["frameTree"]["frame"];
    Ok((
        string(frame, "loaderId")?.into(),
        format!(
            "{}{}",
            string(frame, "url")?,
            frame["urlFragment"].as_str().unwrap_or("")
        ),
    ))
}
async fn eval(p: &Page, src: &str) -> Res<V> {
    p.evaluate_expression(src)
        .await
        .map_err(err)?
        .into_value()
        .map_err(err)
}
async fn obj(p: &Page, backend: i64) -> Res<V> {
    let v = cdp::<ResolveNodeParams>(
        p,
        json!({"backendNodeId":backend,"objectGroup":"filo-browser"}),
    )
    .await
    .map_err(|_| STALE)?;
    Ok(v["object"]["objectId"].clone())
}
async fn invoke(p: &Page, id: &V, fun: &str, args: V) -> Res<V> {
    let v = cdp::<rt::CallFunctionOnParams>(
        p,
        json!({"objectId":id,"functionDeclaration":fun,"arguments":args,"returnByValue":true}),
    )
    .await?;
    if v.get("exceptionDetails").is_some() {
        return Err("页面元素操作失败".into());
    }
    Ok(v["result"]["value"].clone())
}
async fn tree(p: &Page) -> Res<Vec<V>> {
    let v = cdp::<GetFullAxTreeParams>(p, json!({})).await?;
    v["nodes"]
        .as_array()
        .cloned()
        .ok_or_else(|| "无法读取结构树".into())
}
async fn links(p: &Page, nodes: &[V]) -> Res<HashMap<i64, String>> {
    let candidates: HashSet<_> = nodes
        .iter()
        .filter(|node| node["ignored"] != true && node["role"]["value"] == "link")
        .filter_map(|node| node["backendDOMNodeId"].as_i64())
        .collect();
    if candidates.is_empty() {
        return Ok(HashMap::new());
    }
    // The CDP parameter is required. Chromiumoxide omits an empty list on the wire.
    let snapshot = cdp::<DomSnapshotParams>(p, json!({"computedStyles":["display"]})).await?;
    let read = |index: &V| snapshot["strings"].get(index.as_u64()? as usize)?.as_str();
    let mut links = HashMap::new();
    for doc in snapshot["documents"].as_array().into_iter().flatten() {
        let Some(base) = read(&doc["baseURL"]).and_then(|url| tauri::Url::parse(url).ok()) else {
            continue;
        };
        let nodes = &doc["nodes"];
        for (i, backend) in nodes["backendNodeId"]
            .as_array()
            .into_iter()
            .flatten()
            .enumerate()
        {
            let Some(backend) = backend.as_i64().filter(|id| candidates.contains(id)) else {
                continue;
            };
            let Some(attributes) = nodes["attributes"][i].as_array() else {
                continue;
            };
            let Some(href) = attributes
                .chunks_exact(2)
                .find(|values| matches!(read(&values[0]), Some("href" | "xlink:href")))
                .and_then(|values| read(&values[1]))
            else {
                continue;
            };
            if let Ok(url) = base.join(href)
                && matches!(url.scheme(), "http" | "https")
                && url.username().is_empty()
                && url.password().is_none()
            {
                links.insert(backend, url.into());
            }
        }
    }
    Ok(links)
}

fn locate(nodes: &[V], role: Option<&str>, name: &str) -> Res<Option<tree::Item>> {
    let mut matches = Vec::new();
    for node in nodes {
        if node["ignored"] == true || node["name"]["value"] != name {
            continue;
        }
        let node_role = node["role"]["value"].as_str().unwrap_or("");
        if role.map_or(node_role == "StaticText", |role| role == node_role)
            && let Some(backend) = node["backendDOMNodeId"].as_i64()
            && !matches
                .iter()
                .any(|item: &tree::Item| item.backend == backend)
        {
            matches.push(tree::Item {
                backend,
                label: format!("{node_role} {name:?}"),
            });
        }
    }
    match matches.len() {
        0 => Ok(None),
        1 => Ok(matches.pop()),
        _ => Err(format!(
            "找到多个匹配的元素 {name:?}，请用角色和名称指定唯一目标"
        )),
    }
}

async fn locate_action(p: &Page, a: &V) -> Res<String> {
    let role = a["role"].as_str();
    let name = string(a, "name")?;
    let action = string(a, "action")?;
    if name.is_empty() || name.len() > 1024 || !matches!(action, "click" | "fill" | "wait") {
        return Err("需要有效的元素名称和操作".into());
    }
    if action == "fill" && role.is_none() {
        return Err("请按角色和名称定位输入框".into());
    }
    let doc = frame(p).await?;
    let origin = |url: &str| tauri::Url::parse(url).map(|url| url.origin().ascii_serialization());
    let expected = string(a, "origin")?;
    if expected == "null" || origin(&doc.1).as_deref() != Ok(expected) {
        return Err("标签页网站已变化，请确认当前地址后重新操作".into());
    }
    let wait = Duration::from_millis(a["timeout_ms"].as_u64().unwrap_or(3000).clamp(50, 5000));
    let target = timeout(wait, async {
        loop {
            let nodes = tree(p).await?;
            if let Some(target) = locate(&nodes, role, name)? {
                break Ok::<_, String>(target);
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    })
    .await
    .map_err(|_| format!("等待 {name:?} 超时。请查看当前结构树确认页面状态"))??;
    if frame(p).await? != doc {
        return Err("定位期间页面已变化，请在当前页面重新操作".into());
    }
    if action != "wait" {
        let result = if action == "fill" {
            act(
                p,
                "type",
                &target,
                &json!({"clear":true,"text":string(a, "text")?}),
                &doc,
            )
            .await
        } else {
            act(p, "click", &target, &json!({}), &doc).await
        };
        let _ = cdp::<rt::ReleaseObjectGroupParams>(p, json!({"objectGroup":"filo-browser"})).await;
        result?;
    }
    Ok(format!(
        "{} {}",
        if action == "wait" {
            "已找到"
        } else {
            "已操作"
        },
        target.label
    ))
}
fn text(s: String) -> V {
    json!([{"type":"text","text":s}])
}
async fn header(p: &Page) -> Res<String> {
    Ok(format!(
        "标签页 {} · {}",
        p.target_id().inner(),
        p.url().await.map_err(err)?.unwrap_or_default()
    ))
}
async fn title(p: &Page) -> Res<String> {
    Ok(eval(p, "document.title")
        .await?
        .as_str()
        .unwrap_or("")
        .into())
}
async fn loaded(p: &Page) -> Res<()> {
    timeout(Duration::from_secs(10), async {
        loop {
            if matches!(
                eval(p, "document.readyState")
                    .await
                    .ok()
                    .as_ref()
                    .and_then(V::as_str),
                Some("interactive" | "complete")
            ) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    })
    .await
    .map_err(|_| "等待 DOMContentLoaded 超时".into())
}
async fn settle(page: &Page, previous: &(String, String)) -> Res<()> {
    tokio::time::sleep(Duration::from_millis(300)).await;
    if frame(page).await.as_ref() != Ok(previous) {
        loaded(page).await?;
    }
    Ok(())
}
impl Session {
    async fn monitor(&mut self, p: &Page) -> Res<()> {
        if !self.monitors.contains_key(p.target_id().inner()) {
            self.monitors.insert(
                p.target_id().inner().clone(),
                diagnostics::Monitor::start(p).await?,
            );
        }
        Ok(())
    }
    async fn targets(&mut self) -> Res<Vec<TargetInfo>> {
        let mut ts = self
            .browser
            .execute(GetTargetsParams::default())
            .await
            .map_err(err)?
            .result
            .target_infos;
        ts.retain(|t| t.r#type == "page");
        for _ in 0..ts.len() {
            let count = self.owners.0.len();
            for t in &ts {
                if !self.observed.contains(t.target_id.inner())
                    && let Some(opener) = &t.opener_id
                {
                    self.owners.popup(t.target_id.inner(), opener.inner());
                }
            }
            if self.owners.0.len() == count {
                break;
            }
        }
        self.observed = ts.iter().map(|t| t.target_id.inner().clone()).collect();
        self.owners.0.retain(|id, _| self.observed.contains(id));
        self.snapshots
            .retain(|id, _| self.owners.0.contains_key(id));
        self.monitors.retain(|id, _| self.owners.0.contains_key(id));
        Ok(ts)
    }
    async fn item(&self, p: &Page, a: &V) -> Res<tree::Item> {
        let snap = self.snapshots.get(p.target_id().inner()).ok_or(STALE)?;
        if frame(p).await? != snap.doc {
            return Err(STALE.into());
        }
        snap.refs
            .get(&a["ref"].as_u64().ok_or(STALE)?)
            .cloned()
            .ok_or_else(|| STALE.into())
    }
    async fn action_item(&self, p: &Page, a: &V) -> Res<tree::Item> {
        string(a, "element")?;
        let mut it = self.item(p, a).await?;
        let ax = cdp::<GetPartialAxTreeParams>(
            p,
            json!({"backendNodeId":it.backend,"fetchRelatives":false}),
        )
        .await
        .map_err(|_| STALE)?;
        let node = ax["nodes"]
            .as_array()
            .and_then(|nodes| {
                nodes
                    .iter()
                    .find(|n| n["backendDOMNodeId"] == it.backend && n["ignored"] == false)
            })
            .ok_or(STALE)?;
        let role = string(&node["role"], "value")?;
        let name = node["name"]["value"].as_str().unwrap_or("");
        it.label = format!("{role} {name:?}");
        Ok(it)
    }
    pub(super) async fn call(&mut self, owner: &str, tool: &str, a: &V) -> Res<V> {
        let ts = self.targets().await?;
        let mut id = a["tab_id"].as_str();
        if tool == "tabs" {
            let lines = ts
                .iter()
                .filter(|t| {
                    self.owners
                        .0
                        .get(t.target_id.inner())
                        .is_none_or(|x| x == owner)
                })
                .map(|t| {
                    format!(
                        "标签页 {} · {}\n{} · {}",
                        t.target_id.inner(),
                        t.url,
                        t.title,
                        if self.owners.0.contains_key(t.target_id.inner()) {
                            "自己"
                        } else {
                            "用户"
                        }
                    )
                })
                .collect::<Vec<_>>();
            return Ok(if lines.is_empty() {
                text("没有可见的标签页".into())
            } else {
                V::Array(
                    lines
                        .into_iter()
                        .map(|line| json!({"type":"text","text":line}))
                        .collect(),
                )
            });
        }
        if tool == "open" {
            let url = tauri::Url::parse(string(a, "url")?).map_err(err)?;
            if !matches!(url.scheme(), "http" | "https")
                || !url.username().is_empty()
                || url.password().is_some()
            {
                return Err("仅支持 HTTP 或 HTTPS 网页".into());
            }
            if id.is_none() {
                id = ts
                    .iter()
                    .find(|t| {
                        self.owners.check(t.target_id.inner(), owner).is_ok()
                            && tauri::Url::parse(&t.url).is_ok_and(|u| u.origin() == url.origin())
                    })
                    .map(|t| t.target_id.inner().as_str());
            }
            let p = if let Some(id) = id {
                self.owners.check(id, owner)?;
                self.browser
                    .get_page(TargetId::new(id))
                    .await
                    .map_err(err)?
            } else {
                let p = self
                    .browser
                    .new_page(new_tab(self.headless))
                    .await
                    .map_err(err)?;
                self.owners.claim(p.target_id().inner(), owner)?;
                p
            };
            self.last_tab = Some(p.target_id().clone());
            self.monitor(&p).await?;
            self.snapshots.remove(p.target_id().inner());
            let res = timeout(Duration::from_secs(10), async {
                let r = cdp::<NavigateParams>(&p, json!({"url":url.as_str()})).await?;
                if let Some(e) = r["errorText"].as_str() {
                    return Err(e.into());
                }
                if let Some(loader) = r["loaderId"].as_str() {
                    while !frame(&p).await.is_ok_and(|f| f.0 == loader) {
                        tokio::time::sleep(Duration::from_millis(25)).await;
                    }
                }
                loaded(&p).await
            })
            .await;
            let status = match res {
                Ok(Ok(())) => String::new(),
                Ok(Err(e)) => e,
                Err(_) => "等待 DOMContentLoaded 超时".into(),
            };
            return Ok(text(format!(
                "{}\n{} {status}",
                header(&p).await?,
                title(&p).await?
            )));
        }
        let id = id.ok_or(NOT_OWNED)?;
        if !ts.iter().any(|t| t.target_id.inner() == id) {
            return Err(NOT_OWNED.into());
        }
        if tool == "claim" {
            self.owners.claim(id, owner)?;
        } else {
            self.owners.check(id, owner)?;
        }
        let p = self
            .browser
            .get_page(TargetId::new(id))
            .await
            .map_err(err)?;
        let first = header(&p).await?;
        self.last_tab = Some(p.target_id().clone());
        self.monitor(&p).await?;
        if (matches!(
            tool,
            "click" | "type" | "press" | "select" | "scroll" | "viewport"
        ) || (tool == "locator" && a["action"] != "wait"))
            && let Some(snapshot) = self.snapshots.get_mut(id)
        {
            snapshot.invalidate_cursor();
        }
        let body = match tool {
            "locator" => {
                let result = locate_action(&p, a).await?;
                return Ok(text(format!("{}\n{result}", header(&p).await?)));
            }
            "console" | "network" => {
                self.monitors[id].read(tool, a["level"].as_str().unwrap_or("error"))?
            }
            "viewport" if a["preset"] == "auto" => {
                use chromiumoxide::cdp::browser_protocol::emulation::*;
                cdp::<ClearDeviceMetricsOverrideParams>(&p, json!({})).await?;
                cdp::<SetTouchEmulationEnabledParams>(&p, json!({"enabled":false})).await?;
                "已恢复跟随窗口大小".into()
            }
            "viewport" => {
                use chromiumoxide::cdp::browser_protocol::emulation::*;
                let (w, h, m) = match a["preset"].as_str() {
                    Some("desktop") => (1440, 900, false),
                    Some("tablet") => (768, 1024, false),
                    Some("mobile") => (390, 844, true),
                    None => (
                        a["width"].as_u64().ok_or("缺少 width")?,
                        a["height"].as_u64().ok_or("缺少 height")?,
                        false,
                    ),
                    _ => return Err("未知尺寸预设".into()),
                };
                if !(1..=10000).contains(&w) || !(1..=10000).contains(&h) {
                    return Err("尺寸应为 1 到 10000 像素".into());
                }
                cdp::<SetDeviceMetricsOverrideParams>(
                    &p,
                    json!({"width":w,"height":h,"deviceScaleFactor":1,"mobile":m}),
                )
                .await?;
                cdp::<SetTouchEmulationEnabledParams>(&p, json!({"enabled":m})).await?;
                format!("{w} × {h}")
            }
            "scroll" => {
                if a.get("ref").is_some() {
                    let it = self.item(&p, a).await?;
                    cdp::<ScrollIntoViewIfNeededParams>(&p, json!({"backendNodeId":it.backend}))
                        .await?;
                } else {
                    let sign = match string(a, "direction")? {
                        "up" => -1,
                        "down" => 1,
                        _ => return Err("滚动方向无效".into()),
                    };
                    let amount = a["amount"]
                        .as_u64()
                        .map(|v| v.min(i32::MAX as u64).to_string())
                        .unwrap_or_else(|| "innerHeight".into());
                    eval(&p, &format!("(scrollBy(0, {sign} * {amount}), true)")).await?;
                }
                "已滚动".into()
            }
            "wait" => {
                let duration =
                    Duration::from_millis(a["timeout_ms"].as_u64().unwrap_or(10000).min(10000));
                let start = std::time::Instant::now();
                loop {
                    let found = if a.get("ref").is_some() {
                        let it = self.item(&p, a).await?;
                        cdp::<DescribeNodeParams>(&p, json!({"backendNodeId":it.backend}))
                            .await
                            .is_ok()
                    } else {
                        let needle = string(a, "text")?;
                        eval(&p, "document.body.innerText")
                            .await?
                            .as_str()
                            .is_some_and(|s| s.contains(needle))
                    };
                    if found {
                        break;
                    }
                    if start.elapsed() >= duration {
                        return Err("等待目标出现超时".into());
                    }
                    tokio::time::sleep(Duration::from_millis(100)).await;
                }
                "目标已出现".into()
            }
            "select" => {
                let doc = frame(&p).await?;
                let it = self.action_item(&p, a).await?;
                let object = obj(&p, it.backend).await?;
                let res=invoke(&p,&object,"function(values){if(this.tagName!=='SELECT'||this.disabled||!Array.isArray(values)||(!this.multiple && values.length!==1))return false;const options=Array.from(this.options);if(!values.every(v=>options.some(o=>o.value===v&&!o.disabled)))return false;for(const o of options)o.selected=values.includes(o.value);for(const t of ['input','change'])this.dispatchEvent(new Event(t,{bubbles:true}));return true}",json!([{"value":a["values"]}])).await;
                let _ =
                    cdp::<rt::ReleaseObjectGroupParams>(&p, json!({"objectGroup":"filo-browser"}))
                        .await;
                if res? != true {
                    return Err("下拉框或选项无效".into());
                }
                settle(&p, &doc).await?;
                return Ok(text(format!("{}\n已选择 {}", header(&p).await?, it.label)));
            }
            "press" => {
                let raw = string(a, "key")?;
                let mut parts: Vec<_> = raw.split('+').collect();
                let k = parts.pop().ok_or("缺少按键")?;
                let mut mods = 0;
                for m in parts {
                    mods |= match m {
                        "Control" => 2,
                        "Shift" => 8,
                        "Alt" => 1,
                        "Meta" | "Command" => 4,
                        _ => return Err("未知组合键".into()),
                    };
                }
                let kind = eval(&p, "document.activeElement?.type || ''").await?;
                if kind == "password" {
                    return Err(PASSWORD.into());
                }
                if kind == "file" {
                    return Err(FILE.into());
                }
                let doc = frame(&p).await?;
                key(&p, k, mods).await?;
                settle(&p, &doc).await?;
                return Ok(text(format!("{}\n已按下 {raw}", header(&p).await?)));
            }
            "claim" => "已认领".into(),
            "close" => {
                p.close().await.map_err(err)?;
                self.owners.0.remove(id);
                self.snapshots.remove(id);
                "已关闭".into()
            }
            "snapshot" => {
                let doc = frame(&p).await?;
                if let Some(cursor) = a["cursor"].as_str() {
                    let snap = self
                        .snapshots
                        .get_mut(id)
                        .filter(|snap| snap.doc == doc)
                        .ok_or(STALE)?;
                    let lines = snap.more(cursor)?;
                    return Ok(text(format!("{first}\n{lines}")));
                }
                let nodes = tree(&p).await?;
                let links = links(&p, &nodes).await?;
                if doc != frame(&p).await? {
                    return Err(STALE.into());
                }
                let (snap, lines) = tree::render(&nodes, &mut self.next_ref, doc, &links);
                self.snapshots.insert(id.into(), snap);
                format!("{}\n{lines}", title(&p).await?)
            }
            "screenshot" => {
                let full = a["full_page"] == true;
                let region = a.get("clip");
                if usize::from(full)
                    + usize::from(region.is_some())
                    + usize::from(a.get("ref").is_some())
                    > 1
                {
                    return Err("整页、元素和局部截图只能选择一种".into());
                }
                let m = cdp::<GetLayoutMetricsParams>(&p, json!({})).await?;
                let layout = &m["cssLayoutViewport"];
                let beyond = full || region.is_some() || a["ref"].is_number();
                let clip = if a["ref"].is_number() {
                    let it = self.item(&p, a).await?;
                    let rect = rect(&p, it.backend).await?;
                    json!({"x":rect.0+layout["pageX"].as_f64().unwrap_or(0.),"y":rect.1+layout["pageY"].as_f64().unwrap_or(0.),"width":rect.2,"height":rect.3})
                } else if let Some(region) = region {
                    detail_clip(region, &m["cssContentSize"])?
                } else if full {
                    m["cssContentSize"].clone()
                } else {
                    let v = &m["cssVisualViewport"];
                    json!({"x":v["pageX"],"y":v["pageY"],"width":v["clientWidth"],"height":v["clientHeight"]})
                };
                let height = clip["height"].as_f64().ok_or("截图高度无效")?;
                let width = clip["width"].as_f64().ok_or("截图宽度无效")?;
                if width <= 0.0 || height <= 0.0 {
                    return Err("截图区域不可见".into());
                }
                let dpr = eval(&p, "window.devicePixelRatio")
                    .await?
                    .as_f64()
                    .unwrap_or(1.);
                // Keep the whole page in the capture. A document clip can revisit
                // details even beyond the old 10,000 CSS pixel cutoff.
                let max_width = if region.is_some() { 2000. } else { 1600. };
                let scale = (max_width / (width * dpr))
                    .min(10000. / (height * dpr))
                    .min(1.);
                let mut clip = clip;
                clip["scale"] = json!(scale);
                // Chrome may resize the layout viewport for an offscreen capture,
                // clamping a scrolled page even after it restores the device metrics.
                let origin = if beyond { Some(frame(&p).await?) } else { None };
                let shot = cdp::<CaptureScreenshotParams>(
                    &p,
                    json!({"format":"jpeg","quality":80,"clip":clip,"captureBeyondViewport":beyond}),
                )
                .await;
                if let Some(origin) = origin
                    && frame(&p).await? == origin
                {
                    let x = layout["pageX"].as_f64().ok_or(STALE)?;
                    let y = layout["pageY"].as_f64().ok_or(STALE)?;
                    let restore = format!(
                        "(() => {{
                            if (Math.abs(scrollX - {x}) >= 1 || Math.abs(scrollY - {y}) >= 1)
                                scrollTo({{left:{x}, top:{y}, behavior:'instant'}});
                            return true;
                        }})()"
                    );
                    eval(&p, &restore).await?;
                }
                let shot = shot?;
                let note = if full {
                    format!(
                        "\n整页概览，文档 {width} × {height} CSS 像素。查看细节请用 ref 或 clip（从页面左上角算起的 x、y、width、height）。"
                    )
                } else {
                    String::new()
                };
                return Ok(
                    json!([{"type":"text","text":format!("{first}{note}")},{"type":"image","mimeType":"image/jpeg","data":shot["data"]}]),
                );
            }
            "click" | "type" => {
                let it = self.action_item(&p, a).await?;
                let doc = frame(&p).await?;
                let r = act(&p, tool, &it, a, &doc).await;
                let _ =
                    cdp::<rt::ReleaseObjectGroupParams>(&p, json!({"objectGroup":"filo-browser"}))
                        .await;
                r?;
                return Ok(text(format!("{}\n已操作 {}", header(&p).await?, it.label)));
            }
            _ => return Err("未知浏览器工具".into()),
        };
        Ok(text(format!("{first}\n{body}")))
    }
}
fn detail_clip(region: &V, page: &V) -> Res<V> {
    let value = |field: &str| {
        region[field]
            .as_u64()
            .ok_or("局部截图需要非负整数坐标和尺寸")
    };
    let (x, y) = (value("x")?, value("y")?);
    let (w, h) = (value("width")?, value("height")?);
    if !(1..=2000).contains(&w) || !(1..=2000).contains(&h) {
        return Err("局部截图宽高应为 1 到 2000 CSS 像素".into());
    }
    let remaining = |field: &str, from: u64| {
        let end = page[field].as_f64().unwrap_or_default().ceil() as u64;
        end.saturating_sub(from)
    };
    let width = w.min(remaining("width", x));
    let height = h.min(remaining("height", y));
    if width == 0 || height == 0 {
        return Err("局部截图起点超出文档范围".into());
    }
    Ok(json!({"x":x,"y":y,"width":width,"height":height}))
}
async fn rect(p: &Page, id: i64) -> Res<(f64, f64, f64, f64)> {
    let b = cdp::<GetBoxModelParams>(p, json!({"backendNodeId":id})).await?;
    let q = b["model"]["border"].as_array().ok_or(STALE)?;
    let nums: Vec<f64> = q.iter().filter_map(V::as_f64).collect();
    if nums.len() != 8 {
        return Err(STALE.into());
    }
    let bounds = |off: usize| {
        nums[off..]
            .iter()
            .step_by(2)
            .fold((f64::INFINITY, f64::NEG_INFINITY), |(min, max), &x| {
                (min.min(x), max.max(x))
            })
    };
    let (x, x2) = bounds(0);
    let (y, y2) = bounds(1);
    Ok((x, y, x2 - x, y2 - y))
}
const PASSWORD: &str =
    "不能代填密码。请用 ask_user（或直接告诉用户）请用户在浏览器里自己登录，登录后再继续";
const FILE: &str = "暂不支持上传文件，请让用户手动完成这一步";
async fn act(p: &Page, tool: &str, it: &tree::Item, a: &V, doc: &(String, String)) -> Res<()> {
    let backend = it.backend;
    let id = obj(p, backend).await?;
    let kind = invoke(
        p,
        &id,
        "function(){const el=this.nodeType===3 ? this.parentElement : this; return (el?.closest('label')?.control || el)?.type || ''}",
        json!([]),
    )
    .await?;
    if kind == "file" {
        return Err(FILE.into());
    }
    if tool == "type" {
        if kind == "password" {
            return Err(PASSWORD.into());
        }
        cdp::<FocusParams>(p, json!({"backendNodeId":backend})).await?;
        if !invoke(p,&id,"function(){return this===this.getRootNode().activeElement && (this.isContentEditable || this.tagName==='TEXTAREA' || this.tagName==='INPUT') && this.type!=='password'}",json!([])).await?.as_bool().unwrap_or(false){return Err("目标不是可输入的文本框".into())}
        if a["clear"] == true {
            key(p, "a", if cfg!(target_os = "macos") { 4 } else { 2 }).await?;
            key(p, "Backspace", 0).await?;
        }
        cdp::<InsertTextParams>(p, json!({"text":string(a,"text")?})).await?;
        if a["submit"] == true {
            key(p, "Enter", 0).await?;
        }
        return settle(p, doc).await;
    }
    // In a hidden tab Chrome can acknowledge input without delivering it until
    // the document has painted. Request one pixel before hit testing, never
    // activate the tab, and discard the result without adding it to history.
    if eval(p, "document.hidden").await? == true {
        cdp::<CaptureScreenshotParams>(
            p,
            json!({"format":"jpeg","quality":1,"captureBeyondViewport":false,
                "clip":{"x":0,"y":0,"width":1,"height":1,"scale":1}}),
        )
        .await?;
    }
    cdp::<ScrollIntoViewIfNeededParams>(p, json!({"backendNodeId":backend})).await?;
    let (x, y, w, h) = rect(p, backend).await?;
    let (x, y) = ((x + w / 2.).round() as i64, (y + h / 2.).round() as i64);
    // DOM hit testing uses document coordinates. Mouse events use viewport coordinates.
    let metrics = cdp::<GetLayoutMetricsParams>(p, json!({})).await?;
    let layout = &metrics["cssLayoutViewport"];
    let doc_x = x + layout["pageX"].as_i64().ok_or(STALE)?;
    let doc_y = y + layout["pageY"].as_i64().ok_or(STALE)?;
    let hit = cdp::<GetNodeForLocationParams>(p, json!({"x":doc_x,"y":doc_y})).await?;
    let other = hit["backendNodeId"].as_i64().ok_or(STALE)?;
    if other != backend {
        let actual = obj(p, other).await?;
        if invoke(
            p,
            &id,
            "function(n){return this.contains(n) || (this.nodeType===3 && this.parentElement===n)}",
            json!([{"objectId":actual}]),
        )
        .await?
            != true
        {
            let nodes = tree(p).await?;
            let n = nodes.iter().find(|n| n["backendDOMNodeId"] == other);
            return Err(format!(
                "目标被遮挡：{} {}",
                n.and_then(|n| n["role"]["value"].as_str())
                    .unwrap_or("元素"),
                n.and_then(|n| n["name"]["value"].as_str()).unwrap_or("")
            ));
        }
    }
    let double = a["double"] == true;
    let checkbox = "function(){return this.isConnected && this.tagName==='INPUT' && this.type==='checkbox' ? this.checked : null}";
    let before = if !double && kind == "checkbox" {
        invoke(p, &id, checkbox, json!([])).await?.as_bool()
    } else {
        None
    };
    for count in 1..=if double { 2 } else { 1 } {
        for ty in ["mousePressed", "mouseReleased"] {
            cdp::<DispatchMouseEventParams>(
                p,
                json!({"type":ty,"x":x,"y":y,"button":"left","clickCount":count}),
            )
            .await?;
        }
    }
    settle(p, doc).await?;
    // Never retry a click: a page may cancel the toggle or handle it itself.
    if let Some(checked) = before
        && frame(p).await?.0 == doc.0
        && invoke(p, &id, checkbox, json!([])).await?.as_bool() == Some(checked)
    {
        let state = if checked { "已选中" } else { "未选中" };
        return Err(format!(
            "点击后复选框状态未变化，仍为{state}。请检查页面状态。"
        ));
    }
    Ok(())
}
async fn key(p: &Page, k: &str, mods: i64) -> Res<()> {
    let vk = match k {
        "Enter" => 13,
        "Escape" => 27,
        "Tab" => 9,
        "Backspace" => 8,
        "Delete" => 46,
        "ArrowDown" => 40,
        "ArrowUp" => 38,
        "ArrowLeft" => 37,
        "ArrowRight" => 39,
        " " => 32,
        _ if k.len() == 1 => k.as_bytes()[0].to_ascii_uppercase() as i32,
        _ => return Err("不支持的按键".into()),
    };
    for ty in ["keyDown", "keyUp"] {
        let mut args = json!({"type":ty,"key":k,"windowsVirtualKeyCode":vk,"modifiers":mods});
        if ty == "keyDown" && mods == 0 && (k == "Enter" || k.len() == 1) {
            args["text"] = json!(if k == "Enter" { "\r" } else { k });
        }
        if ty == "keyDown" && k.eq_ignore_ascii_case("a") && matches!(mods, 2 | 4) {
            args["commands"] = json!(["selectAll"]);
        }
        cdp::<DispatchKeyEventParams>(p, args).await?;
    }
    Ok(())
}

#[cfg(test)]
mod live {
    use super::*;
    #[test]
    #[ignore = "requires a visible browser and the local fixture server"]
    fn local_browser_fixture() {
        tauri::async_runtime::block_on(async {
            let profile = tempfile::tempdir().unwrap();
            let exe = std::env::var("FILO_TEST_BROWSER").expect("browser executable path");
            let cfg = BrowserConfig::builder()
                .viewport(None)
                .disable_default_args()
                .args(["no-first-run", "no-default-browser-check"])
                .chrome_executable(exe)
                .user_data_dir(profile.path())
                .with_head()
                .port(0)
                .build()
                .unwrap();
            let (browser, mut handler) = timeout(Duration::from_secs(30), Browser::launch(cfg))
                .await
                .unwrap()
                .unwrap();
            tauri::async_runtime::spawn(
                async move { while let Some(Ok(_)) = handler.next().await {} },
            );
            let mut s = Session {
                observed: HashSet::new(),
                monitors: HashMap::new(),
                browser,
                profile: profile.path().to_owned(),
                headless: false,
                last_tab: None,
                owners: Owners::default(),
                disconnected: Arc::new(AtomicBool::new(false)),
                snapshots: HashMap::new(),
                next_ref: 0,
            };
            let url = std::env::var("FILO_TEST_URL").unwrap();
            let open = s.call("one", "open", &json!({"url":url})).await.unwrap();
            println!("{}", open[0]["text"]);
            let id = s.owners.0.keys().next().unwrap().clone();
            let a = json!({"tab_id":id});
            assert!(s.call("two", "snapshot", &a).await.is_err());
            let snapshot = s.call("one", "snapshot", &a).await.unwrap();
            assert!(
                snapshot[0]["text"]
                    .as_str()
                    .unwrap()
                    .contains("Filo browser fixture")
            );
            let lookup = |s: &Session, label: &str| {
                *s.snapshots[&id]
                    .refs
                    .iter()
                    .find(|(_, it)| it.label == label)
                    .unwrap()
                    .0
            };
            let name = lookup(&s, "textbox \"Name\"");
            let submit = lookup(&s, "button \"Submit\"");
            s.call(
                "one",
                "type",
                &json!({"tab_id":id,"ref":name,"element":"textbox Name","text":"Filo"}),
            )
            .await
            .unwrap();
            s.call(
                "one",
                "click",
                &json!({"tab_id":id,"ref":submit,"element":"button Submit"}),
            )
            .await
            .unwrap();
            let snap = s.call("one", "snapshot", &a).await.unwrap();
            assert!(snap[0]["text"].as_str().unwrap().contains("Submitted Filo"));
            assert!(
                s.call(
                    "one",
                    "click",
                    &json!({"tab_id":id,"ref":submit,"element":"button Submit"})
                )
                .await
                .is_err()
            );

            for (tool, label, args, expected) in [
                ("click", "button \"Covered button\"", json!({}), "Overlay"),
                (
                    "type",
                    "textbox \"Password\"",
                    json!({"text":"test"}),
                    "不能代填密码",
                ),
                ("click", "button \"File\"", json!({}), "暂不支持上传文件"),
            ] {
                let mut args = args;
                args["tab_id"] = json!(id);
                args["ref"] = json!(lookup(&s, label));
                args["element"] = json!(label);
                assert!(
                    s.call("one", tool, &args)
                        .await
                        .unwrap_err()
                        .contains(expected)
                );
            }
            for (tool, label, extra) in [
                ("select", "combobox \"Status\"", json!({"values":["Done"]})),
                ("click", "button \"Console error\"", json!({})),
                ("click", "button \"Request missing file\"", json!({})),
                ("click", "link \"Open new tab\"", json!({})),
            ] {
                let mut args = extra;
                args["tab_id"] = json!(id);
                args["ref"] = json!(lookup(&s, label));
                args["element"] = json!(label);
                s.call("one", tool, &args).await.unwrap();
            }
            assert!(
                s.call("one", "console", &a)
                    .await
                    .unwrap()
                    .to_string()
                    .contains("fixture error")
            );
            assert!(
                s.call("one", "network", &a)
                    .await
                    .unwrap()
                    .to_string()
                    .contains("404")
            );
            s.call("one", "wait", &json!({"tab_id":id,"text":"Submitted Filo"}))
                .await
                .unwrap();
            s.call("one", "viewport", &json!({"tab_id":id,"preset":"mobile"}))
                .await
                .unwrap();
            s.call("one", "press", &json!({"tab_id":id,"key":"Tab"}))
                .await
                .unwrap();
            s.call("one", "scroll", &json!({"tab_id":id,"direction":"down"}))
                .await
                .unwrap();
            assert_eq!(s.owners.0.len(), 2, "popup inherits its opener");
            let user = s
                .browser
                .new_page("about:blank")
                .await
                .unwrap()
                .target_id()
                .inner()
                .clone();
            s.call("two", "claim", &json!({"tab_id":user}))
                .await
                .unwrap();
            assert!(
                s.call("one", "tabs", &json!({}))
                    .await
                    .unwrap()
                    .to_string()
                    .find(&user)
                    .is_none()
            );
            s.call("two", "close", &json!({"tab_id":user}))
                .await
                .unwrap();
            let screenshot = s.call("one", "screenshot", &a).await.unwrap();
            assert!(screenshot[1]["data"].as_str().unwrap().starts_with("/9j/"));
            let tabs = s.call("one", "tabs", &json!({})).await.unwrap();
            assert!(tabs.to_string().contains(&id));
            println!(
                "Verified tabs, open, snapshot, type, click, screenshot, ownership and stale refs"
            );
            s.browser.close().await.unwrap();
            s.browser.wait().await.unwrap();
        });
    }
}
