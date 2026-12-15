/* FlowAgents: the workspace agent of each workspace (SPACE.md section 3, SHELL.md section 5). One real Claude Code per
   workspace, in a tmux session of Flow's own like every Flow terminal, started through ~/bin/claude with Flow's MCP
   server and src/space/prompt.md (pty.js adds those flags wherever it starts it). Its record is ws.agent, never a window
   on the board; the right panel (src/shell/right.js) mounts its terminal with termOpts and sends the owner's words with
   ask. app.js counts it with the workspace's terminals, so it hibernates, ends and comes back with them.

   of(ws), ensure(ws), termOpts(ws, own), ask(ws, text) -> { ok, error? }, stop(ws) -> { ok, restored?, error? },
   state(ws) -> { state, since, title },
   onChange(cb(wsId, state)) -> off, wake(ws), end(ws), fresh(ws), go(url) -> { ok, error? }. */
(() => {
'use strict';

const flow = window.flow;
const STATUS_MS = 2000;
const IDLE = '✳';
// Claude Code's title while it works starts with a spinner frame (braille dots, or the ✢ ✶ ✻ ✽ star frames)
const WORKING = /^[\u2800-\u28ff✢✶✻✽·*]/u;
const FLOW_URL = /^flow:\/\/([a-z]+)\/(.*)$/i;

let H = null;                  // app.js hooks
const seen = new Map();        // ws id -> { state, since, title }
const listeners = new Set();
const asking = new Map();      // ws id -> the ask on its way (one at a time per agent)
const lastWords = new Map();   // ws id -> the owner's last words sent to its agent
let timer = 0;

// the workspace object the app lives on, whatever copy of it the caller holds
const live = (ws) => (ws && H ? H.wsById(ws.id) || null : null);
const of = (ws) => { const L = live(ws); return L && L.agent && typeof L.agent === 'object' && L.agent.id ? L.agent : null; };
const spec = (ws) => ({ sessionId: ws.agent.sessionId, ws: ws.id, name: ws.name || ws.id });

function mount(hooks) {
  H = hooks;
  document.addEventListener('visibilitychange', schedule);
  schedule();
}

function ensure(ws) {
  const L = live(ws);
  if (!L) throw new Error(`there is no workspace ${ws && ws.id}`);
  if (of(L)) return L.agent;
  // cwd left out: it starts in the workspace's folder, and then in the folder its conversation ran in (pty.js)
  L.agent = { id: H.newId('a'), type: 'term', cmd: 'claude', title: '', sessionId: H.uuid() };
  H.save();
  return L.agent;
}

function set(wsId, state, title) {
  const was = seen.get(wsId);
  if (was && was.state === state && (title == null || was.title === title)) return;
  const now = { state, since: was && was.state === state ? was.since : Date.now(), title: title == null ? (was ? was.title : '') : title };
  seen.set(wsId, now);
  for (const cb of listeners) {
    try {
      cb(wsId, now);
    } catch (err) {
      console.error('a workspace agent listener failed', err);
    }
  }
}

function fromTitle(wsId, t, running) {
  const L = H.wsById(wsId), a = L && of(L);
  if (!a) return;
  if (a.hibernated) { set(wsId, 'hibernated'); return; }
  if (!running) { set(wsId, 'off', ''); return; }
  const text = String(t || '').trim();
  const name = text.replace(/^\S\s+/, '');
  if (text.startsWith(IDLE)) set(wsId, 'idle', name);
  else if (WORKING.test(text)) set(wsId, 'working', name);
  // any other title (tmux's own, the host name) is before Claude has named its terminal
  else if (!seen.has(wsId) || ['off', 'none', 'hibernated'].includes(seen.get(wsId).state)) set(wsId, 'starting', '');
}

function state(given) {
  const ws = live(given), a = of(ws);
  if (!a) return { state: 'none', since: 0, title: '' };
  if (a.hibernated) return { state: 'hibernated', since: Number(a.hibernated.at) || 0, title: (seen.get(ws.id) || {}).title || '' };
  return seen.get(ws.id) || { state: 'off', since: 0, title: '' };
}

function onChange(cb) {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

/* The titles of every agent from tmux, with or without a terminal client, while Flow is on screen. */
function schedule() {
  clearTimeout(timer);
  if (document.visibilityState === 'hidden') return;
  timer = setTimeout(() => poll().finally(schedule), STATUS_MS);
}
async function poll() {
  const all = H.workspaces().filter((ws) => of(ws));
  if (!all.length) return;
  let got;
  try {
    got = await flow.agent.status(all.map((ws) => ws.agent.id));
  } catch (err) {
    console.error('could not read how the workspace agents are doing', err);
    return;
  }
  for (const ws of all) {
    const r = got[ws.agent.id];
    if (r) fromTitle(ws.id, r.title, r.running);
    restIfIdle(ws);
  }
}

/* An agent idle for the owner's hibernate delay ("Hibernate Away Workspaces") while the panel does not show it
   hibernates, as a window of a workspace away from screen does; ⌘J wakes it. pty.js refuses if it is busy. */
function restIfIdle(ws) {
  const a = of(ws), st = seen.get(ws.id), ms = H.hibernateDelay();
  if (!a || a.hibernated || a.awake || ms == null || !st || st.state !== 'idle' || Date.now() - st.since < ms) return;
  if (H.panelShows(ws)) return;
  H.hibernateWin(ws, a).then((r) => { if (r.ok) set(ws.id, 'hibernated'); });
}

/* Options for FlowTerm.mount(container, opts): the panel's own callbacks in own run after these. */
function termOpts(given, own) {
  const o = own || {};
  const a = ensure(given), ws = live(given), wsId = ws.id;
  const call = (f, ...args) => { if (typeof f === 'function') f(...args); };
  return {
    ...H.termRequest(ws, a),
    asleep: !!a.hibernated,
    panesFrom: 'app',
    onWake: () => wake(H.wsById(wsId)),
    onTitle: (t) => { fromTitle(wsId, t, true); call(o.onTitle, t); },
    onOpened: (r) => { if (r && r.ok) fromTitle(wsId, '', true); call(o.onOpened, r); },
    onExit: (code) => { set(wsId, 'off', ''); call(o.onExit, code); },
    onLink: (url) => { const L = H.wsById(wsId); if (L) go(url, L); call(o.onLink, url); },
    onFocus: () => call(o.onFocus),
    onCannot: (text) => { H.toast(text, 5000); call(o.onCannot, text); },
  };
}

function wake(given) {
  const ws = live(given), a = of(ws);
  if (!a) return Promise.resolve({ ok: false, error: 'this workspace has no agent yet' });
  if (!a.hibernated) return Promise.resolve({ ok: true });
  return H.wakeCall(ws, a).then((r) => {
    if (r.ok) set(ws.id, 'starting', '');
    return r;
  });
}

/* Its Claude running (started, or woken from hibernation) whether or not a terminal shows it. */
async function start(given) {
  const a = ensure(given), ws = live(given);
  // with no terminal client yet it takes tmux's size here; the panel's terminal resizes it when it attaches
  const r = await flow.agent.start(a.id, { cwd: H.expand(a.cwd || ws.folder), sessionId: a.sessionId, space: spec(ws) });
  if (r && r.ok && a.hibernated) {
    delete a.hibernated;
    H.save();
  }
  if (r && r.ok && r.created) set(ws.id, 'starting', '');
  return r || { ok: false, error: 'no answer' };
}

/* The owner's words to the agent (the panel's box): its Claude starts or wakes if it must, then they are typed into its
   input box and sent. One at a time per agent, in order. */
function ask(given, text) {
  const words = String(text == null ? '' : text).trim();
  if (!words) return Promise.resolve({ ok: false, error: 'nothing to ask' });
  const ws = live(given);
  if (!ws) return Promise.resolve({ ok: false, error: 'that workspace is gone' });
  ensure(ws);
  const wsId = ws.id, before = asking.get(wsId) || Promise.resolve();
  const run = async () => {
    const L = H.wsById(wsId);
    if (!L || !of(L)) return { ok: false, error: 'that workspace is gone' };
    // what the owner said to it: Flow's tools check that typing into a terminal was his request (a-mcp, flowCtl.said)
    if (window.flowCtl && typeof window.flowCtl.said === 'function') window.flowCtl.said(wsId, null, words);
    const s = await start(L);
    if (!s.ok) return s;
    const r = await flow.agent.type(L.agent.id, words);
    if (r && r.ok) lastWords.set(wsId, words);
    return r || { ok: false, error: 'no answer' };
  };
  const p = before.then(run, run).catch((err) => ({ ok: false, error: String((err && err.message) || err) }));
  asking.set(wsId, p);
  p.then(() => { if (asking.get(wsId) === p) asking.delete(wsId); });
  return p;
}

/* The panel's stop: Esc to its Claude, which then stands idle with an empty box. An Esc that came before any reply puts
   the owner's last words back in Claude's own box; they are taken out of it and come back as restored (the words as he
   sent them, also when Claude shows them as a paste), for the panel's own box. */
async function stop(given) {
  const ws = live(given), a = of(ws);
  if (!a) return { ok: false, error: 'this workspace has no agent yet' };
  const r = (await flow.agent.stop(a.id)) || { ok: false, error: 'no answer' };
  const last = lastWords.get(ws.id), flat = (t) => String(t).replace(/\s+/g, ' ').trim();
  if (r.restored && last && (flat(r.restored) === flat(last) || /\[Pasted text #\d+/.test(r.restored))) r.restored = last;
  return r;
}

/* Its Claude ends; the conversation stays and the next ask resumes it. */
async function end(given) {
  const ws = live(given), a = of(ws);
  if (!a) return { ok: true };
  await flow.term.kill(a.id);
  set(ws.id, 'off', '');
  return { ok: true };
}

/* A new conversation for this workspace's agent: its Claude ends, its hibernation record goes, a new session id. */
async function fresh(given) {
  const ws = live(given);
  if (!ws) return { ok: false, error: 'that workspace is gone' };
  const a = of(ws);
  if (a) {
    await flow.term.kill(a.id);
    if (a.hibernated) await flow.term.forget(a.id);
  }
  ws.agent = { id: H.newId('a'), type: 'term', cmd: 'claude', title: '', sessionId: H.uuid() };
  H.save();
  seen.delete(ws.id);
  set(ws.id, 'off', '');
  return { ok: true, agent: ws.agent };
}

/* ---------- flow:// links (prompt.md): the place the agent points at ---------- */
/* ASK.md's "where" shapes, for FlowGoTo (s-ui) */
function where(url) {
  const m = FLOW_URL.exec(String(url || ''));
  if (!m) return null;
  const kind = m[1].toLowerCase(), rest = m[2], parts = rest.split('/').map((p) => { try { return decodeURIComponent(p); } catch (e) { return p; } });
  if (kind === 'window' && parts[0]) return { kind: 'window', winId: parts[0] };
  if (kind === 'turn' && parts[0]) return { kind: 'turn', sessionId: parts[0], uuid: parts[1] || null };
  if (kind === 'note' && parts[0]) return { kind: 'note', noteId: parts[0], line: Number(parts[1]) || 0 };
  if (kind === 'page' && parts[0]) return { kind: 'page', winId: parts[0] };
  if (kind === 'workspace' && parts[0]) return { kind: 'window', ws: parts[0] };
  if (kind === 'file' && rest) {
    const hash = rest.lastIndexOf('#'), file = hash >= 0 ? rest.slice(0, hash) : rest, line = hash >= 0 ? Number(rest.slice(hash + 1)) || 0 : 0;
    let p = file;
    try { p = decodeURIComponent(file); } catch (e) { /* the path as written */ }
    return { kind: 'file', path: p.startsWith('/') ? p : '/' + p, line };
  }
  return null;
}

/* Where a window or note is now: { ws, w } of the window that holds it. */
function holder(test) {
  for (const ws of H.workspaces()) {
    const w = ws.windows.find(test);
    if (w) return { ws, w };
  }
  return null;
}

/* Goes to the place a link names: FlowGoTo when this Flow has Ask's navigation, else the window that holds it. http
   links open as a page in the agent's workspace. { ok, error? } */
async function go(url, ws) {
  const u = String(url || '');
  if (/^https?:\/\//i.test(u)) {
    const home = live(ws) || H.current();
    if (home) H.openPage(home, u);
    return { ok: !!home };
  }
  const w = where(u);
  if (!w) return { ok: false, error: `not a link to a place in Flow: ${u.slice(0, 80)}` };
  // a short turn link (the first characters of each id) names the conversation and turn that start that way
  if (w.kind === 'turn' && (w.sessionId.length < 36 || (w.uuid && w.uuid.length < 36))) {
    const full = await flow.agent.turn(w.sessionId, w.uuid || '');
    if (!full) {
      H.toast('that conversation is not on this machine', 5000);
      return { ok: false, error: `no conversation starts with ${w.sessionId}` };
    }
    w.sessionId = full.sessionId;
    w.uuid = full.uuid;
  }
  if (w.kind === 'window' && w.winId && !w.ws) {
    const L = holder((x) => x.id === w.winId);
    if (L) w.ws = L.ws.id;
  }
  if (w.kind === 'page') {
    const L = holder((x) => x.id === w.winId);
    if (L) { w.ws = L.ws.id; const n = L.w.noteId && (L.ws.notes || []).find((x) => x.id === L.w.noteId); if (n && n.url) w.url = n.url; }
  }
  if (window.FlowGoTo && typeof window.FlowGoTo.goTo === 'function') {
    const r = await window.FlowGoTo.goTo(w);
    if (r && r.ok === false) H.toast(r.error || 'could not go there', 5000);
    return r || { ok: true };
  }
  return goHere(w);
}

/* Without Ask's navigation: windows, pages, notes and conversations Flow has open, and workspaces. */
function goHere(w) {
  const found = w.kind === 'window' || w.kind === 'page' ? (w.winId ? holder((x) => x.id === w.winId) : null)
    : w.kind === 'note' ? holder((x) => x.noteId === w.noteId)
      : w.kind === 'turn' ? holder((x) => x.sessionId === w.sessionId) : null;
  if (found) {
    if (window.flowCtl && typeof window.flowCtl.show === 'function') window.flowCtl.show(found.ws.id, [found.w.id]);
    else H.focusWin(found.ws, found.w);
    return { ok: true };
  }
  if (w.kind === 'window' && w.ws && !w.winId) {
    const ws = H.wsById(w.ws);
    if (ws) { H.goWs(ws); return { ok: true }; }
  }
  if (w.kind === 'note' && w.noteId) {
    const ws = H.workspaces().find((x) => (x.notes || []).some((n) => n.id === w.noteId));
    if (ws) { H.goWs(ws); H.openNote(ws, w.noteId); return { ok: true }; }
  }
  const error = w.kind === 'turn' ? 'that conversation is not open in a window' : w.kind === 'file' ? 'this Flow cannot open files from a link' : 'that is no longer in Flow';
  H.toast(error, 5000);
  return { ok: false, error };
}

window.FlowAgents = { mount, of, ensure, termOpts, ask, stop, state, onChange, wake, end, fresh, go, where };
})();
