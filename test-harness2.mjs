import { apply } from "./index.js";
const handlers = {};
const ctx = { webServer: { register: ({ path, handler }) => { handlers[path] = handler; } }, tools: { register: () => {} }, logger: { warn: console.warn } };
apply(ctx);
const call = (path, body) => new Promise((resolve) => {
  const req = { method: body === undefined ? "GET" : "POST", url: path, async *[Symbol.asyncIterator]() { if (body !== undefined) yield Buffer.from(JSON.stringify(body)); } };
  const res = { writeHead: (c) => { res.code = c; }, end: (t) => resolve(JSON.parse(t)) };
  handlers[path](req, res).catch((e) => resolve({ error: String(e) }));
});
console.log("start", JSON.stringify(await call("/meeting/api/start", { source: "mic", engine: "whisper" })));
await new Promise((r) => setTimeout(r, 14000));
const st = await call("/meeting/api/stop", {});
console.log("stop", JSON.stringify({ state: st.state, segs: st.segmentCount, dir: st.dir }));
const t = await call("/meeting/api/transcript", {});
console.log("transcript", JSON.stringify((t.segments || []).map((s) => [s.speaker, s.text])));
process.exit(0);
