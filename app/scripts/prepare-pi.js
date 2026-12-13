// Prepare the upstream Bun releases at build time. The app never downloads pi.
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const version = "1.7.0";
const windows = process.platform === "win32";
const checksums = windows ? {
  aarch64: ["arm64", "603d4eb1b85a233ba395aa0166c53fc219df56680a85332f0bdbfef0c98967f4"],
  x86_64: ["x64", "e98bb945fb7f6917a4bea1956759ce9faf07cf6bdd8c42bfef521eccf2276a17"],
} : {
  aarch64: ["arm64", "ff95a9ae160a55bb0417b35031a86c3fa52b39216999fba540b53568f2efc6eb"],
  x86_64: ["x64", "427d03ed20d14ddeddbe610f56cc7a493f5880f5800e0ecae174284a0a9c4691"],
};
const root = fileURLToPath(new URL("../src-tauri/.pi-runtime/", import.meta.url));
const release = windows ? join(root, "win32", version) : join(root, version);
mkdirSync(release, { recursive: true });

async function prepare(arch) {
  if (!Object.hasOwn(checksums, arch)) throw new Error("Unsupported pi architecture: " + arch);
  const [platform, expected] = checksums[arch];
  const complete = dir => existsSync(join(dir, "pi.exe")) && existsSync(join(dir, "native", "win32", "prebuilds", `win32-${platform}`, "win32-platform.node"));
  const destination = join(release, arch);
  if (windows && complete(destination)) return;
  if (!windows && existsSync(join(destination, "pi"))) {
    verifySignatures(destination, platform);
    return;
  }

  const temp = mkdtempSync(join(root, ".prepare-"));
  try {
    const filename = windows ? `pi-windows-${platform}.zip` : `pi-darwin-${platform}.tar.gz`;
    const archive = process.env.FILO_PI_ARCHIVE || join(temp, filename);
    const url = `https://github.com/earendil-works/pi/releases/download/v${version}/${filename}`;
    console.log(`Preparing pi ${version} (${platform})`);
    if (!process.env.FILO_PI_ARCHIVE) execFileSync(windows ? "curl.exe" : "curl", ["--fail", "--location", "--silent", "--show-error", "--retry", "3", "--output", archive, url], { stdio: "inherit" });
    const hash = new Bun.CryptoHasher("sha256").update(await Bun.file(archive).arrayBuffer()).digest("hex");
    if (hash !== expected) throw new Error(`SHA-256 mismatch for ${filename}`);
    const extracted = join(temp, "pi");
    if (windows) mkdirSync(extracted);
    execFileSync("tar", ["-xf", archive, "-C", windows ? extracted : temp]);
    if (windows && !complete(extracted)) throw new Error("Incomplete Windows pi archive");
    // Cross-built Intel release files can have invalid linker signatures.
    // Apply a local signature to those Mach-O files before sealing the outer app.
    for (const [file, identifier] of windows ? [] : binaries(extracted, platform)) {
      if (spawnSync("codesign", ["--verify", "--strict", file]).status !== 0) {
        execFileSync("codesign", ["--force", "--sign", "-", "--identifier", identifier, file]);
      }
    }
    if (!windows) verifySignatures(extracted, platform);
    // Publish the complete tree at once. Another concurrent build may finish first.
    try {
      renameSync(extracted, destination);
    } catch (error) {
      if (!["ENOTEMPTY", "EEXIST", "EPERM"].includes(error.code) || !(windows ? complete(destination) : existsSync(join(destination, "pi")))) throw error;
    }
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

function binaries(dir, platform) {
  return [
    [join(dir, "pi"), "com.olav.pidesk.engine"],
    [join(dir, "native", "darwin", "prebuilds", `darwin-${platform}`, "darwin-platform.node"), "com.olav.pidesk.platform"],
  ];
}

function verifySignatures(dir, platform) {
  for (const [file] of binaries(dir, platform)) {
    execFileSync("codesign", ["--verify", "--strict", file]);
  }
}

// A distribution carries both engines so the universal app can run natively on either Mac.
// During development only the engine for the active target is needed.
if (windows || process.argv.includes("--dev")) {
  const host = ({ arm64: "aarch64", x64: "x86_64" })[process.arch];
  await prepare(process.env.TAURI_ENV_ARCH || host);
} else {
  await Promise.all(Object.keys(checksums).map(prepare));
}
