// Shared entry for the universal release and package.json's Tauri CLI passthrough.
import { execFileSync, spawnSync } from "node:child_process";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { SETUP_HINT, identityProblem, signingIdentity } from "./signing.js";
import { bundleStamp, resetIfBundled } from "./macos-permissions.js";

const passthrough = process.argv[2] === "--tauri";
const args = passthrough ? process.argv.slice(3) : ["build", "--target", "universal-apple-darwin", ...process.argv.slice(2)];
const bundling = process.platform === "darwin" && ["build", "bundle"].includes(args[0]) &&
  !args.some(arg => ["--help", "-h", "--version", "-V", "--no-bundle"].includes(arg));
const env = { ...process.env };
let app, before;

if (bundling) {
  const cwd = fileURLToPath(new URL("../src-tauri/", import.meta.url));
  const metadata = JSON.parse(execFileSync("cargo", ["metadata", "--format-version=1", "--no-deps", "--offline"], { cwd, encoding: "utf8" }));
  const targetArg = args.findIndex(arg => arg === "--target" || arg === "-t");
  const target = targetArg >= 0 ? args[targetArg + 1] : args.find(arg => arg.startsWith("--target="))?.slice(9) || env.CARGO_BUILD_TARGET || "";
  const profile = args.includes("--debug") || args.includes("-d") ? "debug" : "release";
  app = join(metadata.target_directory, basename(target || ""), profile, "bundle/macos/Filo Agent.app");
  before = bundleStamp(app);
}

if (!passthrough) {
  const identity = signingIdentity();
  if (identity) {
    const problem = identityProblem(identity);
    if (problem) {
      console.error(`签名身份不可用：${problem}\n${SETUP_HINT}`);
      process.exit(1);
    }
    env.APPLE_SIGNING_IDENTITY = identity;
  } else console.warn(`没有找到本地签名身份，将使用临时签名。 ${SETUP_HINT}`);
}

const build = spawnSync("bunx", ["tauri", ...args], { stdio: "inherit", env });
if (build.error) console.error(build.error.message);
if (build.status !== 0) process.exit(build.status ?? 1);
if (app) resetIfBundled(app, before, build.status);
