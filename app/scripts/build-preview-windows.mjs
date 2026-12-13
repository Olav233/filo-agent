// A self-contained x64 desktop folder. The two child processes live beside the host.
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const app = fileURLToPath(new URL("../", import.meta.url));
const project = resolve(app, "..");
const tauri = join(app, "src-tauri");
const target = process.env.FILO_WINDOWS_TARGET || "x86_64-pc-windows-msvc";
if (!["x86_64-pc-windows-msvc","x86_64-pc-windows-gnu"].includes(target)) throw new Error("Expected a Windows x64 target");
const output = resolve(process.argv[2] || join(project, "artifacts", "Filo Windows Preview"));
if (existsSync(output)) throw new Error("The destination already exists: " + output);
const read = path => JSON.parse(readFileSync(join(tauri, path), "utf8"));
const run = (tool, args, overrides = {}) => execFileSync(tool, args, {
  cwd:app, env:{ ...process.env, ...overrides }, stdio:"inherit",
});
const config = read("tauri.preview.conf.json");
const desktop = read("tauri.conf.json");
config.productName = "Filo Core Preview";
config.app.windows = [{ ...desktop.app.windows[0], label:"preview", title:config.productName }];
const capability = config.app.security.capabilities[0];
capability.permissions.push("core:window:allow-start-dragging", "core:window:allow-request-user-attention",
  ...read("capabilities/default.json").permissions
    .filter(entry => entry === "opener:default" || entry.identifier === "opener:allow-open-path"));
config.app.security.capabilities.push(read("capabilities/window-monitor.json"));
const bun = process.execPath;
if (!process.versions.bun) throw new Error("Run the script with Bun.");
let driver = process.env.FILO_PREVIEW_CUA_DRIVER;
if (!driver) {
  if (process.platform !== "win32" || process.arch !== "x64") {
    throw new Error("Cross builds require FILO_PREVIEW_CUA_DRIVER for Windows x64.");
  }
  run(bun, ["scripts/prepare-cua.js"]);
  driver = join(tauri, ".cua-runtime", "0.73.1", "windows-x86_64", "cua-driver.exe");
}
if (!existsSync(driver)) throw new Error("Missing the Windows x64 driver");
mkdirSync(dirname(output), { recursive:true });
const stage = mkdtempSync(join(dirname(output), ".filo-windows-"));
const bundle = join(stage, "bundle");
const web = join(stage, "web");
const agentTarget = resolve(process.env.FILO_PREVIEW_AGENT_TARGET_DIR || join(stage, "agent-target"));
const hostTarget = resolve(process.env.FILO_PREVIEW_HOST_TARGET_DIR || join(stage, "host-target"));
const build = ["build", "--target", target, "--locked", "--profile", "dev"];
try {
  mkdirSync(bundle);
  run(bun, ["node_modules/vite/bin/vite.js", "build", "--mode", "core-desktop", "--outDir", web, "--base", "./"]);
  config.build.frontendDist = web;
  run("cargo", [...build, "--manifest-path", join(project, "agent", "Cargo.toml"), "-p", "filo-agent", "--bin", "filo-agent"],
    { CARGO_TARGET_DIR:agentTarget });
  run(bun, ["build", join(project, "core", "main.js"), "--compile", "--target=bun-windows-x64",
    "--no-compile-autoload-dotenv", "--outfile", join(bundle, "filo-core.exe")]);
  run("cargo", [...build, "--manifest-path", join(tauri, "Cargo.toml"), "--features", "desktop-preview", "--bin", "filo-preview"],
    { CARGO_TARGET_DIR:hostTarget, TAURI_CONFIG:JSON.stringify(config) });
  copyFileSync(join(agentTarget, target, "debug", "filo-agent.exe"), join(bundle, "filo-agent.exe"));
  copyFileSync(join(hostTarget, target, "debug", "filo-preview.exe"), join(bundle, "Filo.exe"));
  // The GNU WebView2 bindings use the loader DLL supplied by webview2-com-sys.
  if (target.endsWith("-gnu")) {
    copyFileSync(join(hostTarget, target, "debug", "WebView2Loader.dll"), join(bundle, "WebView2Loader.dll"));
  }
  copyFileSync(join(tauri, "icons", "icon.ico"), join(bundle, "filo-launcher-rounded.ico"));
  copyFileSync(join(tauri, "notices", "pi-LICENSE.txt"), join(bundle, "pi-LICENSE.txt"));
  const drivers = join(bundle, "cua-runtime", "windows-x86_64");
  mkdirSync(drivers, { recursive:true });
  copyFileSync(driver, join(drivers, "cua-driver.exe"));
  copyFileSync(join(tauri, "notices", "cua-driver-LICENSE.txt"), join(drivers, "LICENSE.txt"));
  renameSync(bundle, output);
  console.log(output);
} finally {
  rmSync(stage, { recursive:true, force:true });
}
