use super::*;
use serde_json::Value;
#[derive(Clone)]
pub struct Item {
    pub backend: i64,
    pub label: String,
}
pub struct Snapshot {
    pub doc: (String, String),
    pub refs: HashMap<u64, Item>,
    pending: std::collections::VecDeque<(u64, Item, String)>,
    cursor: Option<String>,
}
impl Snapshot {
    pub fn invalidate_cursor(&mut self) {
        self.cursor = None;
        self.pending.clear();
    }
    pub fn more(&mut self, cursor: &str) -> Res<String> {
        if self.cursor.as_deref() != Some(cursor) {
            return Err("续读编号已过期，请重新获取结构树".into());
        }
        Ok(self.page())
    }
    fn page(&mut self) -> String {
        let mut text = String::new();
        let mut size = 0;
        while let Some((_, _, line)) = self.pending.front() {
            let chars = line.chars().count() + 1;
            if size + chars > 19_500 {
                break;
            }
            let (id, item, line) = self.pending.pop_front().unwrap();
            size += chars;
            text.push_str(&line);
            text.push('\n');
            self.refs.insert(id, item);
        }
        self.cursor = (!self.pending.is_empty()).then(|| uuid::Uuid::new_v4().to_string());
        if let Some(cursor) = &self.cursor {
            text.push_str(&format!(
                "已截断 {} 个节点。对同一标签页调用 snapshot，传入 cursor={cursor} 继续。",
                self.pending.len()
            ));
        }
        text
    }
}

fn abbreviated(text: &str, limit: usize) -> String {
    match text.char_indices().nth(limit) {
        Some((end, _)) => format!("{}…", &text[..end]),
        None => text.into(),
    }
}

pub fn render(
    nodes: &[Value],
    next: &mut u64,
    doc: (String, String),
    links: &HashMap<i64, String>,
) -> (Snapshot, String) {
    let by_id: HashMap<_, _> = nodes
        .iter()
        .filter_map(|n| Some((n["nodeId"].as_str()?, n)))
        .collect();
    let mut stack: Vec<_> = nodes
        .iter()
        .rev()
        .filter(|n| {
            n["parentId"]
                .as_str()
                .is_none_or(|p| !by_id.contains_key(p))
        })
        .map(|n| (n, 0usize))
        .collect();
    let mut pending = std::collections::VecDeque::new();
    while let Some((node, depth)) = stack.pop() {
        let role = node["role"]["value"].as_str().unwrap_or("");
        let name = node["name"]["value"].as_str().unwrap_or("");
        let visible = node["ignored"] != true
            && (!name.is_empty()
                || !matches!(
                    role,
                    "" | "generic" | "none" | "group" | "paragraph" | "presentation"
                ));
        if visible && let Some(backend) = node["backendDOMNodeId"].as_i64() {
            let label = format!("{role} {:?}", abbreviated(name, 1000));
            *next += 1;
            let id = *next;
            let mut line = format!("{}[{id}] {label}", "  ".repeat(depth.min(32)));
            if let Some(href) = links.get(&backend) {
                line.push_str(&format!(" href={:?}", abbreviated(href, 4000)));
            }
            if let Some(v) = node["value"].get("value") {
                line.push_str(&format!(" value={}", abbreviated(&v.to_string(), 1000)));
            }
            for prop in node["properties"].as_array().into_iter().flatten() {
                if let Some(k) = prop["name"].as_str()
                    && matches!(
                        k,
                        "level"
                            | "checked"
                            | "disabled"
                            | "expanded"
                            | "selected"
                            | "focused"
                            | "required"
                            | "invalid"
                    )
                {
                    line.push_str(&format!(" {k}={}", prop["value"]["value"]));
                }
            }
            pending.push_back((id, Item { backend, label }, abbreviated(&line, 12_000)));
        }
        for id in node["childIds"].as_array().into_iter().flatten().rev() {
            if let Some(child) = id.as_str().and_then(|id| by_id.get(id)) {
                stack.push((child, depth + usize::from(visible)));
            }
        }
    }
    let mut snapshot = Snapshot {
        doc,
        refs: HashMap::new(),
        pending,
        cursor: None,
    };
    let page = snapshot.page();
    (snapshot, page)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn real_ax_nodes_preserve_state_and_expire_refs() {
        let fixture: Value =
            serde_json::from_str(include_str!("../../../tests/fixtures/browser/ax-tree.json"))
                .unwrap();
        let nodes = fixture["nodes"].as_array().unwrap();
        let mut next = 0;
        let links = HashMap::new();
        let (one, lines) = render(nodes, &mut next, ("doc".into(), "url".into()), &links);
        assert!(lines.contains("textbox \"Name\" value=\"Filo\""));
        assert!(lines.contains("checked="));
        assert!(!lines.contains("generic \"\""));
        let (two, _) = render(nodes, &mut next, ("doc".into(), "url".into()), &links);
        assert!(one.refs.keys().all(|key| !two.refs.contains_key(key)));
        let large = vec![
            serde_json::json!({"nodeId":"1","backendDOMNodeId":1,"role":{"value":"button"},"name":{"value":"x".repeat(200)}});
            256
        ];
        let (mut paged, limited) = render(&large, &mut next, ("doc".into(), "url".into()), &links);
        assert!(limited.contains("已截断"));
        assert!(limited.chars().count() < 20000);
        let first = paged.refs.len();
        assert!(limited.contains(&format!("已截断 {} 个节点", 256 - first)));
        let cursor = paged.cursor.clone().unwrap();
        assert!(paged.more("other").is_err());
        paged.more(&cursor).unwrap();
        assert!(paged.refs.len() > first);
        assert!(paged.more(&cursor).is_err());
        while let Some(cursor) = paged.cursor.clone() {
            paged.more(&cursor).unwrap();
        }
        assert_eq!(paged.refs.len(), 256);
    }
}
