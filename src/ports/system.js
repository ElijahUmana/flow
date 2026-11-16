'use strict';
// What the machine says about TCP listeners and processes, for the port manager. Linux reads /proc (ss when /proc/net
// cannot be read); macOS asks lsof and ps. FLOW_PORTS_SYS=proc|ss|lsof picks one, so the macOS way runs on Linux too.
// Everything is required up front: the manager keeps running from an app bundle an install has moved aside.

const { execFile } = require('child_process');
const fs = require('fs');
const os = require('os');

const VIA = process.env.FLOW_PORTS_SYS || (process.platform === 'linux' ? 'proc' : 'lsof');
const PROC = process.platform === 'linux' && VIA !== 'lsof';
const LITTLE = os.endianness() === 'LE';
// launchd gives its jobs a short PATH; macOS keeps these two here
const LSOF = fs.existsSync('/usr/sbin/lsof') ? '/usr/sbin/lsof' : 'lsof';
const PS = fs.existsSync('/bin/ps') ? '/bin/ps' : 'ps';

function run(cmd, args, timeout = 15000) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout, maxBuffer: 64 << 20, encoding: 'utf8' }, (err, stdout, stderr) => {
      resolve({ code: err ? (typeof err.code === 'number' ? err.code : -1) : 0, error: err, stdout: String(stdout || ''), stderr: String(stderr || '') });
    });
  });
}

function normalize(address) {
  const a = String(address).replace(/%[^\]]*/, '').replace(/^\[|\]$/g, '');
  if (!a.includes(':')) return a;
  try {
    return new URL(`http://[${a}]/`).hostname.slice(1, -1);
  } catch {
    return a;
  }
}

// "127.0.0.1:3118", "[::1]:3118", "*:8080", "127.0.0.53%lo:53" -> { address, port }
function splitHostPort(text) {
  const at = text.lastIndexOf(':');
  if (at < 0) return null;
  const port = Number(text.slice(at + 1));
  if (!Number.isInteger(port) || port <= 0) return null;
  return { address: normalize(text.slice(0, at)), port };
}

// ---------- Linux: /proc ----------

function hexBytes(word) {
  const b = [word.slice(0, 2), word.slice(2, 4), word.slice(4, 6), word.slice(6, 8)];
  return LITTLE ? b.reverse() : b;
}

function hexAddress(hex) {
  if (hex.length === 8) return hexBytes(hex).map((x) => parseInt(x, 16)).join('.');
  const bytes = [];
  for (let w = 0; w < 4; w++) bytes.push(...hexBytes(hex.slice(w * 8, w * 8 + 8)));
  const groups = [];
  for (let i = 0; i < 16; i += 2) groups.push(bytes[i] + bytes[i + 1]);
  return normalize(groups.join(':'));
}

function procSockets(port) {
  const out = [];
  for (const file of ['/proc/net/tcp', '/proc/net/tcp6']) {
    let text;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch (e) {
      if (file.endsWith('tcp6') && e.code === 'ENOENT') continue;
      throw e;
    }
    for (const line of text.split('\n').slice(1)) {
      const f = line.trim().split(/\s+/);
      if (f.length < 10 || f[3] !== '0A') continue;
      const [hex, phex] = f[1].split(':');
      const p = parseInt(phex, 16);
      if (port != null && p !== port) continue;
      out.push({ port: p, address: hexAddress(hex), inode: f[9] });
    }
  }
  return out;
}

function pidDirs() {
  return fs.readdirSync('/proc').filter((d) => /^\d+$/.test(d)).map(Number).sort((a, b) => a - b);
}

// inode -> lowest pid holding it (a forked server's children inherit the listener; the parent comes first)
function procOwners(inodes) {
  const want = new Set(inodes.filter((i) => i && i !== '0'));
  const owners = new Map();
  if (!want.size) return owners;
  for (const pid of pidDirs()) {
    let fds;
    try {
      fds = fs.readdirSync(`/proc/${pid}/fd`);
    } catch {
      continue;
    }
    for (const fd of fds) {
      let link;
      try {
        link = fs.readlinkSync(`/proc/${pid}/fd/${fd}`);
      } catch {
        continue;
      }
      const m = /^socket:\[(\d+)\]$/.exec(link);
      if (m && want.has(m[1]) && !owners.has(m[1])) {
        owners.set(m[1], pid);
        if (owners.size === want.size) return owners;
      }
    }
  }
  return owners;
}

function procCommand(pid) {
  try {
    const raw = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8');
    const cmd = raw.split('\0').filter((s, i, a) => s || i < a.length - 1).join(' ').trim();
    if (cmd) return cmd;
  } catch {
    return null;
  }
  try {
    return fs.readFileSync(`/proc/${pid}/comm`, 'utf8').trim() || null;
  } catch {
    return null;
  }
}

// fields after "pid (comm) ": [0] state ... [19] starttime
function procStat(pid) {
  try {
    const s = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const f = s.slice(s.lastIndexOf(')') + 2).split(' ');
    return { state: f[0], start: f[19] };
  } catch {
    return null;
  }
}

async function procListeners(port) {
  const socks = procSockets(port);
  const owners = procOwners(socks.map((s) => s.inode));
  return socks.map((s) => ({ port: s.port, address: s.address, pid: owners.get(s.inode) || null }));
}

// ---------- ss (Linux, when /proc/net cannot be read) ----------

async function ssListeners(port) {
  const r = await run('ss', ['-ltnpH']);
  if (r.code !== 0) throw new Error(`ss failed: ${(r.stderr || (r.error && r.error.message) || '').trim()}`);
  const out = [];
  for (const line of r.stdout.split('\n')) {
    const f = line.trim().split(/\s+/);
    if (f.length < 4) continue;
    const local = splitHostPort(f[3]);
    if (!local || (port != null && local.port !== port)) continue;
    const pids = [...line.matchAll(/pid=(\d+)/g)].map((m) => Number(m[1])).sort((a, b) => a - b);
    out.push({ port: local.port, address: local.address, pid: pids[0] || null });
  }
  return out;
}

// ---------- lsof (macOS; Linux's lsof prints the same -F fields) ----------

function parseLsof(text) {
  const out = [];
  let pid = null;
  for (const line of text.split('\n')) {
    const tag = line[0];
    const value = line.slice(1);
    if (tag === 'p') pid = Number(value) || null;
    else if (tag === 'n') {
      const local = splitHostPort(value.split('->')[0]);
      if (local) out.push({ port: local.port, address: local.address, pid });
    }
  }
  return out;
}

async function lsofListeners(port) {
  const spec = port != null ? `-iTCP:${port}` : '-iTCP';
  const r = await run(LSOF, ['-nP', '-w', spec, '-sTCP:LISTEN', '-F', 'pn']);
  if (!r.stdout.trim()) {
    // lsof exits 1 when nothing matches
    if (r.code === 0 || (r.code === 1 && !r.stderr.trim())) return [];
    throw new Error(`lsof failed: ${(r.stderr || (r.error && r.error.message) || '').trim()}`);
  }
  return parseLsof(r.stdout).filter((l) => port == null || l.port === port);
}

// ---------- netstat (macOS): lsof sees only this user's processes; netstat -anv lists every listener with its pid ----------

// The pid column is found by the header: "pid" (older macOS) or "process:pid" ("ControlCenter:601"). "Local Address"
// and "Foreign Address" are two header words but one field in a row. A process name may hold spaces, so a
// process:pid field is the first one from that column on that ends in ":<digits>".
function parseNetstat(text) {
  const out = [];
  let pidAt = -1;
  let named = false;
  for (const line of text.split('\n')) {
    const t = line.trim().split(/\s+/);
    if (t[0] === 'Proto') {
      const i = t.findIndex((w) => w === 'pid' || w === 'process:pid');
      pidAt = i >= 0 ? i - 2 : -1;
      named = i >= 0 && t[i] === 'process:pid';
      continue;
    }
    if (!/^tcp(4|6|46)?$/.test(t[0]) || t[5] !== 'LISTEN') continue;
    const dot = t[3].lastIndexOf('.');
    const port = Number(t[3].slice(dot + 1));
    if (dot < 0 || !Number.isInteger(port) || port <= 0 || port > 65535) continue;
    let pid = null;
    if (pidAt >= 0) {
      if (named) {
        for (let k = pidAt; k < t.length; k++) {
          const m = /:(\d+)$/.exec(t[k]);
          if (m) {
            pid = Number(m[1]) || null;
            break;
          }
        }
      } else if (/^\d+$/.test(t[pidAt] || '')) pid = Number(t[pidAt]) || null;
    }
    out.push({ port, address: normalize(t[3].slice(0, dot)), pid });
  }
  return out;
}

let warn = (m) => process.stderr.write(`${m}\n`);
function onWarning(fn) {
  warn = fn;
}

async function netstatListeners(port) {
  const r = await run('/usr/sbin/netstat', ['-anv', '-p', 'tcp']);
  if (r.code !== 0 && !r.stdout.trim()) {
    warn(`netstat failed, so listeners of other users are left out: ${(r.stderr || (r.error && r.error.message) || '').trim()}`);
    return [];
  }
  return parseNetstat(r.stdout).filter((l) => port == null || l.port === port);
}

// ---------- processes ----------

async function commands(pids) {
  const list = [...new Set(pids.filter((p) => Number.isInteger(p) && p > 0))];
  const out = new Map();
  if (!list.length) return out;
  if (PROC) {
    for (const pid of list) out.set(pid, procCommand(pid));
    return out;
  }
  const r = await run(PS, ['-ww', '-o', 'pid=,command=', '-p', list.join(',')]);
  for (const line of r.stdout.split('\n')) {
    const m = /^\s*(\d+)\s+(.*)$/.exec(line);
    if (m) out.set(Number(m[1]), m[2].trim() || null);
  }
  for (const pid of list) if (!out.has(pid)) out.set(pid, null);
  return out;
}

async function listeners({ port } = {}) {
  const want = port == null ? null : Number(port);
  let socks;
  if (VIA === 'lsof') {
    socks = await lsofListeners(want);
    if (process.platform === 'darwin') {
      const seen = new Set(socks.map((s) => `${s.port} ${s.address}`));
      for (const s of await netstatListeners(want)) if (!seen.has(`${s.port} ${s.address}`)) socks.push(s);
    }
  } else if (VIA === 'ss') socks = await ssListeners(want);
  else {
    try {
      socks = await procListeners(want);
    } catch {
      socks = await ssListeners(want);
    }
  }
  const seen = new Set();
  const unique = [];
  for (const s of socks) {
    const key = `${s.port} ${s.address} ${s.pid}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(s);
  }
  const cmds = await commands(unique.map((s) => s.pid));
  return unique
    .map((s) => ({ port: s.port, address: s.address, pid: s.pid, command: s.pid ? cmds.get(s.pid) || null : null }))
    .sort((a, b) => a.port - b.port || a.address.localeCompare(b.address) || (a.pid || 0) - (b.pid || 0));
}

// The process that holds a listening port, or null. A process listening on any address counts.
async function holder(port) {
  const list = await listeners({ port });
  if (!list.length) return null;
  const known = list.find((l) => l.pid) || list[0];
  return { pid: known.pid, command: known.command };
}

// Signal 0 says a zombie is alive; /proc tells it apart. macOS zombies are caught by identities() on the slow check.
function alive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
  } catch (e) {
    if (e.code !== 'EPERM') return false;
  }
  if (PROC) {
    const st = procStat(pid);
    if (!st || st.state === 'Z' || st.state === 'X') return false;
  }
  return true;
}

// pid -> { start, zombie } for the pids that exist; start tells a reused pid from the process that registered.
async function identities(pids) {
  const list = [...new Set(pids.filter((p) => Number.isInteger(p) && p > 0))];
  const out = new Map();
  if (!list.length) return out;
  if (PROC) {
    for (const pid of list) {
      const st = procStat(pid);
      if (st) out.set(pid, { start: st.start, zombie: st.state === 'Z' || st.state === 'X' });
    }
    return out;
  }
  const r = await run(PS, ['-o', 'pid=,stat=,lstart=', '-p', list.join(',')]);
  for (const line of r.stdout.split('\n')) {
    const m = /^\s*(\d+)\s+(\S+)\s+(.*\S)\s*$/.exec(line);
    if (m) out.set(Number(m[1]), { start: m[3], zombie: m[2].startsWith('Z') });
  }
  return out;
}

async function startTime(pid) {
  const id = (await identities([pid])).get(pid);
  return id && !id.zombie ? id.start : null;
}

// Command lines of every process this user can see.
async function processCommands() {
  if (PROC) {
    const out = [];
    for (const pid of pidDirs()) {
      const cmd = procCommand(pid);
      if (cmd) out.push({ pid, command: cmd });
    }
    return out;
  }
  const r = await run(PS, ['-axww', '-o', 'pid=,command=']);
  const out = [];
  for (const line of r.stdout.split('\n')) {
    const m = /^\s*(\d+)\s+(.*\S)\s*$/.exec(line);
    if (m) out.push({ pid: Number(m[1]), command: m[2] });
  }
  return out;
}

module.exports = { VIA, listeners, holder, commands, alive, identities, startTime, processCommands, onWarning, parseLsof, parseNetstat, splitHostPort, hexAddress };
