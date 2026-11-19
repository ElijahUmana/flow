'use strict';
// The fork tree's own thread. It reads every Claude Code transcript under its roots once, newest first and at a
// gentle pace, then watches them and reads only the bytes a transcript gains (a /branch writes a whole new file, a
// turn appends a line), and tells main what changed: the families (core.js) and each conversation's title and file.
// Main keeps that table and answers every question synchronously (api.js), so this thread never holds up an answer.
// A cache on disk (the facts of every conversation read so far, a few MB) makes a restart read only what changed.

const { parentPort, workerData } = require('worker_threads');
const fs = require('fs');
const path = require('path');
const { Facts, readInto } = require('./facts');
const { Tree } = require('./core');

const UUID_FILE = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i;
const CACHE_VERSION = 1;
// The first pass reads every transcript once (tens of GB on a Mac): a quarter of one core and at most 64 MB/s, like
// the index's own first build. Transcripts that change after that are read at once.
const SHARE = workerData.share || 0.25;
const RATE = workerData.rate || 64 * 1024 * 1024;
const STEP = 16 * 1024 * 1024;
const SETTLE_MS = 300;
const SAVE_MS = 60000;
const LIVE_WAIT_MS = 30;

const roots = (workerData.roots || []).map((r) => ({ dir: r.dir, host: r.host || '' }));
const cacheFile = workerData.cacheDir ? path.join(workerData.cacheDir, 'tree-cache.bin') : '';
const tree = new Tree();
const files = new Map();       // file -> { id, host, ino, read, facts }
const byId = new Map();        // id -> file
const backlog = [];            // files to read on the first pass, newest first
const live = new Set();        // files a watcher says changed
const infoDirty = new Set();
const status = { built: false, read: 0, bytes: 0, files: 0, cpuMs: 0, startedAt: Date.now(), builtMs: 0, restored: 0, errors: 0 };
let stopping = false;
let wake = null;
let lastSave = 0;
let saveDirty = false;
const buf = Buffer.allocUnsafe(1024 * 1024);

const sleep = (ms) => new Promise((r) => {
  const t = setTimeout(() => {
    wake = null;
    r();
  }, ms);
  wake = () => {
    clearTimeout(t);
    wake = null;
    r();
  };
});

function entryFor(file, id, host) {
  let e = files.get(file);
  if (!e) {
    e = { id, host, ino: 0, read: 0, facts: new Facts(id) };
    files.set(file, e);
    byId.set(id, file);
  }
  return e;
}

/* Reads what file gained since last time, at most max bytes; a transcript replaced or cut back is read again from its
   start. Returns the bytes read, or -1 when the file is gone. */
function readSome(file, max = Infinity) {
  const e = files.get(file);
  let st;
  try {
    st = fs.statSync(file);
  } catch (err) {
    if (err.code !== 'ENOENT' && err.code !== 'ENOTDIR') throw err;
    gone(file);
    return -1;
  }
  if (e.ino && (st.ino !== e.ino || st.size < e.read)) {
    e.read = 0;
    e.facts = new Facts(e.id);
    tree.feed(e.id, {}, { file, host: e.host, reset: true });
  }
  e.ino = st.ino;
  if (st.size <= e.read) return 0;
  const from = e.read;
  const to = Math.min(st.size, from + max);
  e.read = readInto(e.facts, file, from, to, buf);
  tree.feed(e.id, e.facts.take(), { file, host: e.host });
  infoDirty.add(e.id);
  saveDirty = true;
  return e.read - from;
}

function gone(file) {
  const e = files.get(file);
  if (!e) return;
  files.delete(file);
  if (byId.get(e.id) === file) byId.delete(e.id);
  tree.drop(e.id);
  infoDirty.add(e.id);
  saveDirty = true;
}

/* Every top-level transcript of a root (Claude Code keeps a project's conversations one folder down). */
function listRoot(root) {
  const out = [];
  let projects;
  try {
    projects = fs.readdirSync(root.dir, { withFileTypes: true });
  } catch (e) {
    if (e.code === 'ENOENT') return out;
    throw e;
  }
  for (const p of projects) {
    if (!p.isDirectory()) continue;
    const dir = path.join(root.dir, p.name);
    let names;
    try {
      names = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      const m = UUID_FILE.exec(name);
      if (!m) continue;
      const file = path.join(dir, name);
      try {
        const st = fs.statSync(file);
        if (st.isFile()) out.push({ file, id: m[1].toLowerCase(), host: root.host, mtimeMs: st.mtimeMs });
      } catch {
        // gone meanwhile
      }
    }
  }
  return out;
}

// ---------- watching ----------

const watchers = [];

/* Calls onFile for each change to a file one folder down. macOS watches the tree with one FSEvents stream; on Linux
   each project folder gets an inotify watch, and a folder made later gets one when it appears. */
function watchRoot(root, onFile) {
  if (process.platform === 'darwin' || process.platform === 'win32') {
    const w = fs.watch(root.dir, { recursive: true }, (_ev, name) => {
      if (name) onFile(path.join(root.dir, String(name)));
    });
    w.on('error', (e) => log(`stopped watching ${root.dir}: ${e.message}`));
    watchers.push(w);
    return;
  }
  const seen = new Set();
  const add = (dir, depth) => {
    if (seen.has(dir)) return;
    let w;
    try {
      w = fs.watch(dir, (ev, name) => {
        if (!name) return;
        const p = path.join(dir, String(name));
        if (depth === 0 && ev === 'rename') {
          fs.stat(p, (err, st) => {
            if (!err && st.isDirectory()) {
              add(p, 1);
              // a folder made with files already in it (a copy): look at them now
              fs.readdir(p, (e2, names) => {
                if (!e2) for (const n of names) onFile(path.join(p, n));
              });
            }
          });
        }
        if (depth === 1) onFile(p);
      });
    } catch (e) {
      if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return;
      throw e;
    }
    w.on('error', () => {
      w.close();
      seen.delete(dir);
    });
    seen.add(dir);
    watchers.push(w);
    if (depth === 0) {
      for (const d of fs.readdirSync(dir, { withFileTypes: true })) if (d.isDirectory()) add(path.join(dir, d.name), 1);
    }
  };
  try {
    add(root.dir, 0);
  } catch (e) {
    log(`cannot watch ${root.dir}: ${e.message}`);
  }
}

function changed(file, root) {
  const m = UUID_FILE.exec(path.basename(file));
  if (!m) return;
  entryFor(file, m[1].toLowerCase(), root.host);
  live.add(file);
  if (wake) wake();
}

// ---------- telling main ----------

let lastPost = 0;

function settleAndPost(force = false) {
  const t0 = performance.now();
  const r = tree.settle();
  const infos = [];
  for (const id of infoDirty) infos.push(tree.info(id) || { sessionId: id, gone: true });
  infoDirty.clear();
  if (!r.families.length && !r.alone.length && !infos.length && !force) return;
  lastPost = Date.now();
  parentPort.postMessage({ type: 'update', families: r.families, alone: r.alone, infos, settleMs: +(performance.now() - t0).toFixed(1), at: lastPost });
}

function log(msg) {
  parentPort.postMessage({ type: 'log', msg });
}

// ---------- cache ----------

function saveCache() {
  if (!cacheFile || !saveDirty) return;
  saveDirty = false;
  lastSave = Date.now();
  const recs = [];
  const parts = [];
  let at = 0;
  for (const [file, e] of files) {
    const s = tree.save(e.id);
    if (!s) continue;
    const blob = [s.arrays.u, s.arrays.off, s.arrays.at, s.arrays.kind].map((a) => Buffer.from(a.buffer, a.byteOffset, a.byteLength));
    s.rec.read = e.read;
    s.rec.ino = e.ino;
    s.rec.file = file;
    s.rec.at = at;
    for (const b of blob) {
      parts.push(b);
      at += b.length;
    }
    // keep each conversation's Float64 arrays 8-byte aligned in the file
    const pad = (8 - (at % 8)) % 8;
    if (pad) {
      parts.push(Buffer.alloc(pad));
      at += pad;
    }
    recs.push(s.rec);
  }
  const head = Buffer.from(JSON.stringify({ version: CACHE_VERSION, roots, recs }));
  const len = Buffer.alloc(8);
  len.writeUInt32LE(head.length, 0);
  const headPad = Buffer.alloc((8 - ((8 + head.length) % 8)) % 8);
  const tmp = `${cacheFile}.${process.pid}.tmp`;
  try {
    fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
    fs.writeFileSync(tmp, Buffer.concat([len, head, headPad, ...parts]));
    fs.renameSync(tmp, cacheFile);
  } catch (e) {
    saveDirty = true;
    log(`could not save the tree cache: ${e.message}`);
  }
}

/* The facts of the last run, for the transcripts that are still what they were (same file, not shorter). */
function loadCache(listed) {
  if (!cacheFile) return;
  let data;
  try {
    data = fs.readFileSync(cacheFile);
  } catch (e) {
    if (e.code !== 'ENOENT') log(`could not read the tree cache: ${e.message}`);
    return;
  }
  let head;
  try {
    const n = data.readUInt32LE(0);
    head = JSON.parse(data.toString('utf8', 8, 8 + n));
    const base = 8 + n + ((8 - ((8 + n) % 8)) % 8);
    if (head.version !== CACHE_VERSION || JSON.stringify(head.roots) !== JSON.stringify(roots)) return;
    const byFile = new Map(listed.map((x) => [x.file, x]));
    for (const rec of head.recs) {
      const l = byFile.get(rec.file);
      if (!l) continue;
      let st;
      try {
        st = fs.statSync(rec.file);
      } catch {
        continue;
      }
      if (st.ino !== rec.ino || st.size < rec.read) continue;
      let o = base + rec.at;
      const take = (Type, count) => {
        const a = new Type(data.buffer.slice(data.byteOffset + o, data.byteOffset + o + count * Type.BYTES_PER_ELEMENT));
        o += count * Type.BYTES_PER_ELEMENT;
        return a;
      };
      const arrays = { u: take(Uint32Array, 4 * rec.n), off: take(Float64Array, rec.n), at: take(Float64Array, rec.n), kind: take(Uint8Array, rec.n) };
      const c = tree.restore(rec, arrays);
      const e = entryFor(rec.file, rec.id, l.host);
      e.ino = rec.ino;
      e.read = rec.read;
      // the reader goes on where it stopped, knowing what it already saw
      e.facts.firstTurnSeen = c.n > 0;
      e.facts.headSeen = c.hasHead || c.n > 0;
      e.facts.forkedSeen = !!c.forked;
      e.facts.forkedParent = c.forked ? c.forked.sessionId : '';
      e.facts.firstSeen = !!c.first;
      infoDirty.add(rec.id);
      status.restored++;
    }
  } catch (e) {
    log(`the tree cache is unreadable, reading everything again: ${e.message}`);
  }
}

// ---------- the loop ----------

async function pace(bytes, busyMs) {
  const wait = Math.max(busyMs * (1 - SHARE) / SHARE, (bytes / RATE) * 1000 - busyMs);
  if (wait > 1) await sleep(Math.min(wait, 2000));
}

function cpuMs() {
  const u = process.cpuUsage();
  return (u.user + u.system) / 1000;
}

async function readLive() {
  let n = 0;
  for (const file of [...live]) {
    live.delete(file);
    if (!files.has(file)) continue;
    const c0 = cpuMs();
    try {
      // a live transcript is read whole, however much it gained (a branch is a whole copy)
      while (readSome(file, STEP) > 0) n++;
    } catch (e) {
      status.errors++;
      log(`could not read ${file}: ${e.message}`);
    }
    status.cpuMs += cpuMs() - c0;
  }
  return n;
}

async function run() {
  const listed = [];
  for (const root of roots) listed.push(...listRoot(root));
  listed.sort((a, b) => b.mtimeMs - a.mtimeMs);
  status.files = listed.length;
  loadCache(listed);
  if (status.restored) settleAndPost(true);
  for (const root of roots) watchRoot(root, (file) => changed(file, root));
  for (const x of listed) {
    const e = entryFor(x.file, x.id, x.host);
    if (!e.ino || fs.statSync(x.file).size > e.read) backlog.push(x.file);
  }
  let lastSettle = 0;
  while (!stopping) {
    if (live.size) {
      await sleep(LIVE_WAIT_MS);  // let a burst of writes land, then read it once
      await readLive();
      settleAndPost();
      continue;
    }
    if (backlog.length) {
      const file = backlog[0];
      const c0 = cpuMs();
      const t0 = performance.now();
      let n = 0;
      try {
        n = files.has(file) ? readSome(file, STEP) : -1;
      } catch (e) {
        status.errors++;
        log(`could not read ${file}: ${e.message}`);
        n = -1;
      }
      if (n <= 0) {
        backlog.shift();
        status.read++;
      } else status.bytes += n;
      const busy = performance.now() - t0;
      status.cpuMs += cpuMs() - c0;
      if (Date.now() - lastSettle > SETTLE_MS) {
        settleAndPost();
        lastSettle = Date.now();
      }
      if (n > 0) await pace(n, busy);
      if (!backlog.length) {
        settleAndPost(true);
        status.built = true;
        status.builtMs = Date.now() - status.startedAt;
        parentPort.postMessage({ type: 'built', status: { ...status } });
        saveCache();
      }
      continue;
    }
    if (!status.built) {
      status.built = true;
      status.builtMs = Date.now() - status.startedAt;
      settleAndPost(true);
      parentPort.postMessage({ type: 'built', status: { ...status } });
      saveCache();
    }
    if (saveDirty && Date.now() - lastSave > SAVE_MS) saveCache();
    await sleep(SAVE_MS);
  }
}

parentPort.on('message', (m) => {
  if (!m || typeof m !== 'object') return;
  if (m.type === 'feed') {
    // facts from elsewhere (the Mac's sender): the same shape facts.js makes
    tree.feed(m.id, m.facts || {}, m.opts || {});
    infoDirty.add(m.id);
    saveDirty = true;
    settleAndPost();
  } else if (m.type === 'touch') {
    for (const f of m.files || []) {
      const root = roots.find((r) => f.startsWith(r.dir + path.sep)) || { host: '' };
      changed(f, root);
    }
  } else if (m.type === 'status') {
    const mem = process.memoryUsage();
    parentPort.postMessage({ type: 'reply', id: m.id, value: { ...status, backlog: backlog.length, tree: tree.stats(), heapMB: +(mem.heapUsed / 1048576).toFixed(1), externalMB: +(mem.external / 1048576).toFixed(1) } });
  } else if (m.type === 'stop') {
    stopping = true;
    for (const w of watchers) w.close();
    try {
      saveDirty = true;
      saveCache();
    } finally {
      parentPort.postMessage({ type: 'stopped' });
    }
    if (wake) wake();
  }
});

run().catch((e) => {
  log(`the fork tree stopped: ${e.stack || e.message}`);
  parentPort.postMessage({ type: 'failed', error: e.message });
});
