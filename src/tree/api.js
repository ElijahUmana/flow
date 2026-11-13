'use strict';
// Questions about the fork tree, answered from the table core.js makes (main keeps a copy of it, so every call here is
// synchronous). Shapes (ASK.md Addendum C 3, as agreed with s-answer and s-digest):
//   family(id)   -> { root, members: [{ sessionId, parent, depth, title, file, host, split, cuts, ... }] } root first,
//                   each one's branches after it by when they were made; a conversation with no relatives is a family
//                   of one; an id never seen gives null. A parent whose transcript is gone is a member with missing.
//   splitAt(id)  -> { parent, uuid, at, madeAt, parentOffset, parentAt, childOffset, how, sure } or null for a root:
//                   uuid/at the last turn both share (the turn it forked at), madeAt the branch's first own turn,
//                   childOffset/parentOffset where each side's own turns start (byte offsets), how 'branch' | 'fork' |
//                   'copy', sure false when no mark says which side is the branch.
//   relation(a, b) -> { kind, uuid, at, madeAt, generations } where kind is what b is to a: 'same', 'branch' (b
//                   descends from a), 'parent' (b is an ancestor of a: the original), 'sibling', 'relative', 'none';
//                   uuid/at the last turn they share, madeAt when the later of the two was made.
//   origin(id, uuid, where) -> { sessionId, uuid, copied, missing? }: the conversation that first wrote that turn.
//                   where: the turn's byte offset in id's transcript, or { offset, at }.

function createApi({ famOf, info }) {
  const memberOf = (id) => {
    const fam = famOf(id);
    return fam ? fam.members.find((m) => m.sessionId === id) || null : null;
  };

  function family(id) {
    const fam = famOf(id);
    if (fam) return fam;
    const one = info(id);
    if (!one) return null;
    return { root: id, members: [{ ...one, parent: null, depth: 0, split: null, cuts: [] }] };
  }

  function splitAt(id) {
    const m = memberOf(id);
    if (!m || !m.split) return null;
    const s = m.split;
    return { parent: s.parent, uuid: s.uuid, at: s.at, madeAt: s.madeAt, parentOffset: s.parentOffset, parentAt: s.parentAt, childOffset: s.childOffset, how: s.how, sure: s.sure };
  }

  function chain(fam, id) {
    const by = new Map(fam.members.map((m) => [m.sessionId, m]));
    const out = [];
    for (let m = by.get(id); m; m = m.parent ? by.get(m.parent) : null) out.push(m);
    return out;
  }

  function relation(a, b) {
    if (a === b) return { kind: info(a) || famOf(a) ? 'same' : 'none', uuid: null, at: null, madeAt: null, generations: 0 };
    const fa = famOf(a);
    const fb = famOf(b);
    if (!fa || fa !== fb) return { kind: 'none', uuid: null, at: null, madeAt: null, generations: 0 };
    const ca = chain(fa, a);
    const cb = chain(fa, b);
    const ma = ca[0];
    const mb = cb[0];
    const made = (m) => (m.split ? m.split.madeAt : null);
    const out = (kind, s, madeAt, generations) => ({ kind, uuid: s ? s.uuid : null, at: s ? s.at : null, madeAt, generations });
    const ib = cb.findIndex((m) => m.sessionId === a);
    if (ib > 0) return out('branch', cb[ib - 1].split, made(mb), ib);
    const ia = ca.findIndex((m) => m.sessionId === b);
    if (ia > 0) return out('parent', ca[ia - 1].split, made(ma), ia);
    const inB = new Set(cb.map((m) => m.sessionId));
    const lcaAt = ca.findIndex((m) => inB.has(m.sessionId));
    const lca = ca[lcaAt].sessionId;
    const sa = ca[lcaAt - 1].split;
    const sb = cb[cb.findIndex((m) => m.sessionId === lca) - 1].split;
    const part = sa.parentIndex <= sb.parentIndex ? sa : sb;
    const later = Math.max(made(ma) || 0, made(mb) || 0) || null;
    return out(ma.parent === mb.parent ? 'sibling' : 'relative', part, later, 0);
  }

  function origin(id, uuid, where) {
    const offset = typeof where === 'number' ? where : where && Number.isFinite(where.offset) ? where.offset : null;
    const at = where && typeof where === 'object' && Number.isFinite(where.at) ? where.at : null;
    const m = memberOf(id);
    if (m && m.cuts && m.cuts.length) {
      for (let i = m.cuts.length - 1; i >= 0; i--) {
        const c = m.cuts[i];
        const copied = offset !== null ? offset < c.offset : at !== null ? at <= c.at : false;
        if (copied) return { sessionId: c.sessionId, uuid, copied: true, ...(c.missing ? { missing: true } : {}) };
      }
    }
    return { sessionId: id, uuid, copied: false };
  }

  return { family, splitAt, relation, origin };
}

module.exports = { createApi };
