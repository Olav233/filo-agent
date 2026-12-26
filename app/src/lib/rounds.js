// One card per requirement round in the hub conversation. It sits under the message that started
// the round from the moment it is handed out, and the report lands in it (components/MessageView.vue).
import { coreProjectReport } from "./threadNav.js";

export const roundRunning = status => ["queued", "starting", "running"].includes(status);
const textOf = m => (typeof m.content === "string" ? m.content : (m.content || []).filter(b => b?.type === "text").map(b => b.text).join("\n"));

/**
 * messages: the hub's messages in order. cards: its rounds, oldest first (coreActiveRequirements).
 * cache: a Map kept between calls, so a card whose content did not change keeps its message object.
 * Returns { messages, targets }: the messages with each card in its place and the reports they hold
 * taken out, and cardKey → message key for every round that has one.
 *
 * A round without a recorded place (from before cards) keeps its report where it was filed.
 */
export function placeRounds(messages, cards, threadId, cache = new Map()) {
  const targets = new Map();
  if (!cards.length || !messages.some(m => m.role === "user")) return { messages, targets };
  const users = new Map(messages.filter(m => m.role === "user" && m.itemId).map(m => [m.itemId, m]));

  // A retry takes the failed attempt's card over.
  const chains = [], latest = new Map();
  for (const card of cards) {
    const id = String(card.id);
    if (card.retry && latest.has(id)) latest.get(id).push(card);
    else { const chain = [card]; chains.push(chain); latest.set(id, chain); }
  }

  const receipts = new Set(cards.map(card => card.reportItemId).filter(Boolean));
  // The report is filed a moment before the requirement names it. Recognize it by its words, so it
  // never shows twice.
  const arriving = card => messages.find(m => m.role === "user" && m.itemId && !receipts.has(m.itemId) &&
    card.summary && (found => found?.id === String(card.id) && found.body.includes(card.summary))(coreProjectReport(textOf(m))));

  const taken = new Set(), under = new Map(), instead = new Map(), last = [];
  for (const chain of chains) {
    const card = chain.at(-1);
    const live = roundRunning(card.status) || card.delivery === "pending";
    const anchor = users.get(card.anchorItemId ?? chain[0].anchorItemId);
    // A busy hub files the user's words later; until then the card waits at the end.
    if (!anchor && !live) continue;
    const report = card.reportItemId ? users.get(card.reportItemId) : card.delivery === "pending" ? arriving(card) : undefined;
    const message = cardMessage(card, chain[0], report, threadId, cache);
    for (const round of chain) {
      targets.set(round.cardKey, message._k);
      if (round.reportItemId) taken.add(round.reportItemId);
    }
    if (report) taken.add(report.itemId);
    if (!anchor) last.push(message);
    else if (taken.has(anchor.itemId)) instead.set(anchor, message);
    else under.set(anchor, [...(under.get(anchor) ?? []), message]);
  }
  if (!targets.size) return { messages, targets };

  const placed = [];
  let waiting = [];
  for (const m of messages) {
    if (m.role === "user") {
      if (instead.has(m)) { placed.push(...waiting, instead.get(m)); waiting = []; continue; }
      if (taken.has(m.itemId)) continue;
      // Cards follow everything the hub said to the message, so they wait for the next one.
      placed.push(...waiting);
      waiting = under.get(m) ?? [];
    }
    placed.push(m);
  }
  placed.push(...waiting, ...last);
  return { messages: placed, targets };
}

// The same shape as a filed report, so MessageView renders both alike. Without content it is still
// running; one that ended without a filed report shows what its record holds.
function cardMessage(card, first, report, threadId, cache) {
  const key = `core:${threadId}:round:${first.cardKey}`;
  const running = roundRunning(card.status);
  const text = report || running ? "" : `项目回报 ${card.id}\n${card.project?.name || ""} · ${card.title || ""}\n\n${card.summary || ""}`;
  const old = cache.get(key);
  if (old && old.round === card.cardKey && old.running === running && old.report === report && old.text === text) return old.message;
  const message = { _k: key, role: "user", round: card.cardKey, threadId, itemId: running ? undefined : report?.itemId,
    timestamp: report?.timestamp, content: running ? [] : report?.content ?? [{ type: "text", text }] };
  cache.set(key, { message, round: card.cardKey, running, report, text });
  return message;
}

/** The state of every round: cardKey → { hubId, status, label }. */
export function roundStates(requirements) {
  const states = new Map();
  for (const row of requirements) {
    const add = (key, hubId, status, title) => states.set(`${row.id}:${key}`,
      { hubId: String(hubId), status, label: `${row.project?.name || ""} · ${title || row.title || ""}` });
    add("initial", row.hubThreadId, row.initialResult?.status ?? row.status, row.title);
    for (const follow of row.followUps ?? []) add("follow:" + follow.id, follow.hubThreadId, follow.status, follow.title);
  }
  return states;
}

/** The rounds that ended on their own since `previous`. A stop is the user's own doing, not news. */
export function endedRounds(previous, current) {
  return [...current].filter(([key, now]) => roundRunning(previous.get(key)?.status) && !roundRunning(now.status) && now.status !== "stopped")
    .map(([cardKey, now]) => ({ cardKey, ...now }));
}

/** Cards that stand one right after the other read as one board: message → "first", "middle" or
 *  "last". */
export function roundBoards(messages) {
  const onBoard = m => !!m?.round;
  const boards = new Map();
  messages.forEach((m, i) => {
    if (!onBoard(m)) return;
    const before = onBoard(messages[i - 1]), after = onBoard(messages[i + 1]);
    if (before || after) boards.set(m, before && after ? "middle" : before ? "last" : "first");
  });
  return boards;
}
