'use strict';
// Before anything loads ONNX Runtime (the index's and the ranker's models, in worker threads): it would otherwise phone
// Microsoft a few seconds after a model loads. Only the real process environment reaches the library.
process.env.ORT_DISABLE_TELEMETRY = '1';
// Flow Ask's search as a service on the VM (ASK.md Addendum D): the index, the ranking, the answer and the records run
// here, on the same code Flow runs when Ask is on the Mac (Addendum E); Flow on the Mac sends the question and draws
// what comes back. Bound to the VM's Tailscale address only, every request carries the token (0600 on both machines).
//
//   POST /v1/ask     { question, thread, now, live, events, windows, state?, scroll?, pages?, files? } -> lines of JSON:
//                    { type: 'update', n, ...rank update, on: 'vm' } for each ordered list (s-rank), each followed by
//                    { type: 'places', n, places, prose, ... } (s-answer) for that list, then { type: 'end' }.
//   POST /v1/call    { method, args } -> { result }: query, passages, info, conversations, segments, df, suggest,
//                    places, status, indexDigest.
//   POST /v1/have    { files: [{ kind, rel, ino }] } -> { files: [{ kind, rel, to }] }: how far each Mac file is copied.
//   POST /v1/push    { roots?, files: [{ kind, rel, ino, from, to, lines } | { kind, rel, gone }] } (gzip) -> results.
//   POST /v1/live    { state?, scroll?, pages?, files? }: Flow's state on the Mac, between questions.
//   GET  /v1/hello   who this is and how it is doing.
//
// The Mac's transcripts are copied into askvm/mirror.js's files, which the index reads as the Mac's root (host 'mac')
// beside the VM's own ~/.claude (host 'claude-agents'). Going out, a copy's path becomes the Mac file's and the 'mac'
// mark goes, so on the Mac a result reads exactly as one from its own index.

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const zlib = require('zlib');
const { Mirror } = require('./mirror');
const { readToken, tokenOk, rewrite } = require('./wire');
const { applyDelta, windowsOf } = require('./state');

const BODY_MAX = 256 * 1024 * 1024;
const KEEP = 200;
const METHODS = new Set(['query', 'passages', 'embed', 'info', 'conversations', 'segments', 'df', 'suggest', 'places', 'status', 'indexDigest']);

function defaults() {
  const home = os.homedir();
  return {
    bind: '100.98.157.63',
    port: 7820,
    tokenFile: path.join(home, '.config', 'flow-ask', 'token'),
    dataDir: path.join(home, '.local', 'share', 'flow-ask'),
    claudeDir: path.join(home, '.claude'),
    codexDir: path.join(home, '.codex'),
    host: 'claude-agents',
    records: true,
  };
}

const pct = (list, p) => {
  if (!list.length) return null;
  const s = [...list].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))];
};

function readBody(req, max = BODY_MAX) {
  return new Promise((resolve, reject) => {
    const enc = String(req.headers['content-encoding'] || '');
    const src = enc === 'gzip' ? req.pipe(zlib.createGunzip()) : req;
    const parts = [];
    let n = 0;
    src.on('data', (c) => {
      n += c.length;
      if (n > max) {
        reject(Object.assign(new Error('request too large'), { status: 413 }));
        req.destroy();
        return;
      }
      parts.push(c);
    });
    src.on('end', () => {
      try {
        resolve(n ? JSON.parse(Buffer.concat(parts).toString('utf8')) : {});
      } catch (e) {
        reject(Object.assign(new Error(`not JSON: ${e.message}`), { status: 400 }));
      }
    });
    src.on('error', (e) => reject(Object.assign(e, { status: 400 })));
  });
}

/* One answer, gzipped when the Mac takes gzip (a list of places is ~10x smaller), every line flushed as it is written. */
function streamOut(req, res, status, type) {
  const gz = /\bgzip\b/.test(String(req.headers['accept-encoding'] || ''));
  res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store', ...(gz ? { 'content-encoding': 'gzip' } : {}) });
  // the headers go now: the Mac takes them as the sign the VM is there, before the answer is ready
  res.flushHeaders();
  if (!gz) return { write: (s) => res.write(s), end: () => res.end() };
  const z = zlib.createGzip({ level: 3 });
  z.pipe(res);
  return { write: (s) => { z.write(s); z.flush(zlib.constants.Z_SYNC_FLUSH); }, end: () => z.end() };
}

function sendJson(req, res, status, value) {
  const out = streamOut(req, res, status, 'application/json');
  out.write(JSON.stringify(value));
  out.end();
}

async function start(options) {
  const cfg = { ...defaults(), ...(options || {}) };
  const log = cfg.log || ((t) => console.error(`[flow-ask] ${new Date().toISOString()} ${t}`));
  const token = cfg.token || readToken(cfg.tokenFile);
  fs.mkdirSync(cfg.dataDir, { recursive: true, mode: 0o700 });
  const mirror = new Mirror({ dir: path.join(cfg.dataDir, 'mirror'), log });
  const macFile = path.join(cfg.dataDir, 'mac.json');
  let mac = { claude: '', codex: '' };
  try {
    mac = { ...mac, ...JSON.parse(fs.readFileSync(macFile, 'utf8')) };
  } catch (e) {
    if (e.code !== 'ENOENT') log(`ignored ${macFile}: ${e.message}`);
  }

  // Flow's state on the Mac as it last came (the index reads workspaces, windows, notes and pages from it).
  let state = { rev: null, doc: null };

  const sessions = require('../sessions');
  sessions.setClaudeDir(cfg.claudeDir);
  sessions.setCodexDir(cfg.codexDir);
  sessions.setCacheDir(path.join(cfg.dataDir, 'index'));
  sessions.setHost(cfg.host);
  sessions.setRoots(mirror.roots('mac'));
  sessions.setStateFile('', () => state);
  const rank = require('../rank/flow').create({ search: sessions, log });
  const answer = require('../answer');
  // the fork tree (s-tree) reads the VM's conversations and the Mac's copies; the Mac's members carry no host
  let tree = null;
  if (fs.existsSync(path.join(__dirname, '..', 'forktree.js'))) {
    tree = require('../forktree');
    tree.start({ roots: [{ dir: path.join(cfg.claudeDir, 'projects'), host: cfg.host }, { dir: path.join(mirror.dir, 'claude', 'projects'), host: '' }], cacheDir: path.join(cfg.dataDir, 'tree'), delay: 0, share: 1 })
      .catch((e) => log(`the fork tree did not start: ${e.stack || e}`));
  }
  const deps = { passages: sessions.passages, embed: sessions.embed, sentences: (q) => sessions.query(q), ...(tree ? { tree } : {}) };
  let digests = null;
  if (cfg.records && fs.existsSync(path.join(__dirname, '..', 'digests.js'))) {
    digests = require('../digests');
    digests.setCacheDir(path.join(cfg.dataDir, 'digests'));
    // the copies are mostly holes, which the records' pace would count as bytes read
    digests.start({ share: 1, rate: 1e12 }).catch((e) => log(`records did not start: ${e.stack || e}`));
  }

  /* A copy's path -> the Mac file it copies. */
  const toMac = (file) => {
    const r = mirror.relOf(file);
    if (!r || !mac[r.kind]) return null;
    return r.kind === 'claude' ? path.posix.join(mac.claude, 'projects', r.rel) : path.posix.join(mac.codex, r.rel);
  };
  /* A Mac file -> its copy here. */
  const fromMac = (file) => {
    for (const kind of ['claude', 'codex']) {
      const top = kind === 'claude' ? `${mac.claude}/projects/` : `${mac.codex}/`;
      if (mac[kind] && file.startsWith(top)) {
        try {
          return mirror.pathOf(kind, file.slice(top.length));
        } catch (e) {
          return null;
        }
      }
    }
    return null;
  };
  const out = (v) => rewrite(v, toMac, 'mac');

  const timings = { ask: [], first: [], final: [], places: [], call: [] };
  const note = (k, ms) => {
    timings[k].push(ms);
    if (timings[k].length > KEEP) timings[k].shift();
  };
  const counts = { asks: 0, calls: 0, pushes: 0, lines: 0, bytesIn: 0, denied: 0 };

  async function applyLive(x) {
    if (!x || typeof x !== 'object') return;
    if (x.state && typeof x.state === 'object') {
      const s = x.state;
      if (s.doc && typeof s.doc === 'object') state = { rev: s.rev, doc: s.doc };
      else if (s.delta) {
        if (state.rev == null || s.base !== state.rev) throw Object.assign(new Error('state base differs'), { status: 409, code: 'state-base', have: state.rev });
        state = { rev: s.rev, doc: applyDelta(state.doc, s.delta) };
      }
    }
    const jobs = [];
    for (const sc of Array.isArray(x.scroll) ? x.scroll : []) jobs.push(sessions.scrollText(sc));
    for (const p of Array.isArray(x.pages) ? x.pages : []) jobs.push(sessions.pageText(p));
    for (const f of Array.isArray(x.files) ? x.files : []) jobs.push(sessions.fileText(f));
    await Promise.all(jobs);
  }

  async function call(method, args) {
    const a = Array.isArray(args) ? args : [];
    switch (method) {
      case 'query': {
        const o = a[0] && typeof a[0] === 'object' ? { ...a[0] } : {};
        await applyLive({ state: o.state, scroll: o.scroll, pages: o.pages, files: o.files });
        delete o.state; delete o.scroll; delete o.pages; delete o.files;
        return sessions.query(o);
      }
      case 'places': {
        const req = rewrite(a[0] && typeof a[0] === 'object' ? a[0] : {}, fromMac, null);
        if (!req.windows) req.windows = windowsOf(state.doc);
        return answer.places(req, deps);
      }
      case 'embed': return (await sessions.embed(a[0])).map((v) => Array.from(v));
      case 'status': return status();
      default: return sessions[method](...a);
    }
  }

  async function status() {
    const mem = process.memoryUsage();
    return {
      service: 'flow-ask', host: cfg.host, pid: process.pid, upMs: Math.round(process.uptime() * 1000),
      rssMB: Math.round(mem.rss / 1048576), heapMB: Math.round(mem.heapUsed / 1048576),
      mac, stateRev: state.rev, counts,
      ms: Object.fromEntries(Object.entries(timings).map(([k, v]) => [k, { n: v.length, p50: pct(v, 50), p95: pct(v, 95) }])),
      mirror: await mirror.usage(),
      index: await sessions.info().catch((e) => ({ error: e.message })),
      records: digests ? await digests.status() : null,
    };
  }

  async function ask(req, res, body) {
    const t0 = Date.now();
    counts.asks += 1;
    const o = streamOut(req, res, 200, 'application/x-ndjson');
    let closed = false;
    const send = (v) => {
      if (!closed) o.write(`${JSON.stringify(v)}\n`);
    };
    try {
      await applyLive(body);
    } catch (e) {
      if (e.code !== 'state-base') throw e;
      // the question goes on with the state this copy has; the Mac sends the whole document next
      send({ type: 'state', stale: true, have: state.rev });
      await applyLive({ ...body, state: null });
    }
    const input = require('../rank/flow').inputOf({ ...body, live: body.live || state.doc || undefined });
    delete input.image;
    const windows = body.windows && typeof body.windows === 'object' ? body.windows : windowsOf(state.doc);
    let n = 0;
    let placing = Promise.resolve();
    let finish = null;
    const done = new Promise((resolve) => {
      finish = resolve;
    });
    const h = rank.run(input, (u) => {
      const k = n++;
      if (k === 0) note('first', Date.now() - t0);
      send({ type: 'update', n: k, ...out(JSON.parse(JSON.stringify(u))), on: 'vm' });
      if (u.final) note('final', Date.now() - t0);
      if (!u.error && Array.isArray(u.results)) {
        placing = placing.then(async () => {
          if (closed) return;
          const p0 = Date.now();
          try {
            const r = await answer.places({ question: input.question, thread: input.thread, results: u.results, windows }, deps);
            note('places', Date.now() - p0);
            send({ type: 'places', n: k, ...(u.final ? { final: true } : {}), ...out(r), ms: Date.now() - p0 });
          } catch (e) {
            log(`places failed: ${e.stack || e}`);
            send({ type: 'places', n: k, ...(u.final ? { final: true } : {}), error: e.message });
          }
        });
      }
      if (u.final) placing.then(finish);
    });
    res.on('close', () => {
      if (!closed) {
        // the Mac let go (Esc, a new question): the run stops and its answer is not written
        closed = true;
        h.stop();
        finish();
      }
    });
    await done;
    note('ask', Date.now() - t0);
    send({ type: 'end', ms: Date.now() - t0 });
    closed = true;
    o.end();
  }

  async function push(body) {
    counts.pushes += 1;
    if (body.roots && typeof body.roots === 'object') {
      const next = { claude: String(body.roots.claude || mac.claude || ''), codex: String(body.roots.codex || mac.codex || '') };
      if (next.claude !== mac.claude || next.codex !== mac.codex) {
        mac = next;
        fs.writeFileSync(`${macFile}.tmp`, JSON.stringify(mac), { mode: 0o600 });
        fs.renameSync(`${macFile}.tmp`, macFile);
      }
    }
    const files = Array.isArray(body.files) ? body.files : [];
    const results = await Promise.all(files.map(async (f) => {
      try {
        const r = await mirror.write(f);
        counts.lines += Array.isArray(f.lines) ? f.lines.length : 0;
        return { kind: f.kind, rel: f.rel, ...r };
      } catch (e) {
        if (!e.status) log(`copy of ${f.kind} ${f.rel} failed: ${e.stack || e}`);
        return { kind: f.kind, rel: f.rel, error: e.message };
      }
    }));
    return { files: results };
  }

  const server = http.createServer(async (req, res) => {
    const t0 = Date.now();
    try {
      const auth = String(req.headers.authorization || '');
      if (!auth.startsWith('Bearer ') || !tokenOk(auth.slice(7), token)) {
        counts.denied += 1;
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end('{"error":"no or wrong token"}');
        return;
      }
      const url = new URL(req.url, 'http://x');
      if (req.method === 'GET' && url.pathname === '/v1/hello') return sendJson(req, res, 200, { service: 'flow-ask', host: cfg.host, pid: process.pid, stateRev: state.rev, mac });
      if (req.method !== 'POST') return sendJson(req, res, 405, { error: 'POST only' });
      const body = await readBody(req);
      if (url.pathname === '/v1/ask') return await ask(req, res, body);
      if (url.pathname === '/v1/call') {
        if (!METHODS.has(body.method)) return sendJson(req, res, 400, { error: `no method ${body.method}` });
        counts.calls += 1;
        const o = streamOut(req, res, 200, 'application/json');
        let v;
        try {
          v = { result: out(await call(body.method, body.args)) };
        } catch (e) {
          if (!e.status) log(`${body.method}: ${e.stack || e}`);
          v = { error: e.message, ...(e.code ? { code: e.code } : {}), ...(e.have !== undefined ? { have: e.have } : {}) };
        }
        note('call', Date.now() - t0);
        o.write(JSON.stringify(v));
        return o.end();
      }
      if (url.pathname === '/v1/have') return sendJson(req, res, 200, { files: mirror.have(body.files), mac });
      if (url.pathname === '/v1/push') return sendJson(req, res, 200, await push(body));
      if (url.pathname === '/v1/live') {
        await applyLive(body);
        return sendJson(req, res, 200, { ok: true, stateRev: state.rev });
      }
      return sendJson(req, res, 404, { error: 'no such path' });
    } catch (e) {
      if (!e.status) log(`${req.method} ${req.url}: ${e.stack || e}`);
      if (res.headersSent) {
        res.destroy(e);
        return;
      }
      sendJson(req, res, e.status || 500, { error: e.message, ...(e.code ? { code: e.code } : {}), ...(e.have !== undefined ? { have: e.have } : {}) });
    }
  });
  server.keepAliveTimeout = 10 * 60 * 1000;
  server.headersTimeout = 60 * 1000;
  server.requestTimeout = 0;
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(cfg.port, cfg.bind, resolve);
  });
  server.on('connection', (s) => s.setNoDelay(true));
  const addr = server.address();
  log(`listening on ${addr.address}:${addr.port}, Mac copies in ${mirror.dir}`);
  // the index starts reading now, not at the first question
  sessions.info().catch((e) => log(`index: ${e.message}`));
  rank.warm().catch((e) => log(`ranker warm: ${e.message}`));

  async function close() {
    await new Promise((resolve) => server.close(resolve));
    server.closeAllConnections();
    if (digests) digests.stop();
    if (tree) await tree.stop();
    rank.close();
    mirror.shutdown();
    sessions.stop();
  }
  return { url: `http://${addr.address}:${addr.port}`, port: addr.port, close, status, mirror };
}

function argsOf(argv) {
  const o = {};
  for (let i = 0; i < argv.length; i++) {
    const m = /^--([a-zA-Z]+)$/.exec(argv[i]);
    if (m) o[m[1]] = argv[++i];
  }
  return o;
}

if (require.main === module) {
  const a = argsOf(process.argv.slice(2));
  let cfg = {};
  if (a.config) cfg = JSON.parse(fs.readFileSync(a.config, 'utf8'));
  for (const k of ['bind', 'tokenFile', 'dataDir', 'claudeDir', 'codexDir', 'host']) if (a[k]) cfg[k] = a[k];
  if (a.port) cfg.port = Number(a.port);
  start(cfg).then((s) => {
    const stop = () => s.close().then(() => process.exit(0), (e) => {
      console.error(e);
      process.exit(1);
    });
    process.on('SIGTERM', stop);
    process.on('SIGINT', stop);
  }, (e) => {
    console.error(`[flow-ask] could not start: ${e.stack || e}`);
    process.exit(1);
  });
}

module.exports = { start, defaults };
