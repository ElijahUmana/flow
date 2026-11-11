'use strict';
// Ask's ordered list where the index is (ASK.md Addendum A 2-3, B, D): create() gives the ranker with the reranker
// Ask ships, for Flow's main process and for the search service on the VM alike; run() is rank.run for a Flow window
// over IPC (rank:run returns { id }, rank:update (id, update) follows, rank:stop). Flow's state and the launch times
// ("before the restart") come with the question when the Mac sends it, else from this Flow. Made on first use, so
// Flow starts as before whatever the index offers.

const fs = require('fs');
const os = require('os');
const path = require('path');
const rank = require('./index');
const rerank = require('./rerank');

// The reranker Ask ships, chosen by recall on the labelled set within the time budget (runs/s-rank.md).
const RERANKER = { id: 'msmarco-tinybert-l2', file: 'onnx/model_quantized.onnx', maxLength: 512, threads: 4 };
const LAUNCHES_KEPT = 50;
const QUESTION_MAX = 2000;
const THREAD_MAX = 6;

let deps = null;
let r = null;
let launches = [];
const runs = new Map();
const bySender = new Map();

/* Remembers this launch (the newest is "the restart"); deps: { sessions, store, userData }. */
function init(d) {
  deps = d;
  const file = path.join(d.userData, 'ask-launches.json');
  try {
    const old = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (Array.isArray(old)) launches = old.filter(Number.isFinite);
  } catch (e) {
    if (e.code !== 'ENOENT') console.warn(`[flow] Ask: ignored ${file}: ${e.message}`);
  }
  launches.push(Date.now());
  launches = launches.slice(-LAUNCHES_KEPT);
  try {
    fs.writeFileSync(`${file}.tmp`, JSON.stringify(launches));
    fs.renameSync(`${file}.tmp`, file);
  } catch (e) {
    console.warn(`[flow] Ask: could not save the launch times: ${e.message}`);
  }
}

/* This Flow's launch times and the machine's start, for "before the restart" (the Mac sends them with a question). */
const events = () => [...launches.map((at) => ({ name: 'restart', at })), { name: 'boot', at: Date.now() - os.uptime() * 1000 }];

/* The ranker on index search ({ query, passages, df?, conversations? }, sessions.js's shapes), with the shipped
   reranker when its model is in search/models. live and events: defaults for questions that do not bring them. */
function create({ search, live = null, events: evs = null, log = (t) => console.warn(`[flow] ${t}`), threads = RERANKER.threads } = {}) {
  const dir = path.join(__dirname, '..', 'search', 'models');
  const model = path.join(dir, RERANKER.id, RERANKER.file);
  if (!fs.existsSync(model)) log(`Ask: no reranker model at ${model}; the final list is the fused one`);
  return rank.create({
    search,
    live,
    events: evs,
    rerank: fs.existsSync(model) ? rerank.create({ dir, id: RERANKER.id, file: RERANKER.file, maxLength: RERANKER.maxLength, threads }, log) : null,
    log,
  });
}

function ranker() {
  if (r) return r;
  if (!deps) throw new Error('rank: not set up');
  r = create({ search: deps.sessions, live: () => deps.store.load(), events });
  return r;
}

const text = (s) => String(s == null ? '' : s).slice(0, QUESTION_MAX);

/* The question as a run takes it, from what a window (or the Mac, Addendum D) sent. */
function inputOf(input) {
  const o = input && typeof input === 'object' ? input : {};
  return {
    question: text(o.question),
    thread: (Array.isArray(o.thread) ? o.thread : []).slice(-THREAD_MAX).map((t) => ({ question: text(t && t.question) })),
    ...(Number.isFinite(o.now) ? { now: o.now } : {}),
    ...(o.live && typeof o.live === 'object' ? { live: o.live } : {}),
    ...(Array.isArray(o.events) ? { events: o.events.filter((e) => e && typeof e.name === 'string' && Number.isFinite(e.at)).slice(-100) } : {}),
    ...(o.image && typeof o.image === 'object' ? { image: o.image } : {}),
  };
}

/* rank:run from a Flow window: updates go back to that window until the final one or rank:stop. */
function run(sender, input) {
  let id = '';
  const h = ranker().run(inputOf(input), (u) => {
    if (u.final) end(id);
    if (!sender.isDestroyed()) sender.send('rank:update', id, u);
  });
  id = h.id;
  runs.set(id, { h, sender });
  // One listener per window for all its runs, there while it has any.
  let mine = bySender.get(sender);
  if (!mine) {
    const ids = new Set();
    const gone = () => { for (const x of [...ids]) stop(x); };
    mine = { ids, gone };
    bySender.set(sender, mine);
    sender.once('destroyed', gone);
  }
  mine.ids.add(id);
  return { id };
}

/* A run is over (final update, rank:stop or its window closed): forget it, and its window's listener with its last. */
function end(id) {
  const r = runs.get(id);
  if (!r) return null;
  runs.delete(id);
  const mine = bySender.get(r.sender);
  if (mine) {
    mine.ids.delete(id);
    if (!mine.ids.size) {
      bySender.delete(r.sender);
      r.sender.removeListener('destroyed', mine.gone);
    }
  }
  return r;
}

function stop(id) {
  const r = end(String(id));
  if (!r) return false;
  r.h.stop();
  return true;
}

/* ⌘K opened: names and the reranker's model get ready before the question comes. */
const warm = () => ranker().warm();

function close() {
  for (const id of [...runs.keys()]) stop(id);
  if (r) r.close();
}

module.exports = { init, create, inputOf, events, run, stop, warm, close, RERANKER };
