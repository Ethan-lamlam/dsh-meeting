/**
 * dsh-meeting — host half.
 *
 * Right-sidebar meeting recorder: dual-track capture (mic + system loopback),
 * near-real-time local transcription with faster-whisper, transcript files on
 * disk. Same-origin routes under /meeting/api/*.
 */

import os from "node:os";
import { promises as fs, createWriteStream, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import path from "node:path";
import readline from "node:readline";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";

export const name = "meeting";
export const inject = ["webServer"];

const BASE = "/meeting/api";
const HERE = path.dirname(fileURLToPath(import.meta.url));
const CAPTURE = path.join(HERE, "python", "capture.py");
const WORKER = path.join(HERE, "python", "asr_worker.py");
const FUNASR_WORKER = path.join(HERE, "python", "funasr_worker.py");
const DIARIZE = path.join(HERE, "python", "diarize.py");
const MINUTES = path.join(HERE, "python", "minutes.py");
const IMPORT = path.join(HERE, "python", "import_audio.py");

// ---------------------------------------------------------------------------
// Configuration. Everything is optional; sensible defaults + a legacy probe
// keep the original author's machine working while making the plugin usable
// elsewhere. Config file: $DSH_HOME/meeting.json
// ---------------------------------------------------------------------------
const DSH_HOME = process.env.DSH_HOME || path.join(os.homedir(), ".dsh");
let USER_CONFIG = {};
try {
  USER_CONFIG = JSON.parse(readFileSync(path.join(DSH_HOME, "meeting.json"), "utf8"));
} catch { /* no config */ }
const PY = USER_CONFIG.python || process.env.MEETING_PYTHON || "python";
const HOME_DIR = USER_CONFIG.home || process.env.MEETING_HOME || path.join(os.homedir(), "dsh-meeting");
const MODELS_DIR = USER_CONFIG.modelsDir || process.env.MEETING_MODELS || path.join(HOME_DIR, "models");
const MODEL = USER_CONFIG.whisperModel || process.env.MEETING_WHISPER_MODEL
  || (existsSync(path.join(MODELS_DIR, "large-v3")) ? path.join(MODELS_DIR, "large-v3") : "large-v3");
const FUNASR_MODEL = path.join(MODELS_DIR, "Fun-ASR-Nano-2512");
const EMBED_MODEL = path.join(MODELS_DIR, "campplus_zh.onnx");
const MEETING_HOME = USER_CONFIG.outputDir || process.env.MEETING_OUTPUT || path.join(HOME_DIR, "Meeting");
const RECORDINGS = path.join(MEETING_HOME, "_录音");
const MEETING_ROOT = RECORDINGS;
const CUDA_BINS = USER_CONFIG.cudaPath || process.env.MEETING_CUDA_PATH || "";
const ENV = {
  ...process.env,
  PATH: CUDA_BINS ? `${CUDA_BINS};${process.env.PATH ?? ""}` : process.env.PATH,
  PYTHONIOENCODING: "utf-8",
  HF_ENDPOINT: process.env.HF_ENDPOINT || "https://hf-mirror.com",
  MEETING_CSS: USER_CONFIG.cssPath || process.env.MEETING_CSS || "",
};

const stamp = () => {
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
};

let S = {
  state: "idle", // idle | starting | recording | stopping | done | error
  dir: null,
  startedAt: null,
  tracks: [],
  segments: [],
  seen: new Set(),
  pending: new Map(),
  seq: 0,
  capture: null,
  worker: null,
  poller: null,
  error: null,
  device: null,
};

function snapshot() {
  const pauseExtra = (S.pausedMs || 0) + (S.pausedAt ? Date.now() - S.pausedAt : 0);
  const elapsed = S.startedAt ? Math.max(0, Math.round((Date.now() - S.startedAt - pauseExtra) / 1000)) : 0;
  return {
    state: S.state,
    dir: S.dir,
    startedAt: S.startedAt,
    elapsed,
    tracks: S.tracks,
    device: S.device,
    engine: S.engine,
    paused: S.dir ? existsSync(path.join(S.dir, ".pause")) : false,
    importTotal: S.importTotal || 0,
    funasr: existsSync(FUNASR_WORKER) && existsSync(FUNASR_MODEL),
    latest: latestSession(),
    segmentCount: S.segments.length,
    segments: S.segments.slice(-80),
    error: S.error,
  };
}

function sendJson(res, code, value) {
  res.writeHead(code, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(JSON.stringify(value));
}
async function readBody(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const text = Buffer.concat(chunks).toString("utf8");
  return text ? JSON.parse(text) : {};
}

function textOf(segs) {
  return segs
    .slice()
    .sort((a, b) => a.start - b.start)
    .map((s) => {
      const h = String(Math.floor(s.start / 3600)).padStart(2, "0");
      const m = String(Math.floor((s.start % 3600) / 60)).padStart(2, "0");
      const sec = String(Math.floor(s.start % 60)).padStart(2, "0");
      const who = s.speaker || (s.track === "system" ? "对方" : "本地");
      return `[${h}:${m}:${sec}] ${who}: ${s.text}`;
    })
    .join("\n");
}

let WARM = null;

function spawnWorker(engine, warm) {
  const useFunasr = engine === "funasr" && existsSync(FUNASR_WORKER) && existsSync(FUNASR_MODEL);
  const script = useFunasr ? FUNASR_WORKER : WORKER;
  const modelDir = useFunasr ? FUNASR_MODEL : MODEL;
  if (!warm) S.engine = useFunasr ? "funasr" : "whisper";
  const child = spawn(PY, [script, "--model", modelDir, "--device", "cuda"], { env: ENV, windowsHide: true });
  const rl = readline.createInterface({ input: child.stdout });
  rl.on("line", (line) => {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (msg.event === "ready") {
      if (warm) {
        if (WARM && WARM.child === child) WARM.ready = true;
      } else {
        S.device = msg.device;
      }
      return;
    }
    if (msg.event === "error") {
      if (!warm) S.error = msg.error;
      return;
    }
    const meta = S.pending.get(msg.id);
    if (!meta) return;
    S.pending.delete(msg.id);
    for (const seg of msg.segments || []) {
      S.segments.push({ start: seg.start, end: seg.end, text: seg.text, track: meta.track, wav: meta.wav });
    }
    if (S.segments.length % 5 === 0) persistTranscript();
  });
  child.stderr.on("data", (d) => {
    const text = String(d).trim();
    if (text && !warm) S.error = text.split("\n").slice(-1)[0];
  });
  child.on("exit", (code) => {
    if (warm) {
      if (WARM && WARM.child === child) WARM = null;
      return;
    }
    if (S.state === "recording" || S.state === "stopping") {
      S.state = "error";
      S.error = `asr worker exited ${code}`;
    }
  });
  if (warm) WARM = { child, ready: false, engine: useFunasr ? "funasr" : "whisper" };
  return child;
}

function startWorker(engine) {
  if (engine === "funasr" && WARM && WARM.child.exitCode === null) {
    S.worker = WARM.child;
    S.workerWarm = true;
    S.engine = "funasr";
    return WARM.child;
  }
  const child = spawnWorker(engine, false);
  S.workerWarm = false;
  return child;
}

function persistTranscript() {
  if (!S.dir) return;
  try {
    const txt = textOf(S.segments);
    writeFileSync(path.join(S.dir, "transcript.txt"), txt + (txt ? "\n" : ""), "utf8");
    writeFileSync(path.join(S.dir, "transcript.json"), JSON.stringify(S.segments, null, 2), "utf8");
  } catch { /* ignore */ }
}

function latestSession() {
  try {
    if (!existsSync(RECORDINGS)) return null;
    const dirs = readdirSync(RECORDINGS, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => path.join(RECORDINGS, d.name))
      .filter((dir) => existsSync(path.join(dir, "transcript.txt")))
      .sort((a, b) => (a < b ? 1 : -1));
    return dirs[0] || null;
  } catch {
    return null;
  }
}

function runMinutes(body, dirOverride) {
  return new Promise((resolve, reject) => {
    const sessionDir = dirOverride || S.dir || latestSession();
    if (!sessionDir) return reject(new Error("还没有任何录音"));
    if (!existsSync(MINUTES)) return reject(new Error("minutes.py missing"));
    const args = [MINUTES, "--dir", sessionDir, "--project", body.project || "未命名", "--root", MEETING_HOME];
    if (body.industry) args.push("--industry", body.industry);
    if (body.people) args.push("--people", body.people);
    if (body.date) args.push("--date", body.date);
    const child = spawn(PY, args, { env: ENV, windowsHide: true });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => { out += String(d); });
    child.stderr.on("data", (d) => { err += String(d); });
    const timer = setTimeout(() => { child.kill(); reject(new Error("minutes timeout")); }, 600000);
    child.on("exit", (code) => {
      clearTimeout(timer);
      const line = out.trim().split("\n").filter(Boolean).pop();
      try {
        const parsed = JSON.parse(line);
        if (parsed.event === "done") resolve(parsed);
        else reject(new Error(parsed.error || "minutes failed"));
      } catch {
        reject(new Error(err.trim().slice(-500) || `minutes exited ${code}`));
      }
    });
    child.on("error", (e) => { clearTimeout(timer); reject(e); });
  });
}

function runDiarize() {
  return new Promise((resolve) => {
    if (!S.dir || !existsSync(DIARIZE) || !existsSync(EMBED_MODEL)) return resolve(false);
    const child = spawn(PY, [DIARIZE, "--dir", S.dir, "--model", EMBED_MODEL], { env: ENV, windowsHide: true });
    const timer = setTimeout(() => {
      child.kill();
      resolve(false);
    }, 180000);
    child.on("exit", () => {
      clearTimeout(timer);
      resolve(true);
    });
    child.on("error", () => {
      clearTimeout(timer);
      resolve(false);
    });
    child.stdout.on("data", () => {});
    child.stderr.on("data", () => {});
  });
}

function submitChunk(track, file, offset) {  if (!S.worker) return;
  const id = ++S.seq;
  S.pending.set(id, { track, offset, wav: file });
  S.worker.stdin.write(JSON.stringify({ id, wav: file, offset, track }) + "\n");
}

function scanChunks() {
  if (!S.dir) return;
  for (const track of S.tracks) {
    const dir = path.join(S.dir, track);
    if (!existsSync(dir)) continue;
    for (const name of readdirSync(dir)) {
      if (!name.endsWith(".wav")) continue;
      const key = `${track}/${name}`;
      if (S.seen.has(key)) continue;
      const full = path.join(dir, name);
      // Wait until the file is complete (capture writes atomically enough; size > 44).
      try {
        if (statSync(full).size <= 44) continue;
      } catch {
        continue;
      }
      S.seen.add(key);
      const offset = Number(name.replace(/\.wav$/, "")) || 0;
      submitChunk(track, full, offset);
    }
  }
}

async function stop() {
  if (S.state !== "recording") throw new Error(`not recording: ${S.state}`);
  S.state = "stopping";
  try {
    writeFileSync(path.join(S.dir, ".stop"), "stop");
  } catch { /* ignore */ }
  if (S.capture) {
    await new Promise((resolve) => {
      const t = setTimeout(resolve, 8000);
      S.capture.once("exit", () => {
        clearTimeout(t);
        resolve();
      });
    });
  }
  scanChunks();
  // Give the worker a moment to drain (Fun-ASR loads slowly on first use).
  const deadline = Date.now() + 240000;
  while (S.pending.size > 0 && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 300));
  }
  persistTranscript();
  await runDiarize();
  try {
    S.segments = JSON.parse(readFileSync(path.join(S.dir, "transcript.json"), "utf8"));
    persistTranscript();
  } catch { /* keep in-memory segments */ }
  if (S.worker && !S.workerWarm) {
    const w = S.worker;
    try {
      w.stdin.write('{"cmd":"quit"}\n');
    } catch { /* ignore */ }
    setTimeout(() => w.kill(), 1500);
  }
  if (S.poller) clearInterval(S.poller);
  S.poller = null;
  S.state = "done";
  return snapshot();
}

async function start(source, engine) {
  if (S.state === "recording" || S.state === "starting") throw new Error(`already ${S.state}`);
  S = { state: "starting", dir: null, startedAt: Date.now(), pausedMs: 0, pausedAt: null, tracks: [], segments: [], seen: new Set(), pending: new Map(), seq: 0, capture: null, worker: null, workerWarm: false, poller: null, error: null, device: null, importTotal: 0 };
  const dir = path.join(MEETING_ROOT, stamp());
  mkdirSync(dir, { recursive: true });
  S.dir = dir;
  S.capture = spawn(PY, [CAPTURE, "--dir", dir, "--stop-file", path.join(dir, ".stop"), "--source", source || "both"], { env: ENV, windowsHide: true });
  S.capture.stdout.on("data", (d) => {
    for (const line of String(d).split("\n")) {
      if (!line.trim()) continue;
      try {
        const ev = JSON.parse(line);
        if (ev.event === "started" && Array.isArray(ev.tracks)) S.tracks = ev.tracks;
      } catch { /* ignore */ }
    }
  });
  S.capture.stderr.on("data", (d) => {
    const text = String(d).trim();
    if (text) S.error = text.split("\n").slice(-1)[0];
  });
  await new Promise((r) => setTimeout(r, 1500));
  if (!S.tracks.length) S.tracks = source === "mic" ? ["mic"] : source === "system" ? ["system"] : ["mic", "system"];
  S.worker = startWorker(engine || "whisper");
  S.poller = setInterval(scanChunks, 300);
  S.state = "recording";
  return snapshot();
}

function setPaused(paused) {
  if (S.state !== "recording") throw new Error(`not recording: ${S.state}`);
  const file = path.join(S.dir, ".pause");
  if (paused) {
    writeFileSync(file, "pause");
    if (!S.pausedAt) S.pausedAt = Date.now();
  } else {
    try {
      unlinkSync(file);
    } catch { /* ignore */ }
    if (S.pausedAt) {
      S.pausedMs = (S.pausedMs || 0) + (Date.now() - S.pausedAt);
      S.pausedAt = null;
    }
  }
  return snapshot();
}

async function importFile(tmpPath, origName, engine) {
  if (["recording", "starting", "stopping", "importing"].includes(S.state)) throw new Error(`busy: ${S.state}`);
  S = { state: "importing", dir: null, startedAt: Date.now(), tracks: ["mic"], segments: [], seen: new Set(), pending: new Map(), seq: 0, capture: null, worker: null, poller: null, error: null, device: null, importTotal: 0 };
  const dir = path.join(RECORDINGS, "导入 " + stamp());
  mkdirSync(dir, { recursive: true });
  S.dir = dir;
  const src = path.join(dir, "source" + (path.extname(origName || "") || ".bin"));
  try {
    renameSync(tmpPath, src);
  } catch {
    writeFileSync(src, readFileSync(tmpPath));
  }
  S.sourceFile = src;
  S.worker = startWorker(engine || "whisper");

  return new Promise((resolve, reject) => {
    let settled = false;
    const fail = (error) => {
      if (settled) return;
      settled = true;
      S.state = "error";
      S.error = String(error?.message ?? error);
      reject(error);
    };
    S.worker?.once("exit", (code) => fail(new Error(`asr worker exited ${code}`)));
    const imp = spawn(PY, [IMPORT, "--file", src, "--dir", dir], { env: ENV, windowsHide: true });
    S.capture = imp;
    const rl = readline.createInterface({ input: imp.stdout });
    rl.on("line", (line) => {
      let ev;
      try {
        ev = JSON.parse(line);
      } catch {
        return;
      }
      if (ev.event === "started" && Array.isArray(ev.tracks)) S.tracks = ev.tracks;
      else if (ev.event === "chunk") {
        S.importTotal += 1;
        submitChunk("mic", path.join(dir, "mic", ev.file), ev.offset);
      } else if (ev.event === "error") {
        S.error = ev.error;
      }
    });
    imp.stderr.on("data", (d) => {
      const t = String(d).trim();
      if (t) S.error = t.split("\n").slice(-1)[0];
    });
    imp.on("error", fail);
    imp.on("exit", async () => {
      try {
        const deadline = Date.now() + 900000;
        while (S.pending.size > 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 300));
        if (S.pending.size > 0) throw new Error("transcription timeout");
        persistTranscript();
        await runDiarize();
        try {
          S.segments = JSON.parse(readFileSync(path.join(dir, "transcript.json"), "utf8"));
          persistTranscript();
        } catch { /* ignore */ }
        if (S.worker && !S.workerWarm) {
          const w = S.worker;
          try { w.stdin.write('{"cmd":"quit"}\n'); } catch { /* ignore */ }
          setTimeout(() => w.kill(), 1500);
        }
        if (settled) return;
        settled = true;
        S.state = "done";
        S.error = null;
        resolve(snapshot());
      } catch (error) {
        fail(error);
      }
    });
  });
}

export function apply(ctx) {
  const register = (p, fn) => {
    try {
      ctx.webServer.register({
        kind: "exact",
        path: p,
        handler: async (req, res) => {
          try {
            const body = req.method === "POST" ? await readBody(req) : {};
            await fn(req, res, body);
          } catch (error) {
            sendJson(res, 400, { error: String(error?.message ?? error) });
          }
        },
      });
    } catch (error) {
      ctx.logger?.warn?.(`[meeting] route ${p} failed: ${String(error)}`);
    }
  };

  register(`${BASE}/status`, (req, res) => sendJson(res, 200, snapshot()));
  register(`${BASE}/start`, async (req, res, body) => sendJson(res, 200, await start(body.source, body.engine)));
  register(`${BASE}/stop`, async (req, res) => sendJson(res, 200, await stop()));
  register(`${BASE}/pause`, async (req, res, body) => sendJson(res, 200, setPaused(Boolean(body.paused))));
  register(`${BASE}/transcript`, (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const format = url.searchParams.get("format") || "json";
    sendJson(res, 200, { dir: S.dir, text: format === "txt" ? textOf(S.segments) : undefined, segments: format === "json" ? S.segments : undefined });
  });
  register(`${BASE}/minutes`, async (req, res, body) => {
    const result = await runMinutes(body, body.dir);
    sendJson(res, 200, result);
  });
  register(`${BASE}/reveal`, async (req, res, body) => {
    const target = body && body.dir ? String(body.dir) : "";
    if (!target.startsWith(MEETING_HOME)) throw new Error("path outside Meeting home");
    spawn("explorer", [target], { windowsHide: true, detached: true }).unref();
    sendJson(res, 200, { ok: true });
  });
  register(`${BASE}/sessions`, async (req, res) => {
    mkdirSync(MEETING_ROOT, { recursive: true });
    const entries = readdirSync(MEETING_ROOT, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => {
        const dir = path.join(MEETING_ROOT, d.name);
        const txt = path.join(dir, "transcript.txt");
        let chars = 0;
        try { chars = existsSync(txt) ? statSync(txt).size : 0; } catch { /* ignore */ }
        return { name: d.name, dir, chars };
      })
      .filter((e) => e.chars > 0)
      .sort((a, b) => (a.name < b.name ? 1 : -1));
    sendJson(res, 200, { root: MEETING_ROOT, sessions: entries.slice(0, 30) });
  });
  register(`${BASE}/health`, async (req, res) => {
    sendJson(res, 200, {
      python: existsSync(PY),
      capture: existsSync(CAPTURE),
      worker: existsSync(WORKER),
      model: existsSync(MODEL),
      funasr: existsSync(FUNASR_WORKER) && existsSync(FUNASR_MODEL),
      diarize: existsSync(DIARIZE) && existsSync(EMBED_MODEL),
      state: S.state,
      device: S.device,
      engine: S.engine,
      warm: WARM ? WARM.ready : false,
    });
  });

  try {
    ctx.webServer.register({
      kind: "exact",
      path: `${BASE}/import`,
      handler: async (req, res) => {
        try {
          const name = decodeURIComponent(String(req.headers["x-filename"] || "audio.bin"));
          mkdirSync(RECORDINGS, { recursive: true });
          const tmp = path.join(RECORDINGS, `.tmp-${Date.now()}${path.extname(name) || ".bin"}`);
          await pipeline(req, createWriteStream(tmp));
          const engine = String(req.headers["x-engine"] || "whisper");
          sendJson(res, 200, await importFile(tmp, name, engine));
        } catch (error) {
          sendJson(res, 400, { error: String(error?.message ?? error) });
        }
      },
    });
  } catch (error) {
    ctx.logger?.warn?.(`[meeting] import route failed: ${String(error)}`);
  }

  // Warm the high-accuracy engine so the first Fun-ASR session does not wait ~60s.
  if (process.env.MEETING_NO_PRELOAD !== "1" && existsSync(FUNASR_WORKER) && existsSync(FUNASR_MODEL)) {
    try {
      spawnWorker("funasr", true);
    } catch (error) {
      ctx.logger?.warn?.(`[meeting] funasr preload failed: ${String(error)}`);
    }
  }

  // ---------------------------------------------------------------- agent tools
  const listSessions = () => {
    if (!existsSync(MEETING_ROOT)) return [];
    return readdirSync(MEETING_ROOT, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => {
        const dir = path.join(MEETING_ROOT, d.name);
        const txt = path.join(dir, "transcript.txt");
        let chars = 0;
        try {
          chars = existsSync(txt) ? statSync(txt).size : 0;
        } catch { /* ignore */ }
        return { name: d.name, dir, transcriptChars: chars };
      })
      .sort((a, b) => (a.name < b.name ? 1 : -1));
  };

  const readTranscript = (session) => {
    const list = listSessions();
    const hit = session ? list.find((s) => s.name === session || s.dir === session) : list[0];
    if (!hit) return null;
    const txt = path.join(hit.dir, "transcript.txt");
    const md = path.join(hit.dir, "transcript.md");
    const body = existsSync(txt) ? readFileSync(txt, "utf8") : existsSync(md) ? readFileSync(md, "utf8") : "";
    return { ...hit, text: body };
  };

  const tools = [
    {
      name: "meeting_list",
      description: "List local meeting recordings (folder name, transcript size). Use before reading a transcript or drafting minutes.",
      parameters: { type: "object", properties: {} },
      async execute() {
        const list = listSessions().slice(0, 20);
        return { result: list.length ? list.map((s) => `${s.name}  (${s.transcriptChars} bytes)  ${s.dir}`).join("\n") : "No meeting recordings yet." };
      },
    },
    {
      name: "meeting_transcript",
      description: "Read a meeting transcript (plain text with [HH:MM:SS] and 本地/对方 labels). Omit session to read the latest recording. Use with the meeting minutes skill to produce the two HTML pages.",
      parameters: {
        type: "object",
        properties: {
          session: { type: "string", description: "Session folder name from meeting_list; omit for the latest." },
        },
      },
      async execute(args) {
        const hit = readTranscript(args && args.session);
        if (!hit) return { result: "No transcript found." };
        return { result: `Session: ${hit.name}\nDir: ${hit.dir}\n\n${hit.text || "(empty transcript)"}` };
      },
    },
  ];
  for (const tool of tools) {
    try {
      if (ctx.tools && typeof ctx.tools.register === "function") ctx.tools.register(tool);
    } catch (error) {
      ctx.logger?.warn?.(`[meeting] tool ${tool.name} failed: ${String(error)}`);
    }
  }
}
