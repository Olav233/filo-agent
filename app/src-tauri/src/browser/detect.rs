use serde::Serialize;
use std::path::{Path, PathBuf};

#[derive(Clone, Serialize)]
pub struct Installation {
    pub name: &'static str,
    pub path: PathBuf,
}

fn collect(candidates: Vec<Installation>) -> Vec<Installation> {
    candidates
        .into_iter()
        .filter(|b| b.path.is_file())
        .collect()
}
pub fn installations(_data: &Path) -> Vec<Installation> {
    let mut out = Vec::new();
    #[cfg(target_os = "macos")]
    {
        let mut roots = vec![PathBuf::from("/Applications")];
        if let Some(home) = std::env::var_os("HOME") {
            roots.push(PathBuf::from(home).join("Applications"));
        }
        for name in [
            "Google Chrome",
            "Microsoft Edge",
            "Brave Browser",
            "Chromium",
        ] {
            for root in &roots {
                out.push(Installation {
                    name,
                    path: root.join(format!("{name}.app/Contents/MacOS/{name}")),
                });
            }
        }
        out.push(Installation {
            name: "Chrome for Testing",
            path: super::fetch::executable(
                &_data.join("chrome-for-testing").join(super::fetch::VERSION),
            ),
        });
    }
    #[cfg(windows)]
    for (name, sub, roots) in [
        (
            "Google Chrome",
            r"Google\Chrome\Application\chrome.exe",
            &["ProgramFiles", "ProgramFiles(x86)", "LocalAppData"][..],
        ),
        (
            "Microsoft Edge",
            r"Microsoft\Edge\Application\msedge.exe",
            &["ProgramFiles(x86)", "ProgramFiles"][..],
        ),
        (
            "Brave Browser",
            r"BraveSoftware\Brave-Browser\Application\brave.exe",
            &["ProgramFiles", "LocalAppData"][..],
        ),
    ] {
        for root in roots.iter().filter_map(std::env::var_os) {
            out.push(Installation {
                name,
                path: PathBuf::from(root).join(sub),
            });
        }
    }
    collect(out)
}
pub fn choose(list: &[Installation], preferred: Option<&Path>) -> Option<Installation> {
    list.iter()
        .find(|b| Some(b.path.as_path()) == preferred)
        .or_else(|| list.first())
        .cloned()
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn available_paths_and_preference() {
        let tmp = tempfile::tempdir().unwrap();
        let entries = ["missing", "Chrome", "Edge"].map(|name| Installation {
            name,
            path: tmp.path().join(name),
        });
        for entry in &entries[1..] {
            std::fs::File::create(&entry.path).unwrap();
        }
        let list = collect(entries.to_vec());
        assert_eq!(choose(&list, None).unwrap().name, "Chrome");
        assert_eq!(choose(&list, Some(&entries[2].path)).unwrap().name, "Edge");
    }
}
