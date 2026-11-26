const calls = [];
const ctx = {
  effect: (fn) => { try { return fn(); } catch (e) { console.error("effect error", e.message); } },
  slots: {
    register: (def, comp) => { calls.push(["slot", def.name]); return () => {}; },
    inject: (name, fn) => { calls.push(["inject", name]); try { return fn(); } catch (e) { console.error("inject error", e.message); } },
  },
  sidebarRightTabs: {
    register: (def) => { calls.push(["tab", def.kind]); return () => {}; },
    get: (kind) => kind === "meeting",
  },
  sidebarRight: { openTab: (k) => calls.push(["open", k]) },
};

const React = {
  createElement: (...args) => ({ args }),
  Fragment: Symbol("Fragment"),
  useState: (v) => [v, () => {}],
  useEffect: () => {},
  useRef: (v) => ({ current: v }),
};
const fakeRequire = (id) => (id === "react" ? React : {});

globalThis.window = { __ModuleLoader__: { load: ({ factory }) => { globalThis.__mod = factory(fakeRequire); } } };
await import("./client.js");
try {
  globalThis.__mod.apply(ctx);
  console.log("apply ok; calls:", JSON.stringify(calls));
} catch (e) {
  console.error("apply failed:", e.stack);
}
