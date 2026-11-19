'use strict';
// The local cross-encoder of Ask (ASK.md Addendum B 1, 3), in a worker thread of its own: onnxruntime's run holds the
// thread that calls it for the whole run (about 75 ms a batch here), so it cannot run on main's thread or on the index
// worker's, which answers ⌘K. The model is loaded through search/models.js (the one loader and tokenizers Ask has).
// Messages: { id, query, texts } -> { id, scores, ms } | { id, error }; { id, type: 'status' } -> { id, status }.

const { parentPort, workerData } = require('worker_threads');
const path = require('path');

const cfg = workerData;
const models = require(cfg.models || path.join(__dirname, '..', 'search', 'models.js'));
// No arena that keeps a batch's peak after it, and batches of at most MAX_TOKENS padded tokens.
const SESSION = { enableCpuMemArena: false, enableMemPattern: false };
const MAX_TOKENS = 1280;

let model = null;

async function open() {
  model = await models.load(cfg.id, { dir: cfg.dir, threads: cfg.threads || 4, providers: ['cpu'], spec: { kind: 'score', file: cfg.file }, sessionOptions: SESSION });
}

const ready = open();
parentPort.on('message', async (m) => {
  try {
    await ready;
    if (m.type === 'status') {
      parentPort.postMessage({ id: m.id, status: { id: cfg.id, threads: cfg.threads || 4, rss: process.memoryUsage().rss } });
      return;
    }
    const t0 = performance.now();
    const scores = await model.score(String(m.query || ''), (m.texts || []).map(String), { maxLength: cfg.maxLength || 512, maxTokens: MAX_TOKENS });
    parentPort.postMessage({ id: m.id, scores, ms: performance.now() - t0 }, [scores.buffer]);
  } catch (e) {
    parentPort.postMessage({ id: m.id, error: e.message || String(e) });
  }
});
