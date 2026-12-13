import { expect, test } from "bun:test";
import { homedir } from "node:os";
import { join } from "node:path";
import { DENY, installApproval } from "../src-tauri/desktop/approval.js";

test("tool calls respect the selected mode at the scope approval hook", async () => {
  const hooks = {};
  const commands = {};
  const prompts = [];
  const cwd = join(homedir(), "filo-approval-fixture", "project");
  const ctx = {
    cwd, hasUI: true,
    ui: {
      setStatus() {},
      select(request) { prompts.push(JSON.parse(request)); return DENY; },
    },
  };
  installApproval({
    on(name, handler) { hooks[name] = handler; },
    registerCommand(name, command) { commands[name] = command; },
    getAllTools: () => [], getActiveTools: () => [], setActiveTools() {},
  });
  const selectMode = mode => commands["pi-desktop-approval"].handler(mode, ctx);
  // Fixture events only: no file or shell tool is executed.
  const outside = { toolName: "write", input: { path: "../other/example.txt" } };
  const moveRoot = { toolName: "bash", input: { command: "mv . ../renamed" } };
  for (const mode of ["ask", "full", "edits", "plan"]) {
    await selectMode(mode);
    for (const event of [outside, moveRoot]) {
      prompts.length = 0;
      const result = await hooks.tool_call(event, ctx);
      if (mode === "full") {
        expect(prompts).toHaveLength(0);
        expect(result).toBeUndefined();
      } else {
        expect(result?.block).toBe(true);
        expect(prompts.map(p => p.scope)).toEqual(mode === "plan" ? [] : [event === outside ? "outside" : "root"]);
      }
    }
  }
});
