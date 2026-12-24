// Skills and MCP servers the user names for a requirement ("pins"). The hub's composer writes them
// as `/skill:name` and `/mcp:name` tokens at the start of a message, the same syntax that
// loads a skill. The hub (no skills, no MCP) passes them on; the project lead loads them.
const PIN = /^\/(skill|mcp):([^\s/]+)(?:[ \t]+|\n|$)/;

export const emptyPins = () => ({ skills: [], mcp: [] });

/** Leading pin tokens of a message: { skills, mcp, body }. */
export function splitPins(text) {
  let rest = String(text ?? "");
  const pins = emptyPins();
  for (let m = PIN.exec(rest); m; m = PIN.exec(rest)) {
    const list = m[1] === "skill" ? pins.skills : pins.mcp;
    if (!list.includes(m[2])) list.push(m[2]);
    rest = rest.slice(m[0].length);
  }
  return { ...pins, body: rest };
}

/** Put pin tokens in front of a message body, one line. */
export function joinPins(pins, body) {
  const tokens = [...(pins?.skills || []).map(s => `/skill:${s}`), ...(pins?.mcp || []).map(s => `/mcp:${s}`)];
  return tokens.length ? `${tokens.join(" ")}\n${body}` : body;
}

export const hasPins = p => !!(p?.skills?.length || p?.mcp?.length);

// A leading `/skill:name` is expanded to the skill's text in this block, so a lead's first message starts with it.
const SKILL_BLOCK = /^<skill name="([^"]*)" location="([^"]*)">\n[\s\S]*?\n<\/skill>(?:\n\n|$)/;

/** A leading expanded skill block: { skill: { name, path } | null, body }. */
export function splitSkillBlock(text) {
  const t = String(text ?? "");
  const m = SKILL_BLOCK.exec(t);
  return m ? { skill: { name: m[1], path: m[2] }, body: t.slice(m[0].length) } : { skill: null, body: t };
}
