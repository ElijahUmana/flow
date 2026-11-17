'use strict';
// Ask's vector store, plugged into the index worker (sessions-index.js; contract in ~/portwork/search/index-api.md).
// One unit-length vector per unit, from the local model in models.js, kept two ways on disk:
//   codes.bin   one bit per dimension (its sign), all of it in memory: a question scans every unit's code;
//   vecs.i8     the vector in int8 with its scale, read back only for the best codes (pread: the page cache holds it,
//               the process does not);
//   slots.u32   which unit each slot holds; dead.u32 the units dropped since.
// No model runs in a thread of Flow's: an ONNX Runtime call cut off by a thread's termination aborts the whole
// process. A process of its own (embed-process.js, role query) embeds questions, never behind other work; another
// (role fresh) embeds units written in the last minutes at once; the first build of a big backlog runs in a third
// (role bulk) at background priority, newest units first, and exits when the backlog is done. All are started with
// ONNX Runtime's telemetry off in their environment.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

// Chosen on the labelled vague questions (test/ask-eval, runs/s-embed.md): the best hybrid of the seven measured.
const MODEL = process.env.FLOW_SEARCH_MODEL || 'arctic-s';
// the first build's threads: a few on a laptop, more on the VM that serves search (ASK.md Addendum D)
const BULK_THREADS = Number(process.env.FLOW_SEARCH_BULK_THREADS) || (os.cpus().length >= 32 ? 8 : 2);
const QUERY_THREADS = Number(process.env.FLOW_SEARCH_QUERY_THREADS) || (os.cpus().length >= 32 ? 4 : 2);
const FRESH_AGE = 10 * 60000; // a unit written longer ago than this goes to the backlog, not the fresh embedder
const FRESH_MAX = 256;        // more fresh units than this waiting: the oldest of them join the backlog
const V = 1;
const RESCORE = 1000;
const FRESH = 16;           // an added() this small is a new turn or a note save: embedded at once, ahead of the backlog
const BULK_BATCH = 32;
const BULK_IN_FLIGHT = 2;
const BULK_IDLE_MS = 30000;
const SAVE_MS = 2000;
const CHUNK = 4000;         // units looked at per tick while ordering the backlog

// bits set in each 16-bit value: two lookups count a word (measured faster than bit tricks here)
const POP16 = new Uint8Array(65536);
for (let i = 1; i < 65536; i++) POP16[i] = (i & 1) + POP16[i >>> 1];
const SCAN = 131072;        // codes scanned between yields, so a search never holds the index thread long

class Store {
  constructor(dir, model, dims, gen, log) {
    this.dir = dir;
    this.dims = dims;
    this.words = dims / 32;
    this.rec = dims + 4;
    this.log = log;
    fs.mkdirSync(dir, { recursive: true });
    const f = (n) => path.join(dir, n);
    this.files = { meta: f('meta.json'), codes: f('codes.bin'), vecs: f('vecs.i8'), slots: f('slots.u32'), dead: f('dead.u32') };
    let m = null;
    try {
      m = JSON.parse(fs.readFileSync(this.files.meta, 'utf8'));
    } catch (e) {
      if (e.code !== 'ENOENT') log(`starting over, ${this.files.meta} was unreadable: ${e.message}`);
    }
    if (!m || m.v !== V || m.model !== model || m.dims !== dims || m.gen !== gen) {
      if (m) log(`starting over: the store was ${m.model}/${m.dims}/${m.gen}, now ${model}/${dims}/${gen}`);
      m = { v: V, model, dims, gen, slots: 0 };
      for (const k of ['codes', 'vecs', 'slots', 'dead']) fs.writeFileSync(this.files[k], '');
    }
    // whatever was appended after the last save is dropped; those units are embedded again
    fs.truncateSync(this.files.codes, m.slots * (dims / 8));
    fs.truncateSync(this.files.vecs, m.slots * this.rec);
    fs.truncateSync(this.files.slots, m.slots * 4);
    this.meta = m;
    this.n = m.slots;
    this.codes = new Uint32Array(Math.max(1024, this.n * 2) * this.words);
    if (this.n) {
      const b = fs.readFileSync(this.files.codes);
      this.codes.set(new Uint32Array(b.buffer, b.byteOffset, this.n * this.words));
    }
    this.slotNo = new Uint32Array(Math.max(1024, this.n * 2));
    if (this.n) {
      const b = fs.readFileSync(this.files.slots);
      this.slotNo.set(new Uint32Array(b.buffer, b.byteOffset, this.n));
    }
    // unit number -> slot + 1 (0: none); unit numbers are dense, so an array beats a Map of half a million entries
    this.slotOf = new Int32Array(1024);
    for (let s = 0; s < this.n; s++) this.setSlot(this.slotNo[s], s);
    this.dead = new Uint8Array(this.slotNo.length);
    this.deadN = 0;
    const d = fs.readFileSync(this.files.dead);
    for (const no of new Uint32Array(d.buffer, d.byteOffset, d.length >> 2)) {
      const s = this.slot(no);
      if (s !== undefined && !this.dead[s]) {
        this.dead[s] = 1;
        this.deadN += 1;
      }
    }
    this.fd = { codes: fs.openSync(this.files.codes, 'a'), vecs: fs.openSync(this.files.vecs, 'a'), slots: fs.openSync(this.files.slots, 'a'), dead: fs.openSync(this.files.dead, 'a') };
    this.readFd = fs.openSync(this.files.vecs, 'r');
    this.tmp = `${this.files.meta}.${process.pid}.tmp`;
    this.savedAt = 0;
    this.saving = null;
    this.maxHold = 0;
  }

  slot(no) {
    const s = no < this.slotOf.length ? this.slotOf[no] : 0;
    return s ? s - 1 : undefined;
  }

  setSlot(no, s) {
    if (no >= this.slotOf.length) {
      const a = new Int32Array(Math.max(no + 1, this.slotOf.length * 2));
      a.set(this.slotOf);
      this.slotOf = a;
    }
    this.slotOf[no] = s + 1;
  }

  deadCount() {
    return this.deadN;
  }

  has(no) {
    const s = this.slot(no);
    return s !== undefined && !this.dead[s];
  }

  grow(n) {
    if (n <= this.slotNo.length) return;
    const size = Math.max(n, this.slotNo.length * 2);
    const c = new Uint32Array(size * this.words);
    c.set(this.codes);
    this.codes = c;
    const s = new Uint32Array(size);
    s.set(this.slotNo);
    this.slotNo = s;
    const d = new Uint8Array(size);
    d.set(this.dead);
    this.dead = d;
  }

  /* Appends one vector per unit number (a unit already held is replaced: the old slot dies). */
  add(nos, vecs) {
    const k = nos.length;
    if (!k) return;
    this.grow(this.n + k);
    const codes = new Uint32Array(k * this.words);
    const recs = Buffer.alloc(k * this.rec);
    const i8 = new Int8Array(recs.buffer, recs.byteOffset, recs.length);
    for (let i = 0; i < k; i++) {
      const v = vecs[i];
      let max = 0;
      for (let x = 0; x < this.dims; x++) if (Math.abs(v[x]) > max) max = Math.abs(v[x]);
      const scale = max / 127 || 1;
      const o = i * this.rec;
      for (let x = 0; x < this.dims; x++) {
        i8[o + x] = Math.round(v[x] / scale);
        if (v[x] > 0) codes[i * this.words + (x >> 5)] |= 1 << (x & 31);
      }
      recs.writeFloatLE(scale, o + this.dims);
      const old = this.slot(nos[i]);
      if (old !== undefined && !this.dead[old]) {
        this.dead[old] = 1;
        this.deadN += 1;
      }
    }
    fs.writeSync(this.fd.codes, Buffer.from(codes.buffer));
    fs.writeSync(this.fd.vecs, recs);
    fs.writeSync(this.fd.slots, Buffer.from(Uint32Array.from(nos).buffer));
    this.codes.set(codes, this.n * this.words);
    for (let i = 0; i < k; i++) {
      this.slotNo[this.n + i] = nos[i];
      this.setSlot(nos[i], this.n + i);
    }
    this.n += k;
    this.save(false);
  }

  drop(nos) {
    const gone = [];
    for (const no of nos) {
      const s = this.slot(no);
      if (s === undefined || this.dead[s]) continue;
      this.dead[s] = 1;
      this.deadN += 1;
      gone.push(no);
    }
    if (gone.length) fs.writeSync(this.fd.dead, Buffer.from(Uint32Array.from(gone).buffer));
  }

  /* meta.json names how many slots are safely on disk; it is written only after the files are synced, off this thread
     (a sync can take tens of milliseconds). force: at close, synchronously. */
  save(force) {
    const now = Date.now();
    if (force) {
      for (const fd of Object.values(this.fd)) fs.fsyncSync(fd);
      this.writeMeta(this.n);
      return;
    }
    if (this.saving || now - this.savedAt < SAVE_MS) return;
    this.savedAt = now;
    const n = this.n;
    this.saving = Promise.all(Object.values(this.fd).map((fd) => new Promise((res, rej) => fs.fsync(fd, (e) => (e ? rej(e) : res())))))
      .then(() => !this.closed && fs.promises.writeFile(`${this.tmp}.a`, JSON.stringify({ ...this.meta, slots: n })))
      .then((wrote) => wrote !== false && !this.closed && fs.promises.rename(`${this.tmp}.a`, this.files.meta))
      .catch((e) => this.closed || this.log(`could not save ${this.files.meta}: ${e.message}`))
      .finally(() => {
        this.saving = null;
      });
  }

  writeMeta(n) {
    this.meta.slots = n;
    fs.writeFileSync(this.tmp, JSON.stringify(this.meta));
    fs.renameSync(this.tmp, this.files.meta);
  }

  /* The best k slots for q (unit length): every live code by Hamming distance to q's signs, then the closest
     RESCORE scored exactly from their int8 vectors. allow(no) filters. */
  async search(q, k, allow, exact) {
    let t0 = performance.now();
    const n = this.n;
    const W = this.words;
    const dims = this.dims;
    let pick;
    if (exact) {
      pick = [];
      for (let s = 0; s < n; s++) if (!this.dead[s] && (!allow || allow(this.slotNo[s]))) pick.push(s);
    } else {
      const qc = new Uint32Array(W);
      for (let x = 0; x < dims; x++) if (q[x] > 0) qc[x >> 5] |= 1 << (x & 31);
      const dist = new Uint16Array(n);
      const hist = new Uint32Array(dims + 1);
      const codes = this.codes;
      let live = 0;
      for (let from = 0; from < n; from += SCAN) {
        if (from) {
          this.held(t0, 'scan');
          await new Promise((r) => setImmediate(r));
          t0 = performance.now();
        }
        const to = Math.min(n, from + SCAN);
        for (let s = from, o = from * W; s < to; s++, o += W) {
          if (this.dead[s]) continue;
          let d = 0;
          for (let w = 0; w < W; w++) {
            const x = codes[o + w] ^ qc[w];
            d += POP16[x & 0xffff] + POP16[x >>> 16];
          }
          dist[s] = d;
          hist[d] += 1;
          live += 1;
        }
      }
      // every live slot in order of distance (a counting sort), then the nearest RESCORE that allow lets through:
      // however few of the nearest codes a filter keeps, it costs one more pass, never an exact scan of everything
      const at = new Uint32Array(dims + 1);
      for (let t = 1; t <= dims; t++) at[t] = at[t - 1] + hist[t - 1];
      const order = new Uint32Array(live);
      for (let from = 0; from < n; from += SCAN) {
        this.held(t0, from ? 'order' : 'scan');
        await new Promise((r) => setImmediate(r));
        t0 = performance.now();
        const to = Math.min(n, from + SCAN);
        for (let s = from; s < to; s++) if (!this.dead[s]) order[at[dist[s]]++] = s;
      }
      pick = [];
      for (let i = 0; i < live && pick.length < RESCORE; i++) {
        if (i && i % SCAN === 0) {
          this.held(t0, i === SCAN ? 'order' : 'filter');
          await new Promise((r) => setImmediate(r));
          t0 = performance.now();
        }
        if (!allow || allow(this.slotNo[order[i]])) pick.push(order[i]);
      }
    }
    pick.sort((a, b) => a - b);
    const rec = this.rec;
    const buf = Buffer.allocUnsafe(rec * 64);
    const i8 = new Int8Array(buf.buffer, buf.byteOffset, buf.length);
    const out = [];
    for (let i = 0; i < pick.length;) {
      // runs of neighbouring slots are read together
      let j = i + 1;
      while (j < pick.length && j - i < 64 && pick[j] === pick[j - 1] + 1) j++;
      const first = pick[i];
      fs.readSync(this.readFd, buf, 0, (pick[j - 1] - first + 1) * rec, first * rec);
      for (let x = i; x < j; x++) {
        const o = (pick[x] - first) * rec;
        let s = 0;
        for (let y = 0; y < dims; y++) s += q[y] * i8[o + y];
        out.push({ no: this.slotNo[pick[x]], score: s * buf.readFloatLE(o + dims) });
      }
      i = j;
    }
    out.sort((a, b) => b.score - a.score);
    if (!exact) this.held(t0, 'rescore');
    return out.slice(0, k);
  }

  held(t0, what) {
    const ms = performance.now() - t0;
    if (ms > this.maxHold) {
      this.maxHold = ms;
      this.maxHoldWhat = what;
    }
  }

  /* q's score against each given unit (its int8 vector read back); units the store does not hold are left out. */
  scores(q, nos) {
    const out = [];
    const buf = Buffer.allocUnsafe(this.rec);
    const i8 = new Int8Array(buf.buffer, buf.byteOffset, buf.length);
    for (const no of nos) {
      const s = this.slot(no);
      if (s === undefined || this.dead[s]) continue;
      fs.readSync(this.readFd, buf, 0, this.rec, s * this.rec);
      let d = 0;
      for (let y = 0; y < this.dims; y++) d += q[y] * i8[y];
      out.push({ no, score: d * buf.readFloatLE(this.dims) });
    }
    return out;
  }

  bytes() {
    return ['codes', 'vecs', 'slots', 'dead'].reduce((a, k) => a + fs.fstatSync(this.fd[k]).size, 0);
  }

  close() {
    this.save(true);
    this.closed = true;
    for (const fd of [...Object.values(this.fd), this.readFd]) fs.closeSync(fd);
  }
}

/* A process running the model (embed-process.js): role 'query' for questions and new units, at normal priority;
   role 'bulk' for the first build, at background priority (macOS: taskpolicy -b, efficiency cores and throttled
   disk; and the lowest CPU priority everywhere). Killing one mid-run is safe, which a thread is not. */
class EmbedProcess {
  constructor(model, role, log, onExit) {
    this.role = role;
    this.log = log;
    this.next = 0;
    this.waiting = new Map();
    const script = path.join(__dirname, 'embed-process.js');
    const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1', ORT_DISABLE_TELEMETRY: '1', FLOW_SEARCH_MODEL: model, FLOW_SEARCH_ROLE: role, FLOW_SEARCH_THREADS: String(role === 'bulk' ? BULK_THREADS : role === 'query' ? QUERY_THREADS : 2) };
    const viaTaskpolicy = role === 'bulk' && process.platform === 'darwin' && fs.existsSync('/usr/sbin/taskpolicy');
    const [cmd, args] = viaTaskpolicy ? ['/usr/sbin/taskpolicy', ['-b', process.execPath, script]] : [process.execPath, [script]];
    this.child = spawn(cmd, args, { env, stdio: ['ignore', 'inherit', 'inherit', 'ipc'], serialization: 'advanced' });
    this.how = role !== 'bulk' ? 'normal priority' : viaTaskpolicy ? 'taskpolicy -b, nice 19' : 'nice 19';
    if (role === 'bulk') {
      try {
        os.setPriority(this.child.pid, 19);
      } catch (e) {
        log(`could not lower the bulk embedder's priority: ${e.message}`);
      }
    }
    this.started = Date.now();
    this.ready = new Promise((res, rej) => {
      this.child.once('message', (m) => (m && m.ready ? res(m) : rej(new Error(m && m.error ? m.error : `the ${role} embedder did not start`))));
      this.child.once('exit', (code, sig) => rej(new Error(`the ${role} embedder exited (${code === null ? sig : code}) before it was ready`)));
    });
    this.ready.then(() => {
      this.wasReady = true;
    }, () => {});
    this.ready.then(() => this.child.on('message', (m) => {
      const p = this.waiting.get(m.id);
      if (!p) return;
      this.waiting.delete(m.id);
      if (m.error) p.rej(new Error(m.error));
      else p.res(m.vecs);
    }), () => {});
    this.exited = new Promise((res) => this.child.once('exit', (code, sig) => {
      this.gone = true;
      const e = new Error(`the ${role} embedder exited (${code === null ? sig : code})`);
      for (const p of this.waiting.values()) p.rej(e);
      this.waiting.clear();
      if (onExit) onExit(this, this.stopping ? 0 : code, this.stopping ? null : sig);
      res();
    }));
    this.child.on('error', (e) => log(`${role} embedder: ${e.message}`));
  }

  async embed(texts, query) {
    await this.ready;
    if (this.gone || this.stopping) throw new Error(`the ${this.role} embedder is stopped`);
    const id = ++this.next;
    return new Promise((res, rej) => {
      this.waiting.set(id, { res, rej });
      this.child.send({ id, texts, query: !!query });
    });
  }

  /* Ends the process; resolves once it has exited (at most 2 s, then it is killed). */
  stop() {
    this.stopping = true;
    if (!this.gone) {
      this.child.kill('SIGTERM');
      const t = setTimeout(() => this.gone || this.child.kill('SIGKILL'), 2000);
      t.unref();
    }
    return this.exited;
  }
}

function open({ dir, units, log = () => {}, model = MODEL }) {
  const spec = require('./models').SPECS[model];
  if (!spec) throw new Error(`search vectors: no model ${model}`);
  const dims = spec.dims;
  const store = new Store(dir, model, dims, String(units.generation), log);
  let thread = null;          // the query embedder, started again if it ever exits
  const startQuery = () => {
    thread = new EmbedProcess(model, 'query', log, (p, code, sig) => {
      // one that never loaded is not started again (vectors are off, status says why)
      if (closed || thread !== p || !p.wasReady) return;
      log(`query embedder exited (${code === null ? sig : code}); starting it again`);
      startQuery();
    });
    return thread;
  };
  startQuery();
  const firstReady = thread.ready;
  let freshProc = null;       // new units: a process of their own, so a question never waits behind them
  const freshEmbedder = () => {
    if (!freshProc) {
      const p = new EmbedProcess(model, 'fresh', log, () => {
        if (freshProc === p) freshProc = null;
      });
      freshProc = p;
    }
    return freshProc;
  };
  const fresh = [];         // unit numbers to embed at once
  const pending = new Set(); // queued or being embedded: a unit number's text never changes, so once is enough
  let backlog = [];         // unit numbers for the bulk embedder, newest first, consumed from the front
  let backlogAt = 0;
  let ordering = null;
  let bulk = null;
  let bulkIdle = null;
  let closed = false;
  let off = '';             // why vectors are off (the model did not load); the index then answers by words
  let bulkFails = 0;
  let bulkRetry = null;
  let ordered = false;      // the backlog has been worked out once
  let inFlight = 0;         // bulk batches sent and not yet stored
  let inFlightUnits = 0;
  // the longest the store held the index thread in one go (ms): adding vectors, a search's scan, ordering a chunk
  let maxHold = 0;
  let maxHoldWhat = '';
  const held = (t0, what) => {
    const ms = performance.now() - t0;
    if (ms > maxHold) {
      maxHold = ms;
      maxHoldWhat = what;
    }
  };
  const st = { embedded: 0, freshMs: 0, bulkDone: 0, bulkStarted: 0, bulkMs: 0, lastSearchMs: 0, lastEmbedMs: 0, errors: 0, lastError: '' };
  const err = (e) => {
    st.errors += 1;
    st.lastError = e.message;
    log(e.stack || e.message);
  };

  /* The share of live units the store holds (1 once the first build is done). */
  function coverage() {
    if (!ordered) return store.n ? 1 : 0;
    const left = backlog.length - backlogAt + inFlightUnits + fresh.length;
    if (!left) return 1;
    const held = store.n - store.deadCount();
    return held / Math.max(1, held + left);
  }

  /* A unit dropped while it was being embedded stays out. */
  function addAlive(nos, vecs) {
    const t0 = performance.now();
    const keep = nos.map((no, i) => i).filter((i) => units.alive(nos[i]));
    store.add(keep.map((i) => nos[i]), keep.map((i) => vecs[i]));
    held(t0, 'add');
  }

  /* Every live unit the store does not hold yet, newest first (by hour; units without a time count as newest). */
  function order() {
    if (ordering) return ordering;
    ordering = (async () => {
      const count = units.count();
      const hours = new Map();
      for (let s = 0; s < count; s += CHUNK) {
        const t0 = performance.now();
        for (let no = s; no < Math.min(count, s + CHUNK); no++) {
          if (store.has(no) || pending.has(no) || !units.alive(no)) continue;
          const i = units.info(no);
          if (!i) continue;
          const h = i.at ? Math.floor(i.at / 3600000) : Infinity;
          let l = hours.get(h);
          if (!l) hours.set(h, (l = []));
          l.push(no);
        }
        held(t0, 'backlog');
        await new Promise((r) => setImmediate(r));
      }
      const list = [];
      for (const h of [...hours.keys()].sort((a, b) => b - a)) for (const no of hours.get(h)) list.push(no);
      backlog = list;
      backlogAt = 0;
      ordering = null;
      ordered = true;
      pump();
    })().catch(err);
    return ordering;
  }

  let freshBusy = false;
  async function drainFresh() {
    if (freshBusy || closed) return;
    freshBusy = true;
    try {
      while (fresh.length && !closed) {
        const nos = fresh.splice(0, 8);
        try {
          const live = nos.filter((no) => units.alive(no));
          if (!live.length) continue;
          const t0 = Date.now();
          const texts = await units.texts(live);
          const keep = live.map((no, i) => [no, texts[i]]).filter(([, t]) => t);
          if (!keep.length) continue;
          const vecs = await freshEmbedder().embed(keep.map(([, t]) => t), false);
          addAlive(keep.map(([no]) => no), vecs);
          st.embedded += keep.length;
          st.freshMs = Date.now() - t0;
        } finally {
          for (const no of nos) pending.delete(no);
        }
      }
    } catch (e) {
      err(e);
    } finally {
      freshBusy = false;
    }
  }

  function startBulk() {
    st.bulkStarted = Date.now();
    bulk = new EmbedProcess(model, 'bulk', log, (b, code, sig) => {
      if (bulk === b) bulk = null;
      if (closed || (!code && !sig)) return;
      // a process that keeps failing is not started again at once: 10 s, then twice as long each time, up to 10 min
      bulkFails += 1;
      const wait = Math.min(600000, 10000 * 2 ** (bulkFails - 1));
      log(`bulk embedder exited with ${code === null ? sig : code}; starting again in ${wait / 1000} s`);
      bulkRetry = setTimeout(() => {
        bulkRetry = null;
        pump();
      }, wait);
      bulkRetry.unref();
    });
    bulk.ready.then(() => {
      bulkFails = 0;
    }, () => {});
    log(`bulk embedder started (pid ${bulk.child.pid}, ${bulk.how}, ${BULK_THREADS} threads) for ${backlog.length - backlogAt + inFlightUnits} units`);
  }

  /* Keeps the bulk embedder fed, BULK_IN_FLIGHT batches at a time, until the backlog is empty; then lets it go. */
  function pump() {
    if (closed || off || bulkRetry) return;
    while (backlogAt < backlog.length && inFlight < BULK_IN_FLIGHT) {
      const nos = [];
      while (nos.length < BULK_BATCH && backlogAt < backlog.length) {
        const no = backlog[backlogAt++];
        if (!store.has(no) && !pending.has(no) && units.alive(no)) nos.push(no);
      }
      for (const no of nos) pending.add(no);
      if (!nos.length) break;
      inFlight += 1;
      inFlightUnits += nos.length;
      if (!bulk) startBulk();
      clearTimeout(bulkIdle);
      const b = bulk;
      const t0 = Date.now();
      units.texts(nos).then((texts) => {
        const keep = nos.map((no, i) => [no, texts[i]]).filter(([, t]) => t);
        return keep.length ? b.embed(keep.map(([, t]) => t)).then((vecs) => {
          if (closed) return;
          addAlive(keep.map(([no]) => no), vecs);
          st.embedded += keep.length;
          st.bulkDone += keep.length;
          st.bulkMs += Date.now() - t0;
        }) : null;
      }).catch((e) => {
        err(e);
        // the batch goes back to the front, so a crashed embedder loses nothing
        backlog.splice(backlogAt, 0, ...nos);
      }).finally(() => {
        inFlight -= 1;
        inFlightUnits -= nos.length;
        for (const no of nos) pending.delete(no);
        if (backlog.length > 100000 && backlogAt > backlog.length / 2) {
          backlog = backlog.slice(backlogAt);
          backlogAt = 0;
        }
        pump();
      });
    }
    if (backlogAt >= backlog.length && bulk && !inFlight) {
      clearTimeout(bulkIdle);
      bulkIdle = setTimeout(() => {
        if (bulk && !inFlight && backlogAt >= backlog.length) {
          log(`bulk embedder done: ${st.bulkDone} units in ${Math.round((Date.now() - st.bulkStarted) / 1000)} s`);
          store.save(true);
          bulk.stop();
          bulk = null;
        }
      }, BULK_IDLE_MS);
      bulkIdle.unref();
    }
  }

  firstReady.then(() => order(), (e) => {
    off = `the model did not load: ${e.message.split('\n')[0]}`;
    log(`vectors off: ${off}`);
  });

  return {
    ready: () => firstReady.then(() => true),

    /* New units. What was just written ({ fresh: true } from the index, or by the unit's own time when it does not
       say; Flow's live state has none) is embedded at once by the fresh embedder; the rest (a first send from another
       machine, a backlog of agents' transcripts) goes to the front of the backlog, for the build process. */
    added(nos, { fresh: isFresh } = {}) {
      if (closed || !nos || !nos.length) return;
      const todo = nos.filter((no) => !store.has(no) && !pending.has(no));
      if (!todo.length) return;
      const now = Date.now();
      const recent = [];
      const older = [];
      for (const no of todo) {
        const i = units.info(no);
        // the index says whether the line was just written (fresh); without a word from it, the unit's own time decides
        const young = isFresh === undefined ? !i || !i.at || now - i.at < FRESH_AGE : isFresh;
        (todo.length <= FRESH && young ? recent : older).push(no);
      }
      if (recent.length) {
        for (const no of recent) pending.add(no);
        fresh.push(...recent);
        if (fresh.length > FRESH_MAX) {
          const over = fresh.splice(0, fresh.length - FRESH_MAX);
          for (const no of over) pending.delete(no);
          older.push(...over);
        }
        drainFresh();
      }
      if (older.length) {
        backlog.splice(backlogAt, 0, ...older);
        pump();
      }
    },

    dropped(nos) {
      if (closed || !nos || !nos.length) return;
      store.drop(nos);
    },

    async search({ text, vector }, k, allow) {
      if (off) throw new Error(`vectors off: ${off}`);
      const t0 = performance.now();
      let q;
      if (vector) q = Float32Array.from(vector);
      else {
        [q] = await thread.embed([String(text || '')], true);
        st.lastEmbedMs = performance.now() - t0;
      }
      const t1 = performance.now();
      const out = await store.search(q, k, allow || null, false);
      st.lastScanMs = performance.now() - t1;
      st.lastSearchMs = performance.now() - t0;
      return out;
    },

    /* The question's similarity to given units (Addendum C: the sentences of the top places), best first. */
    async similar({ text, vector }, nos) {
      const q = vector ? Float32Array.from(vector) : (await thread.embed([String(text || '')], true))[0];
      return store.scores(q, nos).sort((a, b) => b.score - a.score);
    },

    /* Reciprocal rank fusion (k = 60) of [wordList, vectorList], each [{ no, score }] best first. While the first
       build runs, the vector list comes from the newest units only: it counts in proportion to the share of units
       embedded, and what only it found joins once nine in ten are (s-ui measured hybrid below words alone with a
       nearly empty store). */
    fuse(lists, k) {
      const cover = coverage();
      const sc = new Map();
      (lists[0] || []).forEach((x, r) => sc.set(x.no, (sc.get(x.no) || 0) + 1 / (60 + r + 1)));
      for (const l of lists.slice(1)) {
        (l || []).forEach((x, r) => {
          if (cover < 0.9 && !sc.has(x.no)) return;
          sc.set(x.no, (sc.get(x.no) || 0) + cover / (60 + r + 1));
        });
      }
      return [...sc].sort((a, b) => b[1] - a[1]).slice(0, k).map(([no, score]) => ({ no, score }));
    },

    embed(texts, { query = false } = {}) {
      return thread.embed(texts.map(String), query);
    },

    status() {
      const left = backlog.length - backlogAt;
      return {
        ...(off ? { off } : {}),
        model,
        dims,
        units: store.n,
        dead: store.deadCount(),
        coverage: Math.round(coverage() * 1000) / 1000,
        backlog: left + inFlightUnits,
        fresh: fresh.length,
        building: !off && (!ordered || !!bulk || left > 0),
        bulk: bulk ? { pid: bulk.child.pid, how: bulk.how, threads: BULK_THREADS, inFlight, since: bulk.started } : null,
        query: { pid: thread.child.pid, threads: QUERY_THREADS },
        freshPid: freshProc ? freshProc.child.pid : null,
        bulkDone: st.bulkDone,
        embedded: st.embedded,
        diskBytes: store.bytes(),
        lastSearchMs: Math.round(st.lastSearchMs * 10) / 10,
        lastScanMs: Math.round((st.lastScanMs || 0) * 10) / 10,
        maxHoldMs: Math.round(Math.max(maxHold, store.maxHold) * 10) / 10,
        maxHoldWhere: maxHold >= store.maxHold ? maxHoldWhat : store.maxHoldWhat,
        lastEmbedMs: Math.round(st.lastEmbedMs * 10) / 10,
        freshMs: st.freshMs,
        errors: st.errors,
        lastError: st.lastError,
      };
    },

    /* Stops both embedders (a run in flight in them is simply cut off) and closes the files; resolves when the
       processes have exited. */
    close() {
      closed = true;
      clearTimeout(bulkIdle);
      clearTimeout(bulkRetry);
      const stops = [thread.stop()];
      if (bulk) stops.push(bulk.stop());
      if (freshProc) stops.push(freshProc.stop());
      store.close();
      return Promise.all(stops).then(() => undefined);
    },

    // for the evaluation: the same search with every live unit scored exactly
    exactSearch(q, k, allow) {
      return store.search(Float32Array.from(q), k, allow || null, true);
    },
  };
}

module.exports = { open, MODEL };
