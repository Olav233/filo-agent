// This is the last hop before the desktop bridge. Agent history is never sampled.
export function desktopStream(send, { schedule = setTimeout, cancel = clearTimeout } = {}) {
  let enabled = false, sent = 0, confirmed = 0;
  let pending = null, timer = null;

  function flush() {
    if (timer !== null) cancel(timer);
    timer = null;
    if (!pending) return;
    const frame = pending;
    pending = null;
    send("item/delta", { ...frame, streamSeq: ++sent });
  }

  function scheduleFrame() {
    if (pending && timer === null && sent - confirmed < 2) timer = schedule(flush, 30);
  }

  function emit(method, params) {
    if (!enabled) return send(method, params);
    // Lifecycle events are ordering barriers; never wait for a paint to accept a tool or stop.
    if (method !== "item/delta") {
      flush();
      return send(method, params);
    }
    if (pending && (pending.threadId !== params.threadId || pending.turnId !== params.turnId ||
        pending.itemId !== params.itemId)) flush();
    if (!pending) pending = { ...params };
    else {
      for (const key of ["text", "reasoning", "toolArgs"]) {
        if (typeof params[key] === "string") pending[key] = (pending[key] || "") + params[key];
      }
    }
    scheduleFrame();
  }

  return {
    emit, flush,
    subscribe(useAck) {
      flush();
      confirmed = sent;
      enabled = useAck === true;
    },
    ack(through) {
      if (!Number.isSafeInteger(through) || through <= confirmed || through > sent) return;
      confirmed = through;
      scheduleFrame();
    },
  };
}
