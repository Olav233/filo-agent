import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bundleStamp, resetIfBundled } from "../scripts/macos-permissions.js";

let dir;
afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); });

function fixture() {
  dir = mkdtempSync(join(tmpdir(), "filo-release-"));
  const app = join(dir, "Filo Agent.app");
  const plist = join(app, "Contents/Info.plist");
  const create = () => {
    mkdirSync(join(app, "Contents"), { recursive: true });
    writeFileSync(plist + ".new", "fixture");
    renameSync(plist + ".new", plist);
  };
  return { app, create };
}

test("cleanup runs only after a successful build actually produces a Filo app", () => {
  const { app, create } = fixture();
  const unexpected = () => { throw new Error("unexpected system command"); };
  resetIfBundled(app, undefined, 0, unexpected);
  create();
  const before = bundleStamp(app);
  resetIfBundled(app, before, 0, unexpected);
  create();
  resetIfBundled(app, before, 1, unexpected);
  const calls = [];
  const run = (command, args) => {
    calls.push([command, ...args]);
    return { status: 0, stdout: "com.olav.pidesk\n" };
  };
  resetIfBundled(app, before, 0, run);
  expect(calls.slice(1)).toEqual(
    ["com.olav.pidesk", "com.olav.pidesk.computeruse.arm64", "com.olav.pidesk.computeruse.amd64"]
      .flatMap(id => ["Accessibility", "ScreenCapture"].map(service => ["/usr/bin/tccutil", "reset", service, id]))
  );
  resetIfBundled(app, before, 0, (command) => {
    expect(command).toBe("/usr/bin/plutil");
    return { status: 0, stdout: "org.example.other" };
  });
});

test("unregistered IDs are reported and other reset failures fail the release step", () => {
  const { app, create } = fixture();
  create();
  const warnings = [];
  expect(() => resetIfBundled(app, undefined, 0, (command, args) => {
    if (command.endsWith("/plutil")) return { status: 0, stdout: "com.olav.pidesk" };
    if (args[2].endsWith("amd64")) {
      warnings.push(args);
      return { status: 64, stderr: "OSStatus error -10814" };
    }
    return args[2].endsWith("arm64") ? { status: 1, stderr: "access denied" } : { status: 0 };
  })).toThrow("access denied");
  expect(warnings).toHaveLength(1);
});
