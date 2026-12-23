// State and actions behind 设置 → 浏览器与电脑操作 → 浏览器操控 (src-tauri/src/browser/settings.rs, fetch.rs).
// Shared by the row's switch in SettingsDialog.vue and the details in BrowserSettings.vue.
import { reactive } from "vue";
import { invoke } from "@tauri-apps/api/core";
import { windows } from "./platform.js";

export const SOURCES = [
  ["https://storage.googleapis.com/chrome-for-testing-public", "Google"],
  ["https://registry.npmmirror.com/-/binary/chrome-for-testing", "npmmirror"],
];

export const browser = reactive({
  settings: null, // { enabled, browsers: [{ name, path }], selected, profile, profileChoice }
  choosingProfile: false,
  download: null, // { source, active, received, total, installed }; null on Windows
  source: "",
  busy: false,
  error: "",
});

let timer = 0;
function stopPolling() { clearInterval(timer); timer = 0; }

async function pollDownload() {
  const was = browser.download?.active;
  browser.download = await invoke("browser_download_status");
  if (!browser.source) browser.source = browser.download.source || SOURCES[0][0];
  // Reopening the page during a download picks the progress up again.
  if (browser.download.active && !timer) startPolling();
  if (was && !browser.download.active) {
    stopPolling();
    // A finished download adds Chrome for Testing to the detected browsers.
    browser.settings = await invoke("browser_settings");
  }
}
function startPolling() {
  stopPolling();
  timer = setInterval(() => pollDownload().catch(fail), 300);
}

function fail(cause) { browser.error = String(cause); }

export async function refreshBrowser() {
  browser.settings = await invoke("browser_settings");
  if (!windows) await pollDownload();
}

async function run(command, args = {}) {
  browser.busy = true;
  browser.error = "";
  try {
    await invoke(command, args);
    await refreshBrowser();
    return true;
  } catch (cause) {
    fail(cause);
    return false;
  } finally {
    browser.busy = false;
  }
}

export const loadBrowser = () => refreshBrowser().catch(fail);
export async function setBrowserEnabled(enabled, profile) {
  if (browser.busy) return false;
  if (enabled && browser.settings?.profileChoice === "pending" && !profile) {
    browser.error = "";
    browser.choosingProfile = true;
    return false;
  }
  const saved = await run("browser_enable", { enabled, ...(profile ? { profile } : {}) });
  if (saved) browser.choosingProfile = false;
  return saved;
}
export function cancelProfileChoice() {
  browser.choosingProfile = false;
  browser.error = "";
}
export const chooseBrowser = path => run("browser_choose", { path });
export const openBrowser = () => run("browser_open");
export const clearBrowserData = () => run("browser_clear");
export const deleteDownloadedBrowser = () => run("browser_delete_download");
export const cancelBrowserDownload = () => invoke("browser_cancel_download").catch(fail);

export async function downloadBrowser() {
  browser.error = "";
  const pending = invoke("browser_download", { source: browser.source });
  // The command resolves when the download ends; poll for progress meanwhile.
  startPolling();
  try { await pending; } catch (cause) { if (!String(cause).includes("已取消下载")) fail(cause); }
  finally { stopPolling(); }
  await refreshBrowser().catch(fail);
}

export function stopBrowserPolling() { stopPolling(); }

/** Where a browser is installed, as people see it: the .app bundle on macOS, the folder on Windows. */
export function installLocation(path) {
  const app = /^(.*?\.app)(\/|$)/.exec(path || "");
  if (app) return app[1];
  return (path || "").replace(/[\\/][^\\/]*$/, "");
}
