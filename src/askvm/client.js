'use strict';
// Flow's line to the search service on the VM (ASK.md Addendum D, askvm/service.js), over the VM's Tailscale address.
// Questions and their lists go on connections of their own, kept open (each costs one round trip, not three); the
// transcripts' copies go on others, so a long upload never holds a question back. Everything the VM answers starts
// with its headers at once, so an answer that does not start within HEADERS_MS means the VM is out of reach: the
// call fails with err.code 'unreachable' (well under the 1.5 s the panel waits before showing the Mac's own results),
// and while it stays out of reach every call fails at once and a probe looks for it again every few seconds.

const fs = require('fs');
const http = require('http');
const zlib = require('zlib');
const { lineReader } = require('./wire');

const CONNECT_MS = 1200;
const HEADERS_MS = 1300;
const IDLE_MS = 20000;
const PROBE_MS = 3000;

class Unreachable extends Error {
  constructor(why) {
    super(`the VM cannot be reached (${why})`);
    this.code = 'unreachable';
  }
}

class Client {
  /* config(): Promise of { url, token }; refresh(): Promise of a newer one (after the VM said the token is wrong). */
  constructor({ config, refresh = null, log = (t) => console.warn(`[flow] Ask on the VM: ${t}`), onState = () => {} }) {
    this.getConfig = config;
    this.refreshConfig = refresh;
    this.log = log;
    this.onState = onState;
    this.cfg = null;
    this.fast = new http.Agent({ keepAlive: true, keepAliveMsecs: 10000, maxSockets: 6, scheduling: 'lifo' });
    this.bulk = new http.Agent({ keepAlive: true, keepAliveMsecs: 10000, maxSockets: 2 });
    this.state = { reachable: null, error: '', rttMs: null, at: 0 };
    this.probing = null;
    this.probeTimer = null;
    this.closed = false;
  }

  setState(reachable, error, rttMs) {
    const was = this.state.reachable;
    this.state = { reachable, error: error || '', rttMs: rttMs != null ? rttMs : this.state.rttMs, at: Date.now() };
    if (was !== reachable) this.onState(this.state);
    if (!reachable && !this.closed && !this.probeTimer) {
      this.probeTimer = setInterval(() => this.probe().catch(() => {}), PROBE_MS);
      this.probeTimer.unref();
    }
    if (reachable && this.probeTimer) {
      clearInterval(this.probeTimer);
      this.probeTimer = null;
    }
  }

  async config() {
    if (!this.cfg) this.cfg = await this.getConfig();
    if (!this.cfg || !this.cfg.url || !this.cfg.token) throw Object.assign(new Error('Ask on the VM is not set up (no address or token)'), { code: 'unreachable' });
    return this.cfg;
  }

  /* One request. opts: { bulk, body (an object, or a Buffer already gzipped with gzip: true), method, onLine }:
     resolves the parsed answer, or, with onLine, each line as it comes and then nothing. */
  async request(pathname, opts = {}) {
    if (this.state.reachable === false && !opts.probe) {
      this.probe().catch(() => {});
      throw new Unreachable(this.state.error || 'it did not answer a moment ago');
    }
    const cfg = await this.config();
    try {
      return await this.once(cfg, pathname, opts, false);
    } catch (e) {
      if (e.status === 401 && this.refreshConfig) {
        this.cfg = await this.refreshConfig();
        return this.once(await this.config(), pathname, opts, false);
      }
      // a kept connection the VM had closed fails on its first use: once more on a new one
      if (e.stale) return this.once(cfg, pathname, opts, true);
      throw e;
    }
  }

  once(cfg, pathname, opts, fresh) {
    return new Promise((resolve, reject) => {
      const url = new URL(pathname, cfg.url);
      const body = opts.body === undefined ? null : Buffer.isBuffer(opts.body) ? opts.body : Buffer.from(JSON.stringify(opts.body));
      const t0 = Date.now();
      let settled = false;
      let timer = null;
      let answered = false;
      let reused = false;
      let req = null;
      const fail = (e) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        e.stale = reused && !answered && !fresh && /^(ECONNRESET|EPIPE)$/.test((e.cause && e.cause.code) || '');
        if (e.code === 'unreachable' && !e.stale) this.setState(false, e.message);
        reject(e);
        if (req) req.destroy();
      };
      req = http.request(url, {
        method: opts.method || (body ? 'POST' : 'GET'),
        agent: fresh ? false : opts.bulk ? this.bulk : this.fast,
        headers: {
          authorization: `Bearer ${cfg.token}`,
          'accept-encoding': 'gzip',
          ...(body ? { 'content-type': 'application/json', 'content-length': body.length } : {}),
          ...(opts.gzip ? { 'content-encoding': 'gzip' } : {}),
        },
      });
      if (opts.signal) {
        if (opts.signal.aborted) return fail(Object.assign(new Error('stopped'), { code: 'aborted' }));
        opts.signal.addEventListener('abort', () => fail(Object.assign(new Error('stopped'), { code: 'aborted' })), { once: true });
      }
      // the answer's headers come as soon as the VM has the question; a big upload gets time for its bytes (50 KB/s)
      const wait = HEADERS_MS + (body ? Math.round(body.length / 50) : 0);
      const waitAnswer = () => {
        clearTimeout(timer);
        timer = setTimeout(() => fail(new Unreachable(`no answer in ${wait} ms`)), wait);
      };
      req.on('socket', (s) => {
        s.setNoDelay(true);
        reused = !s.connecting && !fresh;
        if (s.connecting) {
          timer = setTimeout(() => fail(new Unreachable(`no connection in ${CONNECT_MS} ms`)), CONNECT_MS);
          s.once('connect', waitAnswer);
        } else waitAnswer();
      });
      req.on('response', (res) => {
        answered = true;
        clearTimeout(timer);
        if (!opts.probe || res.statusCode === 200) this.setState(true, '', Date.now() - t0);
        const src = res.headers['content-encoding'] === 'gzip' ? res.pipe(zlib.createGunzip()) : res;
        src.setEncoding('utf8');
        const idle = () => {
          clearTimeout(timer);
          timer = setTimeout(() => fail(Object.assign(new Error(`the VM stopped answering for ${IDLE_MS / 1000} s`), { code: 'unreachable' })), IDLE_MS);
        };
        idle();
        if (res.statusCode !== 200) {
          let text = '';
          src.on('data', (c) => { text += c; });
          src.on('end', () => {
            let j = {};
            try {
              j = JSON.parse(text);
            } catch (e) {
              j = { error: text.slice(0, 200) };
            }
            fail(Object.assign(new Error(j.error || `the VM answered ${res.statusCode}`), { status: res.statusCode, code: j.code, have: j.have }));
          });
          src.on('error', fail);
          return;
        }
        if (opts.onLine) {
          const rd = lineReader((v) => opts.onLine(v));
          src.on('data', (c) => {
            idle();
            try {
              rd.push(c);
            } catch (e) {
              fail(e);
            }
          });
          src.on('end', () => {
            if (settled) return;
            try {
              rd.end();
            } catch (e) {
              return fail(e);
            }
            settled = true;
            clearTimeout(timer);
            resolve();
          });
        } else {
          let text = '';
          src.on('data', (c) => {
            idle();
            text += c;
          });
          src.on('end', () => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            try {
              const j = JSON.parse(text);
              if (j && j.error && j.result === undefined) reject(Object.assign(new Error(j.error), { code: j.code, have: j.have }));
              else resolve(j);
            } catch (e) {
              reject(new Error(`the VM's answer is not JSON: ${e.message}`));
            }
          });
        }
        src.on('error', (e) => fail(Object.assign(e, { code: e.code || 'unreachable' })));
        res.on('aborted', () => fail(new Unreachable('the answer was cut off')));
      });
      req.on('error', (e) => {
        const net = /^(ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|ETIMEDOUT|ECONNRESET|EPIPE|ENOTFOUND|EADDRNOTAVAIL|ECONNABORTED)$/.test(e.code || '');
        fail(net ? Object.assign(new Unreachable(e.code), { cause: e }) : e);
      });
      req.end(body || undefined);
    });
  }

  /* method(...args) on the VM (sessions' calls, answer places, status). */
  async call(method, ...args) {
    const r = await this.request('/v1/call', { body: { method, args } });
    return r.result;
  }

  /* A question: onLine gets each line the VM streams; resolves when the answer ends. signal: an AbortSignal. */
  ask(body, onLine, signal) {
    return this.request('/v1/ask', { body, onLine, signal });
  }

  /* Is the VM there? Answers with its hello, and marks it reachable or not. */
  probe() {
    if (this.probing) return this.probing;
    this.probing = this.request('/v1/hello', { probe: true }).finally(() => {
      this.probing = null;
    });
    return this.probing;
  }

  close() {
    this.closed = true;
    clearInterval(this.probeTimer);
    this.probeTimer = null;
    this.fast.destroy();
    this.bulk.destroy();
  }
}

/* The VM's address and token as Flow keeps them on the Mac: a JSON file readable by its owner only. */
function readConfigFile(file) {
  let st;
  try {
    st = fs.statSync(file);
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
  if ((st.mode & 0o077) !== 0) throw new Error(`${file} must be readable by its owner only (chmod 600)`);
  const j = JSON.parse(fs.readFileSync(file, 'utf8'));
  return j && j.url && j.token ? { url: String(j.url), token: String(j.token) } : null;
}

function writeConfigFile(file, cfg) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ url: cfg.url, token: cfg.token }), { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, file);
}

module.exports = { Client, Unreachable, readConfigFile, writeConfigFile, CONNECT_MS, HEADERS_MS };
