'use strict';
// Fusion for Ask's ordered list: every search a question ran (the question itself, the time- or name-filtered ones,
// the expanded one) is a ranked list; a result's base is its reciprocal-rank sum over them, and the signals ASK.md
// Addendum A names add to it: time fit, recency, the kind and speaker asked for, the project or workspace named, open
// now, how much the owner worked in that conversation, and how many other hits the conversation has. One entry per
// place: a digest and the turns of its segment are one place, shown as the best turn.

const { partsOf, HOUR, DAY } = require('./hints');

// Weights, measured on the labelled set one signal at a time (runs/s-rank.md): every signal is in [0, 1] and the
// base is normalised to the best candidate's, so a weight is how much a full signal counts next to the best base.
// Signals at 0 were measured and did not help there; they stay so a larger corpus can be measured again.
const WEIGHTS = {
  // base: each list's score over its best (mix 1) or its reciprocal rank (mix 0), summed with the list's weight
  mix: 1,
  K: 20,
  time: 0.35,
  recent: 0.06,
  recentAsked: 0.3,
  kind: 0.12,
  who: 0,
  name: 0,
  open: 0,
  work: 0,
  support: 0,
  digest: 0.05,
  // how much of a segment's other turns, and of its digest, adds to the place shown for it
  fold: 0,
  digestFold: 0,
  // the same conversation again further down the list, each time
  same: 1,
  rerank: 1,
};

const segKey = (where) => (where && where.kind === 'turn' && where.sessionId ? `${where.sessionId}#${where.turn || 0}` : '');

/* A new pool: candidates by id, each with the lists it was in. */
function pool() {
  return { byId: new Map(), lists: [] };
}

/* Adds one search's results (best first) as a list with weight w. */
function add(p, name, results, w) {
  p.lists.push({ name, w, n: results.length });
  const best = Math.max(0, ...results.map((r) => (r && r.score > 0 ? r.score : 0)));
  results.forEach((r, i) => {
    if (!r || !r.id) return;
    let c = p.byId.get(r.id);
    if (!c) {
      c = { id: r.id, r, hits: [], rrf: 0 };
      p.byId.set(r.id, c);
    } else if (!c.r.excerpt && r.excerpt) {
      c.r = r;
    }
    c.hits.push({ name, rank: i, w, norm: best > 0 && r.score > 0 ? r.score / best : 0 });
  });
}

/* How well a time fits a hinted range: 1 inside (at the hours asked for), falling off with distance outside. */
function timeFit(at, t, zone) {
  if (!t || !at) return 0;
  const width = Math.max(6 * HOUR, 0.5 * (t.to - t.from));
  let fit;
  if (at >= t.from && at <= t.to) fit = 1;
  else fit = Math.exp(-(at < t.from ? t.from - at : at - t.to) / width);
  if (t.hours && fit > 0.01) {
    const h = partsOf(at, zone).h;
    const [a, b] = t.hours;
    const inHours = b > 24 ? h >= a || h < b - 24 : h >= a && h < b;
    if (!inHours) fit *= t.soft ? 0.3 : 0.7;
  }
  return fit;
}

const RECENT_TAU = 14 * DAY;

/* Scores every candidate and returns them best first, one per place. ctx: { hints, now, zone, open: Set of session
   ids open in a window now, work: Map sessionId -> turns, names: matched names [{ kind, key, name, sessions? }],
   rerank: Map id -> [0, 1], weights }. */
function rank(p, ctx) {
  const W = { ...WEIGHTS, ...(ctx.weights || {}) };
  const h = ctx.hints || {};
  const cands = [...p.byId.values()];
  // Reciprocal ranks scaled so the first of a list counts 1, like the best score does.
  for (const c of cands) c.rrf = c.hits.reduce((a, x) => a + x.w * (W.mix * x.norm + (1 - W.mix) * (W.K + 1) / (W.K + x.rank + 1)), 0);

  // One place per segment: a digest and the turns of the segment it covers fold into the best of them; a turn's own
  // text is the more exact place, so a turn is kept over the digest when both are there.
  const bySeg = new Map();
  for (const c of cands) {
    const k = segKey(c.r.where);
    if (!k) continue;
    if (!bySeg.has(k)) bySeg.set(k, []);
    bySeg.get(k).push(c);
  }
  const gone = new Set();
  for (const group of bySeg.values()) {
    if (group.length < 2) {
      if (group[0].r.kind === 'digest') group[0].digest = 1;
      continue;
    }
    const turns = group.filter((c) => c.r.kind !== 'digest');
    const keep = (turns.length ? turns : group).reduce((a, b) => (b.rrf > a.rrf ? b : a));
    for (const c of group) {
      if (c === keep) continue;
      keep.rrf += (c.r.kind === 'digest' ? W.digestFold : W.fold) * c.rrf;
      if (c.r.kind === 'digest') keep.digest = 1;
      keep.folded = (keep.folded || 0) + 1;
      gone.add(c.id);
    }
  }
  const live = cands.filter((c) => !gone.has(c.id));
  const top = Math.max(1e-9, ...live.map((c) => c.rrf));

  // Conversation-level evidence: how many other places of the same conversation matched.
  const perSession = new Map();
  for (const c of live) {
    const s = c.r.where && c.r.where.sessionId;
    if (s) perSession.set(s, (perSession.get(s) || 0) + c.rrf / top);
  }
  const maxWork = Math.max(1, ...(ctx.work ? [...ctx.work.values()] : [1]));
  const nameHit = (c) => {
    if (!ctx.names || !ctx.names.length) return 0;
    const w = c.r.where || {};
    const hay = `${(w.cwd || '').toLowerCase()} ${(c.r.title || '').toLowerCase()}`;
    for (const n of ctx.names) {
      if (n.sessions && w.sessionId && n.sessions.has(w.sessionId)) return 1;
      if (n.kind === 'workspace' && w.ws && w.ws === n.key) return 1;
      if (n.kind === 'window' && w.winId && w.winId === n.key) return 1;
      if (n.kind === 'project' && w.cwd && (w.cwd === n.key || w.cwd.startsWith(`${n.key}/`))) return 1;
      if (n.kind === 'host' && hay.includes(n.name.toLowerCase())) return 0.5;
    }
    return 0;
  };
  const kinds = h.kinds || [];
  const recentAsked = h.time && h.time.recent ? W.recentAsked * Math.min(1, h.time.recent / 3) : 0;

  for (const c of live) {
    const r = c.r;
    const w = r.where || {};
    const kind = r.kind === 'digest' ? 'turn' : r.kind;
    const sig = {
      base: c.rrf / top,
      time: h.time ? timeFit(r.at, h.time, ctx.zone) : 0,
      recent: r.at ? Math.exp(-Math.max(0, ctx.now - r.at) / RECENT_TAU) : 0,
      kind: kinds.length && kinds.includes(kind) ? (kinds[0] === kind ? 1 : 0.5) : 0,
      who: h.who && w.role === h.who ? 1 : 0,
      name: nameHit(c),
      open: ctx.open && w.sessionId && ctx.open.has(w.sessionId) ? 1 : 0,
      work: ctx.work && w.sessionId ? Math.log1p(ctx.work.get(w.sessionId) || 0) / Math.log1p(maxWork) : 0,
      support: w.sessionId ? Math.min(1, ((perSession.get(w.sessionId) || 0) - c.rrf / top) / 2) : 0,
      digest: c.digest ? 1 : 0,
      rerank: ctx.rerank && ctx.rerank.has(c.id) ? ctx.rerank.get(c.id) : null,
    };
    let s = sig.base + W.time * sig.time + (W.recent + recentAsked) * sig.recent + W.kind * sig.kind + W.who * sig.who
      + W.name * sig.name + W.open * sig.open + W.work * sig.work + W.support * sig.support + W.digest * sig.digest;
    if (sig.rerank != null) s += W.rerank * sig.rerank;
    c.sig = sig;
    c.score = s;
  }
  live.sort((a, b) => b.score - a.score);
  // A branch repeats its parent's turns with the same uuids: one place per turn, the original's when ctx.original
  // (session ids -> the one to show) knows the family, else the better scored; the others are named in copies.
  const byUuid = new Map();
  const dropped = new Set();
  for (const c of live) {
    const u = c.r.kind !== 'digest' && c.r.where && c.r.where.uuid;
    if (!u) continue;
    const first = byUuid.get(u);
    if (!first) {
      byUuid.set(u, c);
      continue;
    }
    if (first.r.where.sessionId === c.r.where.sessionId) continue;
    let keep = first;
    if (ctx.original) {
      const pick = ctx.original([first.r.where.sessionId, c.r.where.sessionId]);
      if (pick === c.r.where.sessionId) keep = c;
    }
    const drop = keep === first ? c : first;
    keep.copies = [...(keep.copies || []), drop.r.where.sessionId, ...(drop.copies || [])];
    if (keep !== first) {
      keep.score = Math.max(keep.score, first.score);
      byUuid.set(u, keep);
    }
    dropped.add(drop.id);
  }
  if (dropped.size) {
    for (let i = live.length - 1; i >= 0; i--) if (dropped.has(live[i].id)) live.splice(i, 1);
    live.sort((a, b) => b.score - a.score);
  }
  // The same conversation again further down can count less each time (W.same), so five turns of one conversation do
  // not push out the other places.
  const seen = new Map();
  for (const c of live) {
    const s = c.r.where && c.r.where.sessionId;
    if (!s) continue;
    const n = seen.get(s) || 0;
    c.score *= W.same ** n;
    seen.set(s, n + 1);
  }
  live.sort((a, b) => b.score - a.score);
  return live;
}

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/* A short plain reason a place is on the list, from what made it rank, or ''. */
function why(c, ctx) {
  const out = [];
  const h = ctx.hints || {};
  if (c.sig && c.sig.time >= 0.99 && c.r.at) {
    const p = partsOf(c.r.at, ctx.zone);
    const part = p.h >= 18 || p.h < 5 ? ' night' : p.h < 12 ? ' morning' : '';
    out.push(`${DAYS[p.wd]}${part}, ${MONTHS[p.m - 1]} ${p.d}`);
  }
  if (c.sig && c.sig.name && ctx.names && ctx.names.length) out.push(`in ${ctx.names[0].name}`);
  const exp = c.hits.find((x) => x.name === 'expanded');
  if (exp && ctx.expansion && ctx.expansion.length && !c.hits.some((x) => x.name === 'question')) out.push(`also: ${ctx.expansion.slice(0, 3).join(', ')}`);
  if (c.digest && !out.length) out.push('what happened there');
  if (h.who && c.sig && c.sig.who) out.push(h.who === 'user' ? 'you said it' : 'the agent said it');
  return out.join(' · ');
}

/* The list as rank.run hands it on: search.query's shape plus why and the score that put it there. */
function results(list, ctx, k) {
  return list.slice(0, k).map((c) => {
    const reason = why(c, ctx);
    return { ...c.r, score: +c.score.toFixed(4), ...(reason ? { why: reason } : {}), ...(c.copies ? { copies: c.copies } : {}) };
  });
}

module.exports = { pool, add, rank, results, timeFit, segKey, WEIGHTS };
