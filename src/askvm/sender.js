'use strict';
// The Mac's sender (ASK.md Addendum D 2), a thread of Flow's main process: it watches Claude Code's and Codex's
// transcripts, reads only what is new in each, reduces every line to what the VM's index, records and fork tree read
// (askvm/reduce.js: no tool output, no thinking, no images) and sends it with each line's byte offset in the Mac file.
// A new turn is on the VM a few tens of milliseconds after Claude writes it. The first send goes newest first and
// picks up where the VM's copy stops (the VM says how far each file is copied), so it resumes after any restart on
// either side and keeps nothing of its own on disk. Files that are not being written to are read at a pace (a share
// of one core) so the first send never slows Flow down.

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { parentPort, workerData } = require('worker_threads');
const { reduceLine, fileState } = require('./reduce');
const { Client } = require('./client');

const facts = require('../search/segments');

const CHUNK = 1024 * 1024;
const LINE_MAX = 16 * 1024 * 1024;   // a longer line (a dumped output) is passed over and counted
const BATCH_BYTES = 256 * 1024;      // reduced bytes per request
const PRIME = 256 * 1024;            // read again before a resume point, for the tool calls whose results follow
const HAVE_BATCH = 2000;
const FOLLOWED = 256;
const SHARE = Number(workerData.share) || 0.25;
const UUID_FILE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.jsonl$/i;
const CODEX_FILE = /^rollout-.*\.jsonl$/;

const roots = { claude: workerData.claudeDir || '', codex: workerData.codexDir || '' };
const projects = roots.claude ? path.join(roots.claude, 'projects') : '';
let cfg = workerData.config || null;
const client = new Client({
  config: async () => cfg,
  refresh: () => new Promise((resolve) => {
    // main asks the VM for its address and token again
    refreshWaiters.push(resolve);
    parentPort.postMessage({ type: 'config?' });
  }),
  log: (t) => parentPort.postMessage({ type: 'log', text: t }),
});
const refreshWaiters = [];

const stats = { files: 0, backlog: 0, sent: 0, read: 0, lines: 0, pushes: 0, skipped: 0, firstDone: false, firstMs: 0, lastPushMs: 0, error: '', started: Date.now() };
const known = new Map();   // key -> { kind, rel, file, to (copied up to), ino, size, mtimeMs }
const due = new Set();     // keys written to just now: before the backlog
const backlog = [];        // keys, newest first
const inBacklog = new Set();
const states = new Map();  // key -> the reducer's fileState(), for the files being followed
let wake = null;
let stopping = false;
let rootsSent = false;

const keyOf = (kind, rel) => `${kind}:${rel}`;
let readBuffer = null;   // one for every read: files are read one at a time

function fileOf(kind, rel) {
  return kind === 'claude' ? path.join(projects, rel) : path.join(roots.codex, rel);
}

/* kind and rel of a path under the watched folders, or null for anything that is not a conversation's transcript. */
function classify(kind, rel) {
  const parts = rel.split(path.sep);
  if (kind === 'claude') return parts.length === 2 && UUID_FILE.test(parts[1]) ? { kind, rel: parts.join('/') } : null;
  if ((parts[0] === 'sessions' || parts[0] === 'archived_sessions') && CODEX_FILE.test(parts[parts.length - 1])) return { kind, rel: parts.join('/') };
  return null;
}

async function list() {
  const out = [];
  if (projects) {
    let dirs = [];
    try {
      dirs = await fs.promises.readdir(projects, { withFileTypes: true });
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
    }
    for (const d of dirs) {
      if (!d.isDirectory()) continue;
      let names = [];
      try {
        names = await fs.promises.readdir(path.join(projects, d.name));
      } catch (e) {
        if (e.code !== 'ENOENT' && e.code !== 'ENOTDIR') throw e;
      }
      for (const n of names) if (UUID_FILE.test(n)) out.push({ kind: 'claude', rel: `${d.name}/${n}` });
    }
  }
  if (roots.codex) {
    for (const sub of ['sessions', 'archived_sessions']) {
      let names = [];
      try {
        names = await fs.promises.readdir(path.join(roots.codex, sub), { recursive: true });
      } catch (e) {
        if (e.code !== 'ENOENT') throw e;
      }
      for (const n of names) {
        const c = classify('codex', path.join(sub, n));
        if (c) out.push(c);
      }
    }
  }
  return out;
}

/* Watches the folders: macOS with one FSEvents stream each, Linux with a watch per project folder. */
const watchers = [];
function watch(kind, top, depth) {
  if (!top || !fs.existsSync(top)) return;
  const onRel = (rel) => {
    const c = classify(kind, kind === 'codex' ? path.relative(roots.codex, path.join(top, rel)) : rel);
    if (!c) return;
    const key = keyOf(c.kind, c.rel);
    if (!known.has(key)) known.set(key, { ...c, file: fileOf(c.kind, c.rel), to: 0, ino: null, size: 0, mtimeMs: 0, fresh: true });
    due.add(key);
    if (wake) wake();
  };
  if (process.platform === 'darwin' || process.platform === 'win32') {
    const w = fs.watch(top, { recursive: true }, (_e, name) => name && onRel(String(name)));
    w.on('error', (e) => parentPort.postMessage({ type: 'log', text: `stopped watching ${top}: ${e.message}` }));
    watchers.push(w);
    return;
  }
  const add = (dir, d) => {
    let w;
    try {
      w = fs.watch(dir, (ev, name) => {
        if (!name) return;
        const p = path.join(dir, String(name));
        if (d < depth && ev === 'rename') fs.stat(p, (err, st) => { if (!err && st.isDirectory()) add(p, d + 1); });
        onRel(path.relative(top, p));
      });
    } catch (e) {
      if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return;
      throw e;
    }
    w.on('error', () => w.close());
    watchers.push(w);
    if (d < depth) for (const de of fs.readdirSync(dir, { withFileTypes: true })) if (de.isDirectory()) add(path.join(dir, de.name), d + 1);
  };
  add(top, 0);
}

/* The thread's CPU share stays under SHARE while it reads the backlog: after each chunk it rests in proportion. */
const threadCpu = () => {
  const u = typeof process.threadCpuUsage === 'function' ? process.threadCpuUsage() : process.cpuUsage();
  return (u.user + u.system) / 1000;
};
const pacing = { cpu: threadCpu(), wall: Date.now() };
async function pace() {
  const wait = (threadCpu() - pacing.cpu) / SHARE - (Date.now() - pacing.wall);
  if (wait > 0) await new Promise((r) => setTimeout(r, Math.min(wait, 2000)));
  pacing.cpu = threadCpu();
  pacing.wall = Date.now();
}

/* The reducer's state at a resume point: whether a line with a uuid came before it, and the tool calls just before
   it, so their results after it are matched to them. Nothing is sent. */
async function prime(fh, key, kind, from) {
  const st = fileState();
  states.set(key, st);
  if (from === 0) return st;
  const headLen = Math.min(from, 64 * 1024);
  const head = Buffer.allocUnsafe(headLen);
  await fh.read(head, 0, headLen, 0);
  const uuidAt = head.indexOf('"uuid":"');
  st.uuid = uuidAt >= 0 || from > headLen;
  const start = Math.max(0, from - PRIME);
  const buf = Buffer.allocUnsafe(from - start);
  const { bytesRead } = await fh.read(buf, 0, buf.length, start);
  const data = buf.subarray(0, bytesRead);
  let s = start === 0 ? 0 : data.indexOf(10) + 1;
  if (s === 0 && start > 0) return st;
  const seen = st.uuid;
  for (let e = data.indexOf(10, s); e >= 0; e = data.indexOf(10, s)) {
    const line = data.subarray(s, e);
    if (line.indexOf('"tool_use"') >= 0 || line.indexOf('"function_call"') >= 0) reduceLine(line, kind, st, facts);
    s = e + 1;
  }
  st.uuid = seen;
  return st;
}

function stateOf(key) {
  const m = states.get(key);
  if (m) {
    states.delete(key);
    states.set(key, m);
  }
  while (states.size > FOLLOWED) states.delete(states.keys().next().value);
  return m;
}

/* In this thread, so its CPU counts in the pace, and no other thread holds buffers for it. */
const gzip = (obj) => zlib.gzipSync(Buffer.from(JSON.stringify(obj)), { level: 4 });

async function push(files) {
  const body = { files };
  if (!rootsSent) body.roots = roots;
  const z = gzip(body);
  const t0 = Date.now();
  const r = await client.request('/v1/push', { bulk: true, body: z, gzip: true });
  rootsSent = true;
  stats.pushes += 1;
  stats.sent += z.length;
  stats.lastPushMs = Date.now() - t0;
  return r.files || [];
}

/* Sends what is new in one file, from where the VM's copy stops. live: being written to now (read at once, no pace).
   Resolves false when it stopped early for a file being written to (the backlog file is taken up again after). */
async function sendFile(key, live) {
  const k = known.get(key);
  if (!k) return true;
  let st;
  try {
    st = await fs.promises.stat(k.file);
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
    if (k.to > 0 || k.ino != null) await push([{ kind: k.kind, rel: k.rel, gone: true }]);
    known.delete(key);
    states.delete(key);
    return true;
  }
  if ((k.ino != null && k.ino !== st.ino) || st.size < k.to) {
    k.to = 0;
    states.delete(key);
  }
  k.ino = st.ino;
  k.size = st.size;
  k.mtimeMs = st.mtimeMs;
  if (st.size === k.to) return true;
  const fh = await fs.promises.open(k.file, 'r');
  let again = false;
  try {
    const fst = stateOf(key) || (await prime(fh, key, k.kind, k.to));
    let from = k.to;
    let at = from;
    let lineStart = from;   // where the line not yet complete starts: everything before it is read
    let parts = [];         // that line's bytes so far
    let partsLen = 0;
    let skipping = false;   // that line is longer than LINE_MAX: it is passed over
    let lines = [];
    let bytes = 0;
    const buf = readBuffer || (readBuffer = Buffer.allocUnsafe(CHUNK));
    // one push in flight while the next part is read; each waits for the one before it (the VM takes them in order)
    let inflight = null;
    const settle = async () => {
      if (!inflight) return true;
      const p = inflight;
      inflight = null;
      const { r, to } = await p;
      if (r.error) throw new Error(`the VM did not take ${k.rel}: ${r.error}`);
      if (r.need !== undefined) {
        // the VM's copy stops elsewhere (it restarted, or lost it): read again from there
        k.to = r.need;
        states.delete(key);
        again = true;
        return false;
      }
      k.to = to;
      return true;
    };
    const flush = async (to) => {
      if (!(await settle())) return false;
      const part = { kind: k.kind, rel: k.rel, ino: st.ino, from, to, lines };
      inflight = push([part]).then((rs) => ({ r: rs[0] || {}, to }));
      inflight.catch(() => {});
      lines = [];
      bytes = 0;
      from = to;
      return true;
    };
    while (at < st.size && !stopping) {
      const { bytesRead } = await fh.read(buf, 0, Math.min(CHUNK, st.size - at), at);
      if (!bytesRead) break;
      stats.read += bytesRead;
      const data = buf.subarray(0, bytesRead);
      let s = 0;
      for (let e = data.indexOf(10); e >= 0; e = data.indexOf(10, s)) {
        if (skipping) skipping = false;
        else {
          const line = partsLen ? Buffer.concat([...parts, data.subarray(0, e)]) : data.subarray(s, e);
          const r = reduceLine(line, k.kind, fst, facts);
          if (r) {
            lines.push([lineStart, r]);
            bytes += r.length;
            stats.lines += 1;
          }
        }
        parts = [];
        partsLen = 0;
        s = e + 1;
        lineStart = at + s;
      }
      if (!skipping && s < data.length) {
        if (partsLen + data.length - s > LINE_MAX) {
          skipping = true;
          parts = [];
          partsLen = 0;
          stats.skipped += 1;
        } else {
          parts.push(Buffer.from(data.subarray(s)));
          partsLen += data.length - s;
        }
      }
      at += bytesRead;
      if (bytes >= BATCH_BYTES && lineStart > from && !(await flush(lineStart))) return true;
      if (!live) {
        if (due.size) {
          // a conversation is being written to: it goes first, this one goes on after it
          if (lineStart > from && !(await flush(lineStart))) return true;
          await settle();
          return false;
        }
        await pace();
      }
    }
    // the copy stops at the last complete line; a line still being written is read with the next change
    if (lineStart > from && !(await flush(lineStart))) return true;
    await settle();
    return true;
  } finally {
    await fh.close();
    if (again) due.add(key);
  }
}

/* What the VM already has of every file, then the backlog newest first. */
async function first() {
  const t0 = Date.now();
  const all = await list();
  const stated = [];
  for (const c of all) {
    try {
      const st = await fs.promises.stat(fileOf(c.kind, c.rel));
      stated.push({ ...c, ino: st.ino, size: st.size, mtimeMs: st.mtimeMs });
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
    }
  }
  stated.sort((a, b) => b.mtimeMs - a.mtimeMs);
  for (let i = 0; i < stated.length; i += HAVE_BATCH) {
    const part = stated.slice(i, i + HAVE_BATCH);
    const r = await client.request('/v1/have', { bulk: true, body: { files: part.map((x) => ({ kind: x.kind, rel: x.rel, ino: x.ino })) } });
    r.files.forEach((h, j) => {
      const x = part[j];
      const key = keyOf(x.kind, x.rel);
      const k = known.get(key) || { ...x, file: fileOf(x.kind, x.rel) };
      known.set(key, { ...k, to: h.to, ino: h.to > 0 ? x.ino : null });
      if (h.to < x.size) {
        backlog.push(key);
        inBacklog.add(key);
      }
    });
  }
  stats.files = known.size;
  stats.backlog = backlog.length;
  parentPort.postMessage({ type: 'log', text: `${stated.length} transcripts, ${backlog.length} to send (listed in ${Date.now() - t0} ms)` });
}

async function loop() {
  for (;;) {
    while (!stopping) {
      try {
        if (!stats.listed) {
          await first();
          stats.listed = true;
        }
        if (due.size) {
          const key = due.values().next().value;
          due.delete(key);
          await sendFile(key, true);
          if (inBacklog.has(key) && key !== backlog[0]) {
            inBacklog.delete(key);
            backlog.splice(backlog.indexOf(key), 1);
          }
        } else if (backlog.length) {
          if (!(await sendFile(backlog[0], false))) continue;
          inBacklog.delete(backlog.shift());
          stats.backlog = backlog.length;
          if (!backlog.length && !stats.firstDone) {
            stats.firstDone = true;
            stats.firstMs = Date.now() - stats.started;
            parentPort.postMessage({ type: 'log', text: `first send done in ${Math.round(stats.firstMs / 1000)} s` });
          }
        } else break;
        stats.error = '';
      } catch (e) {
        stats.error = e.message;
        if (e.code !== 'unreachable') parentPort.postMessage({ type: 'log', text: `send failed: ${e.stack || e}` });
        await new Promise((r) => setTimeout(r, e.code === 'unreachable' ? 3000 : 10000));
      }
    }
    if (stopping) return;
    await new Promise((r) => {
      wake = r;
    });
    wake = null;
  }
}

parentPort.on('message', (m) => {
  if (!m) return;
  if (m.type === 'config') {
    cfg = m.config;
    client.cfg = null;
    for (const r of refreshWaiters.splice(0)) r(cfg);
  } else if (m.type === 'status') {
    parentPort.postMessage({ type: 'status', id: m.id, status: { ...stats, due: due.size, rssMB: Math.round(process.memoryUsage().rss / 1048576), heapMB: Math.round(process.memoryUsage().heapUsed / 1048576) } });
  } else if (m.type === 'stop') {
    stopping = true;
    clearInterval(rescan);
    for (const w of watchers) w.close();
    client.close();
    if (wake) wake();
    parentPort.postMessage({ type: 'stopped' });
  }
});

watch('claude', projects, 1);
if (roots.codex) {
  watch('codex', path.join(roots.codex, 'sessions'), 4);
  watch('codex', path.join(roots.codex, 'archived_sessions'), 1);
}
// a change a watcher missed (a folder made after the start, a dropped event) is found within a minute
const rescan = setInterval(() => {
  if (!stats.listed || stopping) return;
  list().then(async (all) => {
    for (const c of all) {
      const key = keyOf(c.kind, c.rel);
      const k = known.get(key);
      let st;
      try {
        st = await fs.promises.stat(fileOf(c.kind, c.rel));
      } catch (e) {
        continue;
      }
      if (inBacklog.has(key)) continue;
      if (!k) known.set(key, { ...c, file: fileOf(c.kind, c.rel), to: 0, ino: null, size: 0, mtimeMs: 0 });
      if (!k || st.size !== k.size || (k.ino != null && st.ino !== k.ino)) due.add(key);
    }
    if (due.size && wake) wake();
  }).catch((e) => parentPort.postMessage({ type: 'log', text: `looking for new transcripts: ${e.message}` }));
}, Number(workerData.rescanMs) || 60000);
rescan.unref();
loop().catch((e) => parentPort.postMessage({ type: 'log', text: `sender stopped: ${e.stack || e}` }));
