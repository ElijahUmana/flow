'use strict';
// Main's side of the "what happened" records (ASK.md Addendum B): starts search/digest-worker.js, gives it the
// conversations the index knows (newest first) and each transcript that grows, and hands its records to the index
// (indexDigest), which keeps them and finds them by words and vectors as kind 'digest'. The records are built where
// the transcripts are, since they are read from tool output that never leaves its machine (Addendum D): the index is
// this process's sessions.js, or whatever start({ index }) is given with the same three calls (conversations,
// onIndexed, indexDigest), such as the sender that hands the Mac's records to the index on the VM.

const path = require('path');
const { Worker } = require('worker_threads');

let dir = '';
let worker = null;
let unsubscribe = null;
let last = null;
let taking = Promise.resolve();
const waiting = [];

function setCacheDir(d) {
  if (d && d !== dir) {
    stop();
    dir = d;
  }
}

function folder() {
  if (dir) return dir;
  if (process.type === 'browser') return path.join(require('electron').app.getPath('userData'), 'ask-digests');
  throw new Error('flow digests: no folder for their progress (call setCacheDir)');
}

async function take(w, ix, m) {
  let ok = true;
  try {
    await Promise.all(m.items.map((d) => ix.indexDigest(d)));
  } catch (e) {
    ok = false;
    console.error(`[flow] digests: the index did not take ${m.items.length} record(s), they will be read again: ${e.message}`);
  }
  w.postMessage({ type: 'ack', id: m.id, ok });
}

/* Starts the records' worker once; later calls return the same one. opts: { index } (default: sessions.js),
   { share, rate } pace the first pass (a share of one core, bytes a second). */
async function start(opts) {
  if (worker) return worker;
  const { index: given, ...pacing } = opts || {};
  const ix = given || require('./sessions');
  // A small heap: V8 collects early instead of growing (Addendum B: Ask's memory stays under 300 MB). The largest
  // thing the worker holds is one 1 MB read buffer and one parsed line of at most that size.
  const w = new Worker(path.join(__dirname, 'search', 'digest-worker.js'), {
    workerData: { dir: folder(), ...pacing },
    resourceLimits: { maxOldGenerationSizeMb: 48, maxYoungGenerationSizeMb: 8 },
  });
  worker = w;
  w.unref();
  w.on('message', (m) => {
    if (!m) return;
    if (m.type === 'records') taking = Promise.all([taking, take(w, ix, m)]);
    else if (m.type === 'status') {
      last = m.status;
      for (const done of waiting.splice(0)) done(last);
    }
  });
  w.on('error', (e) => console.error(`[flow] digests worker failed: ${e.stack || e}`));
  w.on('exit', (code) => {
    if (code) console.error(`[flow] digests worker exited with code ${code}`);
    if (worker === w) {
      worker = null;
      if (unsubscribe) unsubscribe();
      unsubscribe = null;
    }
  });
  unsubscribe = ix.onIndexed((e) => {
    if (worker === w && e && e.kind === 'turn' && Array.isArray(e.files) && e.files.length) w.postMessage({ type: 'grew', files: e.files });
  });
  const list = await ix.conversations({ limit: 1000000 });
  if (worker === w) w.postMessage({ type: 'backlog', items: list });
  return w;
}

/* The worker's progress: { files, read, records, bytes, built (its first list done), buildMs, idle (nothing left to
   read now), backlog, live, rssMB, cpuMs, ... }. */
function status() {
  if (!worker) return Promise.resolve(last);
  return new Promise((resolve) => {
    waiting.push(resolve);
    worker.postMessage({ type: 'status' });
  });
}

function stop() {
  if (!worker) return;
  const w = worker;
  worker = null;
  if (unsubscribe) unsubscribe();
  unsubscribe = null;
  // Records the index is taking now are answered first, so the worker writes down that they are in.
  taking.then(() => w.postMessage({ type: 'stop' }));
  setTimeout(() => w.terminate(), 2000).unref();
}

module.exports = { start, stop, status, setCacheDir };
