// The code-signing identity for macOS builds: FILO_SIGNING_IDENTITY or
// APPLE_SIGNING_IDENTITY when set, else the local identity in the signing
// keychain made by scripts/setup-signing.sh, else none (ad-hoc: macOS permissions
// reset on every build).
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

export const LOCAL_IDENTITY = "Filo Agent Local Signing";
export const SIGNING_KEYCHAIN = process.env.FILO_SIGNING_KEYCHAIN || join(homedir(), "Library/Keychains/filo-signing.keychain-db");
export const SETUP_HINT = "运行 bash scripts/setup-signing.sh 创建或修复本地签名身份。";

export function signingIdentity() {
  if (process.platform !== "darwin") return null;
  const named = process.env.FILO_SIGNING_IDENTITY || process.env.APPLE_SIGNING_IDENTITY;
  if (named && named !== "-") return named;
  if (!existsSync(SIGNING_KEYCHAIN)) return null;
  // The signing keychain has an empty password; it locks again after a restart.
  spawnSync("/usr/bin/security", ["unlock-keychain", "-p", "", SIGNING_KEYCHAIN]);
  try {
    const list = execFileSync("/usr/bin/security", ["find-identity", "-p", "codesigning", SIGNING_KEYCHAIN], { encoding: "utf8" });
    // By hash: the name alone could also match an older copy in another keychain.
    return list.match(new RegExp(`\\b([0-9A-F]{40}) "${LOCAL_IDENTITY}"`))?.[1] ?? null;
  } catch { return null; }
}

/** Why `identity` cannot sign right now (codesign's message), or null when it can. */
export function identityProblem(identity) {
  const dir = mkdtempSync(join(tmpdir(), "filo-sign-"));
  try {
    copyFileSync("/usr/bin/true", join(dir, "probe"));
    const r = spawnSync("/usr/bin/codesign", ["--force", "--sign", identity, join(dir, "probe")], { encoding: "utf8" });
    return r.status === 0 ? null : (r.stderr || "").trim().split("\n").pop() || "codesign 失败";
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

/** The signing authority of `path`: its certificate name, "adhoc", or null. */
export function authorityOf(path) {
  // codesign prints the details on stderr.
  const { stderr = "" } = spawnSync("/usr/bin/codesign", ["-dvv", path], { encoding: "utf8" });
  return /Signature=adhoc/.test(stderr) ? "adhoc" : stderr.match(/^Authority=(.+)$/m)?.[1] ?? null;
}

/** Sign with `identity` unless already signed by `name`. Nested code first. */
export function sign(paths, identity, name = LOCAL_IDENTITY) {
  let changed = false; // re-signing nested code breaks the seal of what contains it
  for (const path of paths) {
    if (!changed && authorityOf(path) === name) continue;
    execFileSync("/usr/bin/codesign", ["--force", "--sign", identity, path], { stdio: "inherit" });
    changed = true;
  }
}
