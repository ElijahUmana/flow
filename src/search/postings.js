'use strict';
// The word index of Ask (sessions-index.js): for every word, the units that hold it and how often, so a question's
// words find their units by reading a few postings lists instead of the whole pack. Words are lowercased and stemmed
// lightly ("resizing", "resized" and "resize" are one word), the commonest English words are left out.
//
// New units go to an in-memory delta (searchable at once); every FLUSH units the delta is written as a segment, and
// four segments of one size are merged into one of the next (so a word's postings are read from a handful of files,
// and every posting is rewritten a few times in all). A segment is two files:
//   seg-<id>.post  for each word, its units as varint pairs (unit number minus the previous one, count in the unit)
//   seg-<id>.dict  u32 words, u32 word bytes, the words sorted and back to back, u32 word starts [words + 1],
//                  f64 postings ends [words + 1], u32 units per word [words]
// Only the dictionaries are in memory. Postings name units by number, which compaction of the pack never changes; a
// unit that is gone is skipped when read and left out at the next merge.

const fs = require('fs');
const path = require('path');

const FLUSH = 8192;
const MERGE = 4;
const MAX_TERM = 40;
const STOP = new Set('a an and are as at be but by for from had has have he her his i if in into is it its me my no not of on or our she so than that the their them then there these they this those to too us was we were what when where which who will with you your'.split(' '));
const TOKEN = /[\p{L}\p{N}_]+/gu;

/* A word's stem: lowercased, a plural or verb ending off, then a last e ("resizing", "resized", "resizes" and
   "resize" give "resiz"; "process" and "status" keep their s). */
function stem(w) {
  let t = w.toLowerCase();
  if (t.length > 4 && /^[a-z]+$/.test(t)) {
    if (t.endsWith('ies') && t.length > 5) t = `${t.slice(0, -3)}y`;
    else if (t.endsWith('ing') && t.length > 6) t = t.slice(0, -3);
    else if (t.endsWith('ed') && t.length > 5) t = t.slice(0, -2);
    else if (t.endsWith('es') && t.length > 5 && /(?:ss|x|ch|sh|z|s)es$/.test(t)) t = t.slice(0, -2);
    else if (t.endsWith('s') && !/(?:ss|us|is)$/.test(t)) t = t.slice(0, -1);
    if (t.length > 4 && t.endsWith('e')) t = t.slice(0, -1);
    if (t.length > 3 && /([b-df-hj-np-tv-z])\1$/.test(t) && !/(?:ll|ss|zz)$/.test(t)) t = t.slice(0, -1);
  }
  return t;
}

/* The words of a text as the index keeps them: Map(stem -> count). */
function words(text) {
  const out = new Map();
  for (const m of String(text).matchAll(TOKEN)) {
    const w = m[0];
    if (w.length > MAX_TERM) continue;
    const t = stem(w);
    if (STOP.has(t)) continue;
    out.set(t, (out.get(t) || 0) + 1);
  }
  return out;
}

// ---------- varints ----------

function putVar(buf, at, v) {
  while (v >= 0x80) {
    buf[at++] = (v & 0x7f) | 0x80;
    v = Math.floor(v / 128);
  }
  buf[at++] = v;
  return at;
}

/* Calls fn(no, tf) for each posting in buf[s, e). */
function eachPosting(buf, s, e, fn) {
  let at = s;
  let no = 0;
  while (at < e) {
    let v = 0;
    let mul = 1;
    let b;
    do {
      b = buf[at++];
      v += (b & 0x7f) * mul;
      mul *= 128;
    } while (b & 0x80);
    no += v;
    let tf = 0;
    mul = 1;
    do {
      b = buf[at++];
      tf += (b & 0x7f) * mul;
      mul *= 128;
    } while (b & 0x80);
    fn(no, tf);
  }
}

// ---------- a segment ----------

class Segment {
  constructor(dir, id) {
    this.id = id;
    this.dictFile = path.join(dir, `seg-${id}.dict`);
    this.postFile = path.join(dir, `seg-${id}.post`);
    const d = fs.readFileSync(this.dictFile);
    const n = d.readUInt32LE(0);
    const tb = d.readUInt32LE(4);
    let at = 8;
    this.terms = Buffer.from(d.subarray(at, at + tb));
    at += tb;
    const u32 = (count) => {
      const a = new Uint32Array(count);
      for (let i = 0; i < count; i++) a[i] = d.readUInt32LE(at + i * 4);
      at += count * 4;
      return a;
    };
    this.starts = u32(n + 1);
    this.ends = new Float64Array(n + 1);
    for (let i = 0; i <= n; i++) this.ends[i] = d.readDoubleLE(at + i * 8);
    at += (n + 1) * 8;
    this.df = u32(n);
    this.n = n;
    this.fd = fs.openSync(this.postFile, 'r');
  }

  term(i) {
    return this.terms.toString('utf8', this.starts[i], this.starts[i + 1]);
  }

  /* The index of word t (a Buffer), -1 when the segment lacks it. */
  find(t) {
    let lo = 0;
    let hi = this.n - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const c = Buffer.compare(this.terms.subarray(this.starts[mid], this.starts[mid + 1]), t);
      if (c === 0) return mid;
      if (c < 0) lo = mid + 1;
      else hi = mid - 1;
    }
    return -1;
  }

  postings(i) {
    const s = i ? this.ends[i - 1] : 0;
    const e = this.ends[i];
    const buf = Buffer.allocUnsafe(e - s);
    fs.readSync(this.fd, buf, 0, buf.length, s);
    return buf;
  }

  close() {
    fs.closeSync(this.fd);
  }

  bytes() {
    return this.terms.length + this.starts.byteLength + this.ends.byteLength + this.df.byteLength;
  }
}

/* Writes a segment from words sorted by byte order, each with its postings as a list of [no, tf, no, tf, ...] in
   rising number order (given one word at a time by next()). */
function writeSegment(dir, id, next) {
  const tmp = `.${process.pid}.tmp`;
  const postFile = path.join(dir, `seg-${id}.post`);
  const fd = fs.openSync(postFile + tmp, 'w');
  const termParts = [];
  const starts = [0];
  const ends = [];
  const df = [];
  let termBytes = 0;
  let at = 0;
  let out = Buffer.allocUnsafe(1 << 20);
  let used = 0;
  const flush = () => {
    if (used) fs.writeSync(fd, out, 0, used);
    at += used;
    used = 0;
  };
  try {
    for (let w = next(); w; w = next()) {
      const { term, list } = w;
      if (!list.length) continue;
      const need = list.length * 10;
      if (used + need > out.length) {
        flush();
        if (need > out.length) out = Buffer.allocUnsafe(need);
      }
      let prev = 0;
      for (let i = 0; i < list.length; i += 2) {
        used = putVar(out, used, list[i] - prev);
        used = putVar(out, used, list[i + 1]);
        prev = list[i];
      }
      const tb = Buffer.from(term);
      termParts.push(tb);
      termBytes += tb.length;
      starts.push(termBytes);
      ends.push(at + used);
      df.push(list.length / 2);
    }
    flush();
  } finally {
    fs.closeSync(fd);
  }
  const n = df.length;
  const dict = Buffer.alloc(8 + termBytes + (n + 1) * 4 + (n + 1) * 8 + n * 4);
  dict.writeUInt32LE(n, 0);
  dict.writeUInt32LE(termBytes, 4);
  let p = 8;
  for (const tb of termParts) {
    tb.copy(dict, p);
    p += tb.length;
  }
  for (const s of starts) {
    dict.writeUInt32LE(s, p);
    p += 4;
  }
  // ends[i] is where word i's postings end; one more repeats the last
  for (const e of [...ends, ends.length ? ends[ends.length - 1] : 0]) {
    dict.writeDoubleLE(e, p);
    p += 8;
  }
  for (const d of df) {
    dict.writeUInt32LE(d, p);
    p += 4;
  }
  fs.writeFileSync(path.join(dir, `seg-${id}.dict`) + tmp, dict);
  fs.renameSync(postFile + tmp, postFile);
  fs.renameSync(path.join(dir, `seg-${id}.dict`) + tmp, path.join(dir, `seg-${id}.dict`));
  return { terms: n, postings: df.reduce((a, b) => a + b, 0), bytes: at };
}

// ---------- the index: segments and the delta ----------

class Postings {
  /* segs: what meta says is written ([{ id, min, max, units, tier }]); alive(no): whether a unit is still there. */
  constructor(dir, segs, alive) {
    this.dir = dir;
    this.alive = alive;
    this.meta = Array.isArray(segs) ? segs.slice() : [];
    this.segs = [];
    this.delta = new Map();
    this.deltaUnits = 0;
    this.deltaMin = 0;
    this.deltaMax = 0;
    fs.mkdirSync(dir, { recursive: true });
    const keep = new Set();
    for (const m of this.meta) {
      try {
        this.segs.push(new Segment(dir, m.id));
        keep.add(`seg-${m.id}.dict`);
        keep.add(`seg-${m.id}.post`);
      } catch (e) {
        if (e.code !== 'ENOENT') throw e;
        // a segment meta names but that is not there: the index has to be read again (sessions-index.js checks)
        this.broken = true;
      }
    }
    for (const f of fs.readdirSync(dir)) if (/^seg-/.test(f) && !keep.has(f)) fs.rmSync(path.join(dir, f), { force: true });
  }

  /* The highest unit number in a written segment; units above it are taken in again with add() after a start. */
  get written() {
    return this.meta.length ? this.meta[this.meta.length - 1].max : 0;
  }

  add(no, text) {
    const ws = words(text);
    if (!ws.size) return;
    for (const [t, tf] of ws) {
      let l = this.delta.get(t);
      if (!l) this.delta.set(t, (l = []));
      l.push(no, tf);
    }
    if (!this.deltaUnits || no < this.deltaMin) this.deltaMin = no;
    this.deltaUnits += 1;
    if (no > this.deltaMax) this.deltaMax = no;
  }

  /* Writes the delta as a segment once it holds FLUSH units (now, when forced), and merges where four segments of one
     size are. Returns whether meta changed. */
  flush(force) {
    if (!this.deltaUnits || (!force && this.deltaUnits < FLUSH)) return false;
    const id = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    const keys = [...this.delta.keys()].map((k) => ({ k, b: Buffer.from(k) })).sort((x, y) => Buffer.compare(x.b, y.b));
    let i = 0;
    const min = this.deltaMin;
    writeSegment(this.dir, id, () => (i < keys.length ? { term: keys[i].k, list: this.delta.get(keys[i++].k) } : null));
    this.meta.push({ id, min, max: this.deltaMax, units: this.deltaUnits, tier: 0 });
    this.segs.push(new Segment(this.dir, id));
    this.delta = new Map();
    this.deltaUnits = 0;
    this.deltaMax = 0;
    this.mergeDue();
    return true;
  }

  mergeDue() {
    for (;;) {
      const n = this.meta.length;
      if (n < MERGE) return;
      const tier = this.meta[n - 1].tier;
      const last = this.meta.slice(n - MERGE);
      if (!last.every((m) => m.tier === tier)) return;
      this.merge(n - MERGE, n, tier + 1);
    }
  }

  /* Merges segments [a, b) (consecutive, so their unit numbers follow one another) into one, without dead units. */
  merge(a, b, tier) {
    const parts = this.segs.slice(a, b);
    const metas = this.meta.slice(a, b);
    const id = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    const at = parts.map(() => 0);
    let units = 0;
    for (const m of metas) units += m.units;
    const next = () => {
      let best = null;
      for (let k = 0; k < parts.length; k++) {
        if (at[k] >= parts[k].n) continue;
        const t = parts[k].terms.subarray(parts[k].starts[at[k]], parts[k].starts[at[k] + 1]);
        if (!best || Buffer.compare(t, best) < 0) best = t;
      }
      if (!best) return null;
      const list = [];
      for (let k = 0; k < parts.length; k++) {
        if (at[k] >= parts[k].n) continue;
        const i = at[k];
        if (Buffer.compare(parts[k].terms.subarray(parts[k].starts[i], parts[k].starts[i + 1]), best) !== 0) continue;
        const buf = parts[k].postings(i);
        eachPosting(buf, 0, buf.length, (no, tf) => {
          if (this.alive(no)) list.push(no, tf);
        });
        at[k] += 1;
      }
      return { term: best.toString('utf8'), list };
    };
    writeSegment(this.dir, id, next);
    const m = { id, min: metas[0].min, max: metas[metas.length - 1].max, units, tier };
    for (const s of parts) s.close();
    this.meta.splice(a, b - a, m);
    this.segs.splice(a, b - a, new Segment(this.dir, id));
    this.dead = (this.dead || []).concat(metas.map((x) => x.id));
  }

  /* Files of merged segments, removed once meta no longer names them (sessions-index.js calls it after a save). */
  sweep() {
    for (const id of this.dead || []) {
      fs.rmSync(path.join(this.dir, `seg-${id}.dict`), { force: true });
      fs.rmSync(path.join(this.dir, `seg-${id}.post`), { force: true });
    }
    this.dead = [];
  }

  /* How many units hold the word (a stem), dead ones included. */
  df(t) {
    const tb = Buffer.from(t);
    let n = 0;
    for (const s of this.segs) {
      const i = s.find(tb);
      if (i >= 0) n += s.df[i];
    }
    const l = this.delta.get(t);
    if (l) n += l.length / 2;
    return n;
  }

  /* fn(no, tf) for every unit holding the word. */
  each(t, fn) {
    const tb = Buffer.from(t);
    for (const s of this.segs) {
      const i = s.find(tb);
      if (i < 0) continue;
      const buf = s.postings(i);
      eachPosting(buf, 0, buf.length, fn);
    }
    const l = this.delta.get(t);
    if (l) for (let i = 0; i < l.length; i += 2) fn(l[i], l[i + 1]);
  }

  /* The index's words (stems) one edit away from a word as typed: a letter deleted, swapped, changed or added, then
     stemmed ("resizng" reaches "resizing", whose stem is "resiz"). */
  near(word) {
    const w = String(word).toLowerCase();
    if (w.length < 4 || !/^[a-z0-9]+$/.test(w)) return [];
    const ab = 'abcdefghijklmnopqrstuvwxyz0123456789';
    const tries = new Set();
    for (let i = 0; i < w.length; i++) {
      tries.add(w.slice(0, i) + w.slice(i + 1));
      if (i + 1 < w.length) tries.add(w.slice(0, i) + w[i + 1] + w[i] + w.slice(i + 2));
      for (const c of ab) tries.add(w.slice(0, i) + c + w.slice(i + 1));
    }
    for (let i = 0; i <= w.length; i++) for (const c of ab) tries.add(w.slice(0, i) + c + w.slice(i));
    const own = stem(w);
    const seen = new Set([own]);
    const out = [];
    for (const x of tries) {
      if (x.length < 3) continue;
      const t = stem(x);
      if (seen.has(t)) continue;
      seen.add(t);
      const n = this.df(t);
      if (n) out.push({ word: t, count: n });
    }
    return out.sort((a, b) => b.count - a.count);
  }

  status() {
    let bytes = 0;
    let disk = 0;
    for (const s of this.segs) {
      bytes += s.bytes();
      try {
        disk += fs.statSync(s.postFile).size + fs.statSync(s.dictFile).size;
      } catch (e) {
        if (e.code !== 'ENOENT') throw e;
      }
    }
    return { segments: this.meta.map((m) => `${m.tier}:${m.units}`).join(' '), deltaUnits: this.deltaUnits, deltaWords: this.delta.size, dictMB: Math.round(bytes / 1e5) / 10, diskMB: Math.round(disk / 1e5) / 10 };
  }

  close() {
    for (const s of this.segs) s.close();
  }
}

module.exports = { Postings, stem, STOP };
