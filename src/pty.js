'use strict';
// Terminals backed by tmux. Every Flow terminal is a tmux session flow_<id> on Flow's own socket;
// every (BrowserWindow, id) pair owns one node-pty process running a tmux client attached to it.
// Closing a window or quitting Flow kills the clients only, so the agents keep running.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile, spawn } = require('child_process');
const nodePty = require('node-pty');

const HOME = os.homedir();
const CONF = path.join(__dirname, 'flow-tmux.conf');
// Flow's own commands (flow-ports), first on every Flow terminal's PATH
const APP_BIN = path.join(__dirname, '..', 'bin');
// FLOW_SSH: the ssh a Flow started with it runs instead (a test's stand-in host)
const SSH = process.env.FLOW_SSH || '/usr/bin/ssh';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PANE_RE = /^%\d+$/;
const HOST_RE = /^[A-Za-z0-9_.@%+:[\]-]+$/;
const FLUSH_MS = 8;
const FLUSH_BYTES = 256 * 1024;
const ECHO_BYTES = 16;
const ATTACH_MIN_COLS = 80;
const ATTACH_MIN_ROWS = 24;
const WINDOW_SIZE_MODES = new Set(['largest', 'smallest', 'latest', 'manual']);
const STRIP_ENV = ['CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_SSE_PORT', 'TMUX', 'TMUX_PANE', 'ELECTRON_RUN_AS_NODE'];
// Claude Code drops to 256 colors whenever $TMUX is set unless CLAUDE_CODE_TMUX_TRUECOLOR is set
// (claude 2.1.296: `if(a.TMUX&&u.level>2)return u.level=2`). Flow's tmux passes RGB through to
// xterm.js (flow-tmux.conf), so it is set for every Flow session, also via new-session -e because a
// tmux server started by an older Flow keeps its old global environment.
const TRUECOLOR_ENV = { COLORTERM: 'truecolor', CLAUDE_CODE_TMUX_TRUECOLOR: '1' };
// The login shell starts from the same small environment launchd gives a fresh Terminal window, so
// variables of whatever process launched Flow (a parent Claude Code session, iTerm, a dev shell)
// never leak into Flow's terminals.
const BASE_ENV = ['HOME', 'USER', 'LOGNAME', 'SHELL', 'TMPDIR', 'SSH_AUTH_SOCK', '__CF_USER_TEXT_ENCODING',
  'COMMAND_MODE', 'LANG', 'LC_ALL', 'LC_CTYPE', 'LC_MESSAGES', 'LC_COLLATE', 'LC_NUMERIC', 'LC_TIME', 'LC_MONETARY'];
// On Linux node-pty (forkpty) and libuv fork without closing the descriptors Electron opened
// without CLOEXEC; on macOS both spawn with POSIX_SPAWN_CLOEXEC_DEFAULT. A tmux server started from
// Flow would keep them after Flow quits, the DevTools port among them, so children start through
// bash, which closes everything above stderr and execs the real program. --posix: no BASH_ENV.
const CLOSE_FDS = 'for f in /proc/self/fd/*; do n=${f##*/}; ((n > 2)) && exec {n}>&-; done; exec "$@"';
const spawnable = (file, args) => (process.platform === 'linux'
  ? ['/bin/bash', ['--posix', '-c', CLOSE_FDS, 'flow', file, ...args]]
  : [file, args]);

const cfg = { socket: 'flow', version: '0', tmux: null, env: null, ready: null, userData: null, notify: () => {} };
const clients = new Map();   // `${webContentsId}\0${id}` -> client
const running = new Set();   // clients whose process has not reported its exit yet, dropped ones included
const remotes = new Map();   // sanitized id -> { host, attach, own, located } (own: on Flow's tmux server on the host)
const confSent = new Map();  // ssh host -> promise of Flow's tmux conf written there (once per run)
const hostDown = new Map();  // ssh host -> { failures, until, error } while connections to it fail
const recoveryProcesses = new Map(); // terminal id -> exact remote pid/start pairs whose target was already destroyed
let attachClientSeq = 0;            // unique tmux option per attached client, so a late resize cannot match its replacement
let whenIdle = null;         // set while shutdown() waits for running to empty

// ---------- helpers ----------

const sanitize = (id) => String(id == null ? '' : id).replace(/[^A-Za-z0-9_-]/g, '');
const keyOf = (wcId, id) => wcId + '\0' + id;
const shq = (s) => "'" + String(s).replace(/'/g, "'\\''") + "'";

function toInt(v, def, min, max) {
  const n = Math.floor(Number(v));
  if (!Number.isFinite(n)) return def;
  return Math.min(max, Math.max(min, n));
}

function expandHome(p) {
  if (p === '~') return HOME;
  if (p.startsWith('~/')) return path.join(HOME, p.slice(2));
  return p;
}

function isDir(p) {
  try {
    return fs.statSync(p).isDirectory();
  } catch (e) {
    if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return false;
    throw e;
  }
}

function isExecutable(p) {
  try {
    fs.accessSync(p, fs.constants.X_OK);
    return fs.statSync(p).isFile();
  } catch (e) {
    if (e.code === 'ENOENT' || e.code === 'EACCES' || e.code === 'ENOTDIR') return false;
    throw e;
  }
}

function whichIn(name, pathVar) {
  for (const dir of String(pathVar || '').split(':')) {
    if (dir && isExecutable(path.join(dir, name))) return path.join(dir, name);
  }
  return null;
}

function claudeDir() {
  const dir = cfg.env && cfg.env.CLAUDE_CONFIG_DIR;
  return dir ? expandHome(dir) : path.join(HOME, '.claude');
}

// A transcript once found stays where it is: the last place found is tried first, so a scan of every window does not
// read every project folder for each claude each time.
const transcriptAt = new Map();   // session id -> its transcript, where last found
function transcriptOf(sessionId) {
  const root = path.join(claudeDir(), 'projects'), known = transcriptAt.get(sessionId);
  if (known && known.startsWith(root + path.sep) && fs.existsSync(known)) return known;
  transcriptAt.delete(sessionId);
  let dirs;
  try {
    dirs = fs.readdirSync(root);
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
  for (const d of dirs) {
    const f = path.join(root, d, sessionId + '.jsonl');
    if (fs.existsSync(f)) {
      transcriptAt.set(sessionId, f);
      return f;
    }
  }
  return null;
}
const transcriptExists = (sessionId) => !!transcriptOf(sessionId);

function resolveClaude() {
  // FLOW_CLAUDE: the claude a Flow started with it runs instead (a test of another Claude Code build)
  if (process.env.FLOW_CLAUDE) return process.env.FLOW_CLAUDE;
  for (const p of [path.join(HOME, 'bin', 'claude'), path.join(HOME, '.local', 'bin', 'claude')]) {
    if (isExecutable(p)) return p;
  }
  // Not found: the bare name still runs through the login shell, so an alias or function works and
  // a real "command not found" shows up in the terminal itself.
  return whichIn('claude', cfg.env && cfg.env.PATH) || 'claude';
}

// ---------- the command that resumes a conversation ----------

const SESSION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const shWord = (s) => (/^[\w@%+=:,./-]+$/.test(s) ? s : shq(s));
const shPath = (p) => (p === HOME ? '~' : p.startsWith(HOME + '/') ? '~/' + shWord(p.slice(HOME.length + 1)) : shWord(p));
const TRANSCRIPT_HEAD = 256 * 1024;

// The folder a transcript's conversation ran in, from its first entry that has one: Claude Code keeps a conversation
// under that folder's project and resumes it only from there.
function cwdIn(text) {
  for (const line of text.split('\n')) {
    if (!line.includes('"cwd"')) continue;
    try {
      const e = JSON.parse(line);
      if (e && typeof e.cwd === 'string' && e.cwd.startsWith('/')) return e.cwd;
    } catch (err) {
      if (!(err instanceof SyntaxError)) throw err;
    }
  }
  return null;
}

async function headOf(file) {
  const h = await fs.promises.open(file, 'r');
  try {
    const buf = Buffer.alloc(TRANSCRIPT_HEAD);
    const { bytesRead } = await h.read(buf, 0, TRANSCRIPT_HEAD, 0);
    return buf.toString('utf8', 0, bytesRead);
  } finally {
    await h.close();
  }
}

// What to type in any terminal to get back into conversation sessionId (owner, Nov 2 14:5x: a copied command found no
// conversation on the Mac): the claude Flow runs, with the CLAUDE_CONFIG_DIR it runs with, in the folder the
// transcript says the conversation ran in. A window on another host gets ssh and that host's own claude and transcript.
// { command }, or { error } when there is no transcript (nothing to resume yet) or the host can't be reached.
// opts: { host, cwd }, the window's; its cwd is used only when the transcript names no folder.
async function resumeCommand(sessionId, opts) {
  await cfg.ready;
  const sid = String(sessionId == null ? '' : sessionId);
  if (!SESSION_ID_RE.test(sid)) return { error: `not a conversation id: ${sid.slice(0, 60)}` };
  const host = opts && typeof opts.host === 'string' ? opts.host : '';
  const own = opts && typeof opts.cwd === 'string' && /^(~($|\/)|\/)/.test(opts.cwd) ? opts.cwd : '';
  if (host) {
    const find = `f=$(find "$HOME/.claude/projects" -maxdepth 2 -name ${shq(sid + '.jsonl')} -print 2>/dev/null | head -n 1); ` +
      `[ -n "$f" ] || exit 3; head -c ${TRANSCRIPT_HEAD} "$f"`;
    let r;
    try {
      r = await sshExec(host, ['sh', '-c', find]);
    } catch (e) {
      return { error: `${host} could not be reached: ${e.message}` };
    }
    if (r.code === 3) return { error: `this conversation has no transcript on ${host} yet` };
    if (r.code !== 0) return { error: `could not read the transcript on ${host}: ${String(r.stderr).trim().slice(0, 200)}` };
    const cwd = cwdIn(String(r.stdout));
    const at = cwd ? shWord(cwd) : own === '~' ? '"$HOME"' : own.startsWith('~/') ? '"$HOME"/' + shq(own.slice(2)) : own ? shWord(own) : '';
    const inner = `${at ? `cd ${at} && ` : ''}claude --resume ${sid}`;
    return { command: `ssh -t ${shWord(host)} ${shq('exec "$SHELL" -lic ' + shq(inner))}` };
  }
  const file = transcriptOf(sid);
  if (!file) return { error: 'this conversation has no transcript yet' };
  const cwd = cwdIn(await headOf(file)) || (own && expandHome(own));
  const dir = cfg.env && cfg.env.CLAUDE_CONFIG_DIR;
  return { command: `${cwd ? `cd ${shPath(cwd)} && ` : ''}${dir ? `CLAUDE_CONFIG_DIR=${shPath(expandHome(dir))} ` : ''}${shPath(resolveClaude())} --resume ${sid}` };
}

// Whether conversation sessionId still runs in flow_<id> (MAC_NOTES 26): some process in its panes, or their children,
// carries the id on its command line, which is the claude Flow started there, or the shell about to start it. Once that
// claude has exited, the pane's shell no longer carries it, and the id is stale for that window. null when there is no
// such session.
async function holds(id, sessionId, opts) {
  const sid = sanitize(id);
  const conv = String(sessionId == null ? '' : sessionId);
  if (!sid || !SESSION_ID_RE.test(conv)) return null;
  const remote = await remoteAt(id, opts);
  const panes = await runner(remote)(['list-panes', '-s', '-t', sessionTarget(sid, remote), '-F', '#{pane_pid}']);
  if (panes.code !== 0) {
    if (noServer(panes.stderr) || noTarget(panes.stderr)) return null;
    throw new Error('tmux list-panes: ' + panes.stderr);
  }
  const ps = remote ? await sshExec(remote.host, ['ps', '-axww', '-o', 'pid=,ppid=,args=']) : await exec('/bin/ps', ['-axww', '-o', 'pid=,ppid=,args='], 10000);
  if (ps.code !== 0) throw new Error('ps: ' + ps.stderr);
  const kids = new Map();
  const args = new Map();
  for (const line of ps.stdout.split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s(.*)$/.exec(line);
    if (!m) continue;
    args.set(m[1], m[3]);
    if (!kids.has(m[2])) kids.set(m[2], []);
    kids.get(m[2]).push(m[1]);
  }
  const todo = panes.stdout.split('\n').filter((p) => /^\d+$/.test(p));
  for (const seen = new Set(); todo.length;) {
    const pid = todo.pop();
    if (seen.has(pid)) continue;
    seen.add(pid);
    if ((args.get(pid) || '').includes(conv)) return true;
    todo.push(...(kids.get(pid) || []));
  }
  return false;
}

// ---------- login environment (resolved once at startup) ----------

function finishEnv(env) {
  for (const k of STRIP_ENV) delete env[k];
  for (const k of Object.keys(env)) if (k.startsWith('FLOW_') || k.startsWith('ELECTRON_')) delete env[k];
  for (const k of ['_', 'SHLVL', 'PWD', 'OLDPWD']) delete env[k];
  env.TERM = 'xterm-256color';
  env.COLORTERM = TRUECOLOR_ENV.COLORTERM;
  env.CLAUDE_CODE_TMUX_TRUECOLOR = TRUECOLOR_ENV.CLAUDE_CODE_TMUX_TRUECOLOR;
  if (!env.LANG) env.LANG = 'en_US.UTF-8';
  env.TERM_PROGRAM = 'Flow';
  env.TERM_PROGRAM_VERSION = cfg.version;
  if (!env.HOME) env.HOME = HOME;
  env.PATH = [APP_BIN, ...String(env.PATH || '').split(':').filter((p) => p && p !== APP_BIN)].join(':');
  return env;
}

// The environment every session Flow makes gets with new-session -e: a tmux server started by an older Flow keeps the
// global environment it started with. FLOW_PORTS_SOCKET, read at each start: a Flow running a port manager of its own
// (a test copy, a side-by-side version) has it set by src/ports/install.js once that manager runs, after init, and its
// Claudes sign in through that manager, not the machine's.
const sessionEnv = () => [...Object.entries(TRUECOLOR_ENV), ['PATH', cfg.env.PATH],
  ...(process.env.FLOW_PORTS_SOCKET ? [['FLOW_PORTS_SOCKET', process.env.FLOW_PORTS_SOCKET]] : [])].flatMap(([k, v]) => ['-e', `${k}=${v}`]);

function fallbackEnv() {
  const env = { ...process.env };
  const parts = String(env.PATH || '/usr/bin:/bin:/usr/sbin:/sbin').split(':');
  for (const extra of [path.join(HOME, '.local', 'bin'), path.join(HOME, 'bin'), '/opt/homebrew/bin']) {
    if (!parts.includes(extra)) parts.unshift(extra);
  }
  env.PATH = parts.join(':');
  return env;
}

function resolveLoginEnv() {
  const base = {};
  for (const k of BASE_ENV) if (process.env[k] != null) base[k] = process.env[k];
  base.HOME = base.HOME || HOME;
  base.SHELL = base.SHELL || '/bin/zsh';
  base.USER = base.USER || os.userInfo().username;
  base.LOGNAME = base.LOGNAME || base.USER;
  base.PATH = '/usr/bin:/bin:/usr/sbin:/sbin';
  const marker = '__FLOW_ENV_' + process.pid + '__';
  return new Promise((resolve) => {
    execFile(...spawnable('/bin/zsh', ['-ilc', `printf '%s\\0' ${marker}; env -0`]),
      { env: base, cwd: HOME, timeout: 20000, maxBuffer: 16 << 20, encoding: 'utf8' },
      (err, stdout) => {
        const out = String(stdout || '');
        const at = out.indexOf(marker + '\0');
        let env = null;
        if (at >= 0) {
          env = {};
          for (const entry of out.slice(at + marker.length + 1).split('\0')) {
            const eq = entry.indexOf('=');
            if (eq > 0) env[entry.slice(0, eq)] = entry.slice(eq + 1);
          }
        }
        if (!env || !env.PATH) {
          console.error('[flow] could not read the login environment from /bin/zsh -ilc (' +
            (err ? err.message : 'no output') + '); using the app environment instead');
          env = fallbackEnv();
        } else if (err) {
          console.error('[flow] /bin/zsh -ilc exited with an error after printing the environment: ' + err.message);
        }
        resolve(finishEnv(env));
      });
  });
}

function findTmux(env) {
  if (isExecutable('/opt/homebrew/bin/tmux')) return '/opt/homebrew/bin/tmux';
  return whichIn('tmux', env.PATH) || whichIn('tmux', process.env.PATH);
}

function init(opts) {
  cfg.socket = opts.socket || 'flow';
  cfg.version = opts.version || '0';
  cfg.userData = opts.userData || null;
  if (typeof opts.notify === 'function') cfg.notify = opts.notify;
  cfg.ready = resolveLoginEnv().then(async (env) => {
    cfg.env = env;
    cfg.tmux = findTmux(env);
    if (!cfg.tmux) console.error('[flow] tmux was not found (looked for /opt/homebrew/bin/tmux and on PATH)');
    else await reloadConf();
    return env;
  });
  return cfg.ready;
}

// The tmux server outlives Flow (the agents keep running) and reads -f only when it starts, so each Flow start loads
// the conf into a server that is already up: conf changes arrive without ending any agent. No server: nothing to do.
async function reloadConf() {
  let r;
  try {
    r = await exec(cfg.tmux, ['-u', '-L', cfg.socket, '-f', CONF, 'source-file', CONF], 10000);
  } catch (e) {
    console.error(`[flow] could not load ${CONF} into the running tmux server: ${e.message}`);
    return;
  }
  if (r.code !== 0 && !noServer(r.stderr)) console.error(`[flow] could not load ${CONF} into the running tmux server: ${r.stderr}`);
}

// ---------- running tmux ----------

const noServer = (s) => /no server running|error connecting to|server exited unexpectedly/i.test(s);
// tmux 3.4 says "no current target" when a server is up but holds no session yet (a cold start, before the first
// new-session has made one).
const noTarget = (s) => /can't find (session|window|pane)|session not found|no such session|no current target/i.test(s);

function exec(file, args, timeout, env) {
  return new Promise((resolve, reject) => {
    execFile(...spawnable(file, args), { env: env ? { ...cfg.env, ...env } : cfg.env, timeout, maxBuffer: 16 << 20, encoding: 'utf8' }, (err, stdout, stderr) => {
      if (err && typeof err.code !== 'number') {
        reject(Object.assign(new Error(`${path.basename(file)} ${args.filter((a) => !a.startsWith('-')).slice(0, 3).join(' ')}: ${err.killed ? 'timed out' : err.message}`),
          { timedOut: !!err.killed }));
        return;
      }
      resolve({ code: err ? err.code : 0, stdout: String(stdout), stderr: String(stderr).trim() });
    });
  });
}

const ENXIO = os.constants.errno.ENXIO;
function isPtyExhausted(error) {
  return process.platform === 'darwin' && !!error && error.code === 'ENXIO' &&
    typeof error.errno === 'number' && error.errno === ENXIO && error.syscall === 'posix_openpt';
}

async function heldPtyMasters() {
  return new Promise((resolve) => {
    execFile('/usr/sbin/lsof', ['-nP', '-a', '-p', String(process.pid), '-Ffn'],
      { env: cfg.env, timeout: 5000, maxBuffer: 1 << 20, encoding: 'utf8' }, (error, stdout, stderr) => {
        if (error) {
          resolve({ count: null, error: String(stderr || '').trim() || error.message });
          return;
        }
        const fds = new Set();
        let fd = null;
        for (const line of String(stdout || '').split('\n')) {
          if (line.startsWith('f')) {
            const match = /^f(\d+)$/.exec(line);
            fd = match ? Number(match[1]) : null;
          } else if (line.startsWith('p')) fd = null;
          else if (line === 'n/dev/ptmx' && fd !== null) fds.add(fd);
        }
        resolve({ count: fds.size, error: null });
      });
  });
}

async function ptyExhaustion(error) {
  if (!isPtyExhausted(error)) return null;
  const held = await heldPtyMasters();
  if (held.error) console.error(`could not count Flow's PTY masters: ${held.error}`);
  const count = held.count;
  const holding = count == null ? 'Flow could not count its open PTY masters.' : `Flow holds ${count} PTY master${count === 1 ? '' : 's'}.`;
  return {
    ok: false,
    error: `The Mac is out of terminals. ${holding} Retrying automatically.`,
    code: 'ENXIO', errno: error.errno, syscall: error.syscall, ptyMasters: count, retry: true,
  };
}

async function runLocal(args) {
  await cfg.ready;
  if (!cfg.tmux) throw new Error('tmux was not found (looked for /opt/homebrew/bin/tmux and on PATH)');
  return exec(cfg.tmux, ['-u', '-L', cfg.socket, '-f', CONF, ...args], 10000);
}

function controlPath() {
  const dir = path.join('/tmp', 'flow-' + process.getuid());
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = fs.statSync(dir);
  if (st.uid !== process.getuid() || (st.mode & 0o077) !== 0) {
    throw new Error(`refusing to use ${dir} for ssh control sockets: it must be private to this user`);
  }
  return path.join(dir, 'cm-%C');
}

const sshArgs = (host, argv) => ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', '-o', 'ControlMaster=auto',
  '-o', 'ControlPath=' + controlPath(), '-o', 'ControlPersist=120', '--', host, argv.map(shq).join(' ')];

// After a failed connection, calls to that host fail with the same error until a backoff has passed (5 s, doubling up
// to 60 s), so an unreachable host does not get a new ssh for every pane poll. The first failure of a streak is logged.
function backingOff(host) {
  const down = hostDown.get(host);
  if (down && Date.now() < down.until) throw new Error(down.error);
}

function hostFailed(host, stderr) {
  const prev = hostDown.get(host);
  const failures = prev ? prev.failures + 1 : 1;
  const error = `ssh ${host}: ${stderr || 'connection failed'}`;
  hostDown.set(host, { failures, until: Date.now() + Math.min(60000, 5000 * 2 ** (failures - 1)), error });
  if (!prev) console.error(`[flow] ${error}`);
  return error;
}

// The Mac's network is back or Flow came to the front again (vmfiles.retryNow): the next ssh to host runs at once and a
// failure starts a new streak.
function sshRetry(host) {
  hostDown.delete(checkHost(host));
}

async function sshExec(host, argv, timeout = 25000) {
  await cfg.ready;
  backingOff(host);
  const r = await exec(SSH, sshArgs(host, argv), timeout);
  if (r.code === 255) throw new Error(hostFailed(host, r.stderr));
  hostDown.delete(host);
  return r;
}

// sshExec for a long or binary transfer (vmfiles.js): the ssh process itself, stdout and stderr as Buffers, stdin a pipe
// when opts.stdin. The same connection, options and backoff; a process ended early with kill() leaves the backoff as is.
async function sshSpawn(host, argv, opts) {
  await cfg.ready;
  const h = checkHost(host);
  backingOff(h);
  const child = spawn(...spawnable(SSH, sshArgs(h, argv)), { env: cfg.env, stdio: [opts && opts.stdin ? 'pipe' : 'ignore', 'pipe', 'pipe'] });
  // A failed spawn (EAGAIN, EMFILE) is reported on nextTick: with this listener it can never be an uncaught error, even
  // for a caller that listens late; callers' own listeners get it too.
  child.on('error', (e) => console.error(`[flow] ssh to ${h} could not start: ${e.message}`));
  let stderr = '';
  child.stderr.on('data', (b) => { if (stderr.length < 4000) stderr += b; });
  child.on('close', (code) => {
    if (code === 255) hostFailed(h, stderr.trim());
    else if (code !== null) hostDown.delete(h);
  });
  return child;
}

// own: Flow's own tmux server on that host (the same socket name as here), not the host's default server.
const runRemote = (host, args, own) => sshExec(host, own ? ['tmux', '-L', cfg.socket, ...args] : ['tmux', ...args]);

// On a host, the sessions Flow makes live on Flow's own tmux server, with Flow's conf; an attach window (ccm) is a session
// of the host's default server. A flow_<id> session already on the default server stays there (made before Flow had its
// own server there, or broken out of an attach window's team: a pane cannot move between servers).
function remoteFor(id, opts) {
  const sid = sanitize(id);
  if (opts && typeof opts === 'object' && opts.host) {
    const host = checkHost(opts.host);
    const attach = opts.attach ? String(opts.attach) : null;
    if (attach && !exactAttachTarget(attach)) throw new Error(`invalid tmux attach target: ${attach}`);
    const known = remotes.get(sid);
    if (known && known.host === host && known.attach === attach) return known;
    const r = { host, attach, own: !attach, located: !!attach };
    remotes.set(sid, r);
    return r;
  }
  return remotes.get(sid) || null;
}

// Finds the server a Flow session of that host is on, once per run: Flow's own, else the default one; a new session goes
// to Flow's own server.
async function locate(sid, remote) {
  if (remote.located) return;
  const target = ['has-session', '-t', '=flow_' + sid];
  const own = await runRemote(remote.host, target, true);
  if (own.code !== 0 && !noServer(own.stderr) && !noTarget(own.stderr)) throw new Error(`tmux has-session on ${remote.host}: ${own.stderr}`);
  if (own.code !== 0) {
    const other = await runRemote(remote.host, target, false);
    if (other.code !== 0 && !noServer(other.stderr) && !noTarget(other.stderr)) throw new Error(`tmux has-session on ${remote.host}: ${other.stderr}`);
    if (other.code === 0) remote.own = false;
  }
  remote.located = true;
}

async function remoteAt(id, opts) {
  const remote = remoteFor(id, opts);
  if (remote) await locate(sanitize(id), remote);
  return remote;
}

// Flow's tmux conf goes to ~/.flow/flow-tmux.conf on the host before Flow's first session there in this run, and into
// Flow's server there if it is already up (as on this Mac).
const HOST_CONF = '.flow/flow-tmux.conf';
function sendConf(host) {
  if (!confSent.has(host)) {
    const write = 'umask 077 && mkdir -p "$HOME/.flow" && printf %s "$1" > "$HOME/.flow/flow-tmux.conf.$$" && ' +
      'mv -f "$HOME/.flow/flow-tmux.conf.$$" "$HOME/.flow/flow-tmux.conf" && printf %s "$HOME"';
    confSent.set(host, (async () => {
      const w = await sshExec(host, ['sh', '-c', write, 'sh', fs.readFileSync(CONF, 'utf8')]);
      if (w.code !== 0) throw new Error(`could not write ~/${HOST_CONF} on ${host}: ${w.stderr}`);
      const r = await runRemote(host, ['source-file', `${w.stdout}/${HOST_CONF}`], true);
      if (r.code !== 0 && !noServer(r.stderr)) console.error(`[flow] could not load ~/${HOST_CONF} into Flow's tmux server on ${host}: ${r.stderr}`);
    })().catch((e) => {
      confSent.delete(host);
      throw e;
    }));
  }
  return confSent.get(host);
}

// A command line for the host's shell: strings are quoted, { raw } pieces are left for that shell (to expand $HOME).
const hostLine = (args) => args.map((a) => (typeof a === 'string' ? shq(a) : a.raw)).join(' ');
const hostPath = (p) => (p === '~' ? { raw: '"$HOME"' } : p.startsWith('~/') ? { raw: '"$HOME"/' + shq(p.slice(2)) } : p);

function checkHost(host) {
  const h = String(host).trim();
  if (!HOST_RE.test(h) || h.startsWith('-')) throw new Error('invalid ssh host: ' + h);
  return h;
}

// Session (or window) target for tmux -t. Exact matching prevents a saved `ccm` target from resolving to `ccm-old`.
const ATTACH_PART = '[A-Za-z0-9_.-]+';
const attachParts = (attach) => new RegExp(`^(${ATTACH_PART})(?::(${ATTACH_PART}))?$`).exec(String(attach || ''));
const exactAttachTarget = (attach) => {
  const m = attachParts(attach);
  return m ? `=${m[1]}${m[2] ? `:${/^\d+$/.test(m[2]) ? m[2] : `=${m[2]}`}` : ''}` : '';
};
const attachIsWindow = (attach) => !!(attachParts(attach) || [])[2];
const sessionTarget = (sid, remote) => (remote && remote.attach ? exactAttachTarget(remote.attach) || '__invalid_attach__' : '=flow_' + sid);
const windowTarget = (t) => (t.includes(':') ? t : t + ':');
const runner = (remote) => (remote ? (args) => runRemote(remote.host, args, remote.own) : runLocal);

// ---------- clients ----------

function flush(c) {
  if (c.timer) {
    clearTimeout(c.timer);
    c.timer = null;
  }
  if (!c.chunks.length) return;
  const data = c.chunks.length === 1 ? c.chunks[0] : c.chunks.join('');
  c.chunks = [];
  c.size = 0;
  c.sent = performance.now();
  if (!c.quiet && !c.wc.isDestroyed()) c.wc.send('term:data', c.id, data);
}

// A key's echo (a few bytes after a quiet spell) goes to the window at once. Anything larger waits FLUSH_MS for the
// rest of it, so a screen redrawn in several reads still reaches the window whole, and a burst still costs at most one
// message per FLUSH_MS.
function queue(c, data) {
  if (c.quiet) return;
  c.chunks.push(data);
  c.size += data.length;
  if (c.size >= FLUSH_BYTES) flush(c);
  else if (!c.timer) {
    if (c.size <= ECHO_BYTES && performance.now() - (c.sent || -Infinity) >= FLUSH_MS) flush(c);
    else c.timer = setTimeout(() => flush(c), FLUSH_MS);
  }
}

function clearAttachClient(c) {
  if (!c.attachRemote || !c.attachClientVariable || c.attachClearing) return;
  c.attachClearing = true;
  runRemote(c.attachRemote.host, ['set-environment', '-u', '-t', exactAttachTarget(c.attachRemote.attach), c.attachClientVariable], false)
    .catch((e) => { if (!hostDown.has(c.attachRemote.host)) console.error(`[flow] cleanup of ${c.id} on ${c.attachRemote.host} failed: ${e.message}`); });
}

function onClientExit(c, exitCode, signal) {
  if ((exitCode !== 0 || signal) && !c.dropped) clearAttachClient(c);
  if (!c.quiet) flush(c);
  if (clients.get(c.key) === c) clients.delete(c.key);
  if (!c.quiet && !c.quietExit && !c.wc.isDestroyed()) {
    c.wc.send('term:exit', c.id, typeof exitCode === 'number' ? exitCode : (signal ? 128 + signal : 0));
  }
}

// Ends one client without telling its window (detach, re-open, window gone).
function drop(c) {
  c.quiet = true;
  c.dropped = true;
  c.attachWanted = null;
  clearAttachClient(c);
  if (c.timer) clearTimeout(c.timer);
  c.timer = null;
  c.chunks = [];
  if (clients.get(c.key) === c) clients.delete(c.key);
  try {
    c.proc.kill();
  } catch (e) {
    if (e.code !== 'ESRCH') console.error(`[flow] could not stop the tmux client of ${c.id}: ${e.message}`);
  }
}

function spawnClient(wc, id, file, args, cols, rows, cwd) {
  const proc = nodePty.spawn(...spawnable(file, args), { name: 'xterm-256color', cols, rows, cwd, env: cfg.env });
  const c = { key: keyOf(wc.id, id), id, wcId: wc.id, wc, proc, chunks: [], size: 0, timer: null, quiet: false, quietExit: false };
  clients.set(c.key, c);
  running.add(c);
  proc.onData((d) => queue(c, d));
  proc.onExit(({ exitCode, signal }) => {
    running.delete(c);
    if (whenIdle && !running.size) whenIdle();
    onClientExit(c, exitCode, signal);
  });
  return c;
}

// A fork (forkFrom: the parent's session id) starts as a copy of the parent under its own id; once its own transcript
// exists it always resumes that, so a restart never forks the parent again.
function claudeArgs(sessionId, resume, forkFrom) {
  if (!sessionId) return '';
  if ((resume || forkFrom) && transcriptExists(sessionId)) return ' --resume ' + sessionId;
  if (forkFrom && transcriptExists(forkFrom)) return ' --resume ' + forkFrom + ' --fork-session --session-id ' + sessionId;
  return ' --session-id ' + sessionId;
}

// The transcript a window's claude starts from, as claudeArgs starts it: its own conversation's when it resumes, its
// parent's when it starts as a fork, none for a new conversation.
function startedFrom(sessionId, resume, forkFrom) {
  if (!sessionId) return null;
  const own = (resume || forkFrom) ? transcriptOf(sessionId) : null;
  return own || (forkFrom ? transcriptOf(forkFrom) : null);
}

// Where a window's claude starts: the folder its conversation ran in (the first cwd of the transcript it starts from),
// since Claude Code finds a conversation to resume only under the project of the folder it starts in; the window's own
// folder (fallback) when the transcript names none, or names one that is gone.
async function conversationFolder(id, file, fallback) {
  const ran = file ? cwdIn(await headOf(file)) : null;
  if (!ran) return fallback;
  if (isDir(ran)) return ran;
  console.log(`[flow] ${id}: its conversation ran in ${ran}, which is gone, so its claude starts in ${fallback}`);
  return fallback;
}

// extra: the workspace agent's own flags (agentFlags), already quoted for the shell
function localCommand(cmd, sessionId, resume, forkFrom, extra = '') {
  if (cmd === 'shell') return ['/bin/zsh', '-il'];
  return ['/bin/zsh', '-ilc', shq(resolveClaude()) + claudeArgs(sessionId, resume, forkFrom) + extra + '; exec /bin/zsh -il'];
}
function localRecoveryCommand(sessionId, extra = '') {
  return ['/bin/zsh', '-lc', shq(resolveClaude()) + claudeArgs(sessionId, true, null) + extra + '; exec /bin/zsh -il'];
}

// The workspace agent's terminal window (SPACE.md Addendum B, src/space/agent.js) runs its Claude with Flow's MCP server
// and its instructions, however it starts: opened, woken or restored. space: { sessionId, ws, zone, name, zoneName } from
// the window's request; the flags are kept by terminal id for the wake and the restore of the same run.
const agentFlags = new Map();   // sanitized terminal id -> its flags, quoted
const agentSpaces = new Map();  // sanitized terminal id -> its space, which its hibernation record keeps
async function agentExtra(sid, space) {
  if (!space || typeof space !== 'object') return agentFlags.get(sid) || '';
  const args = await require('./space/agent').terminalArgs(space);
  const extra = args.map((a) => ' ' + zshWord(String(a))).join('');
  agentFlags.set(sid, extra);
  agentSpaces.set(sid, space);
  return extra;
}

// For a host's shell: flow_ran <id> succeeds when that conversation has a transcript there and prints the folder it ran
// in (the first cwd the transcript names) when that folder is there.
const FLOW_RAN = 'flow_ran() { f=$(find "$HOME/.claude/projects" -maxdepth 2 -name "$1.jsonl" -print 2>/dev/null | head -n 1); ' +
  `[ -n "$f" ] || return 1; d=$(head -c ${TRANSCRIPT_HEAD} "$f" | grep -o '"cwd":"[^"]*"' | head -n 1 | sed 's/^"cwd":"//; s/"$//'); ` +
  '[ -n "$d" ] && [ -d "$d" ] && printf "%s\\n" "$d"; return 0; }; ';

// Runs on the remote host through tmux's default-shell, so $SHELL is the remote user's shell and the
// transcript check happens over there. A claude that resumes or forks starts in the folder its conversation ran in.
function remoteClaude(sessionId, resume, forkFrom) {
  let inner = 'claude';
  const at = 'if [ -n "$d" ]; then cd "$d"; fi; ';
  if (sessionId && (resume || forkFrom)) {
    inner = `${FLOW_RAN}if d=$(flow_ran ${sessionId}); then ${at}claude --resume ${sessionId}; ` +
      (forkFrom
        ? `elif d=$(flow_ran ${forkFrom}); then ${at}claude --resume ${forkFrom} --fork-session --session-id ${sessionId}; ` +
          `else echo 'flow: cannot fork: session ${forkFrom} has no transcript on this host'; fi`
        : `else claude --session-id ${sessionId}; fi`);
  } else if (sessionId) {
    inner = 'claude --session-id ' + sessionId;
  }
  return 'exec "$SHELL" -lic ' + shq(inner + '; exec "$SHELL" -l');
}

// The folders conversations ran in on a host, as flow_ran finds them: Map of id -> folder, for those that name one there.
async function remoteFolders(host, ids) {
  if (!ids.length) return new Map();
  const r = await sshExec(host, ['sh', '-c', `${FLOW_RAN}for i in "$@"; do d=$(flow_ran "$i") && [ -n "$d" ] && printf '%s\\t%s\\n' "$i" "$d"; done; :`, 'sh', ...ids]);
  if (r.code !== 0) throw new Error(`could not read where the conversations ran on ${host}: ${r.stderr}`);
  return new Map(r.stdout.split('\n').map((l) => l.split('\t')).filter((f) => f.length === 2 && UUID_RE.test(f[0])));
}

// Opens and kills of one terminal: an open starts once every open and kill of it before has settled, so it never finds a
// session an end is still taking down. A kill applies at once: an open of it still in flight (checking who holds its
// conversation, waiting for an ended claude, making its session) then stops and starts nothing, or ends the session it
// has just made, so no claude starts only to be ended and no session runs on with no window.
const turns = new Map();   // terminal id -> its last open or kill, until it settles
const ends = new Map();    // terminal id -> how many kills of it came while its turns were in flight
const ENDED_FIRST = 'ended before it started';
function inTurn(sid, mine) {
  turns.set(sid, mine);
  const settled = () => {
    if (turns.get(sid) !== mine) return;
    turns.delete(sid);
    ends.delete(sid);
  };
  mine.then(settled, settled);
  return mine;
}

function open(wc, opts) {
  const sid = sanitize(opts && typeof opts === 'object' ? opts.id : '');
  const at = ends.get(sid) || 0;
  const run = () => openNow(wc, opts, () => (ends.get(sid) || 0) !== at);
  return inTurn(sid, (turns.get(sid) || Promise.resolve()).then(run, run));
}

async function openNow(wc, opts, ended) {
  const o = opts && typeof opts === 'object' ? opts : {};
  const id = o.id == null ? '' : String(o.id);
  const sid = sanitize(id);
  const result = (fields) => Object.assign({ ok: false, created: false, cwd: '', cwdMissing: false, error: null }, fields);
  if (!sid) return result({ error: 'terminal id is empty' });
  if (o.cmd != null && o.cmd !== 'claude' && o.cmd !== 'shell') return result({ error: `cmd must be 'claude' or 'shell', got ${o.cmd}` });
  const cmd = o.cmd || 'claude';
  let sessionId = null;
  if (o.sessionId != null && o.sessionId !== '') {
    if (!UUID_RE.test(String(o.sessionId))) return result({ error: 'sessionId must be a UUID, got ' + o.sessionId });
    sessionId = String(o.sessionId);
  }
  let forkFrom = null;
  if (o.forkFrom != null && o.forkFrom !== '') {
    if (!UUID_RE.test(String(o.forkFrom))) return result({ error: 'forkFrom must be a UUID, got ' + o.forkFrom });
    if (!sessionId) return result({ error: 'forkFrom needs the new session id in sessionId' });
    forkFrom = String(o.forkFrom);
  }
  await cfg.ready;
  const cols = toInt(o.cols, 80, 2, 2000);
  const rows = toInt(o.rows, 24, 1, 1000);
  const prev = clients.get(keyOf(wc.id, id));
  if (prev) drop(prev);

  let remote;
  try {
    remote = remoteFor(id, o);
  } catch (e) {
    return result({ error: e.message });
  }

  if (remote) {
    try {
      await waitRecoveryProcesses(sid, remote);
    } catch (e) {
      return result({ cwd: HOME, error: e.message, retry: true });
    }
    const name = 'flow_' + sid;
    let created = false;
    let remoteLine;
    let size = null;
    let attachWindowSize = 'latest';
    let attachClientVariable = '';
    if (remote.attach) {
      // Flow stays an ignore-size client. When it is the session's only client, a guarded resize-window below drives the
      // window from Flow's box; with another client attached, ignore-size leaves that client's view untouched.
      attachClientVariable = `FLOW_CLIENT_${sid.replace(/-/g, '_').toUpperCase()}_${wc.id}_${++attachClientSeq}`;
      const target = exactAttachTarget(remote.attach);
      const attach = hostLine(['tmux', '-u', 'attach', '-f', 'ignore-size', '-t', target]);
      const remember = hostLine(['tmux', 'set-environment', '-h', '-t', target, attachClientVariable, { raw: '"$flow_tty"' }]);
      const saved = hostLine(['tmux', 'show-environment', '-h', '-t', target, attachClientVariable]);
      const forget = hostLine(['tmux', 'set-environment', '-u', '-t', target, attachClientVariable]);
      remoteLine = `flow_tty=$(tty) && ${remember} && ${attach}; flow_status=$?; ` +
        `if [ "$(${saved})" = "${attachClientVariable}=$flow_tty" ]; then ${forget}; fi; exit "$flow_status"`;

      try {
        let current = await windowSize(remote);
        attachWindowSize = current.windowSize;
        if (current.clients === 0) current = await resizeAttachedWindow(remote, cols, rows, 0, '', current);
        size = { cols: current.cols, rows: current.rows, status: current.status, alone: current.clients === 0 };
      } catch (e) {
        if (!hostDown.has(remote.host)) console.error(`[flow] ${e.message}`);   // a failed connection is logged once by runRemote
      }
    } else {
      // The interactive ssh below shows a connection problem in the terminal; runRemote logged it once.
      try {
        await locate(sid, remote);
        if (remote.own) await sendConf(remote.host);
        created = (await runRemote(remote.host, ['has-session', '-t', '=' + name], remote.own)).code !== 0;
      } catch (e) {
        if (!hostDown.has(remote.host)) console.error(`[flow] ${e.message}`);
      }
      // cwd: a folder on that host; a folder missing there starts in its home
      const start = (own) => hostLine(['tmux', '-u', ...(own ? ['-L', cfg.socket, '-f', { raw: `"$HOME"/${HOST_CONF}` }] : []), 'new-session', '-A', '-s', name,
        ...(o.cwd ? ['-c', hostPath(String(o.cwd))] : []), '-x', String(cols), '-y', String(rows), ...(cmd === 'claude' ? [remoteClaude(sessionId, !!o.resume, forkFrom)] : [])]);
      // Server not known (the checks above failed): the host picks it, so a session on its default server is never
      // started a second time on Flow's server.
      remoteLine = remote.located ? start(remote.own) : `if ${hostLine(['tmux', 'has-session', '-t', '=' + name])} 2>/dev/null && ! ` +
        `${hostLine(['tmux', '-L', cfg.socket, 'has-session', '-t', '=' + name])} 2>/dev/null; then exec ${start(false)}; else exec ${start(true)}; fi`;
    }
    if (ended()) return result({ cwd: HOME, error: ENDED_FIRST });
    try {
      const c = spawnClient(wc, id, SSH, ['-t', '--', remote.host, remoteLine], size ? size.cols : cols, size ? size.rows : rows, HOME);
      if (remote.attach) {
        c.attachRemote = remote;
        c.attachWindowSize = attachWindowSize;
        c.attachClientVariable = attachClientVariable;
      }
    } catch (e) {
      const exhausted = await ptyExhaustion(e);
      if (exhausted) return result({ cwd: HOME, ...exhausted });
      return result({ cwd: HOME, error: 'could not start ssh: ' + e.message });
    }
    if (cmd === 'claude' && sessionId && !remote.attach) watchHeld(id, sessionId, remote);
    return result(size ? { ok: true, created, cwd: HOME, size } : { ok: true, created, cwd: HOME });
  }

  if (!cfg.tmux) return result({ error: 'tmux was not found (looked for /opt/homebrew/bin/tmux and on PATH)' });
  let cwd = o.cwd ? expandHome(String(o.cwd)) : HOME;
  if (!path.isAbsolute(cwd)) cwd = path.resolve(HOME, cwd);
  const name = 'flow_' + sid;
  let existed;
  try {
    existed = await hasSession(name);
  } catch (e) {
    return result({ error: e.message });
  }
  // A hibernated window opened any other way (its state lost the mark, a window with an older view) wakes from its
  // record, so its launcher, folder and draft come back with it.
  if (!existed && cmd === 'claude' && hasRecord(sid)) {
    const woke = await queued(wakes, () => wakeNow(id, { cols, rows, forkFrom }, ended));
    if (!woke.ok) return result({ cwd, error: woke.held ? woke.error : `could not wake: ${woke.error}`, ...(woke.retry ? { retry: true } : {}), ...(woke.held ? { held: woke.held } : {}) });
    existed = true;
  }
  if (!existed && forkFrom && !transcriptExists(sessionId) && !transcriptExists(forkFrom)) {
    return result({ cwd, error: `cannot fork: session ${forkFrom} has no transcript in ${path.join(claudeDir(), 'projects')}` });
  }
  if (!existed && cmd === 'claude' && sessionId) {
    try {
      const holder = await holdersOf(sid, sessionId, ended, () => capabilities(resolveClaude()).then((c) => !!c.liveElsewhere));
      await untilEnded([sessionId, forkFrom].filter(Boolean), ended);
      if (!o.team) heldAtStart(id, sessionId, holder);
    } catch (e) {
      if (e.held) watchHeld(id, sessionId);
      return result({ cwd, error: e.message, ...(e.retry ? { retry: true } : {}), ...(e.held ? { held: e.held } : {}) });
    }
  }
  if (!existed && cmd === 'claude') cwd = await conversationFolder(id, startedFrom(sessionId, !!o.resume, forkFrom), cwd);
  let extra = '';
  if (cmd === 'claude' && o.space) {
    try {
      extra = await agentExtra(sid, o.space);
    } catch (e) {
      return result({ cwd, error: `could not start the workspace agent: ${e.message}` });
    }
  }
  let cwdMissing = false;
  if (!isDir(cwd)) {
    if (!existed) cwdMissing = true;
    cwd = HOME;
  }
  // The command is always passed: with -A it is ignored when the session exists, and it is used if
  // the session ended between the check above and this spawn.
  const args = ['-u', '-L', cfg.socket, '-f', CONF, 'new-session', '-A', '-s', name, '-c', cwd, ...sessionEnv(),
    '-x', String(cols), '-y', String(rows), ...localCommand(cmd, sessionId, !!o.resume, forkFrom, extra)];
  if (ended()) return result({ cwd, cwdMissing, error: ENDED_FIRST });
  let c;
  try {
    c = spawnClient(wc, id, cfg.tmux, args, cols, rows, cwd);
  } catch (e) {
    const exhausted = await ptyExhaustion(e);
    if (exhausted) return result({ cwd, cwdMissing, ...exhausted });
    return result({ cwd, cwdMissing, error: 'could not start tmux: ' + e.message });
  }
  // Resolve once the session exists, so list/panes/exists right after open see it.
  if (!existed) {
    const end = Date.now() + 3000;
    while (Date.now() < end && clients.get(c.key) === c && !(await hasSession(name))) {
      await new Promise((r) => setTimeout(r, 25));
    }
    // an end that came while tmux was making the session may have found none to kill
    if (ended()) {
      drop(c);
      await endSession(sid, null);
      return result({ cwd, cwdMissing, error: ENDED_FIRST });
    }
  }
  if (!o.team) watchHeld(id, cmd === 'claude' ? sessionId : null);
  return result({ ok: true, created: !existed, cwd, cwdMissing });
}

// An attached window's size as a client needs it: cols x (window rows + status lines), status = the number of status
// lines (tmux's status option: off, on, or 2 to 5).
const WINDOW_SIZE_FORMAT = '#{window_width} #{window_height} #{status} #{session_attached} #{window-size}';
const statusLines = (value) => (value === 'off' ? 0 : value === 'on' ? 1 : /^[2-5]$/.test(value) ? Number(value) : NaN);

function parseWindowSize(remote, text) {
  const [w, h, st, attached, windowSize] = String(text).trim().split(' ');
  const status = statusLines(st);
  if (!/^\d+$/.test(w) || !/^\d+$/.test(h) || !/^\d+$/.test(attached) || Number.isNaN(status) || !WINDOW_SIZE_MODES.has(windowSize)) {
    throw new Error(`unexpected size of ${remote.attach} on ${remote.host}: ${String(text).trim()}`);
  }
  return { cols: Number(w), rows: Number(h) + status, status, clients: Number(attached), windowSize };
}

async function windowSize(remote) {
  const target = windowTarget(exactAttachTarget(remote.attach));
  if (!target) throw new Error(`invalid tmux attach target: ${remote.attach}`);
  const r = await runRemote(remote.host, ['display-message', '-p', '-t', target, WINDOW_SIZE_FORMAT], false);
  if (r.code !== 0) throw new Error(`tmux display-message -t ${remote.attach} on ${remote.host}: ${r.stderr}`);
  return parseWindowSize(remote, r.stdout);
}

async function resizeAttachedWindow(remote, cols, rows, attached, clientVariable, current = null, active = () => true) {
  const state = current || await windowSize(remote);
  if (!active() || state.clients !== attached || (clientVariable && state.windowSize !== 'manual')) return state;
  const target = windowTarget(exactAttachTarget(remote.attach));
  const width = Math.max(ATTACH_MIN_COLS, toInt(cols, ATTACH_MIN_COLS, 2, 2000));
  const height = Math.max(ATTACH_MIN_ROWS, toInt(rows, ATTACH_MIN_ROWS + state.status, 1, 1000) - state.status);
  const show = `display-message -p -t ${target} '${WINDOW_SIZE_FORMAT}'`;
  const restore = `set-window-option -t ${target} window-size ${state.windowSize}`;
  const resize = `resize-window -t ${target} -x ${width} -y ${height} ; ${restore} ; ${show}`;
  const condition = clientVariable
    ? `#{&&:#{==:#{session_attached},${attached}},#{==:#{client_tty},#{${clientVariable}}}}`
    : `#{==:#{session_attached},${attached}}`;
  const r = await runRemote(remote.host, ['if-shell', '-F', '-t', target, condition, resize, show], false);
  if (r.code !== 0) throw new Error(`tmux resize-window -t ${remote.attach} on ${remote.host}: ${r.stderr}`);
  return parseWindowSize(remote, r.stdout);
}

function queueAttachedResize(c, cols, rows) {
  if (c.attachWindowSize !== 'manual') return;
  c.attachWanted = { cols, rows };
  if (c.attachResizing) return;
  c.attachResizing = true;
  (async () => {
    while (c.attachWanted && clients.get(c.key) === c) {
      const wanted = c.attachWanted;
      c.attachWanted = null;
      const active = () => clients.get(c.key) === c && !c.dropped;
      const state = await resizeAttachedWindow(c.attachRemote, wanted.cols, wanted.rows, 1, c.attachClientVariable, null, active);
      c.attachWindowSize = state.windowSize;
    }
  })().catch((e) => console.error(`[flow] resize of ${c.id} on ${c.attachRemote.host} failed: ${e.message}`)).finally(() => {
    c.attachResizing = false;
    if (c.attachWanted && clients.get(c.key) === c) queueAttachedResize(c, c.attachWanted.cols, c.attachWanted.rows);
  });
}

function write(wcId, id, data) {
  const c = clients.get(keyOf(wcId, String(id)));
  if (!c || typeof data !== 'string' || !data) return;
  c.proc.write(data);
}

function resize(wcId, id, cols, rows) {
  const c = clients.get(keyOf(wcId, String(id)));
  if (!c) return;
  const width = toInt(cols, 80, 2, 2000), height = toInt(rows, 24, 1, 1000);
  try {
    c.proc.resize(width, height);
  } catch (e) {
    console.error(`[flow] resize of ${c.id} failed: ${e.message}`);
  }
  if (c.attachRemote) queueAttachedResize(c, width, height);
}

function detach(wcId, id) {
  const c = clients.get(keyOf(wcId, String(id)));
  if (c) drop(c);
}

function detachAll(wcId) {
  for (const c of [...clients.values()]) if (c.wcId === wcId) drop(c);
}

function idle(ms) {
  if (!running.size) return Promise.resolve(true);
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      whenIdle = null;
      resolve(false);
    }, ms);
    whenIdle = () => {
      clearTimeout(timer);
      whenIdle = null;
      resolve(true);
    };
  });
}

// Ends every client and resolves once each one's process has reported its exit. node-pty reports exits from a helper
// thread; a report still queued when Electron frees the Node environment throws where nothing catches it, which aborts
// the app (MAC_NOTES 11). A client still running after timeoutMs gets SIGKILL.
async function shutdown(timeoutMs = 2000) {
  for (const c of [...clients.values()]) drop(c);
  const count = running.size;
  if (!count) return;
  const started = Date.now();
  if (!(await idle(timeoutMs))) {
    for (const c of running) {
      console.error(`[flow] the tmux client of ${c.id} (pid ${c.proc.pid}) did not exit within ${timeoutMs} ms of quitting; sending SIGKILL`);
      try {
        c.proc.kill('SIGKILL');
      } catch (e) {
        // ESRCH: the process is gone and only its exit report is still on the way; keep waiting for it.
        if (e.code !== 'ESRCH') console.error(`[flow] could not SIGKILL the tmux client of ${c.id}: ${e.message}`);
      }
    }
    if (!(await idle(1000))) {
      for (const c of running) console.error(`[flow] the tmux client of ${c.id} (pid ${c.proc.pid}) did not exit after SIGKILL`);
    }
  }
  console.log(`[flow] quit: ${count - running.size} of ${count} terminal clients exited in ${Date.now() - started} ms`);
}

// ---------- session control ----------

async function hasSession(name) {
  const r = await runLocal(['has-session', '-t', '=' + name]);
  if (r.code === 0) return true;
  if (noServer(r.stderr) || noTarget(r.stderr)) return false;
  throw new Error('tmux has-session: ' + r.stderr);
}

// A claude keeps writing to its conversation for a while after its session is killed (its cost-state line about 2 s
// later) and exits up to 11 s later here, so kill() keeps each claude of the session until it has exited, and open()
// starts a claude on the same conversation only after that (main's sessions:running leaves these out meanwhile).
const ending = new Map(); // pid -> { at, sessionId }
const ENDING_MAX_MS = 120000;
const ENDING_WAIT_MS = 30000;
const SESSION_ARG = /(?:^|\s)(?:--session-id|--resume|-r)(?:=|\s+)([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?=\s|$)/i;
const FORK_ARG = /(?:^|\s)--session-id(?:=|\s+)([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?=\s|$)/i;
let endingTick = null;

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    if (e.code === 'ESRCH') return false;
    if (e.code === 'EPERM') return true;
    throw e;
  }
}

function watchEnding() {
  if (endingTick) return;
  endingTick = setInterval(() => {
    const now = Date.now();
    for (const [pid, e] of ending) if (!alive(pid) || now - e.at > ENDING_MAX_MS) ending.delete(pid);
    if (!ending.size) {
      clearInterval(endingTick);
      endingTick = null;
    }
  }, 250);
  endingTick.unref();
}

const isClaudeArgs = (args) => {
  const [a0, a1] = args.split(/\s+/), exe = path.basename(a0 || '');
  return /claude/i.test(exe) || (/^(node|bun|sh|bash|zsh)$/.test(exe) && /claude/i.test(a1 || ''));
};

function sessionFromArgs(args) {
  if (!isClaudeArgs(args)) return null;
  const m = (/(?:^|\s)--fork-session(?:\s|$)/.test(args) ? FORK_ARG : SESSION_ARG).exec(args);
  return m ? m[1].toLowerCase() : null;
}

// Claude Code's own registry entry for a claude ({ sessionId, cwd, ... }), null when it has none. p: { pid, start, args }
// from psAll. An entry is written once its claude runs and is left behind by one that does not exit cleanly (every
// claude, when the Mac restarts), and pids are reused: an entry whose claude started after the process with its pid did
// is that earlier process's, never this one's.
function registryOf(p) {
  const o = registryEntry(p.pid);
  return o && sameProcess(o, p) ? o : null;
}

// The registry file of a pid as it is, whichever process wrote it.
function registryEntry(pid) {
  let o;
  try {
    o = JSON.parse(fs.readFileSync(path.join(claudeDir(), 'sessions', `${pid}.json`), 'utf8'));
  } catch (e) {
    // none, or caught half written: the argument says it
    if (e.code !== 'ENOENT' && !(e instanceof SyntaxError)) throw e;
    return null;
  }
  return o && typeof o.sessionId === 'string' && UUID_RE.test(o.sessionId) ? o : null;
}

// Whether the process p is the one that wrote o (a registry entry or a lock): Linux has the exact start Claude Code may
// record (procStart, field 22 of /proc/<pid>/stat); otherwise p cannot have started after o was written (lstart counts
// whole seconds, so 2 s of slack). With no time in o, only a claude's own entry counts.
function sameProcess(o, p) {
  if (typeof o.procStart === 'string' && process.platform === 'linux') {
    let stat;
    try {
      stat = fs.readFileSync(`/proc/${p.pid}/stat`, 'utf8');
    } catch (e) {
      if (e.code === 'ENOENT' || e.code === 'ESRCH') return false;
      throw e;
    }
    return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19] === o.procStart;
  }
  const at = Number.isFinite(o.startedAt) ? o.startedAt : o.at;
  if (Number.isFinite(at) && Number.isFinite(p.start)) return p.start <= at + 2000;
  return isClaudeArgs(p.args || '');
}

// The conversation Claude Code's registry entry says p holds, when that is so. A claude started on --resume <id>
// registers under a fresh id of its own for a moment before it moves to the conversation it resumes, and after /clear
// its entry names one with nothing written yet: an id counts when the claude was started on it or once it has a
// transcript (after /branch or /resume). null otherwise.
function registeredSession(p) {
  const o = registryOf(p);
  if (!o) return null;
  const id = o.sessionId.toLowerCase();
  return id === sessionFromArgs(p.args) || transcriptExists(id) ? id : null;
}

// The conversation a claude holds: the one Claude Code's registry says it holds, else its --session-id or --resume
// argument (a fork starts as `--resume <parent> --fork-session --session-id <new>` and holds the new one).
function sessionOfProcess(p) {
  return registeredSession(p) || sessionFromArgs(p.args);
}

// Every process: pid, parent, start (ms, from lstart in the C locale) and command line.
const PS_START = /^\s*(\d+)\s+(\d+)\s+(\w{3}\s+\w{3}\s+\d+\s+\d+:\d+:\d+\s+\d{4})\s+(.*)$/;
function parsePs(text) {
  const procs = [];
  for (const line of String(text).split('\n')) {
    const m = PS_START.exec(line);
    if (m) procs.push({ pid: Number(m[1]), ppid: Number(m[2]), start: Date.parse(m[3]), args: m[4] });
  }
  return procs;
}
async function psAll(pids) {
  const ps = await exec('/bin/ps', [...(pids ? ['-ww', '-p', pids.join(',')] : ['-axww']), '-o', 'pid=,ppid=,lstart=,args='], 10000, { LC_ALL: 'C' });
  // ps -p of pids that are all gone exits 1 with nothing to say
  if (ps.code !== 0 && (!pids || ps.stderr)) throw new Error('ps: ' + (ps.stderr || `exit code ${ps.code}`));
  return parsePs(ps.stdout);
}

// The claudes under the session's panes, read before the session is killed: once a pane's shell has gone, the claude it
// started belongs to no pane.
async function sessionClaudes(target) {
  const r = await runLocal(['list-panes', '-s', '-t', target, '-F', '#{pane_pid}\t#{pane_current_path}']);
  if (r.code !== 0) {
    if (noServer(r.stderr) || noTarget(r.stderr)) return [];
    throw new Error('tmux list-panes: ' + r.stderr);
  }
  const panes = new Map();   // pane pid -> its folder
  for (const line of r.stdout.split('\n')) {
    const [pid, ...dir] = line.split('\t');
    if (Number.isInteger(Number(pid)) && Number(pid) > 1) panes.set(Number(pid), dir.join('\t'));
  }
  return (await claudesUnder(panes)).map(({ pid, sessionId, mate }) => ({ pid, sessionId, mate }));
}

// The processes running under these panes (pane pid -> the pane's folder) that carry a conversation, each with the pane
// it runs under (pane), how many levels below it (depth), and whether Claude Code's own registry says so (registered).
async function claudesUnder(panes, listed) {
  if (!panes.size) return [];
  const procs = listed || await psAll();
  const pane = new Map([...panes.keys()].map((pid) => [pid, pid]));   // pid -> the pane pid it runs under
  const depth = new Map([...panes.keys()].map((pid) => [pid, 0]));
  for (let grew = true; grew;) {
    grew = false;
    for (const p of procs) if (!pane.has(p.pid) && pane.has(p.ppid)) { pane.set(p.pid, pane.get(p.ppid)); depth.set(p.pid, depth.get(p.ppid) + 1); grew = true; }
  }
  // A teammate has no registry entry and no conversation argument: its conversation is the one teammate() gave its window.
  return procs.filter((p) => pane.has(p.pid)).map((p) => {
    const mate = parseMate(p.args), dir = panes.get(pane.get(p.pid)), own = registeredSession(p);
    return { pid: p.pid, pane: pane.get(p.pid), depth: depth.get(p.pid), registered: !!own,
      sessionId: own || sessionFromArgs(p.args) || (mate && mateSessionLocal(dir, mate.name, mate.team, p.start)), mate: mate && mate.agentId };
  }).filter((p) => p.sessionId);
}

// Of the claudes under one terminal's panes, the one whose conversation is the terminal's: one Claude Code registered
// (it follows /resume, /clear and /branch), nearest the pane, before one known by its arguments only (a launcher above a
// claude, or an older claude), a teammate last.
function terminalClaude(found) {
  const rank = (p) => (p.mate ? 2 : p.registered ? 0 : 1);
  return [...found].sort((a, b) => rank(a) - rank(b) || a.depth - b.depth)[0] || null;
}

