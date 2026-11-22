'use strict';
// Starts Flow's port manager. The owner's ~/Applications/Flow.app on macOS registers a launchd agent pointing into its
// bundle; Linux starts it as a detached process. Test copies and side-by-side versions (FLOW_USER_DATA or
// FLOW_BACKGROUND set, or any other macOS app path) never register anything: they start a private manager as a child
// in its own process group, on a socket of their own, which ends by itself a minute after its Flow is gone and nothing
// waits on it.

const { execFile, spawn } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const client = require('./client');

const LABEL = 'so.flow.ports';

// "<x>.app" or "<x>.app/Contents/Resources/app" (what app.getAppPath() gives) -> "<x>.app"
function bundleOf(appPath) {
  const p = path.resolve(appPath);
  if (/\.app$/.test(p)) return p;
  const m = /^(.*\.app)\/Contents\/Resources\/app(\.asar)?$/.exec(p);
  return m ? m[1] : null;
}

function xmlEscape(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[c]);
}

// KeepAlive on a failed exit only: a manager that removed itself, or was stopped at logout, stays down.
function plistFor(programArguments) {
  const args = programArguments.map((s) => `    <string>${xmlEscape(s)}</string>`).join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${args}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>ELECTRON_RUN_AS_NODE</key>
    <string>1</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
</dict>
</plist>
`;
}

function plan({ appPath, userData = null, env = process.env, platform = process.platform, home = os.homedir(), execPath = process.execPath } = {}) {
  if (!appPath) throw new Error('ensureRunning needs appPath');
  const bundle = platform === 'darwin' ? bundleOf(appPath) : null;
  const appDir = bundle ? path.join(bundle, 'Contents', 'Resources', 'app') : path.resolve(appPath);
  const watched = bundle || appDir;
  const testCopy = Boolean(env.FLOW_USER_DATA) || Boolean(env.FLOW_BACKGROUND);
  let mode;
  if (testCopy) mode = 'private';
  else if (platform === 'darwin') mode = bundle === path.join(home, 'Applications', 'Flow.app') ? 'launchd' : 'private';
  else mode = 'detached';
  const shared = client.defaultSocket(platform, home);
  const key = crypto.createHash('sha256').update(path.resolve(userData || appDir)).digest('hex').slice(0, 12);
  const socket = env.FLOW_PORTS_SOCKET ? path.resolve(env.FLOW_PORTS_SOCKET)
    : mode === 'private' ? path.join(path.dirname(shared), 'private', key, 'ports.sock')
      : shared;
  const node = bundle ? path.join(bundle, 'Contents', 'MacOS', 'Flow') : execPath;
  const script = path.join(appDir, 'src', 'ports', 'manager.js');
  const args = [script, '--socket', socket, '--app', watched];
  if (mode === 'private') args.push('--private');
  const out = { mode, socket, node, script, args, app: watched };
  if (mode === 'launchd') {
    out.plistPath = path.join(home, 'Library', 'LaunchAgents', `${LABEL}.plist`);
    args.push('--launchd', LABEL, '--plist', out.plistPath);
    out.plist = plistFor([node, ...args]);
  }
  return out;
}

function run(cmd, args) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: 20000 }, (err, stdout, stderr) => {
      resolve({ ok: !err, code: err ? err.code : 0, out: `${stdout || ''}${stderr || ''}`.trim() });
    });
  });
}

async function hello(socket, timeout = 1500) {
  try {
    return await client.hello({ socket, timeout });
  } catch (e) {
    if (['no-manager', 'timeout', 'closed'].includes(e.code)) return null;
    throw e;
  }
}

async function waitHello(socket, ms) {
  const t0 = Date.now();
  for (;;) {
    const h = await hello(socket);
    if (h || Date.now() - t0 > ms) return h;
    await new Promise((r) => setTimeout(r, 150));
  }
}

function logTail(socket) {
  try {
    const text = fs.readFileSync(path.join(path.dirname(socket), `${path.basename(socket).replace(/\.sock$/, '')}.log`), 'utf8');
    return text.trim().split('\n').slice(-3).join(' | ');
  } catch {
    return '';
  }
}

// Electron's main process holds descriptors Chromium opened without close-on-exec (its CDP listener, userData files and
// locks), and a child Node spawns on Linux keeps every one, so a manager started straight from Flow would hold Flow's
// ports and files after Flow quits. It starts through bash, which closes everything above 2 and then execs it.
const FD_DIR = process.platform === 'linux' ? '/proc/$$/fd' : '/dev/fd';
const CLEAN_FDS = `for f in ${FD_DIR}/*; do n=\${f##*/}; [ "$n" -gt 2 ] 2>/dev/null && eval "exec $n>&-"; done; exec "$@"`;

async function startChild(p, env) {
  const running = await hello(p.socket);
  if (running) return { ok: true, mode: p.mode, socket: p.socket, pid: running.pid, started: false };
  if (!fs.existsSync(p.script)) return { ok: false, mode: p.mode, socket: p.socket, error: `${p.script} is missing` };
  if (!fs.existsSync('/bin/bash')) return { ok: false, mode: p.mode, socket: p.socket, error: '/bin/bash is missing, and without it the manager would keep Flow\'s open files and ports' };
  // its own session and process group too: a quit or a signal to Flow's group (e2e's leftover check) never reaches it
  const child = spawn('/bin/bash', ['-c', CLEAN_FDS, 'flow-ports-manager', p.node, ...p.args], {
    detached: true,
    stdio: 'ignore',
    cwd: '/',
    env: { ...env, ELECTRON_RUN_AS_NODE: '1' },
  });
  let spawnError = null;
  let exited = null;
  child.on('error', (e) => {
    spawnError = e;
  });
  child.on('exit', (code, signal) => {
    exited = signal || code;
  });
  child.unref();
  const t0 = Date.now();
  let h = null;
  while (!h && !spawnError && Date.now() - t0 < 10000) {
    h = await hello(p.socket);
    // exit 0 is "another manager already serves this socket": it answers on the next look
    if (!h && exited != null && exited !== 0) break;
    if (!h) await new Promise((r) => setTimeout(r, 150));
  }
  if (h) return { ok: true, mode: p.mode, socket: p.socket, pid: h.pid, started: h.pid === child.pid };
  const why = spawnError ? spawnError.message : exited != null ? `it exited (${exited})` : 'it did not answer in 10 s';
  const tail = logTail(p.socket);
  return { ok: false, mode: p.mode, socket: p.socket, error: `could not start the port manager: ${why}${tail ? `; its log: ${tail}` : ''}` };
}

async function startLaunchd(p, opts) {
  const launchctl = opts.launchctl || process.env.FLOW_PORTS_LAUNCHCTL || '/bin/launchctl';
  const lc = (args) => run(launchctl, args);
  const domain = `gui/${process.getuid()}`;
  const target = `${domain}/${LABEL}`;
  let written = null;
  try {
    written = fs.readFileSync(p.plistPath, 'utf8');
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
  const changed = written !== p.plist;
  if (!changed) {
    const h = await hello(p.socket);
    if (h) return { ok: true, mode: p.mode, socket: p.socket, pid: h.pid, started: false };
  } else {
    fs.mkdirSync(path.dirname(p.plistPath), { recursive: true });
    const tmp = `${p.plistPath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, p.plist, { mode: 0o644 });
    fs.renameSync(tmp, p.plistPath);
  }
  const loaded = (await lc(['print', target])).ok;
  // the old definition's manager saves its leases and waiting sign-ins on the way out; the new one takes them up
  if (loaded && changed) await lc(['bootout', target]);
  if (!loaded || changed) {
    let b = null;
    for (let i = 0; i < 5; i++) {
      b = await lc(['bootstrap', domain, p.plistPath]);
      if (b.ok || (await lc(['print', target])).ok) break;
      await new Promise((r) => setTimeout(r, 500));
    }
    if (!b.ok && !(await lc(['print', target])).ok) {
      return { ok: false, mode: p.mode, socket: p.socket, error: `launchctl bootstrap ${domain} ${p.plistPath} failed: ${b.out}` };
    }
  } else {
    // loaded as written but nothing answers: it ended with success (KeepAlive leaves it down) or launchd is waiting
    // to start it again; kickstart without -k starts it only if it is not running
    await lc(['kickstart', target]);
  }
  let h = await waitHello(p.socket, 10000);
  if (!h) {
    // running but not answering: hung
    await lc(['kickstart', '-k', target]);
    h = await waitHello(p.socket, 10000);
  }
  if (!h) {
    const tail = logTail(p.socket);
    return { ok: false, mode: p.mode, socket: p.socket, error: `launchd runs ${LABEL} but no port manager answers on ${p.socket}${tail ? `; its log: ${tail}` : ''}` };
  }
  return { ok: true, mode: p.mode, socket: p.socket, pid: h.pid, started: true };
}

function electronUserData() {
  if (process.type !== 'browser') return null;
  return require('electron').app.getPath('userData');
}

let chosen = null;
let exported = null;           // what ensureRunning last put in FLOW_PORTS_SOCKET
let pending = null;
let keeper = null;
let stopped = false;
let restartTimer = null;
let retries = 0;
let logger = (m) => console.error(`[flow] port manager: ${m}`);

function addressOf(sock) {
  try {
    return client.connectPath(sock);
  } catch (e) {
    logger(`could not find the socket address of ${sock}: ${e.message}`);
    return null;
  }
}

// A socket path too long for a socket address is reached through a short one (client.connectPath). Terminals get that
// one, so a client that only connects to the path it is given (an older Claude) reaches the manager too.
function exportAddress(r, env) {
  if (!r.ok || !r.address || r.address === r.socket) return;
  env.FLOW_PORTS_SOCKET = r.address;
  exported = r.address;
}

async function start(p, opts) {
  let r;
  try {
    r = p.mode === 'launchd' ? await startLaunchd(p, opts) : await startChild(p, opts.env || process.env);
  } catch (e) {
    return { ok: false, mode: p.mode, socket: p.socket, error: e.message };
  }
  if (r.ok) r.address = addressOf(p.socket);
  exportAddress(r, opts.env || process.env);
  return r;
}

// One open connection while this Flow runs: it keeps a private manager from ending as idle, and if the manager goes
// away (crash, upgrade hand-over) it is started again.
function keep(p, opts) {
  if (keeper || stopped) return;
  client.connect({ socket: p.socket, timeout: 3000 }).then((c) => {
    if (stopped || keeper) {
      c.close();
      return;
    }
    keeper = c;
    c.unref();
    retries = 0;
    c.onclose = () => {
      keeper = null;
      if (!stopped) restartLater(p, opts);
    };
  }, () => restartLater(p, opts));
}

function restartLater(p, opts) {
  if (stopped) return;
  clearTimeout(restartTimer);
  const delay = Math.min(60000, 2000 * 2 ** Math.min(retries++, 5));
  restartTimer = setTimeout(() => {
    start(p, opts).then((r) => {
      if (r.ok) keep(p, opts);
      else {
        logger(r.error);
        restartLater(p, opts);
      }
    });
  }, delay);
  restartTimer.unref();
}

function ensureRunning(opts = {}) {
  if (pending) return pending;
  if (opts.log) logger = opts.log;
  const env = opts.env || process.env;
  // FLOW_PORTS_SOCKET holding the short address this module put there still means the socket path chosen before
  const planEnv = chosen && exported && env.FLOW_PORTS_SOCKET === exported ? { ...env, FLOW_PORTS_SOCKET: chosen.socket } : env;
  let p;
  try {
    p = plan({ ...opts, env: planEnv, userData: opts.userData || electronUserData() });
  } catch (e) {
    return Promise.resolve({ ok: false, error: e.message });
  }
  chosen = p;
  stopped = false;
  if (p.socket !== client.defaultSocket(opts.platform, opts.home)) {
    env.FLOW_PORTS_SOCKET = p.socket;
    exported = p.socket;
  }
  pending = start(p, opts).then((r) => {
    pending = null;
    if (r.ok) keep(p, opts);
    else {
      logger(r.error);
      restartLater(p, opts);
    }
    return r;
  });
  return pending;
}

function stop() {
  stopped = true;
  clearTimeout(restartTimer);
  if (keeper) keeper.close();
  keeper = null;
}

function socket() {
  return chosen ? chosen.socket : client.socketPath();
}

// where to connect: socket() itself, or its short address when socket() is too long for one (null: nothing there)
function address() {
  return addressOf(socket());
}

module.exports = { ensureRunning, stop, socket, address, plan, plistFor, bundleOf, LABEL };
