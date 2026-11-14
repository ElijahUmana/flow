(() => {
'use strict';

const flow = window.flow;
const HASH = new URLSearchParams(location.hash.slice(1));
const SOLO = HASH.get('solo');
const HOME = (flow && flow.homeDir) || '';

const esc = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const rectHas = (r, x, y) => x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;
let uid = 0;
const newId = (p) => `${p}-${Date.now().toString(36)}${(uid++).toString(36)}`;
const uuid = () => crypto.randomUUID();
const tilde = (p) => (p && HOME && (p === HOME || p.startsWith(HOME + '/')) ? '~' + p.slice(HOME.length) : p || '');
const expand = (p) => (!p ? HOME : HOME && (p === '~' || p.startsWith('~/')) ? HOME + p.slice(1) : p);
const hostOf = (url) => (url ? String(url).replace(/^[a-z][a-z0-9+.-]*:\/\//i, '').split(/[/?#]/)[0].replace(/^www\./, '') : '');
/* A workspace file's page (files.js) is called by its file name until it says its title. */
const fileName = (url) => { const s = url.slice(url.lastIndexOf('/') + 1); try { return decodeURIComponent(s); } catch (e) { return s; } };
const prettyTitle = (url) => (/^flow-file:/i.test(url) ? fileName(url) : url.replace(/^https?:\/\//, '').replace(/\/$/, '').split('/').slice(0, 2).join('/'));
const isTerm = (w) => w.type === 'term' || w.type === 'team';
const remoteOpts = (w) => (w.host ? { host: w.host, attach: w.attach || undefined } : undefined);

/* ---------- the first run: the five workspaces of the approved mockup, with real terminals and real pages ---------- */
function seed() {
  const local = (cwd) => ({ cmd: 'claude', cwd, sessionId: uuid(), where: 'this Mac' });
  return [
    {
      id: 'flow', name: 'flow', folder: '~/flow',
      bg: 'radial-gradient(1100px 650px at 18% 8%, #2b2444 0%, transparent 62%), radial-gradient(900px 600px at 92% 95%, #3b2236 0%, transparent 60%), #141319',
      notes: [
        { id: 'n-week', kind: 'note', title: 'this week', body: 'project spaces, one swipe between them, organize fast, find any session fast, keep track of my thoughts and of what every agent is doing.' },
        { id: 'p-mck', kind: 'page', title: 'The judgment bottleneck: Balancing AI and human speeds in strategy', titleSet: true, url: 'https://www.mckinsey.com/capabilities/strategy-and-corporate-finance/our-insights/the-judgment-bottleneck-balancing-ai-and-human-speeds-in-strategy', body: 'judgment is the bottleneck now. ai makes the analysis 10 to 20 times faster, but people can\'t judge it any faster, so reviews get slower. three moves: expand the capacity for judgment, build it through practice, protect accountability.' },
        { id: 'n-design', kind: 'note', title: 'design', body: 'one workspace = everything for one goal. everything is a note, even a page.' },
        { id: 'f-read', kind: 'folder', title: 'reading list' },
        { id: 'p-9a', kind: 'page', parent: 'f-read', title: 'Designing Human-AI Collaborative Science: The 9A Framework', titleSet: true, url: 'https://www.alphaxiv.org/abs/2610.22948', body: '' },
        { id: 'p-audit', kind: 'page', parent: 'f-read', title: 'Who Does What in AI Auditing? Designing Human-AI Collaboration for Auditing Generative AI', titleSet: true, url: 'https://www.alphaxiv.org/abs/2609.24986', body: '' },
        { id: 'p-kvtier', kind: 'page', parent: 'f-read', title: 'When the KV Cache Is Slower Than the GPU: Scaling Remote KV Tiers for Context-Parallel Prefill', titleSet: true, url: 'https://www.alphaxiv.org/abs/2610.21500', body: '' },
        { id: 'p-dualpace', kind: 'page', parent: 'f-read', title: 'DualPace: Decoupled Scheduling and Cooperative GPU--CPU Decoding for LLM Serving', titleSet: true, url: 'https://www.alphaxiv.org/abs/2610.33501', body: '' },
      ],
      windows: [
        { id: 'w-team', type: 'team', title: 'team flow', where: 'on the VM', host: 'claude-agents', attach: 'ccm', x: 1.2, y: 6.6, w: 47, h: 47 },
        { id: 'w-design', type: 'term', title: 'design: workspaces', ...local('~/flow'), x: 49.4, y: 58.4, w: 49.4, h: 30, noted: true, front: true,
          note: 'keep my sidebar, rethought. mac-style windows, the plain look. no status bars.' },
        { id: 'w-week', type: 'note', noteId: 'n-week', x: 1.2, y: 55.4, w: 47, h: 33 },
        { id: 'w-mck', type: 'page', noteId: 'p-mck', x: 49.4, y: 6.6, w: 49.4, h: 50 },
      ],
      closed: [],
      children: [
        {
          id: 'z-research', name: 'research', folder: '~/flow',
          bg: 'radial-gradient(1100px 650px at 18% 8%, #2b2444 0%, transparent 62%), radial-gradient(900px 600px at 92% 95%, #3b2236 0%, transparent 60%), #141319',
          notes: [
            { id: 'p-judge', kind: 'page', title: 'Careful Judge: Safe and Efficient Human-AI Collaborative Decision Making', titleSet: true, url: 'https://www.alphaxiv.org/abs/2610.09043', body: 'human judgment in the loop: who decides what, and when.' },
            { id: 'p-kv', kind: 'page', title: 'FlatCake: A Flat KVCache Storage Architecture for LLM Serving', titleSet: true, url: 'https://www.alphaxiv.org/abs/2610.38355', body: 'new serving infrastructure: how they lay out the kv cache.' },
            { id: 'n-read', kind: 'note', title: 'reading notes', body: 'human judgment, decision speed, serving infrastructure. what would change how we build.' },
          ],
          windows: [
            { id: 'w-kv', type: 'page', noteId: 'p-kv', x: 2.6, y: 10, w: 40, h: 77.4 },
            { id: 'w-judge', type: 'page', noteId: 'p-judge', x: 43.8, y: 10, w: 28.4, h: 45 },
            { id: 'w-read', type: 'note', noteId: 'n-read', x: 43.8, y: 56.8, w: 28.4, h: 30.6 },
          ],
          closed: [],
          children: [],
        },
      ],
    },
    {
      id: 'mynotes', name: 'mynotes', folder: '~/elevennotes',
      bg: 'radial-gradient(1100px 650px at 15% 10%, #16323a 0%, transparent 62%), radial-gradient(900px 600px at 90% 92%, #1d3a2f 0%, transparent 60%), #10171a',
      notes: [
        { id: 'n-mn', kind: 'note', title: 'mynotes', body: "use both when it's noisy: switch in the menu, lowercase. rollback for combining is in ~/MyNotes-backups." },
        { id: 'p-mnp', kind: 'page', title: 'MyNotes Noise Pipeline', titleSet: true, url: '', body: '' },
      ],
      windows: [
        { id: 'mn-team', type: 'team', title: 'team mynotes-audio', where: 'on the VM', host: 'claude-agents', attach: 'mynotes-audio', x: 1.2, y: 6.6, w: 58, h: 50,
          note: "keep the final test independent. don't tune anything on its recordings." },
        { id: 'mn-build', type: 'term', title: 'combining build', ...local('~/elevennotes'), x: 60.5, y: 6.6, w: 38.3, h: 50, front: true,
          note: 'build A7AF54A0 is the verified one. rollback: ~/MyNotes-backups.' },
        { id: 'mn-note', type: 'note', noteId: 'n-mn', x: 1.2, y: 58.4, w: 40, h: 30 },
        { id: 'mn-page', type: 'page', noteId: 'p-mnp', x: 42.5, y: 58.4, w: 56.3, h: 30 },
      ],
      closed: [],
      children: [],
    },
    {
      id: 'infra', name: 'inference infra', folder: '~/infra-reading',
      bg: 'radial-gradient(1100px 650px at 15% 10%, #3a2a17 0%, transparent 62%), radial-gradient(900px 600px at 90% 92%, #33241a 0%, transparent 60%), #17130f',
      notes: [{ id: 'n-infra', kind: 'note', title: 'inference infra', body: 'what to read and reproduce this week: kv cache layout, scheduling, remote kv tiers. the twelve readers are parked off to the right.' }],
      windows: [
        { id: 'i-bench', type: 'term', title: 'kv cache bench', ...local('~/infra-reading'), x: 1.2, y: 6.6, w: 48.4, h: 52, front: true },
        { id: 'i-sched', type: 'term', title: 'serving notes', ...local('~/infra-reading'), x: 50.4, y: 6.6, w: 48.4, h: 52 },
        { id: 'i-note', type: 'note', noteId: 'n-infra', x: 1.2, y: 60.4, w: 97.6, h: 28 },
        { id: 'i-team', type: 'team', title: 'team reading', ...local('~/infra-reading'), x: 101.5, y: 6.6, w: 60, h: 81.8,
          note: 'twelve readers, one topic each. swipe over when i want to look.' },
      ],
      closed: [],
      children: [],
    },
    {
      id: 'voiceless', name: 'voiceless', folder: '~/voiceless',
      bg: 'radial-gradient(1100px 650px at 15% 10%, #33203b 0%, transparent 62%), radial-gradient(900px 600px at 90% 92%, #2a1c33 0%, transparent 60%), #151018',
      notes: [
        { id: 'p-vsd', kind: 'page', title: 'Voiceless: Full System Design', titleSet: true, url: 'https://www.notion.so/f675abdb2a9b4ddd98eb09e2d576f669', body: '' },
        { id: 'n-vl', kind: 'note', title: 'voiceless', body: 'talk to agents faster than typing.' },
      ],
      windows: [
        { id: 'v-page', type: 'page', noteId: 'p-vsd', x: 1.2, y: 6.6, w: 60, h: 81.8 },
        { id: 'v-note', type: 'note', noteId: 'n-vl', x: 62.4, y: 6.6, w: 36.4, h: 40 },
        { id: 'v-term', type: 'term', title: 'voiceless prototype', ...local('~/voiceless'), x: 62.4, y: 48.4, w: 36.4, h: 40, front: true },
      ],
      closed: [],
      children: [],
    },
    {
      id: 'ef', name: 'ef start', folder: '~/ef-start',
      bg: 'radial-gradient(1100px 650px at 15% 10%, #1c2a45 0%, transparent 62%), radial-gradient(900px 600px at 90% 92%, #1b2f4a 0%, transparent 60%), #0f131b',
      notes: [
        { id: 'n-efw', kind: 'note', title: 'this week', body: '1. project spaces: every terminal, page and note for a project in one space\n2. one swipe to the next space\n3. organize everything into spaces fast\n4. find any session fast\n5. keep track of my thoughts and of what each agent is doing\n\nstay terminal-first. keep it simple.' },
        { id: 'p-ef', kind: 'page', title: 'EF Start · my work', titleSet: true, url: 'https://app.efstart.com/work', body: 'progress videos and evidence for each day go here.' },
      ],
      windows: [
        { id: 'e-note', type: 'note', noteId: 'n-efw', x: 1.2, y: 6.6, w: 44, h: 81.8 },
        { id: 'e-page', type: 'page', noteId: 'p-ef', x: 46.6, y: 6.6, w: 52.2, h: 47 },
        { id: 'e-term', type: 'term', title: 'workspaces prototype', ...local('~/ef-start'), x: 46.6, y: 55.4, w: 52.2, h: 33, front: true },
      ],
      closed: [],
      children: [],
    },
  ];
}

/* Workspaces form a tree (src/tree.js; owner, Dec 18: "a folder structure where everything at the top is at the same
   hierarchy level and then you can do sub folders"): TOPS is the top-level list, each workspace's own inside it in
   ws.children, all saved as they are. WS lists every one of them, depth first, each with a board of its own on the strip,
   and WS[cur] is the one on screen: code that goes through the workspaces goes through all of them. relist() makes WS
   and the parents again after any change to the tree. */
let TOPS = [];
let WS = [];
const PARENT = new Map();   // workspace id -> the workspace it is inside, null at the top
let ui = { at: 'flow', sbHidden: false, closed: [], hinted: false };
let stateBase = null;
let cur = 0;
let soloSbHidden = false;
const soloBase = new Map();   // a pop-out: workspace id -> the main window's view of it, which this window never saves over
const soloSeen = new Set();   // a pop-out: the workspaces it has shown, whose views it keeps as popView
const sbHidden = () => (SOLO ? soloSbHidden : !!ui.sbHidden);
const setSbHidden = (v) => { if (SOLO) soloSbHidden = v; else ui.sbHidden = v; };

/* Runtime handles live here, keyed by id, never in the saved state. */
const WIN = new Map(); // window id -> { el, tb, host, term, page, cur, osc, vis }
const SEC = new Map(); // workspace id -> { sec, canvas, rubber }
const busy = new Set(); // ids of windows being dragged or resized right now

/* A pop-out's views are its own: kept as popView on each workspace it has shown, while the workspace keeps the main
   window's view (soloBase). Once the pop-out has closed, the main window takes popView back as that workspace's view
   (nav.js takeBack). */
function snapshot() {
  const s = JSON.parse(JSON.stringify({ v: 12, ws: TOPS, ui: { ...ui, at: SOLO ? ui.at : (WS[cur] ? WS[cur].id : ui.at) }, pages: window.FlowNotes.pagesDoc(), trash: window.FlowTrash.doc() }));
  if (SOLO) {
    for (const live of shown()) {
      const at = FlowTree.find(s.ws, live.id);
      if (!at) continue;
      if (soloSeen.has(live.id)) at.node.popView = FlowNav.viewOf(live);
      if (soloBase.has(live.id)) Object.assign(at.node, soloBase.get(live.id));
    }
  }
  return s;
}
let saveTimer = 0, saveAsked = 0;   // saveAsked: when the save now waiting was first asked for (performance clock)
let fingersAt = -Infinity;          // the trackpad's last report here (performance clock)
const SAVE_QUIET_MS = 700, SAVE_WAIT_MS = 5000;
/* A page is live where its tabs have loaded. A pop-out also mounts the rest of its workspace, hidden and never loaded, so
   a mounted page alone is not one this window shows. The store takes a live page's tabs from its window only. */
const livePage = (r) => !!(r && r.page && r.page.guests().length);
const shownPages = () => [...WIN.entries()].filter(([, r]) => livePage(r)).map(([id]) => id);
function save() {
  clearTimeout(saveTimer);
  if (!saveAsked) saveAsked = performance.now();
  saveTimer = setTimeout(saveWhenStill, 120);
}
/* Main merges the whole state at each save, all 1.1 MB of the owner's (about 50 ms, Nov 10), and meanwhile nothing
   reaches any page: Electron's main thread passes on every input too. So a save waits while a gesture or a drag goes on
   and for SAVE_QUIET_MS after the trackpad's last report (owner, Nov 10: three fingers froze, then jumped, when a save
   landed in the middle of a swipe), but never more than SAVE_WAIT_MS after it was asked for. */
function saveWhenStill() {
  const now = performance.now(), quiet = fingersAt + SAVE_QUIET_MS - now, left = SAVE_WAIT_MS - (now - saveAsked);
  if ((dragging || quiet > 0) && left > 0) {
    saveTimer = setTimeout(saveWhenStill, Math.min(left, Math.max(60, quiet)));
    return;
  }
  sendSave();
}
function sendSave() {
  clearTimeout(saveTimer);
  saveTimer = 0;
  saveAsked = 0;
  const doc = snapshot();
  flow.saveState(doc, { pages: shownPages(), base: stateBase });
  stateBase = doc;
}
async function flushNow() {
  clearTimeout(saveTimer);
  saveTimer = 0;
  saveAsked = 0;
  const doc = snapshot();
  const merged = await flow.flushState(doc, { pages: shownPages(), base: stateBase });
  stateBase = merged || doc;
  return merged;
}
/* Where each local shell is now, as tmux has it, so a shell started again after a reboot opens there. True when one
   moved. A claude window's folder never changes, and a VM shell lives on the VM. */
async function keepShellFolders(only) {
  const spaces = only ? subtree(only) : WS;
  const shells = spaces.flatMap((ws) => [...ws.windows, ...ws.closed].filter((w) => isTerm(w) && w.cmd === 'shell' && !w.host).map((w) => ({ ws, w })));
  if (!shells.length) return false;
  const now = new Map((await flow.term.list(shells.map(({ ws, w }) => ({ id: w.id, cwd: expand(w.cwd || ws.folder) })))).map((t) => [t.id, t]));
  let moved = false;
  for (const { w } of shells) {
    const current = now.get(w.id);
    if (current && current.cwd && !current.sameCwd) { w.cwd = tilde(current.cwd); moved = true; }
  }
  return moved;
}
/* A local terminal's window keeps the conversation running in it (owner, Nov 10: a closed workspace's undo brought back
   shells without the claude --resume sessions typed into them): a window with claude running, started by Flow or typed
   by hand, becomes that conversation's window, so undo, a restart or a reopen resumes it. True when one changed.
   outsideClose: changes nothing while a workspace closes, whose checks that the workspace did not change would fail. */
async function keepLiveSessions(only, outsideClose) {
  // a hibernated window keeps the conversation its record brings back (batch 29)
  const terms = (only ? subtree(only) : WS).flatMap((ws) => workspaceTerminals(ws)).filter((w) => !w.host && !w.mate && w.type !== 'team' && !w.hibernated);
  if (!terms.length) return false;
  const live = await flow.term.liveSessions(terms.map((w) => w.id));
  if (outsideClose && closingNow()) return false;
  let changed = false;
  for (const w of terms) {
    const sid = live[w.id];
    if (!sid || sid === w.sessionId) continue;
    w.sessionId = sid;
    w.cmd = 'claude';
    w.resume = true;
    changed = true;
  }
  return changed;
}
/* Before this window goes away (a quit, or this window closing; main asks and waits up to its own cap), before a
   workspace closes and before a space leaves it for a pop-out: every live page reads its tabs' scroll and history now,
   the local shells their folders and the local terminals their conversations, for at most 1.5 s, then the state is
   written. */
async function flushPages(only) {
  const ids = only ? new Set(subtree(only).flatMap((n) => n.windows.map((w) => w.id))) : null;
  const read = Promise.all([...WIN.entries()].filter(([id, r]) => (!ids || ids.has(id)) && livePage(r)).map(([, r]) => r.page.flushHistory()
    .catch((err) => console.error('a page could not read its scroll before saving', err)))
    .concat(keepShellFolders(only).catch((err) => console.error('could not read where the shells are before saving', err)))
    .concat(keepLiveSessions(only).catch((err) => console.error('could not read the conversations in the terminals before saving', err))));
  let timer;
  const late = new Promise((resolve) => { timer = setTimeout(() => resolve(false), 1500); });
  if (!(await Promise.race([read.then(() => true), late]))) console.warn('the pages did not read their scroll within 1.5 s; saving the copy they last sent');
  clearTimeout(timer);
  await flushNow();
}

const $ = (id) => document.getElementById(id);
const viewport = $('viewport'), track = $('track'), spacesEl = $('spaces');
const edgeL = $('edgeL'), edgeR = $('edgeR');
const sb = $('sb'), sblist = $('sblist'), q = $('q'), toastEl = $('toast');
let VW = 1, VH = 1, z = 10, dragging = false, toastTimer = 0, sideTimer = 0, fitTimer = 0;
/* While anything is being dragged, live pages must not swallow the pointer. */
function setDragging(v) {
  const was = dragging;
  dragging = v;
  document.body.classList.toggle('busy', v);
  // the sidebar does not draw while anything is dragged, a swipe included: it catches up with the screen once that ends
  // (owner's notes: after a switch the sidebar still showed the workspace he had left)
  if (was && !v) renderSidebar();
  if (!v && arranger) arranger.dragEnded();
}
let nav = null;
let groups = null;
let arranger = null;
let besideKeys = null;
const stopEdgePan = (ws) => { if (nav && ws) nav.edgePan(ws, null); };
const feedEdgePan = (ws, x, y, moved) => {
  if (!nav || !ws) return;
  const r = viewport.getBoundingClientRect();
  if (x < r.left || x > r.right || y < r.top || y > r.bottom) { stopEdgePan(ws); return; }
  nav.edgePan(ws, x, moved || (() => {}), null, y);
};

const idx = (id) => WS.findIndex((w) => w.id === id);
const findWin = (ws, id) => ws.windows.find((w) => w.id === id);
const noteById = (ws, id) => ws.notes.find((n) => n.id === id);
const parentOf = (ws) => (ws && PARENT.get(ws.id)) || null;
const childrenOf = (ws) => (ws && Array.isArray(ws.children) ? ws.children : []);
/* ws and the workspaces it is inside, the top-level one first. */
function pathOf(ws) {
  const out = [];
  for (let n = ws; n && out.length < 256; n = parentOf(n)) out.unshift(n);
  return out;
}
const topOf = (ws) => pathOf(ws)[0] || null;
const depthOf = (ws) => Math.max(0, pathOf(ws).length - 1);
/* An archived workspace (archived: true; trash and archive are h-trash's), and every one inside it, stays in the tree,
   running and hibernating as any workspace off screen, but set aside: no swipe, step, pill or place on the strip. */
const listed = (ws) => !pathOf(ws).some((n) => n.archived);
/* ws's top-level workspace and every workspace inside it, depth first: what Shift + four fingers steps through. */
const family = (ws) => (ws ? FlowTree.nodes([topOf(ws)]).filter(listed) : []);
const subtree = (ws) => FlowTree.nodes([ws]);
const tops = () => TOPS;
function relist() {
  const on = WS[cur];
  WS = FlowTree.nodes(TOPS);
  PARENT.clear();
  const walk = (list, parent) => list.forEach((n) => {
    if (!Array.isArray(n.children)) n.children = [];
    PARENT.set(n.id, parent);
    walk(n.children, n);
  });
  walk(TOPS, null);
  if (on && WS.includes(on)) cur = WS.indexOf(on);
  orderSections();
}
/* A pop-out shows its workspace and every one inside it; the main window all of them. */
const shown = () => (SOLO ? (idx(SOLO) >= 0 ? subtree(WS[idx(SOLO)]) : []) : WS);
/* Each workspace's board sits on the strip in the order of shown(), whatever order the sections were made in (moving a
   section in the page would load its pages again); an archived one has no place there. */
function orderSections() {
  shown().filter(listed).forEach((ws, k) => { const s = SEC.get(ws.id); if (s) s.sec.style.order = String(k); });
  shown().forEach((ws) => { const s = SEC.get(ws.id); if (s) { const off = !listed(ws); s.sec.classList.toggle('archived', off); s.sec.hidden = off; } });
}
const stripAt = (ws) => Math.max(0, shown().filter(listed).indexOf(ws));
/* On the tree a workspace has one space, its own board. The arrange code (arranger.js), Ask's go-to and the agent's
   tools still ask for "the space": the board itself (null), no sub-space by id, and a space id is a workspace node's. */
const curSpace = () => null;
const zoneById = () => null;
const showSpace = (ws, id) => { const n = id ? WS[idx(id)] : null; if (n && n !== WS[cur]) goNode(n); };
/* Where four fingers into a top-level workspace land: the workspace of its tree last on screen (top.at), else itself. */
function landing(top) {
  const at = top && top.at != null ? WS[idx(top.at)] : null;
  return at && topOf(at) === top && listed(at) ? at : top;
}
const rtOf = (w) => WIN.get(w.id);
const elOf = (w) => { const r = WIN.get(w.id); return r ? r.el : null; };
const geo = (w) => { const r = WIN.get(w.id); return (r && r.cur) || w; };
const canvasOf = (ws) => { const s = SEC.get(ws.id); return s ? s.canvas : null; };
function locate(id) {
  for (const ws of WS) { const w = findWin(ws, id); if (w) return { ws, w }; }
  return null;
}
const lights = () => '<div class="lights"><i data-l="close"></i><i data-l="park" title="park it off to the right"></i><i data-l="max" title="fill the screen"></i></div>';

/* action: { label, run }, a button after the text (undo). */
// Only a toast's action takes clicks (app.css .tact): the rest lets them through to the title bars under it.
function toast(msg, ms, action) {
  toastEl.textContent = msg;
  if (action) {
    const b = document.createElement('button');
    b.className = 'tact';
    b.textContent = action.label;
    b.addEventListener('click', () => { clearTimeout(toastTimer); toastEl.classList.remove('on'); action.run(); });
    toastEl.appendChild(b);
  }
  toastEl.classList.add('on');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastEl.classList.remove('on'), ms || 2400);
}
/* Full Disk Access (macOS; main.js checks it): what it is for and the way to System Settings, in one card that stays until
   Flow has it or it is closed. state: 'needed', 'restart' (given, and Flow has to start again) or 'granted' (it goes). */
let diskCard = null;
function fullDiskCard(state) {
  if (state === 'granted') {
    if (diskCard) diskCard.remove();
    diskCard = null;
    return;
  }
  if (!diskCard) {
    diskCard = document.createElement('div');
    diskCard.className = 'setup';
    diskCard.addEventListener('click', (e) => {
      const b = e.target.closest('button[data-act]');
      if (!b) return;
      if (b.dataset.act === 'open') {
        flow.openFullDiskAccess();
        diskCard.dataset.opened = '1';
        fullDiskCard(diskCard.dataset.state);
      } else if (b.dataset.act === 'restart') {
        flow.restart();
      } else {
        diskCard.remove();
        diskCard = null;
        flow.fullDiskAccessClosed();
      }
    });
    document.body.appendChild(diskCard);
  }
  diskCard.dataset.state = state;
  const opened = diskCard.dataset.opened === '1';
  diskCard.innerHTML = state === 'restart'
    ? '<div class="st-title">flow has full disk access</div>' +
      '<div class="st-detail">it takes effect once flow starts again. restart quits flow the usual way and opens it again, with every window as it was.</div>' +
      '<div class="st-actions"><button data-act="close">later</button><button data-act="restart" class="go">restart flow</button></div>'
    : '<div class="st-title">give flow full disk access</div>' +
      '<div class="st-detail">the terminals and agents in flow need it to reach all of your files, and so do flow\'s trackpad settings. only you can turn it on; once on, it stays on through flow\'s updates.</div>' +
      (opened ? '<div class="st-detail">turn on flow in the list there. flow sees it by itself; if flow is on already, restart flow.</div>' : '') +
      `<div class="st-actions"><button data-act="close">not now</button>${opened ? '<button data-act="restart">restart flow</button>' : ''}<button data-act="open" class="go">open full disk access</button></div>`;
}
/* What is on screen once ws, with everything inside it, leaves while the one on screen is in it: the workspace it is
   inside, else the top-level one after it, else the one before. (A delete has already stepped the board to a listed
   neighbour, src/trash.js stepAway, so this keeps what is shown.) */
function keepAfter(ws) {
  if (!subtree(ws).includes(WS[cur])) return WS[cur];
  const up = parentOf(ws);
  if (up) return up;
  const i = TOPS.indexOf(ws);
  return landing(TOPS[i + 1] || TOPS[i - 1]) || null;
}
/* A workspace, with every workspace inside it, out of the window and the tree, its model whole (src/trash.js keeps it in
   the trash); disposing its bodies closes pages, notes and file views and detaches terminal clients, and its sessions
   run on. Returns where it was: { parentId, index }. */
function detachWorkspace(ws, persist = true) {
  const keep = keepAfter(ws);
  for (const node of subtree(ws)) {
    // The notes keep exactly what they had: FlowNotes.detach records where a closing note window was, and here no
    // window closes, the whole workspace leaves with its windows in place.
    const places = new Map(node.notes.map((n) => [n, 'place' in n ? cloneModel(n.place) : undefined]));
    node.windows.forEach((w) => {
      const r = WIN.get(w.id);
      window.FlowNotes.detach(w.id);
      if (r) { disposeBody(r); WIN.delete(w.id); }
    });
    places.forEach((place, n) => { if (place === undefined) delete n.place; else n.place = place; });
    const s = SEC.get(node.id);
    if (s) { s.sec.remove(); SEC.delete(node.id); }
  }
  const at = FlowTree.remove(TOPS, ws.id);
  relist();
  cur = Math.max(0, WS.indexOf(keep));
  jumpTo(cur);
  renderNav();
  edges();
  renderSidebar();
  syncVisible();
  if (persist) save();
  return at ? { parentId: at.parentId, index: at.index } : null;
}
/* Back where it was in the tree (at: { parentId, index }; a number is an index at the top level), with everything inside
   it, built again, and shown. The same model objects keep every place, view, tab, note, file and session identity: a
   terminal still running attaches to its session, a hibernated one shows asleep, and one ended before (a workspace
   closed by Flow before the trash, restoreKilled) resumes its conversation. */
function attachWorkspace(ws, at, show = true) {
  const keep = WS[cur], place = typeof at === 'number' ? { parentId: null, index: at } : at || { parentId: null };
  FlowTree.insert(TOPS, ws, place.parentId, place.index);
  relist();
  for (const node of subtree(ws)) {
    track.appendChild(buildWS(node));
    node.windows.forEach((w) => ensureBody(node, w));
    layout(node);
  }
  orderSections();
  cur = Math.max(0, WS.indexOf(keep));
  jumpTo(cur);
  if (show) go(WS.indexOf(ws));
  else {
    renderNav();
    edges();
    renderSidebar();
    syncVisible();
    save();
  }
}

// the workspace agent (ws.agent, src/space/agents.js) is one of them though never on the board: it hibernates, ends and
// comes back with them
const agentOf = (ws) => (ws.agent && ws.agent.id ? [ws.agent] : []);
const workspaceTerminals = (ws) => [...ws.windows, ...ws.closed, ...agentOf(ws)].filter(isTerm);
const cloneModel = (value) => JSON.parse(JSON.stringify(value));
/* list: { ws (the id of a workspace of this one's tree), frame } for each pop-out to open again. */
async function reopenWorkspacePopouts(ws, list) {
  if (!list.length) return;
  await flushNow();
  for (const p of list) flow.openWindow('solo=' + encodeURIComponent(p.ws || ws.id), p.frame);
  if (!flow.popouts) return;
  const want = new Set(list.map((p) => String(p.ws || ws.id)));
  const end = Date.now() + 5000;
  while (Date.now() < end) {
    const open = new Set((await flow.popouts()).map((p) => String(p.ws)));
    if ([...want].every((id) => open.has(id))) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`the pop-out windows of ${ws.name} did not reopen`);
}
/* The pop-outs of ws and of every workspace inside it close; returns them, to open again on undo. */
async function closeWorkspacePopouts(ws) {
  if (!flow.popouts || !flow.closePopout) return [];
  const ids = new Set(subtree(ws).map((n) => String(n.id)));
  const open = (flow.popoutFrames ? await flow.popoutFrames() : await flow.popouts()).filter((p) => ids.has(String(p.ws)));
  const results = await Promise.allSettled(open.map((p) => flow.closePopout({ ws: p.ws })));
  const kept = results.map((result, i) => ({ ws: open[i].ws,
    frame: result.status === 'fulfilled' && result.value ? result.value : open[i].frame })).filter((p) => p.frame);
  const failed = results.filter((result) => result.status === 'rejected');
  if (failed.length) {
    await reopenWorkspacePopouts(ws, open.map((p) => ({ ws: p.ws, frame: p.frame })).filter((p) => p.frame));
    throw new Error(failed.map((result) => String((result.reason && result.reason.message) || result.reason)).join('; '));
  }
  return kept;
}
/* A terminal of a workspace deleted for good ends; a VM one only once the owner ticked it (src/trash.js asks), and then an
   attached VM session Flow did not start ends too. */
function endForGood(w) {
  const k = flow.term.kill(w.id, { ...remoteOpts(w), shutdownAttach: !!(w.host && w.attach), waitSessionIds: w.sessionId ? [w.sessionId] : [] });
  ending.set(w.id, k);
  k.finally(() => {
    if (ending.get(w.id) === k) ending.delete(w.id);
  }).catch(() => {});
  return k;
}
/* Delete (the pill's ×, the menus, the sidebar): the workspace goes to the trash (src/trash.js). */
async function closeWorkspace(ws) {
  const done = await window.FlowTrash.remove(ws);
  if (done) workspaceClosedAt = performance.now();
  return done;
}
async function openDetachedTerm(ws, w) {
  const r = await flow.term.open(termRequest(ws, w));
  if (!r || !r.ok) throw new Error((r && r.error) || `could not resume ${w.id} after undo`);
  flow.term.detach(w.id);
}
async function restoreUndoTerminal(ws, w, panes) {
  if (await flow.term.exists(w.id, remoteOpts(w))) return;
  if (panes && panes.length) {
    const restored = await flow.term.restoreAttach(w.id, { ...remoteOpts(w), expectedPanes: panes });
    if (!restored || !restored.ok) throw new Error((restored && restored.error) || `could not restore ${w.id}`);
    return;
  }
  await openDetachedTerm(ws, w);
}
let undoingWorkspace = false;
/* A delete, restore, empty or archive is on its way, or an undo of a delete: nothing else changes workspaces meanwhile. */
const closingNow = () => undoingWorkspace || window.FlowTrash.busy();
/* ⌘Z on the bare board takes back the newer of a closed workspace and a change of space (nav: cut, added, more at the
   right). One press can reach this window both as the key and as Edit > Undo: the second is the same press. */
let workspaceClosedAt = -Infinity, spaceUndoneAt = -Infinity;
const spaceUndoFirst = () => nav.spaceUndoReady(workspaceUndoReady() ? workspaceClosedAt : -Infinity);
function undoSpace() {
  if (!nav.undoSpace(workspaceUndoReady() ? workspaceClosedAt : -Infinity)) return false;
  spaceUndoneAt = performance.now();
  return true;
}
const workspaceUndoReady = () => !undoingWorkspace && window.FlowTrash.undoReady();
async function undoWorkspaceClose() {
  if (!workspaceUndoReady()) return false;
  undoingWorkspace = true;
  try { return await window.FlowTrash.undo(); } finally { undoingWorkspace = false; }
}
/* A trash entry made from version 11's closed-workspace undo: that close ended its local terminals (and teams, whose
   panes it recorded); they start again, detached, before it comes back, as that undo did. */
async function restoreKilled(entry) {
  const killed = new Set(entry.killed || []), teams = new Map((entry.teams || []).map((r) => [r.teamId, r.panes]));
  for (const { ws, w } of window.FlowTrash.windowsIn(entry.ws)) {
    if (!isTerm(w) || !killed.has(w.id)) continue;
    const wait = ending.get(w.id) || (w.mate && ending.get(w.mate.lead));
    if (wait) await wait.catch(() => {});
    await restoreUndoTerminal(ws, w, teams.get(w.id));
  }
  delete entry.killed;
  delete entry.teams;
}
function flash(el) {
  if (!el) return;
  el.classList.remove('flash');
  void el.offsetWidth;
  el.classList.add('flash');
}
function measure() {
  const r = viewport.getBoundingClientRect();
  VW = Math.max(1, r.width);
  VH = Math.max(1, r.height);
}
function selectAll(el) {
  const r = document.createRange();
  r.selectNodeContents(el);
  const s = getSelection();
  s.removeAllRanges();
  s.addRange(r);
}
const scheduleSidebar = () => { clearTimeout(sideTimer); sideTimer = setTimeout(renderSidebar, 300); };

/* ---------- titles: Claude Code puts ✳ (idle) or a spinner (working) in front of its terminal title ---------- */
const GLYPH = /^([\u2800-\u28ff✳✻✽✶✢·])\s*/;
function splitTitle(t) {
  const s = String(t || '').trim();
  const m = GLYPH.exec(s);
  return m ? { glyph: m[1], text: s.slice(m[0].length).trim() } : { glyph: '', text: s };
}
/* A terminal's title names it only when it names its conversation: the CLI's own name ("Free Code", "Claude Code") or a
   prompt line ("❯") never does (term.js nameFrom; owner, Nov 2 14:54), also when it was saved before that rule. */
const oscName = (t) => (t && window.FlowTerm.nameFrom(t) ? t : '');
function termTitle(w) {
  const r = WIN.get(w.id);
  return w.title || oscName(r && r.osc) || oscName(w.osc) || w.label || (w.type === 'team' ? 'new team' : w.cmd === 'shell' ? 'shell' : 'new agent');
}
/* What an agent is doing, for the left sidebar: 'working' (a spinner leads Claude Code's title), 'waiting' (its ✳: the
   turn is over or it asks something), 'asleep' (hibernated), '' (a shell, or not known). A window on screen says it in
   its own title; the others are read from tmux's pane titles while the sidebar shows (pollTitles). */
const stateOfGlyph = (g) => (!g ? '' : /[\u2800-\u28ff]/.test(g) ? 'working' : g === '✳' ? 'waiting' : '');
const paneGlyphs = new Map();   // window id -> glyph of its pane titles, from main
function agentState(w) {
  if (!isTerm(w)) return '';
  if (w.hibernated) return 'asleep';
  const r = WIN.get(w.id);
  return stateOfGlyph(r && r.vis && r.glyph ? r.glyph : paneGlyphs.get(w.id) || '');
}
let titlesTimer = 0, titlesBusy = false;
async function pollTitles() {
  clearTimeout(titlesTimer);
  titlesTimer = 0;
  const L = window.FlowShell && window.FlowShell.left;
  if (titlesBusy || !flow.term.titles || document.hidden || (L && L.mounted && !L.isShown())) return;
  titlesBusy = true;
  try {
    const ids = WS.flatMap((ws) => ws.windows).filter((w) => isTerm(w) && !w.host && !w.hibernated).map((w) => w.id);
    const got = ids.length ? await flow.term.titles(ids) : {};
    let changed = false;
    const seen = new Set(Object.keys(got));
    for (const [id, g] of Object.entries(got)) if (stateOfGlyph(paneGlyphs.get(id)) !== stateOfGlyph(g)) { changed = true; paneGlyphs.set(id, g); } else paneGlyphs.set(id, g);
    for (const id of [...paneGlyphs.keys()]) if (!seen.has(id)) { if (stateOfGlyph(paneGlyphs.get(id))) changed = true; paneGlyphs.delete(id); }
    if (changed) scheduleSidebar();
  } catch (err) {
    console.error('could not read which agents are working', err);
  } finally {
    titlesBusy = false;
    titlesTimer = setTimeout(pollTitles, 2500);
  }
}
/* A page window's name: the page's own name (notes keeps the one the owner gives it), else its shown tab's title. */
function pageName(ws, w) {
  const t = Array.isArray(w.tabs) ? w.tabs[w.tab || 0] : null;
  const n = noteById(ws, w.noteId);
  const url = (t && t.url) || (n && n.url) || '';
  return (url && window.FlowNotes.nameOf(url)) || (t && t.title) || (n && n.title) || 'untitled';
}
function winTitle(ws, w) {
  if (isTerm(w)) return termTitle(w);
  if (w.type === 'page') return pageName(ws, w);
  return window.FlowNotes.noteName(noteById(ws, w.noteId));
}
/* After a terminal's title: its team, the host it runs on, or for a shell nobody has titled yet, its folder. */
function whereOf(ws, w) {
  const team = window.FlowTeams && window.FlowTeams.label(w);
  if (team) return team;
  if (w.host) return w.where || '';
  const r = WIN.get(w.id);
  return w.cmd === 'shell' && !w.title && !oscName(r && r.osc) && !oscName(w.osc) ? tilde(w.cwd || ws.folder) : '';
}
/* A page window with two or more tabs leaves its title bar empty: the tab strip names them. */
const pageTitle = (ws, w) => (Array.isArray(w.tabs) && w.tabs.length > 1 ? '' : winTitle(ws, w));
const PIN = '<button class="pin" data-act="pin" title="pin in place (\u21e7\u2318P): no arrange moves it"></button>';
function titleHTML(ws, w) {
  if (isTerm(w)) {
    return `${lights()}<div class="title"><span class="tt">${esc(termTitle(w))}</span><span class="where">${esc(whereOf(ws, w))}</span></div>${PIN}<button class="act${window.FlowNotes.lit(ws, w) ? ' on' : ''}" data-act="note" title="${w.type === 'team' ? 'this team\'s note' : 'this agent\'s note'}">✎</button>`;
  }
  if (w.type === 'page') return `${lights()}<div class="title">${esc(pageTitle(ws, w))}</div>${PIN}<button class="act${window.FlowNotes.lit(ws, w) ? ' on' : ''}" data-act="note" title="this page's note">✎</button>`;
  if (w.type === 'note') return `${lights()}<div class="title"></div>${PIN}<span class="act"></span>`;
  return `${lights()}<div class="title">${esc(winTitle(ws, w))}</div>${PIN}<span class="act"></span>`;
}
function renderTitle(ws, w) {
  const r = WIN.get(w.id);
  if (!r) return;
  r.tb.innerHTML = titleHTML(ws, w);
}
function updateNoteTitle(ws, n, except) {
  ws.windows.filter((w) => w.noteId === n.id).forEach((w) => {
    const r = WIN.get(w.id);
    if (!r) return;
    const t = w.type !== 'note' && r.tb.querySelector('.title');
    if (t) t.textContent = w.type === 'page' ? pageTitle(ws, w) : n.title || 'untitled';
    r.el.querySelectorAll(`.ned[data-key="title:${CSS.escape(n.id)}"]`).forEach((ed) => {
      if (ed !== except && ed !== document.activeElement && ed.innerText.replace(/\n$/, '') !== (n.title || '')) ed.textContent = n.title || '';
    });
  });
}

/* ---------- windows: the frame is built once; the body (a live terminal or web page) is never rebuilt ---------- */
function bodyHTML(w) {
  const N = window.FlowNotes;
  if (w.type === 'term' || w.type === 'team') return `<div class="body"><div class="termhost"></div>${N.paneHTML(w)}</div>`;
  if (w.type === 'note') return N.noteHTML(w);
  return `<div class="body"><div class="pn"><div class="pgc"></div></div>${N.paneHTML(w)}</div>`;
}
const fillEditors = (ws, w, force) => window.FlowNotes.fill(ws, w, force);
/* A window resizes from each edge and corner (owner, after 14:03), its grips across the border (app.css). The bottom
   right one comes first: tests and the old single grip take the first .rz. */
const RZ = ['se', 'n', 's', 'e', 'w', 'nw', 'ne', 'sw'].map((d) => `<div class="rz" data-rz="${d}"></div>`).join('');
function buildWin(ws, w) {
  const el = document.createElement('div');
  el.className = `win ${w.type}`;
  el.dataset.id = w.id;
  const tb = document.createElement('div');
  tb.className = 'tb';
  el.appendChild(tb);
  el.insertAdjacentHTML('beforeend', bodyHTML(w) + RZ);
  WIN.set(w.id, { el, tb, host: el.querySelector('.termhost, .pgc'), term: null, page: null, cur: null, osc: '', vis: null });
  renderTitle(ws, w);
  renderElsewhere(ws, w);
  window.FlowNotes.attach(ws, w);
  fillEditors(ws, w);
  el.classList.toggle('noted', !!w.noted);
  el.classList.toggle('pinned', !!w.pin);
  el.style.zIndex = ++z;
  const id = w.id;
  el.addEventListener('pointerdown', (e) => { const L = locate(id); if (L) onPointerDown(e, L.ws, L.w); });
  el.addEventListener('click', (e) => { const L = locate(id); if (L) onClick(e, L.ws, L.w); });
  el.addEventListener('contextmenu', (e) => {
    const L = locate(id);
    // text being edited gets the Mac's Cut, Copy and Paste (main's textMenu); the window's menu stays on the rest
    if (!L || (!isTerm(L.w) && (e.target.isContentEditable || e.target.closest('input, textarea')))) return;
    openCtx(e, L.ws, L.w);
  });
  el.addEventListener('dblclick', (e) => {
    const t = e.target.closest('.tb');
    if (!t || t.parentElement !== el || e.target.closest('[data-l], button')) return;
    const L = locate(id);
    if (L) toggleMax(L.ws, L.w);
  });
  canvasOf(ws).appendChild(el);
  return el;
}
let warnedTerm = false, warnedPage = false;
// window id -> the kill of its session while that runs (endAgent). Its terminal opens only once the kill has settled,
// or it would attach to the session the kill then ends (installed, item 71).
const ending = new Map();
function ensureBody(ws, w) {
  const r = WIN.get(w.id);
  if (!r || !r.host || !r.el.isConnected || r.term || r.page) return;
  if (nav.away(ws, w)) return;
  if (isTerm(w)) {
    if (!window.FlowTerm) { if (!warnedTerm) { warnedTerm = true; console.error('term.js did not load, so terminals cannot start'); } return; }
    const k = ending.get(w.id);
    if (k) {
      if (r.ending !== k) {
        r.ending = k;
        const after = () => { if (ending.get(w.id) === k) ending.delete(w.id); openAfterEnd(w.id); };
        k.then(after, after);
      }
      return;
    }
    r.term = window.FlowTerm.mount(r.host, termOpts(ws, w));
    r.vis = null;
  } else if (w.type === 'page') {
    if (!window.FlowPage) { if (!warnedPage) { warnedPage = true; console.error('page.js did not load, so pages cannot open'); } return; }
    const n = noteById(ws, w.noteId);
    r.page = window.FlowPage.mount(r.host, pageOpts(w.id, n));
    r.vis = null;
    // buildWin handed this window to notes before its page existed, so the page's highlights are painted only now
    fillEditors(ws, w);
  }
}
/* A terminal held back while its session was being ended opens now, with the keys if its window is in front and
   nothing else has them. */
function openAfterEnd(id) {
  const L = locate(id), r = WIN.get(id);
  if (!L || !r) return;
  const a = document.activeElement, keys = r.el.classList.contains('front') && (!a || a === document.body || r.el.contains(a));
  ensureBody(L.ws, L.w);
  syncVisible();
  if (keys && r.term) r.term.focus();
}
function disposeBody(r) {
  if (r.term) { r.term.dispose(); r.term = null; }
  if (r.page) { r.page.dispose(); r.page = null; }
  r.vis = null;
}
function termRequest(ws, w) {
  const cmd = w.cmd === 'shell' ? 'shell' : 'claude';
  return {
    id: w.id, cmd, cwd: w.host ? w.cwd || '~' : expand(w.cwd || ws.folder), host: w.host || undefined, attach: w.attach || undefined,
    sessionId: w.sessionId || undefined, resume: cmd === 'claude' && !!w.sessionId, forkFrom: w.forkFrom || undefined,
    team: w.type === 'team', vmFolder: w.host ? ws.hostFolder || '~' : undefined,
    // the workspace agent's Claude runs with Flow's MCP server and its instructions (pty.js, src/space/agent.js)
    space: ws.agent === w ? { sessionId: w.sessionId, ws: ws.id, name: ws.name || ws.id } : undefined,
  };
}
function termOpts(ws, w) {
  const id = w.id;
  return {
    ...termRequest(ws, w),
    asleep: !!w.hibernated,
    onWake: () => { const L = locateAny(id); return L ? wakeCall(L.ws, L.w) : Promise.resolve({ ok: false, error: 'its window is gone' }); },
    onTitle: (t) => onTermTitle(id, t),
    onOpened: (res) => onTermOpened(id, res),
    onLink: (url) => openLink(id, url),
    onFocus: () => { const L = locate(id); if (L) bringFront(L.ws, L.w); },
    panesFrom: 'app',
    onExit: () => { if (window.FlowTeams) window.FlowTeams.onExit(id); },
    onMateDragStart: (pane, e) => { if (window.FlowTeams) window.FlowTeams.startPaneDrag(id, pane, e); },
    onCannot: (text) => toast(text, 5000),
    onDownload: (file) => { const L = locate(id); if (L && window.FlowFiles) window.FlowFiles.downloaded(L.ws, { state: 'completed', file, url: '' }); },
  };
}
function onTermTitle(id, t) {
  const r = WIN.get(id);
  const L = locate(id);
  if (!r || !L) return;
  const { glyph, text } = splitTitle(t);
  if (stateOfGlyph(glyph) !== stateOfGlyph(r.glyph)) { r.glyph = glyph; scheduleSidebar(); } else r.glyph = glyph;
  if (text && text !== r.osc) {
    r.osc = text;
    if (!L.w.title) renderTitle(L.ws, L.w);
    if (L.w.osc !== text) { L.w.osc = text; save(); }
    for (const [wid, h] of elsewhere) if (h.kind === 'flow' && h.id === id) { const M = locateAny(wid); if (M) renderElsewhere(M.ws, M.w); }
    scheduleSidebar();
  }
}
function onTermOpened(id, res) {
  const L = locate(id);
  if (!L || !res) return;
  // the terminal itself says why it could not start (term.js notice); no toast repeats it
  if (!res.ok) return;
  if (window.FlowTeams) window.FlowTeams.onOpened(id, res);
}
// A drop into a page, or a drag leaving it, is seen only by the page, which says so (page.js onDragDone): the shield
// over pages behind comes back, unless the drag goes on over this window within 150 ms.
let fileDragTimer = 0;
const fileDragDone = () => { clearTimeout(fileDragTimer); fileDragTimer = setTimeout(() => document.body.classList.remove('filedrag'), 150); };
function pageOpts(id, n) {
  const L = locate(id);
  return {
    id, url: (n && n.url) || '',
    tabs: L && Array.isArray(L.w.tabs) && L.w.tabs.length ? L.w.tabs : undefined,
    tab: L && L.w.tab,
    onNavigate: (nav) => { onPageNav(id, nav && nav.url); const L = locate(id); if (L) window.FlowNotes.follow(L.ws, L.w); },
    onPage: (pg) => { if (pg) window.FlowNotes.seen(pg.url, pg); },
    onMark: (text) => window.FlowNotes.onMark(id, text),
    onRedirect: (r) => { if (r) window.FlowNotes.moved(r.from, r.to); },
    nameOf: (u) => window.FlowNotes.nameOf(u),
    onClip: (text, url) => window.FlowNotes.clip(id, text, url),
    onFocus: () => { const L = locate(id); if (L) bringFront(L.ws, L.w); },
    onClose: () => { const L = locate(id); if (L) closeWin(L.ws, L.w); },
    saved: window.FlowSidebar ? window.FlowSidebar.savedHooks(id) : undefined,
    onDownload: (d) => { const L = locate(id); if (L && window.FlowFiles) window.FlowFiles.downloaded(L.ws, d); },
    onTabs: (tabs, tab) => {
      const L = locate(id);
      if (!L) return;
      L.w.tabs = tabs;
      L.w.tab = tab;
      window.FlowNotes.follow(L.ws, L.w);
      const t = WIN.get(id) && WIN.get(id).tb.querySelector('.title');
      if (t && t.textContent !== pageTitle(L.ws, L.w)) t.textContent = pageTitle(L.ws, L.w);
      scheduleSidebar();
      save();
    },
    onWheel: (w) => nav.wheel({ ...w, behind: !(WIN.get(id) && WIN.get(id).el.classList.contains('front')) }),
    onDragDone: () => fileDragDone(),
    onPinch: (p) => nav.pinch(p),
    // a link the page opens as a page, not a tab (shift-click, "Open Link in New Page"): a page window beside this one
    onOpen: (url) => { const L = locate(id); if (L) openPageWin(L.ws, url, L.w); },
    // a tab dragged off the strip or moved from its menu: a page window of its own, at the drop or beside this one
    onTabOut: (kept, pt) => { const L = locate(id); return !!L && !!openPageWin(L.ws, kept.url, L.w, null, { tabs: [kept], tab: 0 }, pt); },
    showMenu: (e, items) => showMenu(e, items),
  };
}
function onPageNav(id, url) {
  const L = locate(id);
  if (!L) return;
  const n = noteById(L.ws, L.w.noteId);
  if (!n) return;
  let changed = false;
  if (url && url !== 'about:blank' && url !== n.url) { n.url = url; changed = true; }
  if (changed) { scheduleSidebar(); save(); }
}

/* Bodies of the space on screen are visible; the rest are told they are hidden. */
function syncVisible() {
  WS.forEach((ws, i) => {
    const on = i === cur;
    ws.windows.forEach((w) => {
      const r = WIN.get(w.id);
      if (!r) return;
      const vis = on && !nav.away(ws, w);
      const h = r.term || r.page;
      if (r.vis !== vis) {
        r.vis = vis;
        if (h) h.setVisible(vis);
        window.FlowNotes.setVisible(w.id, vis);
      }
    });
  });
  markScreen();
  if (window.FlowShell && window.FlowShell.right) window.FlowShell.right.sync();
  if (window.FlowChat) window.FlowChat.sync();
  if (arranger) arranger.changed();
}
function fitSoon(ms) {
  clearTimeout(fitTimer);
  fitTimer = setTimeout(() => { WIN.forEach((r) => { if (r.term && r.vis) r.term.fit(); }); }, ms == null ? 420 : ms);
}

/* ---------- geometry ---------- */
function apply(w, pos) {
  const r = WIN.get(w.id);
  if (!r) return;
  r.cur = { x: pos.x, y: pos.y, w: pos.w, h: pos.h };
  const s = r.el.style;
  s.left = (pos.x / 100) * VW + 'px';
  s.top = (pos.y / 100) * VH + 'px';
  s.width = (pos.w / 100) * VW + 'px';
  s.height = (pos.h / 100) * VH + 'px';
  // a pin can come back with an undo or another Flow window's save, not only from arranger.js
  if (r.el.classList.contains('pinned') !== !!w.pin) r.el.classList.toggle('pinned', !!w.pin);
  groupsSoon();
}
/* A group's frame is the box around its windows: it is drawn again once whatever moved them has drawn its frame. */
let groupsFrame = 0;
function groupsSoon() {
  if (groupsFrame || !groups) return;
  groupsFrame = requestAnimationFrame(() => { groupsFrame = 0; groups.render(); if (arranger) arranger.paint(); });
}
function layout(ws) {
  if (!canvasOf(ws)) return;
  const here = ws.windows.filter((w) => !nav.away(ws, w));
  ws.windows.forEach((w) => { const el = elOf(w); if (el) el.style.display = here.includes(w) ? '' : 'none'; });
  place(ws, here);
  sizeCanvas(ws);
  groupsSoon();
}
const place = (ws, here) => here.forEach((w) => apply(w, w));
/* Columns and grid, the tiling modes the arrange control replaced (batch 8), are gone (owner, Dec 18). A workspace saved
   in one keeps the places it was shown at, as its own, in every space; the mode goes. */
function untile(ws) {
  const mode = ws.mode;
  delete ws.mode;
  if (mode !== 'columns' && mode !== 'grid') return false;
  const top = 6.6, bottom = nav.bottom(), left = 1.2, right = 98.8, gap = 1.1, vgap = 1.8;
  new Set(ws.windows.map((w) => w.zone || null)).forEach((sid) => {
    const main = ws.windows.filter((w) => (w.zone || null) === sid && w.x < 99), n = Math.max(1, main.length);
    const cols = mode === 'columns' ? n : Math.ceil(Math.sqrt(n)), rows = Math.max(1, Math.ceil(n / cols));
    const cw = (right - left - gap * (cols - 1)) / cols, rh = (bottom - top - vgap * (rows - 1)) / rows;
    main.forEach((w, k) => Object.assign(w, { x: left + (k % cols) * (cw + gap), y: top + Math.floor(k / cols) * (rh + vgap), w: cw, h: rh }));
  });
  return true;
}
/* nav's swipe draws the workspace beside the one on screen while the fingers bring it in, wherever its board sits on
   the strip: place(ws, dir) puts its board one view to that side of the one on screen, in front, and its windows show as
   they would on screen; place(ws, 0) puts it back. Nothing else changes (the screen, the views, nothing saved). */
function placeBeside(ws, dir) {
  const s = SEC.get(ws.id);
  if (!s) return;
  if (!dir) {
    s.sec.style.transform = '';
    s.sec.style.zIndex = '';
    if (WS[cur] !== ws) ws.windows.forEach((w) => { const r = WIN.get(w.id); if (r && r.vis) { r.vis = false; const h = r.term || r.page; if (h) h.setVisible(false); window.FlowNotes.setVisible(w.id, false); } });
    return;
  }
  s.sec.style.transform = `translateX(${(stripAt(WS[cur]) + dir - stripAt(ws)) * 100}%)`;
  s.sec.style.zIndex = '2';
  ws.windows.forEach((w) => {
    if (nav.away(ws, w)) return;
    ensureBody(ws, w);
    const r = WIN.get(w.id), h = r && (r.term || r.page);
    if (r && r.vis !== true) {
      r.vis = true;
      if (h) h.setVisible(true);
      window.FlowNotes.setVisible(w.id, true);
    }
  });
}
/* For nav's four fingers: the workspace beside ws, dir +1 next or -1 previous, or null. 'ws': the next top-level
   workspace, where it was last; 'space': the next one of ws's tree, depth first. A pop-out stays in its own tree. */
function besideOf(kind, ws, dir) {
  if (kind === 'ws') {
    if (SOLO) return null;
    const tops = TOPS.filter(listed), i = tops.indexOf(topOf(ws));
    return i < 0 ? null : landing(tops[i + dir]) || null;
  }
  const list = SOLO ? shown().filter(listed) : family(ws), i = list.indexOf(ws);
  return i < 0 ? null : list[i + dir] || null;
}
const layoutAll = () => shown().forEach(layout);
const contentEnd = (ws, except) => nav.contentEnd(ws, except);
const contentStart = (ws, except) => nav.contentStart(ws, except);
const sizeCanvas = (ws) => nav.sizeCanvas(ws);
const setPan = (ws, p, animate) => nav.setPan(ws, p, animate);
const edges = () => nav.edges();
function raise(ws, w) {
  ws.windows.forEach((o) => { const el = elOf(o); if (el) el.classList.toggle('front', o === w); });
  const el = w && elOf(w);
  // above every saved z of the workspace: a pop-out counts its own, so a window raised there can be ahead of this count
  z = Math.max(z, ...ws.windows.map((o) => o.z || 0));
  if (el) el.style.zIndex = ++z;
}
function bringFront(ws, w) {
  raise(ws, w);
  // already in front of every saved window: the order is unchanged, so a focus (one coming back with a restored
  // terminal) saves nothing
  if (w && ws.windows.every((o) => o === w || (o.z || 0) < (w.z || 0))) return;
  if (w && w.z !== z) { w.z = z; w.used = Date.now(); save(); }
}
function whereIs(ws, w) {
  const r = WIN.get(w.id);
  if (!r || !r.cur || ws !== WS[cur]) return '';
  const v = nav.visible(ws);
  if (r.cur.x >= v.x + v.w - 0.3) return 'off to the right';
  if (r.cur.x + r.cur.w <= v.x + 0.3) return 'off to the left';
  return '';
}
/* quiet: shown, in front and flashed, while the keys stay where they are (the left sidebar's rows keep them, so the
   arrows go on through its rows). */
function focusWin(ws, w, quiet) {
  if (!w) return;
  if (nav.away(ws, w)) { nav.focusAway(ws, w); return; }
  const r = WIN.get(w.id);
  if (!r) return;
  if (ws !== WS[cur] && shown().includes(ws)) go(WS.indexOf(ws));
  if (ws === WS[cur] && r.cur) nav.reveal(ws, r.cur);
  bringFront(ws, w);
  flash(r.el);
  if (!quiet) keysTo(ws, w, r);
}
/* The keys to w's window, as focusWin gives them, without revealing or flashing it (a title-bar click or drag). */
function keysTo(ws, w, r = WIN.get(w.id)) {
  if (!r) return;
  if (r.term) r.term.focus();
  else if (r.page) r.page.focus();
  else if (w.type === 'note') window.FlowNotes.focus(ws, w);
}
const collides = (ws, x, y, w, h) => nav.collides(ws, x, y, w, h);
const fitStartingLayout = () => nav.fitStart(WS);
const freeSpot = (ws, w, h, clear) => nav.freeSpot(ws, w, h, clear);
/* A window opened from a list or a key (the sidebar, notes): a live style's slot, else beside the window in front, else
   the free place nearest the middle of the view; nothing else moves (arranger.js, PRINCIPLES.md A4.4). */
const openSpot = (ws, type, sid = curSpace(ws)) => { const s = arranger.defaultSize(type); return arranger.slot(ws, sid, type, s) || arranger.spawnCenter(ws, sid, type, s); };
/* Moves windows of a space by dx, dy % for room opened in the space: at once (not with their own slide), or with it
   when slide is set, so windows that make way in view are seen to move. */
function moveWindows(ws, wins, dx, dy, slide) {
  wins.forEach((w) => { w.x += dx; w.y += dy; if (w.max) { w.max.x += dx; w.max.y += dy; } });
  if (!slide) track.classList.add('noanim');
  layout(ws);
  if (!slide) requestAnimationFrame(() => requestAnimationFrame(() => track.classList.remove('noanim')));
  save();
}
/* Window geometry stays nonnegative, but an edge drag may carry the camera past the old origin. Shift this board and
   its camera together only when the held item is finally left there. Nothing on screen moves. */
function keepSpaceOrigin(ws) {
  const here = [...ws.windows, ...ws.closed];
  const xs = here.map((w) => w.x).filter(Number.isFinite), ys = here.map((w) => w.y).filter(Number.isFinite);
  const left = Math.min(0, ...xs), top = Math.min(4.5, ...ys);
  if (left >= 0 && top >= 4.5) return;
  const dx = -left, dy = 4.5 - top, canvas = canvasOf(ws);
  track.classList.add('noanim');
  if (canvas) canvas.classList.remove('anim');
  void track.offsetWidth;
  here.forEach((w) => {
    if (Number.isFinite(w.x)) w.x += dx;
    if (Number.isFinite(w.y)) w.y += dy;
    if (w.max && Number.isFinite(w.max.x)) w.max.x += dx;
    if (w.max && Number.isFinite(w.max.y)) w.max.y += dy;
  });
  ws.pan = (Number.isFinite(ws.pan) ? ws.pan : 0) + dx;
  ws.panY = (Number.isFinite(ws.panY) ? ws.panY : 0) + dy;
  layout(ws);
  void track.offsetWidth;
  requestAnimationFrame(() => requestAnimationFrame(() => track.classList.remove('noanim')));
}
/* Before the first window of a board, at its top: the dock's "at the start". */
function startSpot(ws, w, h) {
  const y = nav.topRow(ws);
  return { x: contentStart(ws, null) - w - 1.5, y, w, h: Math.min(h, nav.bottom() - y) };
}
/* Past the last window of a board, at its top: the dock's "at the end". */
function endSpot(ws, w, h) {
  const y = nav.topRow(ws);
  return { x: contentEnd(ws, null) + 1.5, y, w, h: Math.min(h, nav.bottom() - y) };
}


/* ---------- renaming in place: Enter saves, Esc cancels ---------- */
let renaming = null;
function renameInline(el, value, done, kind) {
  if (renaming) renaming.finish(true);
  const old = value;
  const host = el.closest('[draggable="true"]');
  el.textContent = value;
  el.setAttribute('contenteditable', 'plaintext-only');
  el.spellcheck = false;
  el.classList.add('rn');
  if (host) host.draggable = false;
  let over = false;
  const finish = (commit) => {
    if (over) return;
    over = true;
    renaming = null;
    el.removeEventListener('keydown', key);
    el.removeEventListener('blur', blur);
    el.removeEventListener('focus', back);
    document.removeEventListener('pointerdown', touch, true);
    document.removeEventListener('keydown', touch, true);
    clearTimeout(away);
    el.removeAttribute('contenteditable');
    el.classList.remove('rn');
    if (host) host.draggable = true;
    const v = el.textContent.replace(/\s+/g, ' ').trim();
    done(commit ? v : null, old);
  };
  const key = (e) => {
    e.stopPropagation();
    if (e.key === 'Enter') { e.preventDefault(); finish(true); }
    else if (e.key === 'Escape') { e.preventDefault(); finish(false); }
  };
  /* A name being typed keeps the keys until Enter or Escape. When they leave without the owner pressing or typing
     somewhere else (a page's late focus, which the page hands back), the name ends only if they stay away. */
  let elsewhere = false, away = 0, at = null;
  const touch = (e) => { if (!el.contains(e.target)) elsewhere = true; };
  document.addEventListener('pointerdown', touch, true);
  document.addEventListener('keydown', touch, true);
  const blur = () => {
    if (elsewhere) { finish(true); return; }
    const sel = getSelection();
    at = sel.rangeCount && el.contains(sel.anchorNode) ? sel.getRangeAt(0).cloneRange() : null;
    away = setTimeout(() => finish(true), 150);
  };
  const back = () => {
    if (!away) return;
    clearTimeout(away);
    away = 0;
    if (at) { const s = getSelection(); s.removeAllRanges(); s.addRange(at); at = null; }
  };
  el.addEventListener('focus', back);
  el.addEventListener('keydown', key);
  el.addEventListener('blur', blur);
  renaming = { el, kind, finish };
  el.focus({ preventScroll: true });
  selectAll(el);
}
/* A workspace's name typed in place: a top-level one in its pill, one inside another in the pill's › part (or label,
   a sidebar row's name). */
function renamePill(ws, after) {
  // the workspace's row in the left sidebar (the shell's frame has no pills on show), brought out for the name
  renderSidebar();
  const row = !SOLO && sblist.querySelector(`.wsr[data-wsid="${CSS.escape(ws.id)}"] .l`);
  if (row) {
    const L = window.FlowShell && window.FlowShell.left;
    if (L && !L.isShown()) L.reveal();
    renameNode(ws, row, after);
    return;
  }
  const top = topOf(ws), pill = top && spacesEl.querySelector(`.sp[data-wsid="${CSS.escape(top.id)}"]`);
  const label = ws !== top ? pill && pill.querySelector('.sz') : pill && pill.querySelector('.sn');
  if (label) renameNode(ws, label, after);
}
function renameNode(ws, label, after) {
  if (!ws || !label) return;
  const inPill = spacesEl.contains(label), sub = inPill && label.classList.contains('sz');
  renameInline(label, ws.name, (v) => {
    if (v && v !== ws.name) {
      ws.name = v;
      if (after) after(v);
      save();
    }
    if (sub) label.textContent = `› ${ws.name}`;
    renderNav();
    renderSidebar();
  }, inPill ? 'pill' : 'row');
}
function renameAgent(ws, w, label) {
  renameInline(label, termTitle(w), (v) => {
    if (v !== null) {
      w.title = v;
      const r = WIN.get(w.id);
      if (r) renderTitle(ws, w);
      save();
    }
    renderSidebar();
  }, 'row');
}

/* ---------- workspaces, at any depth of the tree ---------- */
function buildWS(ws) {
  untile(ws);
  ws.pan = ws.pan || 0;
  ws.closed = ws.closed || [];
  ws.notes = ws.notes || [];
  ws.windows = ws.windows || [];
  ws.children = ws.children || [];
  const sec = document.createElement('section');
  sec.className = listed(ws) ? 'ws' : 'ws archived';
  sec.dataset.id = ws.id;
  sec.style.background = ws.bg;
  sec.style.order = String(stripAt(ws));
  sec.hidden = !listed(ws);
  sec.classList.toggle('archived', sec.hidden);
  const canvas = document.createElement('div');
  canvas.className = 'canvas';
  sec.appendChild(canvas);
  SEC.set(ws.id, { sec, canvas, rubber: 0 });
  [...ws.windows].sort((a, b) => (a.z || 0) - (b.z || 0)).forEach((w) => buildWin(ws, w));
  const top = ws.windows.reduce((a, b) => ((b.z || 0) > ((a && a.z) || 0) ? b : a), null);
  const front = (top && top.z ? top : null) || ws.windows.find((w) => w.front) || ws.windows[ws.windows.length - 1];
  // the saved order comes back as it was: a launch raises the front window on screen and saves nothing
  if (front) raise(ws, front);
  return sec;
}
function buildAll() {
  track.innerHTML = '';
  shown().forEach((ws) => track.appendChild(buildWS(ws)));
  shown().forEach((ws) => ws.windows.forEach((w) => ensureBody(ws, w)));
  layoutAll();
  syncVisible();
}
function jumpTo(i) {
  track.style.transition = 'none';
  track.style.transform = `translateX(${-stripAt(WS[i]) * 100}%)`;
  requestAnimationFrame(() => requestAnimationFrame(() => { track.style.transition = ''; }));
}
/* Shows WS[i], any workspace this window shows. The main window remembers it as the one of its tree it was last in. */
function go(i) {
  if (i < 0 || i >= WS.length || i === cur || !shown().includes(WS[i])) return false;
  // going to an archived workspace (a search result, a live-in label) brings it back from the archive
  if (!SOLO && !listed(WS[i])) window.FlowTrash.unarchive(WS[i]);
  cur = i;
  const ws = WS[i];
  if (SOLO) {
    // a pop-out shows a workspace of its tree at the view it last had there (popView), the main window's view kept
    if (!soloSeen.has(ws.id)) { soloSeen.add(ws.id); if (ws.popView) Object.assign(ws, FlowNav.viewOf(ws.popView)); }
  } else {
    const top = topOf(ws);
    if (top === ws) delete top.at;
    else top.at = ws.id;
  }
  track.style.transform = `translateX(${-stripAt(ws) * 100}%)`;
  renderNav();
  edges();
  renderSidebar();
  syncVisible();
  fitSoon(600);
  save();
  return true;
}
const goNode = (ws) => go(WS.indexOf(ws));
/* The next or previous top-level workspace, where it was last (⌃→, ⌃←, the menu, macOS's own swipe). */
function step(dir) {
  const tops = TOPS.filter(listed), i = tops.indexOf(topOf(WS[cur])), to = !SOLO && i >= 0 ? tops[i + dir] : null;
  if (!to || !goNode(landing(to))) bounce(dir);
}
/* go to the workspace a four-finger swipe has already brought onto the screen (nav.js): no slide of its own; the
   workspace on screen puts the strip back where it belongs, also without one. */
function goWs(to, o) {
  if (!(o && o.still)) return goNode(to);
  track.style.transition = 'none';
  const moved = goNode(to);
  if (!moved) track.style.transform = `translateX(${-stripAt(WS[cur]) * 100}%)`;
  requestAnimationFrame(() => requestAnimationFrame(() => { track.style.transition = ''; }));
  return moved;
}
function bounce(dir) {
  const at = -stripAt(WS[cur]) * 100, base = `translateX(${at}%)`;
  track.animate([{ transform: base }, { transform: `translateX(calc(${at}% + ${-dir * 26}px))` }, { transform: base }], { duration: 300, easing: 'ease-out' });
}
/* Pills rebuilt under a press would drop its click (the click that ends a rename, on another workspace's pill for one),
   so while the pills are pressed they are rebuilt once the press is over, as the sidebar does with its rows. */
let navPressed = false, navHeld = false, szxAt = -Infinity;
/* One pill per top-level workspace; one that will open on a workspace inside it (the one on screen, or where four
   fingers would land) says which after a ›. */
function renderNav() {
  if (renaming && renaming.kind === 'pill') {
    /* a workspace made, closed or moved while a name is typed: the pills must show it (owner, Nov 10: new workspaces
       that never showed and an × that seemed to do nothing), so the name ends as typed and the pills are made again */
    if ([...spacesEl.querySelectorAll('.sp[data-wsid]')].map((p) => p.dataset.wsid).join('\n') === TOPS.filter(listed).map((ws) => ws.id).join('\n')) return;
    renaming.finish(true);
  }
  if (navPressed) { navHeld = true; return; }
  if (SOLO) {
    const ws = WS[cur], line = pathOf(ws).slice(pathOf(WS[idx(SOLO)]).length - 1).map((n) => n.name).join(' › ');
    spacesEl.innerHTML = `<span class="sp on">${esc(line)}</span>`;
    document.title = pathOf(ws).map((n) => n.name).join(' › ');
