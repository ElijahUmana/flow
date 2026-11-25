'use strict';
// The search index of everything Flow can take the owner to (⌘K, B4; Ask). sessions.js runs this file in a worker
// thread so main never blocks.
//
// Transcripts. It copies what was said (your prompts, the assistant's replies, compaction summaries, titles) out of
// Claude Code's ~/.claude/projects/*/<uuid>.jsonl and Codex's ~/.codex/sessions/**/rollout-*.jsonl into a pack in
// userData, one line per message, keyed by each transcript's inode, size and mtime, so a transcript is read once and
// then only its new lines. ~/.claude and ~/.codex are only ever read. pack.txt holds the messages as written, pack.lc
// the same bytes with A-Z lowered (so offsets match), meta.runs the stretches of the pack that belong to one
// transcript, and pack.trp which of the pack's 64 KB blocks hold each three-byte sequence (32768 hashes of them), in
// pages of 256 blocks: for each hash, 32 bytes of bits, so a word's blocks are read in a few small reads. ⌘K's search
// reads only the blocks that hold every three bytes of a word, finds it with Buffer.indexOf and, after a few hits in a
// transcript's stretch, jumps to its end. units.bin (search/units.js) says, for every piece of every message, the
// transcript line it came from (byte offset, uuid, time, which of your prompts it follows), so Ask can open the exact
// turn. Transcripts are watched, and a new turn is searchable a few milliseconds after Claude writes it.
//
// The rest (search/live.js): Flow's workspaces, windows, notes, pages (and their text once loaded), files Flow opened,
// the scrollback of open terminals, and the digests s-digest writes of each conversation's segments.
//
// query() ranks units by words (BM25 over the pack and the rest) and, when s-embed's vector store
// (search/vectors.js) is in the build, by vectors too, fused.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { parentPort, workerData, threadId } = require('worker_threads');
const { Units, UnitsWriter, pieces, wordsIn, uuidBytes, REC } = require('./search/units');
const { Postings, stem, STOP: WORD_STOP } = require('./search/postings');
const { Live, excerpt } = require('./search/live');
const { lines, MAX_TEXT } = require('./search/transcript');

const V = 4;
const CHUNK = 16 * 1024 * 1024;
// Addendum C: each sentence of a prompt of yours (P) and of the assistant's final message of a turn (W) is a unit of
// its own, pointing into its message's bytes in the pack (no copy of the text), for the answer built of sentences.
const PROMPT_SENTENCE = 0x50;
const FINAL_SENTENCE = 0x57;
const isSentence = (k) => k === PROMPT_SENTENCE || k === FINAL_SENTENCE;
const SENTENCE_MAX = 400;

/* The sentences of a message's text (whitespace already collapsed) as [from, to) character ranges: cut where a line
   ended (breaks; also a written \\n, from text that was JSON in JSON), after . ! or ? where the next word starts like
   a sentence, and before a list's dash, star or number; longer than SENTENCE_MAX, at a comma or a space; code between
   ``` fences is no sentence, nor is anything of fewer than three words. */
function sentencesOf(text, breaks) {
  const fenced = [];
  for (let i = text.indexOf('```'); i >= 0;) {
    const j = text.indexOf('```', i + 3);
    fenced.push([i, j < 0 ? text.length : j + 3]);
    i = j < 0 ? -1 : text.indexOf('```', j + 3);
  }
  const cuts = [0];
  const re = /[.!?]+["')\]]*\s+(?=[A-Z0-9"'(\[`*#>_-])|\s(?=(?:[-*•]|\d{1,2}[.)])\s)/g;
  for (const m of text.matchAll(re)) cuts.push(m.index + m[0].length);
  for (const b of breaks || []) cuts.push(b);
  for (const m of text.matchAll(/\\n/g)) cuts.push(m.index, m.index + 2);
  for (const [x, y] of fenced) cuts.push(x, y);
  cuts.push(text.length);
  cuts.sort((x, y) => x - y);
  const out = [];
  for (let c = 0; c + 1 < cuts.length; c++) {
    let a = cuts[c];
    const b = cuts[c + 1];
    while (a < b) {
      let e = b;
      if (e - a > SENTENCE_MAX) {
        const cut = Math.max(text.lastIndexOf(', ', a + SENTENCE_MAX), text.lastIndexOf('; ', a + SENTENCE_MAX));
        e = cut > a + SENTENCE_MAX / 2 ? cut + 1 : text.lastIndexOf(' ', a + SENTENCE_MAX) > a ? text.lastIndexOf(' ', a + SENTENCE_MAX) : a + SENTENCE_MAX;
      }
      let s = a;
      while (s < e && /\s/.test(text[s])) s++;
      let t = e;
      while (t > s && /\s/.test(text[t - 1])) t--;
      if (t > s && !fenced.some(([x, y]) => s < y && t > x) && text.slice(s, t).split(' ').length >= 3) out.push([s, t]);
      a = e;
    }
  }
  return out;
}

// a digest is one unit (its prompt, outcome, facts and time are matched together): up to 4000 characters
const MAX_DIGEST = 16384;
const DIGEST_CHARS = 4000;
const PER_RUN = 8;
const BLOCK = 64 * 1024;
const HASHES = 32768;
const PAGE_BLOCKS = 256;
const ROW = PAGE_BLOCKS / 8;
const PAGE = HASHES * ROW;
const SAVE_EVERY = 2000;
const REFRESH_AFTER = 3000;
const REFRESH_BUDGET = 500;
const KEEP_MS = Number(workerData.keepMs) || 60000;
// Unit numbers are taken from blocks this big, each written down before its first number is given, so a number is
// never given twice, also after a crash.
const NUMBERS = 10000;
// The first build reads every transcript once (tens of GB on the Mac): it runs at a quarter of one core and at most
// 64 MB/s of reads, so the Mac stays quiet. Later updates read only new lines and run at full speed.
const GENTLE_SHARE = 0.25;
const GENTLE_RATE = 64 * 1024 * 1024;
const UUID_FILE = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i;
const CODEX_FILE = /^rollout-.*?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i;
const KIND = { u: 'you', a: 'claude', s: 'summary', t: 'title' };
const ROLE = { u: 'user', a: 'assistant', s: 'summary', t: 'title' };
const WEIGHT = { t: 5, u: 4, h: 4, s: 3, a: 2, f: 2 };

const root = workerData.root;
const codexRoot = workerData.codexRoot || '';
const stateFile = workerData.stateFile || '';
// the machine whose transcripts root and codexRoot are, named in results when the index serves another (ASK.md
// Addendum D: the index on the VM, Flow on the Mac); '' when it is the machine Flow runs on
const HOST = workerData.host || '';
// more Claude folders (projects/<folder>/<uuid>.jsonl), each the copy of another machine's (its host): read and watched
// like root, their conversations named with that host in results
const ROOTS = (Array.isArray(workerData.roots) ? workerData.roots : []).filter((r) => r && (typeof r.dir === 'string' || typeof r.codex === 'string'))
  .map((r) => ({ dir: r.dir || '', codex: r.codex || '', host: String(r.host || '') }));
// workerData.vectors false: no vector store; workerData.live false: no workspaces, notes, pages, files or terminals (a
// worker that only answers ⌘K's word search, while Ask's index runs on another machine)
const LIVE = workerData.live !== false;
// workerData.ask false: ⌘K's session search alone (the pack and its block sets), no unit table, word index or sentences
// (Flow on the Mac while Ask's index runs on the VM: nothing of Ask in the Mac's memory)
const ASK = workerData.ask !== false;
let tmux = workerData.tmux || null;
const dir = workerData.cacheDir;
const PACK = path.join(dir, 'pack.txt');
const LC = path.join(dir, 'pack.lc');
const TRIS = path.join(dir, 'pack.trp');
const META = path.join(dir, 'meta.json');
const UNITS = path.join(dir, 'units.bin');
const NUMS = path.join(dir, 'numbers.json');
const WORDS = path.join(dir, 'words');
const TMP = `.${process.pid}-${threadId}.tmp`;   // this thread's own temp names

let meta = null;
const status = { sessions: 0, pending: 0, built: false };
const byNo = new Map();
let packFd = null;
let lcFd = null;
let readFd = null;
let units = null;
let postings = null;
let live = null;
let reserved = 0;
let triFd = null;
let page = null;   // the page of blocks being written: { no, buf, dirty }
let refreshing = null;
let lastRefresh = 0;
// A search inside REFRESH_AFTER of the last refresh answers from what that refresh saw; changes since then (a session
// that just ended) come in with one more refresh, and until it has run the answer says updating, so ⌘K asks again.
let lastStart = 0;
let lastAnswer = 0;
let trailing = null;
let compacting = null;
let searches = 0;
let savedAt = 0;
const hist = { file: '', ino: 0, offset: 0, map: new Map() };

const threadCpu = () => {
  const u = typeof process.threadCpuUsage === 'function' ? process.threadCpuUsage() : process.cpuUsage();
  return (u.user + u.system) / 1000;
};
const pacing = { cpu: 0, wall: 0, bytes: 0 };
async function pace(bytes, gentle) {
  if (!gentle) return;
  pacing.bytes += bytes;
  const wall = Date.now() - pacing.wall;
  const wait = Math.max((threadCpu() - pacing.cpu) / GENTLE_SHARE - wall, (pacing.bytes / GENTLE_RATE) * 1000 - wall, 0);
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  pacing.cpu = threadCpu();
  pacing.wall = Date.now();
  pacing.bytes = 0;
}

/* Changes to the index: one at a time for each transcript (its reads in order), any number of transcripts at once (each
   append is whole), so the conversation being written never waits behind the paced first read of another; a
   compaction alone, once the others are done. A search never waits on any of them. */
const chains = new Map();   // transcript (or digests key) -> its last change
let active = 0;
let alone = null;
async function locked(key, fn) {
  while (alone) await alone;
  active += 1;
  const run = (chains.get(key) || Promise.resolve()).then(fn);
  const tail = run.catch(() => {});
  chains.set(key, tail);
  try {
    return await run;
  } finally {
    active -= 1;
    if (chains.get(key) === tail) chains.delete(key);
  }
}
async function lockedAlone(fn) {
  while (alone) await alone;
  let done;
  alone = new Promise((r) => {
    done = r;
  });
  try {
    while (active > 0) await new Promise((r) => setTimeout(r, 10));
    return await fn();
  } finally {
    alone = null;
    done();
  }
}

const fresh = () => ({ v: V, root, codexRoot, gen: crypto.randomBytes(9).toString('base64url'), packBytes: 0, deadBytes: 0, nextNo: 1, nextUnit: 1, units: 0, words: 0, files: {}, runs: [], blocks: [], segs: [], deadNos: [] });
// units gone one by one (a digest replaced) while their transcript stays: until the next compaction
let deadNos = new Set();
const tick = () => new Promise((r) => setImmediate(r));
const lower = (s) => s.replace(/[A-Z]+/g, (m) => m.toLowerCase());
const sizeOf = (file) => {
  try {
    return fs.statSync(file).size;
  } catch (e) {
    if (e.code === 'ENOENT') return -1;
    throw e;
  }
};

/* A new unit number. */
function nextUnit() {
  if (meta.nextUnit >= reserved) {
    reserved = meta.nextUnit + NUMBERS;
    fs.writeFileSync(NUMS + TMP, JSON.stringify({ gen: meta.gen, next: reserved }));
    fs.renameSync(NUMS + TMP, NUMS);
  }
  return meta.nextUnit++;
}

// ---------- three-byte block sets ----------

const hash3 = (a, b, c) => Math.imul((a << 16) | (b << 8) | c, -1640531535) >>> 17;

/* The page that holds block b, read from pack.trp (zeros past its end); the page open before it is written first. */
function pageOf(b) {
  const no = Math.floor(b / PAGE_BLOCKS);
  if (page && page.no === no) return page;
  writePage();
  const buf = Buffer.alloc(PAGE);
  if (sizeOf(TRIS) >= (no + 1) * PAGE) fs.readSync(triFd, buf, 0, PAGE, no * PAGE);
  page = { no, buf, dirty: false };
  return page;
}

function writePage() {
  if (!page || !page.dirty) return;
  fs.writeSync(triFd, page.buf, 0, PAGE, page.no * PAGE);
  page.dirty = false;
}

/* Adds the complete lines in lc (which start at pack offset at) to the block sets, opening a new block when the
   current one would pass BLOCK. Blocks always start at a line, so no match is ever split between two. */
function addBlocks(lc, at) {
  const blocks = meta.blocks;
  let s = 0;
  while (s < lc.length) {
    let e = lc.indexOf(10, s);
    if (e < 0) e = lc.length - 1;
    const start = at + s;
    if (!blocks.length || (start > blocks[blocks.length - 1] && start + (e + 1 - s) - blocks[blocks.length - 1] > BLOCK)) blocks.push(start);
    const b = blocks.length - 1;
    const pg = pageOf(b);
    const j = b % PAGE_BLOCKS;
    const byte = j >> 3;
    const bit = 1 << (j & 7);
    for (let i = s; i + 2 < e; i++) pg.buf[hash3(lc[i], lc[i + 1], lc[i + 2]) * ROW + byte] |= bit;
    pg.dirty = true;
    s = e + 1;
  }
}

function rebuildBlocks() {
  meta.blocks = [];
  page = null;
  fs.ftruncateSync(triFd, 0);
  const fd = fs.openSync(LC, 'r');
  try {
    const buf = Buffer.allocUnsafe(CHUNK);
    let at = 0;
    while (at < meta.packBytes) {
      const n = fs.readSync(fd, buf, 0, Math.min(CHUNK, meta.packBytes - at), at);
      if (!n) break;
      let last = buf.lastIndexOf(10, n - 1);
      if (last < 0) last = n - 1;
      addBlocks(buf.subarray(0, last + 1), at);
      at += last + 1;
    }
  } finally {
    fs.closeSync(fd);
  }
  writePage();
}

const saveBlocks = writePage;

function load() {
  fs.mkdirSync(dir, { recursive: true });
  let m = null;
  try {
    m = JSON.parse(fs.readFileSync(META, 'utf8'));
  } catch (e) {
    if (e.code !== 'ENOENT') console.warn(`[flow] session index: starting over, ${META} was unreadable: ${e.message}`);
  }
  let u = null;
  if (m && m.v === V && m.root === root && (m.codexRoot || '') === codexRoot && sizeOf(PACK) >= m.packBytes && sizeOf(LC) >= m.packBytes) u = Units.load(UNITS, m.units);
  let p = u ? new Postings(WORDS, m.segs, alive) : null;
  if (p && p.broken) {
    console.warn(`[flow] session index: starting over, a word index segment in ${WORDS} is missing`);
    p.close();
    p = null;
    u = null;
  }
  if (!u) {
    m = fresh();
    u = new Units(UNITS);
    fs.writeFileSync(PACK, '');
    fs.writeFileSync(LC, '');
    fs.writeFileSync(UNITS, '');
    fs.rmSync(WORDS, { recursive: true, force: true });
    p = new Postings(WORDS, [], alive);
  } else {
    // Lines appended after the last save are dropped; their transcripts are read again from the saved offsets.
    fs.truncateSync(PACK, m.packBytes);
    fs.truncateSync(LC, m.packBytes);
  }
  meta = m;
  units = u;
  postings = p;
  try {
    const n = JSON.parse(fs.readFileSync(NUMS, 'utf8'));
    if (n && n.gen === meta.gen && n.next > meta.nextUnit) meta.nextUnit = n.next;
  } catch (e) {
    if (e.code !== 'ENOENT' && !(e instanceof SyntaxError)) throw e;
  }
  reserved = 0;
  status.built = Object.keys(meta.files).length > 0;
  // Until the first listing ends, the saved index says how many transcripts there are (not counting digests).
  status.sessions = Object.values(meta.files).filter((f) => !f.digest).length;
  status.pending = 0;
  byNo.clear();
  for (const f of Object.values(meta.files)) byNo.set(f.no, f);
  deadNos = new Set(meta.deadNos || []);
  if (triFd != null) fs.closeSync(triFd);
  triFd = fs.openSync(TRIS, fs.existsSync(TRIS) ? 'r+' : 'w+');
  page = null;
  if (sizeOf(TRIS) !== Math.ceil(meta.blocks.length / PAGE_BLOCKS) * PAGE) rebuildBlocks();
  packFd = fs.openSync(PACK, 'a');
  lcFd = fs.openSync(LC, 'a');
  readFd = fs.openSync(PACK, 'r');
  // the units after the last written word segment are taken into the word index again
  const from = postings.written;
  for (let r = 0; r < units.n; r++) if (units.no[r] > from && !isSentence(units.kind[r]) && byNo.has(units.fileNo[r]) && !deadNos.has(units.no[r])) postings.add(units.no[r], readPiece(r));
  // what only a loaded page could say is kept through a rebuild of the index, under new numbers
  live = new Live({ dir, gen: meta.gen, nextNo: nextUnit, onAdded: vecAdded, onDropped: vecDropped, onIndexed: (kind, count) => announce(kind, count) });
  for (const no of live.units.keys()) if (no >= meta.nextUnit) meta.nextUnit = no + 1;
  for (const g of live.ghosts.values()) for (const no of g.values()) if (no >= meta.nextUnit) meta.nextUnit = no + 1;
}

function save(force) {
  const now = Date.now();
  if (!force && now - savedAt < SAVE_EVERY) return;
  savedAt = now;
  saveBlocks();
  units.save();
  if (postings.flush(force && postings.deltaUnits >= 512)) meta.segs = postings.meta;
  meta.units = units.n;
  meta.deadNos = [...deadNos];
  const tmp = META + TMP;
  fs.writeFileSync(tmp, JSON.stringify(meta));
  fs.renameSync(tmp, META);
  postings.sweep();
  live.save(force);
}

/* A transcript that is gone or was rewritten: its stretches of the pack and its units are dead from now on (and its
   digests, which point into it). */
function drop(file) {
  const f = meta.files[file];
  if (!f) return;
  const nos = rowsOf(f.no).map((r) => units.no[r]);
  meta.deadBytes += f.bytes;
  byNo.delete(f.no);
  delete meta.files[file];
  ids = null;
  if (f.digest) digestRowsOf.delete(f.id);
  if (nos.length) vecDropped(nos);
  if (!f.digest && !fileById(f.id) && meta.files[digestKey(f.id)]) drop(digestKey(f.id));
}

/* The unit rows of one transcript, in order: each run of the pack says the row its units start at. */
function rowsOf(no) {
  const runs = meta.runs;
  const out = [];
  for (let i = 0; i < runs.length; i++) {
    if (runs[i][1] !== no) continue;
    const e = i + 1 < runs.length ? runs[i + 1][2] : units.n;
    for (let r = runs[i][2]; r < e; r++) out.push(r);
  }
  return out;
}

/* Writes the messages to the pack and their pieces to the unit table; the new unit numbers. */
function append(out, f) {
  if (!out.length) return [];
  const strs = out.map((x) => `${x.kind}\t${x.text}\n`);
  const text = strs.join('');
  const orig = Buffer.from(text);
  const lc = Buffer.from(lower(text));
  if (lc.length !== orig.length) throw new Error('session index: lowering changed the byte length');
  fs.writeSync(packFd, orig);
  fs.writeSync(lcFd, lc);
  addBlocks(lc, meta.packBytes);
  const last = meta.runs[meta.runs.length - 1];
  if (!last || last[1] !== f.no) meta.runs.push([meta.packBytes, f.no, units.n]);
  const nos = [];
  let at = 0;
  // the assistant's last text of each turn in this batch: its final message so far (Addendum C's sentences)
  const finals = new Set();
  const lastOf = new Map();
  out.forEach((x, i) => {
    if (x.kind === 'a') lastOf.set(x.turn, i);
  });
  for (const i of lastOf.values()) finals.add(i);
  out.forEach((x, i) => {
    const len = Buffer.byteLength(strs[i]);
    if (!ASK) {
      at += len;
      return;
    }
    const uuid = uuidBytes(x.uuid);
    let part = 0;
    for (const [s, e] of pieces(orig, at + 2, at + len - 1, x.kind === 'd' ? MAX_DIGEST : undefined)) {
      const no = nextUnit();
      const words = wordsIn(orig, s, e);
      units.push({ start: meta.packBytes + s, len: e - s, src: x.src, at: x.at, file: f.no, no, turn: x.turn, words, part: part++, kind: x.kind.charCodeAt(0), uuid });
      postings.add(no, orig.toString('utf8', s, e));
      meta.words += words;
      meta.pieces = (meta.pieces || 0) + 1;
      nos.push(no);
    }
    // the owner's own words: a prompt, not a notice or a teammate's message
    const said = x.kind === 'u' && !x.notice && !x.mate;
    if (said || (x.kind === 'a' && finals.has(i))) {
      if (x.kind === 'a') {
        // a newer text of the same turn: the one before was not its final message after all
        if (f.fin && f.fin.turn === x.turn && f.fin.nos.length) {
          for (const no of f.fin.nos) deadNos.add(no);
          vecDropped(f.fin.nos);
        }
        f.fin = { turn: x.turn, nos: [] };
      }
      let k = 0;
      let byte = at + 2;
      let char = 0;
      for (const [from, to] of sentencesOf(x.text, x.breaks)) {
        byte += Buffer.byteLength(x.text.slice(char, from));
        const len2 = Buffer.byteLength(x.text.slice(from, to));
        char = from;
        const no = nextUnit();
        units.push({ start: meta.packBytes + byte, len: len2, src: x.src, at: x.at, file: f.no, no, turn: x.turn, words: wordsIn(orig, byte, byte + len2), part: k++,
          kind: said ? PROMPT_SENTENCE : FINAL_SENTENCE, uuid });
        meta.sentences = (meta.sentences || 0) + 1;
        if (x.kind === 'a') f.fin.nos.push(no);
        nos.push(no);
      }
    }
    at += len;
  });
  meta.packBytes += orig.length;
  f.bytes += orig.length;
  return nos;
}

async function indexFile({ id, file, st, codex, host }, gentle) {
  let f = meta.files[file];
  if (!f || f.ino !== st.ino || st.size < f.offset) {
    if (f) drop(file);
    f = { no: meta.nextNo++, id, ino: st.ino, size: 0, mtimeMs: 0, offset: 0, bytes: 0, cwd: '', turns: 0, ...(codex ? { codex: 1 } : {}), ...(host ? { host } : {}) };
    meta.files[file] = f;
    byNo.set(f.no, f);
    ids = null;
  }
  const nos = [];
  const fh = await fs.promises.open(file, 'r');
  try {
    const buf = gentle && st.size - f.offset > 1024 * 1024 ? bigBuffer() : Buffer.allocUnsafe(Math.min(CHUNK, Math.max(64 * 1024, st.size - f.offset)));
    let readAt = f.offset;
    let carry = null;
    const bad = { n: 0 };
    while (readAt < st.size) {
      const { bytesRead } = await fh.read(buf, 0, Math.min(buf.length, st.size - readAt), readAt);
      if (!bytesRead) break;
      const data = carry ? Buffer.concat([carry, buf.subarray(0, bytesRead)]) : buf.subarray(0, bytesRead);
      const start = readAt - (carry ? carry.length : 0);
      readAt += bytesRead;
      const end = data.lastIndexOf(10);
      if (end < 0) {
        carry = Buffer.from(data);
        continue;
      }
      const out = [];
      lines(data, end, f, out, bad, start);
      const added = append(out, f);
      // the vector store hears of a unit the moment words can find it, told whether it is new or an old line read now
      // (a first read, a copy of another machine's history): new ones are embedded at once, old ones with the backlog
      if (added.length) {
        const since = Date.now() - FRESH_AGE;
        const young = [];
        const old = [];
        for (const no of added) {
          const r = units.row(no);
          const at = r >= 0 && units.atSec[r] ? units.atSec[r] * 1000 : st.mtimeMs;
          (at >= since ? young : old).push(no);
        }
        if (young.length) vecAdded(young, true);
        if (old.length) vecAdded(old, false);
      }
      for (const no of added) nos.push(no);
      f.offset = start + end + 1;
      carry = end + 1 < data.length ? Buffer.from(data.subarray(end + 1)) : null;
      await pace(bytesRead, gentle);
    }
    if (bad.n) console.warn(`[flow] session index: skipped ${bad.n} unreadable line(s) in ${file}`);
  } finally {
    await fh.close();
  }
  // A last line still being written stays unread (offset stops before it) and is read with the next change.
  f.size = st.size;
  f.mtimeMs = st.mtimeMs;
  return nos;
}

/* One 16 MB buffer for the paced reads of a refresh (one transcript at a time), let go when the refresh ends. */
let big = null;
const bigBuffer = () => big || (big = Buffer.allocUnsafe(CHUNK));

/* Reads what is new in one transcript (under the lock, from a fresh stat), tells the vector store and Flow. */
function indexOne(w, gentle) {
  return locked(w.file, async () => {
    let st;
    try {
      st = await fs.promises.stat(w.file);
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
      drop(w.file);
      return 0;
    }
    const f = meta.files[w.file];
    if (f && f.ino === st.ino && f.size === st.size && f.mtimeMs === st.mtimeMs) return 0;
    let nos;
    try {
      nos = await indexFile({ ...w, st }, gentle);
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
      drop(w.file);
      return 0;
    }
    if (nos.length) announce('turn', nos.length, { sessions: [w.id], files: [w.file] });
    return nos.length;
  });
}

async function listTranscripts() {
  const found = [];
  for (const { dir: top, host } of [{ dir: root, host: '' }, ...ROOTS.filter((r) => r.dir)]) {
    const projects = path.join(top, 'projects');
    let dirs;
    try {
      dirs = await fs.promises.readdir(projects, { withFileTypes: true });
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
      dirs = [];
    }
    await Promise.all(dirs.filter((d) => d.isDirectory()).map(async (d) => {
      let names;
      try {
        names = await fs.promises.readdir(path.join(projects, d.name));
      } catch (e) {
        if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return;   // removed while listing
        throw e;
      }
      for (const name of names) {
        const m = UUID_FILE.exec(name);
        if (m) found.push({ id: m[1].toLowerCase(), file: path.join(projects, d.name, name), ...(host ? { host } : {}) });
      }
    }));
  }
  for (const { codex: croot, host } of [{ codex: codexRoot, host: '' }, ...ROOTS.filter((r) => r.codex)]) {
    if (!croot) continue;
    for (const sub of ['sessions', 'archived_sessions']) {
      const top = path.join(croot, sub);
      let names;
      try {
        names = await fs.promises.readdir(top, { recursive: true });
      } catch (e) {
        if (e.code === 'ENOENT') continue;
        throw e;
      }
      for (const rel of names) {
        const m = CODEX_FILE.exec(path.basename(rel));
        if (m) found.push({ id: m[1].toLowerCase(), file: path.join(top, rel), codex: true, ...(host ? { host } : {}) });
      }
    }
  }
  return found;
}

async function readHistory() {
  const file = path.join(root, 'history.jsonl');
  let st;
  try {
    st = await fs.promises.stat(file);
  } catch (e) {
    if (e.code === 'ENOENT') return;
    throw e;
  }
  if (hist.file !== file || hist.ino !== st.ino || st.size < hist.offset) {
    hist.file = file;
    hist.ino = st.ino;
    hist.offset = 0;
    hist.map = new Map();
  }
  if (st.size === hist.offset) return;
  const fh = await fs.promises.open(file, 'r');
  let text = '';
  try {
    const buf = Buffer.alloc(st.size - hist.offset);
    const { bytesRead } = await fh.read(buf, 0, buf.length, hist.offset);
    const end = buf.lastIndexOf(10, bytesRead - 1);
    if (end >= 0) {
      text = buf.toString('utf8', 0, end);
      hist.offset += end + 1;
    }
  } finally {
    await fh.close();
  }
  let bad = 0;
  for (const line of text.split('\n')) {
    if (!line) continue;
    let o;
    try {
      o = JSON.parse(line);
    } catch (e) {
      bad += 1;
      continue;
    }
    if (!o || !o.sessionId || typeof o.display !== 'string') continue;
    const id = String(o.sessionId).toLowerCase();
    let h = hist.map.get(id);
    if (!h) hist.map.set(id, (h = { cwd: o.project || '', parts: [], lc: '', last: 0, title: '' }));
    const t = o.display.replace(/\s+/g, ' ').trim();
    if (t) h.parts.push(t);
    if (t && !h.title && !t.startsWith('/')) h.title = t.slice(0, 200);
    if (o.timestamp > h.last) h.last = o.timestamp;
    h.lc = '';
  }
  if (bad) console.warn(`[flow] session index: skipped ${bad} unreadable line(s) in ${file}`);
}

async function refreshNow(gentle) {
  // watched before the listing: a transcript written after it is seen by a watcher, one written before is listed
  watch();
  const [files] = await Promise.all([listTranscripts(), readHistory()]);
  const seen = new Set();
  const work = [];
  for (const w of files) {
    seen.add(w.file);
    let st;
    try {
      st = await fs.promises.stat(w.file);
    } catch (e) {
      if (e.code === 'ENOENT') continue;
      throw e;
    }
    const f = meta.files[w.file];
    if (f && f.ino === st.ino && f.size === st.size && f.mtimeMs === st.mtimeMs) continue;
    work.push({ ...w, mtimeMs: st.mtimeMs });
  }
  await Promise.all(Object.keys(meta.files).filter((file) => !seen.has(file) && !meta.files[file].digest && !meta.files[file].ingested).map((file) => locked(file, () => drop(file))));
  work.sort((a, b) => b.mtimeMs - a.mtimeMs);
  status.sessions = files.length;
  status.pending = work.length;
  const slow = (gentle || !status.built) && workerData.pace !== false;
  pacing.cpu = threadCpu();
  pacing.wall = Date.now();
  pacing.bytes = 0;
  for (const w of work) {
    await indexOne(w, slow);
    status.pending -= 1;
    save(false);
    await pace(0, slow);
    await tick();
  }
  status.built = true;
  big = null;
  save(true);
  if (lookAgain) {
    lookAgain = false;
    setImmediate(() => refresh().catch((e) => console.error(`[flow] session index: ${e.stack || e}`)));
  }
  const n = byNo.size;
  if ((meta.deadBytes > 64 * 1024 * 1024 && meta.deadBytes > meta.packBytes * 0.3) || meta.runs.length > 4 * n + 1000 || deadNos.size > 50000) await compact();
}

function refresh(gentle) {
  if (!refreshing) {
    lastStart = Date.now();
    refreshing = refreshNow(gentle).finally(() => {
      refreshing = null;
      lastRefresh = Date.now();
    });
  }
  return refreshing;
}

/* Rewrites both packs with each live transcript's stretches together and the dropped ones gone, and the unit table to
   match (unit numbers stay, so the word index and the vectors are untouched). Never while a search reads them. */
function compact() {
  return lockedAlone(async () => {
    while (searches > 0) await new Promise((r) => setTimeout(r, 50));
    compacting = (async () => {
      units.save();
      const ends = meta.runs.map((r, i) => (i + 1 < meta.runs.length ? meta.runs[i + 1][0] : meta.packBytes));
      const rowEnds = meta.runs.map((r, i) => (i + 1 < meta.runs.length ? meta.runs[i + 1][2] : units.n));
      const byFile = new Map();
      meta.runs.forEach((r, i) => {
        if (!byNo.has(r[1])) return;
        if (!byFile.has(r[1])) byFile.set(r[1], []);
        byFile.get(r[1]).push([r[0], ends[i], r[2], rowEnds[i]]);
      });
      const runs = [];
      const out = new UnitsWriter(UNITS + TMP);
      let at = 0;
      const copies = [[PACK, PACK + TMP], [LC, LC + TMP]].map(([from, to]) => ({ from: fs.openSync(from, 'r'), to: fs.openSync(to, 'w'), name: to }));
      try {
        const buf = Buffer.allocUnsafe(CHUNK);
        for (const [no, parts] of byFile) {
          const start = at;
          const firstRow = out.u.n;
          for (const [s, e, r0, r1] of parts) {
            const recs = units.records(r0, r1);
            if (byNo.get(no).digest && recs.some((rec) => deadNos.has(rec.no))) {
              // a digest replaced: its conversation's digests are copied one line each (a digest is one piece)
              for (const rec of recs) {
                if (deadNos.has(rec.no)) continue;
                const ls = rec.start - 2;
                const n = rec.len + 3;
                out.add({ ...rec, start: at + 2, uuid: uuidBytes(rec.uuid) });
                for (const c of copies) {
                  fs.readSync(c.from, buf, 0, n, ls);
                  fs.writeSync(c.to, buf, 0, n);
                }
                at += n;
              }
              continue;
            }
            // a sentence no longer its message's final one owns no bytes: only its row goes
            for (const rec of recs) if (!deadNos.has(rec.no)) out.add({ ...rec, start: rec.start - s + at, uuid: uuidBytes(rec.uuid) });
            for (let p = s; p < e; p += CHUNK) {
              const n = Math.min(CHUNK, e - p);
              for (const c of copies) {
                fs.readSync(c.from, buf, 0, n, p);
                fs.writeSync(c.to, buf, 0, n);
              }
              at += n;
            }
          }
          runs.push([start, no, firstRow]);
          await tick();
        }
      } finally {
        for (const c of copies) {
          fs.closeSync(c.from);
          fs.closeSync(c.to);
        }
      }
      const moved = out.done();
      fs.closeSync(packFd);
      fs.closeSync(lcFd);
      fs.closeSync(readFd);
      units.close();
      fs.renameSync(PACK + TMP, PACK);
      fs.renameSync(LC + TMP, LC);
      fs.renameSync(UNITS + TMP, UNITS);
      packFd = fs.openSync(PACK, 'a');
      lcFd = fs.openSync(LC, 'a');
      readFd = fs.openSync(PACK, 'r');
      meta.packBytes = at;
      meta.deadBytes = 0;
      meta.runs = runs;
      deadNos.clear();
      moved.file = UNITS;
      units = moved;
      meta.words = 0;
      meta.pieces = 0;
      meta.sentences = 0;
      for (let i = 0; i < units.n; i++) {
        if (isSentence(units.kind[i])) {
          meta.sentences += 1;
        } else {
          meta.words += units.words[i];
          meta.pieces += 1;
        }
      }
      digestRowsOf.clear();
      rebuildBlocks();
      save(true);
    })().finally(() => {
      compacting = null;
    });
    return compacting;
  });
}

// ---------- watching: a new turn is searchable a moment after Claude writes it ----------

const watching = new Map();   // folder -> fs.FSWatcher
let lookAgain = false;
const unwatchable = new Set();
const due = new Map();        // file -> { id, file, codex }
let draining = null;
let hot = null;

function watch() {
  const places = [[path.join(root, 'projects'), false, 1], ...ROOTS.filter((r) => r.dir).map((r) => [path.join(r.dir, 'projects'), false, 1, r.host])];
  for (const { codex: croot, host } of [{ codex: codexRoot, host: '' }, ...ROOTS.filter((r) => r.codex)]) {
    if (croot) places.push([path.join(croot, 'sessions'), true, 3, host], [path.join(croot, 'archived_sessions'), true, 0, host]);
  }
  for (const [top, codex, depth, host] of places) {
    if (watching.has(top) || unwatchable.has(top)) continue;
    let w;
    try {
      w = watchTree(top, depth, (rel) => seen(top, rel, codex, host), () => {
        // the folders are watched one batch at a time: what was written in one before its turn is looked for now
        if (status.built) refresh().catch((e) => console.error(`[flow] session index: ${e.stack || e}`));
        else lookAgain = true;
      });
    } catch (e) {
      if (e.code === 'ENOENT') continue;   // not there yet: the next refresh looks again
      console.warn(`[flow] session index: cannot watch ${top} (${e.message}); new turns are found by looking every second`);
      unwatchable.add(top);
      hotLook();
      continue;
    }
    watching.set(top, w);
  }
}

/* Calls onFile(path under top) for each change to a file at most depth folders down. macOS watches the whole tree with
   one FSEvents stream; on Linux each folder down to depth gets an inotify watch of its own (Node's recursive watch
   would walk every folder below, a project's subagents and tool output included, before the first answer), and a
   folder made later gets one when it appears. */
function watchTree(top, depth, onFile, onReady) {
  let close = () => {};
  const fail = (e) => {
    console.warn(`[flow] session index: stopped watching ${top} (${e.message}); new turns are found by looking every second`);
    close();
    watching.delete(top);
    unwatchable.add(top);
    hotLook();
  };
  if (process.platform === 'darwin' || process.platform === 'win32') {
    const w = fs.watch(top, { recursive: true }, (_ev, name) => {
      if (name) onFile(String(name));
    });
    w.on('error', fail);
    close = () => w.close();
    return { close };
  }
  const all = new Map();
  close = () => {
    queue.length = 0;
    for (const w of all.values()) w.close();
    all.clear();
  };
  const add = (dir, d) => {
    if (all.has(dir)) return;
    let w;
    try {
      w = fs.watch(dir, (ev, name) => {
        if (!name) return;
        const p = path.join(dir, String(name));
        if (d < depth && ev === 'rename') {
          fs.stat(p, (err, st) => {
            if (!err && st.isDirectory()) add(p, d + 1);
          });
        }
        onFile(path.relative(top, p));
      });
    } catch (e) {
      if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return;
      throw e;
    }
    w.on('error', (e) => {
      if (e.code === 'ENOENT') {
        all.delete(dir);
        w.close();
      } else fail(e);
    });
    all.set(dir, w);
    if (d < depth) for (const de of fs.readdirSync(dir, { withFileTypes: true })) if (de.isDirectory()) queue.push([path.join(dir, de.name), d + 1]);
  };
  // thousands of project folders are watched 100 at a time, between other work (a search arriving meanwhile is not held)
  const queue = [];
  const pump = () => {
    try {
      for (let n = 0; queue.length && n < 100; n++) add(...queue.shift());
    } catch (e) {
      fail(e);
      return;
    }
    if (queue.length) setImmediate(pump);
    else if (onReady) onReady();
  };
  add(top, 0);
  setImmediate(pump);
  return { close };
}

/* A change the watcher saw: a transcript's new lines are read at once. */
function seen(top, rel, codex, host) {
  const base = path.basename(rel);
  const m = codex ? CODEX_FILE.exec(base) : UUID_FILE.exec(base);
  if (!m) return;
  // Claude Code's own transcripts are one folder down; deeper ones (subagents) are not conversations of their own
  if (!codex && rel.split(path.sep).length !== 2) return;
  const file = path.join(top, rel);
  due.set(file, { id: m[1].toLowerCase(), file, codex: codex || undefined, host: host || undefined });
  if (!draining) draining = drain();
}

async function drain() {
  try {
    while (due.size) {
      const batch = [...due.values()];
      due.clear();
      for (const w of batch) await indexOne(w, false);
      save(false);
    }
  } catch (e) {
    console.error(`[flow] session index: ${e.stack || e}`);
  } finally {
    draining = null;
  }
}

/* Without a watcher: transcripts changed in the last ten minutes are looked at every second. */
function hotLook() {
  if (hot) return;
  hot = setInterval(() => {
    const now = Date.now();
    for (const [file, f] of Object.entries(meta.files)) {
      if (now - f.mtimeMs < 600000 && !f.digest && !f.ingested) due.set(file, { id: f.id, file, codex: f.codex ? true : undefined, host: f.host || undefined });
    }
    if (due.size && !draining) draining = drain();
  }, 1000);
  hot.unref();
}

// ---------- digests (s-digest): what happened in each segment of a conversation ----------

/* A digest is the work of a model or of s-digest's reading: what changed is written to disk within 100 ms, where a
   transcript's lines (read again from their file after a crash) wait for the next save. */
let soon = null;
function saveSoon() {
  if (soon) return;
  soon = setTimeout(() => {
    soon = null;
    save(true);
  }, 100);
}

/* A conversation's digests are a transcript of their own in the pack, digest:<session id>, one line (kind d) per
   segment, its row's src the offset of the segment's first prompt and its uuid that prompt's: searched like any
   message, kept on disk, gone with the conversation. */
const digestKey = (sid) => `digest:${sid}`;
const digestRowsOf = new Map();   // session id -> Map(segment's first offset -> its digest's first row)
function digestRows(sid) {
  let m = digestRowsOf.get(sid);
  if (m) return m;
  m = new Map();
  const f = meta.files[digestKey(sid)];
  if (f) {
    const rows = rowsOf(f.no);
    if (rows.length) {
      const recs = units.records(rows[0], rows[rows.length - 1] + 1);
      for (const r of rows) {
        const rec = recs[r - rows[0]];
        if (units.kind[r] === 0x64 && rec.part === 0 && byNo.has(units.fileNo[r]) && !deadNos.has(units.no[r])) m.set(rec.src, r);
      }
    }
  }
  digestRowsOf.set(sid, m);
  return m;
}

/* The whole text of the message whose first piece is row r. */
function messageText(r) {
  const parts = [readPiece(r)];
  for (let q = r + 1; q < units.n && units.fileNo[q] === units.fileNo[r] && units.record(q).part > 0; q++) parts.push(readPiece(q));
  return parts.join(' ');
}

/* indexDigest({ sessionId, segment: { fromUuid, toUuid, fromOffset, toOffset, at }, text }): the same text (and
   segment end) again keeps its unit; another replaces it, its old unit dead from then on and the conversation's other
   digests untouched; '' removes it. */
function indexDigest(d) {
  const s = d && d.segment;
  if (!d || typeof d.sessionId !== 'string' || !s || typeof d.text !== 'string' || !Number.isFinite(Number(s.fromOffset))) {
    throw new Error('indexDigest needs { sessionId, segment: { fromUuid, toUuid, fromOffset, toOffset, at }, text }');
  }
  const sid = d.sessionId.toLowerCase();
  const from = Number(s.fromOffset);
  const to = Math.max(0, Math.min(0xffffffff, Number(s.toOffset) || 0));
  const text = d.text.replace(/\s+/g, ' ').trim().slice(0, DIGEST_CHARS);
  return locked(digestKey(sid), () => {
    const rows = digestRows(sid);
    const had = rows.get(from);
    if (had != null && text && units.record(had).turn === to && messageText(had) === text) return { id: `u${units.no[had]}`, added: false };
    if (had == null && !text) return { id: null, added: false };
    if (had != null) {
      const gone = [had];
      for (let q = had + 1; q < units.n && units.fileNo[q] === units.fileNo[had] && units.record(q).part > 0; q++) gone.push(q);
      for (const r of gone) {
        deadNos.add(units.no[r]);
        meta.deadBytes += units.record(r).len + 3;
      }
      rows.delete(from);
      vecDropped(gone.map((r) => units.no[r]));
    }
    saveSoon();
    if (!text) return { id: null, added: false };
    let f = meta.files[digestKey(sid)];
    if (!f) {
      f = { no: meta.nextNo++, id: sid, digest: 1, ino: 0, size: 0, mtimeMs: 0, offset: 0, bytes: 0, cwd: '', turns: 0 };
      meta.files[digestKey(sid)] = f;
      byNo.set(f.no, f);
      ids = null;
    }
    f.mtimeMs = Date.now();
    const nos = append([{ kind: 'd', text, src: from, at: Number(s.at) || 0, uuid: s.fromUuid || null, turn: to }], f);
    rows.set(from, units.row(nos[0]));
    vecAdded(nos);
    announce('digest', nos.length, { sessions: [sid] });
    return { id: `u${nos[0]}`, added: true };
  });
}

// ---------- transcripts of another machine (ASK.md Addendum D) ----------

const ITEM_KINDS = new Set(['u', 'a', 's', 't']);
/* ingest({ host, file, sessionId, codex, ino, size, mtimeMs, from, to, cwd, ctitle, atitle, first, turns, items }):
   what search/transcript.js read of [from, to) of a transcript on host (the Mac), sent here. Kept like this machine's
   transcripts, under host:file, with each item's offset in the file over there. A send must start where the last one
   stopped ({ need: offset } otherwise); from 0 starts the file over (it was replaced). */
function ingest(o) {
  if (!o || typeof o.host !== 'string' || !o.host || typeof o.file !== 'string' || !o.file || typeof o.sessionId !== 'string' || !Array.isArray(o.items)
    || !Number.isFinite(Number(o.from)) || !Number.isFinite(Number(o.to))) {
    throw new Error('ingest needs { host, file, sessionId, from, to, items }');
  }
  const key = `${o.host}:${o.file}`;
  const from = Number(o.from);
  return locked(key, () => {
    let f = meta.files[key];
    if (f && (from === 0 || (o.ino != null && f.ino !== o.ino))) {
      drop(key);
      f = null;
    }
    if (!f) {
      if (from !== 0) return { need: 0 };
      f = { no: meta.nextNo++, id: o.sessionId.toLowerCase(), host: o.host, path: o.file, ingested: 1, ino: o.ino != null ? o.ino : 0, size: 0, mtimeMs: 0, offset: 0, bytes: 0, cwd: '', turns: 0, ...(o.codex ? { codex: 1 } : {}) };
      meta.files[key] = f;
      byNo.set(f.no, f);
      ids = null;
    }
    if (from !== f.offset) return { need: f.offset };
    for (const k of ['cwd', 'ctitle', 'atitle', 'first']) if (typeof o[k] === 'string' && o[k]) f[k] = o[k].slice(0, k === 'cwd' ? 4096 : 200);
    if (Number.isInteger(o.turns)) f.turns = o.turns;
    const out = [];
    for (const x of o.items) {
      if (!x || !ITEM_KINDS.has(x.kind) || typeof x.text !== 'string' || !Number.isFinite(Number(x.src))) continue;
      const text = x.text.replace(/\s+/g, ' ').trim().slice(0, MAX_TEXT);
      const breaks = Array.isArray(x.breaks) && text === x.text ? x.breaks.filter((b) => Number.isInteger(b) && b > 0 && b < text.length) : [];
      if (text) out.push({ kind: x.kind, text, src: Number(x.src), at: Number(x.at) || 0, uuid: typeof x.uuid === 'string' ? x.uuid : null, turn: Number(x.turn) || 0,
        ...(breaks.length ? { breaks } : {}), ...(x.notice ? { notice: true } : {}), ...(x.mate ? { mate: true } : {}) });
    }
    const nos = append(out, f);
    if (nos.length) vecAdded(nos);
    f.offset = Number(o.to);
    f.size = Number(o.size) || f.offset;
    f.mtimeMs = Number(o.mtimeMs) || Date.now();
    announce('turn', nos.length, { sessions: [f.id], files: [o.file] });
    save(false);
    return { offset: f.offset, units: nos.length };
  });
}

// ---------- the vector store (s-embed's search/vectors.js) ----------

let ids = null;   // session id -> its newest transcript's { file, f }; transcript number -> its file
function index() {
  if (!ids) {
    ids = { byId: new Map(), byNo: new Map() };
    for (const [file, f] of Object.entries(meta.files)) {
      ids.byNo.set(f.no, file);
      if (f.digest) continue;
      const had = ids.byId.get(f.id);
      if (!had || had.f.mtimeMs < f.mtimeMs) ids.byId.set(f.id, { file, f });
    }
  }
  return ids;
}
const fileById = (id) => index().byId.get(String(id || '').toLowerCase()) || null;
const fileOf = (f) => f.path || index().byNo.get(f.no) || '';
/* Which machine a conversation is on, in a result: a sent one's (ingest), else this worker's own (HOST). */
const hostOf = (f) => (f.host ? { host: f.host } : HOST ? { host: HOST } : {});

function titleOf(f) {
  if (!f) return '';
  const h = hist.map.get(f.id);
  return f.ctitle || f.atitle || (h && h.title) || f.first || '';
}

function alive(no) {
  const r = units.row(no);
  if (r >= 0) return byNo.has(units.fileNo[r]) && !deadNos.has(no);
  return !!(live && live.get(no));
}

function readPiece(r, rec) {
  const x = rec || units.record(r);
  const buf = Buffer.alloc(x.len);
  const n = fs.readSync(readFd, buf, 0, buf.length, x.start);
  return buf.toString('utf8', 0, n);
}

const unitsApi = {
  get generation() {
    return meta.gen;
  },
  count: () => meta.nextUnit,
  alive,
  info(no) {
    const r = units.row(no);
    if (r >= 0) {
      const f = byNo.get(units.fileNo[r]);
      if (!f) return null;
      const k = units.kind[r];
      const kind = k === 0x64 ? 'digest' : isSentence(k) ? 'sentence' : 'turn';
      const role = k === PROMPT_SENTENCE ? 'user' : k === FINAL_SENTENCE ? 'assistant' : ROLE[String.fromCharCode(k)];
      return { kind, at: units.atSec[r] * 1000, words: units.words[r], title: titleOf(f.digest ? (fileById(f.id) || {}).f : f), ...(k === 0x64 ? {} : { role }) };
    }
    const u = live.get(no);
    return u ? { kind: u.kind, at: u.at || 0, words: u.text.split(/\s+/).length, title: u.title || '' } : null;
  },
  async texts(nos) {
    return nos.map((no) => {
      const r = units.row(no);
      if (r >= 0) return alive(no) ? readPiece(r) : '';
      const u = live.get(no);
      return u ? u.text : '';
    });
  },
};

let vec = null;
let vecNote = '';
let vecReady = false;
let vecWaiting = false;
/* Whether the vector store can answer (its model loaded): ready() may say so at once or with a promise. */
function vecUp() {
  if (!vec) return false;
  if (vecReady || typeof vec.ready !== 'function') return (vecReady = true);
  const r = vec.ready();
  if (r === true) return (vecReady = true);
  if (r && typeof r.then === 'function' && !vecWaiting) {
    vecWaiting = true;
    r.then(() => {
      if (vec) vecReady = true;
    }, (e) => {
      vectorsOff(new Error(`it did not get ready: ${(e && e.message) || e}`));
    });
  }
  return false;
}
// workerData.vectors: another store's module (tests plug in broken ones)
const VECTORS = workerData.vectors || './search/vectors';
function openVectors() {
  if (workerData.vectors === false) {
    vecNote = 'off: this worker answers by words only';
    return;
  }
  let mod;
  try {
    mod = require(VECTORS);
  } catch (e) {
    if (e.code === 'MODULE_NOT_FOUND' && e.message.includes(`'${VECTORS}'`)) {
      vecNote = 'this build has no vector store';
      return;
    }
    vecNote = `the vector store did not load: ${e.message}`;
    console.error(`[flow] search index: ${vecNote}`);
    return;
  }
  try {
    vec = mod.open({ dir: path.join(dir, 'vectors'), units: unitsApi, log: (m) => console.log(`[flow] search vectors: ${m}`) });
  } catch (e) {
    vecNote = `the vector store did not open: ${e.message}`;
    console.error(`[flow] search index: ${vecNote}`);
  }
}

/* The vector store failing later (a model file missing, its own thread dying) turns vectors off, with the reason in
   status: questions go on being answered by words. Any other uncaught error ends this worker as it would have (main
   logs it and starts another on the next question), so a fault of the index itself is never hidden. */
const STORE_FILES = /[/\\]search[/\\](?!units\.js|live\.js|postings\.js)[^/\\]+\.(?:js|mjs|cjs)\b|[/\\]node_modules[/\\]onnxruntime/;
function storeFailed(e) {
  return !!vec && STORE_FILES.test(String((e && e.stack) || ''));
}
function vectorsOff(e) {
  vecNote = `the vector store failed: ${(e && e.message) || e}`;
  console.error(`[flow] search index: ${vecNote}; answering by words. ${(e && e.stack) || ''}`);
  const v = vec;
  vec = null;
  vecReady = false;
  try {
    if (v && v.close) v.close();
  } catch (err) {
    console.error(`[flow] search vectors: close failed: ${err.message}`);
  }
}
process.on('uncaughtException', (e) => {
  if (storeFailed(e)) {
    vectorsOff(e);
    return;
  }
  console.error(`[flow] session index: ${(e && e.stack) || e}`);
  process.exit(1);
});
process.on('unhandledRejection', (e) => {
  if (storeFailed(e)) {
    vectorsOff(e);
    return;
  }
  console.error(`[flow] session index: an unhandled rejection: ${(e && e.stack) || e}`);
  process.exit(1);
});
// a line written less than this long ago is a new turn for the vector store
const FRESH_AGE = 10 * 60 * 1000;
function vecAdded(nos, fresh = true) {
  if (!vec) return;
  try {
    vec.added(nos, { fresh });
  } catch (e) {
    console.error(`[flow] search vectors: added failed: ${e.stack || e}`);
  }
}
function vecDropped(nos) {
  if (!vec) return;
  try {
    vec.dropped(nos);
  } catch (e) {
    console.error(`[flow] search vectors: dropped failed: ${e.stack || e}`);
  }
}

function announce(kind, count, more) {
  if (!count) return;
  parentPort.postMessage({ event: 'indexed', kind, count, ...(more || {}) });
}

// ---------- search ----------

/* Up to 70 characters before the match and 150 after, with … where the message goes on. */
function around(text, at, len) {
  const from = Math.max(0, at - 70);
  const to = Math.min(text.length, at + len + 150);
  return `${from > 0 ? '…' : ''}${text.slice(from, to)}${to < text.length ? '…' : ''}`;
}

async function snippet(fd, h) {
  const from = Math.max(h.textAt, h.at - 300);
  const to = Math.min(h.lineEnd, h.at + h.len + 600);
  const buf = Buffer.alloc(to - from);
  const { bytesRead } = await fd.read(buf, 0, buf.length, from);
  const m0 = h.at - from;
  const m1 = Math.min(bytesRead, m0 + h.len);
  const pre = buf.toString('utf8', 0, m0).replace(/^�+/, '');
  const post = buf.toString('utf8', m1, bytesRead).replace(/�+$/, '');
  const a = pre.length > 70 ? pre.slice(-70) : pre;
  const b = post.length > 150 ? post.slice(0, 150) : post;
  return `${a.length < pre.length || from > h.textAt ? '…' : ''}${a}${buf.toString('utf8', m0, m1)}${b}${b.length < post.length || to < h.lineEnd ? '…' : ''}`;
}

function runAt(runs, off) {
  let lo = 0;
  let hi = runs.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (runs[mid][0] <= off) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/* Buffer.indexOf searches words under 7 bytes by scanning for their first byte, which for "error" is the most
   common letter there is. Look for the rarest byte's tail instead and check the head. */
const COMMON = ' etaoinsrhldcumfpgwybvkxjqz';
function finder(needle) {
  if (needle.length >= 7) return (buf, from) => buf.indexOf(needle, from);
  let j = 0;
  for (let x = 1; x < needle.length; x++) {
    const r = COMMON.indexOf(String.fromCharCode(needle[x]));
    const best = COMMON.indexOf(String.fromCharCode(needle[j]));
    if (r < 0 ? best >= 0 : best >= 0 && r > best) j = x;
  }
  if (!j) return (buf, from) => buf.indexOf(needle, from);
  const tail = needle.subarray(j);
  return (buf, from) => {
    let p = buf.indexOf(tail, from + j);
    while (p >= 0) {
      if (buf.compare(needle, 0, j, p - j, p) === 0) return p - j;
      p = buf.indexOf(tail, p + 1);
    }
    return -1;
  };
}

/* Runs every job ({ needle, ranges, onHit }) over its stretches of pack.lc, at most PER_RUN hits in each
   transcript's stretch. The union of all stretches is read once, 16 MB at a time, and searched in place. */
async function scanMany(fd, jobs) {
  const runs = meta.runs;
  const end = meta.packBytes;
  jobs = jobs.filter((j) => j.ranges.length);
  if (!runs.length || !jobs.length) return;
  const union = [];
  for (const [s, e] of jobs.flatMap((j) => j.ranges).sort((a, b) => a[0] - b[0])) {
    const last = union[union.length - 1];
    if (last && s <= last[1]) last[1] = Math.max(last[1], e);
    else union.push([s, e]);
  }
  for (const j of jobs) {
    j.find = finder(j.needle);
    j.skipUntil = 0;
    j.ri = 0;
  }
  const buf = Buffer.allocUnsafe(CHUNK);
  let cpu = 0;
  const searchIn = (j, base, from, to) => {
    const view = buf.subarray(from, to);
    const at0 = base + from;
    let r = runAt(runs, at0);
    let run = -1;
    let counted = 0;
    let i = j.find(view, Math.max(0, j.skipUntil - at0));
    while (i >= 0) {
      const abs = at0 + i;
      while (r + 1 < runs.length && runs[r + 1][0] <= abs) r++;
      const runEnd = r + 1 < runs.length ? runs[r + 1][0] : end;
      if (r !== run) {
        run = r;
        counted = 0;
      }
      const ls = view.lastIndexOf(10, i) + 1;
      let next;
      const f = byNo.get(runs[r][1]);
      if (!f || f.codex || f.digest) {
        next = runEnd - at0;
      } else if (i < ls + 2) {
        next = ls + 2;
      } else {
        const le = view.indexOf(10, i);
        j.onHit(runs[r][1], String.fromCharCode(view[ls]), abs, at0 + ls + 2, at0 + le, j.needle.length);
        counted += 1;
        next = counted >= PER_RUN ? runEnd - at0 : le + 1;
      }
      if (next >= view.length) {
        j.skipUntil = at0 + next;
        return;
      }
      i = j.find(view, next);
    }
  };
  let ui = 0;
  while (ui < union.length) {
    const w0 = union[ui][0];
    let uj = ui;
    while (uj < union.length && union[uj][1] <= w0 + CHUNK) uj++;
    const w1 = uj > ui ? union[uj - 1][1] : w0 + CHUNK;
    const { bytesRead } = await fd.read(buf, 0, w1 - w0, w0);
    if (!bytesRead) break;
    stats.read += bytesRead;
    const c0 = process.hrtime.bigint();
    let wEnd = w1;
    if (uj === ui) {
      let last = buf.lastIndexOf(10, bytesRead - 1);
      if (last < 0) last = bytesRead - 1;
      wEnd = w0 + last + 1;
      union[ui][0] = wEnd;
    } else {
      ui = uj;
    }
    for (const j of jobs) {
      while (j.ri < j.ranges.length && j.ranges[j.ri][1] <= w0) j.ri++;
      for (let x = j.ri; x < j.ranges.length && j.ranges[x][0] < wEnd; x++) {
        const s = Math.max(j.ranges[x][0], w0);
        const e = Math.min(j.ranges[x][1], wEnd);
        if (s < e) searchIn(j, w0, s - w0, e - w0);
      }
    }
    cpu += Number(process.hrtime.bigint() - c0) / 1e6;
    await tick();
  }
  stats.cpu += cpu;
}

const stats = { read: 0, cpu: 0 };

/* The pack's stretches that belong to these sessions, merged where they touch. */
function rangesFor(ids) {
  const runs = meta.runs;
  const out = [];
  for (let i = 0; i < runs.length; i++) {
    const f = byNo.get(runs[i][1]);
    if (!f || f.codex || f.digest || !ids.has(f.id)) continue;
    const s = runs[i][0];
    const e = i + 1 < runs.length ? runs[i + 1][0] : meta.packBytes;
    if (out.length && out[out.length - 1][1] === s) out[out.length - 1][1] = e;
    else out.push([s, e]);
  }
  return out;
}

/* The blocks that hold every three-byte sequence of the needle (all blocks for a needle under three bytes): for each
   page, the needle's hashes' bits ANDed. */
function blocksWith(needle) {
  const n = meta.blocks.length;
  const hs = [];
  for (let i = 0; i + 2 < needle.length; i++) {
    const h = hash3(needle[i], needle[i + 1], needle[i + 2]);
    if (!hs.includes(h)) hs.push(h);
  }
  const out = [];
  if (!hs.length) {
    for (let b = 0; b < n; b++) out.push(b);
    return out;
  }
  const row = Buffer.alloc(ROW);
  const acc = Buffer.alloc(ROW);
  for (let p = 0; p * PAGE_BLOCKS < n; p++) {
    acc.fill(0xff);
    let any = true;
    for (const h of hs) {
      let src;
      if (page && page.no === p) {
        src = page.buf.subarray(h * ROW, h * ROW + ROW);
      } else {
        fs.readSync(triFd, row, 0, ROW, p * PAGE + h * ROW);
        src = row;
      }
      any = false;
      for (let k = 0; k < ROW; k++) {
        acc[k] &= src[k];
        if (acc[k]) any = true;
      }
      if (!any) break;
    }
    if (!any) continue;
    for (let k = 0; k < ROW; k++) {
      if (!acc[k]) continue;
      for (let j = 0; j < 8; j++) {
        const b = p * PAGE_BLOCKS + k * 8 + j;
        if (acc[k] & (1 << j) && b < n) out.push(b);
      }
    }
  }
  return out;
}

/* The parts of the ranges that lie in the given blocks. */
function within(ranges, blocks) {
  const starts = meta.blocks;
  const out = [];
  let ri = 0;
  for (const b of blocks) {
    const bs = starts[b];
    const be = b + 1 < starts.length ? starts[b + 1] : meta.packBytes;
    while (ri < ranges.length && ranges[ri][1] <= bs) ri++;
    for (let rj = ri; rj < ranges.length && ranges[rj][0] < be; rj++) {
      const s = Math.max(bs, ranges[rj][0]);
      const e = Math.min(be, ranges[rj][1]);
      if (s >= e) continue;
      if (out.length && out[out.length - 1][1] === s) out[out.length - 1][1] = e;
      else out.push([s, e]);
    }
  }
  return out;
}

/* ⌘K's search: Claude Code conversations only (Codex ones are Ask's). */
const claudeFiles = () => [...byNo.values()].filter((f) => !f.codex && !f.digest);

async function search(query, limit) {
  if (compacting) await compacting;
  searches += 1;
  try {
    const q = lower(String(query || '').replace(/\s+/g, ' ').trim());
    const terms = [...new Set(q.split(' ').filter(Boolean))];
    if (!terms.length) return { total: 0, results: [] };
    const P = terms.length;
    const needles = terms.map((t) => Buffer.from(t));
    const sessions = new Map();
    const get = (id) => {
      let s = sessions.get(id);
      if (!s) sessions.set(id, (s = { id, counts: new Array(P).fill(0), best: new Array(P).fill(''), first: new Array(P).fill(null), phrase: null, mtimeMs: 0, cwd: '' }));
      return s;
    };
    const lfd = await fs.promises.open(LC, 'r');
    let candidates;
    try {
      const hit = (k) => (no, kind, at, textAt, lineEnd, len) => {
        const s = get(byNo.get(no).id);
        if (k === P) {
          if (!s.phrase) s.phrase = { kind, at, textAt, lineEnd, len };
          return;
        }
        s.counts[k] += 1;
        if (!s.best[k] || WEIGHT[kind] > WEIGHT[s.best[k]]) s.best[k] = kind;
        if (!s.first[k] || WEIGHT[kind] > WEIGHT[s.first[k].kind]) s.first[k] = { kind, at, textAt, lineEnd, len };
      };
      const withCwd = (k, ids) => {
        for (const f of claudeFiles()) if (lower(f.cwd).includes(terms[k])) ids.add(f.id);
        return ids;
      };
      // The word in the fewest blocks picks the candidate sessions; the other words and the exact phrase are then
      // looked for together, in one pass over just those sessions' stretches.
      const blocks = needles.map(blocksWith);
      const order = needles.map((_, k) => k).sort((a, b) => blocks[a].length - blocks[b].length || needles[b].length - needles[a].length);
      const first = order[0];
      const all = [[0, meta.packBytes]];
      if (P > 1 && blocks[first].length * 2 > meta.blocks.length) {
        // Even the rarest word is in most blocks: narrowing to its sessions would read nearly everything twice.
        const phrase = Buffer.from(q);
        await scanMany(lfd, [...order.map((k) => ({ needle: needles[k], ranges: within(all, blocks[k]), onHit: hit(k) })), { needle: phrase, ranges: within(all, blocksWith(phrase)), onHit: hit(P) }]);
        candidates = withCwd(first, new Set([...sessions.keys()]));
        for (const k of order.slice(1)) {
          const has = withCwd(k, new Set());
          for (const id of candidates) {
            const x = sessions.get(id);
            if (!(x && x.counts[k]) && !has.has(id)) candidates.delete(id);
          }
        }
      } else {
        await scanMany(lfd, [{ needle: needles[first], ranges: within(all, blocks[first]), onHit: hit(first) }]);
        candidates = withCwd(first, new Set([...sessions.keys()]));
      }
      if (P > 1 && candidates.size && blocks[first].length * 2 <= meta.blocks.length) {
        const mine = rangesFor(candidates);
        const phrase = Buffer.from(q);
        const jobs = order.slice(1).map((k) => ({ needle: needles[k], ranges: within(mine, blocks[k]), onHit: hit(k) }));
        jobs.push({ needle: phrase, ranges: within(mine, blocksWith(phrase)), onHit: hit(P) });
        await scanMany(lfd, jobs);
        for (const k of order.slice(1)) {
          const has = withCwd(k, new Set());
          for (const id of candidates) {
            const x = sessions.get(id);
            if (!(x && x.counts[k]) && !has.has(id)) candidates.delete(id);
          }
        }
      }
    } finally {
      await lfd.close();
    }
    const live = new Set();
    for (const f of claudeFiles()) {
      live.add(f.id);
      if (candidates.has(f.id)) {
        const x = get(f.id);
        if (f.mtimeMs > x.mtimeMs) x.mtimeMs = f.mtimeMs;
        if (!x.cwd) x.cwd = f.cwd;
      }
    }
    for (const [id, h] of hist.map) {
      if (live.has(id)) continue;
      if (!h.lc) h.lc = lower(h.parts.join('\n'));
      const cwd = lower(h.cwd);
      if (!terms.every((t) => h.lc.includes(t) || cwd.includes(t))) continue;
      const s = get(id);
      candidates.add(id);
      s.cwd = s.cwd || h.cwd;
      s.mtimeMs = h.last;
      s.hist = h;
      terms.forEach((t, k) => {
        const c = h.lc.split(t).length - 1;
        if (c) {
          s.counts[k] += c;
          if (!s.best[k] || WEIGHT.h > WEIGHT[s.best[k]]) s.best[k] = 'h';
        }
      });
      if (P > 1 && h.lc.includes(q)) s.histPhrase = true;
    }
    const matched = [];
    for (const id of candidates) {
      const s = get(id);
      const cwd = lower(s.cwd || '');
      let ok = true;
      let score = s.phrase || s.histPhrase ? 1000 : 0;
      for (let k = 0; k < P; k++) {
        if (s.counts[k]) score += WEIGHT[s.best[k]] * (1 + Math.log2(1 + s.counts[k]));
        else if (cwd.includes(terms[k])) score += WEIGHT.f;
        else ok = false;
      }
      if (ok) {
        s.score = score;
        matched.push(s);
      }
    }
    matched.sort((a, b) => b.score - a.score || b.mtimeMs - a.mtimeMs);
    const top = matched.slice(0, limit);
    const fd = await fs.promises.open(PACK, 'r');
    try {
      for (const s of top) {
        const hits = [];
        for (const h of [s.phrase, ...s.first].filter(Boolean)) {
          if (hits.length >= 3) break;
          if (hits.some((x) => x.at <= h.at && h.at < x.at + 400)) continue;
          hits.push({ at: h.at, kind: KIND[h.kind], text: await snippet(fd, h) });
        }
        if (s.hist && hits.length < 3) {
          const text = s.hist.parts.join(' · ');
          const lc = lower(text);
          const t = P > 1 && lc.includes(q) ? q : terms.find((x) => lc.includes(x));
          if (t) hits.push({ kind: 'you', text: around(text, lc.indexOf(t), t.length) });
        }
        if (!hits.length && s.cwd) hits.push({ kind: 'folder', text: s.cwd });
        s.hits = hits.map(({ kind, text }) => ({ kind, text }));
      }
    } finally {
      await fd.close();
    }
    return {
      total: matched.length,
      results: top.map((s) => ({ id: s.id, cwd: s.cwd || '', score: Math.round(s.score * 10) / 10, hits: s.hits })),
    };
  } finally {
    searches -= 1;
  }
}

/* For a question in plain words: the sessions that share the most telling words with it, any of them, not all.
   Words in most of the pack say nothing about a session and are left out; the rarest count most. */
const STOP = new Set('the and for that this with from have was were what when where which who why how you your are not but all any can did does had has her his its our out she they them then than there these those into onto about after before again also just like some such very will would could should been being over under only more most other same where while whom whose here there one two get got make made want need thing things stuff way said say see saw use used using'.split(' '));
async function searchAny(query, limit) {
  if (compacting) await compacting;
  searches += 1;
  try {
    const words = [...new Set(lower(String(query || '')).split(/[^a-z0-9_.-]+/).filter((t) => t.length >= 3 && !STOP.has(t)))];
    const n = meta.blocks.length;
    /* Only the telling words are looked for in the pack (a word in most of it would read all of it); every word is
       looked for in what was typed (history.jsonl, small), where a common word still says something. */
    const scored = words.map((t) => ({ t, needle: Buffer.from(t), blocks: blocksWith(Buffer.from(t)) }))
      .filter((x) => x.blocks.length && x.blocks.length * 2 <= Math.max(n, 2))
      .sort((a, b) => a.blocks.length - b.blocks.length).slice(0, 8);
    const sessions = new Map();
    const get = (id) => {
      let s = sessions.get(id);
      if (!s) sessions.set(id, (s = { id, terms: new Map(), mtimeMs: 0, cwd: '' }));
      return s;
    };
    const idf = scored.map((x) => Math.log2(1 + n / x.blocks.length));
    const all = [[0, meta.packBytes]];
    const lfd = await fs.promises.open(LC, 'r');
    try {
      await scanMany(lfd, scored.map((x, k) => ({ needle: x.needle, ranges: within(all, x.blocks), onHit: (no, kind) => {
        const s = get(byNo.get(no).id);
        const w = WEIGHT[kind] || 1;
        s.terms.set(k, Math.max(s.terms.get(k) || 0, w));
      } })));
    } finally {
      await lfd.close();
    }
    const live = new Set();
    for (const f of claudeFiles()) {
      live.add(f.id);
      const s = sessions.get(f.id);
      if (s) { if (f.mtimeMs > s.mtimeMs) s.mtimeMs = f.mtimeMs; if (!s.cwd) s.cwd = f.cwd; }
    }
    const typed = new Map();
    for (const h of hist.map.values()) if (!h.lc) h.lc = lower(h.parts.join('\n'));
    /* in what was typed a word also counts by its stem ("training" in a question, "train" typed): its first five letters */
    const stems = words.map((t) => (t.length > 6 ? t.slice(0, 5) : t));
    const df = stems.map((t) => { let d = 0; for (const h of hist.map.values()) if (h.lc.includes(t)) d++; return d; });
    const hn = Math.max(hist.map.size, 1);
    for (const [id, h] of hist.map) {
      let sc = 0;
      stems.forEach((t, k) => { if (df[k] && h.lc.includes(t)) sc += Math.log2(1 + hn / df[k]); });
      if (!sc) continue;
      typed.set(id, sc);
      const s = get(id);
      s.cwd = s.cwd || h.cwd;
      if (!live.has(id)) s.mtimeMs = h.last;
    }
    const out = [...sessions.values()].map((s) => ({ id: s.id, cwd: s.cwd, mtimeMs: s.mtimeMs, matched: s.terms.size,
      score: Math.round(([...s.terms].reduce((a, [k, w]) => a + w * idf[k], 0) + WEIGHT.h * (typed.get(s.id) || 0)) * 10) / 10 }));
    out.sort((a, b) => b.score - a.score || b.mtimeMs - a.mtimeMs);
    return { total: out.length, terms: scored.map((x) => x.t), results: out.slice(0, limit) };
  } finally {
    searches -= 1;
  }
}

// ---------- Ask: units ranked by words and vectors ----------

// Words that say little about what is sought, in a question in plain words.
const ASK_STOP = new Set([...STOP, ...WORD_STOP, ...'a an i me my we us it is to of in on at or if so do be as by up no yes ok am im ive id its was did done doing does thing something anything everything somewhere one ones remember recall find show tell give look looking please thanks thank wrote write talked talk said mentioned session sessions conversation conversations chat time last ago kind sort maybe probably think thought know knew'.split(' ')]);
const K1 = 1.2;
const BM_B = 0.75;
const ROLE_WEIGHT = { t: 1.3, u: 1.15, s: 1.1, a: 1, d: 1.2 };
const COMMON_SHARE = 0.3;
const RERANK = 300;
const TOKEN = /[\p{L}\p{N}_]+/gu;

/* The words of a question as the word index has them (stems), without the little words; a word the index has (almost)
   never seen also brings the words one edit away that it has, at a lower weight (a misspelling). */
function queryTerms(text, fuzzy) {
  const out = [];
  let base = 0;
  for (const m of String(text || '').matchAll(TOKEN)) {
    const word = m[0].toLowerCase();
    if (word.length > 40 || ASK_STOP.has(word)) continue;
    const t = stem(word);
    if (ASK_STOP.has(t) || (t.length < 2 && !/\d/.test(t)) || out.some((x) => x.term === t)) continue;
    out.push({ term: t, word, weight: 1, base: base++ });
    if (base >= 12) break;
  }
  if (fuzzy !== false) {
    for (const q of out.slice()) {
      if (q.word.length < 4 || postings.df(q.term) >= 3) continue;
      for (const n of postings.near(q.word).slice(0, 3)) out.push({ term: n.word, word: n.word, weight: 0.6, base: q.base, near: q.word });
    }
  }
  return out;
}

/* Where in text the question's words are thickest: in a text of lines (a note, a file, a page, scrollback) the start
   of the first word found in the line holding most of them; else the word found that has most of them in the 150
   characters after it. -1 when none is there. */
function bestHit(text, words) {
  if (!words.length) return -1;
  const lc = text.toLowerCase();
  const at = [];
  for (const [k, w] of words.entries()) {
    for (let i = lc.indexOf(w); i >= 0; i = lc.indexOf(w, i + 1)) if (i === 0 || !/[\p{L}\p{N}_]/u.test(lc[i - 1])) at.push([i, k]);
  }
  if (!at.length) return -1;
  at.sort((a, b) => a[0] - b[0]);
  const lines = text.includes('\n');
  let best = -1;
  let most = 0;
  for (const [i] of at) {
    const end = lines ? (lc.indexOf('\n', i) < 0 ? lc.length : lc.indexOf('\n', i)) : i + 150;
    const start = lines ? lc.lastIndexOf('\n', i) + 1 : i;
    const has = new Set(at.filter(([j]) => j >= start && j < end).map(([, k]) => k)).size;
    if (has > most) {
      most = has;
      best = lines ? at.find(([j]) => j >= start)[0] : i;
    }
  }
  return best;
}

const idfOf = (df, n) => Math.log(1 + (n - df + 0.5) / (df + 0.5));

/* The pack's units (turns and digests) that hold the question's words, best first: BM25 over the word index, more for
   more of the question's words, then the exact phrase and pairs of its words found in the best RERANK. */
let scratch = null;
function packWords(qs, phrase, allow, limit) {
  const n = Math.max(1, meta.pieces || units.n);
  const avg = Math.max(1, meta.words / n);
  const bases = new Set(qs.map((q) => q.base)).size;
  // one score and one mask per row, kept between questions and cleared where a question touched them
  if (!scratch || scratch.score.length < units.n) scratch = { score: new Float32Array(Math.ceil(units.n * 1.25) + 1024), mask: new Uint16Array(Math.ceil(units.n * 1.25) + 1024) };
  const { score, mask } = scratch;
  const touched = [];
  const idf = new Map();
  let used = 0;
  for (const q of qs) {
    const df = postings.df(q.term);
    if (!df) continue;
    const w = idfOf(df, n);
    idf.set(q.term, w);
    // a word in a third of everything says nothing; read it only when it is all the question has
    if (df > n * COMMON_SHARE && n > 2000 && qs.length > 1) continue;
    used += 1;
    const qw = q.weight * w;
    const bit = 1 << q.base;
    postings.each(q.term, (no, tf) => {
      const r = units.row(no);
      if (r < 0 || !byNo.has(units.fileNo[r]) || (deadNos.size && deadNos.has(no)) || (allow && !allow(no, r))) return;
      if (!mask[r]) touched.push(r);
      score[r] += (qw * tf * (K1 + 1)) / (tf + K1 * (1 - BM_B + (BM_B * units.words[r]) / avg));
      mask[r] |= bit;
    });
  }
  stats.terms = used;
  const kindWeight = new Float32Array(256).fill(1);
  for (const [c, w] of Object.entries(ROLE_WEIGHT)) kindWeight[c.charCodeAt(0)] = w;
  const top = topK(touched, RERANK, (r) => {
    let m = mask[r];
    let c = 0;
    while (m) {
      c += m & 1;
      m >>= 1;
    }
    return score[r] * (0.5 + (0.5 * c) / Math.max(1, bases)) * kindWeight[units.kind[r]];
  });
  for (const r of touched) {
    score[r] = 0;
    mask[r] = 0;
  }
  const pairs = [];
  const words = qs.filter((q) => q.weight === 1);
  for (let i = 0; i + 1 < words.length; i++) pairs.push([`${words[i].word} ${words[i + 1].word}`, (idf.get(words[i].term) || 0) + (idf.get(words[i + 1].term) || 0)]);
  const maxIdf = Math.max(0, ...idf.values());
  if (phrase || pairs.length) {
    for (const x of top) {
      const lc = readPiece(x.r).toLowerCase();
      if (phrase && lc.includes(phrase)) x.s += 2 * maxIdf;
      for (const [pair, w] of pairs) if (lc.includes(pair)) x.s += 0.5 * w;
    }
    top.sort((x, y) => y.s - x.s);
  }
  return { list: top.slice(0, limit).map((x) => ({ no: units.no[x.r], score: x.s })), idf, n };
}

/* The k rows with the highest value, best first ([{ r, s }]), kept in a heap so a common word's thousands of rows are
   never sorted. */
function topK(rows, k, value) {
  const hr = [];
  const hs = [];
  const down = (i) => {
    for (;;) {
      const l = 2 * i + 1;
      const r = l + 1;
      let m = i;
      if (l < hs.length && hs[l] < hs[m]) m = l;
      if (r < hs.length && hs[r] < hs[m]) m = r;
      if (m === i) return;
      [hs[i], hs[m]] = [hs[m], hs[i]];
      [hr[i], hr[m]] = [hr[m], hr[i]];
      i = m;
    }
  };
  for (const r of rows) {
    const v = value(r);
    if (hs.length < k) {
      hs.push(v);
      hr.push(r);
      for (let i = hs.length - 1; i > 0;) {
        const p = (i - 1) >> 1;
        if (hs[p] <= hs[i]) break;
        [hs[i], hs[p]] = [hs[p], hs[i]];
        [hr[i], hr[p]] = [hr[p], hr[i]];
        i = p;
      }
    } else if (v > hs[0]) {
      hs[0] = v;
      hr[0] = r;
      down(0);
    }
  }
  return hr.map((r, i) => ({ r, s: hs[i] })).sort((a, b) => b.s - a.s);
}

/* The same for everything else (search/live.js), with the pack's word weights. */
function liveWords(qs, idf, n, phrase, allow, limit) {
  if (!qs.length) return [];
  const terms = qs.map((q) => q.term);
  const found = live.hits(terms, null);
  const avg = Math.max(1, meta.words / Math.max(1, meta.pieces || units.n));
  const bases = new Set(qs.map((q) => q.base)).size;
  const out = [];
  for (const h of found.values()) {
    const u = live.get(h.no);
    if (!u || (allow && !allow(h.no, -1))) continue;
    const words = u.text.split(/\s+/).length;
    let score = 0;
    let mask = 0;
    qs.forEach((q, k) => {
      const tf = h.tf[k];
      if (!tf) return;
      const w = q.weight * (idf.get(q.term) || idfOf(0, n));
      score += (w * tf * (K1 + 1)) / (tf + K1 * (1 - BM_B + (BM_B * words) / avg));
      mask |= 1 << q.base;
    });
    if (!score) continue;
    let c = 0;
    for (let m = mask; m; m >>= 1) c += m & 1;
    const lc = u.text.toLowerCase();
    let bonus = phrase && lc.includes(phrase) ? 2 * Math.max(0, ...idf.values()) : 0;
    const ws = qs.filter((q) => q.weight === 1);
    for (let i = 0; i + 1 < ws.length; i++) if (lc.includes(`${ws[i].word} ${ws[i + 1].word}`)) bonus += 0.5 * ((idf.get(ws[i].term) || 0) + (idf.get(ws[i + 1].term) || 0));
    out.push({ no: h.no, score: (score * (0.5 + (0.5 * c) / Math.max(1, bases)) + bonus), hit: h.first });
  }
  return out.sort((a, b) => b.score - a.score).slice(0, limit);
}

/* The sentences of the named conversations that hold the question's words (sentences are not in the word index: their
   message's unit is): the word index finds those messages, and only their sentences are read and scored. */
function sentenceWords(qs, sids, idf, n, allow, limit) {
  if (!qs.length || !sids.length) return [];
  const files = new Set();
  for (const sid of sids) {
    const x = fileById(sid);
    if (x) files.add(x.f.no);
  }
  if (!files.size) return [];
  const msgs = new Map();   // a message's first piece row -> its line offset
  for (const q of qs) {
    // a word in a third of everything finds no particular message; the others pick them
    if (qs.length > 1 && n > 2000 && postings.df(q.term) > n * COMMON_SHARE) continue;
    postings.each(q.term, (no) => {
      const r = units.row(no);
      if (r >= 0 && files.has(units.fileNo[r]) && !msgs.has(r)) msgs.set(r, null);
    });
  }
  // a message's sentences follow its pieces, with the same line offset: its rows (raw) and its bytes are read once
  const done = new Set();
  const bases = new Set(qs.map((q) => q.base)).size;
  const out = [];
  for (const r of msgs.keys()) {
    const end = Math.min(units.n, r + 96);
    const raw = units.raw(r, end);
    const src = raw.readDoubleLE(8);
    const key = `${units.fileNo[r]}:${src}`;
    if (done.has(key)) continue;
    done.add(key);
    const rows = [];
    let lo = Infinity;
    let hi = 0;
    for (let q = r + 1; q < end; q++) {
      const o = (q - r) * REC;
      if (units.fileNo[q] !== units.fileNo[r] || raw.readDoubleLE(o + 8) !== src) break;
      if (!isSentence(units.kind[q])) continue;
      const no = units.no[q];
      if (deadNos.has(no) || (allow && !allow(no, q))) continue;
      const st = raw.readDoubleLE(o);
      const len = raw.readUInt32LE(o + 28);
      rows.push([q, no, st, len]);
      lo = Math.min(lo, st);
      hi = Math.max(hi, st + len);
    }
    if (!rows.length) continue;
    const bytes = Buffer.allocUnsafe(hi - lo);
    fs.readSync(readFd, bytes, 0, bytes.length, lo);
    for (const [q, no, st, len] of rows) {
      const lc = bytes.toString('utf8', st - lo, st - lo + len).toLowerCase();
      let score = 0;
      let mask = 0;
      for (const qq of qs) {
        let tf = 0;
        for (let p = lc.indexOf(qq.term); p >= 0; p = lc.indexOf(qq.term, p + 1)) if (p === 0 || !/[\p{L}\p{N}_]/u.test(lc[p - 1])) tf += 1;
        if (!tf) continue;
        score += (qq.weight * (idf.get(qq.term) || 1) * tf * (K1 + 1)) / (tf + K1 * (1 - BM_B + (BM_B * units.words[q]) / 20));
        mask |= 1 << qq.base;
      }
      if (!score) continue;
      let c = 0;
      for (let m = mask; m; m >>= 1) c += m & 1;
      out.push({ no, score: score * (0.5 + (0.5 * c) / Math.max(1, bases)) });
    }
  }
  return out.sort((a2, b2) => b2.score - a2.score).slice(0, limit);
}

/* Reciprocal rank fusion, when the vector store has no fuse of its own. */
function rrf(lists, limit) {
  const m = new Map();
  for (const list of lists) list.forEach((x, i) => m.set(x.no, (m.get(x.no) || 0) + 1 / (60 + i + 1)));
  return [...m].map(([no, score]) => ({ no, score })).sort((a, b) => b.score - a.score).slice(0, limit);
}

/* query({ text, k, kinds, vector, mode, range | after, before, cwd, sessionId, ws, fuzzy, fresh }) -> [{ id, kind,
   title, where, excerpt, score, at, signals, ... }] best first. */
async function query(o) {
  if (!ASK) throw new Error("this index keeps only ⌘K's session search (setMode ask: false)");
  const t0 = performance.now();
  const text = String((o && o.text) || '').trim();
  const k = Math.max(1, Math.min(200, Number(o && o.k) || 12));
  const kinds = Array.isArray(o.kinds) && o.kinds.length ? new Set(o.kinds.map(String)) : null;
  const range = o.range && typeof o.range === 'object' ? o.range : {};
  const after = Number(o.after || range.from) || 0;
  const before = Number(o.before || range.to) || 0;
  const cwd = o.cwd ? String(o.cwd).toLowerCase() : '';
  const sid = o.sessionId ? String(o.sessionId).toLowerCase() : '';
  const sids = Array.isArray(o.sessionIds) && o.sessionIds.length ? new Set(o.sessionIds.map((x) => String(x).toLowerCase())) : null;
  const wantSentences = !!(kinds && kinds.has('sentence'));
  const cap = o.perSource === 0 ? Infinity : Number(o.perSource) || 3;
  const wsId = o.ws ? String(o.ws) : '';
  const vecOk = vecUp();
  const mode = o.mode === 'word' || o.mode === 'vector' ? o.mode : vecOk ? 'hybrid' : 'word';
  if (o.fresh !== false) await freshen(o);
  const tFresh = performance.now();
  if (compacting) await compacting;
  searches += 1;
  try {
    const filtered = !!(kinds || after || before || cwd || sid || sids || wsId);
    // without kinds a question never gets sentences (their messages come as turns)
    const allow = !filtered ? (no, r) => {
      const row = r != null && r >= 0 ? r : units.row(no);
      return row < 0 || !isSentence(units.kind[row]);
    } : (no, r) => {
      const row = r != null && r >= 0 ? r : units.row(no);
      if (row >= 0) {
        const f = byNo.get(units.fileNo[row]);
        if (!f) return false;
        const k = units.kind[row];
        if (kinds ? !kinds.has(k === 0x64 ? 'digest' : isSentence(k) ? 'sentence' : 'turn') : isSentence(k)) return false;
        if (sids && !sids.has(f.id)) return false;
        const at = units.atSec[row] * 1000;
        if ((after && at < after) || (before && at > before)) return false;
        if (wsId) return false;
        if (sid && f.id !== sid) return false;
        if (cwd) {
          const real = f.digest ? fileById(f.id) : { f };
          if (!real || !String(real.f.cwd || '').toLowerCase().includes(cwd)) return false;
        }
        return true;
      }
      const u = live.get(no);
      if (!u || (kinds && !kinds.has(u.kind))) return false;
      if ((after && u.at && u.at < after) || (before && u.at && u.at > before)) return false;
      if (sid && (u.where.sessionId || u.sessionId || '') !== sid) return false;
      if (sids && !sids.has(u.where.sessionId || u.sessionId || '')) return false;
      if (wsId && u.where.ws !== wsId) return false;
      if (cwd && !u.text.toLowerCase().includes(cwd)) return false;
      return true;
    };
    const N = Math.max(100, k * 4);
    const qs = mode === 'vector' ? [] : queryTerms(text, o.fuzzy);
    const phrase = qs.filter((q) => q.weight === 1).length > 1 ? text.toLowerCase().replace(/\s+/g, ' ').replace(/[?!.]+$/, '').trim() : '';
    stats.terms = 0;
    const tw = performance.now();
    const vecP = mode === 'word' || !vecOk ? Promise.resolve([]) : Promise.resolve().then(() => vec.search({ text, vector: o.vector }, N, (no) => allow(no))).catch((e) => {
      console.error(`[flow] search vectors: search failed: ${e.stack || e}`);
      return [];
    });
    let words = [];
    if (mode !== 'vector') {
      // only what kinds asks for is scored: sentences alone need neither the turns nor Flow's own units
      const needPack = !kinds || kinds.has('turn') || kinds.has('digest');
      const needLive = !kinds || [...kinds].some((x) => x !== 'turn' && x !== 'digest' && x !== 'sentence');
      const n = Math.max(1, meta.pieces || units.n);
      const packed = needPack ? packWords(qs, phrase, allow, N) : { list: [], idf: new Map(qs.map((q) => [q.term, idfOf(postings.df(q.term), n)])), n };
      const named = wantSentences ? [...(sids || []), ...(sid ? [sid] : [])] : [];
      words = [...packed.list, ...(needLive ? liveWords(qs, packed.idf, packed.n, phrase, allow, N) : []), ...sentenceWords(qs, named, packed.idf, packed.n, allow, N)].sort((a, b) => b.score - a.score).slice(0, N);
    }
    const tWords = performance.now();
    const vlist = (await vecP) || [];
    const tVec = performance.now();
    const sig = new Map(words.map((x, i) => [x.no, { word: x.score, wordRank: i + 1, hit: x.hit }]));
    vlist.forEach((x, i) => sig.set(x.no, { ...(sig.get(x.no) || {}), vector: x.score, vectorRank: i + 1 }));
    let fused;
    if (mode === 'vector') fused = vlist;
    else if (mode === 'word' || !vlist.length) fused = words;
    else fused = typeof vec.fuse === 'function' ? vec.fuse([words, vlist], N) : rrf([words, vlist], N);
    const hitWords = qs.map((q) => q.term);
    const results = [];
    const perSource = new Map();
    const segs = new Map();
    for (const x of fused) {
      if (results.length >= k) break;
      if (!alive(x.no)) continue;
      const r = describe(x.no, hitWords, segs);
      if (!r) continue;
      const c = perSource.get(r.source) || 0;
      if (r.kind !== 'sentence' && c >= cap) continue;
      perSource.set(r.source, c + 1);
      delete r.source;
      const h = sig.get(x.no) || {};
      r.score = Math.round(x.score * 1000) / 1000;
      r.signals = { word: h.word || 0, wordRank: h.wordRank || 0, vector: h.vector || 0, vectorRank: h.vectorRank || 0 };
      results.push(r);
    }
    lastQuery = { ms: performance.now() - t0, freshMs: tFresh - t0, wordMs: tWords - tw, vectorMs: tVec - tw, mode, terms: qs.map((q) => (q.near ? `${q.near}~${q.term}` : q.term)), termsRead: stats.terms, vectors: vlist.length };
    return results;
  } finally {
    searches -= 1;
  }
}
let lastQuery = null;

/* The rows of a conversation as [{ src, uuid, turn }] in order, read once per question (memo). */
function convRows(sid, memo) {
  if (memo && memo.has(sid)) return memo.get(sid);
  const x = fileById(sid);
  const out = [];
  if (x) {
    for (const [i, run] of meta.runs.entries()) {
      if (run[1] !== x.f.no) continue;
      const r1 = i + 1 < meta.runs.length ? meta.runs[i + 1][2] : units.n;
      for (const rec of units.records(run[2], r1)) out.push({ src: rec.src, uuid: rec.uuid, turn: rec.turn });
    }
  }
  if (memo) memo.set(sid, out);
  return out;
}

/* A unit as a result: what it is, its exact place and a line of it around the first word found. */
function describe(no, hitWords, memo) {
  const r = units.row(no);
  if (r >= 0) {
    const f = byNo.get(units.fileNo[r]);
    if (!f) return null;
    const rec = units.record(r);
    const text = readPiece(r, rec);
    const kind = String.fromCharCode(rec.kind);
    const at = rec.at || null;
    const pos = Math.max(0, bestHit(text, hitWords));
    if (isSentence(rec.kind)) {
      // its place in its message's text: the message starts at the first piece with its line's offset
      let m = r - 1;
      while (m > 0 && units.fileNo[m] === units.fileNo[r] && (isSentence(units.kind[m]) || units.record(m).src !== rec.src || units.record(m).part !== 0)) m--;
      const mrec = units.record(m);
      const before = Buffer.alloc(Math.max(0, rec.start - mrec.start));
      fs.readSync(readFd, before, 0, before.length, mrec.start);
      const from = before.toString('utf8').length;
      const role = rec.kind === PROMPT_SENTENCE ? 'user' : 'assistant';
      return {
        id: `u${no}`, kind: 'sentence', title: titleOf(f) || (f.codex ? 'Codex conversation' : 'conversation'), at,
        where: { kind: 'turn', sessionId: f.id, uuid: rec.uuid, offset: rec.src, at, role, turn: rec.turn, cwd: f.cwd || '', provider: f.codex ? 'codex' : 'claude', file: fileOf(f), ...hostOf(f), from, to: from + text.length },
        who: role === 'user' ? 'you' : f.codex ? 'codex' : 'claude', excerpt: text, source: `s:${f.id}`,
      };
    }
    if (kind === 'd') {
      const real = fileById(f.id);
      const conv = convRows(f.id, memo);
      const first = conv.find((c) => c.src === rec.src);
      let last = null;
      for (const c of conv) if (c.src < rec.turn && c.uuid) last = c;
      return {
        id: `u${no}`, kind: 'digest', title: real ? titleOf(real.f) : '', at,
        where: { kind: 'turn', sessionId: f.id, uuid: rec.uuid, offset: rec.src, at, role: 'user', turn: first ? first.turn : 0, cwd: real ? real.f.cwd || '' : '',
          provider: real && real.f.codex ? 'codex' : 'claude', file: real ? fileOf(real.f) : '', ...(real ? hostOf(real.f) : {}) },
        segment: { fromUuid: rec.uuid, toUuid: last ? last.uuid : rec.uuid, fromOffset: rec.src, toOffset: rec.turn },
        who: 'digest', excerpt: excerpt(text, pos, hitWords.length ? hitWords[0].length : 0), source: `s:${f.id}`,
      };
    }
    return {
      id: `u${no}`, kind: 'turn', title: titleOf(f) || (f.codex ? 'Codex conversation' : 'conversation'), at,
      where: { kind: 'turn', sessionId: f.id, uuid: rec.uuid, offset: rec.src, at, role: ROLE[kind], turn: rec.turn, cwd: f.cwd || '',
        provider: f.codex ? 'codex' : 'claude', file: fileOf(f), ...hostOf(f) },
      who: kind === 'u' ? 'you' : kind === 'a' ? (f.codex ? 'codex' : 'claude') : kind === 't' ? 'title' : 'summary',
      excerpt: excerpt(text, pos, hitWords.length ? hitWords[0].length : 0), source: `s:${f.id}`,
    };
  }
  const u = live.get(no);
  if (!u) return null;
  let pos = Math.max(0, bestHit(u.text, hitWords));
  if (!u.text.slice(pos).trim()) pos = 0;
  const where = { ...u.where };
  if (u.line && (where.kind === 'note' || where.kind === 'file' || where.kind === 'scroll')) where.line = u.line + (u.text.slice(0, pos).match(/\n/g) || []).length;
  if (where.kind === 'page' && u.pageKey) {
    const wins = live.pageWins.get(u.pageKey) || [];
    if (wins.length) Object.assign(where, { winId: wins[0].winId, ws: wins[0].ws });
    else where.winId = null;
    if (u.src.startsWith('pagetext:')) where.text = pageFragment(u.text, pos);
  }
  return {
    id: `u${no}`, kind: u.kind, title: u.title || '', at: u.at || null, where, excerpt: excerpt(u.text, pos, hitWords.length ? hitWords[0].length : 0),
    source: `${u.kind}:${u.src}`,
  };
}

/* What find-in-page can look for: the words of one line of the page around pos, at most about 120 characters. */
function pageFragment(text, pos) {
  const ls = text.lastIndexOf('\n', Math.max(0, pos - 1)) + 1;
  let le = text.indexOf('\n', pos);
  if (le < 0) le = text.length;
  const line = text.slice(ls, le);
  const p = pos - ls;
  if (line.length <= 120) return line.trim();
  let a = Math.max(0, p - 40);
  let b = Math.min(line.length, a + 120);
  if (a > 0) a = line.indexOf(' ', a) + 1 || a;
  if (b < line.length) b = line.lastIndexOf(' ', b) > a ? line.lastIndexOf(' ', b) : b;
  return line.slice(a, b).trim();
}

/* passages(ids) -> [{ id, text, where, title, kind, at, who, before }] in the order asked, null for a unit that is
   gone. before: for an assistant's text, the prompt it answers (up to 400 characters). */
function passages(list) {
  const memo = new Map();
  return (Array.isArray(list) ? list : []).map((id) => {
    const m = /^u(\d+)$/.exec(String(id));
    const no = m ? Number(m[1]) : NaN;
    if (!Number.isInteger(no) || !alive(no)) return null;
    const d = describe(no, [], memo);
    if (!d) return null;
    delete d.source;
    const r = units.row(no);
    if (r < 0) return { ...d, text: live.get(no).text };
    let prev = '';
    if (units.kind[r] === 0x61) {
      for (let q = r - 1, n = 0; q >= 0 && n < 400 && units.fileNo[q] === units.fileNo[r]; q--, n++) {
        if (units.kind[q] === 0x75 && units.record(q).part === 0) {
          prev = readPiece(q).slice(0, 400);
          break;
        }
      }
    }
    return { ...d, text: readPiece(r), ...(prev ? { before: prev } : {}) };
  });
}

/* For s-digest: conversations newest first, and the segments of one (a prompt of yours and all up to the next). */
function conversations(o) {
  const limit = Math.max(1, Math.min(10000, Number(o && o.limit) || 200));
  const since = Number(o && o.since) || 0;
  const provider = o && o.provider;
  return Object.entries(meta.files)
    .filter(([, f]) => !f.digest && byNo.has(f.no) && f.mtimeMs >= since && (!provider || provider === (f.codex ? 'codex' : 'claude')))
    .sort((a, b) => b[1].mtimeMs - a[1].mtimeMs).slice(0, limit)
    .map(([file, f]) => ({ sessionId: f.id, provider: f.codex ? 'codex' : 'claude', file: f.path || file, ...hostOf(f), cwd: f.cwd || '', title: titleOf(f), mtimeMs: f.mtimeMs, size: f.size, indexed: f.offset, turns: f.turns || 0, digests: digestRows(f.id).size }));
}

function segments(sessionId) {
  const x = fileById(sessionId);
  if (!x) return [];
  const out = [];
  let cur = null;
  for (const [i, run] of meta.runs.entries()) {
    if (run[1] !== x.f.no) continue;
    const r1 = i + 1 < meta.runs.length ? meta.runs[i + 1][2] : units.n;
    const recs = units.records(run[2], r1);
    recs.forEach((rec, j) => {
      const r = run[2] + j;
      if (isSentence(units.kind[r])) return;
      if (units.kind[r] === 0x75 && rec.part === 0 && (!cur || rec.turn !== cur.turn)) {
        if (cur) out.push(cur);
        cur = { turn: rec.turn, fromUuid: rec.uuid, toUuid: rec.uuid, fromOffset: rec.src, toOffset: 0, at: rec.at || 0, toAt: rec.at || 0, words: 0 };
      }
      if (!cur) return;
      cur.words += rec.words;
      if (rec.uuid) cur.toUuid = rec.uuid;
      if (rec.at) cur.toAt = rec.at;
    });
  }
  if (cur) out.push(cur);
  const dig = digestRows(x.f.id);
  out.forEach((s, i) => {
    s.toOffset = i + 1 < out.length ? out[i + 1].fromOffset : x.f.offset;
    s.digested = dig.has(s.fromOffset);
  });
  return out;
}

/* For s-rank: how many units hold each word (its stem), out of how many. */
function df(list) {
  const words = Array.isArray(list) ? list.map(String) : [];
  return { units: units.n + live.units.size, counts: words.map((w) => ({ word: w, units: postings.df(stem(w.toLowerCase())) })) };
}

/* Words of the index one edit away from each word: [{ word, near: [{ word, count }] }]. */
function suggest(list) {
  return (Array.isArray(list) ? list.map(String) : []).map((w) => ({ word: w, near: postings.near(w).slice(0, 5) }));
}

// ---------- what Flow shows now ----------

let stateRev = null;
let scrollAt = 0;
let filesAt = 0;

/* Before a question is answered: new transcript lines that are due, the state main has now (o.state, sent only when
   it changed), and terminals with new output. At most FRESH_MS; what takes longer comes in for the next question. */
const FRESH_MS = 40;
async function freshen(o) {
  const work = [settled()];
  if (!LIVE) {
    await Promise.race([Promise.all(work), new Promise((r) => setTimeout(r, FRESH_MS))]);
    return;
  }
  // what another machine sends with a question: its terminals' captures, its pages' and files' text (ASK.md Addendum D)
  for (const sc of Array.isArray(o.scroll) ? o.scroll : []) live.scrollText(sc);
  for (const p of Array.isArray(o.pages) ? o.pages : []) live.pageText(p);
  for (const f of Array.isArray(o.files) ? o.files : []) live.fileText(f);
  if (o.state && o.state.doc && o.state.rev !== stateRev) {
    stateRev = o.state.rev;
    live.fromState(o.state.doc);
    work.push(readFilesSoon());
  } else if (stateFile && live.readState(stateFile)) {
    work.push(readFilesSoon());
  }
  if (!workerData.frozen) work.push(scrollNow(true));
  await Promise.race([Promise.all(work), new Promise((r) => setTimeout(r, FRESH_MS))]);
}

let scrolling = null;
function scrollNow(eager) {
  if (!scrolling) {
    scrolling = live.readScroll(tmux, eager).catch((e) => console.error(`[flow] search index: scrollback: ${e.message}`)).finally(() => {
      scrolling = null;
      scrollAt = Date.now();
    });
  }
  return scrolling;
}

/* Files the state or an opened file just named are read now, not at the next look. */
let filesReading = null;
function readFilesSoon() {
  if (![...live.files.values()].some((f) => f.size === -1)) return filesReading || Promise.resolve(0);
  if (!filesReading) {
    filesReading = live.readFiles().catch((e) => console.error(`[flow] search index: files: ${e.stack || e}`)).finally(() => {
      filesReading = null;
    });
  }
  return filesReading;
}

function keepLive() {
  const t = setInterval(() => {
    const now = Date.now();
    try {
      if (stateFile && live.readState(stateFile)) readFilesSoon();
    } catch (e) {
      console.error(`[flow] search index: state: ${e.stack || e}`);
    }
    if (now - scrollAt >= 5000) scrollNow();
    if (now - filesAt >= 30000) {
      filesAt = now;
      live.readFiles().catch((e) => console.error(`[flow] search index: files: ${e.stack || e}`));
    }
    live.save(false);
  }, 1000);
  t.unref();
}

const indexStatus = () =>({ sessions: status.sessions, indexed: status.sessions - status.pending, building: !!refreshing && (!status.built || status.pending > 0), updating: !!refreshing || !!trailing, bytes: meta.packBytes, cpuMs: Math.round(threadCpu()) });

function fullStatus() {
  let vs = null;
  try {
    vs = vec ? vec.status() : null;
  } catch (e) {
    vs = { error: e.message };
  }
  const kinds = {};
  for (const u of live.units.values()) kinds[u.kind] = (kinds[u.kind] || 0) + 1;
  let liveText = 0;
  for (const u of live.units.values()) liveText += u.text.length;
  const h = require('v8').getHeapStatistics();
  const memory = {
    heapMB: Math.round(h.used_heap_size / 1e5) / 10, unitsMB: Math.round((units.cap * 15 + units.rowOf.byteLength) / 1e5) / 10,
    scratchMB: scratch ? Math.round((scratch.score.byteLength + scratch.mask.byteLength) / 1e5) / 10 : 0,
    triMB: page ? PAGE / 1e6 : 0, liveTextMB: Math.round(liveText / 1e5) / 10, words: postings.status(),
  };
  return { ...indexStatus(), units: units.n, sentences: meta.sentences || 0, live: live.units.size, kinds, generation: meta.gen, nextUnit: meta.nextUnit, watching: [...watching.keys()],
    memory, vectors: vs || { off: vecNote || 'no vector store' }, lastQuery };
}

/* Every place transcripts live is watched: new lines come in as they are written, and a search need not look. */
/* Changes written just before a search are read first. A file event can reach this thread a moment after the search
   that follows the write (0.5 ms measured), and nothing says whether one is on its way: with none here, a search
   waits up to SETTLE_MS for one, then for its read. */
const SETTLE_MS = 5;
async function settled() {
  await new Promise((r) => setImmediate(r));
  if (!draining) await new Promise((r) => setTimeout(r, SETTLE_MS));
  if (draining) await draining;
}

const watchedAll = () => watching.size > 0 && watching.has(path.join(root, 'projects')) && !unwatchable.size;

async function onSearch({ id, query: q, limit, any }) {
  try {
    if (status.built && watchedAll() && !refreshing) {
      // the watchers keep the index current (the background look every KEEP_MS catches the rest): a change written
      // a moment ago is read first
      await settled();
    } else if (Date.now() - lastRefresh > REFRESH_AFTER || refreshing) {
      const done = refresh();
      if (status.built) await Promise.race([done, new Promise((r) => setTimeout(r, REFRESH_BUDGET))]);
    } else if (!frozen && !trailing && lastStart <= lastAnswer) {
      trailing = setTimeout(() => {
        trailing = null;
        refresh().catch((e) => console.error(`[flow] session index: ${e.stack || e}`));
      }, Math.max(0, lastRefresh + REFRESH_AFTER - Date.now()));
    }
    const t = Date.now();
    stats.read = 0;
    stats.cpu = 0;
    const r = await (any ? searchAny : search)(q, Math.max(1, Math.min(500, Number(limit) || 50)));
    r.scanMs = Date.now() - t;
    r.readMB = Math.round(stats.read / 1e5) / 10;
    r.cpuMs = Math.round(stats.cpu);
    r.index = indexStatus();
    lastAnswer = Date.now();
    parentPort.postMessage({ id, result: r });
  } catch (e) {
    parentPort.postMessage({ id, error: e.stack || String(e) });
  }
}

const answer = (id, fn) => Promise.resolve().then(fn).then((result) => parentPort.postMessage({ id, result }), (e) => parentPort.postMessage({ id, error: e.stack || String(e) }));

load();
// frozen: search a prepared index as it is (test/sessions-test.js times searches on a Mac-sized copy).
const frozen = !!workerData.frozen;
if (frozen) lastRefresh = Infinity;
openVectors();
parentPort.on('message', (m) => {
  if (!m) return;
  if (m.type === 'search') onSearch(m);
  else if (m.type === 'status') parentPort.postMessage({ id: m.id, result: { total: 0, results: [], index: indexStatus() } });
  else if (m.type === 'refresh') answer(m.id, () => refresh().then(() => ({ index: indexStatus() })));
  else if (m.type === 'query') answer(m.id, () => query(m.query || {}));
  else if (m.type === 'passages') answer(m.id, () => passages(m.ids));
  else if (m.type === 'embed') answer(m.id, () => {
    if (!vec) throw new Error(`no embeddings: ${vecNote || 'no vector store'}`);
    return vec.embed(Array.isArray(m.texts) ? m.texts.map(String) : []);
  });
  else if (m.type === 'info') answer(m.id, () => fullStatus());
  else if (m.type === 'digest') answer(m.id, () => indexDigest(m.digest));
  else if (m.type === 'conversations') answer(m.id, () => conversations(m.opts || {}));
  else if (m.type === 'segments') answer(m.id, () => segments(m.sessionId));
  else if (m.type === 'df') answer(m.id, () => df(m.words));
  else if (m.type === 'suggest') answer(m.id, () => suggest(m.words));
  else if (m.type === 'page') answer(m.id, () => live.pageText(m.page || {}));
  else if (m.type === 'opened') answer(m.id, () => {
    live.fileOpened(m.path);
    return readFilesSoon();
  });
  else if (m.type === 'state') answer(m.id, () => {
    stateRev = m.rev;
    const n = live.fromState(m.doc || {});
    readFilesSoon();
    return n;
  });
  else if (m.type === 'compact') answer(m.id, () => compact().then(() => fullStatus()));
  else if (m.type === 'ingest') answer(m.id, () => ingest(m.ingest));
  else if (m.type === 'scroll') answer(m.id, () => live.scrollText(m.scroll || {}));
  else if (m.type === 'file') answer(m.id, () => live.fileText(m.file || {}));
  else if (m.type === 'close') {
    // what is in memory goes to disk, and the vector store finishes what it runs (a model's run cut short by the end
    // of this thread aborts the whole process) before main lets the thread go
    try {
      save(true);
    } catch (e) {
      console.error(`[flow] session index: could not save at quit: ${e.stack || e}`);
    }
    const v = vec;
    vec = null;
    Promise.resolve().then(() => v && v.close && v.close()).catch((e) => console.error(`[flow] search vectors: close failed: ${e.stack || e}`)).finally(() => {
      Atomics.store(m.done, 0, 1);
      Atomics.notify(m.done, 0);
    });
  }
  else if (m.type === 'tmux') {
    tmux = m.tmux || null;
    scrollNow();
  }
});
if (!frozen) {
  refresh().catch((e) => console.error(`[flow] session index: ${e.stack || e}`));
  if (LIVE) keepLive();
  /* Kept current in the background, so ⌘K never waits on a backlog of new lines: a look every KEEP_MS, paced like the
     first build, and nothing read when nothing changed. */
  setInterval(() => {
    if (refreshing || Date.now() - lastRefresh < KEEP_MS) return;
    refresh(true).catch((e) => console.error(`[flow] session index: ${e.stack || e}`));
  }, KEEP_MS).unref();
}

