// The notes half of the project map, <project>/.filo/context.md (desktop/project-map.js has the
// format and builds the map). The app writes the 最近任务 section when a requirement ends, and
// Settings reads and saves the whole file for the user to edit.
use std::fs;
use std::path::{Path, PathBuf};

const FILE: &str = ".filo/context.md";
const TASKS: &str = "## 最近任务";
const KEEP_TASKS: usize = 5;
const MAX_BYTES: usize = 64 * 1024;
const HEADER: &str = "<!-- Filo 项目地图：项目主控在任务结束时更新前三节，app 记录「最近任务」。可以手动编辑；每节的 filo:commit 用来判断内容是否过期。 -->";

fn project_dir(path: &str) -> Result<PathBuf, String> {
    let dir = PathBuf::from(path.trim());
    if !dir.is_absolute() || !dir.is_dir() {
        return Err(format!("项目目录不存在：{path}"));
    }
    Ok(dir)
}

/// The notes text with `entry` added at the top of 最近任务, which keeps its newest entries.
pub(crate) fn with_task(text: &str, entry: &str) -> String {
    let lines: Vec<&str> = text.lines().collect();
    let start = lines.iter().position(|l| l.trim_end() == TASKS);
    let (before, old, after): (Vec<&str>, Vec<&str>, Vec<&str>) = match start {
        Some(i) => {
            let end = lines[i + 1..]
                .iter()
                .position(|l| l.starts_with("## "))
                .map_or(lines.len(), |n| i + 1 + n);
            (
                lines[..i].to_vec(),
                lines[i + 1..end].to_vec(),
                lines[end..].to_vec(),
            )
        }
        None => (lines.clone(), Vec::new(), Vec::new()),
    };
    let mut tasks = vec![entry.to_string()];
    tasks.extend(
        old.iter()
            .filter(|l| l.starts_with("- "))
            .map(|l| l.to_string())
            .take(KEEP_TASKS - 1),
    );
    let mut out: Vec<String> = before.iter().map(|l| l.to_string()).collect();
    if out.is_empty() {
        out.push(HEADER.into());
    }
    while out.last().is_some_and(|l| l.trim().is_empty()) {
        out.pop();
    }
    out.push(String::new());
    out.push(TASKS.into());
    out.extend(tasks);
    if !after.is_empty() {
        out.push(String::new());
        out.extend(after.iter().map(|l| l.to_string()));
    }
    out.join("\n") + "\n"
}

/// One 最近任务 line: date, title and the first few changed files (relative to the project).
pub(crate) fn task_line(date: &str, title: &str, files: &[String], root: &Path) -> String {
    let title: String = title
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .take(60)
        .collect();
    let rel: Vec<String> = files
        .iter()
        .map(|f| {
            Path::new(f)
                .strip_prefix(root)
                .map(|p| p.to_string_lossy().into_owned())
                .unwrap_or_else(|_| f.clone())
        })
        .collect();
    let shown: Vec<String> = rel.iter().take(6).map(|f| format!("`{f}`")).collect();
    let more = if rel.len() > 6 {
        format!(" 等 {} 个", rel.len())
    } else {
        String::new()
    };
    if shown.is_empty() {
        format!("- {date} {title}")
    } else {
        format!("- {date} {title} — {}{more}", shown.join(", "))
    }
}

#[tauri::command]
pub(crate) async fn record_project_task(
    path: String,
    title: String,
    files: Vec<String>,
) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let dir = project_dir(&path)?;
        let file = dir.join(FILE);
        let text = fs::read_to_string(&file).unwrap_or_default();
        let date = chrono::Local::now().format("%Y-%m-%d").to_string();
        let next = with_task(&text, &task_line(&date, &title, &files, &dir));
        fs::create_dir_all(dir.join(".filo")).map_err(|e| format!("无法创建 .filo：{e}"))?;
        fs::write(&file, next).map_err(|e| format!("无法写入项目地图：{e}"))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub(crate) fn read_project_context(path: String) -> Result<String, String> {
    let file = project_dir(&path)?.join(FILE);
    match fs::read_to_string(&file) {
        Ok(text) => Ok(text),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(String::new()),
        Err(e) => Err(format!("无法读取项目地图：{e}")),
    }
}

#[tauri::command]
pub(crate) fn save_project_context(path: String, content: String) -> Result<(), String> {
    if content.len() > MAX_BYTES {
        return Err("项目地图太长，请精简到 64 KB 以内。".into());
    }
    let dir = project_dir(&path)?;
    fs::create_dir_all(dir.join(".filo")).map_err(|e| format!("无法创建 .filo：{e}"))?;
    let text = if content.trim().is_empty() {
        String::new()
    } else {
        content.trim_end().to_string() + "\n"
    };
    fs::write(dir.join(FILE), text).map_err(|e| format!("无法保存项目地图：{e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recent_tasks_keep_the_newest_and_other_sections() {
        let root = Path::new("/p");
        let line = |n: usize| {
            task_line(
                "2026-12-07",
                &format!("任务 {n}"),
                &["/p/src/a.js".into()],
                root,
            )
        };
        assert_eq!(line(1), "- 2026-12-07 任务 1 — `src/a.js`");
        let mut text =
            format!("{HEADER}\n\n## 约定\n<!-- filo:commit abc -->\n- 样式写在 `src/style.css`\n");
        for n in 0..10 {
            text = with_task(&text, &line(n));
        }
        let tasks: Vec<&str> = text.lines().filter(|l| l.starts_with("- 2026")).collect();
        assert_eq!(tasks.len(), KEEP_TASKS);
        assert!(
            tasks[0].contains("任务 9")
                && tasks[KEEP_TASKS - 1].contains(&format!("任务 {}", 10 - KEEP_TASKS))
        );
        assert!(text.contains("## 约定\n<!-- filo:commit abc -->\n- 样式写在 `src/style.css`"));
        // A section after 最近任务 survives too.
        let more = with_task(
            &(text.clone() + "\n## 注意事项\n- 不要改 `dist/`\n"),
            &line(10),
        );
        assert!(more.ends_with("## 注意事项\n- 不要改 `dist/`\n"));
        assert!(with_task("", &line(0)).starts_with(HEADER));
        let many: Vec<String> = (0..9).map(|n| format!("/p/f{n}.js")).collect();
        assert!(task_line("d", "t", &many, root).ends_with("`f5.js` 等 9 个"));
    }
}
