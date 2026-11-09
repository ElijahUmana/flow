'use strict';
// The Flow MCP server (SPACE.md section 3): the workspace agent's way to see and change Flow. It listens on a Unix
// socket in Flow's main process; a Claude reaches it through bin/flow-mcp (src/space/bridge.js), a stdio bridge started
// from the MCP config configFor() writes, which says which workspace (and sub-workspace) the agent is for. MCP's
// JSON-RPC is spoken here by hand, one message per line, so Flow ships no new dependency. Every change goes to the
// main window's flowCtl (src/space/ctl.js), which applies it through the board's own code paths as one undo step.

const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const turns = require('./turns');

const PROTOCOLS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const SOCKET_MAX = 103;          // bytes of a Unix socket path (macOS's sun_path is 104 with its NUL)
const SAID_MAX = 20, SAID_MS = 30 * 60000;
const SCREEN_LINES = 40, TURNS = 6, PAGE_CHARS = 6000;

const cfg = { dir: '', socket: '', server: null, call: null, claudeDir: () => path.join(os.homedir(), '.claude'), pty: null,
  pageText: null, appPath: '', version: '0' };
let agents = {};                 // token -> { ws, zone, at }
const said = new Map();          // scope key -> [{ at, text }]: what the owner typed to that agent (the bar)
const conns = new Set();

const scopeKey = (s) => `${s.ws}\u0000${s.zone == null ? '' : s.zone}`;
const ago = (t) => { if (!t) return null; const s = Math.round((Date.now() - t) / 1000); return s < 90 ? `${s}s ago` : s < 5400 ? `${Math.round(s / 60)}m ago` : s < 129600 ? `${Math.round(s / 3600)}h ago` : `${Math.round(s / 86400)}d ago`; };
const iso = (t) => (t ? new Date(t).toISOString() : null);

// ---------- where it lives ----------

/* The socket lives outside Flow's data folder, whose install-time copy is compared file by file (install-on-quit.sh), in
   a private folder named after that data folder, so it is the same path every time this Flow starts. */
function socketPath(dir) {
  if (process.env.FLOW_SPACE_SOCKET) return path.resolve(process.env.FLOW_SPACE_SOCKET);
  const base = process.env.XDG_RUNTIME_DIR || os.tmpdir();
  const own = path.join(base, `flow-space-${crypto.createHash('sha256').update(path.resolve(dir)).digest('hex').slice(0, 12)}`);
  fs.mkdirSync(own, { recursive: true, mode: 0o700 });
  const st = fs.lstatSync(own);
  if (!st.isDirectory() || (typeof process.getuid === 'function' && st.uid !== process.getuid())) throw new Error(`${own} is not a folder of this user's`);
  fs.chmodSync(own, 0o700);
  const p = path.join(own, 'mcp.sock');
  if (Buffer.byteLength(p) > SOCKET_MAX) throw new Error(`${p} is too long for a socket address`);
  return p;
}

function loadAgents() {
  try {
    const o = JSON.parse(fs.readFileSync(path.join(cfg.dir, 'agents.json'), 'utf8'));
    agents = o && typeof o.agents === 'object' && o.agents ? o.agents : {};
  } catch (e) {
    if (e.code !== 'ENOENT' && !(e instanceof SyntaxError)) throw e;
    if (e instanceof SyntaxError) console.error(`[flow] ${path.join(cfg.dir, 'agents.json')} is not JSON; the workspace agents get new configs`);
    agents = {};
  }
}
function saveAgents() {
  const file = path.join(cfg.dir, 'agents.json'), tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ agents }, null, 1), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

/* The MCP config a workspace agent's Claude starts with (--mcp-config <file>): one token per workspace and
   sub-workspace, kept across Flow's restarts, so an agent that outlives Flow keeps working once Flow is back.
   scope: { ws, zone } (zone null for the workspace's own agent). -> { file, args, token, socket, server } */
function configFor(scope) {
  if (!cfg.dir) throw new Error('the Flow MCP server has not started');
  if (!scope || typeof scope.ws !== 'string' || !scope.ws) throw new Error('configFor needs { ws }');
  const want = { ws: scope.ws, zone: scope.zone == null || scope.zone === '' ? null : String(scope.zone) };
  let token = Object.keys(agents).find((t) => scopeKey(agents[t]) === scopeKey(want));
  if (!token) {
    token = crypto.randomBytes(24).toString('hex');
    agents[token] = { ...want, at: Date.now() };
    saveAgents();
  }
  const bridge = path.join(cfg.appPath, 'bin', 'flow-mcp');
  const doc = { mcpServers: { flow: { type: 'stdio', command: bridge, args: [], env: { FLOW_SPACE_SOCKET: cfg.socket, FLOW_SPACE_TOKEN: token } } } };
  const file = path.join(cfg.dir, 'agents', `${token.slice(0, 16)}.json`);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const text = JSON.stringify(doc, null, 1);
  let same = false;
  try { same = fs.readFileSync(file, 'utf8') === text; } catch (e) { if (e.code !== 'ENOENT') throw e; }
  if (!same) fs.writeFileSync(file, text, { mode: 0o600 });
  return { file, args: ['--mcp-config', file, '--allowedTools', 'mcp__flow'], token, socket: cfg.socket, server: 'flow' };
}

/* What the owner typed to an agent (the Workspace Bar sends each request here before the agent gets it). */
function noteSaid(scope, text) {
  const key = scopeKey({ ws: String(scope && scope.ws), zone: scope && scope.zone != null && scope.zone !== '' ? String(scope.zone) : null });
  const list = said.get(key) || [];
  list.push({ at: Date.now(), text: String(text || '').slice(0, 20000) });
  if (list.length > SAID_MAX) list.splice(0, list.length - SAID_MAX);
  said.set(key, list);
}

// ---------- the owner's words, for what only he may ask for ----------

const norm = (s) => String(s || '').toLowerCase().replace(/[\u2018\u2019]/g, "'").replace(/[\u201c\u201d]/g, '"').replace(/\s+/g, ' ').trim();
/* Whether `quote` (the owner's words the agent says asked for this) is part of one thing the owner said to this agent
   in the last 30 minutes: typed in the bar, or a prompt in the agent's own conversation (its raw terminal). */
async function ownerAsked(conn, quote) {
  const q = norm(quote).replace(/^["'\s]+|["'.!?\s]+$/g, '');
  if (q.split(' ').filter(Boolean).length < 2) return { ok: false, why: 'ownerSaid must quote the owner\'s own words asking for it (two words or more)' };
  const since = Date.now() - SAID_MS;
  const heard = (said.get(scopeKey(conn.scope)) || []).filter((x) => x.at >= since);
  const sessions = new Set();
  const own = await agentSession(conn).catch(() => null);
  if (own) sessions.add(own);
  for (const sid of sessions) {
    for (const t of turns.ownerSaid(cfg.claudeDir(), sid, since)) heard.push(t);
  }
  if (heard.some((x) => norm(x.text).includes(q))) return { ok: true };
  return { ok: false, why: heard.length ? 'the owner did not say those words to this agent in the last 30 minutes; ask him to say it'
    : 'nothing the owner said to this agent in the last 30 minutes was found; ask him to say it' };
}
/* The agent's own conversation: the one Flow records for it (a-agent's ws.agent / zone.agent), else its Claude's
   registry entry (the bridge's parent process). */
async function agentSession(conn) {
  const st = await cfg.call('state', { ws: conn.scope.ws });
  const ws = st && st.ws;
  if (ws && ws.agentSession && conn.scope.zone == null) return ws.agentSession;
  if (ws && conn.scope.zone != null) {
    const sp = (ws.spaces || []).find((s) => s.id === conn.scope.zone);
    if (sp && sp.agentSession) return sp.agentSession;
  }
  const dir = conn.hello.claudeDir || cfg.claudeDir();
  if (Number.isInteger(conn.hello.ppid)) {
    try {
      const o = JSON.parse(fs.readFileSync(path.join(dir, 'sessions', `${conn.hello.ppid}.json`), 'utf8'));
      if (o && typeof o.sessionId === 'string') return o.sessionId;
    } catch (e) {
      if (e.code !== 'ENOENT' && !(e instanceof SyntaxError)) throw e;
    }
  }
  return null;
}

// ---------- reading the workspace ----------

async function pool(items, n, fn) {
  const out = new Array(items.length);
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) { const k = i++; out[k] = await fn(items[k], k); }
  }));
  return out;
}

/* A terminal's Claude: working, waiting for the owner, idle, hibernated, or not running, and since when. */
async function claudeState(w, lines) {
  const out = {};
  if (w.hibernated) Object.assign(out, { state: 'hibernated', since: w.hibernatedAt });
  else if (!w.open) out.state = 'closed';
  else {
    const s = await cfg.pty.screen(w.id, { host: w.host, attach: w.attach, lines: lines || 1 });
    out.state = s.ok ? s.state : 'not running';
    if (!s.ok) out.why = s.error;
    if (lines && s.ok) out.screen = s.text;
  }
  if (w.cmd === 'claude' && w.sessionId && !w.host) {
    // working: since the prompt it works on (read from the transcript's tail); otherwise since it last wrote (a stat)
    out.lastWriteAt = turns.lastWrite(cfg.claudeDir(), w.sessionId) || null;
    if (out.state === 'working') out.lastPromptAt = turns.recent(cfg.claudeDir(), w.sessionId, 1).lastPromptAt || null;
    if (!out.since) out.since = out.state === 'working' ? out.lastPromptAt : out.lastWriteAt;
  }
  if (w.cmd === 'shell' && out.state === 'idle') out.state = 'other';
  return out;
}

const brief = (w) => {
  const b = { id: w.id, kind: w.kind, title: w.title };
  if (w.px) Object.assign(b, { x: w.px.x, y: w.px.y, w: w.px.w, h: w.px.h });
  if (w.space) b.space = w.spaceName;
  for (const k of ['pin', 'front', 'max', 'agent', 'underFloor']) if (w[k]) b[k] = true;
  if (w.group) b.group = w.group;
  if (w.usedAt) b.used = ago(w.usedAt);
  if (w.url) b.url = w.url;
  if (w.kind === 'note') b.note = (w.noteText || '').split('\n').find((l) => l.trim()) || '';
  if (w.teammate) b.teammate = w.teammate;
  if (w.host) b.host = w.host;
  if (w.liveElsewhere) b.liveElsewhere = true;
  return b;
};

async function workspaceTool(conn, a) {
  const zone = conn.scope.zone != null ? conn.scope.zone : a.zone;
  const st = await cfg.call('state', { ws: conn.scope.ws, zone: zone == null ? undefined : zone });
  const terms = st.windows.filter((w) => w.kind === 'agent' || w.kind === 'shell' || w.kind === 'team');
  const states = await pool(terms, 8, (w) => claudeState(w, 0).catch((e) => ({ state: 'unknown', why: e.message })));
  const sMap = new Map(terms.map((w, i) => [w.id, states[i]]));
  const windows = st.windows.map((w) => {
    const b = brief(w), s = sMap.get(w.id);
    if (s) {
      b.state = s.state;
      if (s.since) b.since = `${iso(s.since)} (${ago(s.since)})`;
      if (s.why) b.why = s.why;
      if (w.sessionId) b.sessionId = w.sessionId;
    }
    return b;
  });
  const closed = st.closed.map((w) => ({ id: w.id, kind: w.kind, title: w.title, ...(w.sessionId ? { sessionId: w.sessionId } : {}), ...(w.hibernated ? { hibernated: true } : {}) }));
  return {
    now: iso(Date.now()),
    workspace: { id: st.ws.id, name: st.ws.name, folder: st.ws.folder, onScreen: st.ws.onScreen, spaceOnScreen: spaceLabel(st, st.ws.space),
      spaces: st.ws.spaces.map((s) => ({ id: s.id, name: s.name, windows: s.windows, ...(s.parent ? { parent: s.parent } : {}) })) },
    scope: conn.scope.zone != null ? `sub-workspace ${spaceLabel(st, conn.scope.zone)} only` : zone != null ? `sub-workspace ${spaceLabel(st, zone)}` : 'the whole workspace',
    view: { x: px(st.view.x, st.view.vw), y: px(st.view.y, st.view.vh), w: px(st.view.w, st.view.vw), h: px(st.view.h, st.view.vh), zoom: st.view.zoom, screen: { w: st.view.vw, h: st.view.vh }, space: spaceLabel(st, st.view.space) },
    units: 'px at 100% zoom, in the coordinates of each window\'s own space',
    windows, closed, groups: st.groups,
    // notes and saved pages of the workspace, open or not: newest made first, with when the owner last used each
    notes: st.notes.map((x) => ({ id: x.id, kind: x.kind, title: x.title, ...(x.url ? { url: x.url } : {}), firstLine: (x.text.split('\n').find((l) => l.trim()) || '').slice(0, 160),
      chars: x.text.length, ...(x.usedAt ? { used: `${iso(x.usedAt)} (${ago(x.usedAt)})` } : {}), ...(x.window ? { window: x.window } : {}) })),
    ownerUsed: st.recent.slice(0, 12).map((e) => { const w = st.windows.find((x) => x.id === e.id) || st.closed.find((x) => x.id === e.id); return { id: e.id, title: w ? w.title : e.id, at: iso(e.at), ago: ago(e.at), how: e.how }; }),
  };
}
const px = (p, size) => Math.round((p / 100) * size);
const spaceLabel = (st, id) => { const s = st.ws.spaces.find((x) => x.id === (id || null)); return s ? s.name : 'main'; };

async function windowTool(conn, a) {
  if (!a.id && !a.noteId) throw new ToolError('window needs an id or a noteId (see the workspace tool)');
  const st = await cfg.call('state', { ws: conn.scope.ws, zone: conn.scope.zone == null ? undefined : conn.scope.zone });
  if (!a.id) {
    const x = st.notes.find((y) => y.id === a.noteId);
    if (!x) throw new ToolError(`no note ${a.noteId} in this workspace`);
    return { noteId: x.id, kind: x.kind, title: x.title, ...(x.url ? { url: x.url } : {}), text: x.text, window: x.window, ...(x.usedAt ? { used: `${iso(x.usedAt)} (${ago(x.usedAt)})` } : {}) };
  }
  const w = st.windows.find((x) => x.id === a.id) || st.closed.find((x) => x.id === a.id);
  if (!w) throw new ToolError(`no window ${a.id} in ${conn.scope.zone != null ? 'this sub-workspace' : 'this workspace'}`);
  const out = { ...brief(w), open: w.open, link: w.link };
  if (w.kind === 'agent' || w.kind === 'shell' || w.kind === 'team') {
    Object.assign(out, { cwd: w.cwd, cmd: w.cmd, sessionId: w.sessionId, forkFrom: w.forkFrom, terminal: w.terminal });
    const s = await claudeState(w, Math.min(400, Math.max(0, Number(a.lines) || SCREEN_LINES)));
    out.state = s.state;
    if (s.since) out.since = `${iso(s.since)} (${ago(s.since)})`;
    if (s.why) out.why = s.why;
    if (s.screen != null) out.screen = s.screen;
    const n = Math.min(40, Math.max(0, a.turns == null ? TURNS : Number(a.turns) || 0));
    if (w.sessionId && n) {
      if (w.host) out.turns = `its conversation lives on ${w.host}; its screen above is what it shows`;
      else {
        const r = turns.recent(cfg.claudeDir(), w.sessionId, n);
        out.turns = r.turns.map((t) => ({ role: t.role, at: iso(t.at), ago: ago(t.at), uuid: t.uuid, sessionId: w.sessionId, text: t.text, ...(t.tools && t.tools.length ? { tools: t.tools } : {}), where: t.where }));
        if (!r.file) out.turns = 'no transcript yet: nothing has been said in this conversation';
      }
    }
  }
  if (w.kind === 'page' || w.kind === 'file') {
    out.tabs = w.tabs;
    const chars = Math.min(40000, Math.max(0, a.chars == null ? PAGE_CHARS : Number(a.chars) || 0));
    if (chars && cfg.pageText) {
      const t = await cfg.pageText(w.guests || [], w.url, chars).catch((e) => ({ error: e.message }));
      if (t && t.text != null) Object.assign(out, { pageTitle: t.title, text: t.text, ...(t.cut ? { textCut: true } : {}) });
      else out.text = t && t.error ? `could not read the page: ${t.error}` : 'the page is not loaded (its window is not on screen or not opened yet)';
    }
  }
  if (w.kind === 'note') Object.assign(out, { noteTitle: w.noteTitle, text: w.noteText });
  return out;
}

async function rulesTool(conn) {
  const r = await cfg.call('rules', { ws: conn.scope.ws, zone: conn.scope.zone == null ? undefined : conn.scope.zone });
  return r;
}

// ---------- changing it ----------

class ToolError extends Error {}

const ACT_OPS = ['move', 'resize', 'focus', 'open', 'close', 'pin', 'unpin', 'toSpace', 'toWorkspace', 'space', 'show', 'hibernate', 'wake', 'branch'];
async function apply(conn, actions, ownerSaid) {
  for (const x of actions) if (!x || typeof x !== 'object' || !ACT_OPS.includes(x.op) && x.op !== 'arrange' && x.op !== 'type') throw new ToolError(`unknown op ${x && x.op}; ops: ${ACT_OPS.join(', ')}`);
  const gated = actions.filter((x) => x.op === 'type' || x.op === 'hibernate' || (x.op === 'close' && x.unsaved));
  if (gated.length) {
    if (!ownerSaid) throw new ToolError(`${[...new Set(gated.map((x) => (x.op === 'close' ? 'closing a page with unsaved typing' : x.op === 'type' ? 'typing into a terminal' : 'hibernating')))].join(' and ')} needs ownerSaid: the owner's own words asking for it`);
    const ok = await ownerAsked(conn, ownerSaid);
    if (!ok.ok) throw new ToolError(`refused: ${ok.why}`);
  }
  const own = actions.some((x) => x.op === 'type') ? await agentSession(conn).catch(() => null) : null;
  const opts = { scope: conn.scope.zone != null ? { zone: conn.scope.zone } : undefined, agentSession: own || undefined };
  return cfg.call('apply', { ws: conn.scope.ws, actions: actions.map((x) => ({ ...x, unit: 'px' })), opts });
}

// ---------- the tools ----------

const ID = { type: 'string', description: 'a window id from the workspace tool' };
const IDS = { type: 'array', items: { type: 'string' } };
const TOOLS = [
  {
    name: 'workspace',
    title: 'What is in this workspace',
    description: 'Everything in this workspace (or your sub-workspace) now: its notes and saved pages (open or not, newest first, when last used), every window with its id, kind (agent = a Claude Code terminal, shell, team, page, file, note), title, place and size (px at 100% zoom, in its own space), pinned (the owner placed it; automatic help never moves it), group, which is in front, when the owner last used it; for terminals whether its Claude is working, waiting for the owner, idle or hibernated and since when, and its conversation id; for pages the URL; for notes the first line. Also the spaces (main and sub-workspaces), the view on screen (pan, zoom, screen size), Flow groups, closed windows, and what the owner used most recently. Read this first; use the window tool for one window in depth.',
    inputSchema: { type: 'object', properties: { zone: { type: 'string', description: 'only this sub-workspace (id or name); main for the main space' } }, additionalProperties: false },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'window',
    title: 'One window in depth',
    description: 'One window (id) or one note of the workspace (noteId, open or not) in depth: for a terminal the last lines of its screen (what it shows now), its Claude\'s state and since when, and the recent turns of its conversation (the owner\'s prompts and Claude\'s replies with the tools it used, each with uuid, time and a where link); for a page its URL and the text on it; for a note its text. Use it to answer "what was this agent just doing". To point the owner at a turn, link flow://turn/<sessionId>/<uuid>; at a window, flow://window/<id>.',
    inputSchema: { type: 'object', properties: { id: ID, noteId: { type: 'string', description: 'a note or saved page from the workspace tool\'s notes' }, lines: { type: 'integer', description: 'screen lines to read (default 40, at most 400)' }, turns: { type: 'integer', description: 'recent turns (default 6, at most 40)' }, chars: { type: 'integer', description: 'page text characters (default 6000)' } }, additionalProperties: false },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'layout_rules',
    title: 'What good layout means here',
    description: 'The rules the layout engine keeps and you should too: the readable floor of each kind (a terminal at least 80 columns by 24 rows of its own font, a page a readable width), the standard gaps and margins, the view size and zoom, which windows are pinned, which are under their floor now, and the groups. Sizes in px at 100% zoom.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'arrange',
    title: 'Arrange by intent',
    description: 'Arranges a space with Flow\'s layout engine, by style and intent, as one ⌘Z for the owner. Styles (the owner\'s ⌃⌘A picker has the same): focus (the window he is in large in the center, its relatives in a readable column beside it, the rest parked just past the right edge), monitor (every agent terminal in a grid at its smallest readable size, most recently active first), groups (one column per team, project folder or conversation family), side (2 to 4 windows, pick, split the view at full height), desk (by recency: latest in the center, oldest past the view), timeline (left to right by last activity, a row per project), straighten (keeps his arrangement and cleans it, moving each window as little as it can). With no style, or with straighten, these intents (window ids) shape the result: focus (the one the owner works in: kept and at least 1.25x its floor), keep (not moved this time: "keep what I just used here"), big (grown to most of the view), align ([[ids]]: each set in one even row or column, wrapping into rows), group ([[ids]]: each set together as a block), put ({ left|right|top|bottom: [ids] }: "put the pages on the right"), show (brought into view at readable size; the view zooms out no further than readable, the rest goes past the view instead of shrinking). Pinned windows never move unless you name them in an intent (the owner asked). ids: only these windows may move (a selection); pick: the windows side works on. When it answers that Flow has no layout engine, arrange with act (move, resize) yourself, keeping layout_rules. moveBudget: px of total travel allowed for windows the intent does not name. Prefer this to raw coordinates.',
    inputSchema: { type: 'object', properties: {
      zone: { type: 'string', description: 'the space to arrange (id or name); default the space on screen' },
      style: { type: 'string', enum: ['focus', 'monitor', 'groups', 'side', 'desk', 'timeline', 'straighten'] },
      focus: ID, keep: IDS, big: IDS, show: IDS, ids: IDS, pick: IDS,
      align: { type: 'array', items: IDS }, group: { type: 'array', items: IDS },
      put: { type: 'object', properties: { left: IDS, right: IDS, top: IDS, bottom: IDS }, additionalProperties: false },
      moveBudget: { type: 'number' },
    }, additionalProperties: false },
  },
  {
    name: 'act',
    title: 'Do things in this workspace',
    description: 'Does a list of actions on the board as one step: one ⌘Z takes all of it back, and every window it touched glows for a second so the owner sees it. Places and sizes are px at 100% zoom. Nothing makes way for what you move, resize or open: each line says what a window now covers, so place every window yourself or follow with arrange. A later action can name a window an earlier one opened as "$<index>". Ops:\n- move { id, x?, y?, dx?, dy?, beside?: { id, side: right|left|above|below } }\n- resize { id, w?, h?, cols?, rows?, x?, y? } (cols/rows: a terminal sized to show that many; never below 80x24 unless the owner says so)\n- focus { id } (takes the owner there and gives it the keys)\n- show { ids } (the view glides to frame them)\n- open { id } (a window from the closed list, back where it was, or a free spot when that is taken), or { kind: agent|shell|team|note|page, url?, title?, text? (a new note\'s body), noteId? (a note or saved page the workspace already has, from its notes list), sessionId? (resume that conversation; an open window of it comes forward instead), cwd?, zone?, x?, y?, w?, h?, beside?: { id, side } }\n- close { id, unsaved? } (a terminal keeps running in the closed list; a page with unsaved typing only with unsaved: true and ownerSaid)\n- pin { id }, unpin { id }\n- toSpace { id, zone } (zone: sub-workspace id or name, or main), toWorkspace { id, ws }\n- space { name, parent? } (a new sub-workspace; later actions may use its name as zone)\n- hibernate { id }, wake { id } (hibernate needs ownerSaid)\n- branch { id } (a fork of its conversation opens beside it)\nownerSaid: the owner\'s own words asking for what needs them, checked against what he said to you.',
    inputSchema: { type: 'object', properties: {
      actions: { type: 'array', minItems: 1, items: { type: 'object', properties: {
        op: { type: 'string', enum: ACT_OPS }, id: { type: 'string' }, ids: IDS,
        x: { type: 'number' }, y: { type: 'number' }, dx: { type: 'number' }, dy: { type: 'number' }, w: { type: 'number' }, h: { type: 'number' },
        cols: { type: 'integer' }, rows: { type: 'integer' },
        beside: { type: 'object', properties: { id: { type: 'string' }, side: { type: 'string', enum: ['right', 'left', 'above', 'below'] } }, required: ['id', 'side'] },
        kind: { type: 'string', enum: ['agent', 'shell', 'team', 'note', 'page'] }, url: { type: 'string' }, title: { type: 'string' }, text: { type: 'string' },
        sessionId: { type: 'string' }, noteId: { type: 'string' }, cwd: { type: 'string' }, zone: { type: ['string', 'null'] }, ws: { type: 'string' }, name: { type: 'string' }, parent: { type: 'string' },
        unsaved: { type: 'boolean' },
      }, required: ['op'] } },
      ownerSaid: { type: 'string', description: 'the owner\'s words that ask for a gated action, quoted exactly' },
    }, required: ['actions'], additionalProperties: false },
  },
  {
    name: 'type_in_terminal',
    title: 'Type into a terminal',
    description: 'Types text into another window\'s terminal (an agent or a shell), only when the owner asked for exactly that. enter: also press Enter (sends it). ownerSaid must quote the owner\'s own words asking for it; Flow checks them against what he said to you and refuses otherwise. Never into your own conversation.',
    inputSchema: { type: 'object', properties: { id: ID, text: { type: 'string' }, enter: { type: 'boolean' }, ownerSaid: { type: 'string' } }, required: ['id', 'text', 'ownerSaid'], additionalProperties: false },
  },
  {
    name: 'undo',
    title: 'Undo the last change',
    description: 'Takes back the newest change on the board, exactly as the owner\'s ⌘Z would (yours or his).',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
];

const INSTRUCTIONS = 'Flow\'s board for this workspace. Read it with workspace and window; change it with arrange (by intent) and act (exact actions). Each call is one ⌘Z for the owner and glows where it acted. Sizes are px at 100% zoom. Keep every window readable (layout_rules: a terminal at least 80x24 of its font), respect pinned windows, and use the infinite board instead of shrinking: what does not fit goes in clear rows past the view. Type into a terminal, hibernate, or close unsaved work only when the owner asked, quoting his words.';

async function runTool(conn, name, a) {
  switch (name) {
    case 'workspace': return workspaceTool(conn, a);
    case 'window': return windowTool(conn, a);
    case 'layout_rules': return rulesTool(conn);
    case 'arrange': {
      const { zone, style, focus, keep, big, show, ids, pick, align, group, put, moveBudget } = a;
      const x = { op: 'arrange', zone, style, focus, keep, big, show, ids, pick, align, group, put, moveBudget };
      Object.keys(x).forEach((k) => x[k] === undefined && delete x[k]);
      return apply(conn, [x]);
    }
    case 'act':
      if (!Array.isArray(a.actions) || !a.actions.length) throw new ToolError('act needs actions');
      if (a.actions.some((x) => x && x.op === 'type')) throw new ToolError('typing goes through type_in_terminal');
      return apply(conn, a.actions, a.ownerSaid);
    case 'type_in_terminal':
      return apply(conn, [{ op: 'type', id: a.id, text: a.text, enter: !!a.enter }], a.ownerSaid);
    case 'undo': return cfg.call('undo', { ws: conn.scope.ws, zone: conn.scope.zone });
    default: throw new ToolError(`no tool ${name}`);
  }
}

// ---------- MCP over the socket ----------

const reply = (conn, id, result) => send(conn, { jsonrpc: '2.0', id, result });
const fail = (conn, id, code, message) => send(conn, { jsonrpc: '2.0', id, error: { code, message } });
function send(conn, msg) {
  if (!conn.sock.destroyed) conn.sock.write(`${JSON.stringify(msg)}\n`);
}

async function onMessage(conn, m) {
  if (!m || typeof m !== 'object' || m.jsonrpc !== '2.0') { fail(conn, m && m.id != null ? m.id : null, -32600, 'not a JSON-RPC 2.0 message'); return; }
  const has = m.id !== undefined && m.id !== null;
  if (!m.method) return;   // a response to nothing we asked
  if (!has) return;        // notifications: initialized, cancelled, roots changed
  const p = m.params && typeof m.params === 'object' ? m.params : {};
  switch (m.method) {
    case 'initialize': {
      const want = typeof p.protocolVersion === 'string' ? p.protocolVersion : '';
      reply(conn, m.id, { protocolVersion: PROTOCOLS.includes(want) ? want : PROTOCOLS[0], capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'flow', title: 'Flow', version: cfg.version }, instructions: INSTRUCTIONS });
      return;
    }
    case 'ping': reply(conn, m.id, {}); return;
    case 'tools/list': reply(conn, m.id, { tools: TOOLS }); return;
    case 'tools/call': {
      const name = String(p.name || ''), args = p.arguments && typeof p.arguments === 'object' ? p.arguments : {};
      const t0 = Date.now();
      try {
        const out = await runTool(conn, name, args);
        const failed = out && out.ok === false;
        reply(conn, m.id, { content: [{ type: 'text', text: JSON.stringify(out) }], structuredContent: out, ...(failed ? { isError: true } : {}) });
      } catch (e) {
        if (!(e instanceof ToolError)) console.error(`[flow] workspace agent tool ${name} failed after ${Date.now() - t0} ms: ${e.stack || e.message}`);
        const out = { ok: false, error: e.message };
        reply(conn, m.id, { content: [{ type: 'text', text: JSON.stringify(out) }], structuredContent: out, isError: true });
      }
      return;
    }
    case 'resources/list': reply(conn, m.id, { resources: [] }); return;
    case 'prompts/list': reply(conn, m.id, { prompts: [] }); return;
    default: fail(conn, m.id, -32601, `method not found: ${m.method}`);
  }
}

function onLine(conn, line) {
  let m;
  try {
    m = JSON.parse(line);
  } catch (e) {
    if (!(e instanceof SyntaxError)) throw e;
    fail(conn, null, -32700, 'parse error');
    return;
  }
  if (!conn.scope) {
    // the bridge's first line says whose it is
    const a = m && m.flow === 'hello' && typeof m.token === 'string' ? agents[m.token] : null;
    if (!a) {
      send(conn, { flow: 'error', error: 'unknown token: this MCP config is not one Flow made, or its workspace agent was removed' });
      conn.sock.end();
      return;
    }
    conn.scope = { ws: a.ws, zone: a.zone == null ? null : a.zone };
    conn.hello = { pid: Number.isInteger(m.pid) ? m.pid : null, ppid: Number.isInteger(m.ppid) ? m.ppid : null, claudeDir: typeof m.claudeDir === 'string' && m.claudeDir ? m.claudeDir : '' };
    send(conn, { flow: 'ok', scope: conn.scope });
    return;
  }
  onMessage(conn, m).catch((e) => console.error(`[flow] workspace agent message failed: ${e.stack || e.message}`));
}

function onConnection(sock) {
  const conn = { sock, scope: null, hello: null, buf: '' };
  conns.add(conn);
  sock.setEncoding('utf8');
  sock.on('data', (d) => {
    conn.buf += d;
    let i;
    while ((i = conn.buf.indexOf('\n')) >= 0) {
      const line = conn.buf.slice(0, i).trim();
      conn.buf = conn.buf.slice(i + 1);
      if (line) onLine(conn, line);
    }
    if (conn.buf.length > 8 * 1024 * 1024) { console.error('[flow] workspace agent sent a line over 8 MB; closing it'); sock.destroy(); }
  });
  sock.on('error', (e) => { if (e.code !== 'EPIPE' && e.code !== 'ECONNRESET') console.error(`[flow] workspace agent socket: ${e.message}`); });
  sock.on('close', () => conns.delete(conn));
}

/* Starts listening. opts: { dir (Flow's space folder), call(method, args) -> the main window's flowCtl answer,
   claudeDir() -> the Claude config folder Flow's terminals use, pty: { screen, typeInto }, pageText(guestIds, url,
   chars), appPath, version }. Resolves once the socket listens. */
function start(opts) {
  Object.assign(cfg, opts);
  fs.mkdirSync(cfg.dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(cfg.dir, 0o700);
  loadAgents();
  cfg.socket = socketPath(cfg.dir);
  return new Promise((resolve, reject) => {
    const listen = () => {
      const server = net.createServer(onConnection);
      server.once('error', reject);
      const mask = process.umask(0o177);
      server.listen(cfg.socket, () => {
        process.umask(mask);
        fs.chmodSync(cfg.socket, 0o600);
        server.removeListener('error', reject);
        server.on('error', (e) => console.error(`[flow] workspace agent socket: ${e.message}`));
        cfg.server = server;
        resolve({ socket: cfg.socket });
      });
    };
    // a socket file left by a Flow that did not stop cleanly: gone once nothing answers on it
    const probe = net.createConnection(cfg.socket);
    probe.once('connect', () => { probe.destroy(); reject(new Error(`another Flow answers on ${cfg.socket}`)); });
    probe.once('error', (e) => {
      if (e.code === 'ECONNREFUSED' || e.code === 'ENOTSOCK') fs.rmSync(cfg.socket, { force: true });
      else if (e.code !== 'ENOENT') { reject(e); return; }
      listen();
    });
  });
}

function stop() {
  for (const c of conns) c.sock.destroy();
  conns.clear();
  if (cfg.server) {
    cfg.server.close();
    cfg.server = null;
    fs.rmSync(cfg.socket, { force: true });
  }
}

module.exports = { start, stop, configFor, noteSaid, TOOLS, INSTRUCTIONS, _test: { ownerAsked, norm, socketPath } };
