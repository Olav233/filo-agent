(function () {
  "use strict";
  const stringify = JSON.stringify;
  const compile = Function;
  let calls = [];
  const resolvers = new Map();
  let next = 0;
  let result;

  function fail(error) {
    result = { state: "error", error: String(error).slice(0, 512) };
  }

  function request(name, args = {}) {
    if (next >= 64) return Promise.resolve({ ok: false, error: "Tool call limit reached" });
    const id = ++next;
    return new Promise(resolve => {
      calls.push({ id, name, args });
      resolvers.set(id, resolve);
    });
  }

  function browserLocation(text) {
    // The browser's tool output begins with the tab identifier and the current URL.
    return /^\u6807\u7b7e\u9875 ([^\s]+) \u00b7 (https?:\/\/[^/?#\s]+)/m.exec(text);
  }

  function browserPage() {
    function tab(tabId, initialOrigin) {
      let origin = initialOrigin;
      function locator(name, role) {
        async function action(action, fields) {
          const result = await request("mcp__filo_browser__locator", {
            tab_id: tabId, origin, name, role, action, ...fields
          });
          const current = result.ok && browserLocation(result.text);
          if (current && current[1] === tabId) origin = current[2];
          return result;
        }
        return Object.freeze({
          click: () => action("click"),
          fill: text => action("fill", { text }),
          waitFor: ({ timeoutMs } = {}) => action("wait", { timeout_ms: timeoutMs })
        });
      }
      return Object.freeze({
        getByRole: (role, { name } = {}) => locator(name, role),
        getByText: text => locator(text)
      });
    }
    return Object.freeze({
      tab,
      async open(url) {
        const result = await request("mcp__filo_browser__open", { url });
        if (!result.ok) return result;
        const current = browserLocation(result.text);
        if (!current) return { ok: false, error: "The browser did not return an HTTP(S) page." };
        return { ...result, tab: tab(current[1], current[2]) };
      }
    });
  }

  function desktopApps() {
    return Object.freeze({
      app(app) {
        let snapshot;
        let pending = Promise.resolve();

        function schedule(action) {
          const result = pending.then(action);
          pending = result.then(() => {}, () => {});
          return result;
        }

        async function observe() {
          const result = await request("mcp__filo_cua__get_window_state", { app });
          snapshot = result.ok ? result.state?.snapshotId : undefined;
          if (result.ok && !snapshot) {
            return { ok: false, error: "The application did not return a window snapshot." };
          }
          return result;
        }

        function getByRole(role, { name } = {}) {
          function action(step) {
            return schedule(async () => {
              if (!snapshot) {
                const opened = await observe();
                if (!opened.ok) return opened;
              }
              const result = await request("mcp__filo_cua__run_steps", {
                app,
                snapshot_id: snapshot,
                steps: [{ role, name, ...step }]
              });
              if (result.state?.snapshotId) snapshot = result.state.snapshotId;
              return result;
            });
          }
          return Object.freeze({
            click: () => action({ action: "click" }),
            fill: value => action({ action: "fill", value }),
            press: key => action({ action: "press_key", key }),
            waitFor: ({ timeoutMs } = {}) => action({ action: "wait_for", timeout_ms: timeoutMs })
          });
        }
        return Object.freeze({ observe: () => schedule(observe), getByRole });
      }
    });
  }

  function start({ code, names, browser, desktop }) {
    const tools = Object.create(null);
    for (const name of names) {
      tools[name] = args => request(name, args);
    }
    Object.freeze(tools);
    try {
      compile("tools", "page", "desktop", '"use strict"; return (async () => {\n' + code + '\n})();')(
        tools, browser ? browserPage() : undefined, desktop ? desktopApps() : undefined
      ).then(value => {
        try {
          const text = typeof value === "string" ? value : stringify(value ?? null);
          if (typeof text !== "string") throw new TypeError("Return a string or a JSON value");
          result = { state: "done", text };
        } catch (error) {
          fail(error);
        }
      }, fail);
    } catch (error) {
      fail(error);
    }
  }

  return function (command) {
    if (command === undefined) {
      if (result !== undefined) return stringify(result);
      if (!calls.length) return stringify({ state: "error", error: "Program paused without a pending tool call" });
      const batch = calls;
      calls = [];
      return stringify({ state: "calls", calls: batch });
    }
    if (command.code !== undefined) {
      start(command);
      return;
    }
    for (const { id, value } of command.replies) {
      const resolve = resolvers.get(id);
      if (resolve !== undefined) {
        resolvers.delete(id);
        resolve(value);
      }
    }
  };
})();
