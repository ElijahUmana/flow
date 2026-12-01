'use strict';
// Where Flow's Ask runs (ASK.md Addenda D and E): on the VM as a service (the default) or inside Flow on this Mac, by
// one setting. Both ways answer through the same calls (sessions' search, rank:run, answer:places) and the same code;
// on the VM the index, the models and the ranking run there and this Mac only sends the question, Flow's state at
// that moment and, in a thread of its own (askvm/sender.js), what is new in its transcripts. ⌘K's word search stays
// here either way, so it never waits on the network. If the VM cannot be reached, the calls fail at once with
// err.code 'unreachable' and the panel shows this Mac's word results (s-ui).
//
// install() puts a switch in front of the calls main.js already makes (sessions.query and the rest, the ranker's run,
// the answer's places, the records): with Ask on the Mac they go where they always went; on the VM they go there.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { Worker } = require('worker_threads');
const { Client, readConfigFile, writeConfigFile } = require('./client');
const { deltaOf, windowsOf } = require('./state');

const VM_HOST = 'claude-agents';
const VM_CLIENT_JSON = '.config/flow-ask/client.json';   // on the VM, under its home: { url, token } (0600)
const STATE_DEBOUNCE = 1000;
const PAGES_MS = 40;
const SCROLL_ASK_MS = 40;
const SCROLL_EVERY = 10000;
const SCROLL_MAX = 1024 * 1024;
const FILES_EVERY = 30000;
const FILE_MAX = 8 * 1024 * 1024;
const BINARY_EXT = /\.(?:png|jpe?g|gif|webp|heic|ico|bmp|tiff?|pdf|zip|gz|tgz|bz2|xz|7z|dmg|pkg|app|exe|dll|so|dylib|node|wasm|mp[34]|m4a|mov|avi|mkv|wav|aiff?|flac|ogg|webm|ttf|otf|woff2?|sqlite|db|bin|onnx|pt|safetensors)$/i;
const PLACES_WAIT = 4000;
const SESSIONS_CALLS = ['passages', 'info', 'conversations', 'segments', 'df', 'suggest', 'indexDigest'];

let deps = null;
let on = 'vm';
let client = null;
let sender = null;
const orig = {};
const dirs = { claude: process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), codex: process.env.CODEX_HOME || path.join(os.homedir(), '.codex') };

// ---------- the setting ----------

const settingFile = () => path.join(deps.userData, 'ask.json');
function readSetting() {
  if (process.env.FLOW_ASK_ON === 'vm' || process.env.FLOW_ASK_ON === 'mac') return process.env.FLOW_ASK_ON;
  try {
    const j = JSON.parse(fs.readFileSync(settingFile(), 'utf8'));
    return j && j.on === 'mac' ? 'mac' : 'vm';
  } catch (e) {
    if (e.code !== 'ENOENT') console.warn(`[flow] Ask: ignored ${settingFile()}: ${e.message}`);
    return 'vm';
  }
}

function modeInfo() {
  return { on, vm: client ? { ...client.state } : { reachable: null, error: '' } };
}

function announce() {
  deps.send('ask:mode', modeInfo());
}

async function setMode(next) {
  const want = next === 'mac' ? 'mac' : 'vm';
  if (want !== on) {
    on = want;
    fs.writeFileSync(`${settingFile()}.tmp`, JSON.stringify({ on }));
    fs.renameSync(`${settingFile()}.tmp`, settingFile());
    if (on === 'vm') startVm();
    else stopVm(true);
    announce();
  }
  return modeInfo();
}

// ---------- the VM's address and token ----------

const configFile = () => path.join(deps.userData, 'ask-vm.json');

/* The VM's { url, token }: Flow's copy (0600), else read from the VM over Flow's own ssh to it (the installer wrote it
   there), else the test's. */
async function fetchConfig() {
  if (process.env.FLOW_ASK_VM_CONFIG) return readConfigFile(process.env.FLOW_ASK_VM_CONFIG);
  const r = await deps.pty.sshExec(VM_HOST, ['cat', VM_CLIENT_JSON]);
  if (r.code !== 0) throw Object.assign(new Error(`could not read ~/${VM_CLIENT_JSON} on ${VM_HOST}: ${String(r.stderr || '').trim().slice(0, 200)}`), { code: 'unreachable' });
  const j = JSON.parse(r.stdout);
  if (!j || !j.url || !j.token) throw new Error(`~/${VM_CLIENT_JSON} on ${VM_HOST} has no url and token`);
  writeConfigFile(configFile(), j);
  return { url: String(j.url), token: String(j.token) };
}

async function config() {
  if (process.env.FLOW_ASK_VM_CONFIG) return readConfigFile(process.env.FLOW_ASK_VM_CONFIG);
  return readConfigFile(configFile()) || fetchConfig();
}

// ---------- Flow's state on this Mac, sent as it changes ----------

const state = { dirty: true, rev: 0, boot: Date.now().toString(36), shape: null, base: null, timer: null, pushing: null };

const revOf = (n) => `${state.boot}.${n}`;

/* What changed in the workspaces and pages since the VM's copy, or null when nothing did. */
function stateChange() {
  if (!state.dirty && state.base) return null;
  const doc = deps.store.load() || {};
  const slim = { ws: Array.isArray(doc.ws) ? doc.ws : [], pages: doc.pages && typeof doc.pages === 'object' ? doc.pages : {} };
  const { delta, shape } = deltaOf(state.base ? state.shape : null, slim);
  state.dirty = false;
  if (state.base && delta === undefined) return null;
  state.rev += 1;
  const out = state.base ? { rev: revOf(state.rev), base: state.base, delta } : { rev: revOf(state.rev), doc: slim };
  state.shape = shape;
  state.base = out.rev;
  return out;
}

/* The VM did not have the base a delta was made on (it restarted): the whole document goes next. */
function stateLost() {
  state.base = null;
  state.shape = null;
  state.dirty = true;
}

function stateSoon() {
  state.dirty = true;
  if (on !== 'vm' || state.timer) return;
  state.timer = setTimeout(() => {
    state.timer = null;
    pushLive({ state: true }).catch(() => {});
  }, STATE_DEBOUNCE);
  state.timer.unref();
}

// ---------- pages, files and terminals of this Mac ----------

const pages = new Map();        // url -> { url, title, text, at } not yet on the VM
const files = new Map();        // path -> { size, mtimeMs } as last sent (-1 before)
const panes = new Map();        // pane -> stamp last sent
let scrollTimer = null;
let filesTimer = null;

function tmux() {
  const t = deps.pty.info ? deps.pty.info() : null;
  return t && t.tmux && t.socket ? { bin: t.tmux, socket: t.socket } : null;
}

function run(bin, args) {
  return new Promise((resolve) => execFile(bin, args, { maxBuffer: 64 * 1024 * 1024, encoding: 'utf8' }, (err, stdout, stderr) => resolve({ err, stdout, stderr })));
}

/* The terminals of Flow's windows on this Mac, by their tmux session: flow_<window id>. */
function terms() {
  const doc = deps.store.load() || {};
  const out = new Map();
  for (const ws of Array.isArray(doc.ws) ? doc.ws : []) {
    for (const w of Array.isArray(ws && ws.windows) ? ws.windows : []) {
      if (!w || !w.id || w.host || (w.type !== 'term' && w.type !== 'team')) continue;
      out.set(`flow_${String(w.id).replace(/[^A-Za-z0-9_-]/g, '')}`, { ws: ws.id, winId: w.id, title: String(w.title || w.label || (w.type === 'team' ? 'team' : 'terminal')) });
    }
  }
  return out;
}

/* Captures of the terminals whose output changed since they were last sent, within budget ms. */
async function scrollNow(budget) {
  const t = tmux();
  if (!t) return [];
  const t0 = Date.now();
  const ls = await run(t.bin, ['-u', '-L', t.socket, 'list-panes', '-a', '-F', '#{session_name}\t#{pane_id}\t#{window_activity}\t#{history_size}']);
  if (ls.err) return [];
  const known = terms();
  const out = [];
  for (const line of ls.stdout.split('\n')) {
    if (Date.now() - t0 > budget) break;
    const [sess, pane, activity, hist] = line.split('\t');
    const w = known.get(sess);
    if (!w || !pane) continue;
    const stamp = `${activity}:${hist}`;
    if (panes.get(pane) === stamp) continue;
    const c = await run(t.bin, ['-u', '-L', t.socket, 'capture-pane', '-p', '-J', '-S', '-', '-E', '-', '-t', pane]);
    if (c.err) continue;
    let text = c.stdout.replace(/\s+$/, '');
    if (text.length > SCROLL_MAX) text = text.slice(-SCROLL_MAX).replace(/^[^\n]*\n/, '');
    panes.set(pane, stamp);
    out.push({ ...w, pane, text });
  }
  return out;
}

/* The files Flow opened on this Mac: downloads, files shown as pages (flow-file://mac/...), and opened in their app. */
function fileOfUrl(url) {
  const m = /^flow-file:\/\/mac(\/[^?#]*)/.exec(String(url || ''));
  if (!m) return null;
  try {
    return m[1].split('/').map(decodeURIComponent).join('/');
  } catch (e) {
    return null;
  }
}

function fileList() {
  const doc = deps.store.load() || {};
  const out = new Set(files.keys());
  for (const ws of Array.isArray(doc.ws) ? doc.ws : []) {
    for (const d of Array.isArray(ws && ws.downloads) ? ws.downloads : []) if (d && typeof d.file === 'string') out.add(d.file);
    for (const s of Array.isArray(ws && ws.saved) ? ws.saved : []) if (s && fileOfUrl(s.url)) out.add(fileOfUrl(s.url));
    for (const n of Array.isArray(ws && ws.notes) ? ws.notes : []) if (n && fileOfUrl(n.url)) out.add(fileOfUrl(n.url));
    for (const w of [...(Array.isArray(ws && ws.windows) ? ws.windows : []), ...(Array.isArray(ws && ws.closed) ? ws.closed : [])]) {
      for (const tab of Array.isArray(w && w.tabs) ? w.tabs : []) if (tab && fileOfUrl(tab.url)) out.add(fileOfUrl(tab.url));
    }
  }
  for (const r of Object.values(doc.pages && typeof doc.pages === 'object' ? doc.pages : {})) if (r && fileOfUrl(r.url)) out.add(fileOfUrl(r.url));
  return [...out].filter((p) => typeof p === 'string' && p.startsWith('/'));
}

/* Text files whose size or time changed since they were sent: { path, text, mtimeMs }. */
async function filesNow() {
  const out = [];
  for (const p of fileList()) {
    const was = files.get(p) || { size: -1, mtimeMs: -1 };
    let st;
    try {
      st = await fs.promises.stat(p);
    } catch (e) {
      continue;
    }
    if (st.size === was.size && st.mtimeMs === was.mtimeMs) continue;
    files.set(p, { size: st.size, mtimeMs: st.mtimeMs });
    let text = '';
    if (st.isFile() && st.size <= FILE_MAX && !BINARY_EXT.test(p)) {
      const data = await fs.promises.readFile(p).catch(() => null);
      if (data && data.subarray(0, 8192).indexOf(0) < 0) text = data.toString('utf8');
    }
    out.push({ path: p, text, mtimeMs: st.mtimeMs });
  }
  return out;
}

/* Sends what changed (the state, pages, terminals, files) between questions, on the transcripts' connection. */
async function pushLive(what) {
  if (on !== 'vm' || !client) return;
  const body = {};
  if (what.state) {
    const s = stateChange();
    if (s) body.state = s;
  }
  if (what.pages && pages.size) {
    body.pages = [...pages.values()];
    pages.clear();
  }
  const sc = what.captured || (what.scroll ? await scrollNow(500) : []);
  if (sc.length) body.scroll = sc;
  if (what.files) {
    const fl = await filesNow();
    if (fl.length) body.files = fl;
  }
  if (!Object.keys(body).length) return;
  try {
    await client.request('/v1/live', { bulk: true, body });
  } catch (e) {
    undo(body, e);
  }
}

/* A send that did not land: what it carried goes again with the next one. */
function undo(body, e) {
  if (body.state || (e && e.code === 'state-base')) stateLost();
  for (const p of body.pages || []) if (!pages.has(p.url)) pages.set(p.url, p);
  for (const s of body.scroll || []) panes.delete(s.pane);
  for (const f of body.files || []) files.delete(f.path);
}

/* What goes with a question: the state if it changed, the pages shown now, terminals with new output, read side by
   side so the question waits PAGES_MS at most for them; what is later goes on its own. */
async function liveNow() {
  const body = {};
  const s = stateChange();
  if (s) body.state = s;
  const reading = scrollNow(SCROLL_ASK_MS).catch(() => []);
  const refresh = deps.pageText && typeof deps.pageText.refresh === 'function' ? deps.pageText.refresh().catch(() => {}) : null;
  const late = new Promise((r) => setTimeout(() => r(null), PAGES_MS + 10));
  const sc = await Promise.race([Promise.all([reading, refresh]).then(([x]) => x), late]);
  if (sc === null) {
    // the terminals or pages took longer: they follow the question by themselves
    Promise.all([reading, refresh]).then(([x]) => pushLive({ pages: true, captured: x }), () => {}).catch(() => {});
  } else if (sc.length) body.scroll = sc;
  if (pages.size) {
    body.pages = [...pages.values()];
    pages.clear();
  }
  return body;
}

// ---------- the calls, switched ----------

const runs = new Map();      // run id -> { ctl, sender }
const placesBy = new Map();  // key of (question, thread, result ids) -> { value } once the VM made it, or { waiters }
let runSeq = 0;

const placesKey = (question, thread, results) => JSON.stringify([String(question || ''), (Array.isArray(thread) ? thread : []).map((t) => String((t && t.question) || '')),
  (Array.isArray(results) ? results : []).map((r) => r && r.id)]);

function placesSlot(key) {
  let s = placesBy.get(key);
  if (!s) {
    s = { value: null, waiters: [] };
    placesBy.set(key, s);
    while (placesBy.size > 64) placesBy.delete(placesBy.keys().next().value);
  }
  return s;
}

function runVm(sender, input) {
  const id = `vm${++runSeq}`;
  const ctl = new AbortController();
  runs.set(id, { ctl, sender });
  const o = deps.rank.inputOf(input);
  delete o.image;
  const send = (u) => {
    if (!sender.isDestroyed()) sender.send('rank:update', id, u);
  };
  let updates = [];
  let ended = false;
  const end = () => {
    ended = true;
    runs.delete(id);
  };
  (async () => {
    const live = await liveNow();
    const body = { ...o, now: Date.now(), events: deps.rank.events(), ...live };
    try {
      await client.ask(body, (line) => {
        if (line.type === 'update') {
          const { type, n, ...u } = line;
          updates[n] = u;
          if (Array.isArray(u.results)) placesSlot(placesKey(o.question, o.thread, u.results));
          send(u);
          if (u.final) end();
        } else if (line.type === 'places') {
          const u = updates[line.n];
          if (!u) return;
          const { type, n, final, ...p } = line;
          const slot = placesSlot(placesKey(o.question, o.thread, u.results));
          slot.value = p;
          for (const w of slot.waiters.splice(0)) w.resolve(p);
        } else if (line.type === 'state') {
          stateLost();
          stateSoon();
        }
      }, ctl.signal);
    } catch (e) {
      if (live.state) stateLost();
      undo({ pages: live.pages, scroll: live.scroll });
      if (e.code === 'aborted') return;
      if (!ended) send({ error: e.message, ...(e.code === 'unreachable' ? { code: 'unreachable' } : {}), final: true, on: 'vm' });
    } finally {
      if (!ended) end();
      updates = [];
    }
  })();
  return { id };
}

async function placesVm(req) {
  const r = req && typeof req === 'object' ? req : {};
  const key = placesKey(r.question, r.thread, r.results);
  const slot = placesBy.get(key);
  if (slot && slot.value) return slot.value;
  if (slot) {
    // the VM is making this list's places with its run: they come in the same stream
    const p = await new Promise((resolve) => {
      const w = { resolve };
      slot.waiters.push(w);
      setTimeout(() => resolve(null), PLACES_WAIT).unref();
    });
    if (p) return p;
  }
  return client.call('places', { ...r, windows: r.windows || windowsOf(deps.store.load()) });
}

const toArrays = (vecs) => vecs.map((v) => Array.from(v));

function patch() {
  const { sessions, rank, answer, digests } = deps;
  const sw = (mod, name, vm) => {
    const fn = mod[name];
    if (typeof fn !== 'function') return;
    orig[`${name}@${mod === sessions ? 's' : mod === rank ? 'r' : mod === answer ? 'a' : 'd'}`] = fn;
    mod[name] = (...a) => (on === 'vm' ? vm(...a) : fn(...a));
  };
  sw(sessions, 'query', async (opts) => {
    const o = opts && typeof opts === 'object' ? { ...opts } : {};
    if (o.vector) o.vector = Array.from(o.vector);
    if (o.fresh !== false) {
      const s = stateChange();
      if (s) o.state = s;
    }
    try {
      return await client.call('query', o);
    } catch (e) {
      if (!o.state) throw e;
      stateLost();
      if (e.code !== 'state-base') throw e;
      // the VM had not the copy this change was made on (it restarted): once more with the whole document
      o.state = stateChange();
      return client.call('query', o);
    }
  });
  for (const name of SESSIONS_CALLS) sw(sessions, name, (...a) => client.call(name, ...a));
  sw(sessions, 'embed', async (texts) => (await client.call('embed', texts)).map((v) => Float32Array.from(v)));
  sw(sessions, 'pageText', async (p) => {
    if (p && p.url) pages.set(String(p.url), p);
    clearTimeout(pagesTimer);
    pagesTimer = setTimeout(() => pushLive({ pages: true }).catch(() => {}), 300);
    return 0;
  });
  sw(sessions, 'fileOpened', async (p) => {
    if (typeof p === 'string' && p.startsWith('/') && !files.has(p)) files.set(p, { size: -1, mtimeMs: -1 });
    pushLive({ files: true }).catch(() => {});
  });
  for (const name of ['setClaudeDir', 'setCodexDir']) {
    const fn = sessions[name];
    sessions[name] = (dir) => {
      const k = name === 'setClaudeDir' ? 'claude' : 'codex';
      if (dir && dir !== dirs[k]) {
        dirs[k] = dir;
        // the shell's environment named another folder: the sender reads that one
        if (sender) {
          stopSender();
          startSender();
        }
      }
      return fn(dir);
    };
  }
  sw(rank, 'run', runVm);
  sw(rank, 'stop', (id) => {
    const r = runs.get(String(id));
    if (!r) return false;
    runs.delete(String(id));
    r.ctl.abort();
    return true;
  });
  sw(rank, 'warm', async () => {
    pushLive({ state: true, pages: true }).catch(() => {});
    await client.probe().catch(() => {});
    return true;
  });
  // both ways: the answer names the Flow window each conversation ran in (s-answer's windows)
  const places = answer.places;
  answer.places = (req, d) => {
    const r = req && typeof req === 'object' && !req.windows ? { ...req, windows: windowsOf(deps.store.load()) } : req;
    return on === 'vm' ? placesVm(r) : places(r, d);
  };
  sw(digests, 'start', async () => null);
}
let pagesTimer = null;

// ---------- on and off ----------

function startSender() {
  if (sender) return;
  const w = new Worker(path.join(__dirname, 'sender.js'), {
    workerData: { claudeDir: dirs.claude, codexDir: dirs.codex, config: client.cfg },
    resourceLimits: { maxOldGenerationSizeMb: 64, maxYoungGenerationSizeMb: 8 },
  });
  sender = w;
  w.unref();
  w.on('message', (m) => {
    if (!m) return;
    if (m.type === 'log') console.warn(`[flow] Ask sender: ${m.text}`);
    else if (m.type === 'config?') config().then((c) => w.postMessage({ type: 'config', config: c }), (e) => console.warn(`[flow] Ask sender: ${e.message}`));
    else if (m.type === 'status' && senderWait.has(m.id)) {
      senderWait.get(m.id)(m.status);
      senderWait.delete(m.id);
    }
  });
  w.on('error', (e) => console.error(`[flow] Ask sender failed: ${e.stack || e}`));
  w.on('exit', (code) => {
    if (sender === w) sender = null;
    if (code) console.error(`[flow] Ask sender exited with code ${code}`);
  });
}
const senderWait = new Map();
let senderSeq = 0;

function stopSender() {
  if (!sender) return;
  sender.postMessage({ type: 'stop' });
  const w = sender;
  sender = null;
  setTimeout(() => w.terminate(), 2000).unref();
}

function startVm() {
  // the Mac keeps its index for ⌘K's session search only: no units, no vector model, no live sources
  deps.sessions.setMode({ ask: false });
  deps.digests.stop();
  if (!client) {
    client = new Client({ config, refresh: fetchConfig, onState: announce });
  }
  client.config().then(() => {
    if (on !== 'vm') return;
    startSender();
    client.probe().catch(() => {});
    stateSoon();
  }, (e) => console.warn(`[flow] Ask on the VM: ${e.message}`));
  clearInterval(scrollTimer);
  scrollTimer = setInterval(() => pushLive({ scroll: true }).catch(() => {}), SCROLL_EVERY);
  scrollTimer.unref();
  clearInterval(filesTimer);
  filesTimer = setInterval(() => pushLive({ files: true }).catch(() => {}), FILES_EVERY);
  filesTimer.unref();
}

function stopVm(toMac) {
  clearInterval(scrollTimer);
  clearInterval(filesTimer);
  scrollTimer = null;
  filesTimer = null;
  for (const r of runs.values()) r.ctl.abort();
  runs.clear();
  stopSender();
  if (client) {
    client.close();
    client = null;
  }
  if (toMac) {
    deps.sessions.setMode({});
    orig['start@d']().catch((e) => console.error(`[flow] could not start the conversation records: ${e.message}`));
  }
}

/* d: { sessions, rank, answer, digests, pageText, store, pty, handle, send, userData }. */
function install(d) {
  deps = d;
  on = readSetting();
  patch();
  const save = d.store.save.bind(d.store);
  d.store.save = (...a) => {
    const r = save(...a);
    stateSoon();
    return r;
  };
  d.handle('ask:mode', () => modeInfo());
  d.handle('ask:setMode', (_e, next) => setMode(next));
  if (on === 'vm') startVm();
}

/* { on, vm: { reachable, error, rttMs }, sender: its progress } */
async function status() {
  const s = sender ? await new Promise((resolve) => {
    const id = ++senderSeq;
    senderWait.set(id, resolve);
    sender.postMessage({ type: 'status', id });
    setTimeout(() => {
      if (senderWait.delete(id)) resolve(null);
    }, 2000).unref();
  }) : null;
  return { ...modeInfo(), sender: s };
}

function stop() {
  stopVm(false);
}

module.exports = { install, status, stop, setMode };
