'use strict';
// Ask's handle on the cross-encoder worker (rerank-worker.js): started when first needed (or by warm(), when ⌘K
// opens), stopped after IDLE_MS without a question so its model's memory goes back when Ask is not in use.

const { Worker } = require('worker_threads');
const path = require('path');

const IDLE_MS = 10 * 60 * 1000;

/* cfg: { dir, id, file } of the model (search/models.js finds <dir>/<id>/tokenizer.json and <file> there), threads,
   maxLength (tokens of a pair), idleMs, models (another models.js, for tests of other trees). */
function create(cfg, log = () => {}) {
  let w = null;
  let next = 0;
  let idle = null;
  const waiting = new Map();
  const fail = (err) => {
    for (const p of waiting.values()) p.rej(err);
    waiting.clear();
  };

  function start() {
    if (w) return w;
    const worker = new Worker(path.join(__dirname, 'rerank-worker.js'), { workerData: cfg });
    worker.unref();
    worker.on('message', (m) => {
      if (m && m.type === 'log') {
        log(m.text);
        return;
      }
      const p = m && waiting.get(m.id);
      if (!p) return;
      waiting.delete(m.id);
      if (m.error) p.rej(new Error(`rerank: ${m.error}`));
      else p.res(m);
    });
    worker.on('error', (e) => {
      log(`rerank worker failed: ${e.stack || e}`);
      if (w === worker) w = null;
      fail(e);
    });
    worker.on('exit', (code) => {
      if (w === worker) w = null;
      fail(new Error(`rerank worker exited (code ${code})`));
    });
    w = worker;
    return w;
  }

  function touch() {
    clearTimeout(idle);
    idle = setTimeout(close, cfg.idleMs || IDLE_MS);
    idle.unref();
  }

  function ask(msg) {
    const worker = start();
    touch();
    const id = ++next;
    return new Promise((res, rej) => {
      waiting.set(id, { res, rej });
      worker.postMessage({ ...msg, id });
    });
  }

  /* Scores of texts against query, higher is more relevant (raw logits): Float32Array in the order of texts. */
  async function score(query, texts) {
    if (!texts.length) return new Float32Array(0);
    const m = await ask({ query, texts });
    return m.scores;
  }

  function close() {
    clearTimeout(idle);
    idle = null;
    if (!w) return;
    const worker = w;
    w = null;
    worker.terminate();
  }

  return {
    score,
    warm: () => ask({ type: 'status' }).then(() => true, (e) => { log(`rerank: ${e.message}`); return false; }),
    status: () => (w ? ask({ type: 'status' }).then((m) => m.status) : Promise.resolve(null)),
    close,
  };
}

module.exports = { create };
