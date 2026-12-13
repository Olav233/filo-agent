// bun scripts/pin-chrome.js <four-part Chrome for Testing version>
import { createHash } from "node:crypto";
import { readFile, rename, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const version = process.argv[2];
if (!/^\d+\.\d+\.\d+\.\d+$/.test(version || "")) throw Error("Expected a four-part browser version");
async function pin(platform) {
  const url = `https://storage.googleapis.com/chrome-for-testing-public/${version}/${platform}/chrome-${platform}.zip`;
  const response = await fetch(url);
  if (!response.ok || !response.body) throw Error(`${platform}: HTTP ${response.status}`);
  const hash = createHash("sha256");
  let size = 0;
  for await (const chunk of response.body) { hash.update(chunk); size += chunk.length; }
  const expected = Number(response.headers.get("content-length"));
  if (!expected || size !== expected) throw Error(`${platform}: incomplete download`);
  return { platform, size, sha: hash.digest("hex") };
}
const pins = await Promise.all(["mac-arm64","mac-x64"].map(pin));
const path = fileURLToPath(new URL("../src-tauri/src/browser/fetch.rs",import.meta.url));
const original = await readFile(path,"utf8");
const lines = [`pub const VERSION: &str = "${version}";`];
for (const {platform,size,sha} of pins) {
  const arch = platform.split("-")[1].toUpperCase();
  lines.push(`const ${arch}_SHA: &str = "${sha}";`, `const ${arch}_SIZE: u64 = ${size};`);
  console.log(platform, size, sha);
}
const marker = /\/\/ BEGIN PINNED[\s\S]*?\/\/ END PINNED/;
if (!marker.test(original)) throw Error("Missing pin markers");
const tmp = path + "." + process.pid;
await writeFile(tmp, original.replace(marker, "// BEGIN PINNED\n"+lines.join("\n")+"\n// END PINNED"));
await rename(tmp,path);
