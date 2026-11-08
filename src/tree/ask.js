'use strict';
// What a question says about branches (ASK.md Addendum C 3, query support), and what that does to a ranked list.
//   plan(question)  -> null, or { want: 'original' | 'branch' | null, when: 'before' | 'after' | 'at' | null,
//                      of: words naming a conversation or null, phrases: [what was read], rest: the question without them }
//   apply(plan, results, ctx) -> the list reordered for the plan (plan may be null), each turn of a family carrying
//                      tree: { family, role, side, parent, origin, copied } and a turn copied into a branch and found
//                      in the original too folded into the original's (copies: [sessionIds]); a digest of a segment
//                      copied into a branch likewise folds into the original's digest of it.
//   searches(plan, results, ctx) -> filtered searches worth running ({ sessionId, after?, before? }) for the plan.
// "Branch" is also git's word, so only conversation-like phrasing counts: "before I branched", "the original", "the
// branch of X", "in the branch", "the fork"; "git branch", "push to the branch", "on branch release" do not.

const BR = '(?:br(?:an|na)ch|fork)';
const BRV = `${BR}(?:ed|es|ing|s)?`;
const GIT = /\b(?:git|push(?:ed|ing)?|pull|merg(?:e|ed|ing)|commit(?:s|ted)?|checkout|check out|rebase|cherry-pick|remote|origin\/|upstream|worktree|feature|release|main|master|head|name|named|ref|pr|pull request|tag)\b/;
const PATTERNS = [
  // when, relative to the split
  { re: new RegExp(`\\b(?:before|prior to|until|till|up to)\\s+(?:i|we|you|it was|the|my)?\\s*${BRV}\\b`, 'g'), when: 'before' },
  { re: new RegExp(`\\b(?:after|since|once)\\s+(?:i|we|you|it was|the|my)?\\s*${BRV}\\b`, 'g'), when: 'after' },
  { re: new RegExp(`\\b(?:when|where|as|right when)\\s+(?:i|we|you)\\s+${BR}ed\\b(?!\\s+(?:off|from|of)\\s+\\w)`, 'g'), when: 'at' },
  // the original
  { re: /\b(?:in\s+)?(?:the|my|that)\s+orig\w*(?:\s+(?:one|conversation|session|chat|thread))?(?=\s*(?:$|[?.!,;:]|(?:before|after|where|when|what|and|i|we|you|did|was|is|about|there|the|it|say|said|says|had|has|have|do|does|had|said|show|shows|had)\b))/g, want: 'original' },
  { re: /\b(?:the\s+)?parent\s+(?:conversation|session|chat|thread)\b/g, want: 'original' },
  { re: new RegExp(`\\b(?:the one|the conversation|the session|where|what)\\s+(?:i|we)\\s+${BR}ed\\s+(?:off\\s+)?(?:from|of)\\b(?!\\s+(?:the|my|that)?\\s*\\w{3,})`, 'g'), want: 'original' },
  // a branch of something named
  { re: new RegExp(`\\b${BR}(?:ed)?\\s+(?:off\\s+of|off|of|from)\\s+(?:the\\s+|my\\s+|that\\s+)?(.+?)(?=\\s+(?:conversation|session|chat|thread)\\b|\\s+(?:where|when|that|which|about|in which)\\b|[?.!,;:]|$)`, 'g'), want: 'branch', of: 1 },
  { re: new RegExp(`\\b([\\w-]+(?:\\s+[\\w-]+){0,3})['\u2019]s\\s+${BR}\\b`, 'g'), want: 'branch', of: 1 },
  // a branch, as a thing
  { re: new RegExp(`\\b(?:the|a|my|that|this|other|new|in the|in a|in my)\\s+${BR}(?:es)?\\b(?:\\s+(?:conversation|session|chat|thread))?`, 'g'), want: 'branch', noun: true },
  { re: new RegExp(`\\b${BR}ed\\s+(?:conversation|session|chat|thread)s?\\b`, 'g'), want: 'branch' },
];
// what a git branch is named, not a conversation
const GIT_REF = /^(?:git\b.*|(?:main|master|head|develop|dev|trunk|release|origin|upstream)(?:\/\S*)?|[\w.-]+\/[\w./-]+)$/;
const STOP = new Set('the a an my that this those these it its i we you our of off from in on at to for with about where when which what one conversation session chat thread there here was were is are did do'.split(' '));
const NEAR_MS = 15 * 60 * 1000;

function plan(question) {
  const q = String(question || '').toLowerCase().replace(/\s+/g, ' ').trim();
  if (!q || !/\b(?:br(?:an|na)ch|fork|orig|parent)/.test(q)) return null;
  const out = { want: null, when: null, of: null, phrases: [], rest: q };
  const cut = [];
  for (const p of PATTERNS) {
    p.re.lastIndex = 0;
    let m;
    while ((m = p.re.exec(q))) {
      const span = [m.index, m.index + m[0].length];
      if (cut.some(([a, b]) => span[0] < b && a < span[1])) continue;
      // a bare "the branch" next to git's words is git's branch
      if (p.noun) {
        const around = q.slice(Math.max(0, span[0] - 40), Math.min(q.length, span[1] + 40));
        if (GIT.test(around)) continue;
      }
      let of = null;
      if (p.of) {
        of = m[p.of].trim().replace(/\s+(?:yesterday|today|tonight|earlier|this (?:morning|afternoon|evening|week)|last (?:night|week|\w+day)|on \w+day|\w+ (?:minutes?|hours?|days?) ago)$/, '');
        const words = of.split(/\s+/).filter((w) => !STOP.has(w));
        if (!words.length || /^(?:it|this|that|there|here)$/.test(of) || GIT_REF.test(of)) {
          if (p.want === 'branch' && /\bfrom\b|\boff\b/.test(m[0]) && !words.length) {
            // "the one I branched from": the original
          } else continue;
        }
      }
      cut.push(span);
      out.phrases.push(m[0].trim());
      if (p.when && !out.when) out.when = p.when;
      if (p.want && !out.want) out.want = p.want;
      if (of && !out.of) out.of = of;
    }
  }
  if (!out.phrases.length) return null;
  cut.sort((a, b) => b[0] - a[0]);
  let rest = q;
  for (const [a, b] of cut) rest = `${rest.slice(0, a)} ${rest.slice(b)}`;
  out.rest = rest.replace(/\s+/g, ' ').trim();
  return out;
}

const stem = (w) => w.replace(/(?:ing|ed|es|s)$/, '');
const wordsOf = (s) => String(s || '').toLowerCase().match(/[a-z0-9]+/g) || [];

/* The conversations that "of" names: a session id's first characters, or the titles sharing most of its words. */
function named(of, ctx) {
  if (!of) return [];
  const id = /\b([0-9a-f]{8})(?:-[0-9a-f-]+)?\b/.exec(of);
  const hits = [];
  if (id) {
    for (const info of ctx.titles()) if (info.sessionId.startsWith(id[1])) hits.push({ sessionId: info.sessionId, score: 1 });
    if (hits.length) return hits;
  }
  const want = [...new Set(wordsOf(of).filter((w) => !STOP.has(w) && w.length > 2).map(stem))];
  if (!want.length) return [];
  for (const info of ctx.titles()) {
    const fam = ctx.api.family(info.sessionId);
    if (!fam || fam.members.length < 2) continue;
    if (!fam.members.some((m) => m.parent === info.sessionId)) continue;
    const have = new Set(wordsOf(info.title).map(stem));
    const n = want.filter((w) => have.has(w)).length;
    if (n / want.length >= 0.5) hits.push({ sessionId: info.sessionId, score: n / want.length });
  }
  hits.sort((a, b) => b.score - a.score);
  const best = hits.length ? hits[0].score : 0;
  return hits.filter((h) => h.score >= best - 0.01);
}

/* Where a turn sits in its family. */
function placeOf(where, api) {
  if (!where || where.kind !== 'turn' || !where.sessionId) return null;
  const s = where.sessionId;
  const fam = api.family(s);
  if (!fam || fam.members.length < 2) return null;
  const m = fam.members.find((x) => x.sessionId === s);
  if (!m) return null;
  const kids = fam.members.filter((x) => x.parent === s && x.split);
  const o = api.origin(s, where.uuid, { offset: Number.isFinite(where.offset) ? where.offset : undefined, at: Number.isFinite(where.at) ? where.at : undefined });
  let side;
  let splitAt = null;
  if (m.split && o.copied) {
    side = 'before';
    splitAt = m.split.at;
  } else if (m.split) {
    side = 'after';
    splitAt = m.split.at;
  }
  if (kids.length && !o.copied) {
    // in an original: after its first branch once past that branch's split
    const first = kids.reduce((a, b) => ((a.split.at || 0) <= (b.split.at || 0) ? a : b));
    const after = Number.isFinite(where.offset) && first.split.parentOffset !== null ? where.offset >= first.split.parentOffset
      : Number.isFinite(where.at) ? where.at > first.split.at : false;
    if (!side) side = after ? 'after' : 'before';
    splitAt = splitAt === null ? first.split.at : splitAt;
  }
  const role = o.copied ? 'shared' : m.split && kids.length ? 'branch' : m.split ? 'branch' : kids.length ? 'original' : null;
  const ancestors = [];
  const by = new Map(fam.members.map((x) => [x.sessionId, x]));
  for (let p = m.parent; p; p = by.get(p) ? by.get(p).parent : null) ancestors.push(p);
  return { family: fam.root, role, side, parent: m.parent, origin: o.sessionId, copied: o.copied, splitAt, ancestors, hasBranches: kids.length > 0 };
}

const fmt = (ms) => {
  if (!ms) return '';
  const d = new Date(ms);
  try {
    return d.toLocaleString('en-US', { timeZone: process.env.FLOW_TZ || 'America/Los_Angeles', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  } catch {
    return d.toISOString();
  }
};

function apply(p, results, ctx) {
  const list = Array.isArray(results) ? results : [];
  const of = p && p.of ? named(p.of, ctx) : [];
  const ofIds = new Set(of.map((x) => x.sessionId));
  const scored = list.map((r, i) => {
    const place = placeOf(r && r.where, ctx.api);
    let factor = 1;
    if (p) {
      if (!place) factor = p.want || p.when ? (r && r.where && r.where.kind === 'turn' ? 0.6 : 0.8) : 1;
      else {
        if (p.want === 'original') factor *= place.role === 'original' || place.copied ? 2 : place.role === 'branch' ? 0.5 : 1;
        if (p.want === 'branch') {
          const own = place.role === 'branch';
          const ofOk = !ofIds.size || place.ancestors.some((a) => ofIds.has(a));
          factor *= own && ofOk ? (ofIds.size ? 2.5 : 2) : 0.5;
        }
        if (p.when === 'before') factor *= place.side === 'before' ? 2 : 0.5;
        if (p.when === 'after') factor *= place.side === 'after' ? 2 : 0.5;
        if (p.when === 'at') factor *= place.splitAt && Math.abs((r.where.at || 0) - place.splitAt) <= NEAR_MS ? 2 : 0.7;
      }
    }
    const out = place ? { ...r, tree: place } : r;
    if (place && p) {
      const t = place.role === 'branch' ? `in a branch${place.parent ? ` of "${ctx.titleOf(place.parent).slice(0, 40)}"` : ''}${place.splitAt ? `, split ${fmt(place.splitAt)}` : ''}`
        : place.role === 'original' ? `in the original, ${place.side === 'after' ? 'after' : 'before'} the branch`
          : place.copied ? `before the branch, in "${ctx.titleOf(place.origin).slice(0, 40)}"` : '';
      if (t) out.why = r.why ? `${r.why}; ${t}` : t;
    }
    return { r: out, rank: factor / (10 + i), i };
  });
  scored.sort((a, b) => b.rank - a.rank || a.i - b.i);
  // one place per turn: a branch's copy of a turn the original also has is the original's
  const seen = new Map();
  const out = [];
  for (const x of scored) {
    const r = x.r;
    // a digest folds with digests (its where is its segment's first turn), a turn with turns
    const key = r.tree && r.where && r.where.uuid ? `${r.tree.family}\n${r.kind === 'digest' ? 'digest' : 'turn'}\n${r.where.uuid}` : null;
    if (!key) {
      out.push(r);
      continue;
    }
    const at = seen.get(key);
    if (at === undefined) {
      seen.set(key, out.length);
      out.push(r);
      continue;
    }
    const kept = out[at];
    const copies = new Set([...(kept.copies || []), kept.where.sessionId, r.where.sessionId]);
    // the original's copy of the turn stands for both, in the better place
    const keep = r.where.sessionId === kept.tree.origin && kept.where.sessionId !== kept.tree.origin ? r : kept;
    copies.delete(keep.where.sessionId);
    out[at] = { ...keep, copies: [...copies] };
  }
  return out;
}

function searches(p, results, ctx) {
  if (!p) return [];
  const out = [];
  const add = (x) => {
    if (out.length < 4 && !out.some((y) => y.sessionId === x.sessionId && y.before === x.before && y.after === x.after)) out.push(x);
  };
  if (p.of) {
    for (const n of named(p.of, ctx)) {
      const fam = ctx.api.family(n.sessionId);
      for (const m of fam ? fam.members : []) {
        if (m.parent !== n.sessionId || !m.split) continue;
        add({ sessionId: m.sessionId, ...(p.when === 'before' ? { before: (m.split.at || 0) + 1 } : {}), ...(m.split.madeAt && p.when !== 'before' ? { after: m.split.madeAt - 1 } : {}) });
      }
    }
  }
  for (const r of results || []) {
    const place = placeOf(r && r.where, ctx.api);
    if (!place) continue;
    const fam = ctx.api.family(r.where.sessionId);
    for (const m of fam.members) {
      if (p.want === 'original' && !m.parent && !m.missing) add({ sessionId: m.sessionId, ...(p.when === 'before' && place.splitAt ? { before: place.splitAt + 1 } : {}) });
      if (p.want === 'branch' && m.split && (!place.ancestors.length || m.parent === r.where.sessionId)) add({ sessionId: m.sessionId, ...(m.split.madeAt ? { after: m.split.madeAt - 1 } : {}) });
    }
    if (out.length >= 4) break;
  }
  return out;
}

module.exports = { plan, apply, searches, named, placeOf };
