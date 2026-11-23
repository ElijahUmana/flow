'use strict';
// Client for Flow's port manager: newline-delimited JSON over a Unix socket, one answer line per request line, in order.
// A connection may stay open (connect()); the plain functions open one, ask once and close it.

const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');

function defaultSocket(platform = process.platform, home = os.homedir()) {
  return platform === 'darwin'
    ? path.join(home, 'Library', 'Application Support', 'Flow Ports', 'ports.sock')
    : path.join(home, '.local', 'share', 'flow-ports', 'ports.sock');
}

function socketPath(env = process.env) {
  return env.FLOW_PORTS_SOCKET ? path.resolve(env.FLOW_PORTS_SOCKET) : defaultSocket();
}

// A Unix socket address holds 104 bytes on macOS and 108 on Linux, the closing NUL included, so a socket under a long
// home cannot be bound or reached by its own path. The manager then listens on a short path, the same for everyone who
// knows the long one, and leaves a symlink to it at the long path.
const MAX_ADDRESS = process.platform === 'darwin' ? 103 : 107;
const fits = (p) => Buffer.byteLength(p) <= MAX_ADDRESS;
const shortDir = (env = process.env) => env.FLOW_PORTS_SHORT_DIR || `/tmp/flow-ports-${process.getuid()}`;
const shortName = (socket) => `${crypto.createHash('sha256').update(path.resolve(socket)).digest('hex').slice(0, 16)}.sock`;

// Only a socket of this user's, in a folder of this user's that nobody else can write to: /tmp is everyone's.
function trusted(sock) {
  try {
    const s = fs.lstatSync(sock);
    const d = fs.lstatSync(path.dirname(sock));
    const uid = process.getuid();
    return s.isSocket() && s.uid === uid && d.isDirectory() && d.uid === uid && (d.mode & 0o022) === 0;
  } catch {
    return false;
  }
}

// The path to connect to for a socket path: itself when it fits, else where its link points, else its short path.
// null when the long path has no trusted short socket behind it.
function connectPath(socket = socketPath()) {
  const p = path.resolve(socket);
  if (fits(p)) return p;
  const candidates = [];
  try {
    candidates.push(path.resolve(path.dirname(p), fs.readlinkSync(p)));
  } catch (e) {
    if (e.code !== 'ENOENT' && e.code !== 'EINVAL') throw e;
  }
  candidates.push(path.join(shortDir(), shortName(p)));
  return candidates.find((c) => fits(c) && trusted(c)) || null;
}

class PortsError extends Error {
  constructor(message, code, extra) {
    super(message);
    this.code = code;
    if (extra) Object.assign(this, extra);
  }
}

function answerError(answer) {
  const code = (answer && answer.error) || 'bad answer';
  const holder = answer && answer.holder;
  let message = `port manager: ${code}`;
  if (code === 'held' && holder) message = `port is held by pid ${holder.pid == null ? 'unknown' : holder.pid}${holder.command ? ` (${holder.command})` : ''}`;
  return new PortsError(message, code, holder !== undefined ? { holder, answer } : { answer });
}

class Connection {
  constructor(sock, socket) {
    this.socket = socket;
    this.sock = sock;
    this.buf = '';
    this.pending = [];
    this.closed = false;
    sock.setEncoding('utf8');
    sock.on('data', (d) => this.onData(d));
    sock.on('error', (e) => this.fail(new PortsError(`port manager connection failed: ${e.message}`, 'no-manager', { cause: e })));
    sock.on('close', () => this.fail(new PortsError('port manager closed the connection', 'closed')));
  }

  onData(d) {
    this.buf += d;
    let i;
    while ((i = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, i);
      this.buf = this.buf.slice(i + 1);
      const p = this.pending.shift();
      if (!p) continue;
      clearTimeout(p.timer);
      let answer;
      try {
        answer = JSON.parse(line);
      } catch {
        p.reject(new PortsError('port manager sent something that is not JSON', 'bad answer'));
        continue;
      }
      if (answer && answer.ok === true) p.resolve(answer);
      else p.reject(answerError(answer));
    }
  }

  fail(err) {
    if (this.closed) return;
    this.closed = true;
    for (const p of this.pending.splice(0)) {
      clearTimeout(p.timer);
      p.reject(err);
    }
    this.sock.destroy();
    if (this.onclose) this.onclose(err);
  }

  request(obj, { timeout = 15000 } = {}) {
    if (this.closed) return Promise.reject(new PortsError('port manager connection is closed', 'closed'));
    return new Promise((resolve, reject) => {
      const p = { resolve, reject, timer: null };
      // a late answer would be taken for the next request's, so a timeout ends the connection
      p.timer = setTimeout(() => this.fail(new PortsError(`port manager did not answer ${obj.op} in ${timeout} ms`, 'timeout')), timeout);
      this.pending.push(p);
      this.sock.write(JSON.stringify(obj) + '\n');
    });
  }

  async hello(opts) {
    const a = await this.request({ op: 'hello' }, opts);
    return { version: a.version, pid: a.pid };
  }

  async lease({ pid = process.pid, name, port } = {}, opts) {
    const req = { op: 'lease', pid, name: name == null ? '' : String(name) };
    if (port != null) req.port = port;
    const a = await this.request(req, opts);
    return { port: a.port, lease: a.lease };
  }

  async release(lease, opts) {
    await this.request({ op: 'release', lease }, opts);
    return true;
  }

  async who(port, opts) {
    return (await this.request({ op: 'who', port }, opts)).holder || null;
  }

  async list(opts) {
    const a = await this.request({ op: 'list' }, { timeout: 30000, ...opts });
    return { listeners: a.listeners || [], leases: a.leases || [], callbacks: a.callbacks || [] };
  }

  async registerCallback({ port, path: p, state, forward, pid = process.pid, ttl = 600 } = {}, opts) {
    const req = { op: 'callback', port, state, forward, pid, ttl };
    if (p != null) req.path = p;
    await this.request(req, opts);
    return true;
  }

  async done(state, opts) {
    await this.request({ op: 'done', state }, opts);
    return true;
  }

  unref() {
    this.sock.unref();
    return this;
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    for (const p of this.pending.splice(0)) {
      clearTimeout(p.timer);
      p.reject(new PortsError('port manager connection was closed', 'closed'));
    }
    this.sock.end();
  }
}

function connect({ socket = socketPath(), timeout = 3000 } = {}) {
  return new Promise((resolve, reject) => {
    let address;
    try {
      address = connectPath(socket);
    } catch (e) {
      reject(new PortsError(`no port manager at ${socket} (${e.code || e.message})`, 'no-manager', { cause: e }));
      return;
    }
    if (!address) {
      reject(new PortsError(`no port manager at ${socket} (too long for a socket address, and no short socket of this user's behind it)`, 'no-manager'));
      return;
    }
    const sock = net.createConnection(address);
    const timer = setTimeout(() => {
      sock.destroy();
      reject(new PortsError(`no port manager at ${socket} (no answer in ${timeout} ms)`, 'no-manager'));
    }, timeout);
    sock.once('error', (e) => {
      clearTimeout(timer);
      reject(new PortsError(`no port manager at ${socket} (${e.code || e.message})`, 'no-manager', { cause: e }));
    });
    sock.once('connect', () => {
      clearTimeout(timer);
      sock.removeAllListeners('error');
      resolve(new Connection(sock, socket));
    });
  });
}

async function once(opts, fn) {
  const c = await connect(opts || {});
  try {
    return await fn(c);
  } finally {
    c.close();
  }
}

const hello = (opts) => once(opts, (c) => c.hello(opts));
const lease = (spec, opts) => once(opts, (c) => c.lease(spec, opts));
const release = (id, opts) => once(opts, (c) => c.release(id, opts));
const who = (port, opts) => once(opts, (c) => c.who(port, opts));
const list = (opts) => once(opts, (c) => c.list(opts));
const registerCallback = (spec, opts) => once(opts, (c) => c.registerCallback(spec, opts));
const done = (state, opts) => once(opts, (c) => c.done(state, opts));

async function available(opts) {
  try {
    await hello(opts);
    return true;
  } catch {
    return false;
  }
}

module.exports = { defaultSocket, socketPath, connectPath, fits, shortDir, shortName, trusted, connect, hello, lease, release, who, list, registerCallback, done, available, PortsError, Connection };
