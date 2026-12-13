// Only a standalone command token is local. Hub pins use a colon instead.
export function parseMcpCommand(text) {
  const [command, action, name, ...extra] = text.trim().split(/\s+/);
  if (command !== "/mcp") return null;
  if (!action) return { action: "status" };
  if (extra.length || !["login", "logout", "reconnect"].includes(action)) return { action: "invalid" };
  return { action, name };
}

export function chooseMcpServer(servers, action, name) {
  const choices = servers.filter(s => s.enabled && s.status === "ready" &&
    (action === "reconnect" || s.oauthAvailable) && (!name || s.name === name));
  const preferred = choices.filter(s => s.connection === (action === "reconnect" ? "unavailable" : "authorization_required"));
  return { choices, selected: choices.length === 1 ? choices[0] : preferred.length === 1 ? preferred[0] : undefined };
}
