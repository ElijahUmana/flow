'use strict';
// Flow Ask's fork tree in main (ASK.md Addendum C 3): which conversations are branches of which, where each split, and
// what that means for a question. A worker thread (tree/worker.js) reads the transcripts and keeps the families; this
// module keeps the table it sends and answers synchronously:
//   tree.family(id), tree.splitAt(id), tree.relation(a, b), tree.origin(id, uuid, where)   (tree/api.js)
//   tree.plan(question), tree.apply(plan, results), tree.searches(plan, results)
//                                                     "the original", "the branch", "before I branched", "the fork of X"
//   tree.feed(id, facts, opts)                        facts read elsewhere (the Mac's sender, ASK.md Addendum D)
//   tree.onChange(fn), tree.status(), tree.start(opts), tree.stop()

const os = require('os');
const path = require('path');
const { Worker } = require('worker_threads');
const { createApi } = require('./tree/api');
const ask = require('./tree/ask');

const START_DELAY = 2000;
const famOf = new Map();
const infos = new Map();
const listeners = new Set();
const waiting = new Map();
let worker = null;
let startTimer = null;
let built = false;
let builtStatus = null;
let nextReq = 0;
let lastUpdate = 0;
let opened = null;

const api = createApi({ famOf: (id) => famOf.get(id) || null, info: (id) => infos.get(id) || null });

function expandHome(p) {
  return String(p).replace(/^~(?=$|\/)/, os.homedir());
}

function take(m) {
  if (m.type === 'update') {
    for (const info of m.infos || []) {
      if (info.gone) {
        infos.delete(info.sessionId);
        famOf.delete(info.sessionId);
      } else infos.set(info.sessionId, info);
    }
    for (const id of m.alone || []) famOf.delete(id);
    // the worker sends every family a change touched, and the conversations it left alone
    for (const fam of m.families || []) for (const mem of fam.members) if (!mem.missing) famOf.set(mem.sessionId, fam);
    lastUpdate = m.at || Date.now();
    for (const fn of listeners) {
      try {
        fn({ families: m.families || [], alone: m.alone || [] });
      } catch (e) {
        console.error(`[flow] fork tree listener: ${e.message}`);
      }
    }
  } else if (m.type === 'built') {
    built = true;
    builtStatus = m.status;
    console.log(`[flow] fork tree: ${m.status.files} transcripts read in ${m.status.builtMs} ms (${Math.round(m.status.cpuMs)} ms of CPU, ${m.status.restored} from the cache)`);
  } else if (m.type === 'reply') {
    const w = waiting.get(m.id);
    if (w) {
      waiting.delete(m.id);
      w(m.value);
    }
  } else if (m.type === 'log') {
    console.error(`[flow] fork tree: ${m.msg}`);
  } else if (m.type === 'failed') {
    console.error(`[flow] fork tree failed: ${m.error}`);
  }
}

/* Starts the worker on roots ([{ dir, host }], each a Claude projects folder or a mirror of one), or on the projects
   folder of claudeDir (a path, or a promise of Flow's login environment whose CLAUDE_CONFIG_DIR says where it is).
   cacheDir: where its cache lives. delay: ms before it starts reading (Flow's own start comes first). */
function start({ roots, claudeDir, env, cacheDir, delay = START_DELAY, share, rate } = {}) {
  if (worker || startTimer) return;
  const go = async () => {
    startTimer = null;
    let list = roots;
    if (!list) {
      let dir = claudeDir;
      if (!dir && env) {
        const e = await Promise.resolve(env).catch(() => null);
        dir = e && e.CLAUDE_CONFIG_DIR ? expandHome(e.CLAUDE_CONFIG_DIR) : '';
      }
      dir = dir || process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
      list = [{ dir: path.join(expandHome(dir), 'projects'), host: '' }];
    }
    if (!cacheDir && process.type === 'browser') cacheDir = path.join(require('electron').app.getPath('userData'), 'ask-tree');
    opened = list;
    worker = new Worker(path.join(__dirname, 'tree', 'worker.js'), { workerData: { roots: list, cacheDir, share, rate } });
    worker.on('message', take);
    worker.on('error', (e) => console.error(`[flow] fork tree worker: ${e.message}`));
    worker.on('exit', () => {
      worker = null;
      for (const w of waiting.values()) w(null);
      waiting.clear();
    });
    worker.unref();
  };
  if (delay > 0) {
    startTimer = setTimeout(() => go().catch((e) => console.error(`[flow] fork tree: ${e.message}`)), delay);
    startTimer.unref();
  } else return go();
}

/* Saves its cache and ends the worker. */
function stop() {
  clearTimeout(startTimer);
  startTimer = null;
  if (!worker) return Promise.resolve();
  const w = worker;
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(t);
      w.terminate().finally(resolve);
    };
    const t = setTimeout(done, 2000);
    w.on('message', (m) => {
      if (m && m.type === 'stopped') done();
    });
    w.postMessage({ type: 'stop' });
  });
}

function request(type, extra = {}) {
  if (!worker) return Promise.resolve(null);
  const id = ++nextReq;
  return new Promise((resolve) => {
    waiting.set(id, resolve);
    worker.postMessage({ type, id, ...extra });
  });
}

/* What the tree holds now: { built, families, conversations, ... } plus the worker's own counts. */
async function status() {
  const w = await request('status');
  return { built, families: new Set(famOf.values()).size, conversations: infos.size, roots: opened, lastUpdate, builtStatus, worker: w };
}

function feed(id, facts, opts) {
  if (worker) worker.postMessage({ type: 'feed', id, facts, opts });
}

/* A hint that these transcripts changed (a watcher elsewhere saw it first). */
function touch(filesChanged) {
  if (worker && filesChanged && filesChanged.length) worker.postMessage({ type: 'touch', files: filesChanged });
}

function onChange(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

const titleOf = (id) => {
  const i = infos.get(id);
  return i ? i.title : '';
};
const askCtx = { api, titles: () => infos.values(), titleOf };

module.exports = {
  start,
  stop,
  status,
  feed,
  touch,
  onChange,
  family: api.family,
  splitAt: api.splitAt,
  relation: api.relation,
  origin: api.origin,
  plan: (question) => ask.plan(question),
  apply: (plan, results) => ask.apply(plan, results, askCtx),
  searches: (plan, results) => ask.searches(plan, results, askCtx),
  isBuilt: () => built,
};
