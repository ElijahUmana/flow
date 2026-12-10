'use strict';
// The "what happened" records (digest.js) of every Claude Code and Codex conversation, built in a thread of their own
// so neither Flow's UI nor the index's thread (which answers ⌘K and Ask) waits on them. Conversations go newest first;
// one that is being written to goes before the backlog, and only its new lines are read: the segment still open stays
// in memory for the most recent few. The backlog is paced to a small share of one core and of the disk, like the
// index's own first build, so the first full pass does not slow anything else down.
//
// Records go to main in batches ({ type: 'records', id, items }); main hands them to the index (sessions.indexDigest)
// and answers { type: 'ack', id }, and the next batch waits for that answer.
//
// progress.json in workerData.dir keeps, per transcript: its inode, how far it was read, where its open segment
// starts, its title, folder and branch, and how many records it gave, so a restart reads on from where it stopped.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { parentPort, workerData } = require('worker_threads');
const { read, Segmenter, CHUNK } = require('./segments');
const { record } = require('./digest');

const V = 1;
const BATCH = 200;
// Progress lost to a crash costs only a second read whose records the index already holds (a no-op there).
const SAVE_MS = 30000;
const STATUS_MS = 2000;
const LIVE_GAP = 1000;
const LIVE_RECENT = 10 * 60 * 1000;
const RETRY_MS = Number(workerData.retryMs) || 30000;
// A record the index takes is embedded again: the open segment of a conversation being written to is sent at most
// this often (its new turns are findable at once on their own); a new or closed segment's record goes at once.
const OPEN_EVERY = Number(workerData.openEvery) || 15000;
const KEEP_OPEN = 32;
const SHARE = Number(workerData.share) || 0.2;
const RATE = Number(workerData.rate) || 48 * 1024 * 1024;
const UUID = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i;
const CODEX = /(^|\/)rollout-[^/]*\.jsonl$/;

const STATE = path.join(workerData.dir, 'progress.json');
const BUFFER = Buffer.allocUnsafe(CHUNK);
const hashOf = (s) => crypto.createHash('sha1').update(s).digest('base64url').slice(0, 16);

let state = { v: V, files: {} };
let dirty = false;
let savedAt = 0;
const backlog = [];
const backlogSet = new Set();
const live = new Map();
const readAt = new Map();
const warm = new Map();
const stats = { started: Date.now(), files: 0, read: 0, records: 0, bytes: 0, readMs: 0, built: false, buildMs: 0, error: '' };
let wakeUp = null;
let working = false;
let haveBacklog = false;
let stopping = false;
let batchNo = 0;
const acks = new Map();

function load() {
  try {
    const s = JSON.parse(fs.readFileSync(STATE, 'utf8'));
    if (s && s.v === V && s.files && typeof s.files === 'object') state = s;
  } catch (e) {
    if (e.code !== 'ENOENT') console.warn(`[flow] digests: starting over, progress.json unreadable: ${e.message}`);
  }
}

function save(force) {
  if (!dirty || (!force && Date.now() - savedAt < SAVE_MS)) return;
  fs.mkdirSync(workerData.dir, { recursive: true });
  const tmp = `${STATE}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state));
  fs.renameSync(tmp, STATE);
  dirty = false;
  savedAt = Date.now();
}

const threadCpu = () => {
  const u = typeof process.threadCpuUsage === 'function' ? process.threadCpuUsage() : process.cpuUsage();
  return (u.user + u.system) / 1000;
};
const pacing = { cpu: 0, wall: 0, bytes: 0 };
/* Waits so this thread uses at most SHARE of a core and reads at most RATE bytes a second. */
async function pace(bytes) {
  pacing.bytes += bytes;
  const wall = Date.now() - pacing.wall;
  const wait = Math.max((threadCpu() - pacing.cpu) / SHARE - wall, (pacing.bytes / RATE) * 1000 - wall, 0);
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  pacing.cpu = threadCpu();
  pacing.wall = Date.now();
  pacing.bytes = 0;
}

function jobOf(file) {
  const m = UUID.exec(file);
  return m ? { file, sessionId: m[1].toLowerCase(), format: CODEX.test(file) ? 'codex' : 'claude' } : null;
}

function wake() {
  if (wakeUp) {
    const w = wakeUp;
    wakeUp = null;
    w();
  }
}

function send(items) {
  const id = ++batchNo;
  return new Promise((resolve) => {
    acks.set(id, resolve);
    parentPort.postMessage({ type: 'records', id, items });
  });
}

/* wrapUuid and wrapOffset name the line of the assistant's own words that the record calls what the turn came to
   (Segment.outcome), so the index can treat it as the turn's wrap-up (ASK.md Addendum C). */
function item(job, seg) {
  const end = seg.outcome().at;
  return {
    sessionId: job.sessionId,
    segment: {
      fromUuid: seg.fromUuid, toUuid: seg.toUuid, fromOffset: seg.fromOffset, toOffset: seg.toOffset, at: seg.at,
      wrapUuid: end ? end.uuid : null, wrapOffset: end ? end.offset : null,
    },
    text: '',
  };
}

/* Reads what is new in one transcript and gives the records of its segments. */
async function digest(job, gentle) {
  const { file } = job;
  let st;
  try {
    st = await fs.promises.stat(file);
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
    delete state.files[file];
    warm.delete(file);
    dirty = true;
    return;
  }
  let s = state.files[file];
  if (s && (s.ino !== st.ino || st.size < s.end)) {
    s = null;
    warm.delete(file);
  }
  if (!s) {
    s = state.files[file] = { ino: st.ino, end: 0, from: 0, meta: null, sent: 0, open: '', openFrom: -1, openAt: 0, stale: false };
    dirty = true;
  }
  if (s.end === st.size && !s.stale) return;
  const agent = job.format === 'codex' ? 'Codex' : 'Claude';
  const hot = warm.get(file);
  const useHot = hot && hot.end === s.end;
  const from = useHot ? s.end : s.from;
  const seg = useHot ? hot.seg : new Segmenter(job.format, s.meta, null);
  let batch = [];
  let last = null;
  const flush = async () => {
    if (!batch.length) return;
    const items = batch;
    batch = [];
    if (!(await send(items))) throw Object.assign(new Error('the index did not take the records'), { retry: true });
    stats.records += items.length;
    s.sent += items.length;
    if (last) {
      s.from = last.toOffset;
      s.end = last.toOffset;
      s.meta = seg.meta;
      s.open = '';
      warm.delete(file);
    }
    dirty = true;
  };
  const t0 = Date.now();
  const r = await read(file, {
    seg, from, format: job.format, pace: gentle ? pace : null, buffer: BUFFER,
    onSegment: async (x) => {
      const it = item(job, x);
      it.text = record(x, seg.meta, agent);
      batch.push(it);
      last = x;
      if (batch.length >= BATCH) await flush();
    },
  });
  if (r.open) {
    const text = record(r.open, seg.meta, agent);
    const h = hashOf(text);
    const now = Date.now();
    if (h !== s.open && (gentle || r.open.fromOffset !== s.openFrom || now - s.openAt >= OPEN_EVERY)) {
      const it = item(job, r.open);
      it.text = text;
      batch.push(it);
      last = null;
      await flush();
      Object.assign(s, { open: h, openFrom: r.open.fromOffset, openAt: now, stale: false });
    } else if (h !== s.open) {
      s.stale = true;
      if (!live.has(file)) live.set(file, { job, due: s.openAt + OPEN_EVERY });
    }
  }
  await flush();
  stats.bytes += r.end - from;
  stats.readMs += Date.now() - t0;
  stats.read += 1;
  s.end = r.end;
  s.from = r.open ? r.open.fromOffset : r.end;
  s.meta = seg.meta;
  dirty = true;
  if (r.open) {
    warm.delete(file);
    warm.set(file, { seg: r.seg, end: r.end });
    if (warm.size > KEEP_OPEN) warm.delete(warm.keys().next().value);
  }
}

function next() {
  const now = Date.now();
  let soonest = Infinity;
  for (const [file, j] of live) {
    if (j.due <= now) {
      live.delete(file);
      readAt.delete(file);
      readAt.set(file, now);
      if (readAt.size > 256) readAt.delete(readAt.keys().next().value);
      return { job: j.job, gentle: false };
    }
    soonest = Math.min(soonest, j.due);
  }
  while (backlog.length) {
    const job = backlog.shift();
    backlogSet.delete(job.file);
    if (!live.has(job.file)) return { job, gentle: true };
  }
  return { wait: soonest === Infinity ? null : soonest - now };
}

async function loop() {
  while (!stopping) {
    const n = next();
    if (n.job) {
      working = true;
      try {
        await digest(n.job, n.gentle);
      } catch (e) {
        stats.error = `${path.basename(n.job.file)}: ${e.message}`;
        warm.delete(n.job.file);
        if (e.retry) live.set(n.job.file, { job: n.job, due: Date.now() + RETRY_MS });
        else console.error(`[flow] digests: ${n.job.file}: ${e.stack || e}`);
      }
      working = false;
      save(false);
      continue;
    }
    if (!stats.built && haveBacklog) {
      stats.built = true;
      stats.buildMs = Date.now() - stats.started;
      status();
    }
    save(true);
    await new Promise((r) => {
      wakeUp = r;
      if (n.wait != null) setTimeout(wake, n.wait);
    });
  }
}

/* The conversations the index knows, newest first ({ file, sessionId, provider, mtimeMs, digests }). A conversation
   the index holds no records for (a rebuilt index) is read again from its start. */
function takeBacklog(items) {
  const list = [];
  for (const c of items) {
    const job = c && typeof c.file === 'string' ? jobOf(c.file) : null;
    if (!job) continue;
    const s = state.files[job.file];
    if (s && s.sent > 0 && c.digests === 0) {
      delete state.files[job.file];
      warm.delete(job.file);
      dirty = true;
    }
    list.push({ ...job, mtimeMs: Number(c.mtimeMs) || 0 });
  }
  list.sort((a, b) => b.mtimeMs - a.mtimeMs);
  backlog.length = 0;
  backlogSet.clear();
  for (const j of list) {
    backlog.push(j);
    backlogSet.add(j.file);
  }
  stats.files = Math.max(stats.files, list.length);
  haveBacklog = true;
  wake();
}

/* Transcripts that just grew. One written in the last few minutes is read at once (at most every LIVE_GAP); an old
   one (the index's own first pass over it) joins the backlog in time order. */
async function grew(files) {
  const now = Date.now();
  for (const file of files) {
    const job = typeof file === 'string' ? jobOf(file) : null;
    if (!job) continue;
    let mtimeMs = 0;
    try {
      mtimeMs = (await fs.promises.stat(file)).mtimeMs;
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
    }
    if (now - mtimeMs < LIVE_RECENT || !mtimeMs) {
      if (!live.has(file)) live.set(file, { job, due: Math.max(now, (readAt.get(file) || 0) + LIVE_GAP) });
    } else if (!backlogSet.has(file)) {
      const at = backlog.findIndex((b) => b.mtimeMs < mtimeMs);
      backlog.splice(at < 0 ? backlog.length : at, 0, { ...job, mtimeMs });
      backlogSet.add(file);
      stats.files += 1;
    }
  }
  wake();
}

const memory = () => {
  const m = process.memoryUsage();
  const mb = (n) => Math.round(n / 1e6);
  return { rssMB: mb(m.rss), heapMB: mb(m.heapUsed), heapTotalMB: mb(m.heapTotal), externalMB: mb(m.external), buffersMB: mb(m.arrayBuffers) };
};

function status() {
  parentPort.postMessage({
    type: 'status',
    status: {
      ...stats, backlog: backlog.length, live: live.size, warm: warm.size, known: Object.keys(state.files).length,
      idle: haveBacklog && !working && !backlog.length && !live.size,
      ...memory(), cpuMs: Math.round(threadCpu()),
    },
  });
}

parentPort.on('message', (m) => {
  if (!m) return;
  if (m.type === 'ack') {
    const done = acks.get(m.id);
    acks.delete(m.id);
    if (done) done(m.ok !== false);
  } else if (m.type === 'backlog') {
    takeBacklog(Array.isArray(m.items) ? m.items : []);
  } else if (m.type === 'grew') {
    grew(Array.isArray(m.files) ? m.files : []).catch((e) => console.error(`[flow] digests: ${e.stack || e}`));
  } else if (m.type === 'status') {
    status();
  } else if (m.type === 'stop') {
    stopping = true;
    save(true);
    process.exit(0);
  }
});

load();
setInterval(status, STATUS_MS).unref();
loop().catch((e) => {
  console.error(`[flow] digests stopped: ${e.stack || e}`);
  process.exit(1);
});
