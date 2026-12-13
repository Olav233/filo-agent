// Fetch once on the build machine. Filo ships the native driver and its license.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { sign, signingIdentity, identityProblem } from "./signing.js";

const version = "0.73.1";
const mac = process.platform === "darwin";
const target = mac ? "darwin-universal" : process.platform === "win32" && { x64: "windows-x86_64", arm64: "windows-arm64" }[process.arch];
const hashes = {
  "darwin-universal": "f0a9e8fbce21c20f05337408b54861b9172656ae299a68b4ac8984d856f1efa3",
  "windows-x86_64": "7a8ce0f05b86f4af8d5e13daa266acd7da3f7a926c88541187fe8937e1428ad9",
  "windows-arm64": "4e808b230086d2bf74c6efb5abadf24b4d770ae8f477a774547ecd09f3c5af33",
};
if (!target || !hashes[target]) throw new Error("Cua 打包当前支持 macOS 与 Windows。");
const executable = mac ? "cua-driver" : "cua-driver.exe";
const root = fileURLToPath(new URL(`../src-tauri/.cua-runtime/${version}/`, import.meta.url));
const driver = join(root, target, executable);
if (!existsSync(driver)) {
  mkdirSync(root, { recursive: true });
  const stage = mkdtempSync(join(root, ".prepare-"));
  const work = mkdtempSync(join(tmpdir(), "filo-cua-"));
  try {
    const asset = `cua-driver-rs-${version}-${target}-binary.${mac ? "tar.gz" : "zip"}`;
    const archive = process.env.FILO_CUA_ARCHIVE || join(work, asset);
    if (!process.env.FILO_CUA_ARCHIVE) execFileSync(mac ? "curl" : "curl.exe", ["-fLsS", "--retry", "3", "-o", archive, `https://github.com/trycua/cua/releases/download/cua-driver-rs-v${version}/${asset}`], { stdio: "inherit" });
    const hash = createHash("sha256");
    for await (const chunk of Bun.file(archive).stream()) hash.update(chunk);
    if (hash.digest("hex") !== hashes[target]) throw new Error("Cua Driver 发行包校验失败。");
    execFileSync("tar", ["-xf", archive, "-C", work]);
    const entry = readdirSync(work, { recursive: true, withFileTypes: true }).find(e => e.isFile() && e.name === executable);
    if (!entry) throw new Error("Cua 发行包缺少驱动。");
    copyFileSync(join(entry.parentPath, entry.name), join(stage, executable));
    if (mac) chmodSync(join(stage, executable), 0o755);
    try { renameSync(stage, dirname(driver)); } catch (err) { if (!existsSync(driver)) throw err; }
  } finally { rmSync(stage, { recursive: true, force: true }); rmSync(work, { recursive: true, force: true }); }
}
if (mac) {
  const identity = signingIdentity();
  if (identity) {
    const problem = identityProblem(identity);
    if (problem) throw new Error(problem);
    sign([driver], identity);
  }
}
