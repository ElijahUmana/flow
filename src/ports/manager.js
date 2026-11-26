'use strict';
// Flow's port manager. It holds no TCP port until a program asks: `lease` hands out a free port, `callback` opens a
// fixed sign-in port only while a login waits and forwards each request to that program's own port by its `state`.
// Run as `ELECTRON_RUN_AS_NODE=1 <Flow binary> <app>/src/ports/manager.js [--socket P] [--app P] [--private]
// [--launchd LABEL --plist P]`. Everything is required up front: an install moves the bundle this runs from aside.

const { execFile, spawn } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const net = require('net');
const path = require('path');
const client = require('./client');
const sys = require('./system');

const VERSION = 1;
const MAX_LINE = 1 << 20;
const MAX_TTL = 86400;

function arg(name) {
  const i = process.argv.indexOf(name);
  return i > 0 && i + 1 < process.argv.length ? process.argv[i + 1] : null;
}
function envMs(name, dflt) {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v > 0 ? v : dflt;
}

const SOCKET = path.resolve(arg('--socket') || client.socketPath());
const DIR = path.dirname(SOCKET);
const STEM = path.join(DIR, path.basename(SOCKET).replace(/\.sock$/, ''));
const LOCK = `${STEM}.lock`;
const STATE = `${STEM}.state.json`;
const LOG = `${STEM}.log`;
const MARKER = path.join(DIR, '.flow-ports');
const APP = arg('--app') ? path.resolve(arg('--app')) : null;
const LABEL = arg('--launchd');
const PLIST = arg('--plist');
const PRIVATE = process.argv.includes('--private');
const LAUNCHCTL = process.env.FLOW_PORTS_LAUNCHCTL || '/bin/launchctl';
const POLL_MS = envMs('FLOW_PORTS_POLL_MS', 1000);
const WATCH_MS = envMs('FLOW_PORTS_WATCH_MS', 30000);
const GONE_MS = envMs('FLOW_PORTS_GONE_MS', 10 * 60000);
const IDLE_MS = envMs('FLOW_PORTS_IDLE_MS', 60000);
const INSTALLERS = new RegExp(process.env.FLOW_PORTS_INSTALLERS || 'install-on-quit|flow-passkey-install|flow-passkey-guard|mac-finish');
const SOURCES = ['manager.js', 'system.js', 'client.js'].map((f) => path.join(__dirname, f));

const leases = new Map();      // id -> { lease, port, pid, start, name, at }
const hooks = new Map();       // port -> { port, servers, regs: Map(state -> reg), inflight }
const closingPorts = new Map(); // port -> Promise, while a hook's listeners close
const conns = new Set();
let control = null;            // the Unix socket server
let controlIno = null;
let bound = null;              // where it listens: SOCKET, or a short path linked from SOCKET when SOCKET is too long
let ownShortDir = null;        // a folder made because the usual short folder is not this user's
let ownFolder = false;
let myStart = null;
let stopping = false;
let missingSince = null;
let idleSince = null;
let pendingHash = null;
const startHash = hashSources();

// ---------- log ----------

function log(msg) {
  const line = `${new Date().toISOString()} [${process.pid}] ${msg}\n`;
  process.stderr.write(line);
  try {
    if (fs.statSync(LOG).size > 1 << 20) fs.renameSync(LOG, `${LOG}.1`);
  } catch (e) {
    if (e.code !== 'ENOENT') process.stderr.write(`could not rotate ${LOG}: ${e.message}\n`);
  }
  try {
    fs.appendFileSync(LOG, line, { mode: 0o600 });
  } catch (e) {
    process.stderr.write(`could not write ${LOG}: ${e.message}\n`);
  }
}

// ---------- folder, lock, socket ----------

function prepareFolder() {
  if (!fs.existsSync(DIR)) {
    fs.mkdirSync(DIR, { recursive: true, mode: 0o700 });
    fs.writeFileSync(MARKER, 'made by the Flow port manager, removed with it\n', { mode: 0o600 });
  }
  // a folder someone else made (FLOW_PORTS_SOCKET pointing anywhere) is used as it is and never removed
  ownFolder = fs.existsSync(MARKER) || DIR === path.dirname(client.defaultSocket());
  if (ownFolder) fs.chmodSync(DIR, 0o700);
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

async function liveManager(lock) {
  if (!lock || !Number.isInteger(lock.pid) || lock.pid === process.pid || !sys.alive(lock.pid)) return false;
  if (!lock.start) return true;
  return (await sys.startTime(lock.pid)) === lock.start;
}

// O_EXCL create; a lock whose manager is gone is renamed aside under our own name first, so of two managers taking
// over the same stale lock only one gets it.
async function takeLock() {
  const body = JSON.stringify({ pid: process.pid, start: myStart, at: Date.now(), socket: SOCKET }) + '\n';
  for (let attempt = 0; attempt < 8; attempt++) {
    try {
      fs.writeFileSync(LOCK, body, { flag: 'wx', mode: 0o600 });
      return { ok: true };
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
    }
    const held = readJson(LOCK);
    if (await liveManager(held)) return { ok: false, pid: held.pid };
    const aside = `${LOCK}.stale-${process.pid}`;
    try {
      fs.renameSync(LOCK, aside);
    } catch (e) {
      if (e.code === 'ENOENT') continue;
      throw e;
    }
    const moved = readJson(aside);
    if (await liveManager(moved)) {
      // it was written between our read and the rename: give it back
      try {
        fs.linkSync(aside, LOCK);
      } catch (e) {
        if (e.code !== 'EEXIST') throw e;
      }
      fs.unlinkSync(aside);
      return { ok: false, pid: moved.pid };
    }
    fs.unlinkSync(aside);
  }
  return { ok: false, pid: null };
}

function releaseLock() {
  const held = readJson(LOCK);
  if (held && held.pid === process.pid) fs.rmSync(LOCK, { force: true });
}

// SOCKET is too long for a socket address (a long home): listen at its short path in this user's short folder, which
// every client works out from SOCKET alone; SOCKET becomes a link to it.
function shortAddress() {
  const dir = client.shortDir();
  try {
    fs.mkdirSync(dir, { mode: 0o700 });
  } catch (e) {
    if (e.code !== 'EEXIST') throw e;
  }
  const st = fs.lstatSync(dir);
  if (st.isDirectory() && st.uid === process.getuid()) {
    if ((st.mode & 0o777) !== 0o700) fs.chmodSync(dir, 0o700);
    return path.join(dir, client.shortName(SOCKET));
  }
  // another user made it, or it is a link: a fresh folder of our own, which clients find through the link at SOCKET
  if (!ownShortDir || !fs.existsSync(ownShortDir)) {
    ownShortDir = fs.mkdtempSync(`${dir}-`);
    log(`${dir} is not this user's own folder; listening in ${ownShortDir}`);
  }
  return path.join(ownShortDir, client.shortName(SOCKET));
}

function linkSocket() {
  const tmp = `${SOCKET}.${process.pid}.link`;
  fs.rmSync(tmp, { force: true });
  fs.symlinkSync(bound, tmp);
  fs.renameSync(tmp, SOCKET);
}

function listenControl() {
  bound = client.fits(SOCKET) ? SOCKET : shortAddress();
  fs.rmSync(bound, { force: true });
  const server = net.createServer(onConnection);
  return new Promise((resolve, reject) => {
    const old = process.umask(0o177);
    server.once('error', (e) => {
      process.umask(old);
      reject(e);
    });
    server.listen(bound, () => {
      process.umask(old);
      fs.chmodSync(bound, 0o600);
      control = server;
      controlIno = fs.statSync(bound).ino;
      if (bound !== SOCKET) linkSocket();
      resolve();
    });
  });
}

function closeControl() {
  if (control) control.close();
  control = null;
  for (const c of conns) c.destroy();
  try {
    if (controlIno != null && fs.statSync(bound).ino === controlIno) fs.rmSync(bound, { force: true });
  } catch (e) {
    if (e.code !== 'ENOENT') log(`could not remove ${bound}: ${e.message}`);
  }
  if (bound && bound !== SOCKET) {
    try {
      if (fs.readlinkSync(SOCKET) === bound) fs.rmSync(SOCKET, { force: true });
    } catch (e) {
      if (e.code !== 'ENOENT' && e.code !== 'EINVAL') log(`could not remove ${SOCKET}: ${e.message}`);
    }
    if (ownShortDir) fs.rmSync(ownShortDir, { recursive: true, force: true });
    ownShortDir = null;
  }
  controlIno = null;
}

// ---------- persistence ----------

function allRegs() {
  const out = [];
  for (const hook of hooks.values()) out.push(...hook.regs.values());
  return out;
}

function save() {
  const doc = {
    v: 1,
    leases: [...leases.values()],
    callbacks: allRegs().map(({ timer, ...r }) => r),
  };
  const tmp = `${STATE}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(doc) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, STATE);
  } catch (e) {
    log(`could not save ${STATE}: ${e.message}`);
  }
}

async function restore() {
  let doc;
  try {
    doc = JSON.parse(fs.readFileSync(STATE, 'utf8'));
  } catch (e) {
    if (e.code !== 'ENOENT') log(`${STATE} unreadable, starting empty: ${e.message}`);
    return;
  }
  const saved = [...(doc.leases || []), ...(doc.callbacks || [])];
  const ids = await sys.identities(saved.map((x) => x.pid));
  const same = (x) => {
    const id = ids.get(x.pid);
    return id && !id.zombie && (!x.start || id.start === x.start) && sys.alive(x.pid);
  };
  for (const l of doc.leases || []) {
    if (same(l) && !leaseOnPort(l.port)) leases.set(l.lease, l);
  }
  for (const r of doc.callbacks || []) {
    if (!same(r) || r.expires <= Date.now()) continue;
    let hook = hooks.get(r.port);
    if (!hook) {
      const o = await openHook(r.port);
      if (!o.ok) {
        log(`a waiting sign-in on port ${r.port} for pid ${r.pid} is dropped: ${o.error}${o.holder ? ` (pid ${o.holder.pid})` : ''}`);
        continue;
      }
      hook = o.hook;
    }
    hook.regs.set(r.state, r);
    arm(r);
  }
  const back = allRegs().length;
  if (leases.size || back) log(`restored ${leases.size} lease(s) and ${back} waiting sign-in(s)`);
  save();
}

// ---------- ports ----------

const validPort = (p) => Number.isInteger(p) && p > 0 && p < 65536;

function leaseOnPort(port) {
  for (const l of leases.values()) if (l.port === port) return l;
  return null;
}

function answers(host, port) {
  return new Promise((resolve) => {
    const s = net.connect({ host, port });
    const done = (v) => {
      s.destroy();
      resolve(v);
    };
    s.setTimeout(1000, () => done(true));
    s.once('connect', () => done(true));
    s.once('error', () => done(false));
  });
}

function listenOn(server, host, port) {
  return new Promise((resolve) => {
    const onError = (e) => resolve(e);
    server.once('error', onError);
    server.listen({ host, port, exclusive: true }, () => {
      server.removeListener('error', onError);
      resolve(null);
    });
  });
}

async function bindable(port) {
  const s = net.createServer();
  const e = await listenOn(s, '127.0.0.1', port);
  if (e) return false;
  await new Promise((r) => s.close(r));
  return true;
}

async function freshPort() {
  const s = net.createServer();
  const e = await listenOn(s, '127.0.0.1', 0);
  if (e) throw e;
  const port = s.address().port;
  await new Promise((r) => s.close(r));
  return port;
}

async function portFree(port) {
  if (leaseOnPort(port) || hooks.has(port) || closingPorts.has(port)) return false;
  if ((await answers('127.0.0.1', port)) || (await answers('::1', port))) return false;
  return bindable(port);
}

async function holderOf(port) {
  const list = (await sys.listeners({ port })).filter((l) => l.pid !== process.pid);
  const known = list.find((l) => l.pid) || list[0];
  return known ? { pid: known.pid, command: known.command } : { pid: null, command: null };
}

// ---------- the control protocol ----------

let queue = Promise.resolve();
function exclusive(fn) {
  const run = queue.then(fn, fn);
  queue = run.catch(() => {});
  return run;
}

async function opLease(req) {
  const { pid } = req;
  if (!Number.isInteger(pid) || pid <= 0) return { ok: false, error: 'bad pid' };
  if (req.port != null && req.port !== 0 && !validPort(req.port)) return { ok: false, error: 'bad port' };
  if (!sys.alive(pid)) return { ok: false, error: 'no such pid' };
  const start = await sys.startTime(pid);
  let port = null;
  if (req.port && (await portFree(req.port))) port = req.port;
  for (let i = 0; port == null && i < 64; i++) {
    const p = await freshPort();
    if (await portFree(p)) port = p;
  }
  if (port == null) return { ok: false, error: 'no free port' };
  const id = crypto.randomBytes(8).toString('hex');
  const name = req.name == null ? '' : String(req.name).slice(0, 200);
  leases.set(id, { lease: id, port, pid, start, name, at: Date.now() });
  save();
  log(`lease ${id}: port ${port} for pid ${pid}${name ? ` (${name})` : ''}`);
  return { ok: true, port, lease: id };
}

function dropLease(l, why) {
  if (leases.get(l.lease) !== l) return;
  leases.delete(l.lease);
  save();
  log(`lease ${l.lease} (port ${l.port}) ${why}`);
}

function opRelease(req) {
  const l = typeof req.lease === 'string' ? leases.get(req.lease) : null;
  if (!l) return { ok: false, error: 'no such lease' };
  dropLease(l, 'released');
  return { ok: true };
}

async function opCallback(req) {
  const { port, state, forward, pid } = req;
  const ttl = req.ttl == null ? 600 : req.ttl;
  if (!validPort(port)) return { ok: false, error: 'bad port' };
  if (typeof state !== 'string' || !state || state.length > 4096) return { ok: false, error: 'bad state' };
  if (!validPort(forward)) return { ok: false, error: 'bad forward' };
  if (!Number.isInteger(pid) || pid <= 0) return { ok: false, error: 'bad pid' };
  if (typeof ttl !== 'number' || !(ttl > 0) || ttl > MAX_TTL) return { ok: false, error: 'bad ttl' };
  if (req.path != null && (typeof req.path !== 'string' || !req.path.startsWith('/'))) return { ok: false, error: 'bad path' };
  if (!sys.alive(pid)) return { ok: false, error: 'no such pid' };
  let hook = hooks.get(port);
  const existing = hook && hook.regs.get(state);
  if (existing && existing.pid !== pid) return { ok: false, error: 'state in use' };
  if (!hook) {
    const l = leaseOnPort(port);
    if (l) {
      const command = (await sys.commands([l.pid])).get(l.pid) || null;
      return { ok: false, error: 'held', holder: { pid: l.pid, command, lease: l.lease } };
    }
    const o = await openHook(port);
    if (!o.ok) return o;
    hook = o.hook;
  }
  const start = await sys.startTime(pid);
  if (existing) clearTimeout(existing.timer);
  const now = Date.now();
  const reg = { state, port, path: req.path == null ? null : req.path, forward, pid, start, at: now, expires: now + ttl * 1000 };
  hook.regs.set(state, reg);
  arm(reg);
  save();
  log(`sign-in waiting on port ${port} for pid ${pid}, forwarded to port ${forward}, for ${ttl} s`);
  return { ok: true };
}

function opDone(req) {
  if (typeof req.state !== 'string' || !req.state) return { ok: false, error: 'bad state' };
  const found = allRegs().filter((r) => r.state === req.state);
  if (!found.length) return { ok: false, error: 'no such state' };
  for (const r of found) removeReg(r, 'is done');
  return { ok: true };
}

async function opWho(req) {
  if (!validPort(req.port)) return { ok: false, error: 'bad port' };
  const l = leaseOnPort(req.port);
  const list = await sys.listeners({ port: req.port });
  const h = list.find((x) => x.pid) || list[0];
  if (h) return { ok: true, holder: { pid: h.pid, command: h.command, lease: l ? l.lease : null } };
  if (l) return { ok: true, holder: { pid: l.pid, command: (await sys.commands([l.pid])).get(l.pid) || null, lease: l.lease } };
  return { ok: true, holder: null };
}

async function opList() {
  const found = await sys.listeners();
  const regs = allRegs();
  const cmds = await sys.commands([...leases.values()].map((l) => l.pid).concat(regs.map((r) => r.pid)));
  const leaseOf = new Map([...leases.values()].map((l) => [l.port, l.lease]));
  return {
    ok: true,
    listeners: found.map((x) => ({ port: x.port, address: x.address, pid: x.pid, command: x.command, lease: leaseOf.get(x.port) || null })),
    leases: [...leases.values()].map((l) => ({ lease: l.lease, port: l.port, pid: l.pid, name: l.name, command: cmds.get(l.pid) || null, at: l.at })),
    callbacks: regs.map((r) => ({ port: r.port, path: r.path, pid: r.pid, command: cmds.get(r.pid) || null, forward: r.forward, at: r.at, expires: r.expires })),
  };
}

const OPS = {
  hello: () => ({ ok: true, version: VERSION, pid: process.pid }),
  lease: (req) => exclusive(() => opLease(req)),
  release: (req) => exclusive(() => opRelease(req)),
  callback: (req) => exclusive(() => opCallback(req)),
  done: (req) => exclusive(() => opDone(req)),
  who: opWho,
  list: opList,
};

async function answer(line) {
  let req;
  try {
    req = JSON.parse(line);
  } catch {
    return { ok: false, error: 'bad json' };
  }
  if (!req || typeof req !== 'object' || Array.isArray(req)) return { ok: false, error: 'bad json' };
  const op = Object.prototype.hasOwnProperty.call(OPS, req.op) ? OPS[req.op] : null;
  if (!op) return { ok: false, error: 'unknown op' };
  try {
    return await op(req);
  } catch (e) {
    log(`${req.op} failed: ${e.stack || e.message}`);
    return { ok: false, error: e.message };
  }
}

function onConnection(sock) {
  conns.add(sock);
  idleSince = null;
  let buf = '';
  let chain = Promise.resolve();
  sock.setEncoding('utf8');
  sock.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      if (!line.trim()) continue;
      chain = chain.then(() => answer(line)).then((a) => {
        if (!sock.destroyed) sock.write(JSON.stringify(a) + '\n');
      });
    }
    if (buf.length > MAX_LINE) {
      buf = '';
      chain = chain.then(() => sock.end(JSON.stringify({ ok: false, error: 'line too long' }) + '\n'));
    }
  });
  sock.on('error', (e) => {
    if (e.code !== 'ECONNRESET' && e.code !== 'EPIPE') log(`control connection: ${e.message}`);
  });
  sock.on('close', () => conns.delete(sock));
}

// ---------- sign-in ports ----------

function page(res, status, heading, text) {
  const body = `<!doctype html><meta charset="utf-8"><title>${heading}</title>
<style>
  :root { color-scheme: light dark; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center;
         font: 14px/1.5 -apple-system, BlinkMacSystemFont, sans-serif; background: Canvas; color: CanvasText; }
  main { max-width: 46rem; padding: 2rem; }
  h1 { font-size: 1.25rem; margin: 0 0 .5rem; }
  p { margin: 0; opacity: .75; }
</style>
<main><h1>${heading}</h1><p>${text}</p></main>
`;
  res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'content-length': Buffer.byteLength(body) });
  res.end(body);
}

function onSignIn(hook, req, res) {
  let url;
  try {
    url = new URL(req.url, 'http://localhost');
  } catch {
    page(res, 400, 'this is not a sign-in address', `port ${hook.port} only answers sign-ins that come back to it.`);
    return;
  }
  const state = url.searchParams.get('state');
  const reg = state != null ? hook.regs.get(state) : null;
  if (!reg || (reg.path && reg.path !== url.pathname)) {
    page(res, 404, 'no sign-in is waiting on this port', `nothing on port ${hook.port} is waiting for this sign-in. start it again from the program that asked for it.`);
    return;
  }
  forward(hook, reg, req, res);
}

// The request goes on unchanged (method, path and query, raw headers, body) and the answer comes back unchanged.
function forward(hook, reg, req, res) {
  hook.inflight++;
  let ended = false;
  const end = () => {
    if (ended) return;
    ended = true;
    hook.inflight--;
    maybeClose(hook);
  };
  res.on('close', end);
  const up = http.request({ host: '127.0.0.1', port: reg.forward, method: req.method, path: req.url, headers: req.rawHeaders, setHost: false, agent: false });
  up.on('response', (ur) => {
    res.writeHead(ur.statusCode, ur.statusMessage, ur.rawHeaders);
    ur.pipe(res);
    ur.on('error', () => res.destroy());
  });
  up.on('error', (e) => {
    if (res.headersSent) {
      res.destroy();
      return;
    }
    log(`sign-in on port ${hook.port} could not reach port ${reg.forward} (pid ${reg.pid}): ${e.code || e.message}`);
    page(res, 502, 'the sign-in could not be handed over', `the program waiting for it on port ${hook.port} did not answer. start the sign-in again from it.`);
  });
  req.on('error', () => up.destroy());
  req.pipe(up);
}

async function openHook(port) {
  const waiting = closingPorts.get(port);
  if (waiting) await waiting;
  if ((await answers('127.0.0.1', port)) || (await answers('::1', port))) return { ok: false, error: 'held', holder: await holderOf(port) };
  const hook = { port, servers: [], regs: new Map(), inflight: 0 };
  const handler = (req, res) => onSignIn(hook, req, res);
  const v4 = http.createServer(handler);
  const e4 = await listenOn(v4, '127.0.0.1', port);
  if (e4) {
    if (e4.code === 'EADDRINUSE') return { ok: false, error: 'held', holder: await holderOf(port) };
    if (e4.code === 'EACCES') return { ok: false, error: 'denied' };
    return { ok: false, error: e4.message };
  }
  hook.servers.push(v4);
  const v6 = http.createServer(handler);
  const e6 = await listenOn(v6, '::1', port);
  if (!e6) hook.servers.push(v6);
  else if (!['EADDRNOTAVAIL', 'EAFNOSUPPORT', 'EINVAL', 'ENOTSUP', 'EPROTONOSUPPORT'].includes(e6.code)) {
    await new Promise((r) => v4.close(r));
    if (e6.code === 'EADDRINUSE') return { ok: false, error: 'held', holder: await holderOf(port) };
    return { ok: false, error: e6.message };
  }
  hooks.set(port, hook);
  log(`listening on port ${port} (${hook.servers.length === 2 ? '127.0.0.1 and ::1' : '127.0.0.1; this machine has no ::1'})`);
  return { ok: true, hook };
}

function arm(reg) {
  clearTimeout(reg.timer);
  reg.timer = setTimeout(() => removeReg(reg, 'expired'), Math.max(0, reg.expires - Date.now()));
}

function removeReg(reg, why) {
  const hook = hooks.get(reg.port);
  if (!hook || hook.regs.get(reg.state) !== reg) return;
  clearTimeout(reg.timer);
  hook.regs.delete(reg.state);
  save();
  log(`sign-in on port ${reg.port} for pid ${reg.pid} ${why}`);
  maybeClose(hook);
}

function closeHook(hook) {
  hooks.delete(hook.port);
  const closed = Promise.all(hook.servers.map((s) => new Promise((r) => {
    s.close(r);
    s.closeAllConnections();
  })));
  closingPorts.set(hook.port, closed);
  closed.then(() => {
    if (closingPorts.get(hook.port) === closed) closingPorts.delete(hook.port);
  });
  return closed;
}

// The port closes once nothing waits on it and every answer in flight is through.
function maybeClose(hook) {
  if (hook.regs.size || hook.inflight || hooks.get(hook.port) !== hook) return;
  closeHook(hook);
  log(`port ${hook.port} closed`);
}

// ---------- watching ----------

function poll() {
  for (const l of [...leases.values()]) if (!sys.alive(l.pid)) dropLease(l, `ended: pid ${l.pid} exited`);
  for (const r of allRegs()) if (!sys.alive(r.pid)) removeReg(r, 'ended: its program exited');
  if (!stopping && control && !socketIsOurs()) {
    log(`${SOCKET} was removed; listening again`);
    relisten();
  }
  if (PRIVATE && !stopping) {
    if (conns.size || leases.size || hooks.size || closingPorts.size) idleSince = null;
    else if (idleSince == null) idleSince = Date.now();
    else if (Date.now() - idleSince >= IDLE_MS) quit(`nothing to do for ${Math.round(IDLE_MS / 1000)} s and no Flow connected`, { clear: true });
  }
}

function socketIsOurs() {
  try {
    return fs.statSync(bound).ino === controlIno && (bound === SOCKET || fs.readlinkSync(SOCKET) === bound);
  } catch {
    return false;
  }
}

let relistening = false;
async function relisten() {
  if (relistening) return;
  relistening = true;
  try {
    prepareFolder();
    const held = readJson(LOCK);
    if (!held || held.pid !== process.pid) {
      const got = await takeLock();
      if (!got.ok) {
        log(`another port manager (pid ${got.pid}) took ${SOCKET}; this one ends`);
        quit('replaced', { keep: false });
        return;
      }
    }
    if (control) control.close();
    control = null;
    await listenControl();
  } catch (e) {
    log(`could not listen again on ${SOCKET}: ${e.message}`);
  } finally {
    relistening = false;
  }
}

async function watch() {
  // judge only what was there when ps was asked: anything registered while it ran is not in its answer
  const leaseList = [...leases.values()];
  const regList = allRegs();
  const pids = leaseList.map((l) => l.pid).concat(regList.map((r) => r.pid));
  if (pids.length) {
    // signal 0 cannot tell a macOS zombie, or a pid the system gave to a new process, from the one that registered
    const ids = await sys.identities(pids);
    const gone = (x) => {
      const id = ids.get(x.pid);
      return !id || id.zombie || (x.start && id.start !== x.start);
    };
    for (const l of leaseList) if (gone(l)) dropLease(l, `ended: pid ${l.pid} exited`);
    for (const r of regList) if (gone(r)) removeReg(r, 'ended: its program exited');
  }
  if (!APP || stopping) return;
  if (fs.existsSync(APP)) {
    missingSince = null;
    await checkUpgrade();
    return;
  }
  if (missingSince == null) {
    missingSince = Date.now();
    log(`${APP} is missing; the port manager removes itself if it stays missing for ${Math.round(GONE_MS / 1000)} s with no install running`);
    return;
  }
  if (Date.now() - missingSince < GONE_MS) return;
  if (await installing()) return;
  await removeSelf();
}

// An install moves the app aside for a moment (install-on-quit.sh: .Flow-old-<time>.app; flow-passkey-install:
// .Flow.app.staged.<pid>, .Flow.app.previous.<time>). Old leftovers of those stay for good, so only recent ones count.
async function installing() {
  if (/\.app$/.test(APP)) {
    const parent = path.dirname(APP);
    const stem = path.basename(APP).replace(/\.app$/, '');
    let names = [];
    try {
      names = fs.readdirSync(parent);
    } catch (e) {
      if (e.code !== 'ENOENT') log(`could not read ${parent}: ${e.message}`);
    }
    for (const name of names) {
      if (!name.startsWith(`.${stem}-`) && !name.startsWith(`.${stem}.`)) continue;
      try {
        if (Date.now() - fs.lstatSync(path.join(parent, name)).ctimeMs < GONE_MS) {
          log(`${APP} is missing but ${name} changed recently: an install is under way`);
          return true;
        }
      } catch (e) {
        if (e.code !== 'ENOENT') throw e;
      }
    }
  }
  const procs = await sys.processCommands();
  const inst = procs.find((p) => p.pid !== process.pid && INSTALLERS.test(p.command));
  if (inst) log(`${APP} is missing but an installer runs (pid ${inst.pid}: ${inst.command.slice(0, 200)})`);
  return Boolean(inst);
}

function hashSources() {
  const h = crypto.createHash('sha256');
  for (const f of SOURCES) {
    try {
      h.update(fs.readFileSync(f));
    } catch {
      return null;
    }
  }
  return h.digest('hex');
}

// A newer manager in the app: hand over once nothing waits on a sign-in port and the new files have held still for one
// whole check (an install may still be copying them). Leases live in the state file and come back in the new one.
async function checkUpgrade() {
  const h = hashSources();
  if (!h || h === startHash) {
    pendingHash = null;
    return;
  }
  if (h !== pendingHash) {
    pendingHash = h;
    return;
  }
  if (hooks.size || closingPorts.size || (await installing())) return;
  await handOver();
}

async function handOver() {
  log('a new version of the port manager is in the app; handing over to it');
  stopping = true;
  save();
  closeControl();
  releaseLock();
  if (LABEL) {
    // launchd starts the job again after a failed exit (KeepAlive SuccessfulExit false), now from the new files
    process.exit(75);
  }
  const child = spawn(process.execPath, [path.join(__dirname, 'manager.js'), ...process.argv.slice(2)], { detached: true, stdio: 'ignore', env: process.env });
  child.unref();
  const t0 = Date.now();
  while (Date.now() - t0 < 15000) {
    await new Promise((r) => setTimeout(r, 200));
    try {
      const h = await client.hello({ socket: SOCKET, timeout: 1000 });
      if (h.pid === child.pid) {
        log(`the new port manager (pid ${child.pid}) answers; this one ends`);
        process.exit(0);
      }
    } catch (e) {
      if (e.code !== 'no-manager' && e.code !== 'timeout' && e.code !== 'closed') log(`asking the new port manager: ${e.message}`);
    }
  }
  log(`the new port manager (pid ${child.pid}) did not answer in 15 s; this one goes on`);
  try {
    process.kill(child.pid);
  } catch (e) {
    if (e.code !== 'ESRCH') log(`could not stop pid ${child.pid}: ${e.message}`);
  }
  pendingHash = null;
  const got = await takeLock();
  if (!got.ok) {
    log(`another port manager (pid ${got.pid}) took ${SOCKET}; this one ends`);
    process.exit(0);
  }
  await listenControl();
  stopping = false;
}

function launchctl(args) {
  return new Promise((resolve) => {
    execFile(LAUNCHCTL, args, { timeout: 15000 }, (err, stdout, stderr) => resolve({ ok: !err, out: `${stdout}${stderr}`.trim() }));
  });
}

function removeFiles() {
  if (ownFolder) {
    fs.rmSync(DIR, { recursive: true, force: true });
    return;
  }
  for (const f of [SOCKET, LOCK, STATE, LOG, `${LOG}.1`]) fs.rmSync(f, { force: true });
}

async function removeSelf() {
  log(`${APP} has been missing for ${Math.round((Date.now() - missingSince) / 1000)} s and no install runs: Flow is gone, so the port manager removes itself`);
  stopping = true;
  for (const hook of [...hooks.values()]) closeHook(hook);
  closeControl();
  if (LABEL && PLIST) {
    try {
      if (fs.readFileSync(PLIST, 'utf8').includes(`<string>${xmlEscape(APP)}</string>`)) fs.rmSync(PLIST, { force: true });
    } catch (e) {
      if (e.code !== 'ENOENT') log(`could not remove ${PLIST}: ${e.message}`);
    }
  }
  removeFiles();
  if (LABEL) {
    // bootout ends this process; it returns only if launchd refused
    const r = await launchctl(['bootout', `gui/${process.getuid()}/${LABEL}`]);
    if (!r.ok) {
      const old = await launchctl(['remove', LABEL]);
      if (!old.ok) process.stderr.write(`launchctl could not unload ${LABEL}: ${r.out} / ${old.out}\n`);
    }
  }
  process.exit(0);
}

function xmlEscape(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[c]);
}

// Leases and waiting sign-ins stay in the state file, so the next manager listens again and forwards as before.
function quit(why, { clear = false, keep = true } = {}) {
  if (stopping) return;
  stopping = true;
  log(`stopping: ${why}`);
  if (keep && !clear) save();
  for (const hook of [...hooks.values()]) closeHook(hook);
  closeControl();
  releaseLock();
  if (clear) {
    if (ownFolder) fs.rmSync(DIR, { recursive: true, force: true });
    else fs.rmSync(STATE, { force: true });
  }
  process.exit(0);
}

// ---------- start ----------

async function main() {
  sys.onWarning(log);
  prepareFolder();
  myStart = await sys.startTime(process.pid);
  let got = await takeLock();
  while (!got.ok) {
    if (!LABEL) {
      log(`another port manager (pid ${got.pid}) already serves ${SOCKET}; this one ends`);
      process.exit(0);
    }
    // launchd's copy waits rather than exits: an exit would only make launchd start it again
    await new Promise((r) => setTimeout(r, 5000));
    got = await takeLock();
  }
  await restore();
  await listenControl();
  log(`port manager ${VERSION} listening on ${SOCKET}${bound !== SOCKET ? ` (through ${bound}: the path is too long for a socket address)` : ''}${APP ? ` for ${APP}` : ''}${LABEL ? ` (launchd ${LABEL})` : ''}${PRIVATE ? ' (private)' : ''}`);
  setInterval(poll, POLL_MS);
  let watching = false;
  setInterval(() => {
    if (watching) return;
    watching = true;
    watch().catch((e) => log(`watch failed: ${e.stack || e.message}`)).finally(() => {
      watching = false;
    });
  }, WATCH_MS);
}

for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(sig, () => quit(sig));
process.on('uncaughtException', (e) => {
  log(`crashed: ${e.stack || e.message}`);
  if (!stopping) save();
  process.exit(1);
});
process.on('unhandledRejection', (e) => {
  log(`crashed: ${(e && e.stack) || e}`);
  if (!stopping) save();
  process.exit(1);
});

main().catch((e) => {
  log(`could not start: ${e.stack || e.message}`);
  process.exit(1);
});
