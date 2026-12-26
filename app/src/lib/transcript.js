import { computed } from "vue";
import { finalReplies, foldPlan } from "./steps.js";
import { navTurns } from "./threadNav.js";

function plan(messages, live, { compact, fold }) {
  const actions = finalReplies(messages, live);
  if (!compact && !fold) return { actions, turns: new Map(), fold: new Map() };
  const results = {};
  for (const message of messages) {
    if (!Array.isArray(message.content)) continue;
    for (const block of message.content) {
      if (block?.type === "toolCall" && block.coreResult) results[block.id] = block.coreResult;
    }
  }
  return { ...foldPlan(messages, results, { live, compact }), actions };
}

// Work is isolated per user turn. A replacement snapshot invalidates only changed groups.
export function useTranscript(visible, live, options) {
  return computed(previous => {
    const slices = [];
    for (const message of visible.value) {
      if (!slices.length || message.role === "user") slices.push([]);
      slices.at(-1).push(message);
    }
    // The hub's requirement cards follow its answer; the turn still running is the one before them.
    const current = slices.findLastIndex(messages => !messages[0].round);
    const byMessage = new Map();
    const groups = slices.map((messages, index) => {
      const running = index === current && live.value;
      const old = previous?.groups[index];
      const group = old && old.running === running && old.messages.length === messages.length &&
        messages.every((m, i) => m === old.messages[i]) ? old : {
          key: messages[0]._k,
          messages, running,
          navigation: computed(() => navTurns(messages)),
          plan: computed(() => plan(messages, running, options())),
        };
      for (const m of messages) byMessage.set(m, group);
      return group;
    });
    return { groups, byMessage };
  });
}

/** Why the turn failed, unless an answer of this round already shows core's own error and offers its
 *  retry. shown: whether a message is on the page at all. */
export function unshownTurnError(error, messages, shown = () => true) {
  if (!error) return null;
  const from = messages.findLastIndex(message => message.role === "user" && message.itemId != null) + 1;
  return messages.slice(from).some(message => message.role === "assistant" && message.stopReason === "error" && shown(message)) ? null : error;
}
