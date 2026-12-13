// BEGIN PINNED
pub const VERSION: &str = "158.0.8127.107";
const ARM64_SHA: &str = "e4d6b2ed13ff288fc7500bb6e7398a20c173e74457f8514c0fb930811952f300";
const ARM64_SIZE: u64 = 200359156;
const X64_SHA: &str = "49db2fdd120d18f9ca856ddffd1c99e4308ae839e52898c44e1652b0b65a686e";
const X64_SIZE: u64 = 213038890;
// END PINNED

use super::*;
use serde_json::{Value, json};
use std::{fs, process::Stdio, sync::Mutex as StdMutex};
use tokio::process::Command;

const OFFICIAL: &str = "https://storage.googleapis.com/chrome-for-testing-public";
fn artifact() -> (&'static str, &'static str, u64) {
    if cfg!(target_arch = "aarch64") {
        ("mac-arm64", ARM64_SHA, ARM64_SIZE)
    } else {
        ("mac-x64", X64_SHA, X64_SIZE)
    }
}
pub fn executable(version_dir: &Path) -> PathBuf {
    version_dir.join(format!(
        "chrome-{}/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
        artifact().0
    ))
}
struct Download {
    cancel: watch::Sender<bool>,
    received: u64,
}
static ACTIVE: StdMutex<Option<Download>> = StdMutex::new(None);
pub fn status(app: &AppHandle) -> Res<Value> {
    let active = ACTIVE.lock().map_err(err)?;
    let source =
        fs::read_to_string(config(app)?.join("browser.source")).unwrap_or_else(|_| OFFICIAL.into());
    Ok(
        json!({"source":source,"active":active.is_some(),"received":active.as_ref().map(|d|d.received).unwrap_or(0),"total":artifact().2,"installed":executable(&data(app)?.join("chrome-for-testing").join(VERSION)).is_file()}),
    )
}
#[tauri::command]
pub fn browser_download_status(app: AppHandle) -> Res<Value> {
    status(&app)
}
#[tauri::command]
pub fn browser_cancel_download() {
    if let Some(d) = ACTIVE.lock().unwrap().as_ref() {
        d.cancel.send_replace(true);
    }
}
async fn verify(path: &Path, expected: &str) -> Res<()> {
    let output = Command::new("/usr/bin/shasum")
        .args(["-a", "256"])
        .arg(path)
        .kill_on_drop(true)
        .output()
        .await
        .map_err(err)?;
    if !output.status.success()
        || String::from_utf8_lossy(&output.stdout)
            .split_whitespace()
            .next()
            != Some(expected)
    {
        return Err("浏览器下载文件 SHA-256 校验失败".into());
    }
    Ok(())
}
async fn install(root: &Path, source: &str) -> Res<()> {
    let (platform, sha, size) = artifact();
    let dest = root.join(VERSION);
    if executable(&dest).is_file() {
        return Ok(());
    }
    fs::create_dir_all(root).map_err(err)?;
    let staging = tempfile::Builder::new()
        .prefix(".download-")
        .tempdir_in(root)
        .map_err(err)?;
    let archive = staging.path().join("chrome.zip");

    let url = format!(
        "{}/{VERSION}/{platform}/chrome-{platform}.zip",
        source.trim_end_matches('/')
    );
    let mut curl = Command::new("/usr/bin/curl")
        .args([
            "--disable",
            "--fail",
            "--location",
            "--silent",
            "--show-error",
            "--proto",
            "=https",
            "--proto-redir",
            "=https",
            "--connect-timeout",
            "20",
            "--max-time",
            "1800",
            "--output",
        ])
        .arg(&archive)
        .arg("--")
        .arg(url)
        .stdout(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .map_err(err)?;
    loop {
        tokio::select! {
            status=curl.wait()=>{if !status.map_err(err)?.success(){return Err("浏览器下载失败，请检查下载源和网络".into());}break;}
            _=tokio::time::sleep(Duration::from_millis(200))=>{
                let received=fs::metadata(&archive).map(|m|m.len()).unwrap_or(0);
                if received>size{return Err("下载大小与固定版本不符".into());}
                if let Some(active)=ACTIVE.lock().unwrap().as_mut(){active.received=received;}
            }
        }
    }
    finish(staging, &dest, sha).await
}
async fn finish(staging: tempfile::TempDir, dest: &Path, sha: &str) -> Res<()> {
    let archive = staging.path().join("chrome.zip");
    let unpack = staging.path().join("unpack");
    verify(&archive, sha).await?;
    fs::create_dir(&unpack).map_err(err)?;
    let status = Command::new("/usr/bin/ditto")
        .args(["-x", "-k"])
        .arg(&archive)
        .arg(&unpack)
        .kill_on_drop(true)
        .status()
        .await
        .map_err(err)?;
    if !status.success() || !executable(&unpack).is_file() {
        return Err("浏览器解压失败或缺少可执行文件".into());
    }
    fs::rename(unpack, dest).map_err(err)
}
#[tauri::command]
pub async fn browser_download(app: AppHandle, source: String) -> Res<()> {
    let source = source.trim().trim_end_matches('/');
    let url = tauri::Url::parse(source).map_err(err)?;
    if url.scheme() != "https"
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err("请输入 HTTPS 下载源地址".into());
    }
    let root = data(&app)?.join("chrome-for-testing");
    let (cancel, mut rx) = watch::channel(false);
    {
        let mut slot = ACTIVE.lock().map_err(err)?;
        if slot.is_some() {
            return Err("正在下载浏览器".into());
        }
        settings::write(&config(&app)?.join("browser.source"), source.as_bytes())?;
        *slot = Some(Download {
            cancel,
            received: 0,
        });
    }
    let result =
        tokio::select! {biased;_=rx.changed()=>Err("已取消下载".into()),r=install(&root,source)=>r};
    *ACTIVE.lock().unwrap() = None;
    result
}
#[tauri::command]
pub async fn browser_delete_download(app: AppHandle) -> Res<()> {
    stop().await;
    let _session = SESSION.lock().await;
    let active = ACTIVE.lock().map_err(err)?;
    if active.is_some() {
        return Err("请先取消下载".into());
    }
    let path = data(&app)?.join("chrome-for-testing").join(VERSION);
    if path.exists() {
        fs::remove_dir_all(path).map_err(err)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn invalid_digest_discards_staging_before_install() {
        let tmp = tempfile::tempdir().unwrap();
        let staging = tempfile::tempdir_in(tmp.path()).unwrap();
        let path = staging.path().to_owned();
        fs::write(path.join("chrome.zip"), b"fixture").unwrap();
        let dest = tmp.path().join("install");
        let e = tauri::async_runtime::block_on(finish(staging, &dest, artifact().1)).unwrap_err();
        assert!(e.contains("SHA-256"));
        assert!(!path.exists() && !dest.exists());
    }
    #[test]
    #[ignore = "downloads the pinned browser and launches it with a disposable profile"]
    fn install_and_launch() {
        tauri::async_runtime::block_on(async {
            let data = tempfile::tempdir().unwrap();
            let root = data.path().join("chrome-for-testing");
            let source =
                std::env::var("FILO_TEST_BROWSER_SOURCE").unwrap_or_else(|_| OFFICIAL.into());
            install(&root, &source).await.unwrap();
            let file = executable(&root.join(VERSION));
            let config = BrowserConfig::builder()
                .disable_default_args()
                .args(["no-first-run", "no-default-browser-check"])
                .chrome_executable(file)
                .user_data_dir(data.path().join("profile"))
                .with_head()
                .port(0)
                .build()
                .unwrap();
            let (mut browser, mut handler) =
                timeout(Duration::from_secs(30), Browser::launch(config))
                    .await
                    .unwrap()
                    .unwrap();
            tauri::async_runtime::spawn(
                async move { while let Some(Ok(_)) = handler.next().await {} },
            );
            let product = browser.version().await.unwrap().product;
            println!("Downloaded, verified, extracted and launched {product}");
            assert!(product.ends_with(VERSION));
            browser.close().await.unwrap();
            browser.wait().await.unwrap();
        });
    }
}
