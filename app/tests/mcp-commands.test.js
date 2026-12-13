import { expect, test } from "bun:test";
import { parseMcpCommand, chooseMcpServer } from "../src/lib/mcpCommands.js";

test("MCP management stays separate from hub pins, prompts and regular messages", () => {
  expect(parseMcpCommand(" /mcp  ")).toEqual({ action: "status" });
  expect(parseMcpCommand("/mcp login")).toEqual({ action: "login", name: undefined });
  expect(parseMcpCommand("/mcp reconnect  data-1 ")).toEqual({ action: "reconnect", name: "data-1" });
  for (const input of ["/mcp:wiki ask", "/mcp-guide", "use /mcp", "/skill:mcp", "/MCP"]) {
    expect(parseMcpCommand(input)).toBeNull();
  }
  for (const input of ["/mcp logon", "/mcp login name extra", "/mcp\nlogout one\nother", "/mcp status"]) {
    expect(parseMcpCommand(input).action).toBe("invalid");
  }
});

test("MCP selection never substitutes another server for an explicit name", () => {
  const server = (name, config = {}) => ({ name, enabled: true, status: "ready", ...config });
  const local = server("local");
  const web = server("web", { oauthAvailable: true });
  const other = server("other", { oauthAvailable: true });
  const disabled = server("disabled", { enabled: false, oauthAvailable: true });
  const servers = [local, web, other, disabled, server("broken", {status:"unavailable"})];
  const pick = (action, name) => chooseMcpServer(servers, action, name);
  expect(pick("login").choices).toEqual([web, other]);
  expect(pick("login","local").selected).toBeUndefined();
  expect(pick("reconnect","missing").selected).toBeUndefined();
  expect(pick("logout","disabled").choices).toEqual([]);
  expect(pick("reconnect").choices).toEqual([local, web, other]);
  web.connection = "authorization_required";
  expect(pick("login").selected).toBe(web);
  expect(pick("login","other").selected).toBe(other);
  local.connection = "unavailable";
  expect(pick("reconnect").selected).toBe(local);
  expect(chooseMcpServer([web], "logout").selected).toBe(web);
});
