import { afterEach, expect, test } from "bun:test";
import { installComputerUse } from "../src-tauri/desktop/computer-use.js";
import { decide } from "../src-tauri/desktop/approval.js";

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import config from "../src-tauri/tauri.conf.json";
import { tmpdir } from "node:os";

const tmp = () => mkdtempSync(join(tmpdir(), "filo-setting-"));
let dir;
afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); });

test("Cua registers the Filo adapter with window-only MCP tools", () => {
  dir = tmp();
  const flag = join(dir, "enabled");
  writeFileSync(flag, "");
  let server;
  installComputerUse({ registerMcpServer: (name, config) => { server = { name, ...config }; }, on: () => {} }, "/bundle/cua-driver", flag, "/bundle/filo-agent");
  expect(server).toMatchObject({name:"filo_cua",command:"/bundle/filo-agent",args:["--filo-cua-mcp"],exposure:"hidden"});
  expect(server.toolExposure).toMatchObject({get_window_state:"direct",run_steps:"direct",press_key:"direct",click:"direct",scroll:"direct"});
  expect(server.toolExposure.run_script).toBeUndefined();
});

test("all Cua window tools follow the selected approval mode even for reads", () => {
  for (const tool of ["mcp__filo_cua__get_window_state", "mcp__filo_cua__run_steps", "mcp__filo_cua__press_key", "mcp__filo_cua__click"]) {
    expect(["plan","ask","edits","full"].map(mode => decide(mode,tool,{},true))).toEqual(["block","ask","ask","run"]);
  }
});

test("a setting change adds and revokes tools in an existing session", async () => {
  dir = tmp();
  const flag = join(dir, "enabled");
  const hooks = {};
  const events = [];
  installComputerUse(pi(), "/bundle/cua-driver", flag);
  function pi() {
    return {
      registerMcpServer: () => events.push("added"),
      unregisterMcpServer: () => events.push("removed"),
      on: (name, fn) => { hooks[name] = fn; },
    };
  }
  expect(events).toEqual([]);
  writeFileSync(flag, "");
  expect(hooks.before_agent_start({ systemPrompt: "" }).systemPrompt).toContain("desktop tools");
  rmSync(flag);
  // The call is denied even before the watcher has removed the old declarations.
  expect(await hooks.tool_call({ toolName: "mcp__filo_cua__get_window_state" }, {})).toMatchObject({ block: true });
  expect(hooks.before_agent_start({ systemPrompt: "" })).toBeUndefined();
  expect(events).toEqual(["added", "removed"]);
});

const resource = Object.entries(config.bundle.resources).find(([, dest]) => dest === "cua-runtime/");
const bundledDriver = resource && join(import.meta.dir, "../src-tauri", resource[0], process.platform === "win32" ? `windows-${process.arch === "arm64" ? "arm64" : "x86_64"}/cua-driver.exe` : "darwin-universal/cua-driver");
test.skipIf(!["win32", "darwin"].includes(process.platform) || !bundledDriver || !existsSync(bundledDriver))("pinned native binary supplies every desktop tool exposed to pi", () => {
  let names;
  installComputerUse({on() {}, registerMcpServer(_name, server) { names = Object.keys(server.toolExposure); }}, bundledDriver, bundledDriver, "/fixture/filo-agent");
  const result = spawnSync(bundledDriver, ["list-tools"], {encoding:"utf8",env:{...process.env,DO_NOT_TRACK:"1"}});
  expect(result.status).toBe(0);
  const native = new Set(result.stdout.split("\n").map(line => line.split(":")[0]));
  for (const name of names) expect(native.has(name)).toBe(true);
});
