import { fileURLToPath } from "node:url";

if (process.platform === "win32") {
  process.env.CARGO_TARGET_DIR ||= fileURLToPath(new URL("../src-tauri/target/", import.meta.url));
  await import("@tauri-apps/cli/tauri.js");
} else {
  process.argv.splice(2, 0, "--tauri");
  await import("./build-macos.js");
}
