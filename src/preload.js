'use strict';
// window.flow: the only bridge between Flow's renderer and the main process (BRIEF 2.1).

const { contextBridge, ipcRenderer, webUtils } = require('electron');
const os = require('os');

const info = ipcRenderer.sendSync('flow:info');

const pagesOf = (opts) => (opts && Array.isArray(opts.pages) ? opts.pages.map(String) : null);

const flushers = new Set();
ipcRenderer.on('window:flush-pages', (_event, id) => {
  Promise.allSettled([...flushers].map((cb) => Promise.resolve().then(() => cb()))).then((results) => {
    for (const r of results) if (r.status === 'rejected') console.error('flow: saving what this window shows before it closes failed', r.reason);
    ipcRenderer.send('window:pages-flushed', id);
  });
});

function listen(channel, cb) {
  if (typeof cb !== 'function') throw new TypeError(`flow: ${channel} listener must be a function`);
  const fn = (_event, ...args) => cb(...args);
  ipcRenderer.on(channel, fn);
  return () => ipcRenderer.removeListener(channel, fn);
}

function answerRequest(req) {
  const clip = (s, n) => String(s == null ? '' : s).slice(0, n);
  const r = req && typeof req === 'object' ? req : {};
  return {
    question: clip(r.question, 4000),
    thread: (Array.isArray(r.thread) ? r.thread : []).slice(-10).map((t) => ({ question: clip(t && typeof t === 'object' ? t.question : t, 4000) })),
    results: (Array.isArray(r.results) ? r.results : []).slice(0, 100).filter((x) => x && typeof x === 'object' && x.where && typeof x.where === 'object').map((x) => ({
      id: clip(x.id, 300), kind: clip(x.kind, 20), title: clip(x.title, 500), where: JSON.parse(JSON.stringify(x.where)), excerpt: clip(x.excerpt, 4000),
      score: Number(x.score) || 0, at: Number(x.at) || null, ...(x.why ? { why: clip(x.why, 300) } : {}),
      ...(x.image && typeof x.image === 'object' && typeof x.image.src === 'string' ? { image: { src: clip(x.image.src, 400000), width: Number(x.image.width) || 0, height: Number(x.image.height) || 0 } } : {}),
    })),
    terms: (Array.isArray(r.terms) ? r.terms : []).slice(0, 40).map((t) => clip(t, 100)),
    ...(r.windows && typeof r.windows === 'object' ? { windows: Object.fromEntries(Object.entries(r.windows).slice(0, 500)
      .map(([id, w]) => [clip(id, 100), { title: clip(w && w.title, 200), ws: clip(w && w.ws, 200) }])) } : {}),
  };
}

contextBridge.exposeInMainWorld('flow', {
  platform: process.platform,
  homeDir: os.homedir(),
  version: info.version,

  loadState: () => ipcRenderer.invoke('state:load'),
  // pages: the ids of the page windows this window shows (live), whose tabs the store then takes from it alone
  saveState: (obj, opts) => ipcRenderer.send('state:save', obj, pagesOf(opts), opts && opts.base),
  flushState: (obj, opts) => ipcRenderer.invoke('state:flush', obj, pagesOf(opts), opts && opts.base),
  onStateChanged: (cb) => listen('state:changed', cb),

  term: {
    open: (opts) => ipcRenderer.invoke('term:open', opts),
    write: (id, data) => ipcRenderer.send('term:write', id, data),
    resize: (id, cols, rows) => ipcRenderer.send('term:resize', id, cols, rows),
    detach: (id) => ipcRenderer.send('term:detach', id),
    kill: (id, opts) => ipcRenderer.invoke('term:kill', id, opts),
    restoreAttach: (id, opts) => ipcRenderer.invoke('term:restoreAttach', id, opts),
    exists: (id, opts) => ipcRenderer.invoke('term:exists', id, opts),
    list: (expected) => ipcRenderer.invoke('term:list', Array.isArray(expected) ? expected.map((x) => ({ id: String(x && x.id), cwd: String(x && x.cwd) })) : []),
    panes: (id, opts) => ipcRenderer.invoke('term:panes', id, opts),
    // the conversation claude runs in each of these local terminals now (by Flow or typed by hand): { id: sessionId }
    liveSessions: (ids) => ipcRenderer.invoke('term:liveSessions', Array.isArray(ids) ? ids.map(String) : []),
    // the glyph leading the pane titles of each of these local terminals ({ id: glyph }): Claude Code's spinner while it
    // works, ✳ when its turn is over; a terminal with no title glyph or no session is left out (the left sidebar's dots)
    titles: (ids) => ipcRenderer.invoke('term:titles', Array.isArray(ids) ? ids.map(String) : []),
    find: (id, op, opts) => ipcRenderer.invoke('term:find', id, op, opts),
    breakPane: (id, paneId, newId) => ipcRenderer.invoke('term:breakPane', id, paneId, newId),
    joinPane: (srcId, dstId) => ipcRenderer.invoke('term:joinPane', srcId, dstId),
    teammate: (id, paneId, opts) => ipcRenderer.invoke('term:teammate', id, paneId, opts),
    // { command } to type in any terminal to get back into the conversation, or { error } when it has no transcript
    // (nothing to resume yet) or its host can't be reached. opts: the window's { host, cwd }.
    resumeCommand: (sessionId, opts) => ipcRenderer.invoke('term:resumeCommand', String(sessionId == null ? '' : sessionId),
      { host: opts && opts.host ? String(opts.host) : '', cwd: opts && opts.cwd ? String(opts.cwd) : '' }),
    // Whether the window's conversation still runs in its pane: false once the claude Flow started there has exited (its
    // id is then stale for that window), null with no session. opts: the window's { host, attach }.
    holds: (id, sessionId, opts) => ipcRenderer.invoke('term:holds', id, String(sessionId == null ? '' : sessionId), opts),
    // Hibernating (batch 29): hibernate(id) -> { ok, reason?, at?, sessionId? } once the window's Claude and everything it
    // started are gone; wake(id, opts) -> { ok, error? } once its Claude shows its input box with the draft typed back
    // (opts: the window's { sessionId, cwd, forkFrom, cols, rows }, for a window with no record or a fork with no
    // transcript yet); slept(id): the saved { screen, cols, rows, at, draft }, or null; forget(id) drops the record.
    // onSlept(cb(id, at, { screen, cols, rows })) and onWoke(cb(id)) fire in every Flow window.
    hibernate: (id, opts) => ipcRenderer.invoke('term:hibernate', String(id), { byHand: !!(opts && opts.byHand) }),
    wake: (id, opts) => ipcRenderer.invoke('term:wake', String(id), opts && typeof opts === 'object'
      ? { sessionId: opts.sessionId ? String(opts.sessionId) : '', cwd: opts.cwd ? String(opts.cwd) : '', forkFrom: opts.forkFrom ? String(opts.forkFrom) : '',
        cols: Number(opts.cols) || 0, rows: Number(opts.rows) || 0,
        ...(opts.space && typeof opts.space === 'object' ? { space: { sessionId: String(opts.space.sessionId || ''), ws: String(opts.space.ws || ''), name: String(opts.space.name || '') } } : {}) } : null),
    slept: (id) => ipcRenderer.invoke('term:slept', String(id)),
    forget: (id) => ipcRenderer.invoke('term:forget', String(id)),
    onSlept: (cb) => listen('term:slept', cb),
    onWoke: (cb) => listen('term:woke', cb),
    // Live elsewhere: held() -> [{ id, holder, sessionId }], the windows whose conversation another claude holds now;
    // onHeld(cb(id, holder, { sessionId })) fires in every Flow window when that changes (holder { kind: 'flow', id } or
    // { kind: 'outside' }, null once none holds it; sessionId: the conversation the window holds now). branch(id) ->
    // { ok, sessionId } once its claude has branched, { ok, fork: true } when the window is to start its claude as a
    // fork, or { ok: false, reason }.
    held: () => ipcRenderer.invoke('term:held'),
    onHeld: (cb) => listen('term:held', cb),
    branch: (id) => ipcRenderer.invoke('term:branch', String(id)),
    // front(id): the app of the claude outside Flow that holds this window's conversation comes to the front -> { ok, reason? }
    front: (id) => ipcRenderer.invoke('term:front', String(id)),
    onData: (cb) => listen('term:data', cb),
    onExit: (cb) => listen('term:exit', cb),
  },

  sessions: {
    list: () => ipcRenderer.invoke('sessions:list'),
    // a word search only: nothing a window sends here leaves the machine (ASK.md Addendum B)
    search: (query, opts) => ipcRenderer.invoke('sessions:search', String(query == null ? '' : query), opts && typeof opts === 'object' ? { limit: Number(opts.limit) || 0 } : {}),
    running: () => ipcRenderer.invoke('sessions:running'),
    has: (id) => ipcRenderer.invoke('sessions:has', String(id == null ? '' : id)),
  },
