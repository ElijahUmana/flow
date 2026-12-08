'use strict';
// The fork tree (ASK.md Addendum C 3): every conversation family, from the transcripts alone. A branch is a new
// transcript that starts with a copy of another's turns, same message uuids, then goes its own way:
// - Claude Code's /branch (the agent-router client) copies the parent's bytes up to the leaf, so the copied lines keep
//   the parent's sessionId, then writes the leaf again with forkedFrom { sessionId, messageUuid } and titles the new
//   conversation "<name> (Branch)" or "(Branch N)";
// - --fork-session copies the loaded turns under the new sessionId and titles it "<name> (Fork <its own id>)"; for a
//   transcript over 5 MB the copy starts at its last compaction, so it starts with that compaction's summary;
// - other copies (an agent team moved to new sessions, older Claude Code resumes) carry nothing but the shared uuids.
// So two conversations are related when one starts with a turn the other has (its first turn, or a compaction summary),
// or when one names the other (forkedFrom, the stamp on its copied lines). Inside a family, each conversation's parent
// is the one it shares the most turns with, the explicit marks first; the split is the last turn the two share.
// This module holds the facts (each conversation's turns as uuid, offset, time, kind in typed arrays) and computes the
// families; api.js answers questions from the table it produces. No I/O here.

const { KIND } = require('./facts');

const BRANCH_TITLE = /\(Branch(?: \d+)?\)\s*$/;
const FORK_TITLE = /\(Fork ([0-9a-f]{8})\)\s*$/i;
const END = Number.MAX_SAFE_INTEGER;
const HEXV = new Int8Array(128).fill(-1);
for (let i = 0; i < 16; i++) HEXV['0123456789abcdef'.charCodeAt(i)] = i;
for (let i = 10; i < 16; i++) HEXV['ABCDEF'.charCodeAt(i - 10)] = i;

/* A uuid's 128 bits as four 32-bit words, or null when it is not one. */
function words(uuid, out, at) {
  if (typeof uuid !== 'string' || uuid.length !== 36) return false;
  let w = 0;
  let n = 0;
  let k = 0;
  for (let i = 0; i < 36; i++) {
    const c = uuid.charCodeAt(i);
    if (c === 45) continue;
    const v = c < 128 ? HEXV[c] : -1;
    if (v < 0) return false;
    w = (w << 4) | v;
    if (++n === 8) {
      out[at + k++] = w >>> 0;
      w = 0;
      n = 0;
    }
  }
  return k === 4;
}

const hex8 = (w) => (w >>> 0).toString(16).padStart(8, '0');

/* One conversation: its facts and its turns. */
class Conv {
  constructor(id) {
    this.id = id;
    this.file = '';
    this.host = '';
    this.provider = 'claude';
    this.title = '';
    this.aiTitle = '';
    this.first = '';
    this.stamp = '';       // sessionId on its first line, when another's
    this.stampedTo = -1;   // index of its last turn stamped with another sessionId
    this.lastStamp = '';   // and that sessionId: the conversation it was last copied from
    this.forked = null;    // { sessionId, uuid, offset } of its first forkedFrom record
    this.hu = new Uint32Array(4);   // uuid of its first line of any kind (a command line can come before any turn)
    this.hasHead = false;
    this.headAt = 0;
    this.lastLineAt = 0;   // when its transcript was last written to, as its lines say
    this.continued = [];   // sessions it says it went on in (continued-in records)
    this.namedBy = '';     // the conversation whose continued-in record names it
    this.known = false;    // false while only another's record names it
    this.n = 0;
    this.u = new Uint32Array(64);
    this.off = new Float64Array(16);
    this.at = new Float64Array(16);
    this.kind = new Uint8Array(16);
    this.summaries = [];   // keys of its compaction summaries
    this.map = null;
  }

  push(t) {
    if (this.n === this.off.length) {
      const cap = this.n * 2;
      const u = new Uint32Array(cap * 4);
      u.set(this.u);
      this.u = u;
      for (const k of ['off', 'at']) {
        const a = new Float64Array(cap);
        a.set(this[k]);
        this[k] = a;
      }
      const kd = new Uint8Array(cap);
      kd.set(this.kind);
      this.kind = kd;
    }
    if (!words(t.uuid, this.u, this.n * 4)) return false;
    const i = this.n++;
    this.off[i] = Number(t.offset) || 0;
    this.at[i] = Number(t.at) || 0;
    this.kind[i] = Number(t.kind) || KIND.text;
    // a branch's copied turns open its transcript; another's sessionId on a line further on (a line restored from a
    // copy into the original, seen on the VM) says nothing about where it came from
    if (t.stamp && this.stampedTo === i - 1) {
      this.stampedTo = i;
      this.lastStamp = String(t.stamp);
    }
    if (this.kind[i] === KIND.summary) this.summaries.push(this.key(i));
    this.map = null;
    return true;
  }

  /* 53 of the uuid's bits, as a number: a Map key with no string made per turn. */
  key(i) {
    return this.u[4 * i] * 2097152 + (this.u[4 * i + 1] >>> 11);
  }

  same(i, other, j) {
    for (let k = 0; k < 4; k++) if (this.u[4 * i + k] !== other.u[4 * j + k]) return false;
    return true;
  }

  uuid(i) {
    const h = hex8(this.u[4 * i]) + hex8(this.u[4 * i + 1]) + hex8(this.u[4 * i + 2]) + hex8(this.u[4 * i + 3]);
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
  }

  /* index of a turn by key, first copy: built when a family needs it, dropped when the conversation grows. */
  index() {
    if (!this.map) {
      this.map = new Map();
      for (let i = 0; i < this.n; i++) {
        const k = this.key(i);
        if (!this.map.has(k)) this.map.set(k, i);
      }
    }
    return this.map;
  }

  find(other, j) {
    const i = this.index().get(other.key(j));
    return i !== undefined && this.same(i, other, j) ? i : -1;
  }

  headLineKey() {
    return this.hasHead ? this.hu[0] * 2097152 + (this.hu[1] >>> 11) : null;
  }

  headUuid() {
    const h = hex8(this.hu[0]) + hex8(this.hu[1]) + hex8(this.hu[2]) + hex8(this.hu[3]);
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
  }

  sameHead(other) {
    return this.hasHead && other.hasHead && this.hu.every((w, k) => w === other.hu[k]);
  }

  /* What a copy of it starts with: its first line, and its first turn. */
  anchors() {
    const out = [];
    if (this.hasHead) out.push(this.headLineKey());
    if (this.n && !out.includes(this.key(0))) out.push(this.key(0));
    return out;
  }

  titleShown() {
    return this.title || this.aiTitle || this.first || '';
  }

  /* What it says about itself: 'branch' (forkedFrom, or a "(Branch)" title), 'fork' ("(Fork <its id>)"), or ''. */
  mark() {
    if (this.forked) return 'branch';
    if (this.namedBy) return 'continued';
    if (BRANCH_TITLE.test(this.title)) return 'branch';
    const f = FORK_TITLE.exec(this.title);
    if (f && this.id.toLowerCase().startsWith(f[1].toLowerCase())) return 'fork';
    if (this.lastStamp || this.stamp) return 'copy';
    return '';
  }

  explicitParent() {
    return (this.forked && this.forked.sessionId) || this.lastStamp || this.stamp || this.namedBy || '';
  }

  /* When it stopped: its last line's time. */
  stoppedAt() {
    return this.lastLineAt || (this.n ? this.at[this.n - 1] : this.headAt);
  }
}

class Tree {
  constructor() {
    this.convs = new Map();
    this.marks = new Map();     // key -> Set of ids having it as an anchor (first line, first turn) or a summary
    this.starts = new Map();    // key -> Set of ids having it as an anchor
    this.claims = new Map();    // id -> Set of ids naming it as their parent
    this.famOf = new Map();     // id -> family (only for conversations with relatives)
    this.dirty = new Set();
  }

  conv(id) {
    let c = this.convs.get(id);
    if (!c) {
      c = new Conv(id);
      this.convs.set(id, c);
    }
    return c;
  }

  static addTo(map, key, id) {
    let s = map.get(key);
    if (!s) map.set(key, (s = new Set()));
    s.add(id);
  }

  static takeFrom(map, key, id) {
    const s = map.get(key);
    if (!s) return;
    s.delete(id);
    if (!s.size) map.delete(key);
  }

  /* New facts of a conversation (facts.js's shape): turns in file order, after the ones it has. reset: forget what was
     known first (a transcript rewritten or replaced). */
  feed(id, facts = {}, { file, host, provider, reset } = {}) {
    if (reset) this.drop(id, true);
    const c = this.conv(id);
    c.known = true;
    if (file) c.file = file;
    if (typeof host === 'string') c.host = host;
    if (provider) c.provider = provider;
    if (typeof facts.title === 'string') c.title = facts.title;
    if (typeof facts.aiTitle === 'string') c.aiTitle = facts.aiTitle;
    if (typeof facts.first === 'string' && !c.first) c.first = facts.first;
    let added = 0;
    const linksBefore = c.explicitParent();
    const markBefore = c.mark();
    if (facts.stamp && !c.n) c.stamp = String(facts.stamp);
    if (facts.forked && !c.forked && facts.forked.sessionId) c.forked = { sessionId: String(facts.forked.sessionId), uuid: String(facts.forked.uuid || ''), offset: Number(facts.forked.offset) || 0, to: Number(facts.forked.offset) || 0 };
    if (c.forked && Number(facts.forkedTo) > c.forked.to) c.forked.to = Number(facts.forkedTo);
    if (Number(facts.lastAt) > c.lastLineAt) c.lastLineAt = Number(facts.lastAt);
    for (const child of facts.continued || []) {
      if (c.continued.includes(child)) continue;
      c.continued.push(child);
      const ch = this.conv(child);
      if (!ch.namedBy && child !== id) {
        ch.namedBy = id;
        Tree.addTo(this.claims, id, child);
        this.dirty.add(child);
      }
    }
    const anchorsBefore = c.anchors();
    if (facts.head && !c.hasHead && words(facts.head.uuid, c.hu, 0)) {
      c.hasHead = true;
      c.headAt = Number(facts.head.at) || 0;
      added++;
    }
    const summariesBefore = c.summaries.length;
    for (const t of facts.turns || []) if (c.push(t)) added++;
    for (const k of c.anchors()) {
      if (anchorsBefore.includes(k)) continue;
      Tree.addTo(this.starts, k, id);
      Tree.addTo(this.marks, k, id);
    }
    for (let i = summariesBefore; i < c.summaries.length; i++) Tree.addTo(this.marks, c.summaries[i], id);
    const parent = c.explicitParent();
    if (parent !== linksBefore) {
      if (linksBefore) Tree.takeFrom(this.claims, linksBefore, id);
      if (parent) Tree.addTo(this.claims, parent, id);
    }
    // a conversation already in a family changes it when it grows; one alone only when it may now have relatives
    if (added || parent !== linksBefore || c.mark() !== markBefore || this.famOf.has(id)) this.dirty.add(id);
    return added;
  }

  drop(id, keepDirty = false) {
    const c = this.convs.get(id);
    if (!c) return;
    for (const k of c.anchors()) {
      Tree.takeFrom(this.starts, k, id);
      Tree.takeFrom(this.marks, k, id);
    }
    for (const k of c.summaries) Tree.takeFrom(this.marks, k, id);
    if (c.explicitParent()) Tree.takeFrom(this.claims, c.explicitParent(), id);
    for (const child of c.continued) {
      const ch = this.convs.get(child);
      if (ch && ch.namedBy === id) {
        ch.namedBy = '';
        this.dirty.add(child);
      }
    }
    this.convs.delete(id);
    const fam = this.famOf.get(id);
    if (fam) for (const m of fam.members) if (m.sessionId !== id && this.convs.has(m.sessionId)) this.dirty.add(m.sessionId);
    for (const ch of this.claims.get(id) || []) this.dirty.add(ch);
    this.famOf.delete(id);
    if (!keepDirty) this.dirty.delete(id);
    else this.dirty.add(id);
  }

  /* The conversations one hop away: those that start with a turn it has, those having its first turn, and those
     naming it or named by it. */
  neighbours(c) {
    const out = new Set();
    for (const k of c.anchors()) for (const id of this.marks.get(k) || []) out.add(id);
    for (const k of c.summaries) for (const id of this.starts.get(k) || []) out.add(id);
    const p = c.explicitParent();
    if (p) out.add(p);
    for (const id of this.claims.get(c.id) || []) out.add(id);
    out.delete(c.id);
    for (const id of out) if (!this.convs.get(id) || !this.convs.get(id).known) out.delete(id);
    return out;
  }

  /* Recomputes the families the changes since the last call touch. Returns the families that changed (each
     { root, members }, or { gone: [ids] } for conversations now alone). */
  settle() {
    if (!this.dirty.size) return { families: [], alone: [] };
    const seeds = new Set(this.dirty);
    this.dirty.clear();
    for (const id of [...seeds]) {
      const fam = this.famOf.get(id);
      if (fam) for (const m of fam.members) if (!m.missing) seeds.add(m.sessionId);
    }
    const done = new Set();
    const families = [];
    const alone = [];
    for (const id of seeds) {
      if (done.has(id) || !this.convs.has(id) || !this.convs.get(id).known) continue;
      const comp = [];
      const queue = [id];
      done.add(id);
      while (queue.length) {
        const c = this.convs.get(queue.pop());
        comp.push(c);
        for (const n of this.neighbours(c)) {
          if (done.has(n) || !this.convs.has(n)) continue;
          done.add(n);
          queue.push(n);
        }
      }
      for (const fam of this.families(comp)) {
        if (fam.members.length > 1) {
          for (const m of fam.members) if (!m.missing) this.famOf.set(m.sessionId, fam);
          families.push(fam);
        } else {
          const sid = fam.members[0].sessionId;
          if (this.famOf.has(sid)) {
            this.famOf.delete(sid);
            alone.push(sid);
          }
        }
      }
      for (const c of comp) c.map = null;
    }
    return { families, alone };
  }

  /* The families in a set of linked conversations (usually one). */
  families(comp) {
    if (comp.length === 1 && !comp[0].explicitParent()) return [{ root: comp[0].id, members: [this.member(comp[0], null)] }];
    const ids = new Set(comp.map((c) => c.id));
    const get = (id) => (ids.has(id) ? this.convs.get(id) : null);
    const shares = new Map();
    const share = (x, a) => {
      const k = `${x.id}\n${a.id}`;
      let s = shares.get(k);
      if (!s) shares.set(k, (s = shareOf(x, a)));
      return s;
    };
    // turns shared, and half a turn for the same first line: a parent with no turn yet still has its branches
    const weight = (x, a) => share(x, a).count + (x.sameHead(a) ? 0.5 : 0);
    // members that share nothing with any other and name none of them stand alone
    const linked = comp.filter((x) => x.explicitParent() || [...(this.claims.get(x.id) || [])].some((y) => ids.has(y))
      || comp.some((a) => a !== x && weight(x, a) > 0));
    const out = comp.filter((x) => !linked.includes(x)).map((x) => ({ root: x.id, members: [this.member(x, null)] }));
    if (!linked.length) return out;
    const missing = linked.map((x) => x.explicitParent()).find((p) => p && !ids.has(p)) || null;
    // when each one's own part starts: its first turn no other member has; for one with none, when it stopped
    const firstOwn = new Map();
    for (const x of linked) {
      let t = x.stoppedAt();
      for (let i = 0; i < x.n; i++) {
        if (!linked.some((a) => a !== x && a.find(x, i) >= 0)) {
          t = x.at[i];
          break;
        }
      }
      firstOwn.set(x.id, t);
    }
    const earliest = (list) => list.reduce((b, x) => (firstOwn.get(x.id) < firstOwn.get(b.id) ? x : b)).id;
    const unmarked = linked.filter((x) => !x.mark());
    const root = missing || earliest(unmarked.length ? unmarked : linked);
    const parentOf = new Map([[root, null]]);
    const sureOf = new Map();
    // a branch cannot come from a conversation made after it: a's own part began after its split turn
    const bornAt = (a) => {
      const p = get(parentOf.get(a.id));
      if (!parentOf.get(a.id)) return -Infinity;
      const i = p ? share(a, p).last : a.stampedTo;
      return i >= 0 ? a.at[i] : a.headAt;
    };
    const madeWith = (x, a) => {
      const i = share(x, a).last;
      return i + 1 < x.n ? x.at[i + 1] : Infinity;
    };
    const pending = new Set(linked.map((x) => x.id).filter((x) => x !== root));
    while (pending.size) {
      let best = null;
      for (const xid of pending) {
        const x = get(xid);
        const ep = x.explicitParent();
        if (ep && (ids.has(ep) || ep === missing)) {
          if (parentOf.has(ep)) {
            best = { x: xid, p: ep, w: Infinity, sure: true };
            break;
          }
          continue;
        }
        let pick = null;
        let tie = false;
        for (const aid of parentOf.keys()) {
          const a = get(aid);
          if (!a) continue;
          const w = weight(x, a);
          if (!w || bornAt(a) > madeWith(x, a)) continue;
          if (pick && w === pick.w) tie = true;
          if (!pick || w > pick.w || (w === pick.w && preferParent(a, get(pick.p), parentOf, firstOwn))) {
            if (pick && w > pick.w) tie = false;
            pick = { x: xid, p: aid, w };
          }
        }
        if (!pick) continue;
        pick.sure = !!x.mark() && !tie;
        if (!best || pick.w > best.w || (pick.w === best.w && firstOwn.get(xid) < firstOwn.get(best.x))) best = pick;
      }
      if (!best) {
        // what is left names a parent not placed yet (marks in a loop) or shares nothing placed: where it shares most
        const xid = [...pending].reduce((b, y) => (firstOwn.get(y) < firstOwn.get(b) ? y : b));
        const x = get(xid);
        let pick = { p: root, w: 0 };
        for (const aid of parentOf.keys()) {
          const a = get(aid);
          if (a && weight(x, a) > pick.w) pick = { p: aid, w: weight(x, a) };
        }
        best = { x: xid, p: pick.p, w: pick.w, sure: false };
      }
      parentOf.set(best.x, best.p);
      sureOf.set(best.x, best.sure);
      pending.delete(best.x);
    }
    // the members, root first, each one's branches after it by when they were made
    const children = new Map();
    for (const [x, p] of parentOf) {
      if (p === null) continue;
      if (!children.has(p)) children.set(p, []);
      children.get(p).push(x);
    }
    const members = [];
    const records = new Map();
    const walk = (id, depth) => {
      const c = get(id);
      const p = parentOf.get(id);
      const rec = c ? this.member(c, p, depth) : { sessionId: id, parent: null, depth, missing: true, title: '', file: '', turns: 0, split: null, cuts: [] };
      if (c && p) rec.split = splitOf(c, get(p), p, share, sureOf.get(id));
      records.set(id, rec);
      members.push(rec);
      const kids = (children.get(id) || []).map((k) => ({ id: k, made: splitOf(get(k), c, id, share, false) }));
      kids.sort((a, b) => (a.made.madeAt || a.made.at || 0) - (b.made.madeAt || b.made.at || 0));
      for (const k of kids) walk(k.id, depth + 1);
    };
    walk(root, 0);
    for (const rec of members) if (rec.split) rec.cuts = cutsOf(get(rec.sessionId), records, get);
    out.push({ root, members });
    return out;
  }

  member(c, parent, depth = 0) {
    return {
      sessionId: c.id,
      parent: parent || null,
      depth,
      title: c.titleShown(),
      file: c.file,
      host: c.host,
      provider: c.provider,
      turns: c.n,
      firstAt: c.n ? c.at[0] : c.headAt,
      lastAt: c.n ? c.at[c.n - 1] : c.headAt,
      split: null,
      cuts: [],
    };
  }

  /* What main and the API need: every conversation's title and file, and the families. */
  info(id) {
    const c = this.convs.get(id);
    return c && c.known ? { sessionId: id, title: c.titleShown(), file: c.file, host: c.host, provider: c.provider, turns: c.n, firstAt: c.n ? c.at[0] : c.headAt, lastAt: c.n ? c.at[c.n - 1] : c.headAt } : null;
  }

  /* A conversation's facts as one record and its turn arrays, for a cache on disk (restore() takes them back). */
  save(id) {
    const c = this.convs.get(id);
    if (!c || !c.known) return null;
    const rec = { id, file: c.file, host: c.host, provider: c.provider, title: c.title, aiTitle: c.aiTitle, first: c.first, stamp: c.stamp,
      stampedTo: c.stampedTo, lastStamp: c.lastStamp, forked: c.forked, hasHead: c.hasHead, hu: [...c.hu], headAt: c.headAt, lastLineAt: c.lastLineAt,
      continued: c.continued, n: c.n };
    const arrays = { u: c.u.subarray(0, 4 * c.n), off: c.off.subarray(0, c.n), at: c.at.subarray(0, c.n), kind: c.kind.subarray(0, c.n) };
    return { rec, arrays };
  }

  restore(rec, arrays) {
    const c = this.conv(rec.id);
    c.known = true;
    for (const k of ['file', 'host', 'provider', 'title', 'aiTitle', 'first', 'stamp']) c[k] = typeof rec[k] === 'string' ? rec[k] : c[k];
    c.stampedTo = rec.stampedTo;
    c.lastStamp = rec.lastStamp || '';
    c.forked = rec.forked || null;
    c.hasHead = !!rec.hasHead;
    if (c.hasHead) c.hu.set(rec.hu);
    c.headAt = rec.headAt || 0;
    c.lastLineAt = rec.lastLineAt || 0;
    const n = rec.n;
    c.u = new Uint32Array(Math.max(64, 4 * n));
    c.u.set(arrays.u);
    for (const k of ['off', 'at']) {
      c[k] = new Float64Array(Math.max(16, n));
      c[k].set(arrays[k]);
    }
    c.kind = new Uint8Array(Math.max(16, n));
    c.kind.set(arrays.kind);
    c.n = n;
    c.map = null;
    c.summaries = [];
    for (let i = 0; i < n; i++) if (c.kind[i] === KIND.summary) c.summaries.push(c.key(i));
    for (const k of c.anchors()) {
      Tree.addTo(this.starts, k, rec.id);
      Tree.addTo(this.marks, k, rec.id);
    }
    for (const k of c.summaries) Tree.addTo(this.marks, k, rec.id);
    if (c.explicitParent()) Tree.addTo(this.claims, c.explicitParent(), rec.id);
    for (const child of rec.continued || []) {
      if (c.continued.includes(child)) continue;
      c.continued.push(child);
      const ch = this.conv(child);
      if (!ch.namedBy && child !== rec.id) {
        ch.namedBy = rec.id;
        Tree.addTo(this.claims, rec.id, child);
        this.dirty.add(child);
      }
    }
    this.dirty.add(rec.id);
    return c;
  }

  family(id) {
    return this.famOf.get(id) || null;
  }

  stats() {
    let turns = 0;
    let bytes = 0;
    for (const c of this.convs.values()) {
      turns += c.n;
      bytes += c.u.byteLength + c.off.byteLength + c.at.byteLength + c.kind.byteLength;
    }
    const fams = new Set(this.famOf.values());
    return { conversations: this.convs.size, turns, families: fams.size, inFamilies: this.famOf.size, arraysMB: +(bytes / 1048576).toFixed(1) };
  }
}

/* How x shares turns with a: the last of x's turns that a has (in x's order), where it is in a, and how many of x's
   turns up to it a has. A few turns of a copy can differ from the original's (a line rewritten later), so a turn of
   x that a lacks before the last shared one does not end the shared part. */
function shareOf(x, a) {
  let last = -1;
  let inA = -1;
  for (let i = x.n - 1; i >= 0; i--) {
    const j = a.find(x, i);
    if (j >= 0) {
      last = i;
      inA = j;
      break;
    }
  }
  let count = 0;
  for (let i = 0; i <= last; i++) if (a.find(x, i) >= 0) count++;
  return { last, inA, count };
}

/* Between two parents sharing as much with a child: the original rather than a branch of it, then the one placed
   higher in the tree, then the one made first. */
function preferParent(a, b, parentOf, firstOwn) {
  if (!b) return true;
  const ma = !!a.mark();
  const mb = !!b.mark();
  if (ma !== mb) return !ma;
  const depth = (id) => {
    let d = 0;
    for (let p = parentOf.get(id); p; p = parentOf.get(p)) d++;
    return d;
  };
  if (depth(a.id) !== depth(b.id)) return depth(a.id) < depth(b.id);
  return firstOwn.get(a.id) < firstOwn.get(b.id);
}

/* Where child c leaves its parent p (pid when p's transcript is gone): the last turn they share, the first turn of
   each side after it, and how the branch was made. */
function splitOf(c, p, pid, share, sure) {
  let last = -1;
  let inP = -1;
  if (c.forked && c.forked.sessionId === pid) {
    for (let i = 0; i < c.n && c.off[i] <= (c.forked.to || c.forked.offset); i++) last = i;
  } else if (c.lastStamp === pid && c.stampedTo >= 0) {
    last = c.stampedTo;
  }
  if (p) {
    const s = share(c, p);
    if (last < 0) last = s.last;
    inP = last >= 0 ? p.find(c, last) : -1;
    if (inP < 0 && s.last >= 0) {
      last = s.last;
      inP = s.inA;
    }
  }
  const how = c.mark() || 'copy';
  const madeAt = last + 1 < c.n ? c.at[last + 1] : null;
  let parentOffset = null;
  let parentAt = null;
  if (p && inP >= 0) {
    for (let j = inP + 1; j < p.n; j++) {
      if (c.find(p, j) < 0) {
        parentOffset = p.off[j];
        parentAt = p.at[j];
        break;
      }
    }
  }
  // no turn shared: they share their first line only (a parent that had no turn when it was copied)
  const onHead = last < 0 && (!p || c.sameHead(p));
  return {
    parent: pid,
    uuid: last >= 0 ? c.uuid(last) : onHead && c.hasHead ? c.headUuid() : null,
    at: last >= 0 ? c.at[last] : onHead && c.hasHead ? c.headAt : null,
    index: last,
    parentIndex: inP,
    madeAt,
    childOffset: last + 1 < c.n ? c.off[last + 1] : END,
    parentOffset,
    parentAt,
    how,
    sure: !!(sure || (c.forked && c.forked.sessionId === pid) || c.lastStamp === pid || (c.stamp && c.stamp === pid)),
  };
}

/* For each ancestor of c, nearest first: c's turns before offset (or at or before time at) are copies of that
   ancestor's. */
function cutsOf(c, records, get) {
  const cuts = [];
  let rec = records.get(c.id);
  let bound = rec.split.index;
  while (rec && rec.split) {
    const pid = rec.split.parent;
    cuts.push({ sessionId: pid, offset: bound + 1 < c.n ? c.off[bound + 1] : END, at: bound >= 0 ? c.at[bound] : c.headAt, ...(get(pid) ? {} : { missing: true }) });
    const prec = records.get(pid);
    if (!prec || !prec.split || prec.split.index < 0) break;
    // where the parent itself left its own parent, found in c
    const p = get(pid);
    const j = p ? c.find(p, prec.split.index) : -1;
    if (j >= 0 && j < bound) bound = j;
    rec = prec;
  }
  return cuts;
}

module.exports = { Tree, Conv, shareOf, words, END, BRANCH_TITLE, FORK_TITLE };
