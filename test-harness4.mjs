import fs from "node:fs";
import { apply } from "./index.js";

const LOG = "D:/Zihan/Projects/dsh-meeting/h4.log";
const log = (m) => fs.appendFileSync(LOG, `${new Date().toISOString()} ${m}\n`);
fs.writeFileSync(LOG, "");

const handlers = {};
const ctx = { webServer: { register: ({ path, handler }) => { handlers[path] = handler; } }, tools: { register: () => {} }, logger: { warn: (m) => log("warn " + m) } };
apply(ctx);
log("apply done");

const jsonCall = (p, body) => new Promise((resolve) => {
  const req = { method: body === undefined ? "GET" : "POST", url: p, headers: {}, async *[Symbol.asyncIterator]() { if (body !== undefined) yield Buffer.from(JSON.stringify(body)); } };
  const res = { writeHead: () => {}, end: (t) => resolve(JSON.parse(t)) };
  handlers[p](req, res).catch((e) => resolve({ error: String(e) }));
});
const rawCall = (p, headers, buf) => new Promise((resolve) => {
  const req = { method: "POST", url: p, headers, async *[Symbol.asyncIterator]() { yield buf; } };
  const res = { writeHead: () => {}, end: (t) => resolve(JSON.parse(t)) };
  handlers[p](req, res).catch((e) => resolve({ error: String(e) }));
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

log("start call");
const started = await jsonCall("/meeting/api/start", { source: "mic", engine: "whisper" });
log("started " + JSON.stringify({ state: started.state, dir: started.dir }));
await sleep(800);
const paused = await jsonCall("/meeting/api/pause", { paused: true });
log("paused " + JSON.stringify({ paused: paused.paused, state: paused.state }));
await sleep(600);
const resumed = await jsonCall("/meeting/api/pause", { paused: false });
log("resumed " + JSON.stringify({ paused: resumed.paused }));
log("stop call");
const stopped = await jsonCall("/meeting/api/stop", {});
log("stopped " + stopped.state);

log("import call");
const buf = fs.readFileSync("D:/Zihan/_imp_test/merged.wav");
const imported = await rawCall("/meeting/api/import", { "x-filename": "merged.wav", "x-engine": "whisper" }, buf);
log("import " + JSON.stringify({ state: imported.state, segs: imported.segmentCount, err: imported.error }));
process.exit(0);
