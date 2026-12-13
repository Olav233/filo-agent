// Reading the same conversation again (pi restarted for a setting such as web search, or messages
// reloaded after a shell command) gives every message a fresh key. A message that is still there keeps
// its old key, and an unchanged one its old object, so the thread is patched in place: nothing remounts,
// images and code blocks keep their size, and turns the user unfolded (keyed by message) stay open.
const same = (a, b) => JSON.stringify({ ...a, _k: 0 }) === JSON.stringify({ ...b, _k: 0 });

export function keepKeys(previous, next) {
  return next.map((m, i) => {
    const old = previous[i];
    if (!old || old.role !== m.role || old.timestamp !== m.timestamp) return m;
    return same(old, m) ? old : { ...m, _k: old._k };
  });
}
