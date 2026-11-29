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

const waitIds = (opts) => [...new Set((opts && Array.isArray(opts.waitSessionIds) ? opts.waitSessionIds : [])
  .map((x) => String(x).toLowerCase()).filter((x) => UUID_RE.test(x)))];
async function remoteSessionProcesses(remote, sid, expectedPanes) {
  const oneWindow = !!(remote.attach && attachIsWindow(remote.attach));
  const target = expectedPanes && expectedPanes.length ? exactPaneScope(expectedPanes, oneWindow) : sessionTarget(sid, remote);
  const panes = await runner(remote)(['list-panes', ...(oneWindow ? [] : ['-s']), '-t', target, '-F', '#{pane_pid}']);
  if (panes.code !== 0) {
    if (noServer(panes.stderr) || noTarget(panes.stderr)) return [];
    throw new Error(`tmux list-panes -t ${target} on ${remote.host}: ${panes.stderr}`);
  }
  const roots = new Set(panes.stdout.split('\n').map(Number).filter((pid) => pid > 1));
  if (!roots.size) return [];
  const script = `for d in /proc/[0-9]*; do p=\${d##*/}; [ -r "$d/stat" ] && [ -r "$d/cmdline" ] || continue; ` +
    `s=$(cat "$d/stat") || continue; r=\${s##*) }; set -- $r; pp=$2; shift 19; st=$1; ` +
    `a=$(tr '\\000\\011\\012' '   ' < "$d/cmdline"); printf '%s\\t%s\\t%s\\t%s\\n' "$p" "$pp" "$st" "$a"; done`;
  const ps = await sshExec(remote.host, ['sh', '-c', script]);
  if (ps.code !== 0) throw new Error(`could not read processes on ${remote.host}: ${ps.stderr}`);
  const procs = [];
  for (const line of ps.stdout.split('\n')) {
    const m = /^(\d+)\t(\d+)\t(\d+)\t(.*)$/.exec(line);
    if (m) procs.push({ pid: Number(m[1]), ppid: Number(m[2]), start: m[3], args: m[4] });
  }
  const under = new Set(roots);
  for (let grew = true; grew;) {
    grew = false;
    for (const p of procs) if (!under.has(p.pid) && under.has(p.ppid)) { under.add(p.pid); grew = true; }
  }
  return procs.filter((p) => under.has(p.pid) && (isClaudeArgs(p.args) || !!parseMate(p.args)))
    .map(({ pid, start }) => ({ pid, start }));
}
async function waitRemoteSessions(host, processes) {
  if (!processes.length) return;
  const pairs = processes.map((p) => `${p.pid}:${p.start}`).join(' ');
  const script = `pairs=${shq(pairs)}; same() { p=\${1%%:*}; want=\${1#*:}; [ -r "/proc/$p/stat" ] || return 1; ` +
    `s=$(cat "/proc/$p/stat") || return 1; r=\${s##*) }; set -- $r; shift 19; [ "$1" = "$want" ]; }; ` +
    `left() { for x in $pairs; do same "$x" && return 0; done; return 1; }; ` +
    `n=0; while left && [ "$n" -lt 300 ]; do sleep .1; n=$((n+1)); done; ` +
    `if left; then for x in $pairs; do same "$x" && kill -TERM "\${x%%:*}" 2>/dev/null; done; n=0; while left && [ "$n" -lt 50 ]; do sleep .1; n=$((n+1)); done; fi; ` +
    `if left; then for x in $pairs; do same "$x" && kill -KILL "\${x%%:*}" 2>/dev/null; done; n=0; while left && [ "$n" -lt 20 ]; do sleep .1; n=$((n+1)); done; fi; ! left`;
  const r = await sshExec(host, ['sh', '-c', script], 40000);
  if (r.code !== 0) throw new Error(`the ended conversations on ${host} did not exit`);
}

async function waitKilledRemote(sid, remote, processes) {
  if (!processes.length) return;
  const pending = { host: remote.host, processes };
  recoveryProcesses.set(sid, pending);
  await waitRemoteSessions(remote.host, processes);
  if (recoveryProcesses.get(sid) === pending) recoveryProcesses.delete(sid);
}
async function waitRecoveryProcesses(sid, remote) {
  const pending = recoveryProcesses.get(sid);
  if (!pending) return;
  if (!remote || pending.host !== remote.host) throw new Error(`cannot verify the ended conversations of ${sid}`);
  await waitRemoteSessions(pending.host, pending.processes);
  if (recoveryProcesses.get(sid) === pending) recoveryProcesses.delete(sid);
}

function exactPaneScope(panes, windowOnly) {
  const sessions = new Set(panes.map((p) => p && p.sessionTmuxId).filter((v) => /^\$\d+$/.test(String(v))));
  const windows = new Set(panes.map((p) => p && p.windowId).filter((v) => /^@\d+$/.test(String(v))));
  if (sessions.size !== 1 || (windowOnly && windows.size !== 1)) throw new Error('the verified panes do not share one exact tmux target');
  return windowOnly ? [...windows][0] : [...sessions][0];
}

const paneMembership = (p) => ({ paneId: p.paneId, panePid: p.panePid, sessionTmuxId: p.sessionTmuxId,
  windowId: p.windowId, windowIndex: p.windowIndex, windowLayout: p.windowLayout || '', windowName: p.windowName || '', windowWidth: Number(p.windowWidth),
  windowHeight: Number(p.windowHeight), index: p.index, left: Number(p.left), top: Number(p.top), width: Number(p.width),
  height: Number(p.height), cwd: p.cwd, sessionId: p.sessionId || null,
  mate: p.mate ? { agentId: p.mate.agentId || '', name: p.mate.name || '', team: p.mate.team || '' } : null });
const restoredPane = (p) => ({ windowIndex: Number(p.windowIndex), windowActive: !!p.windowActive,
  windowWidth: Number(p.windowWidth), windowHeight: Number(p.windowHeight), index: Number(p.index), active: !!p.active,
  left: Number(p.left), top: Number(p.top), width: Number(p.width), height: Number(p.height), cwd: p.cwd, sessionId: p.sessionId || null });
const samePanes = (a, b, shape = false) => JSON.stringify(a.map(shape ? restoredPane : paneMembership)) === JSON.stringify(b.map(shape ? restoredPane : paneMembership));

async function requirePaneMembership(id, opts) {
  const expected = opts && Array.isArray(opts.expectedPanes) ? opts.expectedPanes : [];
  if (!expected.length) return;
  const current = await teamSessions(id, opts);
  if (!current.exists) throw new Error(`terminal ${id} ended before its verified shutdown`);
  if (!samePanes(current.panes, expected)) {
    throw new Error(`terminal ${id} pane membership changed before shutdown: expected ${JSON.stringify(expected.map(paneMembership))}, got ${JSON.stringify(current.panes.map(paneMembership))}`);
  }
}

async function restoreSnapshot(id, opts) {
  const sid = sanitize(id), panes = opts && Array.isArray(opts.expectedPanes) ? opts.expectedPanes : [];
  if (!sid) throw new Error('terminal id is empty');
  if (!panes.length || panes.some((p) => !p || !UUID_RE.test(String(p.sessionId || '')) || !p.cwd)) throw new Error(`cannot restore ${id}: its pane snapshot is incomplete`);
  const remote = await remoteAt(id, opts), attach = remote && remote.attach ? String(remote.attach) : '';
  const m = attach ? attachParts(attach) : null;
  if (attach && !m) throw new Error(`cannot restore tmux target ${attach}`);
  const session = attach ? m[1] : 'flow_' + sid, target = attach || '=' + session;
  const current = await teamSessions(id, opts);
  if (current.exists) {
    if (samePanes(current.panes, panes, true)) return { ok: true, error: null };
    throw new Error(`refusing to replace ${target}: its pane membership no longer matches the stopped terminal`);
  }
  const run = runner(remote), sessionBefore = await run(['has-session', '-t', '=' + session]);
  if (sessionBefore.code !== 0 && !noServer(sessionBefore.stderr) && !noTarget(sessionBefore.stderr)) throw new Error(`tmux has-session: ${sessionBefore.stderr}`);
  const hadSession = sessionBefore.code === 0;
  if (remote) await waitRecoveryProcesses(sid, remote);
  else await untilEnded(panes.map((p) => p.sessionId), () => false);
  // each claude resumes in the folder its conversation ran in (remoteClaude goes there itself on a host), and the restore
  // is checked against those folders
  const ran = remote ? await remoteFolders(remote.host, [...new Set(panes.map((p) => String(p.sessionId)))]) : null;
  const wanted = [];
  for (const p of panes) wanted.push({ ...p, cwd: remote ? ran.get(String(p.sessionId)) || p.cwd : await conversationFolder(id, transcriptOf(String(p.sessionId)), String(p.cwd)) });
  const groups = new Map();
  for (const p of wanted) {
    const index = Number.isInteger(Number(p.windowIndex)) ? Number(p.windowIndex) : Number(m && m[2] || 0);
    if (!groups.has(index)) groups.set(index, []);
    groups.get(index).push(p);
  }
  const command = (p) => remote ? [remoteClaude(String(p.sessionId), true, null)] : localRecoveryCommand(String(p.sessionId), agentFlags.get(sid) || '');
  let madeSession = false;
  const madeWindows = [];
  try {
    for (const [index, members] of [...groups].sort((a, b) => a[0] - b[0])) {
      members.sort((a, b) => Number(a.index) - Number(b.index));
      const first = members[0];
      if (!hadSession && !madeSession) {
        const made = await run(['new-session', '-d', '-P', '-F', '#{window_id}', '-s', session, '-n', String(first.windowName || 'flow-restore'), '-c', String(first.cwd),
          ...(remote ? [] : sessionEnv()), '-x', String(first.windowWidth || 80), '-y', String(first.windowHeight || 24), ...command(first)]);
        if (made.code !== 0) throw new Error(`tmux new-session: ${made.stderr}`);
        madeSession = true;
        const windowId = String(made.stdout || '').trim();
        if (!/^@\d+$/.test(windowId)) throw new Error(`tmux new-session did not return its window id: ${windowId}`);
        const actual = await run(['display-message', '-p', '-t', windowId, '#{window_index}']);
        if (actual.code !== 0) throw new Error(`tmux display-message: ${actual.stderr}`);
        if (Number(actual.stdout.trim()) !== index) {
          const moved = await run(['move-window', '-s', windowId, '-t', `=${session}:${index}`]);
          if (moved.code !== 0) throw new Error(`tmux move-window: ${moved.stderr}`);
        }
      } else {
        const made = await run(['new-window', '-d', '-t', `=${session}:${index}`, '-n', String(first.windowName || 'flow-restore'), '-c', String(first.cwd), ...command(first)]);
        if (made.code !== 0) throw new Error(`tmux new-window: ${made.stderr}`);
        madeWindows.push(index);
      }
      if (first.windowWidth && first.windowHeight) {
        const resized = await run(['resize-window', '-t', `=${session}:${index}`, '-x', String(first.windowWidth), '-y', String(first.windowHeight)]);
        if (resized.code !== 0) throw new Error(`tmux resize-window: ${resized.stderr}`);
      }
      for (const p of members.slice(1)) {
        const split = await run(['split-window', '-d', '-t', `=${session}:${index}`, '-c', String(p.cwd), ...command(p)]);
        if (split.code !== 0) throw new Error(`tmux split-window: ${split.stderr}`);
      }
      if (first.windowLayout) {
        const layout = await run(['select-layout', '-t', `=${session}:${index}`, String(first.windowLayout)]);
        if (layout.code !== 0) throw new Error(`tmux select-layout: ${layout.stderr}`);
      }
      const active = members.find((p) => p.active);
      if (active) {
        const selected = await run(['select-pane', '-t', `=${session}:${index}.${Number(active.index)}`]);
        if (selected.code !== 0) throw new Error(`tmux select-pane: ${selected.stderr}`);
      }
      if (first.windowActive) {
        const selected = await run(['select-window', '-t', `=${session}:${index}`]);
        if (selected.code !== 0) throw new Error(`tmux select-window: ${selected.stderr}`);
      }
    }
    const until = Date.now() + 15000;
    let last = [];
    while (Date.now() < until) {
      const restored = await teamSessions(id, opts);
      last = restored.panes || [];
      if (restored.exists && samePanes(last, wanted, true)) return { ok: true, error: null };
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error(`the conversations of ${target} did not resume after recovery: expected ${JSON.stringify(wanted.map(restoredPane))}, got ${JSON.stringify(last.map(restoredPane))}`);
  } catch (error) {
    if (madeSession) await run(['kill-session', '-t', '=' + session]).catch(() => {});
    else for (const index of madeWindows.reverse()) await run(['kill-window', '-t', `=${session}:${index}`]).catch(() => {});
    throw error;
  }
}

const restoreAttach = restoreSnapshot;

function kill(id, opts) {
  const sid = sanitize(id);
  ends.set(sid, (ends.get(sid) || 0) + 1);
  unwatchHeld(id);
  const now = killNow(id, opts);
  inTurn(sid, Promise.allSettled([turns.get(sid) || Promise.resolve(), now]));
  // its claude may have held the conversation of a window beside it
  now.then(heldRescan, heldRescan);
  return now;
}

async function killNow(id, opts) {
  const sid = sanitize(id);
  if (!sid) throw new Error('terminal id is empty');
  const remote = await remoteAt(id, opts);
  const ids = waitIds(opts);
  const strict = !!(opts && opts.requireExists === true);
  const expectedPanes = opts && Array.isArray(opts.expectedPanes) ? opts.expectedPanes : [];
  const processes = remote && ids.length && (!remote.attach || (opts && opts.shutdownAttach === true))
    ? await remoteSessionProcesses(remote, sid, expectedPanes) : [];
  let localClaudes = null;
  if (!remote && expectedPanes.length) localClaudes = await sessionClaudes('=flow_' + sid);
  await requirePaneMembership(id, opts);
  if (remote && remote.attach) {
    // Flow did not create this session. A normal end only ends Flow's connection to it. A workspace close may end it
    // only after the owner explicitly selected it in the VM-items confirmation (shutdownAttach).
    if (!(opts && opts.shutdownAttach === true)) {
      for (const c of [...clients.values()]) if (sanitize(c.id) === sid) c.proc.kill();
      return;
    }
    const windowOnly = attachIsWindow(remote.attach);
    const command = windowOnly ? 'kill-window' : 'kill-session';
    const target = exactPaneScope(expectedPanes, windowOnly);
    const r = await runner(remote)([command, '-t', target]);
    if (r.code !== 0 && (strict || (!noServer(r.stderr) && !noTarget(r.stderr)))) throw new Error(`tmux ${command}: ${r.stderr || 'target is not running'}`);
    for (const c of [...clients.values()]) if (sanitize(c.id) === sid) c.proc.kill();
    await waitKilledRemote(sid, remote, processes);
    return;
  }
  await endSession(sid, remote, localClaudes, strict);
  if (remote) await waitKilledRemote(sid, remote, processes);
}

// Kills flow_<sid>, keeping each claude it ran as ending until that has exited.
async function endSession(sid, remote, prefetched, strict = false) {
  let claudes = prefetched || [];
  if (!remote && prefetched == null) {
    try {
      claudes = await sessionClaudes('=flow_' + sid);
    } catch (e) {
      console.error(`[flow] ending ${sid}: could not read its processes; its conversation opens again only once a scan shows who holds it: ${e.message}`);
    }
  }
  const r = await runner(remote)(['kill-session', '-t', '=flow_' + sid]);
  if (r.code !== 0 && (strict || (!noServer(r.stderr) && !noTarget(r.stderr)))) throw new Error('tmux kill-session: ' + (r.stderr || 'target is not running'));
  if (r.code !== 0) return;
  const at = Date.now();
  for (const c of claudes) if (alive(c.pid)) ending.set(c.pid, { at, sessionId: c.sessionId, mate: c.mate });
  if (ending.size) watchEnding();
}

// The tmux server a process was started under: the socket in its TMUX variable, read from the environment it started
// with (only that variable is read). Null when it has none or it cannot be read.
async function tmuxSocketOf(pid) {
  if (process.platform === 'linux') {
    let env;
    try {
      env = fs.readFileSync(`/proc/${pid}/environ`, 'latin1');
    } catch (e) {
      if (e.code === 'ENOENT' || e.code === 'ESRCH' || e.code === 'EACCES') return null;
      throw e;
    }
    const v = env.split('\0').find((x) => x.startsWith('TMUX='));
    return v ? v.slice(5).split(',')[0] : null;
  }
  // macOS: ps -E prints the environment a process started with after its command line
  const r = await exec('/bin/ps', ['-E', '-ww', '-o', 'command=', '-p', String(pid)], 10000);
  const m = /(?:^|\s)TMUX=([^,\s]+)/.exec(r.stdout);
  return m ? m[1] : null;
}
const samePath = (a, b) => {
  const real = (x) => {
    try {
      return fs.realpathSync(x);
    } catch (e) {
      return x.replace(/^\/private\//, '/');
    }
  };
  return real(a) === real(b);
};

// ---------- who else holds a conversation ----------

// Claude Code's lock on a conversation (the shared spec, section 4): <config>/session-locks/<id>.lock, { pid, sessionId,
// at }, taken by the claude that writes its turns. The pid that holds it, or 0 when there is none or it is stale, by
// the rule Claude Code itself uses (client/src/utils/sessionLock.ts isSessionLockStale): its pid gone, the process with
// that pid started more than LOCK_REUSE_MS after the lock was taken (a reused pid), or that pid's registry entry naming
// another conversation, unless the entry is a leftover written more than LOCK_REUSE_MS before that process started.
const LOCK_REUSE_MS = 60000;
function lockOf(want, procs) {
  let o;
  try {
    o = JSON.parse(fs.readFileSync(path.join(claudeDir(), 'session-locks', `${want}.lock`), 'utf8'));
  } catch (e) {
    if (e.code !== 'ENOENT' && e.code !== 'ENOTDIR' && !(e instanceof SyntaxError)) throw e;
    return 0;
  }
  if (!o || !Number.isInteger(o.pid) || String(o.sessionId || '').toLowerCase() !== want) return 0;
  const p = procs.find((x) => x.pid === o.pid);
  if (!p || (Number.isFinite(o.at) && Number.isFinite(p.start) && p.start > o.at + LOCK_REUSE_MS)) return 0;
  const entry = registryEntry(p.pid);
  if (!entry || entry.sessionId.toLowerCase() === want) return p.pid;
  const leftover = Number.isFinite(entry.startedAt) && Number.isFinite(p.start) && entry.startedAt < p.start - LOCK_REUSE_MS;
  return leftover ? p.pid : 0;
}

// Flow's panes as one scan of them needs them: pane pid -> its tmux session, and the socket of Flow's tmux server.
async function flowPanes() {
  const panes = await runLocal(['list-panes', '-a', '-F', '#{pane_pid}\t#{pane_current_path}\t#{session_name}']);
  if (panes.code !== 0 && !noServer(panes.stderr)) throw new Error('tmux list-panes: ' + panes.stderr);
  const sessionOf = new Map(), dirOf = new Map();
  if (panes.code === 0) {
    for (const line of panes.stdout.split('\n')) {
      const [pid, dir, ...name] = line.split('\t');
      if (Number(pid) > 1) {
        sessionOf.set(Number(pid), name.join('\t'));
        dirOf.set(Number(pid), dir);
      }
    }
  }
  const where = await runLocal(['display-message', '-p', '#{socket_path}']);
  const ours = where.code === 0 ? where.stdout.trim() : path.join(process.env.TMUX_TMPDIR || '/tmp', `tmux-${process.getuid()}`, cfg.socket);
  return { sessionOf, dirOf, ours };
}

// Who holds conversation want, from one ps listing (procs): { holder, exiting }. holder: a live claude on it, { pid,
// kind: 'flow', id } in a pane of another Flow window (id: that window's terminal) or { pid, kind: 'outside' } outside
// Flow's tmux server, lock: true when it holds Claude Code's lock; null when there is none. The lock's holder comes
// first (the others show the conversation and write nothing), and there is none when the lock is the asking window's
// own (own: its terminal id; its processes never count). With no lock (a build that takes it at its first write, or one
// still starting) the claude on it longest stands for its holder, so of two windows on it only the later one is held.
// exiting: claudes Flow's server started whose pane is gone, which Flow ended and which are still exiting. Claudes Flow
// is ending count as neither. scan: flowPanes(), and from a scan of many windows the maps it keeps answers in.
async function holdersIn(procs, want, own, scan) {
  const known = scan && scan.conv ? scan : { conv: new Map(), mates: new Map(), mateArgs: new Map(), sockets: new Map() };
  const memo = (map, key, fn) => { if (!map.has(key)) map.set(key, fn()); return map.get(key); };
  const convOf = (p) => memo(known.conv, p.pid, () => sessionOfProcess(p));
  // a teammate holds its conversation with no registry entry or argument saying so; read only when a teammate runs
  const asMate = (p) => {
    const m = memo(known.mateArgs, p.pid, () => parseMate(p.args));
    const mate = m && memo(known.mates, want, () => mateOfConversation(want));
    return !!mate && m.name === mate.name && m.team === mate.team;
  };
  const lock = lockOf(want, procs);
  const held = (known.claudish || procs.filter((p) => /claude/i.test(p.args))).filter((p) => p.pid === lock || convOf(p) === want || asMate(p));
  if (lock && !held.some((p) => p.pid === lock)) held.push(procs.find((p) => p.pid === lock));
  if (!held.length) return { holder: null, exiting: [] };
  const { sessionOf, ours } = scan || await flowPanes();
  const parent = known.parent || new Map(procs.map((p) => [p.pid, p.ppid]));
  const paneSession = (pid) => {
    for (let p = pid, n = 0; p > 1 && n < 64; p = parent.get(p), n++) if (sessionOf.has(p)) return sessionOf.get(p);
    return null;
  };
  const holders = [], exiting = [], mine = [];
  for (const p of held) {
    if (ending.has(p.pid)) continue;   // Flow ended it: untilEnded waits for it, whatever its environment shows while it exits
    const s = paneSession(p.pid);
    if (s != null) {
      if (own && s === 'flow_' + own) {
        if (p.pid === lock) return { holder: null, exiting: [] };
        mine.push(p);
        continue;
      }
      holders.push({ pid: p.pid, kind: 'flow', id: s.startsWith('flow_') ? s.slice(5) : '', lock: p.pid === lock, start: p.start });
      continue;
    }
    const socket = await memo(known.sockets, p.pid, () => tmuxSocketOf(p.pid));
    if (!socket && !alive(p.pid)) continue;   // it exited since the listing: it holds nothing now
    if (!socket || !samePath(socket, ours)) holders.push({ pid: p.pid, kind: 'outside', lock: p.pid === lock, start: p.start });
    else exiting.push(p);
  }
  const older = (a, b) => (a.start !== b.start && Number.isFinite(a.start) && Number.isFinite(b.start) ? a.start < b.start : a.pid < b.pid);
  const oldest = (list) => list.reduce((a, b) => (!a || older(b, a) ? b : a), null);
  const holder = holders.find((h) => h.lock) || oldest(holders);
  if (holder && !holder.lock && mine.length && older(oldest(mine), holder)) return { holder: null, exiting };
  return { holder, exiting };
}

// What a launcher's Claude can do: `<launcher> --capabilities` prints one JSON line and exits 0 (the shared spec, section
// 3), as { resumeAnyFolder, liveElsewhere, portManager }; any other answer (an unknown option) is none of them. Asked once
// per launcher and build: the answer is kept by the launcher's resolved path and mtime and those of the Claude build the
// launchers here run (~/.local/bin/claude), so a newly installed build is asked again. One that did not answer in
// CAP_MS (a launcher waiting for its router) is asked again next time.
const CAP_MS = 30000;
const caps = new Map();   // key -> promise of the capabilities
function capStamp(file) {
  try {
    const real = fs.realpathSync(file);
    return `${real}@${fs.statSync(real).mtimeMs}`;
  } catch (e) {
    if (e.code === 'ENOENT' || e.code === 'ENOTDIR' || e.code === 'EACCES') return `${file}@-`;
    throw e;
  }
}
async function capabilities(file) {
  await cfg.ready;
  let f = String(file || '');
  if (f && !path.isAbsolute(f)) f = whichIn(f, cfg.env && cfg.env.PATH) || '';
  if (!f || !isExecutable(f)) return {};
  const key = `${capStamp(f)}|${capStamp(path.join(HOME, '.local', 'bin', 'claude'))}`;
  if (!caps.has(key)) {
    caps.set(key, probe(f, ['--capabilities'], CAP_MS).then((r) => {
      const line = r.code === 0 ? r.stdout.split('\n').map((l) => l.trim()).find((l) => l.startsWith('{')) || '' : '';
      let o = null;
      try {
        o = line ? JSON.parse(line) : null;
      } catch (e) {
        if (!(e instanceof SyntaxError)) throw e;
      }
      console.log(`[flow] ${f} --capabilities: ${o ? line : `none (exit ${r.code}${r.stderr ? `: ${r.stderr.split('\n')[0].slice(0, 160)}` : ''})`}`);
      return o && typeof o === 'object' && !Array.isArray(o) ? o : {};
    }, (e) => {
      caps.delete(key);
      console.error(`[flow] could not ask ${f} for its capabilities: ${e.message}`);
      return {};
    }));
  }
  return caps.get(key);
}

// Runs a launcher to ask it something: no input, its own process group, and at the end of ms the whole group gets
// SIGKILL (a launcher that does not know the question may start a session instead, and one may ignore SIGTERM).
// { code, stdout, stderr }, or a rejection when it could not start or did not answer in time.
function probe(file, args, ms) {
  return new Promise((resolve, reject) => {
    const child = spawn(...spawnable(file, args), { env: cfg.env, cwd: HOME, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    let stdout = '', stderr = '', late = false;
    child.stdout.on('data', (b) => { if (stdout.length < 65536) stdout += b; });
    child.stderr.on('data', (b) => { if (stderr.length < 65536) stderr += b; });
    const timer = setTimeout(() => {
      late = true;
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch (e) {
        if (e.code !== 'ESRCH') console.error(`[flow] could not stop ${file} ${args.join(' ')}: ${e.message}`);
      }
    }, ms);
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (late) reject(new Error(`${path.basename(file)} ${args.join(' ')}: no answer in ${ms / 1000} s`));
      else resolve({ code: code == null ? -1 : code, stdout, stderr: stderr.trim() });
    });
  });
}

// Whether a running claude opens conversations live elsewhere itself, so it takes the lock once it writes: its own
// executable is asked (a Claude Code build; anything else is not asked and counts as no).
async function holderCapable(pid, args) {
  let exe = '';
  if (process.platform === 'linux') {
    try {
      exe = fs.readlinkSync(`/proc/${pid}/exe`);
    } catch (e) {
      if (e.code !== 'ENOENT' && e.code !== 'EACCES' && e.code !== 'ESRCH') throw e;
    }
  } else {
    const first = String(args || '').trim().split(/\s+/)[0] || '';
    if (path.isAbsolute(first)) exe = first;
  }
  return !!exe && /claude/i.test(exe) && !!(await capabilities(exe)).liveElsewhere;
}

// Before a claude starts on a conversation (an open or a wake): its holders are looked for in one ps listing, retried
// while ps fails, for ENDING_WAIT_MS (if it never works, nothing starts). Claudes Flow ended that are still exiting are
// waited for (untilEnded). A live holder, another Flow window's claude or one outside Flow's tmux server, is never
// signalled. The claude starts beside it, live elsewhere, when it opens such a conversation itself (liveOk(): its
// launcher answers liveElsewhere) and the holder writes under Claude Code's lock (it holds it, or answers liveElsewhere
// and takes it at its first write). Otherwise nothing starts yet: the failure carries retry, so the window tries again
// by itself and starts once the conversation is free, and held, so it shows where the conversation is live.
const toldHolders = new Set();   // "sid pid how" already in the log, so a window trying again does not repeat it
const psDown = new Map();        // terminal id -> 'trying' or 'gave up': its failed scans are in the log until one works
const tryLater = (text) => Object.assign(new Error(text), { retry: true });
const heldOf = (h) => (h.kind === 'flow' ? { kind: 'flow', id: h.id } : { kind: 'outside' });
async function holdersOf(sid, sessionId, stop, liveOk) {
  const want = sessionId.toLowerCase();
  const until = Date.now() + ENDING_WAIT_MS;
  let procs;
  for (;;) {
    try {
      procs = await psAll();
      break;
    } catch (e) {
      if (Date.now() >= until) {
        if (psDown.get(sid) !== 'gave up') console.error(`[flow] opening ${sid}: could not read which claudes hold its conversation for ${ENDING_WAIT_MS} ms, so it did not start (its window tries again; logged once until a scan works): ${e.message}`);
        psDown.set(sid, 'gave up');
        throw tryLater('could not check whether this conversation is open elsewhere');
      }
      if (!psDown.has(sid)) console.error(`[flow] opening ${sid}: could not read which claudes hold its conversation; trying again every 500 ms (logged once until a scan works): ${e.message}`);
      if (!psDown.has(sid)) psDown.set(sid, 'trying');
      await new Promise((r) => setTimeout(r, 500));
      if (stop()) throw new Error(ENDED_FIRST);
    }
  }
  psDown.delete(sid);
  const { holder, exiting } = await holdersIn(procs, want, null);
  if (holder) {
    const beside = !!liveOk && (await liveOk()) && (holder.lock || await holderCapable(holder.pid, (procs.find((p) => p.pid === holder.pid) || {}).args));
    const where = holder.kind === 'flow' ? 'in another Flow window' : 'outside Flow';
    const told = `${sid} ${holder.pid} ${beside}`;
    if (!toldHolders.has(told)) console.log(`[flow] opening ${sid}: claude ${holder.pid} ${where} holds conversation ${want}, so it ${beside ? 'starts beside it, live elsewhere' : 'waits'}`);
    toldHolders.add(told);
    if (!beside) {
      throw Object.assign(tryLater(`this conversation is live ${holder.kind === 'flow' ? 'in another Flow window' : 'in a Claude outside Flow'}; ` +
        'it starts here once that one ends, or branch it'), { held: heldOf(holder) });
    }
  }
  const now = Date.now();
  for (const p of [...exiting, ...procs.filter((x) => ending.has(x.pid) && ending.get(x.pid).sessionId === want)]) {
    ending.set(p.pid, { at: now, sessionId: want, mate: (parseMate(p.args) || {}).agentId || null });
  }
  watchEnding();
  return holder;
}

// ---------- live elsewhere: the frame on a window whose conversation another claude holds (owner, Dec 17) ----------

/* Every window is watched from the moment it opens, wakes or shows asleep until it ends, held or not, since whether it
   is held changes as other claudes open, wake, take the lock, switch conversation (/resume, /branch) or end. A scan
   looks at all of them: at once when a window opens, wakes, branches or ends, EVENT_MS after Claude Code's lock folder
   or registry changes (a claude starting, ending, taking or leaving a conversation), every HELD_MS while any window is
   framed (so a frame goes within 2 s of its holder ending, a crash too), and every WATCH_MS otherwise (HELD_MS while
   those folders cannot be watched). term:held (id, holder, { sessionId }) goes to every Flow window when that changes:
   holder { kind: 'flow', id } (another Flow window's terminal) or { kind: 'outside' }, null once none holds it;
   sessionId is the conversation the window holds now, its claude's own (which /resume and /branch change), else the one
   it was opened on. */
const HELD_MS = 1000;
const WATCH_MS = 3000;
const EVENT_MS = 30;
const EVENT_GAP_MS = 250;        // folder events closer than this to the last scan wait for it (a burst is one scan)
const heldWins = new Map();      // terminal id -> { id, sessionId, holder, open, remote }
let heldTimer = null, heldDue = 0, heldRun = null, heldAgain = false, heldLast = 0, foldersWatched = false;
const hostsDue = new Set();      // VM hosts asked on the next scan whatever their last one (a window there opened)
const hostScanned = new Map();   // VM host -> when its windows were last asked about

// sessionId: the conversation the window opened or woke on; null for a shell or a new conversation (its claude's own
// counts once one runs there). remote: a VM window's { host, own } (own: on Flow's tmux server there), watched on its
// conversation; a VM attach window (a team) is not framed.
function watchHeld(id, sessionId, remote) {
  const sid = sanitize(id), at = remote || remotes.get(sid) || null;
  const conv = UUID_RE.test(String(sessionId || '')) ? String(sessionId).toLowerCase() : null;
  if (!sid || (at && (at.attach || !conv))) return;
  const was = heldWins.get(sid);
  heldWins.set(sid, { id: String(id), sessionId: conv || (was ? was.sessionId : null), holder: was ? was.holder : null, open: was ? was.open : '',
    remote: at ? { host: at.host, own: at.own } : null });
  if (at) hostsDue.add(at.host);
  heldSoon(0);
}

// An open or a wake about to start a window's claude beside the claude holding its conversation (holdersOf's holder):
// watched from now, not once its claude is up, and a holder in another Flow window shown at once, before the scan that
// follows (one outside Flow waits for the scan, which reads the app it runs in).
function heldAtStart(id, sessionId, holder) {
  watchHeld(id, sessionId);
  const e = heldWins.get(sanitize(id));
  if (!e || !holder || holder.kind !== 'flow') return;
  const next = heldOf(holder);
  if (JSON.stringify(next) === JSON.stringify(e.holder)) return;
  e.holder = next;
  cfg.notify('term:held', e.id, next, { sessionId: e.sessionId });
}

function unwatchHeld(id) {
  const sid = sanitize(id), was = heldWins.get(sid);
  if (!was) return;
  heldWins.delete(sid);
  if (was.holder) cfg.notify('term:held', was.id, null, { sessionId: was.sessionId });
}

const heldRescan = () => { if (heldWins.size) heldSoon(0); };

// A scan in ms, unless one is due sooner; one asked for while a scan runs follows it.
function heldSoon(ms) {
  const due = Date.now() + ms;
  if (heldTimer && heldDue <= due) return;
  clearTimeout(heldTimer);
  heldDue = due;
  heldTimer = setTimeout(() => {
    heldTimer = null;
    if (heldRun) {
      heldAgain = true;
      return;
    }
    heldRun = scanHeld().catch((e) => console.error(`[flow] could not check which conversations are live elsewhere: ${e.message}`)).finally(() => {
      heldRun = null;
      heldLast = Date.now();
      if (heldAgain) {
        heldAgain = false;
        heldSoon(0);
      } else if (heldWins.size) heldSoon([...heldWins.values()].some((e) => e.holder) || !foldersWatched ? HELD_MS : WATCH_MS);
      else unwatchFolders();
    });
  }, ms);
  heldTimer.unref();
}

// Claude Code's lock folder and registry: a claude starting, ending, taking or leaving a conversation, or moving to
// another one, writes or removes a file there. True while both are watched.
const folderWatch = new Map();   // folder -> its fs.FSWatcher
const folderErrors = new Set();  // "folder code" already in the log
function watchFolders() {
  const dirs = ['session-locks', 'sessions'].map((d) => path.join(claudeDir(), d));
  for (const [dir, w] of folderWatch) if (!dirs.includes(dir)) { w.close(); folderWatch.delete(dir); }
  for (const dir of dirs) {
    if (folderWatch.has(dir)) continue;
    let w;
    try {
      w = fs.watch(dir, { persistent: false }, () => heldSoon(Math.max(EVENT_MS, heldLast + EVENT_GAP_MS - Date.now())));
    } catch (e) {
      // missing until a claude makes it: looked for again at each scan, which come every HELD_MS meanwhile
      if (e.code !== 'ENOENT' && e.code !== 'ENOTDIR' && !folderErrors.has(`${dir} ${e.code}`)) {
        folderErrors.add(`${dir} ${e.code}`);
        console.error(`[flow] could not watch ${dir} for claudes taking conversations, so frames are checked every ${HELD_MS} ms: ${e.message}`);
      }
      continue;
    }
    w.on('error', (e) => {
      if (folderWatch.get(dir) === w) folderWatch.delete(dir);
      w.close();
      if (!folderErrors.has(`${dir} ${e.code}`)) {
        folderErrors.add(`${dir} ${e.code}`);
        console.error(`[flow] stopped watching ${dir} (${e.message}); watching it again at the next scan`);
      }
    });
    folderWatch.set(dir, w);
  }
  return dirs.every((d) => folderWatch.has(d));
}
function unwatchFolders() {
  for (const w of folderWatch.values()) w.close();
  folderWatch.clear();
  foldersWatched = false;
}

async function scanHeld() {
  if (!heldWins.size) return;
  await cfg.ready;
  foldersWatched = watchFolders();
  const hosts = new Map();
  for (const [sid, e] of heldWins) if (e.remote) hosts.set(e.remote.host, [...(hosts.get(e.remote.host) || []), [sid, e]]);
  for (const [host, list] of hosts) {
    // one ssh and a walk of the host's processes: asked each scan while one of its windows is framed or has just
    // opened, else every WATCH_MS
    if (!hostsDue.has(host) && !list.some(([, e]) => e.holder) && Date.now() - (hostScanned.get(host) || 0) < WATCH_MS) continue;
    hostsDue.delete(host);
    hostScanned.set(host, Date.now());
    await scanHeldOn(host, list);
  }
  const local = [...heldWins].filter(([, x]) => !x.remote);
  if (!local.length) return;
  const procs = await psAll();
  // one listing of Flow's panes and of the claudes, and each claude's conversation, teammate and tmux server read once
  // for all windows
  const scan = { ...(await flowPanes()), conv: new Map(), mates: new Map(), mateArgs: new Map(), sockets: new Map(),
    claudish: procs.filter((p) => /claude/i.test(p.args)), parent: new Map(procs.map((p) => [p.pid, p.ppid])) };
  const paneTerm = new Map();   // pane pid -> the watched terminal it belongs to
  for (const [pid, s] of scan.sessionOf) if (s.startsWith('flow_') && heldWins.has(s.slice(5)) && !heldWins.get(s.slice(5)).remote) paneTerm.set(pid, s.slice(5));
  const found = await claudesUnder(new Map([...paneTerm.keys()].map((pid) => [pid, ''])), procs);
  for (const [sid, e] of local) {
    const mine = [...paneTerm].filter(([, t]) => t === sid).map(([pid]) => pid);
    const own = terminalClaude(found.filter((p) => paneTerm.get(p.pane) === sid));
    const sessionId = own && !own.mate ? own.sessionId : e.sessionId;
    const { holder } = sessionId ? await holdersIn(procs, sessionId, sid, scan) : { holder: null };
    if (heldWins.get(sid) !== e) continue;
    let next = holder ? heldOf(holder) : null, open = '';
    if (holder && holder.kind === 'outside') {
      // where it runs is read only for a window that shows it
      const app = await appOf(holder.pid, procs);
      const file = mine.length ? null : transcriptOf(sessionId);
      const here = mine.length ? scan.dirOf.get(mine[0]) || '' : file ? cwdIn(await headOf(file)) || '' : '';
      const there = await cwdOf(holder.pid, procs);
      next = { ...next, pid: holder.pid, app: app ? app.name : '', front: !!(app && app.open), folder: there && (!here || !samePath(there, here)) ? there : '' };
      open = app ? app.open : '';
    }
    const changed = JSON.stringify(next) !== JSON.stringify(e.holder) || sessionId !== e.sessionId;
    e.sessionId = sessionId;
    e.holder = next;
    e.open = open;
    if (changed) cfg.notify('term:held', e.id, next, { sessionId });
  }
}

// The app a claude outside Flow runs in, read from its parent processes: { name, open } (open: what `open -a` brings to
// the front, '' when there is nothing to bring), or null when none can be told (its parent is launchd).
const APPS = [[/iTermServer|\/iTerm2?\.app\//, 'iTerm', 'iTerm'], [/\/Terminal\.app\//, 'Terminal', 'Terminal'],
  [/\/Visual Studio Code\.app\/|(?:^|\/)Code Helper/, 'VS Code', 'Visual Studio Code'], [/\/Cursor\.app\/|(?:^|\/)Cursor Helper/, 'Cursor', 'Cursor']];
const INIT = /^(?:\S*\/)?(?:launchd|systemd|init)(?:\s|$)/;
async function appOf(pid, procs) {
  const byPid = new Map(procs.map((p) => [p.pid, p]));
  const up = [];
  for (let p = byPid.get(byPid.has(pid) ? byPid.get(pid).ppid : 0), n = 0; p && p.pid > 1 && !INIT.test(p.args) && n < 64; p = byPid.get(p.ppid), n++) up.push(p);
  const known = (chain) => {
    for (const p of chain) for (const [re, name, open] of APPS) if (re.test(p.args)) return { name, open };
    return null;
  };
  const app = known(up);
  if (app) return app;
  if (up.some((p) => /^(?:\S*\/)?tmux(?::|\s|$)/.test(p.args))) {
    // another tmux server: named by its socket, and brought forward through the terminal app of a client attached to it
    const socket = await tmuxSocketOf(pid);
    let open = '';
    if (socket && cfg.tmux) {
      const clients = await exec(cfg.tmux, ['-S', socket, 'list-clients', '-F', '#{client_pid}'], 10000).catch(() => ({ code: 1, stdout: '' }));
      for (const c of clients.code === 0 ? clients.stdout.split('\n').map(Number).filter((x) => x > 1) : []) {
        const chain = [];
        for (let p = byPid.get(c), n = 0; p && p.pid > 1 && n < 64; p = byPid.get(p.ppid), n++) chain.push(p);
        const via = known(chain);
        if (via) { open = via.open; break; }
      }
    }
    return { name: `tmux ${socket ? path.basename(socket) : ''}`.trim(), open };
  }
  const top = up[up.length - 1];
  if (!top) return null;
  const file = programOf(top.args).file;
  const bundle = /^(.*\/([^/]+)\.app)\/Contents\/MacOS\//.exec(file);
  return bundle ? { name: bundle[2], open: bundle[1] } : { name: path.basename(file).replace(/^-/, ''), open: '' };
}

// The folder a process runs in: Claude Code's registry says where it started, else the process itself.
async function cwdOf(pid, procs) {
  const own = registryOf(procs.find((p) => p.pid === pid) || { pid, start: NaN, args: '' });
  if (own && typeof own.cwd === 'string' && own.cwd.startsWith('/')) return own.cwd;
  if (process.platform === 'linux') {
    try {
      return fs.readlinkSync(`/proc/${pid}/cwd`);
    } catch (e) {
      if (e.code === 'ENOENT' || e.code === 'EACCES' || e.code === 'ESRCH') return '';
      throw e;
    }
  }
  const r = await exec('/usr/sbin/lsof', ['-a', '-p', String(pid), '-d', 'cwd', '-Fn'], 10000).catch(() => ({ code: 1, stdout: '' }));
  const n = r.code === 0 ? r.stdout.split('\n').find((l) => l.startsWith('n/')) : '';
  return n ? n.slice(1) : '';
}

// A click on the frame's label of a window held by a claude outside Flow: that claude's app comes to the front (open -a;
// FLOW_OPEN: a test's stand-in for /usr/bin/open). { ok } or { ok: false, reason }.
async function front(id) {
  const e = heldWins.get(sanitize(id));
  if (!e || !e.holder || !e.open) return { ok: false, reason: 'its holder runs in no app Flow can bring forward' };
  const opener = process.env.FLOW_OPEN || (process.platform === 'darwin' ? '/usr/bin/open' : '');
  if (!opener) return { ok: false, reason: 'bringing an app forward works on macOS only' };
  const r = await exec(opener, ['-a', e.open], 15000);
  return r.code === 0 ? { ok: true } : { ok: false, reason: `open -a ${e.open}: ${r.stderr || `exit ${r.code}`}` };
}

/* The same search on a host, for its VM windows: one python3 run over ssh (on the VM it runs Claude Code's own
   launcher). For each window (its conversation, its tmux server there, its session): whether a claude runs in it and the
   conversation it holds now, and the claude holding that conversation from outside the window, with the tmux server and
   session it runs in: the lock's holder first (stale by lockOf's rule), else the claude on it longest unless the
   window's own has been on it longer, registry entries checked against their process's start, as here. */
const REMOTE_HELD = String.raw`
import glob, json, os, re, subprocess, sys
conf = os.path.expanduser(os.environ.get('CLAUDE_CONFIG_DIR') or '~/.claude')
hz = os.sysconf('SC_CLK_TCK')
boot = 0
for l in open('/proc/stat'):
    if l.startswith('btime'): boot = int(l.split()[1])
procs = {}
for d in os.listdir('/proc'):
    if not d.isdigit(): continue
    try:
        st = open('/proc/' + d + '/stat').read()
        f = st[st.rindex(')') + 2:].split()
        a = open('/proc/' + d + '/cmdline', 'rb').read().replace(b'\0', b' ').decode('utf-8', 'replace').strip()
    except (OSError, ValueError):
        continue
    procs[int(d)] = (int(f[1]), (boot + int(f[19]) / hz) * 1000, a)
SID = re.compile(r'(?:^|\s)(?:--session-id|--resume|-r)(?:=|\s+)([0-9a-fA-F-]{36})(?=\s|$)')
FORK = re.compile(r'(?:^|\s)--session-id(?:=|\s+)([0-9a-fA-F-]{36})(?=\s|$)')
def claudish(a):
    w = a.split()
    e = os.path.basename(w[0]) if w else ''
    return 'claude' in e.lower() or (e in ('node', 'bun', 'sh', 'bash', 'zsh') and len(w) > 1 and 'claude' in w[1].lower())
def entry(p):
    try:
        o = json.load(open(os.path.join(conf, 'sessions', '%d.json' % p)))
    except Exception:
        return None
    return o if isinstance(o, dict) else None
def reg(p):
    o = entry(p)
    if o is None: return None
    t = o.get('startedAt')
    if isinstance(t, (int, float)) and procs[p][1] > t + 2000: return None
    s = o.get('sessionId')
    return s.lower() if isinstance(s, str) else None
def argconv(a):
    if not claudish(a): return None
    m = (FORK if re.search(r'(?:^|\s)--fork-session(?:\s|$)', a) else SID).search(a)
    return m.group(1).lower() if m else None
def conv(p):
    r, a = reg(p), argconv(procs[p][2])
    if r and (r == a or glob.glob(os.path.join(conf, 'projects', '*', r + '.jsonl'))): return r, True
    return a, False
def run(cmd):
    try:
        return subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, universal_newlines=True, timeout=10).stdout
    except Exception:
        return ''
tabs = {}
def where(p):
    s = None
    try:
        for e in open('/proc/%d/environ' % p, 'rb').read().split(b'\0'):
            if e.startswith(b'TMUX='): s = e[5:].decode('utf-8', 'replace').split(',')[0] or None
    except OSError:
        pass
    if not s: return '', '', ''
    if s not in tabs:
        tabs[s] = dict((int(x.split('\t')[0]), x.split('\t', 1)[1]) for x in run(['tmux', '-S', s, 'list-panes', '-a', '-F', '#{pane_pid}\t#{session_name}']).splitlines() if x.split('\t')[0].isdigit())
    q, n = p, 0
    while q > 1 and n < 64:
        if q in tabs[s]: return s, os.path.basename(s), tabs[s][q]
        q = procs.get(q, (0,))[0]
        n += 1
    return s, os.path.basename(s), ''
kids = {}
for p, v in procs.items(): kids.setdefault(v[0], []).append(p)
res = []
argv = sys.argv[1:]
for i in range(0, len(argv) - 2, 3):
    want, server, session = argv[i].lower(), argv[i + 1], argv[i + 2]
    tm = ['tmux'] + (['-L', server] if server else [])
    own = [int(x) for x in run(tm + ['list-panes', '-s', '-t', '=' + session, '-F', '#{pane_pid}']).split() if x.isdigit()]
    osock = run(tm + ['display-message', '-p', '-t', '=' + session + ':', '#{socket_path}']).strip()
    mine, best, todo = set(), None, [(r, 0) for r in own]
    while todo:
        q, d = todo.pop()
        if q not in procs or q in mine: continue
        mine.add(q)
        todo += [(k, d + 1) for k in kids.get(q, [])]
        c, r = conv(q)
        if c and (best is None or (not r, d) < (not best[1], best[2])): best = (c, r, d)
    cur = best[0] if best else want
    lock = 0
    try:
        o = json.load(open(os.path.join(conf, 'session-locks', cur + '.lock')))
        p, t = o.get('pid'), o.get('at')
        if isinstance(p, int) and p in procs and str(o.get('sessionId', '')).lower() == cur and not (isinstance(t, (int, float)) and procs[p][1] > t + 60000):
            e = entry(p) or {}
            s = str(e.get('sessionId') or cur).lower()
            if s == cur or (isinstance(e.get('startedAt'), (int, float)) and e['startedAt'] < procs[p][1] - 60000): lock = p
    except Exception:
        pass
    h = None
    if lock not in mine:
        held = sorted((p for p in procs if p not in mine and (p == lock or ('claude' in procs[p][2].lower() and conv(p)[0] == cur))), key=lambda p: (p != lock, procs[p][1], p))
        ours = sorted((procs[q][1], q) for q in mine if 'claude' in procs[q][2].lower() and conv(q)[0] == cur)
        if held and (held[0] == lock or not ours or (procs[held[0]][1], held[0]) < ours[0]):
            sock, srv, ses = where(held[0])
            h = {'pid': held[0], 'lock': held[0] == lock, 'server': srv, 'session': ses, 'same': bool(sock and osock and os.path.realpath(sock) == os.path.realpath(osock))}
    res.append({'claude': best is not None, 'conv': cur, 'holder': h})
print(json.dumps(res))
`;
const pythonless = new Set();   // hosts without python3, in the log once
async function remoteHeld(host, windows) {
  const r = await sshExec(host, ['python3', '-c', REMOTE_HELD, ...windows.flat()]);
  if (r.code !== 0) {
    if (!pythonless.has(host)) console.error(`[flow] could not look for claudes holding conversations on ${host} (python3 there: exit ${r.code}): ${String(r.stderr).trim().slice(0, 300)}`);
    pythonless.add(host);
    return null;
  }
  pythonless.delete(host);
  const out = JSON.parse(r.stdout);
  return Array.isArray(out) && out.length === windows.length ? out : null;
}
const remoteWindow = (sid, sessionId, remote) => [sessionId, remote.own ? cfg.socket : '', 'flow_' + sid];

async function scanHeldOn(host, list) {
  let found;
  try {
    found = await remoteHeld(host, list.map(([sid, e]) => remoteWindow(sid, e.sessionId, e.remote)));
  } catch (err) {
    console.error(`[flow] could not look for claudes holding conversations on ${host}: ${err.message}`);
    return;
  }
  if (!found) return;
  list.forEach(([sid, e], i) => {
    if (heldWins.get(sid) !== e) return;
    const { conv, holder } = found[i] || {};
    const sessionId = UUID_RE.test(String(conv || '')) ? String(conv) : e.sessionId;
    // a holder in another Flow window there (a flow_ session of the window's own tmux server) is that window; anywhere
    // else, the host and the tmux session it runs in
    const next = !holder ? null : holder.same && /^flow_/.test(holder.session || '') ? { kind: 'flow', id: holder.session.slice(5) }
      : { kind: 'host', host, session: String(holder.session || '') };
    const changed = JSON.stringify(next) !== JSON.stringify(e.holder) || sessionId !== e.sessionId;
    e.sessionId = sessionId;
    e.holder = next;
    if (changed) cfg.notify('term:held', e.id, next, { sessionId });
  });
}

// The windows held now, for a Flow window that starts after their term:held went out: [{ id, holder, sessionId }].
function held() {
  return [...heldWins.values()].filter((e) => e.holder).map((e) => ({ id: e.id, holder: e.holder, sessionId: e.sessionId }));
}

/* The Branch on a held window's frame: its conversation goes on here as a new one, and nothing is ended. A window whose
   claude runs (live elsewhere) gets /branch typed into it, as the owner would type it; a plain-text draft in its input
   box is taken out first and typed back once the branch is made. { ok, sessionId } once its claude holds the new
   conversation. A window with no claude running (its launcher cannot open a conversation live elsewhere, so it waits)
   gets { ok, fork: true }: the window then starts its claude as a fork of the conversation (forkFrom). { ok: false,
   reason } says why nothing was done. */
const BRANCH_MS = 20000;
async function branchNow(id) {
  const sid = sanitize(id);
  const no = (reason) => ({ ok: false, reason });
  if (!sid) return no('terminal id is empty');
  const remote = remotes.get(sid) || null;
  if (remote && remote.attach) return no('a team window');
  if (!remote && !cfg.tmux) return no('tmux was not found');
  const run = runner(remote), name = 'flow_' + sid, t = `=${name}:`;
  const listed = await run(['list-panes', '-s', '-t', '=' + name, '-F', '#{pane_pid}\t#{pane_width}\t#{pane_height}\t#{window_width}\t#{window_height}']);
  if (listed.code !== 0) {
    if (noServer(listed.stderr) || noTarget(listed.stderr)) return { ok: true, fork: true };
    throw new Error('tmux list-panes: ' + listed.stderr);
  }
  const panes = listed.stdout.split('\n').filter(Boolean);
  if (panes.length !== 1) return no('more than one pane');
  const [panePid, cols, rows, width, height] = panes[0].split('\t').map(Number);
  // the conversation the window's claude holds now (its registry entry, which /branch changes), null with none running
  let held = (heldWins.get(sid) || {}).sessionId || '';
  let convNow;
  if (remote) {
    convNow = async () => {
      const r = await remoteHeld(remote.host, [remoteWindow(sid, held || crypto.randomUUID(), remote)]);
      if (!r) throw new Error(`could not read its claude's conversation on ${remote.host}`);
      return r[0].claude ? r[0].conv : null;
    };
  } else {
    const procs = await psAll();
    const claude = terminalClaude(await claudesUnder(new Map([[panePid, '']]), procs));
    convNow = async () => {
      if (!claude || claude.mate || !alive(claude.pid)) return null;
      return registeredSession(procs.find((p) => p.pid === claude.pid)) || claude.sessionId;
    };
  }
  const before = await convNow();
  if (!before) {
    // its claude has exited and the pane runs the shell started after it: that ends, and the fork starts in its place
    await endSession(sid, remote);
    return { ok: true, fork: true };
  }
  held = before;
  const plain = await run(['capture-pane', '-p', '-t', t]);
  if (plain.code !== 0) throw new Error('tmux capture-pane: ' + plain.stderr);
  if (WORKING.test(plain.stdout)) return no('its claude is working');
  const box = inputBox(plain.stdout, cols);
  if (!box) return no('its input box is not showing');
  const { draft, grown } = await wholeDraft(t, cols, rows, box, run);
  if (grown) await sizeBack(t, width, height, run);
  if (/\[(?:Image|Pasted text) #\d+/.test(draft)) return no('its input box holds an image or a paste: send it or take it out first');
  const keys = (...k) => run(['send-keys', '-t', t, ...k]).then((r) => { if (r.code !== 0) throw new Error('tmux send-keys: ' + r.stderr); });
  const shown = async () => {
    const c = await run(['capture-pane', '-p', '-t', t]);
    return c.code === 0 ? inputBox(c.stdout, cols) : null;
  };
  if (draft) {
    // Claude Code's own keys: C-e to the line's end, C-k and C-u kill to its end and start, and at a line's start C-u
    // takes the line break before it, so each round empties a line. One key per write: keys that arrive together are
    // read as one input and do nothing.
    let empty = false;
    for (let round = 0; round < Array.from(draft).length / 4 + 20 && !empty; round++) {
      for (const k of ['C-e', 'C-k', 'C-u', 'C-u']) {
        await keys(k);
        await pause(50);
      }
      const b = await shown();
      empty = !!b && !draftIn(b);
    }
    if (!empty) {
      console.error(`[flow] branching ${id}: could not empty its input box; its draft was ${JSON.stringify(draft)}`);
      return no('could not empty its input box');
    }
  }
  await keys('-l', '--', '/branch');
  await pause(300);
  await keys('Enter');
  const until = Date.now() + BRANCH_MS;
  let after = before;
  while (after === before && Date.now() < until) {
    await pause(remote ? 500 : 200);
    const now = await convNow();
    if (!now) break;
    after = now;
  }
  const typeBack = async () => {
    if (!draft) return;
    for (let i = 0; i < 20; i++) {
      const b = await shown();
      if (b && b[0].startsWith('❯') && !draftIn(b)) break;
      await pause(250);
    }
    try {
      await typeDraft(name, draft, run);
    } catch (e) {
      console.error(`[flow] branching ${id}: could not type its draft back (${e.message}): ${JSON.stringify(draft)}`);
    }
  };
  if (after === before) {
    const c = await run(['capture-pane', '-p', '-t', t]);
    const last = c.code === 0 ? c.stdout.split('\n').map((l) => l.trim()).filter(Boolean).slice(-3).join(' / ') : '';
    await typeBack();
    return no(`/branch made no new conversation${last ? `: ${last.slice(0, 200)}` : ''}`);
  }
  await typeBack();
  watchHeld(id, after, remote);
  return { ok: true, sessionId: after };
}

function branch(id) {
  const sid = sanitize(id);
  const run = () => branchNow(String(id)).catch((e) => {
    console.error(`[flow] could not branch ${id}: ${e.message}`);
    return { ok: false, reason: e.message };
  });
  return inTurn(sid, (turns.get(sid) || Promise.resolve()).then(run, run));
}

/* What a window's terminal shows, for the workspace agent (src/space/mcp.js): its last `lines` lines (history and
   screen, wrapped lines joined) as plain text, and its Claude's state read off the screen: 'working' (esc to
   interrupt), 'waiting' (it asks the owner something: a permission, a choice), 'idle' (its input box, nothing asked),
   'other' (a shell prompt, a program, an exited Claude). tmux keeps the screen of a hidden or parked window too.
   { ok, text, state, cols, rows } or { ok: false, error }. opts: the window's { host, attach } and { lines }. */
const ASKING = /Do you want to |Would you like to |Do you trust the files|\(y\/n\)|^\s*❯ 1\. /m;
async function screen(id, opts) {
  const sid = sanitize(id);
  if (!sid) return { ok: false, error: 'terminal id is empty' };
  const o = opts && typeof opts === 'object' ? opts : {};
  const remote = await remoteAt(id, o.host ? { host: String(o.host), attach: o.attach ? String(o.attach) : undefined } : undefined);
  if (!remote && !cfg.tmux) return { ok: false, error: 'tmux was not found' };
  const n = toInt(o.lines, 40, 1, 2000), t = windowTarget(sessionTarget(sid, remote));
  const run = runner(remote), failed = (r) => ({ ok: false, error: noServer(r.stderr) || noTarget(r.stderr) ? 'its terminal is not running' : 'tmux: ' + String(r.stderr).trim() });
  // the screen as drawn (its input box's rules are whole lines there), and the history with wrapped lines joined
  const r = await run(['display-message', '-p', '-t', t, '#{pane_width}', ';', 'capture-pane', '-p', '-t', t]);
  if (r.code !== 0) return failed(r);
  const h = await run(['capture-pane', '-p', '-J', '-t', t, '-S', String(-n)]);
  if (h.code !== 0) return failed(h);
  const at = r.stdout.indexOf('\n'), cols = Number(r.stdout.slice(0, at)), shown = r.stdout.slice(at + 1).replace(/\n+$/, '');
  const rows = shown.split('\n').length, lines = h.stdout.replace(/\n$/, '').split('\n');
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  const state = WORKING.test(shown) ? 'working' : ASKING.test(shown.split('\n').slice(-16).join('\n')) ? 'waiting'
    : inputBox(shown, cols) ? 'idle' : 'other';
  return { ok: true, text: lines.slice(-n).join('\n'), state, cols, rows };
}

/* Text the owner asked the workspace agent to type into a window (src/space/mcp.js checks that he did), as keys, in
   pieces; a line break goes in as Claude Code's own new line (Esc Enter, as Flow's Shift+Enter) in a Claude, as Enter in
   a shell; then Enter when asked. { ok } or { ok: false, error }. opts: the window's { host, attach }, claude. */
async function typeInto(id, text, enter, opts) {
  const sid = sanitize(id);
  if (!sid) return { ok: false, error: 'terminal id is empty' };
  const o = opts && typeof opts === 'object' ? opts : {};
  const remote = await remoteAt(id, o.host ? { host: String(o.host), attach: o.attach ? String(o.attach) : undefined } : undefined);
  if (remote && remote.attach) return { ok: false, error: 'it is attached to a session flow did not start' };
  if (!remote && !cfg.tmux) return { ok: false, error: 'tmux was not found' };
  const run = runner(remote), name = 'flow_' + sid, t = `=${name}:`;
  const has = await run(['has-session', '-t', '=' + name]);
  if (has.code !== 0) return { ok: false, error: noServer(has.stderr) || noTarget(has.stderr) ? 'its terminal is not running' : 'tmux: ' + String(has.stderr).trim() };
  const send = async (...k) => { const r = await run(['send-keys', '-t', t, ...k]); if (r.code !== 0) throw new Error('tmux send-keys: ' + r.stderr); };
  // eslint-disable-next-line no-control-regex
  const lines = String(text).replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '').split('\n');
  for (const [i, line] of lines.entries()) {
    if (line) await typeDraft(name, line, run);
    if (i < lines.length - 1) {
      await send(...(o.claude ? ['-l', '--', '\x1b\r'] : ['Enter']));
      await pause(50);
    }
  }
  if (enter) {
    await pause(300);
    await send('Enter');
  }
  return { ok: true };
}

// Waits until no ended claude holds any of these conversations. One still there after ENDING_WAIT_MS is stopped
// (TERM, then KILL 5 s later), once ps shows it still holds that conversation (its pid could be a new process's).
async function untilEnded(ids, stop) {
  const want = ids.map((x) => x.toLowerCase());
  const holding = () => [...ending].filter(([pid, e]) => want.includes(e.sessionId) && alive(pid)).map(([pid]) => pid);
  const settle = async (ms) => {
    const until = Date.now() + ms;
    while (holding().length && Date.now() < until) {
      await new Promise((r) => setTimeout(r, 100));
      if (stop()) throw new Error(ENDED_FIRST);
    }
    return holding();
  };
  let left = await settle(ENDING_WAIT_MS);
  for (const [sig, ms] of [['SIGTERM', 5000], ['SIGKILL', 2000]]) {
    if (!left.length) return;
    const ours = [];
    for (const p of await psAll(left)) {
      const e = ending.get(p.pid);
      if (e && (sessionOfProcess(p) === e.sessionId || (e.mate && (parseMate(p.args) || {}).agentId === e.mate))) ours.push(p.pid);
    }
    for (const pid of left) if (!ours.includes(pid)) ending.delete(pid);
    if (!ours.length) return;
    console.error(`[flow] the claude of an ended session (process ${ours.join(', ')}) is still running; sending ${sig}`);
    for (const pid of ours) {
      try {
        process.kill(pid, sig);
      } catch (e) {
        if (e.code !== 'ESRCH') throw e;
      }
    }
    left = await settle(ms);
  }
  if (left.length) throw new Error(`the claude of an ended session (process ${left.join(', ')}) did not exit`);
}

async function exists(id, opts) {
  const sid = sanitize(id);
  if (!sid) return false;
  const remote = await remoteAt(id, opts);
  const r = await runner(remote)(['has-session', '-t', sessionTarget(sid, remote)]);
  if (r.code === 0) return true;
  if (noServer(r.stderr) || noTarget(r.stderr)) return false;
  throw new Error('tmux has-session: ' + r.stderr);
}

async function list(expected) {
  const wanted = new Map((Array.isArray(expected) ? expected : []).filter((x) => x && sanitize(x.id) && typeof x.cwd === 'string').map((x) => [String(x.id), x.cwd]));
  const samePath = (a, b) => {
    try { return fs.realpathSync.native(a) === fs.realpathSync.native(b); } catch (_) { return path.resolve(a) === path.resolve(b); }
  };
  const F = ['#{session_name}', '#{session_created}', '#{session_activity}', '#{window_panes}',
    '#{pane_current_command}', '#{pane_current_path}'].join('\t');
  const r = await runLocal(['list-sessions', '-F', F]);
  if (r.code !== 0) {
    if (noServer(r.stderr)) return [];
    throw new Error('tmux list-sessions: ' + r.stderr);
  }
  return r.stdout.split('\n').filter((l) => l.startsWith('flow_')).map((line) => {
    const f = line.split('\t'), id = f[0].slice(5), cwd = f.slice(5).join('\t');
    return {
      id,
      name: f[0],
      created: Number(f[1]) * 1000,
      activity: Number(f[2]) * 1000,
      panes: Number(f[3]),
      command: f[4],
      cwd,
      ...(wanted.has(id) ? { sameCwd: samePath(wanted.get(id), cwd) } : {}),
    };
  });
}

const PANE_FORMAT = ['#{session_id}', '#{window_id}', '#{window_index}', '#{window_active}', '#{window_layout}', '#{window_name}', '#{window_width}', '#{window_height}', '#{pane_id}', '#{pane_index}', '#{pane_active}', '#{pane_pid}', '#{pane_left}', '#{pane_top}', '#{pane_width}',
  '#{pane_height}', '#{pane_current_command}', '#{pane_current_path}', '#{pane_title}', '#{session_attached}', '#{status}', '#{window-size}', '#{mouse_any_flag}', '#{mouse_button_flag}', '#{mouse_standard_flag}'].join('\t');

function paneRecords(text) {
  return text.split('\n').filter(Boolean).map((line) => {
    const f = line.split('\t');
    return {
      sessionId: f[0], windowId: f[1], windowIndex: Number(f[2]), windowActive: f[3] === '1', windowLayout: f[4], windowName: f[5],
      windowWidth: Number(f[6]), windowHeight: Number(f[7]), paneId: f[8], index: Number(f[9]), active: f[10] === '1',
      panePid: Number(f[11]), left: Number(f[12]), top: Number(f[13]), width: Number(f[14]), height: Number(f[15]),
      command: f[16], cwd: f[17], title: f.slice(18, -6).join('\t'), sessionAttached: Number(f[f.length - 6]),
      statusRows: statusLines(f[f.length - 5]), windowSize: f[f.length - 4], mouseAny: f[f.length - 3] === '1',
      mouseButton: f[f.length - 2] === '1', mouseStandard: f[f.length - 1] === '1', claude: isClaudeArgs(f[16]),
    };
  });
}

async function paneInventory(id, opts, allWindows = false) {
  const sid = sanitize(id);
  if (!sid) return { exists: false, panes: [], remote: null };
  const remote = await remoteAt(id, opts);
  const target = sessionTarget(sid, remote);
  const r = await runner(remote)(['list-panes', ...(allWindows ? ['-s'] : []), '-t', allWindows ? target : windowTarget(target), '-F', PANE_FORMAT]);
  if (r.code !== 0) {
    if (noServer(r.stderr) || noTarget(r.stderr)) return { exists: false, panes: [], remote };
    throw new Error('tmux list-panes: ' + r.stderr);
  }
  const found = paneRecords(r.stdout);
  if (!found.length) throw new Error(`tmux returned no panes for ${target}`);
  return { exists: true, panes: found, remote };
}

async function panes(id, opts) {
  const inventory = await paneInventory(id, opts);
  const first = inventory.panes[0];
  if (inventory.remote && inventory.remote.attach && first && WINDOW_SIZE_MODES.has(first.windowSize)) {
    const sid = sanitize(id);
    for (const c of clients.values()) if (sanitize(c.id) === sid && c.attachRemote) c.attachWindowSize = first.windowSize;
  }
  return inventory.panes;
}

// ⌘F in a terminal (term.js): finds op.text in its history through tmux's copy mode on its active pane, the position
// hidden (-H) and left by scrolling down to the end (-e), as the wheel's copy mode is. op.step 0 finds the nearest match
// up from where this find started (tmux's incremental search; '' goes back there with nothing marked), 1 the next match
// up, -1 the next one down; op.done unmarks the matches and keeps the view. Plain text, any case when it is lowercase.
// { ok, found, error }: found is false when the text is not in the history. Flow's own tmux server only, where any key
// leaves copy mode (flow-tmux.conf).
const findWent = new Map();   // terminal id -> its last find step, 1 up or -1 down
async function find(id, op, opts) {
  const sid = sanitize(id);
  if (!sid) return { ok: false, found: false, error: 'terminal id is empty' };
  const o = op && typeof op === 'object' ? op : {};
  const step = Number(o.step || 0);
  if (![0, 1, -1].includes(step)) return { ok: false, found: false, error: `step must be 0, 1 or -1, got ${o.step}` };
  const remote = await remoteAt(id, opts);
  // op.leave: before a paste, out of the scrollback on whichever server the pane is on (a VM's own tmux too, where
  // Flow's User0 key is not bound), since tmux drops a paste that arrives in copy mode.
  if (o.leave) {
    const p = windowTarget(sessionTarget(sid, remote));
    const r = await runner(remote)(['if', '-F', '-t', p, '#{pane_in_mode}', `send -X -t ${p} cancel`]);
    return r.code === 0 ? { ok: true, found: false, error: null } : { ok: false, found: false, error: 'tmux: ' + r.stderr };
  }
  if (remote && !remote.own) return { ok: false, found: false, error: "this terminal is not in Flow's tmux server" };
  const t = windowTarget(sessionTarget(sid, remote));
  const search = (arg) => ['send', '-X', '-t', t, 'search-backward-incremental', arg];
  let args;
  if (o.done || !o.text) {
    findWent.delete(sid);
    args = ['if', '-F', '-t', t, '#{pane_in_mode}', `send -X -t ${t} ${o.done ? 'clear-selection' : 'search-backward-incremental ='}`];
  } else {
    // an argument ending in ; ends tmux's command; \; is a literal one
