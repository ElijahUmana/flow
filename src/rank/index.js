'use strict';
// Ask's ordered list (ASK.md Addendum A 2-3, Addendum B 3), all local. rank.run(question) answers at once with the
// index's own search read through the question's local hints (fuse.js), then adds the searches those hints and the
// first results suggest (a time range, a kind, a project or workspace named, the thread's earlier question, the words
// the first results share: expand.js), then lets the local cross-encoder (rerank.js) reorder the top. Each step sends
// the whole list again; the last one says final. search is sessions.js (or a test's stand-in with its shapes).

const hints = require('./hints');
const fuse = require('./fuse');
const expand = require('./expand');

const K_FIRST = 60;
const K_MORE = 40;
const SHOW = 30;
const FEEDBACK_DOCS = 6;
const EXPAND_WORDS = 6;
const RERANK_TOP = 50;
// What the cross-encoder reads of a place: its title, the start of the prompt it answers, and the text around the
// question's words, up to 512 tokens (longer inputs measured better than shorter ones, runs/s-rank.md).
const WINDOW_WORDS = 350;
const BEFORE_WORDS = 30;
const NAMES_TTL = 60000;

// How much each search counts in the fusion next to the question's own, measured on the labelled set
// (runs/s-rank.md). A search at 0 is not run: the folder of a project named and the words the first results share
// both cost first places there. thread has no labelled questions; it counts a little less than the question.
const LISTS = { question: 1, time: 1, kind: 0.8, name: 0, thread: 0.6, expanded: 0 };

const WORDS = /[a-z0-9]+/g;

/* The part of a passage around the words of the question and of the expansion, at most max words, for the
   cross-encoder (it reads 128 tokens; a unit can hold 250). */
function windowOf(text, terms, max = WINDOW_WORDS) {
  const words = String(text || '').split(/\s+/).filter(Boolean);
  if (words.length <= max) return words.join(' ');
  const want = new Set(terms.map(expand.stem));
  const hit = words.map((w) => {
    const m = w.toLowerCase().match(WORDS);
    return m && m.some((x) => want.has(expand.stem(x))) ? 1 : 0;
  });
  let best = 0;
  let sum = 0;
  for (let i = 0; i < max; i++) sum += hit[i];
  let bestSum = sum;
  for (let i = max; i < words.length; i++) {
    sum += hit[i] - hit[i - max];
    if (sum > bestSum) {
      bestSum = sum;
      best = i - max + 1;
    }
  }
  return words.slice(best, best + max).join(' ');
}

/* From the index's conversations and Flow's state: the names a question may use (project folders, workspaces,
   windows, hosts), each with the conversations it covers, the turns the owner typed in each conversation, and the
   conversations open in a window now. */
function knownFrom(convs, doc) {
  const names = [];
  const work = new Map();
  const open = new Set();
  const byCwd = new Map();
  for (const c of convs || []) {
    if (c.sessionId) work.set(c.sessionId, c.turns || 0);
    if (!c.cwd) continue;
    if (!byCwd.has(c.cwd)) byCwd.set(c.cwd, new Set());
    byCwd.get(c.cwd).add(c.sessionId);
  }
  for (const [cwd, sessions] of byCwd) {
    const base = cwd.replace(/\/+$/, '').split('/').pop();
    if (base) names.push({ name: base, kind: 'project', key: cwd, sessions });
  }
  for (const ws of (doc && doc.ws) || []) {
    if (!ws) continue;
    const sessions = new Set();
    for (const w of ws.windows || []) {
      if (!w) continue;
      if (w.sessionId) {
        sessions.add(w.sessionId);
        open.add(w.sessionId);
      }
      const label = w.label || w.title;
      if (label) names.push({ name: String(label), kind: 'window', key: w.id, sessions: w.sessionId ? new Set([w.sessionId]) : null });
      if (w.host) names.push({ name: String(w.host), kind: 'host', key: String(w.host) });
    }
    if (ws.name) names.push({ name: String(ws.name), kind: 'workspace', key: ws.id, sessions });
  }
  return { names, work, open };
}

function create({ search, live = null, events = null, rerank = null, log = () => {}, weights = null, lists = null } = {}) {
  if (!search || typeof search.query !== 'function') throw new TypeError('rank: search.query required');
  const W = { ...LISTS, ...(lists || {}) };
  let seq = 0;
  let convs = null; // { at, list, pending }

  /* The index's conversations (folders, turns typed), kept for a minute; an old copy answers while a new one is read,
     so only the very first question waits for them (warm() reads them before it). */
  async function conversations() {
    if (typeof search.conversations !== 'function') return [];
    const fresh = convs && Date.now() - convs.at < NAMES_TTL;
    if (!fresh && !(convs && convs.pending)) {
      const pending = search.conversations({ limit: 100000 }).then((list) => {
        convs = { at: Date.now(), list: list || [], pending: null };
      }, (e) => {
        log(`rank: conversations: ${e.message}`);
        if (convs) convs.pending = null;
      });
      if (convs) convs.pending = pending;
      else await pending;
    }
    return convs ? convs.list : [];
  }

  /* Names the question may use and the conversations open now (knownFrom): Flow's state sent with the question
     (Addendum D: the Mac sends it), else the one live() reads. */
  async function context(state) {
    let doc = state || null;
    if (!doc && live) {
      try {
        doc = await live();
      } catch (e) {
        log(`rank: Flow state: ${e.message}`);
      }
    }
    return knownFrom(await conversations(), doc);
  }

  /* rank.run: see ~/portwork/search/rank-api.md. */
  function run(input, onUpdate) {
    const id = `r${++seq}`;
    let stopped = false;
    const emit = (u) => {
      if (!stopped) onUpdate(u);
    };
    // A turn later, so the caller holds the handle before the first update (an empty question answers at once).
    const done = Promise.resolve().then(() => go(input || {}, emit, () => stopped)).catch((e) => {
      const u = { error: e.message || String(e), final: true, stage: 'final' };
      emit(u);
      return u;
    });
    return { id, stop: () => { stopped = true; }, done };
  }

  async function go({ question, thread, now: nowIn, live: state, events: evIn, image }, emit, isStopped) {
    const t0 = performance.now();
    const now = Number(nowIn) || Date.now();
    const q = String(question || '').trim();
    const timings = {};
    const mark = (k) => { timings[k] = Math.round(performance.now() - t0); };
    if (!q && !image) {
      const u = { results: [], stage: 'final', final: true, ms: 0, timings };
      emit(u);
      return u;
    }
    const ctxP = context(state && typeof state === 'object' ? state : null);
    const first = search.query({ text: q, k: K_FIRST, fresh: true, ...(image ? { image } : {}) });
    const [c, firstResults] = await Promise.all([ctxP, first]);
    mark('first');
    const evs = Array.isArray(evIn) ? evIn : events ? await events() : [];
    const h = hints.hintsOf(q, { now, names: c.names, events: evs });
    const fctx = { hints: h, now, zone: h.zone, open: c.open, work: c.work, names: h.names, weights };
    const p = fuse.pool();
    fuse.add(p, 'question', firstResults || [], W.question);
    let ranked = fuse.rank(p, fctx);
    emit({ results: fuse.results(ranked, fctx, SHOW), stage: 'instant', ms: Math.round(performance.now() - t0) });
    mark('instant');
    if (isStopped()) return null;

    // Further searches, all at once (the index worker takes them in turn).
    const more = [];
    const later = (name, opts) => more.push(search.query({ k: K_MORE, fresh: false, ...opts }).then((r) => ({ name, r }), (e) => {
      log(`rank: ${name} search: ${e.message}`);
      return { name, r: [] };
    }));
    if (h.time && !h.time.soft) {
      const slack = Math.min(12 * 3600e3, Math.max(2 * 3600e3, 0.25 * (h.time.to - h.time.from)));
      later('time', { text: q, after: h.time.from - slack, before: h.time.to + slack });
    }
    const kind = h.kinds.find((k) => k !== 'turn');
    if (kind) later('kind', { text: q, kinds: [kind] });
    if (W.name > 0) {
      for (const n of h.names.slice(0, 2)) {
        if (n.kind === 'project') later('name', { text: q, cwd: n.key });
        else if (n.kind === 'workspace') later('name', { text: q, ws: n.key });
      }
    }
    const prev = Array.isArray(thread) && thread.length ? String(thread[thread.length - 1].question || '').trim() : '';
    if (prev && W.thread > 0) later('thread', { text: `${prev} ${q}` });

    // Pseudo-relevance feedback from the first results.
    let expansion = [];
    const texts = new Map();
    const feedback = (async () => {
      const top = ranked.slice(0, FEEDBACK_DOCS).map((x) => x.id);
      if (!(W.expanded > 0) || !top.length || typeof search.passages !== 'function') return;
      const ps = await search.passages(top);
      ps.forEach((x, i) => { if (x) texts.set(top[i], x); });
      const cands = expand.candidates(q, ps.filter(Boolean).map((x, i) => ({ text: x.text, weight: 1 / (1 + i) })));
      if (!cands.length || typeof search.df !== 'function') return;
      const df = await search.df(cands.map((x) => x.word));
      expansion = expand.pick(cands, df, EXPAND_WORDS).map((x) => x.word);
      mark('feedback');
      if (expansion.length) {
        const r = await search.query({ text: `${q} ${expansion.join(' ')}`, k: K_MORE, fresh: false });
        fuse.add(p, 'expanded', r, W.expanded);
      }
    })().catch((e) => log(`rank: feedback: ${e.message}`));
    const got = await Promise.all(more);
    await feedback;
    for (const { name, r } of got) fuse.add(p, name, r, W[name] || 0.5);
    fctx.expansion = expansion;
    ranked = fuse.rank(p, fctx);
    mark('expanded');
    if (isStopped()) return null;
    if (got.length || expansion.length) emit({ results: fuse.results(ranked, fctx, SHOW), stage: 'expanded', ms: Math.round(performance.now() - t0), expansion });

    // The cross-encoder reorders the top.
    let reranked = false;
    if (rerank && q && ranked.length > 1) {
      try {
        const top = ranked.slice(0, RERANK_TOP);
        const need = top.map((x) => x.id).filter((x) => !texts.has(x));
        if (need.length) {
          const ps = await search.passages(need);
          ps.forEach((x, i) => { if (x) texts.set(need[i], x); });
        }
        mark('passages');
        const terms = [...q.toLowerCase().match(WORDS) || [], ...expansion];
        const inputs = top.map((x) => {
          const t = texts.get(x.id);
          let body = windowOf(t ? t.text : x.r.excerpt || '', terms);
          if (t && t.before) body = `${t.before.split(/\s+/).slice(0, BEFORE_WORDS).join(' ')} | ${body}`;
          return x.r.title ? `${x.r.title}. ${body}` : body;
        });
        const query = prev ? `${prev} ${q}` : q;
        const s = await rerank.score(query, inputs);
        mark('rerank');
        let lo = Infinity;
        let hi = -Infinity;
        for (const v of s) {
          lo = Math.min(lo, v);
          hi = Math.max(hi, v);
        }
        const span = hi - lo || 1;
        fctx.rerank = new Map(top.map((x, i) => [x.id, (s[i] - lo) / span]));
        ranked = fuse.rank(p, fctx);
        reranked = true;
      } catch (e) {
        log(`rank: rerank: ${e.message}`);
      }
    }
    const u = { results: fuse.results(ranked, fctx, SHOW), stage: 'final', final: true, ms: Math.round(performance.now() - t0), reranked, expansion, timings };
    emit(u);
    return u;
  }

  return {
    run,
    warm: () => Promise.all([conversations(), rerank ? rerank.warm() : null]).then(() => true),
    close: () => { if (rerank) rerank.close(); },
  };
}

module.exports = { create, windowOf, knownFrom, LISTS, RERANK_TOP };
