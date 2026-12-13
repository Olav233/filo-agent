// File locks between requirements (docs/dispatcher.md, 「同一项目的多个需求」).
//
// A requirement locks a file the first time its lead or one of its workers edits or writes it,
// and holds it until the requirement ends, so another requirement never builds on half-done work.
// - Another requirement that wants to change a locked file waits; when it gets the file and the
//   file changed since it last read it, it is told to read it again first.
// - Reading is never blocked: a read of a file another requirement holds carries a warning.
// - A wait that would close a cycle (A waits for B while B waits for A) is refused at once.
// Owners are { id, title, since }: since is when the requirement was last dispatched (ms).
// Plain module (no Vue) so tests can drive it directly.

export const ownerLabel = o => `需求 ${o.id}「${o.title}」`;

export function createFileLocks({ now = Date.now, onChange = () => {} } = {}) {
  const holders = new Map(); // path -> owner
  const released = new Map(); // path -> { ...owner, at } of the last requirement that let it go
  const seen = new Map(); // owner id -> Map(path -> when it last saw the file's content)
  const queue = []; // { owner, path, resolve }, oldest first

  const lastSeen = (owner, path) => Math.max(seen.get(owner.id)?.get(path) ?? 0, owner.since ?? 0);
  function markSeen(owner, path) {
    if (!seen.has(owner.id)) seen.set(owner.id, new Map());
    seen.get(owner.id).set(path, now());
  }

  /** Requirements `id` waits for directly. */
  const waitsFor = id => queue.filter(w => w.owner.id === id).map(w => holders.get(w.path)?.id).filter(Boolean);
  function reaches(from, target, visited = new Set()) {
    if (from === target) return true;
    if (visited.has(from)) return false;
    visited.add(from);
    return waitsFor(from).some(next => reaches(next, target, visited));
  }

  function grant(owner, path) {
    holders.set(path, owner);
    const last = released.get(path);
    const stale = last && last.id !== owner.id && last.at > lastSeen(owner, path);
    markSeen(owner, path); // told once; the next try goes through
    return stale ? { ok: true, changed: ownerLabel(last) } : { ok: true };
  }

  function drain() {
    for (const w of [...queue]) {
      const holder = holders.get(w.path);
      if (holder && holder.id !== w.owner.id) {
        if (holder.id !== w.blockedBy) {
          w.blockedBy = holder.id;
          w.onBlocked?.(holder);
        }
        continue;
      }
      queue.splice(queue.indexOf(w), 1);
      w.signal?.removeEventListener("abort", w.cancel);
      w.resolve(grant(w.owner, w.path));
    }
  }

  return {
    /** Lock `path` for a change: resolves when the requirement holds it, or with { ok: false, reason }. */
    acquire(owner, path, signal, onBlocked) {
      if (signal?.aborted) return Promise.resolve({ ok: false, reason: "等待文件锁已取消。" });
      const holder = holders.get(path);
      if (!holder || holder.id === owner.id) return Promise.resolve(grant(owner, path));
      if (reaches(holder.id, owner.id)) {
        return Promise.resolve({ ok: false, reason: `${ownerLabel(holder)}正在修改 \`${path}\`，同时它也在等这个需求改完的文件，两边互相等待。先完成不需要改这个文件的部分；做不下去就在汇总里说明，这个文件留给${ownerLabel(holder)}。` });
      }
      return new Promise(resolve => {
        const wait = { owner, path, resolve, signal, onBlocked, blockedBy: holder.id, cancel: () => {
          const index = queue.indexOf(wait);
          if (index < 0) return;
          queue.splice(index, 1);
          resolve({ ok: false, reason: "等待文件锁已取消。" });
          onChange();
        } };
        queue.push(wait);
        signal?.addEventListener("abort", wait.cancel, { once: true });
        onBlocked?.(holder);
        onChange();
      });
    },
    /** A read of `path`: who else holds it, if anyone. */
    read(owner, path) {
      markSeen(owner, path);
      const holder = holders.get(path);
      return holder && holder.id !== owner.id ? { lockedBy: ownerLabel(holder) } : {};
    },
    /** The requirement ended: free its files, drop its waits, wake whoever waited. */
    release(id) {
      for (const [path, owner] of [...holders]) {
        if (owner.id !== id) continue;
        holders.delete(path);
        released.set(path, { ...owner, at: now() });
      }
      for (const w of queue.filter(w => w.owner.id === id)) {
        queue.splice(queue.indexOf(w), 1);
        w.signal?.removeEventListener("abort", w.cancel);
        w.resolve({ ok: false, reason: "需求已结束。" });
      }
      seen.delete(id);
      drain();
      onChange();
    },
    /** What a requirement is waiting for: [{ path, holder }]. */
    waiting(id) {
      return queue.filter(w => w.owner.id === id).map(w => ({ path: w.path, holder: holders.get(w.path) }));
    },
    /** Files a requirement holds. */
    held(id) {
      return [...holders].filter(([, o]) => o.id === id).map(([path]) => path);
    },
  };
}
