'use strict';
// The unit table of the search index (sessions-index.js): one row per piece of a message in the pack, so a search hit
// names the exact turn it came from and Ask can cite it. A message is one piece unless its text passes MAX_UNIT bytes;
// longer ones are cut at spaces. Rows are in pack order and are appended to units.bin, REC bytes each:
//   0 packStart f64   where the piece's text starts in pack.txt
//   8 src f64         byte offset of the message's line in its transcript
//  16 at f64          the message's time (epoch ms, 0 when it has none)
//  24 file u32        the transcript's number (meta.files[].no)
//  28 len u32         the piece's length in bytes
//  32 no u32          the unit's number: given once, never reused, kept through compaction
//  36 turn u32        how many of your prompts the conversation had up to this message (a digest: where its segment
//                     ends in the transcript)
//  40 words u16       words in the piece (capped)
//  42 part u16        which piece of its message (0 for the first)
//  44 kind u8         the pack line's kind: u you, a the assistant, s a summary, t a title, d a digest
//  48 uuid 16 bytes   the message's uuid (zeros when it has none: a Codex line)
// Only what scoring reads for every posting stays in memory (15 bytes a row: transcript, words, kind, time in seconds,
// number, and each number's row); the rest of a row is read from units.bin when a result names it.

const fs = require('fs');

const REC = 64;
const MAX_UNIT = 1000;

function encode(r) {
  const b = Buffer.alloc(REC);
  b.writeDoubleLE(r.start, 0);
  b.writeDoubleLE(r.src, 8);
  b.writeDoubleLE(r.at || 0, 16);
  b.writeUInt32LE(r.file, 24);
  b.writeUInt32LE(r.len, 28);
  b.writeUInt32LE(r.no, 32);
  b.writeUInt32LE(r.turn || 0, 36);
  b.writeUInt16LE(Math.min(65535, r.words || 0), 40);
  b.writeUInt16LE(r.part || 0, 42);
  b.writeUInt8(r.kind, 44);
  if (r.uuid) Buffer.from(r.uuid).copy(b, 48, 0, 16);
  return b;
}

function decode(b, o = 0) {
  return {
    start: b.readDoubleLE(o), src: b.readDoubleLE(o + 8), at: b.readDoubleLE(o + 16), file: b.readUInt32LE(o + 24), len: b.readUInt32LE(o + 28),
    no: b.readUInt32LE(o + 32), turn: b.readUInt32LE(o + 36), words: b.readUInt16LE(o + 40), part: b.readUInt16LE(o + 42), kind: b[o + 44],
    uuid: uuidText(b.subarray(o + 48, o + 64)),
  };
}

function uuidText(b) {
  if (b.every((x) => x === 0)) return '';
  const h = Buffer.from(b).toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

class Units {
  constructor(file) {
    this.file = file;
    this.n = 0;
    this.saved = 0;
    this.cap = 0;
    this.pending = [];
    this.fd = null;
    this.grow(4096);
    this.rowOf = new Int32Array(4096).fill(-1);
  }

  grow(cap) {
    const cols = { fileNo: Uint32Array, words: Uint16Array, kind: Uint8Array, atSec: Uint32Array, no: Uint32Array };
    for (const [name, T] of Object.entries(cols)) {
      const a = new T(cap);
      if (this[name]) a.set(this[name].subarray(0, this.n));
      this[name] = a;
    }
    this.cap = cap;
  }

  mapNo(no, row) {
    if (no >= this.rowOf.length) {
      const a = new Int32Array(Math.max(no + 1, this.rowOf.length * 2)).fill(-1);
      a.set(this.rowOf);
      this.rowOf = a;
    }
    this.rowOf[no] = row;
  }

  /* The row of unit number no, -1 when it has none (a live unit, or a number never given). */
  row(no) {
    return no < this.rowOf.length ? this.rowOf[no] : -1;
  }

  setCols(i, r) {
    this.fileNo[i] = r.file;
    this.words[i] = Math.min(65535, r.words || 0);
    this.kind[i] = r.kind;
    this.atSec[i] = Math.max(0, Math.min(0xffffffff, Math.floor((r.at || 0) / 1000)));
    this.no[i] = r.no;
    this.mapNo(r.no, i);
  }

  push(r) {
    if (this.n === this.cap) this.grow(Math.ceil(this.cap * 1.25) + 4096);
    const i = this.n++;
    this.setCols(i, r);
    this.pending.push(encode(r));
    return i;
  }

  /* All of row i. */
  record(i) {
    if (i >= this.saved) return decode(this.pending[i - this.saved]);
    if (this.fd == null) this.fd = fs.openSync(this.file, 'r');
    const b = Buffer.alloc(REC);
    fs.readSync(this.fd, b, 0, REC, i * REC);
    return decode(b);
  }

  /* Rows [a, b), read at once. */
  records(a, b) {
    const out = [];
    if (a < this.saved) {
      const e = Math.min(b, this.saved);
      if (this.fd == null) this.fd = fs.openSync(this.file, 'r');
      const buf = Buffer.allocUnsafe((e - a) * REC);
      fs.readSync(this.fd, buf, 0, buf.length, a * REC);
      for (let i = 0; i < e - a; i++) out.push(decode(buf, i * REC));
    }
    for (let i = Math.max(a, this.saved); i < b; i++) out.push(decode(this.pending[i - this.saved]));
    return out;
  }

  /* Rows [a, b) as they are on disk (REC bytes each), for reading a few fields of many rows. */
  raw(a, b) {
    const out = Buffer.allocUnsafe((b - a) * REC);
    if (a < this.saved) {
      const e = Math.min(b, this.saved);
      if (this.fd == null) this.fd = fs.openSync(this.file, 'r');
      fs.readSync(this.fd, out, 0, (e - a) * REC, a * REC);
    }
    for (let i = Math.max(a, this.saved); i < b; i++) this.pending[i - this.saved].copy(out, (i - a) * REC);
    return out;
  }

  /* Appends the rows added since the last save to units.bin. */
  save() {
    if (!this.pending.length) return;
    const fd = fs.openSync(this.file, 'a');
    try {
      fs.writeSync(fd, Buffer.concat(this.pending));
    } finally {
      fs.closeSync(fd);
    }
    this.pending = [];
    this.saved = this.n;
  }

  close() {
    if (this.fd != null) fs.closeSync(this.fd);
    this.fd = null;
  }

  /* Reads the first count rows of file (rows written after the last saved meta are dropped, as the pack's lines are). */
  static load(file, count) {
    let st;
    try {
      st = fs.statSync(file);
    } catch (e) {
      if (e.code === 'ENOENT') return null;
      throw e;
    }
    if (st.size < count * REC) return null;
    if (st.size > count * REC) fs.truncateSync(file, count * REC);
    const u = new Units(file);
    u.grow(Math.max(4096, count));
    const fd = fs.openSync(file, 'r');
    try {
      const per = 65536;
      const buf = Buffer.allocUnsafe(per * REC);
      for (let i = 0; i < count; i += per) {
        const k = Math.min(per, count - i);
        fs.readSync(fd, buf, 0, k * REC, i * REC);
        for (let j = 0; j < k; j++) {
          const o = j * REC;
          u.setCols(i + j, { file: buf.readUInt32LE(o + 24), words: buf.readUInt16LE(o + 40), kind: buf[o + 44], at: buf.readDoubleLE(o + 16), no: buf.readUInt32LE(o + 32) });
        }
      }
    } finally {
      fs.closeSync(fd);
    }
    u.n = count;
    u.saved = count;
    return u;
  }
}

/* A new table written straight to file (a compaction): add() rows in their new order, then done(). */
class UnitsWriter {
  constructor(file) {
    this.u = new Units(file);
    this.fd = fs.openSync(file, 'w');
    this.buf = [];
  }

  add(r) {
    const i = this.u.n;
    if (this.u.n === this.u.cap) this.u.grow(Math.ceil(this.u.cap * 1.25) + 4096);
    this.u.n += 1;
    this.u.setCols(i, r);
    this.buf.push(encode(r));
    if (this.buf.length >= 65536) this.flush();
    return i;
  }

  flush() {
    if (this.buf.length) fs.writeSync(this.fd, Buffer.concat(this.buf));
    this.buf = [];
  }

  done() {
    this.flush();
    fs.closeSync(this.fd);
    this.u.saved = this.u.n;
    return this.u;
  }
}

/* A message's text bytes [from, to) in b cut into pieces of at most max bytes, at a space where one falls in the
   last 40% of a piece, else before a UTF-8 character. The space a cut is made at belongs to neither piece. */
function pieces(b, from, to, max = MAX_UNIT) {
  const out = [];
  let s = from;
  while (to - s > max) {
    let e = s + max;
    const sp = b.lastIndexOf(0x20, e);
    if (sp > s + max * 0.6) {
      e = sp;
    } else {
      while (e > s + 1 && (b[e] & 0xc0) === 0x80) e--;
    }
    out.push([s, e]);
    s = b[e] === 0x20 ? e + 1 : e;
  }
  if (to > s) out.push([s, to]);
  return out;
}

function wordsIn(b, s, e) {
  let n = 1;
  for (let i = s; i < e; i++) if (b[i] === 0x20) n++;
  return n;
}

const UUID_HEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const uuidBytes = (s) => (typeof s === 'string' && UUID_HEX.test(s) ? Buffer.from(s.replace(/-/g, ''), 'hex') : null);

module.exports = { Units, UnitsWriter, pieces, wordsIn, uuidBytes, REC };
