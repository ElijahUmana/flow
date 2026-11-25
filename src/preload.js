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

  // The workspace agent (src/space): serve(handler(method, args) -> value or promise) answers the MCP server's calls
  // (main window only); config({ ws, zone }) -> { file, args, token, socket } for its Claude; said({ ws, zone }, text)
  // records what the owner asked it; type(id, text, enter, { host, attach, claude }) -> { ok, error? }; states([{ id,
  // host, attach, sessionId }]) -> { id: { state: working|waiting|idle|other|not running, since } }.
  space: {
    serve: (handler) => {
      if (typeof handler !== 'function') throw new TypeError('flow: space.serve needs a function');
      ipcRenderer.on('space:call', (_event, id, method, args) => {
        Promise.resolve().then(() => handler(String(method), args)).then(
          (value) => ipcRenderer.send('space:reply', id, { ok: true, value }),
          (err) => ipcRenderer.send('space:reply', id, { ok: false, error: String((err && err.message) || err) }));
      });
    },
    config: (scope) => ipcRenderer.invoke('space:config', scope && typeof scope === 'object' ? { ws: String(scope.ws), zone: scope.zone == null ? null : String(scope.zone) } : null),
    said: (scope, text) => ipcRenderer.send('space:said', scope && typeof scope === 'object' ? { ws: String(scope.ws), zone: scope.zone == null ? null : String(scope.zone) } : null, String(text)),
    type: (id, text, enter, opts) => ipcRenderer.invoke('space:type', String(id), String(text), !!enter, opts && typeof opts === 'object'
      ? { host: opts.host ? String(opts.host) : '', attach: opts.attach ? String(opts.attach) : '', claude: !!opts.claude } : {}),
    states: (list) => ipcRenderer.invoke('space:states', Array.isArray(list) ? list.map((t) => ({ id: String(t && t.id), host: t && t.host ? String(t.host) : '',
      attach: t && t.attach ? String(t.attach) : '', sessionId: t && t.sessionId ? String(t.sessionId) : '' })) : []),
  },

  // Ask's index (sessions-index.js): query({ text, k, kinds, mode, range, cwd, sessionId, ws, fresh }) -> results best
  // first; passages(ids) -> their text, in that order; onIndexed(cb({ kind, count, sessions? })) -> unsubscribe
  search: {
    query: (opts) => ipcRenderer.invoke('search:query', opts && typeof opts === 'object' ? opts : { text: String(opts == null ? '' : opts) }),
    passages: (ids) => ipcRenderer.invoke('search:passages', Array.isArray(ids) ? ids.map(String) : []),
    embed: (texts) => ipcRenderer.invoke('search:embed', Array.isArray(texts) ? texts.map(String) : []),
    info: () => ipcRenderer.invoke('search:info'),
    conversations: (opts) => ipcRenderer.invoke('search:conversations', opts && typeof opts === 'object' ? opts : {}),
    segments: (id) => ipcRenderer.invoke('search:segments', String(id == null ? '' : id)),
    df: (words) => ipcRenderer.invoke('search:df', Array.isArray(words) ? words.map(String) : []),
    suggest: (words) => ipcRenderer.invoke('search:suggest', Array.isArray(words) ? words.map(String) : []),
    onIndexed: (cb) => listen('search:indexed', cb),
  },

  // Ask's ordered list (src/rank): run(input, onUpdate) -> { id }; onUpdate gets { results, stage, ms } updates in
  // order, the last with final: true (or { error, final: true }). stop(id) ends one; warm() when ⌘K opens.
  rank: {
    run: async (input, onUpdate) => {
      if (typeof onUpdate !== 'function') throw new TypeError('flow: rank.run needs an onUpdate function');
      const early = [];
      let id = null;
      const off = listen('rank:update', (rid, u) => {
        if (id === null) early.push([rid, u]);
        else if (rid === id) deliver(u);
      });
      const deliver = (u) => {
        if (u && u.final) off();
        onUpdate(u);
      };
      const o = input && typeof input === 'object' ? input : {};
      let r;
      try {
        r = await ipcRenderer.invoke('rank:run', { question: String(o.question == null ? '' : o.question), thread: Array.isArray(o.thread) ? o.thread.map((t) => ({ question: String((t && t.question) || '') })) : [] });
      } catch (e) {
        off();
        throw e;
      }
      id = r.id;
      for (const [rid, u] of early) if (rid === id) deliver(u);
      return r;
    },
    stop: (id) => ipcRenderer.invoke('rank:stop', String(id == null ? '' : id)),
    warm: () => ipcRenderer.invoke('rank:warm'),
  },

  // the Ports view: every listening port, leases and waiting sign-ins, from Flow's port manager
  ports: {
    list: () => ipcRenderer.invoke('ports:list'),
  },

  // the workspace agent (src/space/agents.js wraps these): start(id, { cwd, sessionId, space, cols, rows }) starts or
  // wakes its Claude with no terminal client; type(id, text) types the owner's words into its input box and sends them;
  // status(ids) -> { [id]: { running, title } }
  agent: {
    start: (id, opts) => ipcRenderer.invoke('agent:start', String(id), opts && typeof opts === 'object' ? {
      cwd: opts.cwd ? String(opts.cwd) : '', sessionId: String(opts.sessionId || ''), cols: Number(opts.cols) || 0, rows: Number(opts.rows) || 0,
      space: opts.space && typeof opts.space === 'object' ? { sessionId: String(opts.space.sessionId || ''), ws: String(opts.space.ws || ''), name: String(opts.space.name || '') } : null,
    } : null),
    type: (id, text) => ipcRenderer.invoke('agent:type', String(id), String(text)),
    status: (ids) => ipcRenderer.invoke('agent:status', Array.isArray(ids) ? ids.map(String) : []),
    // turn(session, uuid): the full ids a short flow://turn link names (the first characters of each), or null
    turn: (session, uuid) => ipcRenderer.invoke('agent:turn', String(session), String(uuid || '')),
    // stop(id): Esc to its Claude, and its box emptied of words an early Esc put back: { ok, restored?, error? }
    stop: (id) => ipcRenderer.invoke('agent:stop', String(id)),
    // thread(session, count): its last turns for the Workspace Bar, { turns: [{ role, at, textAt, text, uuid }] }
    thread: (session, count) => ipcRenderer.invoke('agent:thread', String(session), Number(count) || 0),
  },

  // Ask's sources (ASK.md "where"): goTo(where, x) takes the owner there in the main window, which comes forward;
  // x: what the source said of itself ({ excerpt, text, title }). onGoTo(cb(where, x)) is the main window's end of it.
  goTo: (where, x) => ipcRenderer.invoke('goto:go', where && typeof where === 'object' ? where : null, x && typeof x === 'object'
    ? { excerpt: String(x.excerpt || ''), text: String(x.text || ''), title: String(x.title || '') } : {}),
  onGoTo: (cb) => listen('goto', cb),

  files: {
    list: (host, dir) => ipcRenderer.invoke('files:list', host ? String(host) : null, String(dir)),
    exist: (paths) => ipcRenderer.invoke('files:exist', Array.isArray(paths) ? paths.map(String) : []),
    open: (host, file, how) => ipcRenderer.invoke('files:open', host ? String(host) : null, String(file), how === 'dropped' ? 'dropped' : null),
    watch: (dirs) => ipcRenderer.send('files:watch', Array.isArray(dirs) ? dirs.map((d) => (d && d.file ? { host: d.host ? String(d.host) : null, file: String(d.file) } : { host: d && d.host ? String(d.host) : null, dir: String(d && d.dir) })) : []),
    reveal: (file) => ipcRenderer.send('files:reveal', String(file)),
    onChanged: (cb) => listen('files:changed', cb),
    copy: (host, p, macDir) => ipcRenderer.invoke('files:copy', String(host), String(p), macDir == null ? null : String(macDir)),
    put: (macFile, host, dir, opts) => ipcRenderer.invoke('files:put', String(macFile), String(host), String(dir), { make: !!(opts && opts.make) }),
    retry: () => ipcRenderer.invoke('files:retry'),
  },

  // Flow Ask's answer box (answer.js): places({ question, thread: [{ question }], results, terms? }) -> Promise of
  // { places: [{ id, kind, title, where, at, score, why?, lines: [{ id, text, where, at, who, hits }], more }], terms,
  // ms }, the places of a ranked list best first, each with the exact lines quoted from it and the matched words' ranges
  answer: {
    places: (req) => ipcRenderer.invoke('answer:places', answerRequest(req)),
  },
