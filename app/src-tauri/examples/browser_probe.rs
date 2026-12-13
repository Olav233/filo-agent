//! Run on macOS with Chrome and on Windows with Edge:
//! cargo run --locked --example browser_probe -- "<absolute browser executable path>"
use chromiumoxide::cdp::browser_protocol::accessibility::GetFullAxTreeParams;
use chromiumoxide::{Browser, BrowserConfig, Page};
use futures_util::StreamExt;
use std::error::Error;
use std::path::PathBuf;
use std::time::Duration;
use tokio::time::timeout;

type ProbeResult<T> = Result<T, Box<dyn Error>>;

async fn button_in_tree(page: &Page, label: &str) -> ProbeResult<()> {
    let tree = page.execute(GetFullAxTreeParams::default()).await?;
    for node in &tree.result.nodes {
        let role = node.role.as_ref().and_then(|r| r.value.as_ref());
        let name = node.name.as_ref().and_then(|n| n.value.as_ref());
        if !node.ignored
            && node.backend_dom_node_id.is_some()
            && role.and_then(|v| v.as_str()) == Some("button")
            && name.and_then(|v| v.as_str()) == Some(label)
        {
            println!(
                "AX tree ({} nodes): button {label:?}",
                tree.result.nodes.len()
            );
            return Ok(());
        }
    }
    Err(format!("Expected button {label:?} in the accessibility tree").into())
}

async fn probe(browser: &Browser) -> ProbeResult<()> {
    let version = browser.version().await?;
    println!("{} on {}", version.product, std::env::consts::OS);
    let page = browser.new_page("data:text/html,<title>Filo browser probe</title><button onclick=\"if(event.isTrusted)this.textContent='Clicked'\">Click me</button>").await?;
    button_in_tree(&page, "Click me").await?;
    page.find_element("button").await?.click().await?;
    button_in_tree(&page, "Clicked").await
}

fn main() -> ProbeResult<()> {
    let executable = PathBuf::from(
        std::env::args_os()
            .nth(1)
            .ok_or("Supply a browser executable")?,
    );
    if !executable.is_absolute() || !executable.is_file() {
        return Err("Supply the absolute path of an installed browser executable".into());
    }
    let profile = tempfile::Builder::new()
        .prefix("filo-browser-probe-")
        .tempdir()?;
    let config = BrowserConfig::builder()
        .disable_default_args()
        .args(["no-first-run", "no-default-browser-check"])
        .chrome_executable(executable)
        .user_data_dir(profile.path())
        .with_head()
        .port(0)
        .build()?;
    tauri::async_runtime::block_on(async {
        let (mut browser, mut handler) = timeout(Duration::from_secs(30), Browser::launch(config))
            .await
            .map_err(
                |_| "Browser launch / CDP WebSocket connection timed out after 30 seconds",
            )??;
        let events = tauri::async_runtime::spawn(async move {
            while let Some(event) = handler.next().await {
                event?;
            }
            chromiumoxide::Result::<()>::Ok(())
        });
        let result = timeout(Duration::from_secs(30), probe(&browser)).await;
        timeout(Duration::from_secs(10), async {
            browser.close().await?;
            browser.wait().await?;
            events.await??;
            ProbeResult::Ok(())
        })
        .await??;
        result?
    })
}
