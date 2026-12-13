// Build-machine cleanup only. The old upstream HCU identifier is shared with other apps.
import { spawnSync } from "node:child_process";
import { statSync } from "node:fs";
import { join } from "node:path";

const filoIds = [
  "com.olav.pidesk",
  "com.olav.pidesk.computeruse.arm64",
  "com.olav.pidesk.computeruse.amd64",
];

export function bundleStamp(app) {
  const plist = statSync(join(app, "Contents/Info.plist"), { bigint: true, throwIfNoEntry: false });
  return plist && [plist.dev, plist.ino, plist.ctimeNs].join("/");
}

export function resetIfBundled(app, before, buildStatus, run = spawnSync) {
  const after = bundleStamp(app);
  if (buildStatus !== 0 || !after || after === before) return;

  const read = run("/usr/bin/plutil", ["-extract", "CFBundleIdentifier", "raw", "-o", "-", join(app, "Contents/Info.plist")], { encoding: "utf8" });
  if (read.status !== 0) throw new Error("无法核对新应用的标识，旧授权清理未执行");
  if (read.stdout.trim() !== filoIds[0]) return;

  const failures = [];
  for (const id of filoIds) {
    for (const service of ["Accessibility", "ScreenCapture"]) {
      const result = run("/usr/bin/tccutil", ["reset", service, id], { encoding: "utf8" });
      if (result.status === 0) {
        console.log(`已重置 ${id} 的 ${service}`);
      } else if (result.stderr?.includes("-10814")) {
        console.log(`macOS 尚未注册 ${id}，跳过该标识`);
        break;
      } else {
        failures.push(`${id} / ${service}：${result.error?.message || result.stderr?.trim() || result.status}`);
      }
    }
  }
  if (failures.length) throw new Error("应用已生成，部分旧授权清理失败\n" + failures.join("\n"));
}
