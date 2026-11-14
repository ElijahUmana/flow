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
    return;
  }
  const here = WS[cur], hereTop = topOf(here), many = TOPS.filter(listed).length > 1;
  const pill = (top, i) => {
    const on = top === hereTop, at = on ? here : landing(top), sub = at !== top ? at : null;
    return `<div class="sp${on ? ' on' : ''}" draggable="true" data-i="${i}" data-wsid="${esc(top.id)}"><span class="sn">${esc(top.name)}</span>${sub ? `<span class="sz">${on ? '›' : `<span class="szx" data-szx="${i}" title="back to ${esc(top.name)}">›</span>`} ${esc(sub.name)}</span>` : ''}<span class="pop" data-pop="${i}" title="open in its own window">⤢</span>${many ? `<button type="button" draggable="false" class="pillx" data-close-ws="${i}" aria-label="delete ${esc(top.name)}" title="delete ${esc(top.name)}">×</button>` : ''}</div>`;
  };
  spacesEl.innerHTML = '<div class="pills">' + TOPS.map((top, i) => (listed(top) ? pill(top, i) : '')).join('') + '</div>'
    + '<button class="addws" id="addws" title="new workspace">+</button>';
  const on = spacesEl.querySelector('.sp.on');
  if (on) on.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}
/* The top-level workspace a pill (or anything in it) stands for, by its id: a pill can be older than the list (made again
   only after a press or a name being typed), and its place in the list may by then be another workspace's. */
const pillWs = (el) => { const p = el && el.closest('.sp[data-wsid]'); return (p && TOPS.find((ws) => ws.id === p.dataset.wsid)) || null; };
const PALETTE = [
  ['#24304a', '#2f2446', '#121318'], ['#16323a', '#1d3a2f', '#10171a'], ['#3a2a17', '#33241a', '#17130f'],
  ['#33203b', '#2a1c33', '#151018'], ['#1c2a45', '#1b2f4a', '#0f131b'], ['#2b2444', '#3b2236', '#141319'],
];
/* A new empty workspace. Inside another (like), it runs where that one runs (its folder, this Mac or the VM) and has its
   look, as a sub-workspace did. */
function newNode(name, like) {
  const [a, b, c] = PALETTE[TOPS.length % PALETTE.length];
  return {
    id: newId('ws'), name, folder: like ? like.folder || '~' : '~',
    ...(like && like.host ? { host: like.host } : {}), ...(like && like.hostFolder ? { hostFolder: like.hostFolder } : {}),
    bg: like && like.bg ? like.bg : `radial-gradient(1100px 650px at 15% 10%, ${a} 0%, transparent 62%), radial-gradient(900px 600px at 90% 92%, ${b} 0%, transparent 60%), ${c}`,
    closed: [], notes: [], saved: [], windows: [], children: [],
  };
}
/* Puts a workspace made just now on the strip and shows it. */
function showNew(ws) {
  relist();
  track.appendChild(buildWS(ws));
  orderSections();
  layout(ws);
  jumpTo(cur);
  goNode(ws);
  return ws;
}
function addWorkspace(name) {
  const ws = newNode(name, null);
  TOPS.push(ws);
  return showNew(ws);
}
/* + makes the workspace right away, empty, and puts its name into rename. */
function newWorkspace() {
  if (SOLO) return null;
  const ws = addWorkspace('new workspace');
  // named, it picks up a home folder of that name; flushNow first: files.list lists only folders of the saved state
  renamePill(ws, (name) => {
    if (!window.FlowWsMenu || ws.folder !== '~') return;
    flushNow().then(() => window.FlowWsMenu.folderFor(name)).then((f) => { if (f && ws.folder === '~') { ws.folder = f; renderSidebar(); save(); } },
      (err) => console.error('could not pick up the new workspace\'s folder', err));
  });
  return ws;
}
/* A new workspace inside parent, last among the ones already there; Flow goes there and its name opens for typing (in
   the pill, as + does for a workspace). The tree changes only in the main window. */
function addChild(parent, rename = true) {
  if (SOLO || !parent || !WS.includes(parent)) return null;
  const ws = newNode('new workspace', parent);
  parent.children.push(ws);
  showNew(ws);
  if (rename) renamePill(ws);
  return ws;
}
/* Reorders or nests (the sidebar's drag): ws becomes parentId's child (null: top level) at index, counted among that
   parent's children as they are before the move. False when the tree refuses it (into itself or below itself). */
function moveNode(ws, parentId, index) {
  if (SOLO || !ws || !FlowTree.move(TOPS, ws.id, parentId == null ? null : parentId, index)) return false;
  relist();
  jumpTo(cur);
  renderNav();
  renderSidebar();
  save();
  return true;
}
async function popOut(wsId, frame) {
  try {
    await flushPages();
  } catch (err) {
    console.error('could not save before opening a window', err);
    toast('could not save, so the new window did not open', 4000);
    return;
  }
  flow.openWindow('solo=' + encodeURIComponent(wsId), frame);
}


/* ---------- undo for the board (owner, Nov 7: "undo say whatever last action that was say taken and it sort of like
   auto repalys that back") ---------- */
/* ⌘Z and ⇧⌘Z, and Edit > Undo and Redo, take back and put again what the hands last did to the board: a window moved,
   resized, filled, parked, made, closed, reopened, sent to another workspace, an arrange. The screen goes back to the
   workspace it was done in, the view to where it was unless the owner moved it since, and the windows
   glide there, so the undo is seen. A step covers only the windows and notes it changed. Typing since then (a note, a
   field, a terminal) keeps ⌘Z for the text, and a workspace closed since keeps it for that (the silent undo above). A
   page that has the keys undoes in itself: main sends Edit > Undo to it. Kept for this window's run. */
const BOARD_STEPS = 50;
const boardPast = [], boardFuture = [];
let boardDepth = 0, boardReplaying = false, editAt = -Infinity, boardLast = { t: -Infinity, by: '' };
const boardGeo = (w) => ({ x: w.x, y: w.y, w: w.w, h: w.h, max: w.max ? { ...w.max } : null, pin: !!w.pin });
const boardView = (ws) => ({ pan: ws.pan || 0, panY: ws.panY || 0, zoom: ws.zoom || 1 });
const boardArrange = (o) => JSON.stringify((o && o.arrange) || null);
/* The board an arrange record key names: on the tree each workspace node keeps its own arrange record. */
const boardHolder = (key) => WS.find((x) => x.id === key.split('\u0000')[0]) || null;
const boardWinKey = (e) => (e ? JSON.stringify([e.ws, e.list, e.g], (_k, v) => (typeof v === 'number' ? Math.round(v * 1000) / 1000 : v)) : '');
const boardNoteKey = (e) => (e ? JSON.stringify([e.ws, e.parent]) : '');
const boardZoneKey = (ws) => JSON.stringify((ws.zones || []).map((zn) => [zn.id, zn.parent || null]));
function boardSnap() {
  const wins = new Map(), notes = new Map(), views = new Map(), arranges = new Map(), zones = new Map();
  WS.forEach((ws) => {
    const note = (w) => (w.noteId ? noteById(ws, w.noteId) || null : null);
    ws.windows.forEach((w, i) => wins.set(w.id, { ws: ws.id, list: 'windows', i, g: boardGeo(w), ref: w, note: note(w) }));
    ws.closed.forEach((w, i) => wins.set(w.id, { ws: ws.id, list: 'closed', i, g: boardGeo(w), ref: w, note: null }));
    ws.notes.forEach((n, i) => notes.set(n.id, { ws: ws.id, i, parent: n.parent || null, ref: n }));
    views.set(ws.id, boardView(ws));
    arranges.set(ws.id, boardArrange(ws));
    if (Array.isArray(ws.zones)) zones.set(ws.id, { key: boardZoneKey(ws), list: ws.zones.slice() });
  });
  return { wins, notes, views, arranges, zones, cur: WS[cur] ? WS[cur].id : null };
}
/* Runs one board action as one step. before: taken earlier, for an action that starts before it is known to be one
   (a drag, a resize). Actions inside another, or an undo replaying, are part of that one. */
function board(fn, before) {
  if (boardReplaying || boardDepth) return fn();
  const was = before || boardSnap();
  boardDepth++;
  try { return fn(); } finally { boardDepth--; boardDone(was); }
}
function boardDone(before) {
  const after = boardSnap(), changed = (a, b, key) => [...new Set([...a.keys(), ...b.keys()])].filter((id) => key(a.get(id)) !== key(b.get(id)));
  const wins = changed(before.wins, after.wins, boardWinKey), notes = changed(before.notes, after.notes, boardNoteKey);
  const arranges = changed(before.arranges, after.arranges, (a) => a || 'null'), zones = changed(before.zones, after.zones, (z) => (z ? z.key : ''));
  if (!wins.length && !notes.length && !arranges.length && !zones.length) return;
  const keep = (s) => ({ ...s, wins: new Map(wins.filter((id) => s.wins.has(id)).map((id) => [id, s.wins.get(id)])),
    notes: new Map(notes.filter((id) => s.notes.has(id)).map((id) => [id, s.notes.get(id)])) });
  boardPast.push({ before: keep(before), after: keep(after), wins, notes, arranges, zones, t: performance.now() });
  if (boardPast.length > BOARD_STEPS) boardPast.shift();
  boardFuture.length = 0;
}
/* The next undo (or redo) is the board's when it has a step, unless the keys are in text typed in since that step (the
   text's own undo comes first there) or a workspace closed since then can still come back. */
function boardTurn(stack) {
  const top = stack[stack.length - 1];
  if (!top || dragging || closingNow()) return false;
  if (workspaceClosedAt > top.t && workspaceUndoReady()) return false;
  // space cut or added since (nav's own ⌘Z, the newer action) goes back first
  if (stack === boardPast && nav.spaceUndoReady(top.t)) return false;
  return top.t > editAt || !isEditingTarget(document.activeElement);
}
/* by: 'key' or 'menu'. One ⌘Z can reach this window both as a key and as Edit > Undo: the second is the same press. */
function boardStep(back, by) {
  const now = performance.now();
  if (boardLast.by && boardLast.by !== by && now - boardLast.t < 400) return true;
  if (back && !dragging && !closingNow()) {
    // the space cut or added and the closed workspace keep their own undo; the newest of them and the board's step goes
    // back first, and the keys in text keep the press only when something was typed there since (the board's rule)
    const top = boardPast[boardPast.length - 1], topT = top ? top.t : -Infinity;
    const closed = workspaceUndoReady() ? workspaceClosedAt : -Infinity, inText = isEditingTarget(document.activeElement);
    if (nav.spaceUndoReady(Math.max(topT, closed)) && (nav.spaceUndoReady(editAt) || !inText)) {
      undoSpace();
      boardLast = { t: performance.now(), by };
      return true;
    }
    if (closed > topT && (closed > editAt || !inText)) {
      undoWorkspaceClose();
      boardLast = { t: performance.now(), by };
      return true;
    }
  }
  const from = back ? boardPast : boardFuture, to = back ? boardFuture : boardPast;
  let rec = null;
  while (boardTurn(from)) {
    const r = from.pop();
    rec = boardLive(r, back ? r.after : r.before);
    if (rec) break;
  }
  if (!rec) return false;
  boardReplaying = true;
  try {
    boardApply(rec, back ? rec.before : rec.after, back ? rec.after : rec.before);
  } catch (err) {
    console.error('could not undo that on the board', err);
  } finally {
    boardReplaying = false;
  }
  rec.t = performance.now();
  to.push(rec);
  boardLast = { t: rec.t, by };
  return true;
}
/* The part of step r still as it left it (O, the side it left): a window closed, deleted or moved again since stays as
   it is now. null when nothing of it is. */
function boardLive(r, O) {
  const live = { ...r, wins: r.wins.filter((id) => boardNowWin(id) === boardWinKey(O.wins.get(id))),
    notes: r.notes.filter((id) => boardNowNote(id) === boardNoteKey(O.notes.get(id))),
    arranges: r.arranges.filter((k) => boardArrange(boardHolder(k)) === O.arranges.get(k)),
    zones: r.zones.filter((id) => { const ws = WS.find((x) => x.id === id); return !!ws && boardZoneKey(ws) === O.zones.get(id).key; }) };
  return live.wins.length || live.notes.length || live.arranges.length || live.zones.length ? live : null;
}
/* One given step taken back, the newest or an older one (the agent panel's undo on an action row): what is still as it
   left it goes back, and steps after it stay as they are. The newest can then be put again with ⇧⌘Z, as after ⌘Z. */
function boardUndo(r) {
  const i = boardPast.indexOf(r);
  if (i < 0 || dragging || closingNow()) return false;
  boardPast.splice(i, 1);
  const rec = boardLive(r, r.after);
  if (!rec) return false;
  boardReplaying = true;
  try {
    boardApply(rec, rec.before, rec.after);
  } catch (err) {
    console.error('could not undo that on the board', err);
  } finally {
    boardReplaying = false;
  }
  if (i === boardPast.length) {
    rec.t = performance.now();
    boardFuture.length = 0;
    boardFuture.push(rec);
  }
  return true;
}
/* A plain note made by the step and written in since stays when the step is undone; a page's note goes or stays with
   its window as closing decides (dropPageNote). */
const boardKeepsNote = (n) => n.kind === 'page' || !!n.titleSet || !!(n.body && n.body.trim());
function boardPutGeo(ws, w, g) {
  Object.assign(w, { x: g.x, y: g.y, w: g.w, h: g.h });
  w.max = g.max ? { ...g.max } : null;
  if (g.pin) w.pin = true;
  else delete w.pin;
  const r = WIN.get(w.id);
  if (r) r.cur = null;
}
function boardNowWin(id) {
  const f = boardFind(id);
  return f && f.list !== 'held' ? boardWinKey({ ws: f.ws.id, list: f.list, g: boardGeo(f.w) }) : '';
}
function boardNowNote(id) {
  for (const ws of WS) { const n = noteById(ws, id); if (n) return boardNoteKey({ ws: ws.id, parent: n.parent || null }); }
  return '';
}
function boardFind(id) {
  for (const ws of WS) {
    let i = ws.windows.findIndex((w) => w.id === id);
    if (i >= 0) return { ws, list: 'windows', i, w: ws.windows[i] };
    i = ws.closed.findIndex((w) => w.id === id);
    if (i >= 0) return { ws, list: 'closed', i, w: ws.closed[i] };
  }
  const h = HELD.find((x) => x.w.id === id);
  return h ? { ws: h.ws, list: 'held', h, w: h.w } : null;
}
/* Puts the board as S has it for the step's windows and notes; O is the other side, what is there now if nothing
   moved since. */
function boardApply(rec, S, O) {
  const wsOf = (id) => WS.find((x) => x.id === id) || null;
  const touched = new Set(), back = [];
  rec.arranges.forEach((k) => { const o = boardHolder(k), a = S.arranges.get(k); if (!o) return; if (a && a !== 'null') o.arrange = JSON.parse(a); else delete o.arrange; });
  // sub-workspaces made or removed by the step, before the windows that go into them or come out of them
  rec.zones.forEach((id) => {
    const ws = wsOf(id), zs = S.zones.get(id);
    if (!ws || !zs) return;
    if (ws.at && !zs.list.some((zn) => zn.id === ws.at)) showSpace(ws, null);
    ws.zones = zs.list.slice();
    touched.add(ws);
  });
  if (rec.zones.length) renderNav();
  // notes first, so a window coming back finds its note
  const noteAt = (id) => { for (const ws of WS) { const i = ws.notes.findIndex((n) => n.id === id); if (i >= 0) return { ws, i, n: ws.notes[i] }; } return null; };
  rec.notes.forEach((id) => {
    const t = S.notes.get(id), now = noteAt(id), to = t && wsOf(t.ws), n = now ? now.n : (t || O.notes.get(id)).ref;
    if (!t && boardKeepsNote(n)) return;
    if (t) { if (t.parent) n.parent = t.parent; else delete n.parent; }
    if (now && now.ws === to) return;
    if (now) now.ws.notes.splice(now.i, 1);
    if (to) to.notes.splice(Math.min(t.i, to.notes.length), 0, n);
  });
  rec.wins.forEach((id) => {
    const t = S.wins.get(id), now = boardFind(id), to = t && wsOf(t.ws);
    if (!to) {
      // made by the step: it closes as the red light closes it (a terminal goes to the closed list, its session on)
      if (now && now.list === 'windows') { closeWin(now.ws, now.w); touched.add(now.ws); }
      return;
    }
    const w = now ? now.w : t.ref;
    if (now && now.list === 'windows' && now.ws === to && t.list === 'windows') {
      boardPutGeo(to, w, t.g);
      touched.add(to);
      back.push({ ws: to, w });
      return;
    }
    if (now && now.list === 'windows' && t.list === 'windows') { now.ws.windows.splice(now.i, 1); touched.add(now.ws); }
    else if (now && now.list === 'windows') { removeWindow(now.ws, w); touched.add(now.ws); }
    else if (now && now.list === 'closed') now.ws.closed.splice(now.i, 1);
    else if (now && now.list === 'held') {
      const h = now.h;
      HELD.splice(HELD.indexOf(h), 1);
      clearTimeout(h.timer);
      if (t.list === 'windows' && h.ws === to) { h.r.el.classList.replace('held', 'win'); WIN.set(id, h.r); }
      else { disposeBody(h.r); h.r.el.remove(); }
    }
    boardPutGeo(to, w, t.g);
    if (t.list === 'closed') { to.closed.splice(Math.min(t.i, to.closed.length), 0, w); touched.add(to); return; }
    // a window coming back whose note went after the step (a closed page's, once its site was done saving)
    const nt = t.note || (O.wins.get(id) && O.wins.get(id).note);
    if (w.noteId && !noteById(to, w.noteId) && nt && !noteAt(w.noteId)) to.notes.unshift(nt);
    to.windows.splice(Math.min(t.i, to.windows.length), 0, w);
    touched.add(to);
    back.push({ ws: to, w });
  });
  touched.forEach((ws) => {
    const canvas = canvasOf(ws);
    ws.windows.forEach((w) => {
      const r = WIN.get(w.id);
      if (!canvas) { if (r) { disposeBody(r); r.el.remove(); WIN.delete(w.id); } return; }
      if (!r) { buildWin(ws, w).classList.add('pop-in'); ensureBody(ws, w); return; }
      if (r.el.parentElement !== canvas) {
        canvas.appendChild(r.el);
        if (r.page) { r.page.dispose(); r.page = null; r.vis = null; }
        ensureBody(ws, w);
      }
    });
    layout(ws);
  });
  // the screen where the step was done: its workspace, and its view unless the owner moved it since
  const there = wsOf(S.cur);
  if (there && WS[cur] !== there) go(WS.indexOf(there));
  const ws = WS[cur], sv = ws && S.views.get(ws.id), ov = ws && O.views.get(ws.id);
  syncVisible();
  const live = ws && boardView(ws);
  const same = (a, b) => !!a && !!b && Math.abs(a.pan - b.pan) < 0.01 && Math.abs(a.panY - b.panY) < 0.01 && Math.abs(a.zoom - b.zoom) < 0.0001;
  const seen = back.filter((x) => x.ws === ws && WIN.get(x.w.id));
  if (sv && same(live, ov)) {
    ws.panY = sv.panY;
    ws.zoom = sv.zoom;
    nav.setPan(ws, (sv.pan / 100) * VW, true);
  } else if (seen.length) {
    const x = Math.min(...seen.map((s) => s.w.x)), y = Math.min(...seen.map((s) => s.w.y));
    nav.reveal(ws, { x, y, w: Math.max(...seen.map((s) => s.w.x + s.w.w)) - x, h: Math.max(...seen.map((s) => s.w.y + s.w.h)) - y });
  }
  seen.forEach((s) => flash(WIN.get(s.w.id).el));
  if (seen.length) bringFront(ws, seen[seen.length - 1].w);
  fitSoon();
  renderSidebar();
  save();
}
/* ⌘Z and ⇧⌘Z before anything else has them (a note's or a terminal's own keys), when the board's step is the newest. */
function boardKey(e) {
  if (!e.metaKey || e.altKey || e.ctrlKey || e.key.toLowerCase() !== 'z') return;
  if (!boardStep(!e.shiftKey, 'key')) return;
  e.preventDefault();
  e.stopImmediatePropagation();
}

/* ---------- window actions ---------- */
function addWindow(ws, w, at) {
  // never smaller than the smallest of use, whatever placed it (a page window 0 wide drew as a 2 px line: owner, Nov 10)
  const m = nav.ofUse(w.type);
  if (!(w.w >= m.w)) w.w = m.w;
  if (!(w.h >= m.h)) w.h = m.h;
  if (at == null) ws.windows.push(w);
  else ws.windows.splice(at, 0, w);
  const el = buildWin(ws, w);
  ensureBody(ws, w);
  layout(ws);
  el.classList.add('pop-in');
  bringFront(ws, w);
  syncVisible();
  save();
  return w;
}
function removeWindow(ws, w) {
  const r = WIN.get(w.id);
  window.FlowNotes.detach(w.id);
  if (r) { disposeBody(r); r.el.remove(); WIN.delete(w.id); }
  const i = ws.windows.indexOf(w);
  if (i >= 0) ws.windows.splice(i, 1);
  layout(ws);
}
/* Quitting, or closing this window, while pages here guard unsaved typing (main waits and names them): nothing is
   asked and nothing comes into view; it goes on at once (owner, Nov 1 20:47). */
function onUnsavedPages({ action } = {}) {
  flow.closeAnyway(action);
}
/* The red light and ⌘W on a page's last tab: a page guarding unsaved changes asks Leave or Stay first. */
function closeAsked(ws, w) {
  const r = WIN.get(w.id);
  if (!r || !r.page) { closeWin(ws, w); return; }
  r.page.confirmClose().then((ok) => { if (ok && locate(w.id)) closeWin(ws, w); }, (err) => {
    console.error(`could not ask ${w.id}'s page before closing it`, err);
    toast(`could not close ${winTitle(ws, w)}: ${(err && err.message) || 'no reason given'}`, 5000);
  });
}
function closeWin(ws, w) {
  return board(() => closeWinNow(ws, w));
}
function closeWinNow(ws, w) {
  const r = w.type === 'page' && WIN.get(w.id), was = { x: w.x, y: w.y, w: w.w, h: w.h }, sid = w.zone || null;
  const front = !!(elOf(w) && elOf(w).classList.contains('front'));
  if (r && r.page) holdWin(ws, w, r);
  else removeWindow(ws, w);
  if (arranger) {
    arranger.gap(ws, sid, was);
    // the keys go to the window in front before it, or the nearest one in view; the view stays (PRINCIPLES.md A5.4)
    const next = front && ws === WS[cur] && sid === curSpace(ws) ? arranger.nextFocus(ws, sid, was) : null;
    if (next) { bringFront(ws, next); keysTo(ws, next); }
  }
  w.max = null;
  if (isTerm(w)) {
    ws.closed.push(w);
  } else if (w.type === 'page' && !(r && r.page)) {
    dropPageNote(ws, w);
  }
  renderSidebar();
  save();
}
const dropPageNote = (ws, w) => {
  const n = noteById(ws, w.noteId);
  if (n && (!n.url || window.FlowNotes.unused(ws, w))) ws.notes.splice(ws.notes.indexOf(n), 1);
};
/* A page window leaves at once when it closes. If its site guards unsaved typing (Docs, Gmail), it stays in the
   document, hidden, for 10 s so the site can finish saving (a webview dies when it leaves the document), and ⇧⌘T in
   that time brings it back as it was (owner, Nov 1 20:47; lead, Nov 2). */
const HELD = [];
function holdWin(ws, w, r) {
  const h = { ws, w, r, at: ws.windows.indexOf(w), timer: 0 };
  WIN.delete(w.id);
  if (h.at >= 0) ws.windows.splice(h.at, 1);
  r.el.classList.replace('win', 'held');
  HELD.push(h);
  layout(ws);
  r.page.guarded().then((yes) => {
    if (!HELD.includes(h)) return;
    if (yes) h.timer = setTimeout(() => dropHeld(h), 10000);
    else dropHeld(h);
  }, (err) => {
    console.error(`could not ask ${w.id}'s page about unsaved typing`, err);
    dropHeld(h);
  });
}
function dropWorkspaceHeld(ws) {
  const gone = new Set(subtree(ws));
  for (const h of HELD.filter((x) => gone.has(x.ws))) dropHeld(h);
}
function dropHeld(h) {
  const i = HELD.indexOf(h);
  if (i < 0) return;
  HELD.splice(i, 1);
  clearTimeout(h.timer);
  window.FlowNotes.detach(h.w.id);
  disposeBody(h.r);
  h.r.el.remove();
  dropPageNote(h.ws, h.w);
  renderSidebar();
  save();
}
function reopenHeld() {
  const h = HELD.pop();
  if (!h) return false;
  clearTimeout(h.timer);
  h.r.el.classList.replace('held', 'win');
  WIN.set(h.w.id, h.r);
  h.ws.windows.splice(Math.max(0, Math.min(h.at, h.ws.windows.length)), 0, h.w);
  layout(h.ws);
  focusWin(h.ws, h.w);
  renderSidebar();
  save();
  return true;
}
function reopen(ws, wid) {
  board(() => reopenNow(ws, wid));
}
function reopenNow(ws, wid) {
  const i = ws.closed.findIndex((w) => w.id === wid);
  if (i < 0) return;
  const w = ws.closed.splice(i, 1)[0];
  // back where it was, at its own size; a record with no place of its own takes a free spot (lead, browse r6), and so
  // does one whose place is taken while nothing may make way
  const placed = [w.x, w.y, w.w, w.h].every((n) => Number.isFinite(n));
  // back where it was, or the free place nearest it if something is there now; nothing makes way (PRINCIPLES.md A4.6)
  Object.assign(w, placed ? arranger.spawnBack(ws, null, w) : arranger.spawnCenter(ws, null, w.type, { w: w.w || 36, h: w.h || 44 }));
  addWindow(ws, w, null);
  focusWin(ws, w);
  renderSidebar();
}
/* The sidebar's × on an agent, shell or team, open or closed: its window goes and its session ends; a team's own
   teammates end with it. An attached VM session Flow did not start only loses Flow's connection (pty.kill). */
async function endAgent(ws, wid) {
  if (closingNow()) return;
  const w = findWin(ws, wid) || ws.closed.find((x) => x.id === wid);
  if (!w) return;
  const all = [w, ...(w.type === 'team' ? [...ws.windows, ...ws.closed].filter((m) => m.mate && m.mate.lead === w.id) : [])];
  const title = termTitle(w);
  // the click shows its result at once and the sessions end behind it; one that can't end comes back, closed
  const ended = all.map((x) => {
    const kept = window.FlowNotes.keep(ws, x), open = ws.windows.includes(x);
    if (open) removeWindow(ws, x);
    else ws.closed.splice(ws.closed.indexOf(x), 1);
    return { w: x, kept, open };
  });
  renderSidebar();
  save();
  if ((w.cmd === 'claude' && w.sessionId) || w.cmd === 'shell') toast(`ended ${title}`, UNDO_END_MS, { label: 'undo', run: () => unend(ws, ended) });
  for (const e of ended) if (e.w.hibernated) forgetLater(e.w);
  const failed = [];
  await Promise.all(ended.map(async (e) => {
    const k = flow.term.kill(e.w.id, remoteOpts(e.w));
    ending.set(e.w.id, k);
    try {
      await k;
    } catch (err) {
      console.error(`could not end ${e.w.id}`, err);
      failed.push(err);
      if (WS.includes(ws) && !ws.closed.includes(e.w) && !findWin(ws, e.w.id)) {
        if (e.kept) window.FlowNotes.take(e.w.sessionId);
        ws.closed.push(e.w);
      }
    } finally {
      if (ending.get(e.w.id) === k) ending.delete(e.w.id);
    }
  }));
  if (failed.length) {
    renderSidebar();
    save();
    toast(`could not end ${title}: ${(failed[0] && failed[0].message) || 'no reason given'}`, 5000);
  }
}
/* Undo after ending an agent, a shell or a team: what was open opens again where it was, resuming its conversation
   (or a shell in its folder) once its end has settled; what was closed comes back closed. */
function unend(ws, ended) {
  if (!WS.includes(ws)) return;
  const ids = openSessionIds();
  for (const { w, kept, open } of ended) {
    if ((w.sessionId && ids.has(w.sessionId)) || findWin(ws, w.id) || ws.closed.includes(w)) continue;
    if (kept) window.FlowNotes.take(w.sessionId);
    ws.closed.push(w);
    // the toast's own undo, not a step of the board's
    if (open) reopenNow(ws, w.id);
  }
  renderSidebar();
  save();
}

/* ---------- hibernating (batch 29) ---------- */
/* Owner, Nov 23: agents in a workspace not in use stop using memory and come back exactly as they were. A local Claude
   window of a workspace not on screen for ui.hibernateMin minutes (View > Hibernate Away Workspaces; 5 when unset, 0
   never) hibernates: main ends its Claude and everything it started and keeps what brings it back (pty.js); the window
   stays where and as it was, with w.hibernated = { at } and its terminal asleep until a double-click or its menu wakes
   it. Busy ones are refused by main and tried again at the next check, saying nothing. The main window runs the check; a
   workspace with any of its spaces in a pop-out is on screen. */
const HIBERNATE_CHECK_MS = 30000;
const UNDO_END_MS = 8000;   // endAgent's toast: its undo brings an ended window back
const sleepable = (w) => w.type === 'term' && w.cmd === 'claude' && !w.host && !w.attach && !w.mate;
const sleepers = (ws) => [...ws.windows, ...ws.closed, ...agentOf(ws)].filter((w) => sleepable(w) && !w.hibernated && !w.awake);
let hibernateTest = null;   // __flow.hibernateAfter(ms): a test's delay, with a check every second
let hibernateTimer = 0, hibernateRunning = false;
const leftAt = new Map();   // workspace id -> when it was last on screen
let popped = new Set();     // ids of workspaces open in a pop-out (each with every workspace inside it)
const sleeping = new Map(), wakings = new Map();   // window id -> its hibernate or wake on the way
function locateAny(id) {
  for (const ws of WS) {
    const w = findWin(ws, id) || ws.closed.find((x) => x.id === id) || agentOf(ws).find((x) => x.id === id);
    if (w) return { ws, w };
  }
  return null;
}
const onScreen = (ws) => WS[cur] === ws || pathOf(ws).some((n) => popped.has(n.id));
function markScreen() {
  if (SOLO) return;
  const now = Date.now();
  for (const ws of WS) {
    if (onScreen(ws)) leftAt.delete(ws.id);
    else if (!leftAt.has(ws.id)) leftAt.set(ws.id, now);
  }
}
function hibernateDelay() {
  if (hibernateTest != null) return hibernateTest;
  const m = Number.isFinite(ui.hibernateMin) && ui.hibernateMin >= 0 ? ui.hibernateMin : 5;
  return m ? m * 60000 : null;
}
/* { ok, reason? }: main's answer, or why it was not asked. One on the way per window. byHand: the owner asked (pty). */
function hibernateWin(ws, w, byHand) {
  if (sleeping.has(w.id)) return sleeping.get(w.id);
  const why = !sleepable(w) ? 'not a claude window on this mac' : w.hibernated ? 'hibernated already' : w.awake ? 'kept awake'
    : closingNow() ? 'a workspace is closing' : '';
  if (why) return Promise.resolve({ ok: false, reason: why });
  const p = flow.term.hibernate(w.id, { byHand: !!byHand }).then((r) => {
    if (!r || !r.ok) return { ok: false, reason: (r && r.reason) || 'no answer' };
    w.hibernated = { at: r.at };
    // the conversation its Claude held, which /resume or /clear can have changed
    if (r.sessionId && r.sessionId !== w.sessionId) w.sessionId = r.sessionId;
    if (!locateAny(w.id)) forgetLater(w);
    renderSidebar();
    save();
    return { ok: true };
  }, (err) => {
    console.error(`could not hibernate ${termTitle(w)}`, err);
    return { ok: false, reason: String((err && err.message) || err) };
  });
  sleeping.set(w.id, p);
  p.then(() => sleeping.delete(w.id));
  return p;
}
/* Main's wake of one window, { ok, error? }; woken, it keeps no mark. */
function wakeCall(ws, w) {
  if (wakings.has(w.id)) return wakings.get(w.id);
  if (closingNow()) return Promise.resolve({ ok: false, error: 'a workspace is closing' });
  const t = WIN.get(w.id) && WIN.get(w.id).term;
  const p = flow.term.wake(w.id, { sessionId: w.sessionId, cwd: expand(w.cwd || ws.folder), forkFrom: w.forkFrom, cols: t ? t.cols : 0, rows: t ? t.rows : 0,
    space: termRequest(ws, w).space }).then((r) => {
    // retry: its conversation is live elsewhere and its launcher cannot open it beside that; the window waits, framed
    if (!r || !r.ok) return { ok: false, error: (r && r.error) || 'no answer', ...(r && r.retry ? { retry: true } : {}) };
    if (w.hibernated) {
      delete w.hibernated;
      renderSidebar();
      save();
    }
    return { ok: true };
  }, (err) => {
    console.error(`could not wake ${termTitle(w)}`, err);
    return { ok: false, error: String((err && err.message) || err) };
  });
  wakings.set(w.id, p);
  p.then(() => wakings.delete(w.id));
  return p;
}
/* ---------- live elsewhere (owner, Dec 17): a window whose conversation another claude holds opens and wakes as any
   other, framed, with where the conversation is live and a branch that continues it here ---------- */
const elsewhere = new Map();   // window id -> its holder, { kind: 'flow', id } or { kind: 'outside' } (main's term:held)
const branching = new Set();   // window ids whose branch is on its way
/* What the frame says (owner, Dec 17 21:20): a Flow window by its workspace (by the workspaces it is inside first, for
   one inside another) and its title; a claude outside Flow by the app it runs in and its folder when that is not this
   window's, or by its pid when its app cannot be told; one on a VM window's host by the host and its tmux session.
   { text, to }: to, a click goes there. */
function holderLabel(h) {
  if (h.kind === 'flow') {
    const L = h.id ? locateAny(h.id) : null;
    if (!L) return { text: 'live in another Flow window', to: false };
    return { text: `live in ${[...pathOf(L.ws).map((n) => n.name), `"${termTitle(L.w)}"`].join(' › ')}`, to: true };
  }
  if (h.kind === 'host') return { text: `live on ${h.host}${h.session ? ` in tmux ${h.session}` : ''}`, to: false };
  if (h.app) return { text: `live in ${h.app}${h.folder ? ` at ${tilde(h.folder)}` : ''}`, to: !!h.front };
  return { text: `live in a Claude outside Flow${h.pid ? ` (pid ${h.pid})` : ''}`, to: false };
}
/* The frame: the window's border, and under its title bar a strip saying where the conversation is live (a click goes
   there when that is a Flow window) with branch. Plain claude windows only: teams and teammates have their own links. */
function renderElsewhere(ws, w) {
  const r = WIN.get(w.id);
  if (!r) return;
  const h = isTerm(w) && w.type !== 'team' && !w.mate ? elsewhere.get(w.id) : null;
  r.el.classList.toggle('elsewhere', !!h);
  if (!h) {
    if (r.lebar) { r.lebar.remove(); r.lebar = null; r.lebarHTML = ''; }
    return;
  }
  if (!r.lebar) {
    r.lebar = document.createElement('div');
    r.lebar.className = 'lebar';
    r.tb.after(r.lebar);
  }
  const label = holderLabel(h);
  const html = `<span class="lew${label.to ? ' to' : ''}" data-le="jump">${esc(label.text)}</span>` +
    `<button data-le="branch"${branching.has(w.id) ? ' disabled' : ''}>branch</button>`;
  if (r.lebarHTML !== html) { r.lebar.innerHTML = html; r.lebarHTML = html; }
}
/* main's term:held for one window: its frame, and the conversation its claude holds now, which a branch changes (the
   main window keeps it, as keepLiveSessions does for local windows; this also covers a VM window's) */
function onHeld(id, holder, info) {
  if (holder) elsewhere.set(id, holder);
  else elsewhere.delete(id);
  const L = locateAny(id);
  if (L) {
    const w = L.w, sid = info && typeof info.sessionId === 'string' ? info.sessionId.toLowerCase() : '';
    if (!SOLO && sid && sid !== w.sessionId && isTerm(w) && w.type !== 'team' && !w.mate && !w.attach && !w.hibernated) {
      w.sessionId = sid;
      w.cmd = 'claude';
      w.resume = true;
      save();
      renderSidebar();
    }
    renderElsewhere(L.ws, w);
  }
  // a frame naming this window says its title
  for (const [wid, h] of elsewhere) if (h.kind === 'flow' && h.id === id && wid !== id) { const M = locateAny(wid); if (M) renderElsewhere(M.ws, M.w); }
}
function jumpToHolder(w) {
  const h = elsewhere.get(w.id);
  if (h && h.kind === 'outside' && h.front) {
    flow.term.front(w.id).then((r) => { if (!r || !r.ok) toast(`could not bring ${h.app} forward: ${(r && r.reason) || 'no answer'}`, 6000); },
      (err) => toast(`could not bring ${h.app} forward: ${(err && err.message) || err}`, 6000));
    return;
  }
  const L = h && h.kind === 'flow' && h.id ? locateAny(h.id) : null;
  if (!L) return;
  const wi = WS.indexOf(L.ws);
  if (!SOLO && wi !== cur) go(wi);
  if (L.ws.closed.includes(L.w)) reopen(L.ws, L.w.id);
  else focusWin(L.ws, L.w);
}
/* Branch: main types /branch into the window's claude, or, when its launcher cannot open the conversation beside its
   holder (so nothing runs here), the window starts its claude as a fork of it. Nothing else ends. */
function branchHere(ws, w) {
  if (branching.has(w.id)) return;
  branching.add(w.id);
  renderElsewhere(ws, w);
  flow.term.branch(w.id).then((r) => {
    const L = locateAny(w.id);
    if (!r || !r.ok) { toast(`did not branch ${termTitle(w)}: ${(r && r.reason) || 'no answer'}`, 8000); return; }
    if (!L) return;
    if (r.fork) return forkHere(L.ws, L.w);
    if (r.sessionId && r.sessionId !== L.w.sessionId) { L.w.sessionId = r.sessionId; L.w.resume = true; save(); renderSidebar(); }
  }, (err) => toast(`did not branch ${termTitle(w)}: ${(err && err.message) || err}`, 8000)).finally(() => {
    branching.delete(w.id);
    const L = locateAny(w.id);
    if (L) renderElsewhere(L.ws, L.w);
  });
}
/* The window's claude starts as a fork of the conversation it showed (a new conversation of its own, forkFrom), from
   a fresh body; a hibernated one gives up its record first, so the fork is not woken as the old conversation. */
async function forkHere(ws, w) {
  if (!w.sessionId) return;
  w.forkFrom = w.sessionId;
  w.sessionId = uuid();
  w.resume = true;
  elsewhere.delete(w.id);
  if (w.hibernated) {
    delete w.hibernated;
    await flow.term.forget(w.id).catch((err) => console.error(`could not drop the hibernation record of ${termTitle(w)}`, err));
  }
  save();
  const r = WIN.get(w.id);
  if (r && r.term) {
    disposeBody(r);
    ensureBody(ws, w);
    syncVisible();
  }
  renderElsewhere(ws, w);
  renderSidebar();
}
/* A terminal mounted here shows the wake (asleep, waking, then attached when it shows): { ok, error? }. */
function wakeWin(ws, w) {
  const t = WIN.get(w.id) && WIN.get(w.id).term;
  if (t && (t.state === 'asleep' || t.state === 'waking')) return t.wake();
  return w.hibernated ? wakeCall(ws, w) : Promise.resolve({ ok: true });
}
async function hibernateWorkspace(ws, byHand) {
  const out = [];
  for (const w of sleepers(ws)) out.push({ id: w.id, ...(await hibernateWin(ws, w, byHand)) });
  return out;
}
/* What the owner asked for from a menu says so when it did not happen, and why. */
function hibernateByHand(ws, w) {
  return hibernateWin(ws, w, true).then((r) => {
    if (!r.ok) toast(`did not hibernate ${termTitle(w)}: ${r.reason}`, 8000);
    return r;
  });
}
async function hibernateWorkspaceByHand(ws) {
  const out = await hibernateWorkspace(ws, true), byId = new Map([...ws.windows, ...ws.closed].map((w) => [w.id, w]));
  const not = out.filter((r) => !r.ok);
  if (not.length) toast(`hibernated ${out.length - not.length} of ${out.length}; not: ${not.map((r) => `${byId.has(r.id) ? termTitle(byId.get(r.id)) : r.id} (${r.reason})`).join(', ')}`, 10000);
  return out;
}
/* main wakes them one at a time, each once the one before it shows its input box */
function wakeWorkspace(ws) {
  return Promise.all([...ws.windows, ...ws.closed].filter((w) => w.hibernated).map((w) => wakeWin(ws, w).then((r) => ({ id: w.id, ...r }))));
}
function keepAwake(w, on) {
  if (on) w.awake = true;
  else delete w.awake;
  renderSidebar();
  // main looks at it before every hibernate, so it hears of it now
  sendSave();
}
/* An ended hibernated window's record goes once its end can no longer be undone and the window did not come back. */
function forgetLater(w) {
  setTimeout(() => {
    if (locateAny(w.id) || window.FlowTrash.holding(w.id)) return;
    flow.term.forget(w.id).catch((err) => console.error(`could not drop the hibernation record of ${w.id}`, err));
  }, UNDO_END_MS + 1000);
}
function scheduleHibernate() {
  clearTimeout(hibernateTimer);
  hibernateTimer = setTimeout(hibernateAway, hibernateTest != null ? 1000 : HIBERNATE_CHECK_MS);
}
/* One window at a time, each looked at again just before: the owner may have come back meanwhile. */
async function hibernateAway() {
  if (hibernateRunning) return;
  hibernateRunning = true;
  try {
    markScreen();
    for (const ws of WS.slice()) {
      const ms = hibernateDelay(), left = leftAt.get(ws.id);
      if (ms != null && !closingNow() && !onScreen(ws) && left != null && Date.now() - left >= ms) restVmWindows(ws);
      for (const w of sleepers(ws)) {
        const ms = hibernateDelay(), left = leftAt.get(ws.id);
        if (ms == null || closingNow() || !WS.includes(ws) || onScreen(ws) || left == null || Date.now() - left < ms) break;
        const L = locateAny(w.id);
        if (L && L.ws === ws && sleepers(ws).includes(w)) await hibernateWin(ws, w);
      }
    }
    // the Claudes of deleted workspaces that were busy at their delete (src/trash.js)
    if (!closingNow()) await window.FlowTrash.sleepPass();
  } catch (err) {
    console.error('could not hibernate the agents of the workspaces not on screen', err);
  } finally {
    hibernateRunning = false;
    scheduleHibernate();
  }
}
/* The VM windows of a workspace away for the delay give up their ssh client too (owner, Nov 28): their Claude runs on in
   the VM's tmux, the window keeps its last screen, and it connects again when it shows (a new channel on the shared ssh
   connection). A local window gives its client up 1 s after it is hidden (term.js park). */
function restVmWindows(ws) {
  for (const w of ws.windows) {
    const t = w.host && WIN.get(w.id) && WIN.get(w.id).term;
    if (t && t.state === 'open') t.rest();
  }
}
function hibernateAfter(ms) {
  hibernateTest = ms == null ? null : Math.max(0, Number(ms) || 0);
  if (!hibernateRunning) scheduleHibernate();
}
function park(ws, w) {
  board(() => parkNow(ws, w));
}
function parkNow(ws, w) {
  w.max = null;
  w.x = contentEnd(ws, w) + 1.5;
  w.y = clamp(w.y, FlowNav.TOP, 60);
  apply(w, w);
  sizeCanvas(ws);
  renderSidebar();
  save();
}
function toggleMax(ws, w) {
  board(() => toggleMaxNow(ws, w));
}
function toggleMaxNow(ws, w) {
  if (w.max) {
    Object.assign(w, w.max);
    w.max = null;
  } else {
    w.max = { x: w.x, y: w.y, w: w.w, h: w.h };
    Object.assign(w, nav.fillRect(ws));
  }
  apply(w, w);
  bringFront(ws, w);
  sizeCanvas(ws);
  fitSoon();
  save();
}
function resizeTo(ws, w, wPct, hPct, xPct = w.x, yPct = w.y) {
  w.max = null;
  w.w = Math.max(16, wPct);
  w.h = Math.max(16, hPct);
  w.x = xPct;
  w.y = yPct;
  apply(w, w);
}
function moveWindow(from, w, to) {
  board(() => moveWindowNow(from, w, to));
}
function moveWindowNow(from, w, to) {
  const r = WIN.get(w.id), left = w.zone || null, was = { x: w.x, y: w.y, w: w.w, h: w.h };
  const i = from.windows.indexOf(w);
  if (i >= 0) from.windows.splice(i, 1);
  w.max = null;
  if (w.noteId) {
    const n = noteById(from, w.noteId);
    if (n) {
      from.notes.splice(from.notes.indexOf(n), 1);
      n.parent = null;
      to.notes.unshift(n);
    }
  }
  if (r) r.cur = null;
  Object.assign(w, arranger.slot(to, null, w.type, w) || arranger.spawnInto(to, null, w));
  to.windows.push(w);
  const canvas = canvasOf(to);
  if (r && canvas) {
    canvas.appendChild(r.el);
    if (r.page) { r.page.dispose(); r.page = null; r.vis = null; ensureBody(to, w); }
  } else if (r) {
    disposeBody(r);
    r.el.remove();
    WIN.delete(w.id);
  }
  layout(from);
  layout(to);
  if (arranger) arranger.gap(from, left, was);
  syncVisible();
  renderSidebar();
  save();
}
const openNote = (ws, nid) => window.FlowNotes.open(ws, nid);
/* A page opened from a link, a popup or a terminal goes right next to the window it came from when there is room. */
function openPageWin(ws, url, near, last, extra, pt) {
  return board(() => openPageWinNow(ws, url, near, last, extra, pt));
}
function openPageWinNow(ws, url, near, last, extra, pt) {
  const n = { id: newId('n'), kind: 'page', title: url ? prettyTitle(url) : 'new page', url: url || '', body: '' };
  ws.notes.unshift(n);
  const { w: W, h: H } = arranger.defaultSize('page');
  let pos = null;
  /* a tab or a file dropped in the view: where it was dropped, as for a dock button. A file drag captures its world
     point at drop, after every edge-pan frame; opening it is async, so converting its screen point later would drift. */
  const vr = pt && !pt.world && viewport.getBoundingClientRect();
  const hand = pt && pt.world ? pt.hand : vr && pt.x >= vr.left && pt.x <= vr.right && pt.y >= vr.top && pt.y <= vr.bottom ? nav.toSpace(ws, pt.x, pt.y) : null;
  const sid = curSpace(ws);
  if (hand) pos = arranger.spawnAt(ws, sid, 'page', { x: hand.x - W / 2, y: hand.y - (14 / nav.zoom(ws) / VH) * 100 }, { w: W, h: H }, 'tl');
  /* from a terminal's or a note's link: beside it at its size (a page's floor at least), the next one beside the page
     the link before it opened; a live style's slot instead when the space has one */
  if (!pos && near) pos = arranger.slot(ws, near.zone || null, 'page', { w: W, h: geo(near).h }, last || near) || arranger.spawnBeside(ws, near.zone || null, last || near, 'page');
  const w = addWindow(ws, { id: newId('w'), type: 'page', noteId: n.id, ...(pos || arranger.slot(ws, sid, 'page', { w: W, h: H }, frontWin() && frontWin().w) || arranger.spawnCenter(ws, sid, 'page', { w: W, h: H })), ...(hand ? { placed: Date.now() } : {}), ...extra });
  focusWin(ws, w);
  renderSidebar();
  return w;
}

/* ---------- old sessions: every Claude Code session on this Mac ---------- */
let SESS = null, sessLoading = null, sessAll = false, dragSession = null;
function loadSessions() {
  if (sessLoading) return sessLoading;
  sessLoading = flow.sessions.list().then((list) => {
    SESS = Array.isArray(list) ? list : [];
    sessLoading = null;
    if (q.value.trim()) renderSidebar();
  }, (err) => {
    sessLoading = null;
    console.error('could not read the old sessions', err);
    toast('could not read the old sessions', 4000);
  });
  return sessLoading;
}
function openSessionIds() {
  const ids = new Set();
  WS.forEach((ws) => [...ws.windows, ...ws.closed, ...agentOf(ws)].forEach((w) => { if (w.sessionId) ids.add(w.sessionId); }));
  return ids;
}
function ago(t) {
  const ms = typeof t === 'number' ? t : Date.parse(t);
  if (!ms) return '';
  const s = (Date.now() - ms) / 1000;
  if (s < 3600) return `${Math.max(1, Math.round(s / 60))}m`;
  if (s < 86400) return `${Math.round(s / 3600)}h`;
  if (s < 7 * 86400) return `${Math.round(s / 86400)}d`;
  const d = new Date(ms);
  const m = d.toLocaleString('en-US', { month: 'short' });
  return d.getFullYear() === new Date().getFullYear() ? `${m} ${d.getDate()}` : `${m} ${d.getDate()} ${d.getFullYear()}`;
}
/* at: where a session dragged from the sidebar is let go (the drop handler): the window's corner, and at.hand, the
   point held. Its corner goes exactly there, as a dock drop's does (arranger.spawnAt). */
function openSession(sid, at) {
  const s = SESS && SESS.find((x) => x.id === sid);
  if (!s) return null;
  if (s.resumable === false) { toast(`${s.title || 'that session'} cannot be resumed: its transcript is gone`, 5000); return null; }
  const ws = WS[cur];
  const note = window.FlowNotes.take(s.id);
  const w = addWindow(ws, { id: newId('w'), type: 'term', title: '', label: s.title || '', where: 'this Mac', note, noted: !!note, cmd: 'claude', cwd: tilde(s.cwd) || ws.folder, sessionId: s.id, resume: true, ...(at ? { ...arranger.spawnAt(ws, curSpace(ws), 'term', at, arranger.defaultSize('term'), 'tl'), placed: Date.now() } : openSpot(ws, 'term')) });
  q.value = '';
  sessAll = false;
  renderSidebar();
  return w;
}

/* ---------- pointer and clicks on windows ---------- */
/* A window carried by its title bar goes into a pill, a space's row, a sidebar section or a team only once the pointer
   has rested on it this long and it has lit up. Carried across one, or let go the moment it gets there (a window put
   near the top or left edge of the board passes over the pills and the sidebar), it stays where it is let go. */
const DROP_ARM_MS = 200;
function onPointerDown(e, ws, w) {
  if (dragging) return;
  bringFront(ws, w);
  if (e.button !== 0) return;
  if (e.target.closest('.rz')) { startResize(e, ws, w); return; }
  if (e.target.closest('[data-l]')) return;
  const r = WIN.get(w.id);
  const tb = e.target.closest('.tb');
  if (!r || tb !== r.tb || e.target.closest('button') || !e.isTrusted) return;
  e.preventDefault();
  const boardBefore = boardSnap();
  const initialSpace = curSpace(ws), viewKeys = ['pan', 'panY', 'zoom'];
  const snapView = (o, keys = viewKeys) => Object.fromEntries(viewKeys.map((key, i) => [key, { has: Object.hasOwn(o, keys[i]), value: o[keys[i]] }]));
  const putView = (o, at, keys = viewKeys) => viewKeys.forEach((key, i) => { if (at[key].has) o[keys[i]] = at[key].value; else delete o[keys[i]]; });
  const initialLiveView = snapView(ws);
  const initialMainView = snapView(ws, ['mainPan', 'mainPanY', 'mainZoom']);
  const initialZoneViews = new Map((ws.zones || []).map((zn) => [zn.id, snapView(zn)]));
  const initialViewOf = (sid) => sid === initialSpace ? initialLiveView : sid ? initialZoneViews.get(sid) : initialMainView;
  const restoreViews = () => {
    const currentSpace = curSpace(ws), currentView = initialViewOf(currentSpace);
    if (currentView) putView(ws, currentView);
    putView(ws, initialMainView, ['mainPan', 'mainPanY', 'mainZoom']);
    (ws.zones || []).forEach((zn) => { const at = initialZoneViews.get(zn.id); if (at) putView(zn, at); });
    if (currentSpace !== initialSpace) {
      if (initialSpace) { const zn = zoneById(ws, initialSpace); if (zn) putView(zn, initialLiveView); }
      else putView(ws, initialLiveView, ['mainPan', 'mainPanY', 'mainZoom']);
    }
  };
  const initialGeometry = ws.windows.map((win) => ({ win, x: win.x, y: win.y, w: win.w, h: win.h, hasMax: Object.hasOwn(win, 'max'), max: win.max ? { ...win.max } : win.max }));
  keysTo(ws, w, r);
  let sx = e.clientX, sy = e.clientY, ox = w.x, oy = w.y, zf = nav.zoom(ws);
  let teamTarget = null, nodeTarget = null, moved = false, panned = 0, pannedY = 0, lx = sx, ly = sy, finished = false;
  let spot = null, armed = false, armTimer = 0;
  const place = () => {
    w.x = ox + (((lx - sx) / zf + panned) / VW) * 100;
    w.y = oy + (((ly - sy) / zf + pannedY) / VH) * 100;
    apply(w, w);
  };
  setDragging(true);
  busy.add(w.id);
  r.el.classList.add('drag');
  /* What could take the window under the pointer: a team window, a pill, a space's row or a sidebar section. */
  const spotAt = (x, y) => {
    const t = w.type === 'term' && window.FlowTeams ? window.FlowTeams.teamAt(ws, x, y, w) : null;
    if (t) return elOf(t);
    const under = document.elementFromPoint(x, y);
    return (under && under.closest('.sp[data-wsid], #sblist .wsr[data-wsid], #sblist [data-drop], #rplist .rpf[data-wsid], #rplist [data-drop]')) || null;
  };
  /* Lights the target under the pointer once it is armed; until then nothing is lit and nothing would take the window. */
  const light = (x, y) => {
    const at = document.elementFromPoint(x, y), under = armed ? at : null;
    const t = armed && w.type === 'term' && window.FlowTeams ? window.FlowTeams.teamAt(ws, x, y, w) : null;
    if (t !== teamTarget) { if (teamTarget && elOf(teamTarget)) elOf(teamTarget).classList.remove('dropon'); teamTarget = t; if (t) elOf(t).classList.add('dropon'); }
    // onto a pill: to that workspace, where it is on screen or would open (its own pill: to the top of its tree); onto a
    // workspace's row in the left sidebar or its chip in the right one: to that workspace
    const tabEl = under && !SOLO ? under.closest('.sp[data-wsid]') : null, tabTop = pillWs(tabEl);
    const row = under && !SOLO ? under.closest('#sblist .wsr[data-wsid], #rplist .rpf[data-wsid]') : null, rowWs = row ? WS[idx(row.dataset.wsid)] || null : null;
    const to = tabTop ? (tabTop === topOf(ws) ? tabTop : landing(tabTop)) : rowWs;
    const nt = to && to !== ws ? { el: tabEl || row, ws: to } : null;
    if ((nt && nt.el) !== (nodeTarget && nodeTarget.el)) { if (nodeTarget) nodeTarget.el.classList.remove('dropon'); nodeTarget = nt; if (nt) nt.el.classList.add('dropon'); }
    if (window.FlowSidebar) window.FlowSidebar.windowDrag(ws, w, at, armed);
  };
  const aim = (x, y) => {
    const s = spotAt(x, y);
    if (s !== spot) {
      spot = s;
      armed = false;
      clearTimeout(armTimer);
      if (s) armTimer = setTimeout(() => { if (finished || spot !== s || spotAt(lx, ly) !== s) return; armed = true; light(lx, ly); }, DROP_ARM_MS);
    }
    light(x, y);
  };
  const move = (ev) => {
    /* A press alone keeps a filled window's old size, so a double-click on its title can put it back. */
    if (!moved && Math.abs(ev.clientX - sx) + Math.abs(ev.clientY - sy) < 3) return;
    moved = true;
    w.max = null;
    /* A pinch while the window is held zoomed around the pointer: go on from there at the new zoom. */
    if (nav.zoom(ws) !== zf) { sx = lx; sy = ly; ox = w.x; oy = w.y; panned = 0; pannedY = 0; zf = nav.zoom(ws); }
    lx = ev.clientX;
    ly = ev.clientY;
    place();
    feedEdgePan(ws, ev.clientX, ev.clientY, (d, dy) => { panned += d; pannedY += dy; place(); });
    aim(ev.clientX, ev.clientY);
  };
  const clearTargets = () => {
    if (nodeTarget) nodeTarget.el.classList.remove('dropon');
    if (teamTarget && elOf(teamTarget)) elOf(teamTarget).classList.remove('dropon');
    if (window.FlowSidebar && window.FlowSidebar.windowCancel) window.FlowSidebar.windowCancel();
  };
  const finish = (commit) => {
    if (finished) return;
    // a window dropped on a team joins its tmux panes, which the board cannot put back
    if (commit && teamTarget) finishNow(commit);
    else board(() => finishNow(commit), boardBefore);
  };
  const finishNow = (commit) => {
    finished = true;
    clearTimeout(armTimer);
    stopEdgePan(ws);
    r.el.classList.remove('drag');
    setDragging(false);
    busy.delete(w.id);
    /* Ended before the window moved: nothing changes. Once it has moved, an end that is not a release (pointercancel, the
       capture lost with the button down, Flow's window losing focus or hidden) keeps it where it is, as a release on no
       target does; ⌘Z puts it back. */
    if (!commit && !moved) {
      clearTargets();
      initialGeometry.forEach((at) => {
        Object.assign(at.win, { x: at.x, y: at.y, w: at.w, h: at.h });
        if (at.hasMax) at.win.max = at.max ? { ...at.max } : at.max;
        else delete at.win.max;
      });
      restoreViews();
      layout(ws);
      restoreViews();
      renderSidebar();
      save();
      return;
    }
    /* A target that lit up takes the window: another workspace or a team. A sidebar section files its page or note, and
       the window stays where it was let go. */
    const filed = commit && window.FlowSidebar && window.FlowSidebar.windowDrop(ws, w);
    if (commit && !filed) {
      if (nodeTarget) { const to = nodeTarget.ws; nodeTarget.el.classList.remove('dropon'); if (WS.includes(to)) { moveWindow(ws, w, to); return; } }
      if (teamTarget) { const t = teamTarget; if (elOf(t)) elOf(t).classList.remove('dropon'); window.FlowTeams.dropOnTeam(ws, w, t); return; }
    }
    clearTargets();
    if (moved) keepSpaceOrigin(ws);
    sizeCanvas(ws);
    renderSidebar();
    save();
  };
  FlowNav.follow(e, tb, move, () => finish(true), () => finish(false));
}
function startResize(e, ws, w) {
  if (!e.isTrusted) return;
  e.preventDefault();
  e.stopPropagation();
  const handle = e.target.closest('.rz');
  const r = WIN.get(w.id), side = handle.dataset.rz || 'se';
  let sx = e.clientX, sy = e.clientY, o = { x: w.x, y: w.y, w: w.w, h: w.h };
  const o0 = { ...o }, boardBefore = boardSnap();
  setDragging(true);
  if (window.FlowTerm && window.FlowTerm.hold) window.FlowTerm.hold(true);
  busy.add(w.id);
  r.el.classList.add('drag');
  let zf = nav.zoom(ws), lx = sx, ly = sy;
  const move = (ev) => {
    if (nav.zoom(ws) !== zf) { sx = lx; sy = ly; o = { x: w.x, y: w.y, w: w.w, h: w.h }; zf = nav.zoom(ws); }
    lx = ev.clientX;
    ly = ev.clientY;
    const dx = ((ev.clientX - sx) / zf / VW) * 100, dy = ((ev.clientY - sy) / zf / VH) * 100;
    // a left or top grip moves that edge only, and no further than a title-bar drag can take the window
    const W = Math.max(16, side.includes('e') ? o.w + dx : side.includes('w') ? Math.min(o.w - dx, o.x + o.w) : o.w);
    const H = Math.max(16, side.includes('s') ? o.h + dy : side.includes('n') ? Math.min(o.h - dy, o.y + o.h - 4.5) : o.h);
    resizeTo(ws, w, W, H, side.includes('w') ? o.x + o.w - W : o.x, side.includes('n') ? o.y + o.h - H : o.y);
  };
  const up = () => board(upNow, boardBefore);
  const upNow = () => {
    setDragging(false);
    if (window.FlowTerm && window.FlowTerm.hold) window.FlowTerm.hold(false);
    busy.delete(w.id);
    r.el.classList.remove('drag');
    // let go: what the window now covers makes way (layout's clear); a press that resized nothing moves nothing
    if (w.x !== o0.x || w.y !== o0.y || w.w !== o0.w || w.h !== o0.h) nav.clear(ws, w, false, o0);
    sizeCanvas(ws);
    fitSoon(60);
    save();
  };
  FlowNav.follow(e, handle, move, up, up);
}
function onClick(e, ws, w) {
  const r = WIN.get(w.id);
  if (!r) return;
  const le = e.target.closest('[data-le]');
  if (le && r.lebar && r.lebar.contains(le)) {
    if (le.dataset.le === 'jump') jumpToHolder(w);
    else if (le.dataset.le === 'branch') branchHere(ws, w);
    return;
  }
  const l = e.target.closest('[data-l]');
  if (l && l.closest('.tb') === r.tb) {
    if (l.dataset.l === 'close') closeAsked(ws, w);
    else if (l.dataset.l === 'park') park(ws, w);
    else toggleMax(ws, w);
    return;
  }
  const act = e.target.closest('[data-act]');
  if (!act || act.closest('.tb') !== r.tb) return;
  if (act.dataset.act === 'note') window.FlowNotes.toggle(ws, w);
  else if (act.dataset.act === 'pin' && arranger) arranger.togglePin(ws, w);
}


/* ---------- sidebar: src/sidebar.js draws it (FlowSidebar, mounted in init) ---------- */
function renderSidebar() {
  if (window.FlowSidebar) window.FlowSidebar.render();
}
/* The left sidebar's frame is src/shell.js's (FlowShell.left): force true unpins it (out of sight until the left edge),
   false pins it. */
function toggleSidebar(force) {
  const L = window.FlowShell.left;
  if (force === true) L.unpin();
  else if (force === false) L.pin();
  else L.toggle();
}
/* ⌘K: an unpinned sidebar comes out for the search and goes again once the search is done with. */
function openSearch() {
  window.FlowShell.left.reveal('search');
  q.focus();
  q.select();
  loadSessions();
  if (window.FlowAsk) window.FlowAsk.searchOpened();
}
/* A new note window holding text made elsewhere (Ask's ⌘⏎): titled, in the space on screen, with the caret in it. */
function noteWith(title, body) {
  return board(() => {
    const ws = WS[cur];
    if (!ws) return null;
    const n = { id: newId('n'), kind: 'note', title, titleSet: true, body };
    ws.notes.unshift(n);
    const w = addWindow(ws, { id: newId('w'), type: 'note', noteId: n.id, ...openSpot(ws, 'note', null) });
    focusWin(ws, w);
    renderSidebar();
    save();
    return w;
  });
}
async function pickFolder(ws = WS[cur]) {
  const p = await flow.pickFolder(expand(ws.folder));
  if (!p) return;
  ws.folder = tilde(p);
  renderSidebar();
  save();
}

/* ---------- right-click on an agent: fork its conversation into a split beside it ---------- */
const canFork = (w) => w.type === 'term' && w.cmd === 'claude' && !!w.sessionId && !w.attach;
/* Whether a session on this Mac has a conversation to fork; says why not when it has none. */
async function hasConversation(sid, title) {
  let has;
  try {
    has = await flow.sessions.has(sid);
  } catch (err) {
    console.error(`could not read session ${sid} before forking`, err);
    toast('could not read the session, so nothing was forked', 4000);
    return false;
  }
  if (has) return true;
  toast(`nothing to fork yet: ${title} has no conversation yet`, 4000);
  return false;
}
async function forkWin(ws, w, split) {
  if (!w.host && !(await hasConversation(w.sessionId, termTitle(w)))) return null;
  const at = ws.windows.indexOf(w);
  if (at < 0 || !canFork(w)) return null;
  return board(() => forkNow(ws, w, at, split));
}
function forkNow(ws, w, at, split) {
  const title = termTitle(w);
  const f = { id: newId('w'), type: 'term', title: '', label: `fork of ${title}`, where: w.where || 'this Mac', note: '', cmd: 'claude', cwd: w.cwd, sessionId: uuid(), forkFrom: w.sessionId };
  if (w.host) f.host = w.host;
  // beside its parent (PRINCIPLES.md A4.2, a live style's slot instead); split in two only when asked
  const halves = split ? splitHalves(w) : null;
  if (halves) {
    w.max = null;
    Object.assign(w, halves[0]);
    Object.assign(f, halves[1]);
  } else {
    Object.assign(f, arranger.slot(ws, w.zone || null, 'term', geo(w), w) || arranger.spawnBeside(ws, w.zone || null, w, 'term'));
  }
  addWindow(ws, f, at + 1);
  fitSoon();
  focusWin(ws, f);
  const r = WIN.get(f.id);
  if (r && r.term) r.term.focus();
  renderSidebar();
  return f;
}
/* The + beside the window in front (beside.js): one of the same kind on that side, the same size, or the two sharing
   w's space half each (nav.beside makes the room); a page with its address to type in and its own empty note, an agent
   fresh in the same folder (not a fork), a shell there too, a note. */
function openBeside(ws, w, side, split) {
  return board(() => openBesideNow(ws, w, side, split));
}
function openBesideNow(ws, w, side, split) {
  const r = nav.beside(ws, w, side, split, false);
  if (!r) return null;
  if (r.own) { w.max = null; Object.assign(w, r.own); }
  const at = ws.windows.indexOf(w) + (side === 'right' || side === 'below' ? 1 : 0);
  const rect = r.at;
  let nw;
  if (w.type === 'page' || w.type === 'note') {
    const n = w.type === 'page' ? { id: newId('n'), kind: 'page', title: 'new page', url: '', body: '' } : { id: newId('n'), kind: 'note', title: 'new note', body: '' };
    ws.notes.unshift(n);
    nw = addWindow(ws, { id: newId('w'), type: w.type, noteId: n.id, ...rect }, at);
  } else {
    const shell = w.cmd === 'shell';
    nw = addWindow(ws, { id: newId('w'), type: 'term', title: '', where: w.where || 'this Mac', ...(w.host ? { host: w.host } : {}), note: '', cmd: shell ? 'shell' : 'claude', ...(shell ? {} : { sessionId: uuid() }), cwd: w.cwd || ws.folder, ...rect }, at);
  }
  fitSoon();
  focusWin(ws, nw);
  const nr = WIN.get(nw.id);
  if (nw.type === 'page') { if (nr && nr.page) nr.page.focusAddress(); }
  else if (nw.type === 'note') { const f = nr && nr.el.querySelector('.ntitle'); if (f) f.focus({ preventScroll: true }); }
  else if (nr && nr.term) nr.term.focus();
  renderSidebar();
  save();
  return nw;
}
/* A conversation with no open window (an old session, a closed agent) forks into the current workspace's first free spot. */
async function forkSession(src) {
  const ws = WS[cur];
  if (!ws || (!src.host && !(await hasConversation(src.sessionId, src.title)))) return null;
  const f = { id: newId('w'), type: 'term', title: '', label: `fork of ${src.title}`, where: src.where || 'this Mac', note: '', cmd: 'claude', cwd: src.cwd || ws.folder, sessionId: uuid(), forkFrom: src.sessionId, ...(arranger.slot(ws, curSpace(ws), 'term', arranger.defaultSize('term')) || arranger.spawnCenter(ws, curSpace(ws), 'term', arranger.defaultSize('term'))) };
  if (src.host) f.host = src.host;
  addWindow(ws, f);
  focusWin(ws, f);
  const r = WIN.get(f.id);
  if (r && r.term) r.term.focus();
  q.value = '';
  sessAll = false;
  renderSidebar();
  return f;
}
/* Wide windows split side by side, tall ones top and bottom, as long as each half stays usable for Claude Code
   (300px wide, 160px tall); otherwise null. */
function splitRect(w) {
  const gx = 1.1, gy = 1.8;
  const sideHalf = (w.w - gx) / 2, stackHalf = (w.h - gy) / 2;
  const side = (sideHalf / 100) * VW >= 300 && [{ x: w.x, y: w.y, w: sideHalf, h: w.h }, { x: w.x + sideHalf + gx, y: w.y, w: sideHalf, h: w.h }];
  const stack = (stackHalf / 100) * VH >= 160 && [{ x: w.x, y: w.y, w: w.w, h: stackHalf }, { x: w.x, y: w.y + stackHalf + gy, w: w.w, h: stackHalf }];
  return ((w.w / 100) * VW >= (w.h / 100) * VH ? side || stack : stack || side) || null;
}
/* A new teammate beside its team (teams.js): its live style's slot, else beside, out of the owner's view (A4.3). */
function besideSpot(ws, w) {
  return arranger.slot(ws, w.zone || null, w.type, geo(w), w) || arranger.spawnBeside(ws, w.zone || null, w, w.type, null, true);
}
/* A fork split with its parent: the parent's rect halved along its longer side, when both halves keep a terminal's floor. */
function splitHalves(w) {
  const halves = splitRect(w), f = arranger.floorPx('term');
  return halves && halves.every((r) => (r.w / 100) * VW >= f.w && (r.h / 100) * VH >= f.h) ? halves : null;
}
let ctxEl = null, ctxItems = [];
function agentItems(ws, w) {
  const items = [];
  if (canFork(w)) {
    items.push(findWin(ws, w.id) ? { label: 'fork', hint: 'opens beside it', run: () => forkWin(ws, w) }
      : { label: 'fork', hint: 'opens here', run: () => forkSession({ sessionId: w.sessionId, cwd: w.cwd, title: termTitle(w), where: w.where, host: w.host }) });
    if (findWin(ws, w.id) && splitHalves(w)) items.push({ label: 'fork, split in two', hint: 'it takes half', run: () => forkWin(ws, w, true) });
  }
  if (isTerm(w) && w.cmd === 'claude' && w.sessionId) items.push({ label: 'copy resume command', hint: `${w.sessionId.slice(0, 8)}…`, run: () => copyResume(w) });
  if (sleepable(w)) {
    if (w.hibernated) items.push({ label: 'wake', hint: '', run: () => wakeWin(ws, w) });
    else if (!w.awake) items.push({ label: 'hibernate', hint: '', run: () => hibernateByHand(ws, w) });
    items.push(w.awake ? { label: 'let it hibernate', hint: '', run: () => keepAwake(w, false) } : { label: 'keep awake', hint: '', run: () => keepAwake(w, true) });
  }
  return items;
}
function openCtx(e, ws, w) {
  const items = window.FlowSidebar ? window.FlowSidebar.windowItems(ws, w) : agentItems(ws, w);
  showMenu(e, [...(groups ? groups.menuItems(ws, w) : []), ...items, ...(arranger && findWin(ws, w.id) ? arranger.windowItems(ws, w) : [])]);
}
function showMenu(e, items) {
  if (!items.length) return;
  e.preventDefault();
  closeCtx();
  ctxItems = items;
  ctxEl = document.createElement('div');
  ctxEl.className = 'ctx';
  ctxEl.innerHTML = items.map((it, i) => `<button data-i="${i}">${esc(it.label)}<span class="k">${esc(it.hint)}</span></button>`).join('');
  ctxEl.addEventListener('click', (ev) => {
    const b = ev.target.closest('button');
    const it = b && ctxItems[+b.dataset.i];
    closeCtx();
    if (it) it.run();
  });
  document.body.appendChild(ctxEl);
  const m = ctxEl.getBoundingClientRect();
  ctxEl.style.left = Math.max(6, Math.min(e.clientX, innerWidth - m.width - 6)) + 'px';
  ctxEl.style.top = Math.max(6, Math.min(e.clientY, innerHeight - m.height - 6)) + 'px';
  document.addEventListener('pointerdown', ctxOutside, true);
  document.addEventListener('keydown', ctxKey, true);
  window.addEventListener('blur', closeCtx);
}
/* What to type in any terminal to get back into this conversation, as main builds it (the claude Flow runs, in the
   transcript's folder, over ssh for a window on another host); with no transcript there is nothing to copy. */
function copyResume(w) {
  flow.term.resumeCommand(w.sessionId, { host: w.host, cwd: w.cwd }).then((r) => {
    if (r.command) copyText(r.command);
    else toast(r.error);
  }, (err) => console.error('could not build the resume command', err));
}
/* text can come after an ssh round trip (a VM window's resume command), when the page may no longer be focused, which
   navigator.clipboard refuses; main writes it then */
function copyText(text) {
  (document.hasFocus() ? navigator.clipboard.writeText(text) : flow.writeClipboardText(text)).catch((err) => {
    console.error('copying to the clipboard failed', err);
    toast(`could not copy: ${(err && err.message) || err}`, 6000);
  });
}
function closeCtx() {
  if (!ctxEl) return;
  ctxEl.remove();
  ctxEl = null;
  ctxItems = [];
  document.removeEventListener('pointerdown', ctxOutside, true);
  document.removeEventListener('keydown', ctxKey, true);
  window.removeEventListener('blur', closeCtx);
}
function ctxOutside(e) {
  if (ctxEl && !ctxEl.contains(e.target)) closeCtx();
}
function ctxKey(e) {
  if (e.key !== 'Escape') return;
  e.preventDefault();
  e.stopPropagation();
  closeCtx();
}

/* ---------- spawning from the dock and the menu ---------- */
/* at: a point on the desktop in % ({ x, y }), from a right-click there or a dock button carried there (at.hand: where
   the hand let go); without it the window takes the first free spot. at.start: before the first window; at.end: past the
   last window, where park puts one. A new window the owner can see takes the keys, ready to type; one that lands out of
   view, as at the start or end often does, leaves the view, the front and the keys as they are (lead, Nov 5). */
/* o (the workspace agent, src/space/ctl.js): { rect: its place and size, extra: fields of the window }, in workspace
   ws, which need not be the one on screen. */
function spawn(kind, at, ws, o) {
  return kind === 'inside' ? spawnNow(kind, at) : board(() => spawnNow(kind, at, ws, o));
}
function spawnNow(kind, at, ws = WS[cur], o = {}) {
  if (!ws) return null;
  // a new workspace inside the one on screen, from the dock or the menu
  if (kind === 'inside') return addChild(ws);
  const edge = !!(at && (at.start || at.end)), was = edge && frontWin();
  // the agent's "space" is a workspace of the tree (its id); a window it opens there goes into that workspace
  if (o.zone && idx(o.zone) >= 0) ws = WS[idx(o.zone)];
  /* where it opens (arranger.js, PRINCIPLES.md A4): where the workspace agent puts it (o.rect); at the start or the end
     when asked; exactly on the outline the hand was shown; at a point the hand gave, a corner there (it counts as placed
     by hand); else a live style's slot, else beside the window in front, else the free place nearest the middle of the
     view. Nothing else moves for it. */
  const sp = null, extra = o.extra || {}, hand = !!(at && !at.start && !at.end);
  const front = ws === WS[cur] && frontWin();
  const place = (w, h, type) => (o.rect ? o.rect : at && at.start ? startSpot(ws, w, h) : at && at.end ? endSpot(ws, w, h) : at && at.direct ? at.direct
    : at ? arranger.spawnAt(ws, sp, type, at, { w, h }, at.outlined ? 'tl' : 'auto')
      : arranger.slot(ws, sp, type, { w, h }, front && front.w) || arranger.spawnCenter(ws, sp, type, { w, h }));
  /* A window carried out of the dock lands exactly on the outline the hand was shown (lead, Nov 2 19:2x), at the board's
     scale: the hand chose its size there. Made any other way (a click on the dock, the board's menu, a key), far out it
     opens readable over its spot (lensOpen). */
  const readable = (w) => (at && at.outlined ? true : lensOpen(ws, w));
  const shown = (w) => {
    if (at && at.direct) { bringFront(ws, w); keysTo(ws, w); return readable(w); }
    if (edge && !wholly(ws, w)) { if (was) bringFront(ws, was.w); return false; }
    focusWin(ws, w);
    return readable(w);
  };
  if (kind === 'note' || kind === 'page') {
    const n = kind === 'page' ? { id: newId('n'), kind, title: 'new page', url: '', body: '' } : { id: newId('n'), kind, title: 'new note', body: '' };
    ws.notes.unshift(n);
    const w = addWindow(ws, { id: newId('w'), type: kind, noteId: n.id, ...place(arranger.defaultSize(kind).w, arranger.defaultSize(kind).h, kind), ...(hand ? { placed: Date.now() } : {}), ...extra }, null, sp);
    const r = WIN.get(w.id);
    if (shown(w)) {
      if (kind === 'page') { if (r.page) r.page.focusAddress(); }
      else { const f = r.el.querySelector('.ntitle'); if (f) { f.focus({ preventScroll: true }); selectAll(f); } }
    }
    renderSidebar();
    return w;
  }
  if (kind === 'agent' || kind === 'team' || kind === 'shell') {
    const team = kind === 'team', shell = kind === 'shell';
    const w = addWindow(ws, { id: newId('w'), type: team ? 'team' : 'term', title: '', ...window.FlowTeams.runsOn(ws), note: '', cmd: shell ? 'shell' : 'claude', ...(shell ? {} : { sessionId: uuid() }), ...place(team ? 46 : 36, team ? 50 : 44) });
    const r = WIN.get(w.id);
    if (shown(w) && r.term) r.term.focus();
    renderSidebar();
    return w;
  }
  return null;
}
/* ---------- zoomed out, a new window is drawn at actual size where it is made ---------- */
/* Owner, Nov 7 02/10: zoomed out, a new note, page or agent must not come out tiny; MAC_NOTES 54: readable where it is
   made, no forced zoom-in. The board zoom scales what a window shows with it, so a window made larger in the model would
   still be unreadable, and over-zoomed once the owner pinched back ("does this new one then get over zoomed"). So it is
   made at its usual size where it belongs, and drawn at actual size over that spot (centred on it, kept on screen) while
   the hand works in it: typing, reading. As soon as the hand goes anywhere else (a press outside it, on its resize grip
   or its title bar, a pinch, the view panned, another space) it settles into its place, the same scale as everything
   around it. Nothing about it is saved: the model is the window's usual place and size throughout. */
const LENS_Z = 0.75;   // further out than this, a window at its usual size is too small to read
let lens = null;       // { ws, w, view }
const lensView = (ws) => { const v = nav.visible(ws); return `${ws.id}|${v.x}|${v.y}|${v.z}`; };
function lensPlace() {
  const r = lens && WIN.get(lens.w.id);
  if (!r) return;
  const v = nav.visible(lens.ws), z = v.z, g = geo(lens.w), m = 12;
  const x = (g.x / 100) * VW, y = (g.y / 100) * VH, W = (g.w / 100) * VW, H = (g.h / 100) * VH;
  const vx = (v.x / 100) * VW, vy = (v.y / 100) * VH;
  const L = clamp((x + W / 2 - vx) * z - W / 2, m, Math.max(m, VW - m - W));
  const T = clamp((y + H / 2 - vy) * z - H / 2, m, Math.max(m, VH - m - H));
  r.el.style.transformOrigin = '0 0';
  r.el.style.transform = `translate(${L / z + vx - x}px, ${T / z + vy - y}px) scale(${1 / z})`;
}
function lensOpen(ws, w) {
  lensClose();
  const r = WIN.get(w.id);
  if (!r || nav.zoom(ws) >= LENS_Z || !wholly(ws, w)) return true;
  lens = { ws, w, view: lensView(ws) };
  r.el.classList.add('lens', 'lensanim');
  requestAnimationFrame(() => { if (lens && lens.w === w) lensPlace(); });
  const watch = () => {
    if (!lens || lens.w !== w) return;
    if (WS[cur] !== ws || !ws.windows.includes(w) || !r.el.isConnected || lensView(ws) !== lens.view) { lensClose(); return; }
    requestAnimationFrame(watch);
  };
  requestAnimationFrame(watch);
  return true;
}
function lensClose() {
  if (!lens) return;
  const r = WIN.get(lens.w.id);
  lens = null;
  if (!r) return;
  const el = r.el;
  el.classList.add('lensanim');
  el.style.transform = '';
  const done = () => { if (!el.style.transform) el.classList.remove('lens', 'lensanim'); };
  el.addEventListener('transitionend', done, { once: true });
  setTimeout(done, 400);
}
window.addEventListener('pointerdown', (e) => {
  if (!lens) return;
  const r = WIN.get(lens.w.id), inside = !!(r && r.el.contains(e.target));
  // outside it, on its resize grip, or on its title bar (a drag moves it on the board, at the board's scale): it settles
  if (!inside || e.target.closest('.rz') || (e.target.closest('.tb') === r.tb && !e.target.closest('[data-l], button'))) lensClose();
}, true);
window.addEventListener('wheel', (e) => { if (lens && e.ctrlKey) lensClose(); }, { capture: true, passive: true });
/* A dock button carried out of the dock makes its window where it is let go. Its outline follows the hand, held by the
   title bar: on open desktop it opens there, in a gap between windows it sits beside the first and what is past it
   makes way (placeRoom), at the right side of the view it goes past the last window (spawn at.end), and back on the
   dock or off the desktop nothing is made. A press that does not travel is the button's click. The press takes no
   focus, so unless a new window opens in view, the keys stay with the window in use (lead, Nov 2). */
/* Is a window of the space on screen wholly in view? */
function wholly(ws, w) {
  const v = nav.visible(ws), g = geo(w);
  return g.x >= v.x - 0.05 && g.x + g.w <= v.x + v.w + 0.05 && g.y >= v.y - 0.05 && g.y + g.h <= v.y + v.h + 0.05;
}
/* what the dock makes, at the kind's own size (arranger.defaultSize, PRINCIPLES.md A4.9), as [w, h] in % */
const DOCK_KINDS = ['agent', 'shell', 'team', 'note', 'page'];
const dockSize = (kind) => { if (!DOCK_KINDS.includes(kind)) return null; const d = arranger.defaultSize(kind); return [d.w, d.h]; };
let dockCarried = false;
function carryFromDock(e, b) {
  const kind = b.dataset.k, size = dockSize(kind), ws = WS[cur], dock = $('dock');
  if (!size || !ws || SOLO || e.button !== 0 || !e.isTrusted) return;
  e.preventDefault();
  if (dragging) return;
  setDragging(true);
  const sx = e.clientX, sy = e.clientY, keys = document.activeElement;
  let ghost = null, drop = null, lx = sx, ly = sy, paintFrame = null, finished = false;
  /* Past the board's left side (over the sidebar) is its left edge, as past its right side is the right edge: the right
     ends at the screen, the left beside the sidebar, where a hand easily overshoots the edge band. */
  const onBoard = (cx, cy) => {
    const r = viewport.getBoundingClientRect();
    return cx < r.left && cx >= 0 && cy >= r.top && cy <= r.bottom ? r.left : cx;
  };
  const dropAt = (cx, cy) => {
    const r = viewport.getBoundingClientRect(), d = dock.getBoundingClientRect();
    cx = onBoard(cx, cy);
    if (cx < r.left || cx > r.right || cy < r.top || cy > r.bottom || (cx >= d.left - 20 && cx <= d.right + 20 && cy >= d.top - 20)) return null;
    const side = nav.sideOf(cx);
    if (side === -1) return { start: true };
    if (side === 1) return { end: true };
    const hand = nav.toSpace(ws, cx, cy), at = { x: hand.x - size[0] / 2, y: hand.y - (14 / nav.zoom(ws) / VH) * 100, hand };
    const direct = at.x < 0 || at.y < 4.5;
    return direct ? { at: { ...at, direct: { x: at.x, y: at.y, w: size[0], h: size[1] } }, spot: { x: at.x, y: at.y, w: size[0], h: size[1] } }
      : { at, spot: arranger.spawnAt(ws, curSpace(ws), kind === 'agent' || kind === 'shell' ? 'term' : kind, at, { w: size[0], h: size[1] }, 'tl') };
  };
  const paint = () => {
    paintFrame = null;
    drop = dropAt(lx, ly);
    const v = nav.visible(ws), k = v.z, g = ghost.style;
    g.display = drop ? '' : 'none';
    if (!drop) return;
    const box = drop.start ? { x: v.x - size[0] + 24 / k / VW * 100, y: nav.toSpace(ws, lx, ly).y - (14 / k / VH) * 100, w: size[0], h: size[1] }
      : drop.end ? { x: v.x + v.w - 24 / k / VW * 100, y: nav.toSpace(ws, lx, ly).y - (14 / k / VH) * 100, w: size[0], h: size[1] } : drop.spot;
    g.left = ((box.x - v.x) / 100) * VW * k + 'px';
    g.top = ((box.y - v.y) / 100) * VH * k + 'px';
    g.width = (box.w / 100) * VW * k + 'px';
    g.height = (box.h / 100) * VH * k + 'px';
  };
  const schedulePaint = () => { if (paintFrame == null) paintFrame = requestAnimationFrame(paint); };
  const move = (ev) => {
    if (!ghost) {
      if (Math.hypot(ev.clientX - sx, ev.clientY - sy) < 6) return;
      ghost = document.createElement('div');
      ghost.style.cssText = 'position:absolute;pointer-events:none;z-index:60;border:1px dashed rgba(255,255,255,.4);border-radius:10px;background:rgba(255,255,255,.04)';
      viewport.appendChild(ghost);
    }
    lx = ev.clientX;
    ly = ev.clientY;
    schedulePaint();
    feedEdgePan(ws, onBoard(ev.clientX, ev.clientY), ev.clientY, schedulePaint);
  };
  const finish = (commit) => {
    if (finished) return;
    finished = true;
    stopEdgePan(ws);
    if (paintFrame != null) {
      cancelAnimationFrame(paintFrame);
      paintFrame = null;
      if (commit && ghost) paint();
    }
    setDragging(false);
    if (!ghost) return;
    ghost.remove();
    dockCarried = true;
    setTimeout(() => { dockCarried = false; }, 0);
    const made = board(() => {
      const m = commit && drop ? spawn(kind, drop.start ? { start: true, outlined: true } : drop.end ? { end: true, outlined: true } : { ...drop.at, outlined: true }) : null;
      if (m && drop.at && drop.at.direct) { keepSpaceOrigin(ws); sizeCanvas(ws); save(); }
      return m;
    });
    if ((!made || ((drop.start || drop.end) && !wholly(ws, made))) && keys && keys !== document.body && keys.isConnected && document.activeElement !== keys) keys.focus({ preventScroll: true });
  };
  FlowNav.follow(e, b, move, () => finish(true), () => finish(false));
}
/* A wheel over a page behind another window scrolls that page. The shield that keeps a first click out of it (app.css
   .pgv::after) would take the wheel, so a copy goes on to the page shown there. The wheel itself still reaches nav, which
   reads the gesture from it at its true time: vertical stays the page's, sideways is the swipe. The page's own report
   back (onWheel) says it is behind, which nav leaves out. */
function backPageWheel(e) {
  if (e.ctrlKey || document.body.classList.contains('busy') || !(e.target instanceof Element) || !e.target.classList.contains('pgv')) return;
  // every wheel of a swipe nav took is the swipe's, its tail over a page included
  if (nav.swiping(e.timeStamp)) return;
  const win = e.target.closest('.win');
  const wv = win && !win.classList.contains('front') && e.target.querySelector('webview:not(.off)');
  // a page not loaded yet can't take it: the wheel goes on to nav
  if (!wv || !livePage(WIN.get(win.dataset.id))) return;
  e.preventDefault();
  const b = wv.getBoundingClientRect(), s = b.width / (wv.offsetWidth || b.width) || 1;
  const k = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? innerHeight : 1;
  const input = { type: 'mouseWheel', x: Math.round((e.clientX - b.left) / s), y: Math.round((e.clientY - b.top) / s),
    deltaX: -e.deltaX * k, deltaY: -e.deltaY * k, hasPreciseScrollingDeltas: true, canScroll: true };
  // passed on once nav has seen this wheel too: a sideways swipe over a page behind moves to the next space and the
  // page gets none of it, its first wheel included (lead 08:5x)
  setTimeout(() => {
    if (nav.swiping(e.timeStamp)) return;
    try {
      wv.sendInputEvent(input);
    } catch (err) {
      console.error(`could not pass a wheel on to the page in ${win.dataset.id}`, err);
    }
  }, 0);
}
/* Right-click on the empty desktop: make something right there. */
function desktopCtx(e) {
  if (SOLO || e.target.closest('.win, .ctx, #dock')) return;
  const ws = WS[cur];
  if (!ws) return;
  const r = viewport.getBoundingClientRect();
  const at = nav.toSpace(ws, e.clientX, e.clientY);
  showMenu(e, [
    { label: 'new agent', hint: '', run: () => spawn('agent', at) },
    { label: 'new shell', hint: '', run: () => spawn('shell', at) },
    { label: 'new team', hint: '', run: () => spawn('team', at) },
    { label: 'new note', hint: '', run: () => spawn('note', at) },
    { label: 'new page', hint: '', run: () => spawn('page', at) },
    { label: 'new workspace inside', hint: '', run: () => spawn('inside') },
    ...(nav.canCut(ws, at) ? [{ label: 'remove empty space here', hint: '\u2325 drag', run: () => nav.cutAt(ws, at) }] : []),
    { label: 'add space here', hint: '\u2325 drag', run: () => nav.addAt(ws, at, 100) },
    { label: 'more workspace to the right', hint: '', run: () => nav.extendRight(ws) },
    ...(groups ? [{ label: 'see whole workspace', hint: '\u21e71', run: () => groups.seeAll(ws) }] : []),
    ...(arranger ? [{ label: 'arrange\u2026', hint: '\u2303\u2318A', run: () => arranger.open() }] : []),
  ]);
}
/* A link clicked in a terminal opens a page window of its own (lead, item 1): the first beside the terminal, each later
   one beside the page the link before it opened, while that page is open in the same workspace. */
function openLink(id, url) {
  const L = locate(id);
  if (!L) return;
  const P = L.w.linkTo && locate(L.w.linkTo);
  const prev = P && P.ws === L.ws && P.w.type === 'page' ? P.w : null;
  const pw = openPageWin(L.ws, url, L.w, prev);
  if (pw) { L.w.linkTo = pw.id; save(); }
}
/* ⌘T: a tab in the page window that has the keys; anywhere else a page window of its own, as the dock's page button
   makes (lead, item 1). */
function newPage() {
  const f = frontWin();
  const r = f && f.w.type === 'page' && WIN.get(f.w.id);
  // the page has the keys, or the left sidebar has them on its row
  const inList = !!r && window.FlowSidebar && window.FlowSidebar.keysAt && window.FlowSidebar.keysAt() === f.w;
  if (r && r.page && (r.el.contains(document.activeElement) || inList)) { r.page.newTab(''); r.page.focusAddress(); return f.w; }
  return spawn('page');
}
function frontWin() {
  const ws = WS[cur];
  if (!ws) return null;
  const w = ws.windows.find((o) => { const el = elOf(o); return el && el.classList.contains('front') && el.style.display !== 'none'; });
  return w ? { ws, w } : null;
}
/* Select All (⌘A): in a terminal, what it shows; elsewhere in this window, what has the keys. A page's own text is
   selected by main, which knows the page has the keys. */
const isEditingTarget = (el) => !!(el && el.closest && el.closest('[contenteditable], input, textarea, .xterm'));
function selectAll() {
  const a = document.activeElement;
  const r = a && [...WIN.values()].find((x) => x.el.contains(a));
  if (r && r.term && typeof r.term.selectAll === 'function') r.term.selectAll();
  else document.execCommand('selectAll');
}
const askKey = (n) => !!(window.FlowAsk && window.FlowAsk.menuKey(n));
function withFrontPage(fn) {
  const f = frontWin();
  const r = f && WIN.get(f.w.id);
  return r && r.page ? fn(r.page) : undefined;
}
/* Where the pointer last was over this window's own page, in client px: exact over the board, notes and terminals;
   over a page, where it went into that page's window. */
let pointerAt = null;
for (const type of ['pointermove', 'pointerdown']) window.addEventListener(type, (e) => { pointerAt = { x: e.clientX, y: e.clientY }; }, { capture: true, passive: true });
document.documentElement.addEventListener('mouseleave', () => { pointerAt = null; });
/* ⌘0 (View, Actual Size): a zoomed board comes back to 100% first, around the pointer when it is over the board (owner,
   Dec 18: one way back from any zoom); at 100%, the front page's own zoom, as before. */
function zoomReset() {
  const ws = WS[cur];
  if (ws && nav && nav.zoom(ws) !== 1) nav.actualSize(ws, pointerAt);
  else withFrontPage((p) => p.zoom(0));
}
/* The box a double tap on window id fills the view with: its group's (groups.js, with the frame's margin), else its
   agent team's (the team and every window that is its teammate or sits with it, teams.js), else its own. */
function fitBox(ws, id) {
  const w = ws.windows.find((x) => x.id === id);
  if (!w) return null;
  const g = groups && (ws.groups || []).find((x) => x.ids.includes(id));
  const gb = g && groups.box(ws, g);
  if (gb) return gb;
  const lead = w.type === 'team' ? w.id : (w.mate && w.mate.lead) || w.group;
  const team = lead ? ws.windows.filter((o) => o.id === lead || (o.mate && o.mate.lead === lead) || o.group === lead) : [];
  const gs = (team.length ? team : [w]).map(geo);
  const x0 = Math.min(...gs.map((r) => r.x)), y0 = Math.min(...gs.map((r) => r.y));
  return { x: x0, y: y0, w: Math.max(...gs.map((r) => r.x + r.w)) - x0, h: Math.max(...gs.map((r) => r.y + r.h)) - y0 };
}
/* A two-finger double tap (touch.js tap2, at the pointer): on bare board the board comes back to 100% around it; on a
   window or a group's frame while zoomed out, the view glides until that window, its group or its team fills it, never
   past 100% (owner, Dec 18: "double tap ... zooms into that window, or the whole group, from zoomed out"). At 100% and
   closer a window leaves the tap to its page (back or forward on the swipe that follows, guest-preload.js). */
function doubleTap(at) {
  const ws = WS[cur], el = ws && nav && document.elementFromPoint(at.x, at.y);
  if (!el || !viewport.contains(el) || el.closest('.away')) return;
  const z = nav.zoom(ws), win = el.closest('.win'), frame = el.closest('.gframe');
  if (!win && !frame) {
    if (z !== 1 && el.closest('.ws')) nav.actualSize(ws, at);
    return;
  }
  if (z >= 1) return;
  const g = frame && (ws.groups || []).find((x) => x.id === frame.dataset.group);
  const box = win ? fitBox(ws, win.dataset.id) : g && groups ? groups.box(ws, g) : null;
  if (box) nav.frameTo(ws, box);
}
const MENU = {
  'new-agent': () => spawn('agent'),
  'new-team': () => spawn('team'),
  'new-shell': () => spawn('shell'),
  'new-note': () => spawn('note'),
  'new-page': () => newPage(),
  'arrange': () => arranger && arranger.open(),
  ...Object.fromEntries([1, 2, 3, 4, 5, 6, 7].map((n) => [`arrange-${n}`, () => arranger && arranger.applyKey(n)])),
  'pin': () => { const f = frontWin(); if (f && arranger) arranger.togglePin(f.ws, f.w); },
  'new-page-window': () => spawn('page'),
  'select-all': () => selectAll(),
  undo: () => {
    if (boardStep(true, 'menu')) return;
    const N = window.FlowNotes;
    if (N && typeof N.undo === 'function' && N.undo(document.activeElement)) return;
    const a = document.activeElement;
    if (isEditingTarget(a)) { document.execCommand('undo'); return; }
    if (performance.now() - spaceUndoneAt < 400) return;
    if (spaceUndoFirst()) undoSpace();
    else if (workspaceUndoReady()) undoWorkspaceClose();
    else document.execCommand('undo');
  },
  redo: () => { if (boardStep(false, 'menu')) return; const N = window.FlowNotes; if (!(N && typeof N.redo === 'function' && N.redo(document.activeElement))) document.execCommand('redo'); },
  'tab-next': () => withFrontPage((p) => p.stepTab && p.stepTab(1)),
  'tab-prev': () => withFrontPage((p) => p.stepTab && p.stepTab(-1)),
  // ⌘1-⌘9 open Ask's sources while its panel is up (ask.js menuKey), else the front page's tabs
  ...Object.fromEntries([1, 2, 3, 4, 5, 6, 7, 8].map((k) => [`tab-${k}`, () => askKey(k) || withFrontPage((p) => p.showTab && p.showTab(k))])),
  'tab-last': () => askKey(9) || withFrontPage((p) => p.showTab && p.showTab(9)),
  // a page window closed in the last 10 s with typing its site guards comes back first, else the front page's tab
  'tab-reopen': () => reopenHeld() || withFrontPage((p) => p.reopenTab && p.reopenTab()),
  'page-print': () => withFrontPage((p) => p.print && p.print()),
  'beside-right': () => besideKeys && besideKeys.key('right'),
  'beside-left': () => besideKeys && besideKeys.key('left'),
  'beside-above': () => besideKeys && besideKeys.key('above'),
  'beside-below': () => besideKeys && besideKeys.key('below'),
  'new-inside': () => spawn('inside'),
  'save-page': () => withFrontPage((p) => p.save()),
  'new-workspace': () => newWorkspace(),
  'close-window': () => {
    const f = frontWin();
    const r = f && WIN.get(f.w.id);
    if (r && r.page && r.page.closeTab()) return;
    if (f) closeAsked(f.ws, f.w);
    else if (SOLO) window.close();
  },
  'page-zoom-in': () => withFrontPage((p) => p.zoom(1)),
  'page-zoom-out': () => withFrontPage((p) => p.zoom(-1)),
  'page-zoom-reset': () => zoomReset(),
  search: () => openSearch(),
  'toggle-sidebar': () => toggleSidebar(),
  ports: () => window.FlowPorts.toggle(),
  'next-ws': () => step(1),
  'prev-ws': () => step(-1),
  'reload-page': () => withFrontPage((p) => p.reload()),
  'page-back': () => withFrontPage((p) => p.back()),
  'page-forward': () => withFrontPage((p) => p.forward()),
  'focus-address': () => withFrontPage((p) => p.focusAddress()),
  find: () => { const f = frontWin(); const r = f && WIN.get(f.w.id); if (!r) return; if (r.page) r.page.find(); else if (r.term) r.term.find(); },
  // View > Hibernate Away Workspaces (minutes; 0 never)
  ...Object.fromEntries([1, 5, 15, 30, 0].map((m) => [`hibernate-after-${m}`, () => { ui.hibernateMin = m; save(); }])),
};

/* ---------- other Flow windows saved: patch this one in place, keeping live bodies ---------- */
function patchObj(o, d, keep) {
  Object.keys(o).forEach((k) => { if (!(k in d) && !keep.includes(k)) delete o[k]; });
  Object.keys(d).forEach((k) => { if (!keep.includes(k)) o[k] = d[k]; });
  return o;
}
function applyRemote(s) {
  if (!s || s.v !== 12 || !Array.isArray(s.ws)) return;
  /* An edit here is still waiting for its save: send it against the state it was made on, so the store merges both, and
     take the merged copy the store sends back instead of this one, which would drop the edit. */
  if (saveTimer) {
    sendSave();
    return;
  }
  stateBase = JSON.parse(JSON.stringify(s));
  window.FlowNotes.remote(s.pages);
  window.FlowTrash.load(s.trash);
  const focused = document.activeElement && document.activeElement.closest ? document.activeElement.closest('.ned') : null;
  const fkey = focused ? focused.dataset.key : '';
  const atId = WS[cur] ? WS[cur].id : null;
  const localWs = new Map(WS.map((ws) => [ws.id, ws]));
  const localWin = new Map(), localNote = new Map();
  WS.forEach((ws) => {
    [...ws.windows, ...ws.closed].forEach((w) => localWin.set(w.id, w));
    ws.notes.forEach((n) => localNote.set(n.id, n));
  });
  // a page live here is the one place its tabs are current: another window's save can carry an older copy
  const winKeep = (id) => [...(busy.has(id) ? ['x', 'y', 'w', 'h', 'max'] : []), ...(fkey === `win:${id}` ? ['note'] : []),
    ...(livePage(WIN.get(id)) ? ['tabs', 'tab'] : [])];
  const noteKeep = (id) => [...(fkey === `note:${id}` ? ['body'] : []), ...(fkey === `title:${id}` ? ['title', 'titleSet'] : [])];
  // Each Flow window owns which workspace it shows and every view it has used. Main and pop-outs merge the workspaces'
  // contents, but a save from another window never switches or moves this window's board.
  const wsKeep = ['at', 'pan', 'panY', 'zoom'];
  const reuse = (list, map, keep) => (list || []).map((x) => (map.has(x.id) ? patchObj(map.get(x.id), x, keep(x.id)) : x));
  const mergeNode = (d) => {
    const old = localWs.get(d.id);
    const merged = {
      ...d,
      windows: reuse(d.windows, localWin, winKeep),
      closed: reuse(d.closed, localWin, () => []),
      notes: reuse(d.notes, localNote, noteKeep),
      children: (d.children || []).map(mergeNode),
    };
    untile(merged);
    if (!old) return merged;
    const views = FlowNav.viewOf(old);
    patchObj(old, merged, wsKeep);
    if (SEC.has(old.id)) Object.assign(old, views);
    if (SOLO && soloBase.has(old.id)) soloBase.set(old.id, FlowNav.viewOf(d));
    return old;
  };
  TOPS = s.ws.map(mergeNode);
  relist();
  ui.hinted = ui.hinted || !!(s.ui && s.ui.hinted);
  // which workspace the main window shows, and its sidebar, are the main window's: a pop-out carries them on as the
  // main window last saved them, so a pop-out's save never puts back what the main window showed when it opened
  if (SOLO && s.ui) { if (s.ui.at) ui.at = s.ui.at; ui.sbHidden = !!s.ui.sbHidden; }
  if (!SOLO) cur = Math.max(0, idx(atId));
  else if (idx(SOLO) < 0) { window.close(); return; }
  else cur = shown().some((ws) => ws.id === atId) ? idx(atId) : idx(SOLO);

  const keepWs = new Set(shown().map((ws) => ws.id));
  SEC.forEach((sx, id) => {
    if (keepWs.has(id)) return;
    sx.sec.remove();
    SEC.delete(id);
  });
  orderSections();
  shown().forEach((ws) => {
    if (!SEC.has(ws.id)) track.appendChild(buildWS(ws));
    const sx = SEC.get(ws.id);
    if (sx.sec.style.background !== ws.bg) sx.sec.style.background = ws.bg;
    ws.windows.forEach((w) => {
      const r = WIN.get(w.id);
      if (!r) {
        buildWin(ws, w);
        ensureBody(ws, w);
        return;
      }
      if (r.el.parentElement !== sx.canvas) {
        sx.canvas.appendChild(r.el);
        if (r.page) { r.page.dispose(); r.page = null; r.vis = null; }
      }
      ensureBody(ws, w);
      renderTitle(ws, w);
      fillEditors(ws, w);
      r.el.classList.toggle('noted', !!w.noted);
      r.el.classList.toggle('pinned', !!w.pin);
    });
  });
  const live = new Set();
  shown().forEach((ws) => ws.windows.forEach((w) => live.add(w.id)));
  [...WIN.keys()].forEach((id) => {
    if (live.has(id)) return;
    const r = WIN.get(id);
    disposeBody(r);
    r.el.remove();
    WIN.delete(id);
  });
  layoutAll();
  orderSections();
  jumpTo(cur);
  syncVisible();
  renderNav();
  renderSidebar();
  edges();
}

/* ---------- start ---------- */
let resolveReady;
const ready = new Promise((r) => { resolveReady = r; });
window.__flow = {
  ready,
  nav: () => nav,
  arranger: () => arranger,
  reopen: (wid) => reopen(WS[cur], wid),
  state: () => snapshot(),
  // the i-th top-level workspace, where it was last (tests); goNode goes to any workspace of the tree
  go: (i) => (TOPS[i] ? goNode(landing(TOPS[i])) : false),
  spawn: (kind) => { const w = spawn(kind); return w ? w.id : null; },
  openPage: (url) => { const w = openPageWin(WS[cur], url); return w ? w.id : null; },
  /* The tree: { id, name, children } from the top, the one on screen, and its moves, for tests and the agents. */
  tree: () => { const t = (n) => ({ id: n.id, name: n.name, windows: n.windows.length, children: childrenOf(n).map(t) }); return TOPS.map(t); },
  current: () => (WS[cur] ? WS[cur].id : null),
  goNode: (id) => goNode(WS[idx(id)]),
  addChild: (id, name) => { const ws = addChild(WS[idx(id)], false); if (ws && name) { ws.name = name; renderNav(); renderSidebar(); save(); } return ws ? ws.id : null; },
  moveNode: (id, parentId, index) => moveNode(WS[idx(id)], parentId == null ? null : parentId, index),
  closeWorkspace: (id) => closeWorkspace(WS.find((ws) => ws.id === id)),
  archive: (id) => window.FlowTrash.archive(WS.find((ws) => ws.id === id)),
  unarchive: (id, show) => window.FlowTrash.unarchive(WS.find((ws) => ws.id === id), { show: !!show }),
  undoWorkspaceClose: () => undoWorkspaceClose(),
  workspaceUndo: () => { const u = (ui.workspaceUndos || []).at(-1), e = u && window.FlowTrash.list().find((x) => x.ws.id === u.trash); return e ? cloneModel(e.ws) : null; },
  windows: () => WS.flatMap((ws) => ws.windows.map((w) => {
    const n = w.noteId ? noteById(ws, w.noteId) : null;
    const r = WIN.get(w.id);
    return { id: w.id, type: w.type, ws: ws.id, top: topOf(ws).id, title: winTitle(ws, w), url: n && n.kind === 'page' ? n.url : undefined, noteId: w.noteId, sessionId: w.sessionId, built: !!r, visible: !!(r && r.vis),
      hibernated: !!w.hibernated, awake: !!w.awake };
  })),
  /* batch 29: hibernate(id) { ok, reason? }; wake(id) { ok, error? } once attached when it shows; the workspace ones one
     result per window tried; hibernateAfter(ms) a test's delay, checked every second (null ends it) */
  hibernate: (id, opts) => { const L = locateAny(id); return L ? hibernateWin(L.ws, L.w, !!(opts && opts.byHand)) : Promise.resolve({ ok: false, reason: `there is no window ${id}` }); },
  wake: (id) => { const L = locateAny(id); return L ? wakeWin(L.ws, L.w) : Promise.resolve({ ok: false, error: `there is no window ${id}` }); },
  hibernateWorkspace: (wsId) => { const ws = WS.find((x) => x.id === wsId); return ws ? hibernateWorkspace(ws) : Promise.resolve([]); },
  wakeWorkspace: (wsId) => { const ws = WS.find((x) => x.id === wsId); return ws ? wakeWorkspace(ws) : Promise.resolve([]); },
  hibernateAfter: (ms) => hibernateAfter(ms),
  term: (id) => { const r = WIN.get(id); return (r && r.term) || null; },
  page: (id) => { const r = WIN.get(id); return (r && r.page) || null; },
  /* The first-run workspaces as seed() makes them (fresh session ids each call), without opening any of them. */
  seed: () => JSON.parse(JSON.stringify(seed())),
  /* Runs a native menu action as main would send it ('new-agent', 'next-ws', ...); false if there is no such action. */
  menu: (action) => { const f = MENU[action]; if (f) f(); return !!f; },
  /* Ask (ask.js, goto.js): ask(question) as Enter would; goTo(where, x) as a source's click does */
  ask: (question) => window.FlowAsk.ask(question).then((t) => !!t),
  askState: () => window.FlowAsk.state(),
  askTimes: () => window.FlowAsk.times(),
  goTo: (where, x) => window.FlowGoTo.goTo(where, x),
};

/* A workspace's menu (wsbg.js), from its pill or its row in the left sidebar: background, folder, where its agents
   start, then o.more (the sidebar's rows: arrange, new workspace inside, pop out), hibernate and wake, rename (o.rename,
   else the pill's), o.archive, delete (o.remove, else closing it, which puts it in the trash). */
function wsMenu(e, ws, o = {}) {
  if (!window.FlowWsMenu) return;
  const s = SEC.get(ws.id);
  window.FlowWsMenu.open(e, {
    el: s ? s.sec : null, bg: ws.bg,
    onBg: (css) => { ws.bg = css; if (s) s.sec.style.background = css; save(); renderSidebar(); },
    ...window.FlowTeams.runsOnMenu(ws, () => pickFolder(ws)),
    more: o.more || [],
    ...(sleepers(ws).length ? { onHibernate: () => hibernateWorkspaceByHand(ws) } : {}),
    ...([...ws.windows, ...ws.closed].some((w) => w.hibernated) ? { onWake: () => wakeWorkspace(ws) } : {}),
    onRename: o.rename || (() => renamePill(ws)),
    ...(o.archive ? { onArchive: o.archive } : {}),
    ...(parentOf(ws) || TOPS.filter(listed).length > 1 ? { onDelete: o.remove || (() => closeWorkspace(ws)) } : {}),
  });
}
/* The keys to the board: the front window of the space on screen, else nobody in the sidebar. */
function toBoard() {
  const f = frontWin();
  if (f) { keysTo(f.ws, f.w); return; }
  const a = document.activeElement;
  if (a && sb.contains(a)) a.blur();
}
/* What src/sidebar.js needs from the model and the window actions (FlowSidebar.mount). */
function sidebarHooks() {
  return {
    get WS() { return WS; }, get cur() { return cur; }, get ui() { return ui; }, get dragging() { return dragging; }, get renaming() { return renaming; },
    WIN, SOLO, els: { sb, sblist, q, spacesEl, viewport },
    esc, hostOf, prettyTitle, tilde, newId, ago, termTitle, isTerm, noteById, findWin, locate,
    save, go, toast, closeWorkspace, focusWin, openNote, openPageWin, closeWin, addWindow, reopen, endAgent, popOut,
    moveWindow, frontWin, freeSpot: (ws, w, h) => openSpot(ws, 'term', null), renameInline, renameAgent, showMenu, agentItems, forkSession, copyResume,
    copyText, openSessionIds, setDragSession: (id) => { dragSession = id; },
    members: (w) => (window.FlowTeams ? window.FlowTeams.members(w) : []), paneName: (p) => window.FlowTeams.paneName(p),
    // the tree (runs/h-tree-api.md)
    tops, parentOf, childrenOf, topOf, depthOf, family, listed, goNode, addChild, moveNode, renameNode, pathOf,
    // what a swipe over the right sidebar steps through: the tree on screen, depth first (Shift + four fingers' order)
    subsOf: (ws) => (SOLO ? shown().filter(listed) : family(ws)),
    // the left sidebar (h-left): a workspace row's menu and arrange choices, the keys to the board, agent states
    wsMenu, arrangeItems: (ws) => (arranger ? arranger.spaceItems(ws, null) : []), toBoard, agentState,
    typeTo: (w, text) => { const r = WIN.get(w.id); if (!r || !r.term || !r.term.type) return false; r.term.type(text); return true; },
    popped: (ws) => popped.has(ws.id),
    view: (ws) => nav.visible(ws), size: () => ({ vw: VW, vh: VH }),
    shownWindows: (ws) => ws.windows.filter((w) => !nav.away(ws, w)).map((w) => ({ w, g: geo(w) })),
  };
}
/* What src/trash.js needs (FlowTrash.init): the tree, the board, and the ways a workspace leaves and comes back. */
function trashHooks() {
  const T = () => window.FlowTrash;
  return {
    get ui() { return ui; }, SOLO,
    tops: () => TOPS,
    parentOf: (ws) => parentOf(ws),
    byId: (id) => WS.find((ws) => ws.id === id) || null,
    alive: (ws) => WS.includes(ws),
    current: () => (SOLO ? null : WS[cur] || null),
    ids: () => WS.map((ws) => ws.id),
    show: (ws) => { const i = WS.indexOf(ws); if (i >= 0 && i !== cur) go(i); },
    take: (ws) => detachWorkspace(ws, false),
    put: (ws, place, show) => attachWorkspace(ws, place, show),
    changed: () => { relist(); jumpTo(cur); renderNav(); renderSidebar(); syncVisible(); save(); },
    /* a hibernate or wake on its way settles first */
    settle: async (ws) => {
      const ids = new Set(T().windowsIn(ws).map(({ w }) => w.id));
      await Promise.all([...sleeping, ...wakings].filter(([id]) => ids.has(id)).map(([, p]) => p));
    },
    /* no teammate window is added or taken meanwhile (teams.js); returns the unlock */
    lock: async (ws) => {
      const teams = window.FlowTeams, locked = [];
      for (const n of T().nodes([ws])) if (await teams.beginClose(n)) locked.push(n);
      return () => locked.forEach((n) => teams.endClose(n));
    },
    closePopouts: async (ws) => (await Promise.all(T().nodes([ws]).map((n) => closeWorkspacePopouts(n)))).flat(),
    reopenPopouts: (ws, list) => reopenWorkspacePopouts(ws, list),
    flushPages: async (ws) => { for (const n of T().nodes([ws])) await flushPages(n); },
    flush: () => flushNow(),
    save, toast,
    untoast: () => { clearTimeout(toastTimer); toastEl.classList.remove('on'); },
    sleepable: (w) => sleepable(w) && !w.hibernated && !w.awake,
    hibernate: (ws, w) => hibernateWin(ws, w, true),
    end: endForGood,
    forget: (w) => flow.term.forget(w.id).catch((err) => console.error(`could not drop the hibernation record of ${w.id}`, err)),
    restoreKilled,
    title: (w) => termTitle(w),
    live: () => flow.term.list().then((list) => list.map((t) => t.id)),
  };
}
async function init() {
  if (!flow) {
    document.body.innerHTML = '<p style="padding:30px;color:#8d8d93">flow could not reach its backend (the preload script did not load).</p>';
    console.error('window.flow is missing: the preload script did not load');
    return;
  }
  window.FlowNotes.mount({
    locate, win: (id) => WIN.get(id), findWin, noteById, save, scheduleSidebar, renderSidebar, focusWin, addWindow, newId,
    // a note or page window comes back where it was, or where nothing is when that place is taken; nothing makes way
    freeSpot: (ws, w, h, sid) => openSpot(ws, w >= 46 ? 'page' : 'note', sid),
    removeWindow, updateNoteTitle, fitSoon, workspaces: () => WS,
    openLink: (id, url) => openLink(id, url),
    page: (id) => { const r = WIN.get(id); return (r && r.page) || null; },
    renderTitle, toast,
    renamed: () => { WS.forEach((ws) => ws.windows.forEach((w) => { if (w.type !== 'page') return; renderTitle(ws, w); const r = WIN.get(w.id); if (r && r.page && r.page.namesChanged) r.page.namesChanged(); })); renderSidebar(); },
  });
  if (window.FlowSidebar) window.FlowSidebar.mount(sidebarHooks());
  else console.error('sidebar.js did not load, so the sidebar cannot draw');
  if (window.FlowGoTo && window.FlowAsk) {
    window.FlowGoTo.mount({
      get WS() { return WS; }, get cur() { return cur; }, SOLO, go, focusWin, locate, locateAny, showSpace, zoneById, toast,
      reopen, wakeWin, title: winTitle,
      term: (id) => { const r = WIN.get(id); return (r && r.term) || null; },
      page: (id) => { const r = WIN.get(id); return (r && r.page) || null; },
    });
    // an edit still waiting for its save (a note typed in a moment ago) is saved before Ask searches, so the index has it
    window.FlowAsk.mount({ get WS() { return WS; }, get cur() { return cur; }, q, tilde, ago, noteWith, flushPending: () => (saveTimer ? flushNow() : null) });
  } else {
    console.error('ask.js or goto.js did not load, so ⌘K cannot ask');
  }
  if (window.FlowFiles) {
    window.FlowFiles.mount({
      get WS() { return WS; }, get cur() { return cur; }, els: { sb, sblist, q }, save, renderSidebar, toast, expand, tilde,
      openUrl: (ws, url, at) => window.FlowSidebar.openUrl(ws, url, at),
    });
  } else {
    console.error('files.js did not load, so the sidebar shows no files');
  }
  const saved = await flow.loadState();
  stateBase = saved && typeof saved === 'object' ? JSON.parse(JSON.stringify(saved)) : null;
  let restored = false;
  // main has made an older state the tree already (store.js, src/tree.js migrate), keeping the file as it was beside it
  if (saved && saved.v === 12 && Array.isArray(saved.ws) && saved.ws.length) {
    TOPS = saved.ws;
    ui = Object.assign(ui, saved.ui || {});
    restored = true;
  } else {
    if (saved) console.error(`the saved state is version ${saved.v}, not 12; starting from the first-run workspaces`);
    TOPS = seed();
  }
  relist();
  // the trash (src/trash.js); a workspace version 11 kept for its silent undo becomes an entry in it
  const bin = window.FlowTrash.clean(saved && saved.trash);
  const binned = !SOLO && window.FlowTrash.fromUndos(ui, bin, TOPS, Date.now());
  if (!Array.isArray(ui.workspaceUndos)) ui.workspaceUndos = [];
  window.FlowTrash.init(trashHooks(), bin);
  window.FlowTrash.mount($('sbtrash'));
  if (binned) save();
  if (window.FlowSidebar && WS.map(window.FlowSidebar.migrate).some(Boolean)) save();
  if (window.FlowNotes.load(saved && saved.pages)) save();
  if (SOLO && idx(SOLO) < 0) { document.body.innerHTML = '<p style="padding:30px;color:#8d8d93">that workspace no longer exists.</p>'; resolveReady(); return; }
  if (innerWidth < 900) setSbHidden(true);
  window.FlowShell.left.mount({
    sb, list: sblist, ui: () => ui, save,
    pinned: () => !sbHidden(), setPinned: (v) => { setSbHidden(!v); save(); },
    stepTop: (dir) => window.FlowSidebar.stepTop(dir),
    keepOut: () => !!(dragging || (renaming && sb.contains(renaming.el)) || (ctxEl && ctxEl.isConnected) || document.querySelector('.wsm')),
    toBoard,
  });
  window.addEventListener('shell:left', (e) => { if (e.detail.shown) pollTitles(); renderSidebar(); });
  measure();
  nav = window.FlowNav.mount({
    viewport, edgeL, edgeR,
    solo: SOLO ? 'ws' : '',
    current: () => WS[cur],
    workspaces: () => WS,
    path: (ws) => pathOf(ws),
    title: (ws, w) => winTitle(ws, w),
    track: () => track,
    beside: (kind, ws, dir) => besideOf(kind, ws, dir),
    place: (ws, dir) => placeBeside(ws, dir),
    stripAt: (ws) => stripAt(ws),
    goWs: (to, o) => goWs(to, o),
    canvas: (ws) => canvasOf(ws),
    geo: (w) => geo(w),
    size: () => ({ vw: VW, vh: VH }),
    busy: (on) => setDragging(on),
    changed: () => { renderSidebar(); save(); groupsSoon(); },
    unused: (ws, w) => window.FlowNotes.unused(ws, w),
    toast: (msg, ms, action) => toast(msg, ms, action),
    removeWindow: (ws, w) => removeWindow(ws, w),
    addWindow: (ws, w) => addWindow(ws, w),
    closeWorkspace,
    detachWorkspace,
    attachWorkspace,
    // a page live here goes to its pop-out: a save drops it from this window's pages, or this window's last claim on
    // it stands and the store keeps this window's old tabs over the pop-out's
    release: (w) => { const r = WIN.get(w.id); if (!r) return; const live = livePage(r); disposeBody(r); if (live) save(); },
    refresh: (ws) => { ws.windows.forEach((w) => ensureBody(ws, w)); layout(ws); syncVisible(); },
    moveWindows,
  });
  // After FlowNav.mount, which converts pans saved in px: no view copied here, or written back by snapshot(), is in px.
  if (SOLO) {
    // every workspace this pop-out shows keeps the main window's view; it opens on its own at the view it last had there
    shown().forEach((ws) => soloBase.set(ws.id, FlowNav.viewOf(ws)));
    const ws = WS[idx(SOLO)];
    soloSeen.add(ws.id);
    if (ws.popView) Object.assign(ws, FlowNav.viewOf(ws.popView));
  }
  await nav.ready;
  if (window.FlowGroups) {
    groups = window.FlowGroups.mount({
      current: () => WS[cur], nav, canvas: canvasOf, geo,
      size: () => ({ vw: VW, vh: VH }), elOf, apply: (w) => apply(w, w), newId, busy: (on) => setDragging(on),
      windows: (ws) => ws.windows.filter((w) => !nav.away(ws, w)),
      front: () => { const f = frontWin(); return f ? f.w : null; }, editing: (el) => isEditingTarget(el),
      settle: (ws) => { keepSpaceOrigin(ws); sizeCanvas(ws); }, changed: () => { renderSidebar(); save(); }, snap: boardSnap, board,
      fills: (ws, b) => { const v = nav.visible(ws); return !!b && b.x >= v.x - 0.5 && b.x + b.w <= v.x + v.w + 0.5 && b.y >= v.y - 0.5 && b.y + b.h <= v.y + v.h + 0.5 && (Math.abs(v.w - b.w) < 0.12 * v.w || Math.abs(v.h - b.h) < 0.12 * v.h || v.z >= 0.999); },
      frame: (ws, b) => { if (nav.frameTo) nav.frameTo(ws, b); },
    });
  } else {
    console.error('groups.js did not load, so windows cannot be grouped');
  }
  if (nav.recover(WS)) save();
  if (!restored) fitStartingLayout();
  cur = SOLO ? idx(SOLO) : Math.max(0, idx(ui.at));
  orderSections();
  z = Math.max(z, ...WS.flatMap((ws) => ws.windows.map((w) => w.z || 0)));
  buildAll();
  jumpTo(cur);
  // the keys go back to the terminal that had them: the front window of the workspace on screen
  const top = WS[cur] && WS[cur].windows.find((w) => elOf(w) && elOf(w).classList.contains('front'));
  if (top && WIN.get(top.id) && WIN.get(top.id).term) WIN.get(top.id).term.focus();
  renderNav();
  renderSidebar();
  edges();
  if (window.FlowDock) window.FlowDock.attach($('dock'));
  if (window.FlowArranger) {
    const onScreen = (ws, sid) => ws === WS[cur] && (sid || null) === curSpace(ws);
    arranger = window.FlowArranger.attach({
      current: () => { const ws = WS[cur]; return ws ? { ws, sid: curSpace(ws) } : null; },
      windows: (ws, sid) => ws.windows.filter((w) => (w.zone || null) === (sid || null) && !nav.away(ws, w)),
      front: (ws, sid) => {
        const f = onScreen(ws, sid) && frontWin();
        if (f) return f.w;
        return ws.windows.filter((w) => (w.zone || null) === (sid || null)).reduce((a, b) => (!a || (b.z || 0) > (a.z || 0) ? b : a), null);
      },
      size: () => ({ vw: VW, vh: VH }),
      visible: (ws, sid) => nav.visible(ws, sid || null),
      onScreen,
      holder: (ws, sid) => (sid ? zoneById(ws, sid) || null : ws),
      board: (fn) => board(fn),
      undo: () => boardStep(true, 'key'),
      layout: (ws) => layout(ws),
      setView: (ws, sid, v, animate) => {
        if (onScreen(ws, sid)) { nav.glide(ws, v, animate); return; }
        const zn = sid && zoneById(ws, sid);
        if ((sid || null) === curSpace(ws)) Object.assign(ws, v);
        else if (zn) Object.assign(zn, v);
        else Object.assign(ws, { mainPan: v.pan, mainPanY: v.panY, mainZoom: v.zoom });
      },
      elOf: (w) => elOf(w),
      canvas: (ws) => canvasOf(ws),
      viewport: () => viewport,
      save: () => save(),
      fit: () => fitSoon(),
      toast: (msg, ms) => toast(msg, ms),
      groupOf: (ws, id) => (ws.groups || []).find((x) => x.ids.includes(id)) || null,
      selected: () => (groups ? groups.selected() : []),
      title: (ws, w) => winTitle(ws, w),
      oscTitle: (w) => { const r = WIN.get(w.id); return (r && r.osc) || w.osc || ''; },
      sessionAt: (sid) => { if (!SESS) { loadSessions(); return 0; } const s = SESS.find((x) => x.id === sid); return s ? (typeof s.lastAt === 'number' ? s.lastAt : Date.parse(s.lastAt) || 0) : 0; },
    });
    // the dock's ▦ opens the arrange picker, as ⌃⌘A does; its other buttons make things (the dock's own click handler,
    // which this one keeps from seeing it)
    $('dock').addEventListener('click', (e) => {
      const b = e.target.closest('button[data-k="arrange"]');
      if (!b || dragging || dockCarried) return;
      e.stopImmediatePropagation();
      arranger.open();
    }, true);
  } else {
    console.error('arranger.js did not load, so no space can be arranged');
  }
  if (window.FlowAgents) {
    window.FlowAgents.mount({
      workspaces: () => WS, wsById: (id) => WS.find((ws) => ws.id === id) || null, current: () => WS[cur] || null,
      goWs: (ws) => { const i = WS.indexOf(ws); if (i >= 0 && i !== cur && !SOLO) go(i); },
      save, toast, newId, uuid, expand, termRequest, wakeCall, hibernateWin, hibernateDelay, focusWin, openNote,
      openPage: (ws, url) => openPageWin(ws, url),
      // the right panel (src/shell/right.js) shows the workspace on screen
      panelShows: (ws) => document.body.classList.contains('shell-right') && WS[cur] === ws,
    });
  } else {
    console.error('space/agents.js did not load, so the workspaces have no agent');
  }
  if (window.FlowBeside) {
    besideKeys = window.FlowBeside.attach({
      viewport,
      front: () => { const f = frontWin(); const el = f && elOf(f.w); return el ? { ...f, el } : null; },
      canOpen: (w) => w.type === 'page' || w.type === 'note' || (w.type === 'term' && (w.cmd === 'claude' || w.cmd === 'shell')),
      zoom: (ws) => nav.zoom(ws),
      toScreen: (ws, r) => { const v = nav.visible(ws), k = v.z; return { left: ((r.x - v.x) / 100) * VW * k, top: ((r.y - v.y) / 100) * VH * k, width: (r.w / 100) * VW * k, height: (r.h / 100) * VH * k }; },
      beside: (ws, w, side, split, dry) => nav.beside(ws, w, side, split, dry),
      open: (ws, w, side, split) => openBeside(ws, w, side, split),
      busy: (on) => setDragging(on),
      isBusy: () => document.body.classList.contains('busy'),
      avoid: () => [$('dock'), document.querySelector('.ov')].filter(Boolean).map((e) => e.getBoundingClientRect()),
    });
  }
  if (window.FlowOverview) {
    window.FlowOverview.mount({
      stage: $('stage'), dock: $('dock'), nav, geo, canvas: canvasOf, size: () => ({ vw: VW, vh: VH }),
      current: () => WS[cur], windows: (ws) => ws.windows.filter((w) => !nav.away(ws, w)),
      go: (ws, w) => focusWin(ws, w), busy: (on) => setDragging(on), changed: () => { renderSidebar(); save(); },
    });
  } else {
    console.error('overview.js did not load, so the bottom right shows no overview');
  }
  if (window.FlowTeams) {
    window.FlowTeams.mount({
      get WS() { return WS; }, get cur() { return cur; }, get VW() { return VW; }, get VH() { return VH; },
      locate, save, toast, addWindow, removeWindow, apply, sizeCanvas, focusWin, bringFront, besideSpot, toSpace: (ws, x, y) => nav.toSpace(ws, x, y), bottom: () => nav.bottom(),
      geo, elOf, termTitle, splitTitle, renderTitle, onTermTitle, scheduleSidebar, renderSidebar, remoteOpts, newId,
      tilde, setDragging, edgePan: (ws, x, y, moved) => x == null ? stopEdgePan(ws) : feedEdgePan(ws, x, y, moved), keepSpaceOrigin, rectHas, WIN, els: { viewport },
    });
  } else {
    console.error('teams.js did not load, so teammates stay as panes of their team');
  }
  if (window.FlowCtl) {
    window.FlowCtl.mount({
      get WS() { return WS; }, get cur() { return cur; }, SOLO, WIN, nav, size: () => ({ vw: VW, vh: VH }),
      // the tree: a space is a workspace node (runs/h-tree-api.md), so a zone id is a node id and each node has one space
      zoneById: (ws, id) => { const n = id ? WS[idx(id)] : null; return n && n !== ws ? { id: n.id, name: n.name, parent: (parentOf(n) || {}).id || null } : null; },
      curSpace: () => null, spaceOrder: (ws) => [null, ...family(ws).filter((n) => n !== ws).map((n) => n.id)],
      findWin, locateAny, noteById, winTitle, tilde, canFork, elsewhere: (id) => elsewhere.get(id) || null,
      board, boardStep, boardUndo, boardTop: () => boardPast[boardPast.length - 1] || null, boardSteps: () => boardPast.slice(), save, layout, sizeCanvas, keepSpaceOrigin, fitSoon, edges,
      resizeTo, freeSpot: (ws, w, h) => arranger.spawnCenter(ws, null, 'note', { w, h }), go, focusWin,
      showSpace: (ws, id) => { const n = id ? WS[idx(id)] : topOf(ws); if (n) goNode(n); }, bringFront, renderNav, renderSidebar, renderTitle, updateNoteTitle, fillEditors,
      spawnIn: (ws, kind, zone, rect, extra) => spawnNow(kind, null, ws, { zone, rect, extra }),
      openPageWin, closeWin, reopen, moveWindow, forkNow, hibernateWin, wakeWin,
      moveToSpace: (ws, w, id) => { const n = id ? WS[idx(id)] : topOf(ws); if (n && n !== ws) moveWindow(ws, w, n); },
      addZone: (ws) => addChild(ws, false),
    });
  } else {
    console.error('space/ctl.js did not load, so the workspace agent cannot see or change the board');
  }

  spacesEl.addEventListener('click', (e) => {
    if (renaming && renaming.el.contains(e.target)) return;
    const close = e.target.closest('[data-close-ws]');
    if (close) {
      e.preventDefault();
      e.stopPropagation();
      const ws = pillWs(close);
      if (ws) closeWorkspace(ws);
      return;
    }
    if (e.target.closest('#addws')) { newWorkspace(); return; }
    if (e.detail > 1 && e.timeStamp - szxAt < 500) return;
    // › on another workspace's pill: it opens on its top again next time
    const szx = e.target.closest('[data-szx]');
    if (szx) { e.stopPropagation(); szxAt = e.timeStamp; const ws = pillWs(szx); if (ws) { delete ws.at; renderNav(); save(); } return; }
    const pop = e.target.closest('[data-pop]');
    if (pop) { e.stopPropagation(); const ws = pillWs(pop); if (ws) popOut(ws.id); return; }
    // the pill of the tree on screen goes to its top; another pill to that workspace, where it was last
    const ws = pillWs(e.target);
    if (ws) { if (topOf(WS[cur]) === ws) { if (WS[cur] !== ws && !e.target.closest('.sz')) goNode(ws); } else goNode(landing(ws)); }
  });
  spacesEl.addEventListener('pointerdown', (e) => {
    if (e.target.closest('[data-close-ws]')) { e.preventDefault(); e.stopPropagation(); return; }
    navPressed = true;
  }, true);
  const navRelease = () => {
    if (!navPressed) return;
    navPressed = false;
    if (navHeld) { navHeld = false; setTimeout(renderNav, 0); }
  };
  document.addEventListener('pointerup', navRelease, true);
  document.addEventListener('pointercancel', navRelease, true);
  document.addEventListener('pointermove', (e) => { if (navPressed && !e.buttons) navRelease(); }, true);
  window.addEventListener('blur', navRelease);
  /* Right-click a workspace's name: its background (preset gradients, previewed as you point), folder, rename. */
  spacesEl.addEventListener('contextmenu', (e) => {
    const ws = pillWs(e.target);
    if (ws) wsMenu(e, ws, { archive: () => window.FlowTrash.archive(ws) });
  });
  spacesEl.addEventListener('dblclick', (e) => {
    if (e.target.closest('[data-pop]') || e.timeStamp - szxAt < 500) return;
    const ws = pillWs(e.target);
    if (!ws) return;
    const sz = e.target.closest('.sz');
    if (sz) { const sub = topOf(WS[cur]) === ws ? WS[cur] : landing(ws); if (sub !== ws) renameNode(sub, sz); }
    else renamePill(ws);
  });
  spacesEl.addEventListener('dragstart', (e) => {
    const t = e.target.closest('.sp');
    if (!t) return;
    e.dataTransfer.setData('text/plain', 'workspace:' + t.dataset.i);
    e.dataTransfer.effectAllowed = 'move';
  });
  spacesEl.addEventListener('dragend', (e) => {
    const t = e.target.closest('.sp');
    if (!t) return;
    const outside = e.screenX < window.screenX || e.screenX > window.screenX + window.outerWidth || e.screenY < window.screenY || e.screenY > window.screenY + window.outerHeight;
    const ws = outside && pillWs(t);
    if (ws) popOut(ws.id);
  });
  $('dock').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b && !dragging && !dockCarried) spawn(b.dataset.k); });
  $('dock').addEventListener('pointerdown', (e) => { const b = e.target.closest('button'); if (b) carryFromDock(e, b); });

  q.addEventListener('focus', () => loadSessions());
  q.addEventListener('blur', () => window.FlowShell.left.release('search'));
  $('sbpin').addEventListener('click', () => toggleSidebar());
  $('sbnew').addEventListener('click', () => newWorkspace());

  viewport.addEventListener('contextmenu', desktopCtx);
  document.addEventListener('wheel', backPageWheel, { capture: true, passive: false });
  window.addEventListener('keydown', boardKey, true);
  // typing anywhere in this window is newer than the board's last step: ⌘Z is the text's then
  document.addEventListener('beforeinput', (e) => { if (e.inputType !== 'historyUndo' && e.inputType !== 'historyRedo') editAt = performance.now(); }, true);
  document.addEventListener('keydown', (e) => { if (!e.metaKey && !e.ctrlKey && e.target.closest && e.target.closest('.xterm') && (e.key.length === 1 || e.key === 'Backspace' || e.key === 'Enter')) editAt = performance.now(); }, true);
  document.addEventListener('keydown', (e) => {
    if (e.metaKey && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'k') { e.preventDefault(); openSearch(); return; }
    if (e.metaKey && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'z' && !isEditingTarget(e.target)) {
      if (spaceUndoFirst()) { e.preventDefault(); e.stopPropagation(); undoSpace(); }
      else if (workspaceUndoReady()) { e.preventDefault(); e.stopPropagation(); undoWorkspaceClose(); }
      return;
    }
    if (e.key === 'Escape') { if (e.target === q) { q.value = ''; renderSidebar(); q.blur(); } return; }
    if (isEditingTarget(e.target)) return;
    if (e.key === '/') { e.preventDefault(); openSearch(); return; }
    if ((e.ctrlKey || e.altKey) && !e.metaKey && (e.key === 'ArrowRight' || e.key === 'ArrowLeft')) {
      e.preventDefault();
      step(e.key === 'ArrowRight' ? 1 : -1);
    }
  });

  let nativeDrag = false, nativeEdgeWs = null;
  const stopNativeEdge = () => {
    stopEdgePan(nativeEdgeWs);
    nativeEdgeWs = null;
    if (nativeDrag) { nativeDrag = false; setDragging(false); }
  };
  const moveNativeEdge = (e) => {
    if (!nativeDrag) return;
    const ws = WS[cur];
    if (nativeEdgeWs && nativeEdgeWs !== ws) stopEdgePan(nativeEdgeWs);
    nativeEdgeWs = ws;
    feedEdgePan(ws, e.clientX, e.clientY);
  };
  const endNativeDrag = () => {
    stopNativeEdge();
    if (window.FlowSidebar && window.FlowSidebar.nativeDragEnd) window.FlowSidebar.nativeDragEnd();
  };
  document.addEventListener('dragstart', (e) => {
    if (dragging) { e.preventDefault(); return; }
    nativeDrag = true;
    setDragging(true);
  }, true);
  document.addEventListener('drag', moveNativeEdge, true);
  document.addEventListener('dragover', moveNativeEdge, true);
  document.addEventListener('dragleave', (e) => {
    if (!nativeDrag || e.relatedTarget) return;
    const r = viewport.getBoundingClientRect();
    if (e.clientX <= r.left || e.clientX >= r.right || e.clientY <= r.top || e.clientY >= r.bottom) stopEdgePan(nativeEdgeWs);
  }, true);
  document.addEventListener('dragend', endNativeDrag, true);
  document.addEventListener('drop', () => setTimeout(endNativeDrag, 0), true);
  window.addEventListener('blur', endNativeDrag);

  const carriedFile = () => window.FlowFiles && window.FlowFiles.dragging && window.FlowFiles.dragging();
  viewport.addEventListener('dragover', (e) => {
    const file = carriedFile();
    if (!dragSession && !file) return;
    const ws = WS[cur];
    if (!ws) return;
    /* A window body owns its file drop (a terminal copies across machines; a note takes the path as text). */
    if (file && e.target.closest && e.target.closest('.win')) return;
    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer.dropEffect = 'copy';
    viewport.classList.add('drop');
  }, true);
  viewport.addEventListener('dragleave', (e) => { if (!viewport.contains(e.relatedTarget)) viewport.classList.remove('drop'); });
  viewport.addEventListener('drop', (e) => {
    const file = carriedFile();
    if (!dragSession && !file) return;
    if (file && e.target.closest && e.target.closest('.win')) { stopNativeEdge(); return; }
    e.preventDefault();
    e.stopPropagation();
    const ws = WS[cur];
    stopNativeEdge();
    viewport.classList.remove('drop');
    /* The world point is taken after the last edge-pan frame. Opening a file is async, so pass that point through. */
    const hand = nav.toSpace(ws, e.clientX, e.clientY);
    if (file) {
      window.FlowFiles.dropOnBoard(ws, { world: true, hand });
      return;
    }
    const sid = dragSession;
    dragSession = null;
    focusWin(ws, openSession(sid, { x: Math.max(0, hand.x - 12), y: Math.max(FlowNav.TOP, hand.y - 4), hand }));
  }, true);
  /* A file dropped anywhere but a terminal must never replace the app with that file. */
  document.addEventListener('dragover', (e) => { if (!e.defaultPrevented) { e.preventDefault(); e.dataTransfer.dropEffect = 'none'; } });
  document.addEventListener('drop', (e) => e.preventDefault());
  /* A file dragged in from outside drops on any page in view, in front or not, as on the Mac: while the drag is over
     this window, the shield that keeps a first click out of a page behind steps aside (app.css body.filedrag). It ends
     when the drag leaves the window, drops here, after a drop into a page or the drag leaving one (fileDragDone), or at
     the first move after a drop into a page. */
  const fileDrag = (on) => { clearTimeout(fileDragTimer); document.body.classList.toggle('filedrag', on); };
  document.addEventListener('dragenter', (e) => { if (e.dataTransfer && e.dataTransfer.types.includes('Files')) fileDrag(true); }, true);
  document.addEventListener('dragover', () => clearTimeout(fileDragTimer), true);
  document.addEventListener('dragleave', (e) => { if (!e.relatedTarget && (e.clientX <= 0 || e.clientY <= 0 || e.clientX >= innerWidth || e.clientY >= innerHeight)) fileDrag(false); }, true);
  document.addEventListener('drop', () => fileDrag(false), true);
  document.addEventListener('pointermove', () => { if (document.body.classList.contains('filedrag')) fileDrag(false); }, true);

  flow.onStateChanged((s) => applyRemote(s));
  flow.onFlushPages(() => flushPages());
  // a page's download belongs to the page's workspace from its start, so it lands there however its tab or window ends
  flow.onDownloadStarted(({ id, guestId }) => {
    const hit = [...WIN.entries()].find(([, r]) => r.page && r.page.guests().includes(guestId));
    const L = hit && locate(hit[0]);
    if (L) flow.downloadIn(id, L.ws.id);
  });
  flow.onDownloadDone((d) => {
    const ws = WS.find((x) => x.id === d.wsId);
    if (ws && window.FlowFiles) window.FlowFiles.downloaded(ws, d);
  });
  // a crash or a power cut skips the flush: the main window keeps the shells' folders a minute fresh
  if (!SOLO) setInterval(() => keepShellFolders().then((moved) => { if (moved) save(); }, (err) => console.error('could not read where the shells are', err)), 60000);
  if (!SOLO) setInterval(() => keepLiveSessions(null, true).then((changed) => { if (changed) save(); }, (err) => console.error('could not read the conversations in the terminals', err)), 20000);
  if (!SOLO) {
    if (flow.popouts && flow.onPopouts) {
      const takePops = (list) => {
        popped = new Set((Array.isArray(list) ? list : []).map((p) => p && p.ws).filter(Boolean));
        markScreen();
        renderSidebar();
      };
      flow.popouts().then(takePops, (err) => console.error('could not read which workspaces are in pop-outs', err));
      flow.onPopouts(takePops);
    }
    // every workspace not on screen counts as left now (markScreen in syncVisible)
    scheduleHibernate();
  }
  flow.onUnsavedPages(onUnsavedPages);
  if (flow.term.onHeld) {
    flow.term.onHeld(onHeld);
    flow.term.held().then((list) => list.forEach((x) => onHeld(x.id, x.holder, { sessionId: x.sessionId })),
      (err) => console.error('could not read which conversations are live elsewhere', err));
  }
  flow.onMenu((action) => {
    if (window.FlowShell && (window.FlowShell.takers || []).some((f) => f(action))) return;
    const f = MENU[action];
    if (f) f(); else console.warn(`unknown menu action: ${action}`);
  });
  // the trackpad's touches (macOS, main's touch.js): three fingers move the workspaces under them (MAC_NOTES 25)
  if (flow.onFingers) flow.onFingers((f) => { fingersAt = performance.now(); if (f && f.tap2) doubleTap(f.tap2); nav.fingers(f); });
  if (!SOLO && flow.onFullDiskAccess) flow.onFullDiskAccess(fullDiskCard);
  window.addEventListener('beforeunload', () => { flushNow(); });
  if (window.FlowShell && window.FlowShell.right) {
    window.FlowShell.right.mount({
      get ui() { return ui; }, save, tilde,
      node: () => WS[cur] || null,
      path: (ws) => pathOf(ws),
      step: (dir) => { const to = besideOf('space', WS[cur], dir); return !!to && goNode(to); },
      attach: (el) => { if (window.FlowSidebar) window.FlowSidebar.attach(el); },
      render: renderSidebar,
      dragging: () => !!dragging,
      focusBoard: () => { const f = frontWin(); if (f) keysTo(f.ws, f.w); else if (document.activeElement) document.activeElement.blur(); },
    });
  } else {
    console.error('shell/right.js did not load, so there is no right sidebar');
  }
  if (window.FlowChat && !SOLO) {
    window.FlowChat.mount({
      get ui() { return ui; }, save, toast,
      stage: () => $('stage'),
      sidebar: () => document.getElementById('rp'),
      node: () => WS[cur] || null,
      wsById: (id) => WS.find((ws) => ws.id === id) || null,
      titleOf: (id) => { const L = locateAny(id); return L ? winTitle(L.ws, L.w) : ''; },
      focusBoard: () => { const f = frontWin(); if (f) keysTo(f.ws, f.w); else if (document.activeElement) document.activeElement.blur(); },
    });
  } else if (!SOLO) {
    console.error('space/chat.js did not load, so the workspace agent has no chat');
  }

  new ResizeObserver(() => {
    track.classList.add('noanim');
    measure();
    layoutAll();
    edges();
    requestAnimationFrame(() => requestAnimationFrame(() => track.classList.remove('noanim')));
  }).observe(viewport);

  if (!restored) save();
  resolveReady();
}

init().catch((err) => {
  console.error('flow failed to start', err);
  // the window's own buttons stay reachable whatever state the sidebar was left in
  sb.classList.remove('hide');
  window.dispatchEvent(new CustomEvent('shell:left', { detail: { shown: true } }));
  toast(`flow failed to start: ${(err && err.message) || err}`, 10000);
});
})();

