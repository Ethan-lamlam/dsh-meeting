import { apply } from "./index.js";

const handlers = {};
const ctx = {
  webServer: { register: ({ path, handler }) => { handlers[path] = handler; } },
  tools: { register: () => {} },
  logger: { warn: console.warn },
};
apply(ctx);

function call(path, body) {
  return new Promise((resolve) => {
    const req = {
      method: body === undefined ? "GET" : "POST",
      url: path,
      async *[Symbol.asyncIterator]() {
        if (body !== undefined) yield Buffer.from(JSON.stringify(body));
      },
    };
    const res = {
      writeHead: (code) => { res.code = code; },
      end: (text) => resolve({ code: res.code, json: JSON.parse(text) }),
    };
    handlers[path](req, res).catch((e) => resolve({ error: String(e) }));
  });
}

const started = await call("/meeting/api/start", { source: "mic", engine: "funasr" });
console.log("start:", JSON.stringify(started.json));
await new Promise((r) => setTimeout(r, 3000));
const st = await call("/meeting/api/status");
console.log("status:", JSON.stringify({ state: st.json.state, engine: st.json.engine, funasr: st.json.funasr, device: st.json.device }));
const stopped = await call("/meeting/api/stop", {});
console.log("stop:", JSON.stringify({ state: stopped.json.state, engine: stopped.json.engine }));
process.exit(0);
