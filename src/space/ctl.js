/* FlowCtl: the workspace agent's hands and eyes in the board (SPACE.md section 3). window.flowCtl reads a workspace as
   the owner sees it and changes it through the same functions the mouse and keys use, so every change goes through
   app.js's board() as one undo step (one ⌘Z), saves, and glows for 1 s where it happened. The Flow MCP server in main
   (src/space/mcp.js) calls it over IPC; the Workspace Bar calls it directly.

   state(wsId?, zoneId?) -> { ws, view, windows, closed, groups, recent }: zoneId '' is the main space, a zone id that
     sub-workspace, undefined the whole workspace.
   apply(wsId, actions, opts?) -> Promise { ok, results: [{ ok, op, id, line, touched, error }], summary, lines,
     touched, step }. Each action is { op, ... }; `id` names a window of the workspace, or "$n" the window made by
     action n of the same call. Sizes and places are in % of the view at 100% (app.js's units) unless the action says
     unit: 'px' (px at 100%). Board ops run in order as one board step; hibernate, wake and type run after it.
     move      { id, x?, y?, dx?, dy?, beside?: { id, side: 'right'|'left'|'above'|'below' } }
     resize    { id, w?, h?, cols?, rows?, x?, y? }            cols/rows: a terminal sized to show that many
     arrange   { zone?, ids?, style? (focus|monitor|groups|side|desk|timeline|straighten, ARRANGE-FINAL.md), focus?,
                 keep?, big?, align?, group?, put?, show?, pick?, near?, gap?, moveBudget?, states? }
                the engine (window.FlowLayout.solve, a-engine's intents); ids: only these windows may move. A window the
                request names (focus, big, align, group, put, show, pick, near) may move even when pinned: the owner asked
     focus     { id }                                           its workspace and space, in view, in front, the keys
     open      { id } a closed window back where it was (a free spot when that is taken), or
               { kind: 'agent'|'shell'|'team'|'note'|'page', url?, title?, text?, sessionId?, noteId?, cwd?, zone?, x?,
                 y?, w?, h?, beside?: { id, side } }            sessionId: that conversation (an open window of it
                                                                 comes forward instead); noteId: a note or saved page
                                                                 of the workspace, as its sidebar row opens it
     close     { id, unsaved? }                                 a terminal keeps running (the red light); a page with
                                                                 unsaved typing only with unsaved: true
     pin, unpin { id }
     toSpace   { id, zone }                                     zone: a sub-workspace id or name, null the main space
     toWorkspace { id, ws }                                     ws: id or name
     space     { name, parent? }                                a new sub-workspace; later actions may use its name
     show      { ids }                                          the view glides to frame these windows
     hibernate, wake { id }
     branch    { id }                                           a fork of its conversation opens beside it
     type      { id, text, enter? }                             only through the MCP server's owner check
     undo      {}                                               the newest board step goes back, as ⌘Z
   opts: { scope: { zone } (an agent of one sub-workspace), agentSession (its own conversation: never typed into),
     trace: false (no glow), keepKeys: false (the keys follow the actions instead of staying where the owner was) } */
(() => {
'use strict';

const TRACE_MS = 1000;
const RECENT_MAX = 200;
// px at 100% under which a window cannot be read (a-arrange's floors; a terminal's comes from its real cell size)
const FLOOR = { term: [576, 470], page: [720, 420], note: [320, 240] };
const COLS = 80, ROWS = 24;

let H = null;
// a board step's id, for the panel's undo on an action row; kept on the step, so its copy that undo and redo make keeps it
let stepN = 0;
const stepId = (rec) => { if (!rec) return null; if (!rec.ctlId) rec.ctlId = `step-${Date.now().toString(36)}-${++stepN}`; return rec.ctlId; };
const recent = [];          // { id, ws, at, how }: the owner's own use of windows, newest last
let acting = 0;             // apply() runs: focus moves then are not the owner's

const round = (v) => Math.round(v * 100) / 100;
const px = (pct, size) => Math.round((pct / 100) * size);
const pct = (v, size) => (v / size) * 100;

function kindOf(ws, w) {
  if (w.type === 'team') return 'team';
  if (w.type === 'term') return w.cmd === 'shell' ? 'shell' : 'agent';
  if (w.type === 'page') {
    const n = H.noteById(ws, w.noteId), t = Array.isArray(w.tabs) ? w.tabs[w.tab || 0] : null;
    const url = (t && t.url) || (n && n.url) || '';
    return /^flow-file:/i.test(url) ? 'file' : 'page';
  }
  return 'note';
}
const isTermKind = (k) => k === 'agent' || k === 'shell' || k === 'team';
function urlOf(ws, w) {
  const r = H.WIN.get(w.id), live = r && r.page ? r.page.getURL() : '';
  const t = Array.isArray(w.tabs) ? w.tabs[w.tab || 0] : null, n = H.noteById(ws, w.noteId);
  return live || (t && t.url) || (n && n.url) || '';
}
/* ---------- spaces inside a workspace ----------
   Today's sub-workspaces (ws.zones, w.zone) are spaces of one workspace. SHELL.md's tree (h-tree) turns each into a child
   workspace of its own: in that build app.js has no curSpace, a workspace has only its main space, an agent's scope is
   a node id, `space` makes a child workspace (H.addChild) and windows go there with toWorkspace. Every zone-shaped read
   is here, so the two builds differ only here. */
const zoned = () => typeof H.curSpace === 'function';
const curSpace = (ws) => (zoned() ? H.curSpace(ws) : null);
const spaceOf = (w) => (zoned() ? w.zone || null : null);
const zonesOf = (ws) => (zoned() ? ws.zones || [] : []);
const spaceOrder = (ws) => (zoned() ? H.spaceOrder(ws) : [null]);
const zoneById = (ws, id) => (zoned() && id ? H.zoneById(ws, id) : null);
const showSpace = (ws, sid) => { if (zoned() && curSpace(ws) !== sid) H.showSpace(ws, sid); };
const noSpaces = () => refuse('this Flow has no sub-workspaces: each is a workspace of its own (toWorkspace with its id)');
function spaceName(ws, sid) {
  const zn = zoneById(ws, sid);
  return zn ? zn.name : 'main';
}

/* The group a window belongs with for the engine: a Flow group, else its team, else its conversation family (a fork
   and what it was forked from), else its own folder when that is not the workspace's. */
function groupKey(ws, w, famOf) {
  const g = (Array.isArray(ws.groups) ? ws.groups : []).find((x) => x.ids.includes(w.id));
  if (g) return `group:${g.id}`;
  if (w.type === 'team') return `team:${w.id}`;
  if (w.mate && w.mate.lead) return `team:${w.mate.lead}`;
  const fam = w.sessionId && famOf(w.sessionId);
  if (fam) return `conv:${fam}`;
  if (w.cwd && w.cwd !== ws.folder) return `dir:${w.cwd}`;
  return '';
}
/* A conversation's family: the first conversation of a chain of forks that has more than one window in the workspace. */
function families(ws) {
  const all = [...ws.windows, ...ws.closed].filter((w) => w.sessionId);
  const parent = new Map(all.filter((w) => w.forkFrom).map((w) => [w.sessionId, w.forkFrom]));
  const root = (sid) => { let s = sid; for (let i = 0; i < 32 && parent.has(s); i++) s = parent.get(s); return s; };
  const count = new Map();
  all.forEach((w) => count.set(root(w.sessionId), (count.get(root(w.sessionId)) || 0) + 1));
  return (sid) => { const r = root(sid); return count.get(r) > 1 ? r : ''; };
}

/* px at 100% under which this window is not readable: a terminal 80 columns by 24 rows of its own font plus its frame,
   measured on its mounted xterm; else the default for its kind. */
function floorPx(w, kind) {
  const r = H.WIN.get(w.id), t = r && r.term;
  if (t && t.cols > 0 && t.rows > 0 && r.el.isConnected) {
    const scr = r.host && r.host.querySelector('.xterm-screen');
    if (scr && scr.offsetWidth > 0 && scr.offsetHeight > 0) {
      const cw = scr.offsetWidth / t.cols, ch = scr.offsetHeight / t.rows;
      return [Math.ceil(COLS * cw + (r.el.offsetWidth - scr.offsetWidth)), Math.ceil(ROWS * ch + (r.el.offsetHeight - scr.offsetHeight))];
    }
  }
  return FLOOR[isTermKind(kind) ? 'term' : kind === 'note' ? 'note' : 'page'];
}

/* ---------- reading ---------- */
/* Every workspace, those nested in another's children too (SHELL.md's tree), depth first. */
const allWs = () => { const out = []; const walk = (list) => (list || []).forEach((ws) => { out.push(ws); walk(ws.children); }); walk(H.WS); return out; };
const wsOf = (wsId) => (wsId == null ? H.WS[H.cur] : allWs().find((x) => x.id === wsId) || allWs().find((x) => x.name === wsId)) || null;
const zoneIdOf = (ws, z) => {
  if (z == null || z === '' || z === 'main') return null;
  const zn = zonesOf(ws).find((x) => x.id === z || x.name === z);
  return zn ? zn.id : undefined;
};
const inScope = (w, sid) => sid === undefined || spaceOf(w) === sid;
/* The conversations of this workspace's agents (a-agent: ws.agent and zone.agent), never typed into by an agent. */
const agentSessions = (ws) => new Set([ws.agent, ...zonesOf(ws).map((zn) => zn.agent)].filter((a) => a && a.sessionId).map((a) => a.sessionId));
/* The window in front in a workspace (raise() keeps one per workspace), shown in its space. */
const frontOf = (ws) => ws.windows.find((o) => { const r = H.WIN.get(o.id); return r && r.el.classList.contains('front') && r.el.style.display !== 'none'; }) || null;

function describe(ws, w, open, front, famOf) {
  const { vw, vh } = H.size(), kind = kindOf(ws, w), r = H.WIN.get(w.id), g = (r && r.cur) || w;
  const [fw, fh] = floorPx(w, kind), placed = [g.x, g.y, g.w, g.h].every(Number.isFinite);
  const d = {
    id: w.id, kind, title: H.winTitle(ws, w), space: spaceOf(w), spaceName: spaceName(ws, spaceOf(w)), open,
    ...(placed ? { x: round(g.x), y: round(g.y), w: round(g.w), h: round(g.h), px: { x: px(g.x, vw), y: px(g.y, vh), w: px(g.w, vw), h: px(g.h, vh) } } : {}),
    floor: { w: fw, h: fh }, underFloor: placed && (px(g.w, vw) < fw - 1 || px(g.h, vh) < fh - 1),
    pin: !!w.pin, group: groupKey(ws, w, famOf), front: open && front === w, max: !!w.max, z: w.z || 0, agent: !!w.space,
    usedAt: w.usedAt || 0, link: { kind: 'window', ws: ws.id, winId: w.id },
  };
  if (isTermKind(kind)) {
    Object.assign(d, { cmd: w.cmd || 'claude', sessionId: w.sessionId || null, forkFrom: w.forkFrom || null, cwd: w.cwd || ws.folder,
      host: w.host || null, attach: w.attach || null, teammate: w.mate ? { name: w.mate.name || '', team: w.mate.team || '', lead: w.mate.lead || null } : null,
      hibernated: !!w.hibernated, hibernatedAt: w.hibernated && w.hibernated.at ? w.hibernated.at : null, awake: !!w.awake,
      liveElsewhere: H.elsewhere ? !!H.elsewhere(w.id) : false, terminal: r && r.term ? { state: r.term.state, cols: r.term.cols, rows: r.term.rows } : null });
  }
  if (kind === 'page' || kind === 'file') {
    const tabs = Array.isArray(w.tabs) ? w.tabs.map((t) => ({ url: t.url || '', title: t.title || '' })) : [];
    Object.assign(d, { url: urlOf(ws, w), tabs, guests: r && r.page ? r.page.guests() : [] });
  }
  if (kind === 'note') {
    const n = H.noteById(ws, w.noteId);
    Object.assign(d, { noteId: w.noteId, noteTitle: (n && n.title) || '', noteText: (n && n.body) || '' });
  }
  return d;
}

function state(wsId, zoneId) {
  const ws = wsOf(wsId);
  if (!ws) throw new Error(`there is no workspace ${wsId}`);
  const sid = zoneId === undefined ? undefined : zoneIdOf(ws, zoneId);
  if (sid === undefined && zoneId !== undefined) throw new Error(`workspace ${ws.name} has no sub-workspace ${zoneId}`);
  const front = frontOf(ws), famOf = families(ws), { vw, vh } = H.size(), at = curSpace(ws);
  const v = H.nav.visible(ws);
  const order = spaceOrder(ws);
  return {
    ws: { id: ws.id, name: ws.name, folder: ws.folder, host: ws.host || null, onScreen: H.WS[H.cur] === ws, space: at,
      agentSession: (ws.agent && ws.agent.sessionId) || null,
      spaces: order.map((z) => { const zn = z ? zoneById(ws, z) : null; return { id: z, name: zn ? zn.name : 'main', parent: (zn && zn.parent) || null,
        windows: ws.windows.filter((w) => spaceOf(w) === z).length, agentSession: (zn && zn.agent && zn.agent.sessionId) || null }; }) },
    scope: sid === undefined ? null : sid,
    view: { x: round(v.x), y: round(v.y), w: round(v.w), h: round(v.h), zoom: round(v.z), vw: Math.round(vw), vh: Math.round(vh), space: at },
    windows: ws.windows.filter((w) => inScope(w, sid)).map((w) => describe(ws, w, true, front, famOf)),
    closed: ws.closed.filter((w) => inScope(w, sid)).map((w) => describe(ws, w, false, front, famOf)),
    // the workspace's notes and saved pages, open or not, in its own order (a new one first)
    notes: ws.notes.filter((nt) => nt.kind === 'note' || nt.kind === 'page').map((nt, i) => {
      const at = ws.windows.find((w) => w.noteId === nt.id);
      return { id: nt.id, kind: nt.kind, title: nt.title || '', text: nt.body || '', url: nt.url || '', order: i, usedAt: nt.usedAt || 0, window: at ? at.id : null };
    }),
    groups: (Array.isArray(ws.groups) ? ws.groups : []).filter((g) => sid === undefined || (g.zone || null) === sid).map((g) => ({ id: g.id, name: g.name, space: g.zone || null, ids: g.ids.slice() })),
    recent: recent.filter((e) => e.ws === ws.id && (sid === undefined || (() => { const L = H.locateAny(e.id); return L && inScope(L.w, sid); })())).slice(-30).reverse()
      .map((e) => ({ id: e.id, at: e.at, how: e.how })),
  };
}

/* layout.solve's input for one space: its windows with pins, groups, the window in front, recency and floors; states
   (id -> 'working'|'waiting'|'idle'|..., read by main off the terminals) for the styles that order by them (monitor);
   from: the terminal whose link opened a page (its relative in focus). */
function engineInput(wsId, zoneId, states) {
  const ws = wsOf(wsId);
  if (!ws) throw new Error(`there is no workspace ${wsId}`);
  const sid = zoneId === undefined ? curSpace(ws) : zoneIdOf(ws, zoneId);
  if (sid === undefined) throw new Error(`workspace ${ws.name} has no sub-workspace ${zoneId}`);
  const { vw, vh } = H.size(), front = frontOf(ws), famOf = families(ws), v = H.nav.visible(ws, sid === curSpace(ws) ? undefined : sid);
  const windows = ws.windows.filter((w) => spaceOf(w) === sid && !H.nav.away(ws, w)).map((w) => {
    const r = H.WIN.get(w.id), g = (r && r.cur) || w, kind = kindOf(ws, w), [fw, fh] = floorPx(w, kind);
    const opener = w.type === 'page' ? ws.windows.find((o) => o.linkTo === w.id) : null, st = states && states[w.id];
    const fam = w.sessionId ? famOf(w.sessionId) : '';
    return { id: w.id, x: g.x, y: g.y, w: g.w, h: g.h, kind: isTermKind(kind) ? (kind === 'team' ? 'team' : 'term') : kind === 'file' ? 'page' : kind,
      title: H.winTitle(ws, w), pinned: !!w.pin || !!w.space, group: groupKey(ws, w, famOf), focus: front === w, lastUsed: w.usedAt || 0,
      lastActive: Math.max(w.usedAt || 0, (st && st.lastWrite) || 0),
      minW: pct(fw, vw), minH: pct(fh, vh),
      state: w.hibernated ? 'asleep' : st && st.state ? st.state : null, stateSince: w.hibernated ? (w.hibernated.at || 0) : (st && st.since) || 0,
      ...(isTermKind(kind) ? { live: !w.hibernated } : {}),
      rel: { team: w.type === 'team' ? w.id : (w.mate && w.mate.lead) || null, talk: fam || null, folder: isTermKind(kind) ? w.cwd || ws.folder : null,
        from: opener ? opener.id : null, host: w.host || null },
      ...(w.sessionId ? { sessionId: w.sessionId, forkFrom: w.forkFrom || null } : {}) };
  });
  // top: the board's top margin (FlowNav.TOP once the frame exports it, else the engine's own 6.6); dpr: the engine
  // zooms out less far on a 1x screen
  const top = window.FlowNav && Number.isFinite(window.FlowNav.TOP) ? window.FlowNav.TOP : undefined;
  return { ws, sid, windows, view: { x: v.x, y: v.y, w: v.w, h: v.h, zoom: v.z, vw, vh, dpr: window.devicePixelRatio || 1, ...(top !== undefined ? { top } : {}) } };
}

/* ---------- the owner's own use of windows ---------- */
function used(e, how) {
  if (acting || !e.isTrusted) return;
  const el = e.target && e.target.closest ? e.target.closest('.win') : null;
  if (!el) return;
  const L = H.locateAny(el.dataset.id);
  if (!L) return;
  const now = Date.now(), last = recent[recent.length - 1];
  if (last && last.id === L.w.id && now - last.at < 1000) return;
  L.w.usedAt = now;
  // a note keeps when it was last used, so "my last note" still finds it once its window is closed
  if (L.w.noteId) { const nt = H.noteById(L.ws, L.w.noteId); if (nt) nt.usedAt = now; }
  recent.push({ id: L.w.id, ws: L.ws.id, at: now, how });
  if (recent.length > RECENT_MAX) recent.splice(0, recent.length - RECENT_MAX);
}

/* ---------- the trace: what the agent changed glows for TRACE_MS; hover lights what a bar line touched ---------- */
function trace(ids) {
  for (const id of ids) {
    const r = H.WIN.get(id);
    if (!r) continue;
    r.el.classList.remove('traced');
    void r.el.offsetWidth;
    r.el.classList.add('traced');
    clearTimeout(r.traceTimer);
    r.traceTimer = setTimeout(() => r.el.classList.remove('traced'), TRACE_MS + 50);
  }
}
function highlight(ids, on) {
  const want = new Set(on ? ids : []);
  document.querySelectorAll('.win.hilite').forEach((el) => { if (!want.has(el.dataset.id)) el.classList.remove('hilite'); });
  want.forEach((id) => { const r = H.WIN.get(id); if (r) r.el.classList.add('hilite'); });
}
/* Goes to these windows: their workspace and space, the view framed on them (never past 100%), the last in front. */
function show(wsId, ids) {
  const ws = wsOf(wsId);
  if (!ws) return false;
  const list = ids.map((id) => H.findWin(ws, id)).filter(Boolean);
  if (!list.length) return false;
  const sid = spaceOf(list[0]), here = list.filter((w) => spaceOf(w) === sid);
  if (!H.SOLO && H.WS[H.cur] !== ws) H.go(H.WS.indexOf(ws));
  showSpace(ws, sid);
  if (here.length === 1) { H.focusWin(ws, here[0]); return true; }
  const x0 = Math.min(...here.map((w) => w.x)), y0 = Math.min(...here.map((w) => w.y));
  const x1 = Math.max(...here.map((w) => w.x + w.w)), y1 = Math.max(...here.map((w) => w.y + w.h));
  H.nav.frameTo(ws, { x: x0, y: y0, w: x1 - x0, h: y1 - y0 });
  H.bringFront(ws, here[here.length - 1]);
  return true;
}
/* An Ask place (ASK.md where): Ask's own goTo when this build has it, else the window that holds it. */
function goTo(where) {
  if (window.FlowGoTo && typeof window.FlowGoTo.goTo === 'function') return window.FlowGoTo.goTo(where, {});
  if (!where || typeof where !== 'object') return Promise.resolve({ ok: false, error: 'no place given' });
  let L = null;
  if (where.kind === 'window' || where.kind === 'scroll') L = where.winId ? H.locateAny(where.winId) : null;
  else if (where.kind === 'turn') {
    for (const ws of H.WS) { const w = [...ws.windows, ...ws.closed].find((x) => x.sessionId === where.sessionId); if (w) { L = { ws, w }; break; } }
  }
  if (!L) return Promise.resolve({ ok: false, error: 'no window of this flow holds that place' });
  if (L.ws.closed.includes(L.w)) { if (!H.SOLO && H.WS[H.cur] !== L.ws) H.go(H.WS.indexOf(L.ws)); H.reopen(L.ws, L.w.id); return Promise.resolve({ ok: true }); }
  show(L.ws.id, [L.w.id]);
  return Promise.resolve({ ok: true });
}

/* ---------- changing ---------- */
const SIDES = ['right', 'left', 'above', 'below'];
const GAP_PX = 14;
class Refused extends Error {}
const refuse = (msg) => { throw new Refused(msg); };

function apply(wsId, actions, opts = {}) {
  const ws = wsOf(wsId);
  if (!ws) return Promise.resolve({ ok: false, error: `there is no workspace ${wsId}`, results: [], lines: [], touched: [], summary: '', step: false });
  if (!Array.isArray(actions) || !actions.length) return Promise.resolve({ ok: false, error: 'no actions', results: [], lines: [], touched: [], summary: '', step: false });
  const run = () => applyNow(ws, actions, opts);
  // one apply at a time, in the order asked
  const p = queue.then(run, run);
  queue = p.catch(() => {});
  return p;
}
let queue = Promise.resolve();

async function applyNow(ws, actions, opts) {
  const scope = opts.scope && 'zone' in opts.scope ? zoneIdOf(ws, opts.scope.zone) : undefined;
  if (opts.scope && 'zone' in opts.scope && scope === undefined) return done([], false, `workspace ${ws.name} has no sub-workspace ${opts.scope.zone}`);
  const { vw, vh } = H.size();
  const results = actions.map((a, i) => ({ ok: false, op: a && a.op, index: i, id: null, line: '', touched: [], error: '' }));
  const made = new Map();     // action index -> window
  const madeZones = new Map(); // name -> zone id made by this call
  const win = (ref, any) => {
    if (typeof ref === 'string' && /^\$\d+$/.test(ref)) { const w = made.get(Number(ref.slice(1))); if (!w) refuse(`${ref} names no window made earlier in this call`); return w; }
    const w = H.findWin(ws, ref) || (any ? ws.closed.find((x) => x.id === ref) : null);
    if (!w) refuse(`workspace ${ws.name} has no window ${ref}`);
    if (!inScope(w, scope)) refuse(`${ref} is not in this agent's sub-workspace`);
    return w;
  };
  const unit = (a, v, axis) => (v == null ? null : a.unit === 'px' ? pct(Number(v), axis === 'x' ? vw : vh) : Number(v));
  const zoneArg = (z) => {
    if (z == null || z === '' || z === 'main') return null;
    if (!zoned()) noSpaces();
    if (madeZones.has(z)) return madeZones.get(z);
    const id = zoneIdOf(ws, z);
    if (id === undefined) refuse(`workspace ${ws.name} has no sub-workspace ${z}`);
    return id;
  };
  const title = (w) => `"${H.winTitle(ws, w)}"`;

  // 1. checks that need the backend, before anything changes
  const prep = new Map();
  for (const [i, a] of actions.entries()) {
    try {
      if (!a || typeof a !== 'object' || typeof a.op !== 'string') refuse('an action needs an op');
      if (a.op === 'close' && !/^\$/.test(a.id || '')) {
        const w = win(a.id), r = H.WIN.get(w.id);
        if (r && r.page && !a.unsaved && (await r.page.guarded())) refuse(`${title(w)} has typing its site has not saved; closing it needs the owner to say so`);
      } else if (a.op === 'branch') {
        const w = win(a.id);
        if (!H.canFork(w)) refuse(`${title(w)} has no conversation of its own to branch`);
        if (!w.host && !(await window.flow.sessions.has(w.sessionId))) refuse(`${title(w)} has no conversation yet: nothing to branch`);
      } else if (a.op === 'open' && a.sessionId) {
        const list = await window.flow.sessions.list();
        const s = (Array.isArray(list) ? list : []).find((x) => x.id === a.sessionId);
        if (!s) refuse(`there is no conversation ${a.sessionId} on this machine`);
        if (s.resumable === false) refuse(`${s.title || a.sessionId} cannot be resumed: its transcript is gone`);
        prep.set(i, s);
      } else if (a.op === 'type') {
        const w = win(a.id);
        if (!(w.type === 'term' || w.type === 'team')) refuse(`${title(w)} is not a terminal`);
        if (w.space || (w.sessionId && agentSessions(ws).has(w.sessionId)) || (opts.agentSession && w.sessionId === opts.agentSession)) refuse('that is a workspace agent\'s own conversation');
        if (w.hibernated) refuse(`${title(w)} is hibernated; wake it first`);
        if (typeof a.text !== 'string' || !a.text) refuse('type needs text');
      } else if (a.op === 'arrange') {
        if (!engine()) refuse('this Flow has no layout engine yet: arrange with act (move, resize), keeping layout_rules (readable floors, gaps, pins)');
        if (!a.states) prep.set(i, await termStates(ws));
      }
    } catch (e) {
      if (!(e instanceof Refused)) throw e;
      results[i].error = e.message;
    }
  }
  if (results.some((r) => r.error)) return done(results, false);

  // 2. the board's part, one step
  const keys = document.activeElement;
  const top = H.boardTop();
  const later = [];
  acting++;
  try {
    // the agent places every window itself and nothing makes way for a window (arranger.js), so every move of the call is in this one step
    H.board(() => {
      for (const [i, a] of actions.entries()) {
        const res = results[i];
        try {
          const out = boardOp(i, a, res);
          if (out === 'later') later.push(i);
          else res.ok = true;
        } catch (e) {
          if (!(e instanceof Refused)) { console.error(`flowCtl: ${a.op} failed`, e); res.error = `${a.op} failed: ${e.message}`; } else res.error = e.message;
        }
      }
      H.save();
    });
  } finally {
    setTimeout(() => { acting--; }, 300);
  }
  const step = H.boardTop() !== top ? stepId(H.boardTop()) : null;

  // 3. what runs in the terminals, in order
  for (const i of later) {
    const a = actions[i], res = results[i];
    try {
      const w = win(a.id, true);
      if (a.op === 'hibernate') {
        const r = await H.hibernateWin(ws, w, true);
        if (!r.ok) refuse(`did not hibernate ${title(w)}: ${r.reason}`);
        res.line = `hibernated ${title(w)}`;
      } else if (a.op === 'wake') {
        const r = await H.wakeWin(ws, w);
        if (!r.ok) refuse(`did not wake ${title(w)}: ${r.error}`);
        res.line = `woke ${title(w)}`;
      } else if (a.op === 'type') {
        const r = await window.flow.space.type(w.id, a.text, !!a.enter, { host: w.host || '', attach: w.attach || '', claude: w.cmd !== 'shell' });
        if (!r || !r.ok) refuse(`did not type into ${title(w)}: ${(r && r.error) || 'no answer'}`);
        res.line = `typed into ${title(w)}${a.enter ? ' and pressed enter' : ''}`;
      }
      res.id = w.id;
      res.touched = [w.id];
      res.ok = true;
    } catch (e) {
      if (!(e instanceof Refused)) { console.error(`flowCtl: ${a.op} failed`, e); res.error = `${a.op} failed: ${e.message}`; } else res.error = e.message;
    }
  }
  const touched = [...new Set(results.flatMap((r) => r.touched))];
  if (opts.trace !== false) requestAnimationFrame(() => trace(touched));
  // the keys stay with the owner (the bar, a field) unless an action was to go somewhere
  if (opts.keepKeys !== false && keys && keys !== document.body && keys.isConnected && !keys.closest('.win')
    && !actions.some((a) => a && (a.op === 'focus' || a.op === 'show')) && document.activeElement !== keys) keys.focus({ preventScroll: true });
  return done(results, step);

  function boardOp(i, a, res) {
    switch (a.op) {
      case 'move': {
        const w = win(a.id);
        let x = w.x, y = w.y;
        if (a.beside) {
          const o = win(a.beside.id);
          if (!SIDES.includes(a.beside.side)) refuse(`beside.side must be one of ${SIDES.join(', ')}`);
          const gx = pct(GAP_PX, vw), gy = pct(GAP_PX, vh);
          x = a.beside.side === 'right' ? o.x + o.w + gx : a.beside.side === 'left' ? o.x - w.w - gx : o.x;
          y = a.beside.side === 'below' ? o.y + o.h + gy : a.beside.side === 'above' ? o.y - w.h - gy : o.y;
        }
        if (a.x != null) x = unit(a, a.x, 'x');
        if (a.y != null) y = unit(a, a.y, 'y');
        if (a.dx != null) x += unit(a, a.dx, 'x');
        if (a.dy != null) y += unit(a, a.dy, 'y');
        if (![x, y].every(Number.isFinite)) refuse('move needs numbers');
        w.max = null;
        w.x = x;
        w.y = y;
        const r = H.WIN.get(w.id);
        if (r) r.cur = null;
        H.layout(ws);
        H.keepSpaceOrigin(ws, spaceOf(w));
        H.sizeCanvas(ws);
        const over = overlaps(ws, w);
        res.line = `moved ${title(w)}${over.length ? ` (now over ${over.map(title).join(', ')})` : ''}`;
        res.id = w.id;
        res.touched = [w.id];
        return;
      }
      case 'resize': {
        const w = win(a.id);
        let W = a.w != null ? unit(a, a.w, 'x') : w.w, Hh = a.h != null ? unit(a, a.h, 'y') : w.h;
        if (a.cols != null || a.rows != null) {
          if (!(w.type === 'term' || w.type === 'team')) refuse(`${title(w)} is not a terminal`);
          const r = H.WIN.get(w.id), t = r && r.term, scr = r && r.host && r.host.querySelector('.xterm-screen');
          if (!t || !t.cols || !scr) refuse(`${title(w)} has no terminal drawn yet to measure`);
          const cw = scr.offsetWidth / t.cols, ch = scr.offsetHeight / t.rows;
          if (a.cols != null) W = pct(Number(a.cols) * cw + (r.el.offsetWidth - scr.offsetWidth), vw);
          if (a.rows != null) Hh = pct(Number(a.rows) * ch + (r.el.offsetHeight - scr.offsetHeight), vh);
        }
        const x = a.x != null ? unit(a, a.x, 'x') : w.x, y = a.y != null ? unit(a, a.y, 'y') : w.y;
        if (![W, Hh, x, y].every(Number.isFinite) || W <= 0 || Hh <= 0) refuse('resize needs positive sizes');
        // nothing makes way (the agent places every window itself; nav's make-way knows no pins): what it now covers is
        // in its line, for the agent to move or arrange
        H.resizeTo(ws, w, W, Hh, x, y);
        H.keepSpaceOrigin(ws, spaceOf(w));
        H.sizeCanvas(ws);
        H.fitSoon(60);
        const over = overlaps(ws, w);
        res.line = `resized ${title(w)} to ${px(w.w, vw)} x ${px(w.h, vh)} px${over.length ? ` (now over ${over.map(title).join(', ')})` : ''}`;
        res.id = w.id;
        res.touched = [w.id];
        return;
      }
      case 'arrange': return arrange(i, a, res);
      case 'focus': {
        const w = win(a.id);
        if (!H.SOLO && H.WS[H.cur] !== ws) H.go(H.WS.indexOf(ws));
        H.focusWin(ws, w);
        res.line = `went to ${title(w)}`;
        res.id = w.id;
        res.touched = [w.id];
        return;
      }
      case 'open': {
        const w = open(i, a);
        made.set(i, w);
        const over = overlaps(ws, w);
        res.line = `opened ${kindOf(ws, w)} ${title(w)}${over.length ? ` (over ${over.map(title).join(', ')})` : ''}`;
        res.id = w.id;
        res.touched = [w.id];
        return;
      }
      case 'close': {
        const w = win(a.id);
        res.line = `closed ${title(w)}${w.type === 'term' || w.type === 'team' ? ' (it keeps running; reopen from the sidebar)' : ''}`;
        res.id = w.id;
        H.closeWin(ws, w);
        return;
      }
      case 'pin':
      case 'unpin': {
        const w = win(a.id);
        if (a.op === 'pin') w.pin = true;
        else delete w.pin;
        res.line = `${a.op === 'pin' ? 'pinned' : 'unpinned'} ${title(w)}`;
        res.id = w.id;
        res.touched = [w.id];
        return;
      }
      case 'toSpace': {
        if (!zoned()) noSpaces();
        const w = win(a.id), to = zoneArg(a.zone);
        if (scope !== undefined) refuse('an agent of one sub-workspace keeps its windows there');
        H.moveToSpace(ws, w, to);
        res.line = `moved ${title(w)} to ${spaceName(ws, to)}`;
        res.id = w.id;
        res.touched = [w.id];
        return;
      }
      case 'toWorkspace': {
        const w = win(a.id), to = wsOf(a.ws);
        if (!to) refuse(`there is no workspace ${a.ws}`);
        if (to === ws) refuse(`${title(w)} is in ${ws.name} already`);
        H.moveWindow(ws, w, to);
        res.line = `moved ${title(w)} to workspace ${to.name}`;
        res.id = w.id;
        res.touched = [w.id];
        return;
      }
      case 'space': {
        if (H.SOLO) refuse('a pop-out cannot make sub-workspaces');
        if (typeof a.name !== 'string' || !a.name.trim()) refuse('a sub-workspace needs a name');
        if (!zoned()) {
          // the tree: a child workspace of this one, which later actions name by its id or name
          if (typeof H.addChild !== 'function') refuse('this Flow cannot make child workspaces');
          const child = H.addChild(a.parent ? wsOf(a.parent) || ws : ws);
          if (!child) refuse('could not make the child workspace');
          child.name = a.name.trim();
          H.renderSidebar();
          res.line = `made workspace ${child.name} inside ${ws.name}`;
          res.id = child.id;
          return;
        }
        const parent = a.parent == null ? (scope === undefined ? null : scope) : zoneArg(a.parent);
        const zn = H.addZone(ws, parent);
        if (!zn) refuse('could not make the sub-workspace');
        zn.name = a.name.trim();
        madeZones.set(zn.name, zn.id);
        H.renderNav();
        H.renderSidebar();
        res.line = `made sub-workspace ${zn.name}`;
        res.id = zn.id;
        return;
      }
      case 'show': {
        const ids = (Array.isArray(a.ids) ? a.ids : []).map((id) => win(id).id);
        if (!ids.length) refuse('show needs window ids');
        show(ws.id, ids);
        res.line = `showed ${ids.length} window${ids.length > 1 ? 's' : ''}`;
        res.touched = ids;
        return;
      }
      case 'branch': {
        const w = win(a.id), at = ws.windows.indexOf(w);
        const f = H.forkNow(ws, w, at);
        made.set(i, f);
        res.line = `branched ${title(w)} into ${title(f)}`;
        res.id = f.id;
        res.touched = [w.id, f.id];
        return;
      }
      case 'undo': {
        if (!H.boardStep(true, 'agent')) refuse('there is nothing on the board to undo');
        res.line = 'undid the last change';
        return;
      }
      case 'hibernate':
      case 'wake':
      case 'type':
        win(a.id, true);
        return 'later';
      default:
        refuse(`unknown op ${a.op}`);
    }
    return undefined;
  }

  function open(i, a) {
    if (a.id && !/^\$/.test(a.id)) {
      // a closed window of the workspace, back where it was (a free spot when that is taken), as its sidebar row does
      const w = ws.closed.find((x) => x.id === a.id);
      if (!w) refuse(H.findWin(ws, a.id) ? `${a.id} is open already` : `workspace ${ws.name} has no closed window ${a.id}`);
      if (!inScope(w, scope)) refuse(`${a.id} is not in this agent's sub-workspace`);
      H.reopen(ws, w.id);
      return w;
    }
    const kinds = { agent: 'agent', shell: 'shell', team: 'team', note: 'note', page: 'page' };
    const kind = a.noteId ? (H.noteById(ws, a.noteId) || {}).kind || 'note' : kinds[a.kind];
    if (!kind) refuse(`open takes kind agent, shell, team, note or page, not ${a.kind}`);
    const sid = a.zone !== undefined ? zoneArg(a.zone) : scope !== undefined ? scope : curSpace(ws);
    if (scope !== undefined && sid !== scope) refuse('an agent of one sub-workspace opens windows only there');
    const size = { agent: [36, 44], shell: [36, 44], team: [46, 50], note: [34, 46], page: [46, 64] }[kind];
    const W = a.w != null ? unit(a, a.w, 'x') : size[0], Hh = a.h != null ? unit(a, a.h, 'y') : size[1];
    const near = a.beside ? win(a.beside.id) : null, s = a.beside && a.beside.side;
    if (near && !SIDES.includes(s)) refuse(`beside.side must be one of ${SIDES.join(', ')}`);
    let rect = null;
    if (a.x != null && a.y != null) rect = { x: unit(a, a.x, 'x'), y: unit(a, a.y, 'y'), w: W, h: Hh };
    else if (near) {
      const gx = pct(GAP_PX, vw), gy = pct(GAP_PX, vh);
      rect = { x: s === 'right' ? near.x + near.w + gx : s === 'left' ? Math.max(0, near.x - W - gx) : near.x,
        y: s === 'below' ? near.y + near.h + gy : s === 'above' ? Math.max(4.5, near.y - Hh - gy) : near.y, w: W, h: Hh };
    } else if (!near && (a.w != null || a.h != null || sid !== curSpace(ws))) rect = { ...H.freeSpot(ws, W, Hh, sid) };
    if (rect && ![rect.x, rect.y, rect.w, rect.h].every(Number.isFinite)) refuse('open needs numbers for its place and size');
    if (a.noteId) {
      // a note or saved page of this workspace: where it was last, else a free spot, by the sidebar's own path
      if (!H.noteById(ws, a.noteId)) refuse(`workspace ${ws.name} has no note ${a.noteId}`);
      const w = window.FlowNotes.open(ws, a.noteId);
      if (!w) refuse(`could not open note ${a.noteId}`);
      if (rect) { Object.assign(w, rect); w.max = null; const r = H.WIN.get(w.id); if (r) r.cur = null; H.layout(ws); }
      return w;
    }
    if (a.sessionId) {
      const held = [...ws.windows, ...ws.closed].find((x) => x.sessionId === a.sessionId);
      if (held && ws.closed.includes(held)) { H.reopen(ws, held.id); return held; }
      if (held) { H.focusWin(ws, held); return held; }
      const c = prep.get(i), note = window.FlowNotes.take(c.id);
      return H.spawnIn(ws, 'agent', sid, rect, { label: c.title || '', note, noted: !!note, cwd: H.tilde(c.cwd) || ws.folder, sessionId: c.id, resume: true });
    }
    if (kind === 'page' && a.url) {
      const w = H.openPageWin(ws, String(a.url), null, null, rect || undefined);
      if (!w) refuse('could not open the page');
      if (zoned() && sid !== spaceOf(w)) H.moveToSpace(ws, w, sid);
      if (a.title) titleNote(w, a.title);
      return w;
    }
    const w = H.spawnIn(ws, kind, sid, rect, a.cwd && isTermKind(kind) ? { cwd: String(a.cwd) } : {});
    if (!w) refuse(`could not open a ${kind}`);
    if (kind === 'note' && (a.title || a.text)) {
      const n = H.noteById(ws, w.noteId);
      if (n) {
        if (a.title) { n.title = String(a.title); n.titleSet = true; }
        if (a.text) n.body = String(a.text);
        H.fillEditors(ws, w, true);
        H.updateNoteTitle(ws, n);
      }
    } else if (a.title && isTermKind(kind)) {
      w.title = String(a.title);
      H.renderTitle(ws, w);
    } else if (a.title && kind === 'page') titleNote(w, a.title);
    return w;
  }
  function titleNote(w, t) {
    const n = H.noteById(ws, w.noteId);
    if (n) { n.title = String(t); n.titleSet = true; H.updateNoteTitle(ws, n); }
  }

  function arrange(i, a, res) {
    const sid = a.zone !== undefined ? zoneArg(a.zone) : scope !== undefined ? scope : curSpace(ws);
    if (scope !== undefined && sid !== scope) refuse('an agent of one sub-workspace arranges only its own');
    const input = engineInput(ws.id, sid === null ? '' : sid, a.states || prep.get(i));
    const ids = (list) => (Array.isArray(list) ? list.map((id) => win(id).id) : undefined);
    const only = a.ids ? new Set(ids(a.ids)) : null;
    // a window the request names is the owner asking to move it: pinned or not, it may move this time
    const sides = (a.put || a.side) && typeof (a.put || a.side) === 'object' ? a.put || a.side : null;
    const named = new Set([a.focus, a.near, ...(a.big || []), ...(a.show || []), ...(a.align || []).flat(), ...(a.group || []).flat(),
      ...(sides ? Object.values(sides).flat() : [])].filter(Boolean).map((id) => win(id).id));
    const keep = new Set(ids(a.keep) || []);
    const windows = input.windows.map((w) => ({ ...w, pinned: (w.pinned && !named.has(w.id)) || (only ? !only.has(w.id) && !named.has(w.id) : false) || keep.has(w.id) }));
    if (!windows.length) refuse(`${spaceName(ws, sid)} has no windows to arrange`);
    const intent = {};
    if (a.style) intent.style = String(a.style);
    if (only) intent.only = [...only];
    if (a.pick) intent.pick = ids(a.pick);
    if (a.focus) intent.focus = win(a.focus).id;
    if (a.near) intent.near = win(a.near).id;
    if (a.keep) intent.keep = ids(a.keep);
    if (a.big) intent.big = ids(a.big);
    if (a.align) intent.align = a.align.map(ids);
    if (a.group) intent.group = a.group.map(ids);
    if (a.show) intent.show = ids(a.show);
    if (sides) intent.put = Object.fromEntries(Object.entries(sides).filter(([k]) => ['left', 'right', 'top', 'bottom'].includes(k)).map(([k, v]) => [k, ids(v)]));
    if (a.gap) intent.gap = { x: unit(a, a.gap.x, 'x'), y: unit(a, a.gap.y, 'y'), w: unit(a, a.gap.w, 'x'), h: unit(a, a.gap.h, 'y') };
    const before = typeof engine().measure === 'function' ? engine().measure({ windows, view: input.view }) : null;
    const t0 = performance.now();
    const out = engine().solve({ windows, view: input.view, intent, ...(a.moveBudget != null ? { moveBudget: Number(a.moveBudget) } : {}) });
    const ms = performance.now() - t0;
    const changed = [];
    for (const p of out.placements || []) {
      const w = H.findWin(ws, p.id);
      if (!w || ![p.x, p.y, p.w, p.h].every(Number.isFinite)) continue;
      if (Math.abs(w.x - p.x) < 0.01 && Math.abs(w.y - p.y) < 0.01 && Math.abs(w.w - p.w) < 0.01 && Math.abs(w.h - p.h) < 0.01) continue;
      Object.assign(w, { x: p.x, y: p.y, w: p.w, h: p.h });
      w.max = null;
      const r = H.WIN.get(w.id);
      if (r) r.cur = null;
      changed.push(w.id);
    }
    H.layout(ws);
    if (out.view && sid === curSpace(ws) && [out.view.x, out.view.y, out.view.zoom].every(Number.isFinite)) {
      Object.assign(ws, { pan: out.view.x, panY: out.view.y, zoom: out.view.zoom });
      H.sizeCanvas(ws);
      H.edges();
    }
    H.keepSpaceOrigin(ws, sid);
    H.sizeCanvas(ws);
    H.fitSoon();
    const st = out.stats || {};
    res.stats = { ...st, ms: st.ms != null ? st.ms : round(ms), ...(before ? { before } : {}) };
    res.line = changed.length ? `arranged ${spaceName(ws, sid)}: moved ${changed.length} window${changed.length > 1 ? 's' : ''}` +
      `${intent.big ? `, made ${intent.big.map((id) => title(H.findWin(ws, id))).join(', ')} big` : ''}` : `${spaceName(ws, sid)} was already arranged that way${st.why ? ` (${st.why})` : ''}`;
    if (st.underFloor) res.line += ` (${st.underFloor} under the readable size)`;
    res.touched = changed;
  }
}

/* What each open terminal of a workspace is doing, read by main off its screen and its transcript:
   id -> { state: working|waiting|idle|other|not running, since }. */
async function termStates(ws) {
  const list = ws.windows.filter((w) => (w.type === 'term' || w.type === 'team') && !w.hibernated).map((w) => ({ id: w.id, host: w.host || '', attach: w.attach || '',
    sessionId: w.cmd === 'claude' && !w.host ? w.sessionId || '' : '' }));
  if (!list.length || !window.flow.space) return {};
  return window.flow.space.states(list);
}

/* What good layout means in a space, for the agent (the MCP layout_rules tool): the engine's own rules when it has them,
   each window's readable floor, pins, what is under its floor now, the groups and the styles. px at 100%. */
function rules(wsId, zoneId) {
  const ws = wsOf(wsId);
  if (!ws) throw new Error(`there is no workspace ${wsId}`);
  const sid = zoneId === undefined ? curSpace(ws) : zoneIdOf(ws, zoneId);
  const { vw, vh } = H.size(), v = H.nav.visible(ws), L = engine(), famOf = families(ws);
  const here = ws.windows.filter((w) => zoneId === undefined || spaceOf(w) === sid);
  const floors = here.map((w) => { const k = kindOf(ws, w), [fw, fh] = floorPx(w, k); return { id: w.id, kind: k, title: H.winTitle(ws, w), floor: { w: fw, h: fh },
    now: { w: px(w.w, vw), h: px(w.h, vh) }, under: px(w.w, vw) < fw - 1 || px(w.h, vh) < fh - 1 }; });
  return {
    units: 'px at 100% zoom',
    screen: { w: Math.round(vw), h: Math.round(vh) }, zoom: round(v.z),
    floors: { terminal: `${COLS} columns x ${ROWS} rows of its own font (each terminal's own below)`, page: { w: FLOOR.page[0], h: FLOOR.page[1] }, note: { w: FLOOR.note[0], h: FLOOR.note[1] } },
    gaps: { x: px(1.2, vw), y: px(1.8, vh) }, margins: { side: px(1.2, vw), top: px(6.6, vh) },
    engine: L ? (L.RULES || 'loaded') : 'not in this build: arrange with act move and resize',
    styles: L ? STYLES : {},
    pinned: here.filter((w) => w.pin).map((w) => ({ id: w.id, title: H.winTitle(ws, w) })),
    underFloor: floors.filter((f) => f.under),
    windows: floors,
    groups: [...new Set(here.map((w) => groupKey(ws, w, famOf)).filter(Boolean))],
  };
}
// ~/portwork/ARRANGE-FINAL.md: the engine's seven styles, the ones the owner's ⌃⌘A picker offers
const STYLES = {
  focus: 'the window he is in large in the center (about 60% of the view width, full height), its relatives (branches, team, same folder, pages it opened) in a readable column beside it, everything else parked just past the right edge, newest first',
  monitor: 'every agent terminal in a grid, each at the smallest readable size at this zoom, most recently active first; rows continue below the view',
  groups: 'one column per agent team, project folder or conversation family, label on top, windows stacked at full column width, columns by most recent activity',
  side: 'the 2 to 4 chosen windows (ids, else the last used) split the view equally at full height; the rest parked as in focus',
  desk: 'by recency: the most recently used in the center at a comfortable size, older ones around them still readable, the oldest past the view',
  timeline: 'left to right by when each was last active, one row per project',
  straighten: 'keeps the owner\'s arrangement and cleans it: edges on a grid, equal gaps, near-aligned edges aligned, wasted gaps closed, every window at least readable, each moving as little as it can',
};

function overlaps(ws, w) {
  return ws.windows.filter((o) => o !== w && spaceOf(o) === spaceOf(w) && o.x < w.x + w.w && w.x < o.x + o.w && o.y < w.y + w.h && w.y < o.y + o.h);
}
const engine = () => {
  const L = window.FlowLayout;
  return L && typeof L.solve === 'function' ? L : null;
};

/* One line for the whole call: what moved, opened, closed; the bar shows it, then each action's own line. */
function done(results, step, error) {
  const ok = !error && results.every((r) => r.ok);
  const lines = results.filter((r) => r.line).map((r) => r.line);
  const touched = [...new Set(results.flatMap((r) => r.touched || []))];
  const moves = results.filter((r) => r.ok && r.op === 'move').length;
  const parts = [];
  if (moves > 1) parts.push(`moved ${moves} windows`);
  results.filter((r) => r.ok && r.line && !(moves > 1 && r.op === 'move')).forEach((r) => parts.push(r.line.replace(/ \(.*\)$/, '')));
  const errors = results.filter((r) => r.error).map((r) => `${r.op || 'action'} ${r.index}: ${r.error}`);
  return { ok, step, summary: error || (ok ? parts.join(', ') : errors.join('; ')), lines, touched, results, ...(error ? { error } : {}), ...(errors.length ? { errors } : {}) };
}

/* Every change an agent made through main (h-right's panel draws each as a row, with its own undo):
   cb({ ws, zone, at, actions, result }) after each apply, undo and undoStep that came from main's MCP server. */
const appliedTo = new Set();
function applied(ws, zone, actions, result) {
  const e = { ws, zone: zone == null ? null : zone, at: Date.now(), actions, result };
  for (const cb of [...appliedTo]) {
    try { cb(e); } catch (err) { console.error('flowCtl: an onApplied listener failed', err); }
  }
}

/* main's calls over IPC (src/space/mcp.js): one handler, each call answered once */
async function serve(method, args) {
  const a = args || {};
  const zoneOf = () => (a.opts && a.opts.scope ? a.opts.scope.zone : a.zone);
  switch (method) {
    case 'state': return state(a.ws, a.zone);
    case 'apply': {
      const result = await apply(a.ws, a.actions, a.opts || {});
      const ws = wsOf(a.ws);
      applied(ws ? ws.id : a.ws, zoneOf(), a.actions, result);
      return result;
    }
    case 'engineInput': { const x = engineInput(a.ws, a.zone, a.states); return { windows: x.windows, view: x.view }; }
    case 'rules': return rules(a.ws, a.zone);
    case 'undo': {
      const top = stepId(H.boardTop()), ok = undo();
      const undone = ok && !H.boardSteps().some((r) => r.ctlId === top) ? top : null;
      const result = { ok, step: null, undone, newestStep: stepId(H.boardTop()), summary: ok ? 'undid the last change' : 'there was nothing to undo', lines: [], touched: [] };
      applied(a.ws || null, zoneOf(), [{ op: 'undo' }], result);
      return result;
    }
    case 'newestStep': return stepId(H.boardTop());
    case 'undoStep': {
      const ok = undoStep(a.step);
      const result = { ok, step: null, undone: ok ? a.step : null, summary: ok ? 'undid that change' : 'that change can no longer be undone', lines: [], touched: [] };
      applied(a.ws || null, zoneOf(), [{ op: 'undo', step: a.step }], result);
      return result;
    }
    case 'show': return { ok: show(a.ws, a.ids || []) };
    case 'goTo': return goTo(a.where);
    case 'workspaces': return allWs().map((ws) => ({ id: ws.id, name: ws.name, onScreen: H.WS[H.cur] === ws, windows: ws.windows.length }));
    default: throw new Error(`flowCtl has no ${method}`);
  }
}
const undo = () => H.boardStep(true, 'bar');
/* That step back, newest or older: the windows it changed that are still as it left them go back. */
function undoStep(id) {
  const rec = H.boardSteps().find((r) => r.ctlId === id);
  return rec ? H.boardUndo(rec) : false;
}

function mount(hooks) {
  H = hooks;
  window.addEventListener('pointerdown', (e) => used(e, 'click'), true);
  window.addEventListener('keydown', (e) => used(e, 'keys'), true);
  document.addEventListener('focusin', (e) => { if (e.target && e.target.tagName === 'WEBVIEW') used(e, 'page'); }, true);
  if (window.flow && window.flow.space && !H.SOLO) window.flow.space.serve(serve);
  window.flowCtl = {
    state, apply, engineInput, rules, undo, trace, highlight, show, goTo,
    // id -> working|waiting|idle|other for the open terminals of a workspace (main reads their screens)
    states: (wsId) => { const ws = wsOf(wsId); return ws ? termStates(ws) : Promise.resolve({}); },
    recent: (n = 30) => recent.slice(-n).reverse(),
    // the board's newest undo step, as apply's results name it (null with none): the bar's Undo shows while it matches
    newestStep: () => stepId(H.boardTop()),
    // whether that step can still be taken back, and taking it back (any action row, not only the newest)
    canUndo: (id) => H.boardSteps().some((r) => r.ctlId === id),
    undoStep,
    onApplied: (cb) => { if (typeof cb !== 'function') throw new TypeError('flowCtl.onApplied needs a function'); appliedTo.add(cb); return () => appliedTo.delete(cb); },
    said: (wsId, zoneId, text) => window.flow.space.said({ ws: wsId, zone: zoneId == null ? null : zoneId }, String(text)),
  };
  return window.flowCtl;
}

window.FlowCtl = { mount };
})();
