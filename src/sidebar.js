/* FlowSidebar: the sidebar and ⌘K (BRIEF 3.0; SHELL.md section 2). app.js mounts it once with hooks into its model and
   calls render() whenever something it shows has changed.
   The left list is the tree of workspaces and nothing else (owner: "multi workspace traversal on the left vertical", "a
   folder structure where everything at the top is at the same hierarchy level and then you can do sub folders"): one
   row per workspace, its children under it, the one on screen lit, how many agents, notes and pages it holds, a live
   dot while an agent in it works; pointing at a row a moment shows its board in miniature. A click shows it and keeps
   the keys in the list: ↑ ↓ go from row to row showing each (owner: "as i use the arrow up and down keys ... open all of
   those pages as i land on each"), → ← unfold and fold, Enter gives the keys to the board. Rows drag to reorder and nest.
   What is in the workspace on screen is listed in the right sidebar (attach), never in the tree (owner, Dec 18 13:18).
   Inside a workspace, its main space's tools come first, then each
   sub-workspace's heading with its own; a click goes there, and the one on screen is marked. Under each: agents (a team
   folded, with its count; asleep ones folded into one row), notes, browser (open pages; in the main workspace also the
   saved pages by section, a saved page that is open showing once), and files: the workspace's in the main one, a
   sub-workspace's own folder and downloads in it.
   Notes and pages share one section model, kept by notes.js. Nothing to make a new one shows at rest: while the
   pointer is over notes or browser, a "+" at the right of its heading makes an empty section, named in place; while a
   row is dragged, the heading of each group that can take it reads "+ new section", the end of the list "+ new
   sub-workspace", and a drop on either makes one with that tool inside. Nothing in the list moves for either. The
   workspace row's menu makes a new sub-workspace.
   A row's × closes an open page, saved or not, and deletes what is closed, with undo. Every row drags onto a
   workspace's row (or pill), a sub-workspace or a section. A double-click renames any row in place. */
(() => {
  'use strict';

  let A = null;
  let esc, hostOf, prettyTitle, tilde, newId, ago, termTitle, isTerm, noteById, zoneById, findWin, locate, zoneOf, curSpace, inSpace;
  let save, go, toast, focusWin, openNote, openPageWin, closeWin, addWindow, reopen, endAgent, popOut, showSpace, moveToSpace;
  let moveWindow, frontWin, freeSpot, renameInline, renameAgent, renameZone, showMenu, agentItems, forkSession, copyResume;
  let copyText, openSessionIds;
  let sb, sblist, q, spacesEl, viewport, WIN, SOLO, SOLO_ZONE;
  const NOTES = () => window.FlowNotes;
  /* A row names its workspace by id: the list can be older than the workspaces (it is made again a moment later, or
     after a press or a name being typed), and a place in A.WS may by then be another workspace's. */
  const byId = (id) => (id && A.WS.find((ws) => ws.id === id)) || null;
  const wsAt = (el) => byId(el && el.dataset.ws);

  /* One key for an address everywhere (open, saved, never twice, page records): notes.js's for web pages; anything
     else (a file, a blank page) by its address without a #fragment or a trailing slash. */
  const plainUrl = (u) => String(u || '').trim().replace(/#.*$/, '').replace(/\/+$/, '');
  const normUrl = (u) => (NOTES() && NOTES().key && NOTES().key(u)) || plainUrl(u);
  /* One name per page wherever it shows: the owner's, kept in the page's record by notes.js, else the page's own. */
  const nameOf = (url) => (NOTES() && NOTES().nameOf ? NOTES().nameOf(url) : '');
  const pageName = (url, own) => nameOf(url) || own || '';
  const noteName = (n) => (NOTES() && NOTES().noteName ? NOTES().noteName(n) : n.title);
  const remoteOf = (w) => (w.where && w.where !== 'this Mac' ? w.where : '');
  const spaceOf = (ws, w) => zoneOf(ws, w);
  function agentText(w) {
    const r = WIN.get(w.id);
    const screen = r && r.term && r.vis ? r.term.getText(400) : '';
    return `${w.note || ''} ${w.osc || ''} ${screen || ''}`;
  }

  /* Teams and sub-workspaces start folded (ui.open lists the unfolded ones); the main workspace, sections and groups
     start unfolded. ui.closed records any explicit fold, including the space on screen. Keys are
     `${ws.id}:<kind>:<id>`. */
  const FOLDED = new Set(['t', 'z', 'w', 's']);
  const kindOf = (key) => key.split(':')[1];
  const explicitlyClosed = (key) => (A.ui.closed || []).includes(key);
  const unfolded = (key) => !explicitlyClosed(key) && (FOLDED.has(kindOf(key)) ? (A.ui.open || []).includes(key) : true);
  function toggleKey(key, down = unfolded(key)) {
    const ui = A.ui, next = !down;
    const closed = ui.closed || [];
    ui.closed = next ? closed.filter((x) => x !== key) : closed.includes(key) ? closed : [...closed, key];
    if (FOLDED.has(kindOf(key))) {
      const open = ui.open || [];
      ui.open = next ? open.includes(key) ? open : [...open, key] : open.filter((x) => x !== key);
    }
    render();
    save();
  }

  /* ---------- teams: the windows a lead spawned (w.mate.lead) or that were dropped on it (w.group) ---------- */
  const leadOf = (w) => (w.mate && w.mate.lead) || w.group || null;
  const isMember = (w, team) => leadOf(w) === team.id;
  function teamOf(ws, w) {
    const id = leadOf(w);
    return id ? findWin(ws, id) || ws.closed.find((x) => x.id === id) || null : null;
  }
  const membersOf = (ws, team) => [...ws.windows, ...ws.closed].filter((w) => isMember(w, team));
  /* A team that has no member windows yet may still run its teammates as tmux panes inside it. */
  const panesOf = (team) => (A.members ? A.members(team) : []);

  /* ---------- saved pages: ws.saved = [{ id, url, title, section, at }], section a page section's id; what a page is
     about lives in its page record (notes.js) ---------- */
  const savedOf = (ws) => ws.saved || (ws.saved = []);
  /* Sections are notes.js's. Without it the sidebar still draws them, but cannot make, move into or delete them, and
     says why in the console. */
  const pageSections = (ws) => (NOTES() ? NOTES().sections(ws, 'page') : ws.notes.filter((n) => n.kind === 'folder' && n.holds === 'page'));
  const isPageSection = (ws, id) => pageSections(ws).some((f) => f.id === id);
  const findSaved = (ws, url) => { const u = normUrl(url); return u ? (ws.saved || []).find((s) => normUrl(s.url) === u) || null : null; };
  const sectionTitle = (ws, id) => { const f = noteById(ws, id); return f ? f.title : 'saved'; };
  /* A section belongs to a space: its zone, a sub-workspace's id kept by notes.js, or main without one (or once that
     sub-workspace is gone). A saved page or a note in a section is in the section's space. */
  const secSpace = (ws, f) => (f && f.zone && zoneById(ws, f.zone) ? f.zone : '');
  const withZone = (o, zone) => (zone ? { ...o, zone } : o);
  /* The section used last in a space ('' for main), else its first, else a new one there called "saved". A notes.js
     that keeps no space on its sections (no moveSection) has main's only. */
  function lastSection(ws, zone = '') {
    if (zone && !(NOTES() && NOTES().moveSection)) zone = '';
    const here = (id) => isPageSection(ws, id) && secSpace(ws, noteById(ws, id)) === zone;
    const used = (ws.saved || []).filter((s) => here(s.section));
    if (used.length) return used.reduce((a, b) => (b.at >= a.at ? b : a)).section;
    const first = pageSections(ws).find((f) => secSpace(ws, f) === zone);
    return first ? first.id : NOTES() ? NOTES().newSection(ws, withZone({ holds: 'page', title: 'saved' }, zone)).id : null;
  }
  /* Pages redraw their star and their new-tab list after any change to what is saved. */
  function savedChanged() {
    WIN.forEach((r) => { if (r.page && r.page.savedChanged) r.page.savedChanged(); });
  }
  /* Saves a url into a section (sectionId; without one, the section used last in the space it is saved from). A url
     saved already only moves when a section is given. */
  function savePage(ws, url, title, sectionId, zone = '') {
    if (!normUrl(url)) return null;
    let s = findSaved(ws, url);
    const sec = sectionId && isPageSection(ws, sectionId) ? sectionId : s ? s.section : lastSection(ws, zone);
    if (!sec) { toast('could not save the page: notes.js, which keeps the sections, did not load', 6000); return null; }
    if (s) {
      s.section = sec;
      if (title) s.title = title;
      s.at = Date.now();
    } else {
      s = { id: newId('s'), url, title: title || prettyTitle(url), section: sec, at: Date.now() };
      savedOf(ws).push(s);
    }
    render();
    save();
    savedChanged();
    return s;
  }
  function moveSaved(ws, id, sectionId) {
    const s = (ws.saved || []).find((x) => x.id === id);
    if (!s || !isPageSection(ws, sectionId)) return false;
    s.section = sectionId;
    s.at = Date.now();
    render();
    save();
    savedChanged();
    return true;
  }
  /* quiet: the page's own star says what happened, and clicking it again puts it back. */
  function removeSaved(ws, id, quiet) {
    const list = savedOf(ws);
    const i = list.findIndex((x) => x.id === id);
    if (i < 0) return;
    const s = list.splice(i, 1)[0];
    render();
    save();
    savedChanged();
    if (quiet) return;
    toast(`${pageName(s.url, s.title) || hostOf(s.url)} removed from saved`, 6000, { label: 'undo', run: () => {
      if (!isPageSection(ws, s.section)) s.section = lastSection(ws);
      list.splice(Math.min(i, list.length), 0, s);
      render();
      save();
      savedChanged();
    } });
  }
  /* What a page window gets for its star and its new-tab list, bound to the window's workspace when called. Sections
     reach page.js as their names. */
  function savedHooks(winId) {
    const wsOf = () => { const L = locate(winId); return L ? L.ws : A.WS[A.cur]; };
    const view = (ws, s) => (s ? { ...s, section: sectionTitle(ws, s.section), ws: ws.id, wsName: ws.name } : null);
    return {
      find: (url) => { const ws = wsOf(); return view(ws, findSaved(ws, url)); },
      save: (o) => { const L = locate(winId), ws = L ? L.ws : A.WS[A.cur]; const z = L && L.w && L.w.zone && zoneById(ws, L.w.zone) ? L.w.zone : ''; return view(ws, savePage(ws, o && o.url, o && o.title, null, z)); },
      remove: (id) => removeSaved(wsOf(), id, true),
      all: () => { const here = wsOf(); return A.WS.flatMap((ws) => (ws.saved || []).map((s) => ({ ...view(ws, s), here: ws === here }))); },
    };
  }
  /* The name of the section a url is saved in, or null. */
  function savedSection(ws, url) {
    const s = findSaved(ws, url);
    return s ? sectionTitle(ws, s.section) : null;
  }

  /* Every page open in a workspace, one per tab, with the sub-workspace it is in. */
  function openPages(ws) {
    return ws.windows.filter((w) => w.type === 'page').flatMap((w) => {
      const n = noteById(ws, w.noteId);
      const tabs = Array.isArray(w.tabs) && w.tabs.length ? w.tabs : n ? [{ url: n.url || '', title: n.title || '' }] : [];
      return tabs.map((t, i) => ({ w, n, i, url: t.url || '', title: t.title || (t.url ? prettyTitle(t.url) : 'new page'), zone: spaceOf(ws, w) }));
    });
  }
  /* A tab with nothing opened in it yet is not a page, so it has no row; a file shows on its row in files, marked open. */
  const blank = (p) => !p.url || p.url === 'about:blank';
  const fileTab = (p) => /^flow-file:/i.test(p.url);
  const openOf = (s, open) => { const u = normUrl(s.url); return open.find((p) => normUrl(p.url) === u) || null; };
  /* Shows one tab of a page window, or closes it (the window when it is the last tab). */
  function showTab(ws, w, i, quiet) {
    focusWin(ws, w, quiet);
    const r = WIN.get(w.id);
    if (r && r.page && r.page.selectTab) r.page.selectTab(i);
  }
  function closeTab(ws, w, i) {
    const r = WIN.get(w.id);
    if (r && r.page && r.page.closeTab && (w.tabs || []).length > 1 && r.page.closeTab(i)) return;
    closeWin(ws, w);
  }
  /* A page by its address: where it is open, else a page window of its own in free room (openPageWin with no window
     to stand beside, so nothing moves); never a tab in another page. */
  function openUrl(ws, url, dropAt) {
    const at = openPages(ws).find((p) => normUrl(p.url) === normUrl(url));
    if (at) {
      showTab(ws, at.w, at.i);
      /* the same file at another address (a link out of a report's folder was refused there) loads at the one asked for;
         a web page, or a file scrolled to a heading, is only shown */
      if (/^flow-file:/i.test(url) && at.url.split('#')[0] !== url.split('#')[0]) {
        const r = WIN.get(at.w.id);
        if (r && r.page && r.page.navigate) r.page.navigate(url);
      }
      return at.w;
    }
    const w = openPageWin(ws, url, null, null, null, dropAt);
    render();
    save();
    return w;
  }
  /* A saved page opens like any address; what was written about it is in its page record, wherever it opens. */
  function openSaved(ws, id) {
    const s = (ws.saved || []).find((x) => x.id === id);
    return s ? openUrl(ws, s.url) : null;
  }

  /* Once per workspace, when it has no saved list yet: pages leave the notes. A folder that held only pages becomes a
     page section; pages in a folder that also held notes go to a page section of the same name; a closed page with
     something written about it goes to "saved". Nothing is deleted: every page note stays, open ones stay open, and
     ⌘K finds the closed ones. True when it changed something. */
  function migrate(ws) {
    if (Array.isArray(ws.saved)) return false;
    ws.saved = [];
    const open = new Set(ws.windows.map((w) => w.noteId).filter(Boolean));
    const kids = (id) => ws.notes.filter((n) => n.parent === id);
    const secs = new Map();
    ws.notes.filter((n) => n.kind === 'folder').forEach((f) => {
      const k = kids(f.id);
      if (k.length && k.every((n) => n.kind === 'page')) { f.holds = 'page'; secs.set(f.id, f); } else if (!f.holds) f.holds = 'note';
    });
    const section = (key, title) => {
      if (!secs.has(key)) { const s = { id: newId('f'), kind: 'folder', title, holds: 'page' }; ws.notes.push(s); secs.set(key, s); }
      return secs.get(key);
    };
    ws.notes.filter((n) => n.kind === 'page').forEach((n, i) => {
      const f = n.parent ? noteById(ws, n.parent) : null;
      const keep = f || (!open.has(n.id) && String(n.body || '').trim());
      if (keep && normUrl(n.url) && !findSaved(ws, n.url)) {
        const sec = f ? section(f.id, f.title) : section('', 'saved');
        ws.saved.push({ id: newId('s'), url: n.url, title: n.title || prettyTitle(n.url), section: sec.id, at: Date.now() + i });
      }
      delete n.parent;
    });
    return true;
  }

  /* ---------- hovering a page row shows its brief (notes.js): title, site, what it is about, the start of what was
     written about it (owner's Notion browser page) ---------- */
  let cardEl = null, cardTimer = 0, cardRow = null;
  function pageOf(ws, act) {
    const [k, id, ti] = act.split('|');
    if (k === 'saved') { const s = (ws.saved || []).find((x) => x.id === id); const at = s && openOf(s, openPages(ws)); return s ? { url: s.url, title: at ? at.title : (recordOf(normUrl(s.url)) || {}).title || s.title } : null; }
    if (k === 'tab') { const t = openPages(ws).find((p) => p.w.id === id && p.i === +ti); return t ? { url: t.url, title: t.title } : null; }
    if (k === 'rec') { const r = recordOf(id); return r ? { url: r.url, title: r.title } : null; }
    return null;
  }
  function showCard(row) {
    hideCard();
    const ws = wsAt(row);
    const pg = ws && row.isConnected && pageOf(ws, row.dataset.act);
    if (!pg || !pg.url) return;
    cardEl = document.createElement('div');
    cardEl.className = 'sbcard';
    if (NOTES() && NOTES().brief) cardEl.appendChild(NOTES().brief(pg.url, pg.title));
    else cardEl.innerHTML = `<div class="sbc-t">${esc(pg.title || hostOf(pg.url))}</div><div class="sbc-u">${esc(pg.url.replace(/^https?:\/\/(www\.)?/, ''))}</div>`;
    document.body.appendChild(cardEl);
    const r = row.getBoundingClientRect(), m = cardEl.getBoundingClientRect();
    /* beside the sidebar the row is in: right of the left one, left of the right one */
    const right = rlist && rlist.contains(row) ? (rlist.closest('aside') || rlist).getBoundingClientRect() : null;
    cardEl.style.left = `${right ? Math.max(6, right.left - m.width - 8) : sb.getBoundingClientRect().right + 8}px`;
    cardEl.style.top = `${Math.max(6, Math.min(r.top - 6, innerHeight - m.height - 6))}px`;
  }
  function hideCard() {
    clearTimeout(cardTimer);
    if (cardEl) { cardEl.remove(); cardEl = null; }
  }

  /* ---------- the rows ---------- */
  function rowsFor(ws, all) {
    const i = A.WS.indexOf(ws);
    const rows = [];
    /* the space the rows being added are in: '' for the main workspace, else the sub-workspace's id */
    let sp = '', sd = 0;
    const add = (grp, depth, glyph, label, meta, act, o = {}) => rows.push({ grp, depth, glyph, label, meta: meta ? String(meta) : '', act, ws: i, sd,
      dim: !!o.dim, path: o.path || '', text: o.text || '', pop: o.pop || '', end: o.end || '', detach: o.detach || '', close: o.close || '', del: o.del || '',
      unsave: o.unsave || '', tog: o.tog || '', drag: o.drag || '', drop: o.drop || '', here: !!o.here, url: o.url || '', space: sp,
      state: o.state || '' });
    const text = (w) => (all ? agentText(w) : '');
    const open = openPages(ws);
    const recs = new Map(NOTES() && NOTES().records ? NOTES().records().map((r) => [r.key, r]) : []);
    const ownTitle = (s, at) => (at ? at.title : (recs.get(normUrl(s.url)) || {}).title || s.title);
    const saved = ws.saved || [];
    const savedUrl = new Set(saved.map((s) => normUrl(s.url)));
    const unsaved = (p) => !savedUrl.has(normUrl(p.url));
    const under = (where, label) => (where ? `${where} › ${label}` : '');
    const loose = (w) => !teamOf(ws, w);
    /* Every agent, shell and team row has a ×. It ends what Flow started; a VM session Flow only attached to keeps
       running there, and its × closes Flow's window onto it. */
    const ender = (w, closed) => (w.attach && !closed ? { detach: w.id } : { end: w.id });
    const stateOf = (w) => (A.agentState ? A.agentState(w) : '');
    const agent = (grp, depth, w, where) => {
      const title = termTitle(w);
      if (w.type === 'team') {
        const mates = membersOf(ws, w), panes = mates.length ? [] : panesOf(w), n = mates.length + panes.length;
        const key = `${ws.id}:t:${w.id}`, down = n && (all || unfolded(key));
        const closed = ws.closed.includes(w);
        add(grp, depth, n ? (down ? '▾' : '▸') : '◫', title, [remoteOf(w), n || ''].filter(Boolean).join(' · '), closed ? `reopen|${w.id}` : `win|${w.id}`,
          { dim: closed, ...ender(w, closed), text: text(w), path: under(where, title), tog: n ? key : '', drag: `${closed ? 'closed' : 'win'}|${w.id}`, state: closed ? '' : stateOf(w) });
        if (!down) return;
        mates.forEach((m) => agent(grp, depth + 1, m, title));
        panes.forEach((p) => add(grp, depth + 1, '›_', A.paneName(p), '', `mate|${w.id}|${p.paneId}`, { path: `${title} › ${A.paneName(p)}`, text: `${p.title || ''} ${p.command || ''} ${p.cwd || ''}` }));
        return;
      }
      if (ws.closed.includes(w)) {
        add(grp, depth, '›_', title, '', `reopen|${w.id}`, { dim: true, text: `${w.note || ''} ${w.osc || ''}`, end: w.id, drag: `closed|${w.id}`, path: under(where, title) });
        return;
      }
      // a hibernated agent's row is dimmed like a closed one's (batch 29)
      add(grp, depth, '›_', title, remoteOf(w), `win|${w.id}`, { ...ender(w, false), dim: !!w.hibernated, text: text(w), path: under(where, title), drag: `win|${w.id}`, state: stateOf(w) });
    };
    const note = (grp, depth, n, w, where, drop) => {
      const name = noteName(n);
      add(grp, depth, '✎', name, '', `note|${n.id}`, { dim: !w, del: w || !NOTES() ? '' : n.id, drag: `note|${n.id}`, drop, path: under(where, name) || name, text: n.body || '' });
    };
    const page = (grp, depth, p, where) => {
      const name = pageName(p.url, p.title);
      add(grp, depth, '↗', name, '', `tab|${p.w.id}|${p.i}`, { url: p.url, close: `${p.w.id}|${p.i}`, drag: normUrl(p.url) ? `page|${p.w.id}|${p.i}` : `win|${p.w.id}`, path: under(where, name) || name, text: `${p.url} ${p.title} ${p.n ? p.n.body || '' : ''}` });
    };
    const agentsIn = (zn) => [
      ...ws.windows.filter((w) => w.type === 'team' && spaceOf(ws, w) === zn),
      ...ws.closed.filter((w) => w.type === 'team' && spaceOf(ws, w) === zn),
      ...ws.windows.filter((w) => w.type === 'term' && loose(w) && spaceOf(ws, w) === zn),
      ...ws.closed.filter((w) => w.type !== 'team' && loose(w) && spaceOf(ws, w) === zn),
    ];
    /* The agents of a space. Asleep ones (hibernated) fold into one row, "asleep" with their count, so a workspace of
       mostly sleeping Claudes does not push every other workspace out of sight (owner: "quick awareness across all of
       these workspaces"); unfolded they list under it. ⌘K lists them all. */
    const agentRows = (zn, where) => {
      const list = agentsIn(zn);
      const sleeps = (w) => !all && w.type === 'term' && !!w.hibernated && ws.windows.includes(w);
      list.filter((w) => !sleeps(w)).forEach((w) => agent('agents', 0, w, where));
      const asleep = list.filter(sleeps);
      if (!asleep.length) return;
      const key = `${ws.id}:s:${zn ? zn.id : 'main'}`, down = unfolded(key);
      add('agents', 0, down ? '▾' : '▸', 'asleep', asleep.length, `sleep|${zn ? zn.id : ''}`, { tog: key, dim: true, state: 'asleep' });
      if (down) asleep.forEach((w) => agent('agents', 1, w, where));
    };

    const soloZone = SOLO_ZONE && ws.id === SOLO ? zoneById(ws, SOLO_ZONE) : null;
    if (soloZone) {
      agentRows(soloZone, '');
      ws.windows.filter((w) => w.type === 'note' && spaceOf(ws, w) === soloZone).forEach((w) => { const n = noteById(ws, w.noteId); if (n) note('notes', 0, n, w, ''); });
      open.filter((p) => p.zone === soloZone && !blank(p) && !fileTab(p)).forEach((p) => page('browser', 0, p, ''));
      if (!all) tellApart(rows);
      return rows;
    }
    const main = (w) => !spaceOf(ws, w);
    /* the main space's heading reads the workspace's name, as its pill does (owner, Nov 2 17:2x). Folding any space,
       including the one on screen, only hides its sidebar rows. */
    const onScreen = curSpace(ws);
    /* the workspace's row in the tree folds it all; this heading is what ⌘K lists for the workspace itself */
    add('space', 0, '▾', ws.name, '', 'zone|', { drop: 'zone|', here: !onScreen });

    /* agents: teams, then agents, then closed ones, in the main space */
    agentRows(null, '');

    /* notes: notes and note sections; a note outside a section that is open in a sub-workspace is listed there. The notes
       outside a section take a note dropped from one: it leaves its section and keeps its place in the order. A section
       is listed in its own space (secSpace), with everything in it. */
    const pageSec = new Set(pageSections(ws).map((f) => f.id));
    const kids = (parent) => ws.notes.filter((n) => n.kind !== 'page' && !pageSec.has(n.id) && (n.parent || null) === parent);
    const winOf = (n) => ws.windows.find((x) => x.noteId === n.id);
    /* a closed note outside a section is listed where clicking it reopens it: the sub-workspace it was closed in
       (notes.js n.place.zone), while that one still exists */
    const closedIn = (n) => (n.place && n.place.zone && zoneById(ws, n.place.zone) ? n.place.zone : '');
    const folder = (n, depth, where) => {
      const key = `${ws.id}:f:${n.id}`, down = all || unfolded(key);
      add('notes', depth, down ? '▾' : '▸', n.title, kids(n.id).length, `folder|${n.id}`, { tog: key, drop: `note|${n.id}`, drag: `folder|${n.id}`, path: under(where, n.title) });
      if (down) walk(n.id, depth + 1, where);
    };
    const walk = (parent, depth, where) => kids(parent).forEach((n) => {
      if (n.kind === 'folder') { if (parent !== null || !secSpace(ws, n)) folder(n, depth, where); return; }
      const w = winOf(n);
      if (parent === null && (w ? !main(w) : !!closedIn(n))) return;
      note('notes', depth, n, w, where, parent === null ? 'note|' : '');
    });
    walk(null, 0, '');

    /* browser: open pages that are not saved, then the saved pages by section; a saved page that is open is the same row */
    const pageSecRows = (f, where) => {
      const key = `${ws.id}:f:${f.id}`, down = all || unfolded(key);
      const list = saved.filter((s) => s.section === f.id);
      add('browser', 0, down ? '▾' : '▸', f.title, list.length, `sec|${f.id}`, { tog: key, drop: `page|${f.id}`, drag: `sec|${f.id}`, path: under(where, f.title) });
      if (down) list.forEach((s) => {
        const at = openOf(s, open);
        const name = pageName(s.url, ownTitle(s, at)) || hostOf(s.url);
        add('browser', 1, '↗', name, '', `saved|${s.id}`, { url: s.url, dim: !at, close: at ? `${at.w.id}|${at.i}` : '', unsave: at ? '' : s.id, drag: `saved|${s.id}`, path: under(where, `${f.title} › ${name}`) || `${f.title} › ${name}`, text: `${s.url} ${s.title}` });
      });
    };
    open.filter((p) => !p.zone && !blank(p) && !fileTab(p) && unsaved(p)).forEach((p) => page('browser', 0, p, ''));
    pageSections(ws).filter((f) => !secSpace(ws, f)).forEach((f) => pageSecRows(f, ''));
    /* files: the workspace's folder (and its folder on the VM) and its downloads, from files.js */
    if (!all && window.FlowFiles) window.FlowFiles.rows(ws, add, open);

    /* then each sub-workspace's heading, with its own agents, notes and pages; drop anything on a heading to move it there */
    /* in the workspace's order of spaces, depth first (app.js spaces(ws)): a sub-workspace inside another is indented
       under it, and shows only while every one above it is unfolded (the one on screen keeps its line open) */
    const order = (A.spaces ? A.spaces(ws).filter(Boolean).map((id) => zoneById(ws, id)) : ws.zones || []).filter(Boolean);
    const parentOf = (zn) => (zn.parent && zoneById(ws, zn.parent)) || null;
    const depthOf = (zn) => { let d = 0; for (let z = parentOf(zn); z && d < 12; z = parentOf(z)) d++; return d; };
    const onLine = new Set();
    for (let z = onScreen ? zoneById(ws, onScreen) : null; z && onLine.size < 12; z = parentOf(z)) onLine.add(z.id);
    const unfoldedZone = new Map();
    order.forEach((zn) => {
      const up = parentOf(zn);
      if (up && unfoldedZone.get(up.id) !== true) { unfoldedZone.set(zn.id, false); return; }
      sp = zn.id;
      sd = depthOf(zn);
      const key = `${ws.id}:z:${zn.id}`;
      const agents = agentsIn(zn);
      const notes = [
        ...ws.windows.filter((w) => w.type === 'note' && spaceOf(ws, w) === zn).map((w) => ({ w, n: noteById(ws, w.noteId) })).filter((x) => x.n && !x.n.parent),
        ...ws.notes.filter((n) => n.kind !== 'page' && n.kind !== 'folder' && !n.parent && !winOf(n) && closedIn(n) === zn.id).map((n) => ({ w: null, n })),
      ];
      const pages = open.filter((p) => p.zone === zn && !blank(p) && !fileTab(p) && unsaved(p));
      /* its own folder and the downloads its pages made, from files.js (only one that draws a space's own) */
      const files = !all && !!(window.FlowFiles && window.FlowFiles.has && window.FlowFiles.has(ws, zn.id));
      const noteSecs = kids(null).filter((n) => n.kind === 'folder' && secSpace(ws, n) === zn.id);
      const pageSecs = pageSections(ws).filter((f) => secSpace(ws, f) === zn.id);
      const inside = order.filter((z) => parentOf(z) === zn).length;
      const count = agents.length + notes.length + noteSecs.length + pages.length + pageSecs.length + (files ? 1 : 0) + inside;
      const here = onScreen === zn.id;
      const down = !!count && (all || (!explicitlyClosed(key) && (onLine.has(zn.id) || unfolded(key))));
      unfoldedZone.set(zn.id, down);
      add('space', 0, count ? (down ? '▾' : '▸') : here ? '●' : '', zn.name, here ? '' : count, `zone|${zn.id}`, { pop: zn.id, tog: count ? key : '', drop: `zone|${zn.id}`, here });
      if (!down) return;
      agentRows(zn, zn.name);
      notes.forEach((x) => note('notes', 0, x.n, x.w, zn.name));
      noteSecs.forEach((f) => folder(f, 0, zn.name));
      pages.forEach((p) => page('browser', 0, p, zn.name));
      pageSecs.forEach((f) => pageSecRows(f, zn.name));
      if (files) window.FlowFiles.rows(ws, add, open, zn.id);
    });
    if (!all) tellApart(rows);
    return rows;
  }
  /* Page rows with the same name show their site; pages of one site show the shortest end of their address that tells
     them apart. The same page open in two places is not told apart from itself. */
  function tellApart(rows) {
    const by = new Map();
    rows.filter((r) => r.url).forEach((r) => by.set(r.label, [...(by.get(r.label) || []), r]));
    by.forEach((list) => {
      if (list.length < 2 || new Set(list.map((r) => normUrl(r.url))).size < 2) return;
      const sites = list.map((r) => hostOf(r.url));
      if (new Set(sites).size === sites.length) { list.forEach((r, i) => { r.meta = sites[i]; }); return; }
      const parts = list.map((r, i) => [sites[i], ...pathParts(r.url)]);
      const pages = new Set(list.map((r) => normUrl(r.url))).size, most = Math.max(...parts.map((x) => x.length));
      let k = 1;
      while (k < most && new Set(parts.map((x) => x.slice(-k).join('/'))).size < pages) k++;
      list.forEach((r, i) => { const x = parts[i]; r.meta = x.length > k ? `…/${x.slice(-k).join('/')}` : x.join('/'); });
    });
  }
  const pathParts = (u) => String(u).replace(/^[a-z][a-z0-9+.-]*:\/\/[^/?#]*/i, '').replace(/#.*$/, '').replace(/\/+(\?|$)/, '$1').split('/').filter(Boolean);
  const hl = (s, qv) => {
    const e = esc(s);
    if (!qv) return e;
    const k = e.toLowerCase().indexOf(esc(qv).toLowerCase());
    return k < 0 ? e : `${e.slice(0, k)}<mark>${e.slice(k, k + esc(qv).length)}</mark>${e.slice(k + esc(qv).length)}`;
  };
  function snippet(s, qv) {
    s = String(s || '').replace(/\s+/g, ' ');
    const k = s.toLowerCase().indexOf(qv);
    if (k < 0) return s.slice(0, 80);
    const a = Math.max(0, k - 26);
    return (a > 0 ? '…' : '') + s.slice(a, k + qv.length + 40);
  }
  const STATES = { working: 'working', waiting: 'waiting on you', asleep: 'asleep (hibernated), double-click its window to wake it' };
  const X = [['end', 'end it (stops its session)'], ['detach', 'close it (keeps running on the VM)'], ['close', 'close it'], ['del', 'delete it'], ['unsave', 'remove it from saved']];
  function rowHTML(r, qv, prefix, note) {
    let sub = '';
    const inLabel = qv && r.label.toLowerCase().includes(qv);
    const inText = qv && !inLabel && !r.path.toLowerCase().includes(qv) && r.text.toLowerCase().includes(qv);
    if (prefix) sub = `${prefix}${r.path && r.path !== r.label ? ' › ' + r.path : (r.depth ? '' : ' › ' + r.label)}`;
    if (inText) sub = (sub ? sub + ': ' : '') + snippet(r.text, qv);
    else if (!prefix && qv && !inLabel && r.path.toLowerCase().includes(qv)) sub = r.path;
    if (note) sub = (sub ? sub + ': ' : '') + note;
    const live = !qv;
    const glyph = r.tog && live ? `<span class="g" data-tog="${esc(r.tog)}" data-down="${r.glyph === '▾' ? '1' : '0'}">${r.glyph}</span>` : `<span class="g">${r.glyph}</span>`;
    const pop = r.pop ? `<span class="x" data-zpop="${esc(r.pop)}" title="open in its own window">⤢</span>` : '';
    const x = X.filter(([k]) => r[k]).map(([k, t]) => `<span class="x" data-${k}="${esc(r[k])}" title="${t}">×</span>`).join('');
    const attrs = `${r.drag && live ? ` draggable="true" data-drag="${esc(r.drag)}"` : ''}${r.drop && live ? ` data-drop="${esc(r.drop)}"` : ''}`;
    const st = r.state ? `<span class="st ${r.state}" title="${STATES[r.state] || r.state}"></span>` : '';
    return `<div${r.sd && live ? ` style="--sd:${r.sd}"` : ''} class="tr d${r.depth}${live && r.grp === 'space' ? ' sph' : ''}${r.dim ? ' dim' : ''}${r.here ? ' here' : ''}" data-act="${esc(r.act)}" data-ws="${esc(A.WS[r.ws].id)}"${live && !r.space ? ` data-g="${esc(r.grp)}"` : ''}${attrs}>${glyph}<span class="l">${hl(r.label, qv)}${sub ? `<span class="p">${hl(sub, qv)}</span>` : ''}</span>${r.meta ? `<span class="m">${esc(r.meta)}</span>` : ''}${st}${pop}${x}</div>`;
  }
  const GROUPS = ['agents', 'notes', 'browser', 'files'];
  /* The heading of a group that can make a section in its space: its "+" (a click), and its drop while a row that fits
     is dragged. */
  const MAKE = { notes: ['newsec|note', 'note|+'], browser: ['newsec|page', 'page|+'] };
  /* What is in a workspace, under its row in the tree: its main space's groups, then each sub-workspace's heading with
     its own (the workspace's row stands for the main space's heading). */
  function contentHTML(ws, depth) {
    const rows = rowsFor(ws, false);
    const heads = rows.filter((r) => r.grp === 'space');
    let html = '';
    /* a sub-workspace in a window of its own has no headings */
    (heads.length ? heads : [{ space: '' }]).forEach((h) => {
      if (h.grp && h.act !== 'zone|') html += rowHTML(h, '', '');
      GROUPS.forEach((g) => {
        const gr = rows.filter((r) => r.grp === g && r.space === h.space);
        if (!gr.length) return;
        const key = h.space ? `${ws.id}:g:${h.space}:${g}` : `${ws.id}:g:${g}`;
        const shut = A.ui.closed.includes(key);
        const mk = MAKE[g] && NOTES() ? MAKE[g] : null;
        const make = mk ? `<span class="gadd" data-make="${mk[0]}${h.space ? `|${esc(h.space)}` : ''}" title="new section"></span>` : '';
        html += `<div${h.sd ? ` style="--sd:${h.sd}"` : ''} class="grp${shut ? ' closed' : ''}" data-grp="${esc(key)}" data-ws="${esc(ws.id)}"${h.space ? ` data-sp="${esc(h.space)}"` : ''}${mk ? ` data-drop="${mk[1]}"` : ''}>${esc(g)}${make}</div>`;
        if (!shut) html += gr.map((r) => rowHTML(r, '', '')).join('');
      });
    });
    /* while a row is dragged: a drop here makes a new sub-workspace with it inside; its room is kept at rest under the
       workspace on screen, so nothing in the list moves when it shows */
    if (heads.length && !SOLO && A.addZone && ws === A.WS[A.cur]) html += `<div class="sadd" data-drop="zone|+" data-ws="${esc(ws.id)}"></div>`;
    if (!html) html = `<div class="empty" data-ws="${esc(ws.id)}">nothing in it yet</div>`;
    return `<div class="wsc" data-of="${esc(ws.id)}" style="--wd:${depth}">${html}</div>`;
  }

  /* ---------- the tree of workspaces (h-tree's hooks when the tree is in: tops, childrenOf, parentOf, topOf, goNode,
     addChild, moveNode, renameNode; else every workspace is top level). An archived workspace is FlowTrash's, not the
     tree's. ---------- */
  const tops = () => (A.tops ? A.tops() : A.WS);
  const kidsOf = (ws) => (A.childrenOf ? A.childrenOf(ws) || [] : []);
  const parentOf = (ws) => (A.parentOf ? A.parentOf(ws) : null);
  const listed = (ws) => !(window.FlowTrash && window.FlowTrash.listed) || window.FlowTrash.listed(ws) !== false;
  const goNode = (ws) => (A.goNode ? A.goNode(ws) : go(A.WS.indexOf(ws)));
  const nests = () => typeof A.addChild === 'function';
  const wsKey = (ws) => `${ws.id}:w:${ws.id}`;
  /* The workspace on screen, and every workspace above it, shows the workspaces inside it unless the owner folded it by
     hand; the others only once unfolded by hand. */
  function wsOpen(ws) {
    const key = wsKey(ws);
    if (explicitlyClosed(key)) return false;
    if (unfolded(key)) return true;
    for (let n = A.WS[A.cur]; n; n = parentOf(n)) if (n === ws) return true;
    return false;
  }
  const hasKids = (ws) => kidsOf(ws).some(listed);
  const workingIn = (ws) => (A.agentState ? ws.windows.filter((w) => A.agentState(w) === 'working').length : 0);
  /* What a workspace holds, on its row in the tree: how many agents, notes and pages (open, and saved but closed). The
     things themselves are listed only in the right sidebar, for the workspace on screen. */
  function holdsHTML(ws) {
    const open = openPages(ws).filter((p) => !blank(p) && !fileTab(p));
    const n = {
      agents: ws.windows.filter((w) => w.type === 'term' || w.type === 'team').length,
      notes: ws.notes.filter((x) => x.kind !== 'folder' && x.kind !== 'page').length,
      pages: open.length + (ws.saved || []).filter((s) => !openOf(s, open)).length,
    };
    const parts = [['agents', '›_'], ['notes', '✎'], ['pages', '↗']].filter(([k]) => n[k]);
    if (!parts.length) return '';
    const title = parts.map(([k]) => `${n[k]} ${n[k] === 1 ? k.slice(0, -1) : k}`).join(', ');
    return `<span class="wsa" title="${title}">${parts.map(([k, g]) => `<i>${g}</i>${n[k]}`).join(' ')}</span>`;
  }
  function wsRowHTML(ws, depth) {
    const id = esc(ws.id), i = A.WS.indexOf(ws), here = i === A.cur, key = wsKey(ws), down = wsOpen(ws);
    const n = workingIn(ws), away = !SOLO && A.popped && A.popped(ws);
    const tog = hasKids(ws) ? `<span class="g" data-tog="${esc(key)}" data-down="${down ? '1' : '0'}">${down ? '▾' : '▸'}</span>` : '<span class="g"></span>';
    const acts = SOLO ? '' : `<span class="x" data-popws="${id}" title="open in its own window">⤢</span>${A.WS.length > 1 ? `<span class="x" data-delws="${id}" title="delete it (undo with ⌘Z)">×</span>` : ''}`;
    return `<div class="tr wsr sp${here ? ' here on' : ''}" style="--wd:${depth}" data-act="ws|${id}" data-ws="${id}" data-wsid="${id}" data-i="${i}"${SOLO ? '' : ` data-drop="ws|${id}" draggable="true" data-drag="ws|${id}"`}>${tog}<span class="wsi" style="background:${esc(ws.bg || '#1b1b1f')}"></span><span class="l">${esc(ws.name)}</span>${away ? '<span class="m">in another window</span>' : holdsHTML(ws)}${n ? `<span class="wslive" title="${n} working"></span>` : ''}${acts}</div>`;
  }
  /* The left sidebar: the workspaces only, nested (owner, Dec 18 13:18: no agents, notes, browser or files under any of
     them; those are the right sidebar's). A pop-out's tree starts at the workspace it shows. */
  function treeHTML() {
    let html = '';
    const walk = (ws, depth) => {
      if (!listed(ws)) return;
      html += wsRowHTML(ws, depth);
      if (wsOpen(ws)) kidsOf(ws).forEach((c) => walk(c, depth + 1));
    };
    (SOLO ? [byId(SOLO) || A.WS[A.cur]] : tops()).forEach((ws) => walk(ws, 0));
    return html;
  }
  /* The next or previous top-level workspace (a two-finger swipe over the sidebar): false when there is none. */
  function stepTop(dir) {
    if (SOLO || !A) return false;
    const list = tops().filter(listed), now = A.WS[A.cur], top = A.topOf ? A.topOf(now) : now;
    const to = list[list.indexOf(top) + dir];
    return !!to && goNode(to) !== false;
  }

  /* ---------- ⌘K: older sessions from flow.sessions.search, each with where it runs now; a conversation that is
     running is never opened a second time (B1) ---------- */
  let found = { q: '', results: null, total: 0, error: '' }, findSeq = 0, findTimer = 0, sessAll = false;
  /* The search reads what was said, and a query that starts a session id finds that session (sessions.js). */
  function findSessions(qv) {
    clearTimeout(findTimer);
    const seq = ++findSeq;
    if (!qv) { found = { q: '', results: null, total: 0, error: '' }; return; }
    findTimer = setTimeout(() => flow.sessions.search(qv, { limit: sessAll ? 500 : 100 }).then((r) => {
      if (seq !== findSeq) return;
      found = { q: qv, results: (r && r.results) || [], total: (r && r.total) || 0, index: r && r.index, error: '' };
      render();
      /* while the index is still being made, or may miss the last seconds of transcripts, ask again until it is done */
      if (r && r.index && (r.index.building || r.index.updating)) findTimer = setTimeout(() => { if (seq === findSeq && q.value.trim().toLowerCase() === qv) findSessions(qv); }, 2000);
    }, (err) => {
      if (seq !== findSeq) return;
      console.error('could not search the sessions', err);
      found = { q: qv, results: [], total: 0, error: (err && err.message) || String(err) };
      render();
    }), 180);
  }
  const foundById = (id) => (found.results || []).find((s) => s.id === id) || null;
  const runsAt = (r) => (r.tmux ? `tmux session ${r.tmux}` : r.cwd ? tilde(r.cwd) : `process ${r.pid}`);
  /* The Flow window a running session is in: { ws, w } when open, { ws, closed } when closed; null when none. */
  function flowWinOf(r) {
    if (!r || !r.flowWindow) return null;
    for (const ws of A.WS) {
      const w = findWin(ws, r.flowWindow);
      if (w) return { ws, w };
      const c = ws.closed.find((x) => x.id === r.flowWindow);
      if (c) return { ws, closed: c };
    }
    return null;
  }
  /* A claude in a pane of Flow's own tmux server for a window Flow no longer has is one Flow has just ended, still
     exiting: it is not running for the sidebar, and pty starts the new claude once it has gone. */
  const runningOf = (r) => (r && r.flowWindow && !flowWinOf(r) ? null : r);
  function foundRowHTML(s, qv) {
    const title = s.title || 'untitled session';
    const hit = (s.hits || []).find((h) => h.kind !== 'title' && h.kind !== 'id');
    const said = !hit ? tilde(s.cwd) : hit.kind === 'folder' ? tilde(hit.text) : hit.kind === 'why' ? hit.text : `${hit.kind}: ${hit.text}`;
    const on = runningOf(s.running);
    const at = flowWinOf(on);
    const run = !on ? '' : at ? `open in ${at.ws.name}` : `running in ${runsAt(on)}`;
    const gone = s.resumable === false;
    const parts = [gone ? 'cannot be resumed' : '', hl(said, qv), s.lastAt ? esc(ago(s.lastAt)) : '', run ? esc(run) : '', s.id.includes(qv) ? hl(s.id, qv) : ''].filter(Boolean);
    return `<div class="tr srow${gone ? ' dim' : ''}" draggable="${gone || at ? 'false' : 'true'}" data-sess="${esc(s.id)}" title="${esc(`id ${s.id}`)}"><span class="g">›_</span><span class="l">${hl(title, qv)}<span class="p">${parts.join(' · ')}</span></span></div>`;
  }
  /* While the index is still being made, the results fill in by themselves (findSessions asks again). */
  function foundHTML(qv) {
    const head = '<div class="sec">sessions</div>';
    if (found.q !== qv || !found.results) return `${head}<div class="empty">searching…</div>`;
    if (found.error) return `${head}<div class="empty">could not search them: ${esc(found.error)}</div>`;
    const opened = openSessionIds();
    const list = found.results.filter((s) => !opened.has(s.id));
    if (!list.length) return '';
    const more = !sessAll && found.total > found.results.length ? `<div class="empty more" data-more="1">${found.total - found.results.length} more, show them</div>` : '';
    return head + list.map((s) => foundRowHTML(s, qv)).join('') + more;
  }
  /* ---------- ⌘K: pages that are neither saved in a workspace nor open anywhere, from notes.js's page records; only
     the owner's × deletes one ---------- */
  const recordOf = (k) => (NOTES() && NOTES().records ? NOTES().records().find((r) => r.key === k) || null : null);
  function loosePages(qv) {
    if (!NOTES() || !NOTES().records) return [];
    const kept = new Set();
    A.WS.forEach((ws) => {
      (ws.saved || []).forEach((s) => kept.add(normUrl(s.url)));
      openPages(ws).forEach((p) => kept.add(normUrl(p.url)));
    });
    return NOTES().records().filter((r) => !kept.has(r.key) && `${r.name || ''} ${r.title || ''} ${r.url}`.toLowerCase().includes(qv)).sort((a, b) => (b.at || 0) - (a.at || 0));
  }
  function looseRowHTML(r, qv) {
    const site = r.url.replace(/^https?:\/\/(www\.)?/, '').split(/[/?#]/)[0];
    return `<div class="tr dim" data-act="rec|${esc(r.key)}" data-ws="${esc(A.WS[A.cur].id)}"><span class="g">↗</span><span class="l">${hl(r.name || r.title || site, qv)}<span class="p">${hl(site, qv)}</span></span><span class="x" data-delpage="${esc(r.key)}" title="delete it">×</span></div>`;
  }
  function deletePage(k) {
    const d = NOTES().deletePage(k);
    render();
    if (d) toast(`deleted ${d.title}`, 6000, { label: 'undo', run: () => { d.undo(); render(); } });
  }
  function searchHTML(qv) {
    const match = (r) => (r.label + ' ' + r.path + ' ' + r.text).toLowerCase().includes(qv);
    const here = A.WS[A.cur];
    /* By kind (owner, Nov 7: "properly separating different kind of search results"): in each, what is in this workspace
       first, then the same kind in other workspaces with the workspace's name on its second line, nothing more. */
    const all = [here, ...(SOLO ? [] : A.WS.filter((w) => w !== here))].flatMap((w) => rowsFor(w, true).filter(match).map((r) => ({ r, w })));
    const kindOf = (r) => (r.grp === 'space' ? 'workspaces' : r.grp === 'browser' ? 'pages' : r.grp);
    const row = ({ r, w }) => rowHTML(r, qv, w === here || r.act === 'zone|' ? '' : w.name);
    let html = '';
    for (const k of KINDS) {
      const list = all.filter(({ r }) => kindOf(r) === k);
      const loose = k === 'pages' && !SOLO ? loosePages(qv) : [];
      if (list.length || loose.length) html += `<div class="sec">${k}</div>` + list.map(row).join('') + loose.map((r) => looseRowHTML(r, qv)).join('');
    }
    if (!SOLO) html += foundHTML(qv);
    /* with a question to ask, no word results is not "nothing found": Ask finds by meaning too (locally) */
    const ask = askRowHTML();
    return ask + (html || (ask ? '' : '<div class="empty">nothing found</div>'));
  }
  const KINDS = ['agents', 'notes', 'pages', 'files', 'workspaces'];

  /* ---------- ⌘K: Ask (ask.js). The first row offers to ask the search as a question; it is the one lit, so Enter
     asks, when the search reads as a question or a description (owner, Dec 18: "rough English descriptions"). ---------- */
  const ASK = () => window.FlowAsk;
  const asking = (text) => !!ASK() && text.split(/\s+/).filter(Boolean).length >= 2;
  function askRowHTML() {
    const text = q.value.trim();
    if (!asking(text)) return '';
    return `<div class="tr askrow" data-act="ask|"><span class="g">✦</span><span class="l">${esc(text)}</span><span class="m">${ASK().isQuestion(text) ? '⏎ ask' : '⌥⏎ ask'}</span></div>`;
  }
  /* Open a found session from what the search said of it, at once: one running in a Flow window goes to that window;
     otherwise it resumes in a new window here, also when a claude outside Flow runs it (owner, Dec 17: one conversation
     open in several windows is fine). Where it is live elsewhere, the window opens framed with where (pty's term:held,
     app.js renderElsewhere): its claude shows it live elsewhere, or, when its launcher cannot, starts once it is free or
     on branch (term.js waits and tries again). */
  /* The Flow window, open or closed, that holds a conversation, as flowWinOf gives it; null when none does. */
  function flowWinWith(id) {
    for (const ws of A.WS) {
      const w = ws.windows.find((x) => x.sessionId === id);
      if (w) return { ws, w };
      const c = ws.closed.find((x) => x.sessionId === id);
      if (c) return { ws, closed: c };
    }
    return null;
  }
  /* A second click on the same session while the first is still asking whether it runs does nothing more. */
  const opening = new Set();
  async function openFound(id) {
    if (opening.has(id)) return null;
    opening.add(id);
    try {
      return await openFoundOnce(id);
    } finally {
      opening.delete(id);
    }
  }
  async function openFoundOnce(id) {
    const s = foundById(id);
    return s ? openConversation(s) : null;
  }
  /* s: { id, cwd, title, resumable, running, host } as the search gives a session. running undefined: not known (Ask's
     places), so main's own list is asked, as for a mark that may be old. host: a conversation on the VM (Ask's search
     runs there too), which opens in a window on the VM. keepQuery: the search stays as it is (Ask keeps its question
     there). Resolves to the window it is in now (a closed one reopened), null when none. */
  async function openConversation(s, keepQuery) {
    const id = s.id;
    const done = () => { if (!keepQuery) { q.value = ''; findSessions(''); } };
    let on = s.running === undefined ? null : runningOf(s.running);
    /* a Flow window that already holds it, even one whose claude has not started yet, is where it opens */
    let at = flowWinOf(on) || flowWinWith(id);
    /* the search's mark can be a claude that has exited since, or one whose pane Flow has just closed that is still
       exiting, or one a Flow window has started since: main's own list (this Mac's) is asked before a new window opens */
    if (!at && !s.host && (on || s.running === undefined)) {
      on = runningOf(await runningNow(s));
      at = flowWinOf(on) || flowWinWith(id);
    }
    if (at) {
      done();
      perform(at.w ? `win|${at.w.id}` : `reopen|${at.closed.id}`, A.WS.indexOf(at.ws));
      return at.w || findWin(at.ws, at.closed.id) || null;
    }
    if (s.resumable === false) { toast(`${s.title || 'that session'} cannot be resumed: its transcript is gone`, 5000); return null; }
    const ws = A.WS[A.cur];
    const note = NOTES() ? NOTES().take(s.id) : '';
    const runs = s.host ? { host: s.host, where: 'on the VM', cwd: s.cwd || '~' } : { where: 'this Mac', cwd: tilde(s.cwd) || ws.folder };
    const w = addWindow(ws, { id: newId('w'), type: 'term', title: '', label: s.title || '', ...runs, note, noted: !!note, cmd: 'claude', sessionId: s.id, resume: true, ...freeSpot(ws, 34, 42) });
    done();
    sessAll = false;
    render();
    focusWin(ws, w);
    return w;
  }
  async function runningNow(s) {
    try {
      return (await flow.sessions.running()).find((x) => x.id === s.id) || null;
    } catch (err) {
      console.error(`could not check whether ${s.id} is still running`, err);
      return s.running;
    }
  }
  /* A closed agent comes back at once; where another window holds its conversation now, it comes back framed with
     where (owner, Dec 17: one conversation open in several windows is fine). */
  function reopenAgent(ws, wid) {
    if (ws.closed.some((x) => x.id === wid)) reopen(ws, wid);
  }

  /* ---------- drawing ---------- */
  let dragItem = null, pressed = false, held = false, windowDrag = () => false, windowDrop = () => false, windowCancel = () => {}, nativeDragEnd = () => {};
  /* The list as last drawn, until anything else changes it (a rename in place, a highlight): the same list again is
     left as it is, since replacing it ends the typing run (what one ⌘Z undoes) of whatever editor has the keys. The
     list's own attributes (the pointer's group, a drag's classes) do not count. */
  let drawn = null;
  const byOthers = (recs, list = sblist) => recs.some((r) => r.target !== list || r.type !== 'attributes');
  const touched = new MutationObserver((recs) => { if (byOthers(recs)) drawn = null; });
  /* The right sidebar's list (FlowShell.right, attach): what is in the workspace on screen, its agents, notes, browser and
     files, with the rows, menus, renames and drags they always had. Drawn while it is out. */
  let rlist = null, drawnR = null;
  const touchedR = new MutationObserver((recs) => { if (byOthers(recs, rlist)) drawnR = null; });
  const lists = () => (rlist ? [sblist, rlist] : [sblist]);
  const inList = (el) => (el && lists().find((l) => l.contains(el))) || null;
  const rightOut = () => { const R = window.FlowShell && window.FlowShell.right; return !R || !R.isOpen || R.isOpen(); };
  function renderHere() {
    if (!rlist || !rightOut()) return;
    const html = contentHTML(A.WS[A.cur], 0);
    if (html === drawnR && !byOthers(touchedR.takeRecords(), rlist)) return;
    rlist.innerHTML = html;
    touchedR.takeRecords();
    drawnR = html;
  }
  /* Never while something in a sidebar is being renamed in place: a redraw would take the name being typed away.
     Not between a press and its release either: the row under the pointer would be replaced and the click lost; it
     draws right after the click instead. */
  function render() {
    if (pressed) { held = true; return; }
    if (!A || !A.WS[A.cur] || A.dragging || dragItem || (A.renaming && inList(A.renaming.el))) return;
    /* the workspace on screen changed some other way (a swipe, four fingers, a pill): the keys' row goes with it */
    if (A.cur !== cursorCur) {
      cursorCur = A.cur;
      if (!cursor || cursor.split('|')[1] === 'ws') cursor = `${A.WS[A.cur].id}|ws|${A.WS[A.cur].id}`;
    }
    renderHere();
    const qv = q.value.trim().toLowerCase();
    const html = qv ? searchHTML(qv) : treeHTML();
    if (html === drawn && !byOthers(touched.takeRecords())) return;
    sblist.innerHTML = html;
    if (qv) markPick();
    else markCursor();
    touched.takeRecords();
    drawn = html;
  }
  /* ⌘K from the keyboard: one result is lit (the first, until ↓ or ↑ picks another), and Enter opens it as a click
     would. */
  let picked = '';
  const rowKey = (x) => x.dataset.act || `sess|${x.dataset.sess}`;
  function markPick() {
    const list = [...sblist.querySelectorAll('.tr[data-act], .srow')];
    /* until ↓ or ↑ picks one: the ask row when the search reads as a question, else the first result */
    const first = list[0] && list[0].dataset.act === 'ask|' && list.length > 1 && !ASK().isQuestion(q.value.trim()) ? 1 : 0;
    const i = list.findIndex((x) => rowKey(x) === picked);
    const at = i >= 0 ? i : first;
    list.forEach((x, i) => x.classList.toggle('sel', i === at));
    return list[at] || null;
  }
  /* A result picked in ⌘K, by a click or by Enter: the search is over, and the list is back. A row of the tree picked by
     a click is shown and the keys stay in the list, at that row (the arrows go on from there). */
  function pickResult(tr, at) {
    if (!tr) return;
    if (tr.dataset.act === 'ask|') { ASK().ask(q.value.trim(), at != null ? { at } : {}); return; }
    if (tr.classList.contains('srow')) { openFound(tr.dataset.sess); return; }
    const wi = A.WS.indexOf(wsAt(tr));
    if (wi < 0) return;
    const searching = !!q.value.trim();
    if (!searching) setCursor(tr);
    perform(tr.dataset.act, wi, !searching);
    if (searching) { q.value = ''; findSessions(''); render(); } else keysToList();
  }

  /* ---------- the keys in the tree: a cursor row (.kb), kept by its workspace and act across redraws ---------- */
  let cursor = '', cursorCur = -1;
  const curKey = (tr) => `${tr.dataset.ws || ''}|${tr.dataset.act || ''}`;
  const visibleRows = () => [...sblist.querySelectorAll('.tr[data-act]')].filter((x) => x.getClientRects().length);
  function setCursor(tr) {
    cursor = tr ? curKey(tr) : '';
    markCursor();
  }
  function markCursor() {
    let at = null;
    sblist.querySelectorAll('.tr.kb').forEach((x) => x.classList.remove('kb'));
    if (cursor) at = visibleRows().find((x) => curKey(x) === cursor) || null;
    if (at) at.classList.add('kb');
    touched.takeRecords();
    return at;
  }
  function keysToList() {
    if (document.activeElement !== sblist) sblist.focus({ preventScroll: true });
  }
  /* Landing on a row shows what it stands for when that is already there (a workspace, a window, a tab, a space); a
     closed agent, a saved page that is not open, a closed note, a section wait for Enter. */
  const LANDS = new Set(['ws', 'win', 'mate', 'tab', 'zone', 'saved', 'note']);
  function land(tr) {
    const [k] = tr.dataset.act.split('|');
    if (!LANDS.has(k)) return;
    const ws = wsAt(tr);
    if (!ws) return;
    if (k === 'note' && !ws.windows.some((x) => x.noteId === tr.dataset.act.slice(5))) return;
    if (k === 'saved') { const s = (ws.saved || []).find((x) => x.id === tr.dataset.act.slice(6)); if (!s || !openOf(s, openPages(ws))) return; }
    perform(tr.dataset.act, A.WS.indexOf(ws), true);
    keysToList();
  }
  let landTimer = 0;
  function moveCursor(to, repeat) {
    if (!to) return;
    setCursor(to);
    to.scrollIntoView({ block: 'nearest' });
    clearTimeout(landTimer);
    /* a held arrow shows only where it stops, so passing over workspaces does not start every terminal in them */
    if (repeat) landTimer = setTimeout(() => { const at = markCursor(); if (at) land(at); }, 140);
    else land(to);
  }
  /* The row above a row in the tree: a workspace's parent, or the workspace a row of its contents is in. */
  function parentRow(tr) {
    if (tr.classList.contains('wsr')) {
      const p = parentOf(wsAt(tr));
      return p ? sblist.querySelector(`.wsr[data-wsid="${CSS.escape(p.id)}"]`) : null;
    }
    const box = tr.closest('.wsc');
    return box ? sblist.querySelector(`.wsr[data-wsid="${CSS.escape(box.dataset.of)}"]`) : null;
  }
  function listKey(e) {
    if (e.target !== sblist || e.isComposing || e.metaKey || e.ctrlKey || e.altKey || q.value.trim()) return;
    const rows = visibleRows();
    if (!rows.length) return;
    const at = rows.findIndex((x) => curKey(x) === cursor);
    const row = at >= 0 ? rows[at] : null;
    const tog = row && row.querySelector('[data-tog]');
    const open = tog && tog.dataset.down === '1';
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const i = at < 0 ? (e.key === 'ArrowDown' ? 0 : rows.length - 1) : Math.max(0, Math.min(rows.length - 1, at + (e.key === 'ArrowDown' ? 1 : -1)));
      if (i !== at) moveCursor(rows[i], e.repeat);
      return;
    }
    if (e.key === 'Home' || e.key === 'End') { e.preventDefault(); moveCursor(rows[e.key === 'Home' ? 0 : rows.length - 1], false); return; }
    if (!row) return;
    if (e.key === 'ArrowRight') {
      e.preventDefault();
      if (tog && !open) { toggleKey(tog.dataset.tog, false); keysToList(); } else if (tog && rows[at + 1]) moveCursor(rows[at + 1], false);
      return;
    }
    if (e.key === 'ArrowLeft') {
      e.preventDefault();
      if (tog && open) { toggleKey(tog.dataset.tog, true); keysToList(); return; }
      const up = parentRow(row);
      if (up) moveCursor(up, false);
      return;
    }
    if (e.key === 'Enter') {
      e.preventDefault();
      clearTimeout(landTimer);
      const [k] = row.dataset.act.split('|');
      if (k === 'ws') { land(row); A.toBoard(); return; }
      perform(row.dataset.act, A.WS.indexOf(wsAt(row)), false);
      if (document.activeElement === sblist && A.toBoard) A.toBoard();
      return;
    }
    if (e.key === 'Escape') { e.preventDefault(); setCursor(null); A.toBoard(); return; }
    /* the first character typed goes to the row's window with the keys, as going to a window from its row always left it
       ready to type: a terminal is sent it; a note or a field gets it as the keys move there */
    if (e.key.length === 1 && TYPES.has(row.dataset.act.split('|')[0])) typeThrough(e, row);
  }
  const TYPES = new Set(['win', 'mate', 'tab', 'note', 'saved']);
  function typeThrough(e, row) {
    const ws = wsAt(row);
    if (!ws) return;
    const [k, id] = row.dataset.act.split('|');
    const w = k === 'note' ? ws.windows.find((x) => x.noteId === id) : k === 'saved' ? null : findWin(ws, id);
    if (k === 'saved') { const s = (ws.saved || []).find((x) => x.id === id), at = s && openOf(s, openPages(ws)); if (!at) return; }
    else if (!w) return;
    clearTimeout(landTimer);
    perform(row.dataset.act, A.WS.indexOf(ws), false);
    if (w && isTerm(w) && A.typeTo && A.typeTo(w, e.key)) e.preventDefault();
  }

  /* ---------- pointing at a workspace's row: its board in miniature, from the windows' places, kept live while
     shown ---------- */
  let wsCardEl = null, wsCardTimer = 0, wsCardLive = 0, wsCardRow = null;
  const KIND = { term: 'agent', team: 'team', page: 'page', note: 'note' };
  function wsCardHTML(ws) {
    const shown = A.shownWindows ? A.shownWindows(ws) : [];
    const { vw, vh } = A.size ? A.size() : { vw: 16, vh: 10 };
    const v = A.view ? A.view(ws) : { x: 0, y: 0, w: 100, h: 100 };
    const all = [...shown.map((x) => x.g), v];
    const x0 = Math.min(...all.map((g) => g.x)), y0 = Math.min(...all.map((g) => g.y));
    const x1 = Math.max(...all.map((g) => g.x + g.w)), y1 = Math.max(...all.map((g) => g.y + g.h));
    const W = 276, H = 150, sw = ((x1 - x0) / 100) * vw, sh = ((y1 - y0) / 100) * vh;
    const k = Math.min(W / Math.max(1, sw), H / Math.max(1, sh));
    const px = (g) => ({ l: ((g.x - x0) / 100) * vw * k, t: ((g.y - y0) / 100) * vh * k, w: (g.w / 100) * vw * k, h: (g.h / 100) * vh * k });
    const box = (g, cls, inner = '') => { const p = px(g); return `<i class="${cls}" style="left:${p.l.toFixed(1)}px;top:${p.t.toFixed(1)}px;width:${Math.max(2, p.w).toFixed(1)}px;height:${Math.max(2, p.h).toFixed(1)}px">${p.w > 46 && p.h > 14 ? inner : ''}</i>`; };
    const wins = shown.map(({ w, g }) => {
      const st = A.agentState ? A.agentState(w) : '';
      const title = isTerm(w) ? termTitle(w) : w.type === 'note' ? noteName(noteById(ws, w.noteId) || { title: 'note' }) : (openPages(ws).find((p) => p.w === w && p.i === (w.tab || 0)) || {}).title || 'page';
      return box(g, `mw ${w.type}${st ? ` ${st}` : ''}`, `<b>${esc(title)}</b>`);
    }).join('');
    const terms = [...ws.windows, ...ws.closed].filter(isTerm);
    const count = (st) => ws.windows.filter((w) => A.agentState && A.agentState(w) === st).length;
    const facts = [
      terms.length ? `${terms.length} agent${terms.length === 1 ? '' : 's'}` : '',
      count('working') ? `${count('working')} working` : '', count('waiting') ? `${count('waiting')} waiting` : '', count('asleep') ? `${count('asleep')} asleep` : '',
      ws.windows.filter((w) => w.type === 'page').length ? `${ws.windows.filter((w) => w.type === 'page').length} pages` : '',
      ws.windows.filter((w) => w.type === 'note').length ? `${ws.windows.filter((w) => w.type === 'note').length} notes` : '',
    ].filter(Boolean).join(' · ');
    const zn = curSpace(ws) ? zoneById(ws, curSpace(ws)) : null;
    return `<div class="wsc-h"><span class="wsc-n">${esc(ws.name)}${zn ? ` › ${esc(zn.name)}` : ''}</span><span class="wsc-f">${esc(tilde(ws.folder || ''))}</span></div>`
      + `<div class="wsc-map" style="width:${(sw * k).toFixed(1)}px;height:${(sh * k).toFixed(1)}px;background:${esc(ws.bg || '#141416')}">${wins}${box(v, 'mv')}</div>`
      + `<div class="wsc-s">${esc(facts || (shown.length ? '' : 'empty'))}</div>`;
  }
  function showWsCard(row) {
    hideWsCard();
    const ws = byId(row.dataset.wsid);
    if (!ws || !row.isConnected) return;
    wsCardEl = document.createElement('div');
    wsCardEl.className = 'sbcard wscard';
    wsCardEl.innerHTML = wsCardHTML(ws);
    document.body.appendChild(wsCardEl);
    const r = row.getBoundingClientRect(), m = wsCardEl.getBoundingClientRect();
    wsCardEl.style.left = `${sb.getBoundingClientRect().right + 8}px`;
    wsCardEl.style.top = `${Math.max(6, Math.min(r.top - 6, innerHeight - m.height - 6))}px`;
    wsCardLive = setInterval(() => { if (wsCardEl && row.isConnected) wsCardEl.innerHTML = wsCardHTML(ws); else hideWsCard(); }, 1000);
  }
  function hideWsCard() {
    clearTimeout(wsCardTimer);
    clearInterval(wsCardLive);
    if (wsCardEl) { wsCardEl.remove(); wsCardEl = null; }
  }

  /* ---------- going to things, and organizing them ---------- */
  /* quiet: shown, the keys staying where they are. */
  function perform(act, wi, quiet) {
    const [k, a, b] = act.split('|');
    if (k === 'ws') { const ws = byId(a); if (ws) goNode(ws); return; }
    if (!SOLO && wi !== A.cur) go(wi);
    const ws = A.WS[wi];
    if (k === 'win' || k === 'mate') { focusWin(ws, findWin(ws, a), quiet); return; }
    if (k === 'tab') { const w = findWin(ws, a); if (w) showTab(ws, w, +b, quiet); return; }
    if (k === 'reopen') { reopenAgent(ws, a); return; }
    if (k === 'zone') { showSpace(ws, a); return; }
    if (k === 'folder' || k === 'sec') { toggleKey(`${ws.id}:f:${a}`); return; }
    if (k === 'sleep') { toggleKey(`${ws.id}:s:${a || 'main'}`); return; }
    if (k === 'saved') { if (quiet) { const s = (ws.saved || []).find((x) => x.id === a); const at = s && openOf(s, openPages(ws)); if (at) { showTab(ws, at.w, at.i, true); return; } } openSaved(ws, a); return; }
    if (k === 'rec') { const r = recordOf(act.slice(4)); if (r) { q.value = ''; findSessions(''); openUrl(ws, r.url); } return; }
    if (k === 'files') { window.FlowFiles.perform(ws, act); return; }
    if (k === 'newsec') { renameSectionRow(ws, NOTES().newSection(ws, withZone({ holds: a }, b && zoneById(ws, b) ? b : '')).id); return; }
    if (k === 'newzone') { const zn = A.addZone(ws, a && zoneById(ws, a) ? a : ''); if (zn) renameZoneRow(ws, zn.id); return; }
    if (k === 'note') { const w = quiet && ws.windows.find((x) => x.noteId === a); if (w) focusWin(ws, w, true); else openNote(ws, a); }
  }
  /* Moves an agent, note or page, open or closed, to a sub-workspace of its workspace (zoneId; null for the main
     space) or to another workspace (to). Organizing is moving a tool to the goal it serves, one way for every tool. */
  function moveTo(ws, what, zoneId, to) {
    const [k, id] = what.split('|');
    const other = to && to !== ws ? to : null;
    /* a section moves to another space of its workspace with everything in it */
    if (k === 'sec' || k === 'folder') {
      if (!other && NOTES() && NOTES().moveSection) NOTES().moveSection(ws, id, zoneId || '');
      return;
    }
    if (k === 'closed') {
      const w = ws.closed.find((x) => x.id === id);
      if (!w) return;
      delete w.zone;
      if (other) { ws.closed.splice(ws.closed.indexOf(w), 1); other.closed.push(w); } else if (zoneId) w.zone = zoneId;
      render();
      save();
      return;
    }
    if (k === 'saved') {
      const s = (ws.saved || []).find((x) => x.id === id);
      if (!s) return;
      const at = openOf(s, openPages(ws));
      if (other) {
        const sec = lastSection(other);
        if (!sec) { toast('could not move the page: notes.js, which keeps the sections, did not load', 6000); return; }
        ws.saved.splice(ws.saved.indexOf(s), 1);
        s.section = sec;
        savedOf(other).push(s);
        if (at) moveWindow(ws, at.w, other);
        else { render(); save(); }
        savedChanged();
        return;
      }
      /* filed in a section of the space it goes to; its window goes with it when open */
      const zone = zoneId && zoneById(ws, zoneId) ? zoneId : '';
      if (secSpace(ws, noteById(ws, s.section)) !== zone) {
        const sec = lastSection(ws, zone);
        if (sec) { s.section = sec; s.at = Date.now(); }
      }
      if (at) moveToSpace(ws, at.w, zone || null);
      else { render(); save(); }
      savedChanged();
      return;
    }
    if (k === 'note') {
      const n = noteById(ws, id);
      const w = ws.windows.find((x) => x.noteId === id);
      if (!n) return;
      if (other && !w) {
        ws.notes.splice(ws.notes.indexOf(n), 1);
        delete n.parent;
        other.notes.unshift(n);
        render();
        save();
        return;
      }
      const v = w || openNote(ws, id);
      if (v) { if (other) moveWindow(ws, v, other); else moveToSpace(ws, v, zoneId); }
      return;
    }
    const w = findWin(ws, id);
    if (!w) return;
    if (other) moveWindow(ws, w, other);
    else moveToSpace(ws, w, zoneId);
  }
  function deleteNote(ws, id) {
    const d = NOTES().deleteNote(ws, id);
    if (d) toast(`deleted ${d.title}`, 6000, { label: 'undo', run: d.undo });
  }
  /* The label of a row, ready to rename, in the sidebar the rename was asked from (a double-click or a row's menu there),
     else the tree: a rename still open is ended first, since ending it redraws the list. */
  let renameIn = null;
  function freshLabel(...acts) {
    if (A.renaming) A.renaming.finish(true);
    render();
    const sel = acts.map((a) => `.tr[data-act="${CSS.escape(a)}"] .l`).join(', ');
    return (renameIn === rlist && rlist && rightOut() && rlist.querySelector(sel)) || sblist.querySelector(sel);
  }
  function renameSectionRow(ws, id) {
    const f = noteById(ws, id);
    const label = freshLabel(`folder|${id}`, `sec|${id}`);
    if (!f || !label) return;
    renameInline(label, f.title, (v) => {
      if (v && v !== f.title) { NOTES().renameSection(ws, id, v); savedChanged(); }
      render();
    }, 'row');
  }
  /* A sub-workspace's own folder (files.js keeps the rules): the Mac's picker, or on the VM typed in place in its
     heading, starting from the folder in use. */
  function zoneFolder(ws, zid) {
    const F = window.FlowFiles;
    if (!ws.host) { F.pickFolder(ws, zid); return; }
    const label = freshLabel(`zone|${zid}`);
    if (label) renameInline(label, F.folderOf(ws, zid), (v) => { if (v !== null) F.setFolder(ws, zid, v); render(); }, 'row');
  }
  function renameZoneRow(ws, zid) {
    const label = freshLabel(`zone|${zid}`);
    if (label) renameZone(ws, zid, label);
  }
  /* The owner's name for a page; an empty name gives the page its own title back. */
  function renamePageRow(ws, act) {
    const pg = pageOf(ws, act);
    if (!pg || !NOTES() || !NOTES().renamePage || !NOTES().key(pg.url)) return;
    const label = freshLabel(act);
    if (!label) return;
    const shown = label.textContent;
    renameInline(label, shown, (v) => {
      if (v !== null && v !== shown) NOTES().renamePage(pg.url, v, pg.title);
      render();
    }, 'row');
  }
  function renameNoteRow(ws, id) {
    const n = noteById(ws, id);
    if (!n || !NOTES() || !NOTES().renameNote) return;
    const label = freshLabel(`note|${id}`);
    if (!label) return;
    const shown = label.textContent;
    renameInline(label, shown, (v) => {
      if (v !== null && v !== shown) NOTES().renameNote(ws, id, v);
      render();
    }, 'row');
  }
  /* A workspace's row: its name typed in place, its menu, deleting it through app.js's closeWorkspace (to the trash once
     FlowTrash is in, which keeps ⌘Z for it there). */
  function renameWsRow(ws) {
    const label = freshLabel(`ws|${ws.id}`);
    if (!label) return;
    if (A.renameNode) A.renameNode(ws, label);
  }
  function removeWs(ws) {
    if (A.closeWorkspace) A.closeWorkspace(ws);
  }
  function wsRowMenu(e, ws) {
    if (!A.wsMenu) return;
    const T = window.FlowTrash;
    const more = [
      ...(A.arrangeItems ? [{ label: 'arrange', hint: '', items: A.arrangeItems(ws) }] : []),
      ...(nests() ? [{ label: 'new workspace inside', hint: '', run: () => A.addChild(ws) }]
        : A.addZone && !SOLO ? [{ label: 'new sub-workspace', hint: '', run: () => { goNode(ws); perform('newzone|', A.WS.indexOf(ws)); } }] : []),
      ...(SOLO ? [] : [{ label: 'open in its own window', hint: '', run: () => popOut(ws.id) }]),
    ];
    A.wsMenu(e, ws, { more, rename: () => renameWsRow(ws), archive: T && T.archive && !SOLO ? () => T.archive(ws) : null, remove: () => removeWs(ws) });
  }
  /* A page or a note dropped on "+ new section" gets a new section with it inside, named in place. */
  function intoSection(ws, what, target, zone = '') {
    const [k, id, ti] = what.split('|');
    if (k === 'note') {
      if (target === '+') { renameSectionRow(ws, NOTES().newSection(ws, withZone({ holds: 'note', item: id }, zone)).id); return; }
      NOTES().move(ws, id, target || null);
      return;
    }
    const sec = target === '+' ? NOTES().newSection(ws, withZone({ holds: 'page' }, zone)).id : target;
    if (k === 'saved') moveSaved(ws, id, sec);
    else {
      const p = openPages(ws).find((x) => x.w.id === id && x.i === +(ti || 0));
      if (p) savePage(ws, p.url, p.title, sec);
    }
    if (target === '+') renameSectionRow(ws, sec);
  }
  /* ---------- right-click menus ---------- */
  function zoneItems(ws, what, from) {
    if (SOLO) return [];
    return [
      ...(ws.zones || []).filter((zn) => zn !== from).map((zn) => ({ label: `move to ${zn.name}`, hint: '', run: () => moveTo(ws, what, zn.id) })),
      ...(from ? [{ label: 'move to the main workspace', hint: '', run: () => moveTo(ws, what, null) }] : []),
    ];
  }
  function sectionItems(ws, what, holds, current, verb, zone = '') {
    if (!NOTES()) return [];
    return [
      ...NOTES().sections(ws, holds).filter((f) => f.id !== current && secSpace(ws, f) === zone).map((f) => ({ label: `${verb} ${f.title}`, hint: '', run: () => intoSection(ws, what, f.id) })),
      { label: `${verb} a new section`, hint: '', run: () => intoSection(ws, what, '+', zone) },
    ];
  }
  const zoneIdOf = (ws, w) => { const zn = w ? spaceOf(ws, w) : null; return zn ? zn.id : ''; };
  function rowItems(ws, k, id, rest) {
    if (k === 'files') return window.FlowFiles.menu(ws, `files|${id}`);
    if (k === 'zone' && !id) return [...(SOLO || !A.addZone ? [] : [{ label: 'new sub-workspace', hint: '', run: () => perform('newzone|', A.WS.indexOf(ws)) }]), ...A.arrangeItems(ws, null)];
    if (k === 'zone') return SOLO || !A.removeZone ? A.arrangeItems(ws, id) : [
      /* one inside it, where the workspace's spaces nest (app.js spaces) */
      ...(A.spaces && A.addZone ? [{ label: 'new sub-workspace', hint: '', run: () => perform(`newzone|${id}`, A.WS.indexOf(ws)) }] : []),
      { label: 'rename', hint: '', run: () => renameZoneRow(ws, id) },
      ...(window.FlowFiles && window.FlowFiles.pickFolder ? [{ label: 'folder', hint: window.FlowFiles.folderOf(ws, id), run: () => zoneFolder(ws, id) }] : []),
      { label: 'remove', hint: '', run: () => A.removeZone(ws, id) },
      ...A.arrangeItems(ws, id),
    ];
    if (k === 'folder' || k === 'sec') {
      const f = noteById(ws, id);
      if (!f || !NOTES()) return [];
      const empty = !ws.notes.some((n) => n.parent === id) && !(ws.saved || []).some((s) => s.section === id);
      const sz = secSpace(ws, f);
      return [
        { label: 'rename', hint: '', run: () => renameSectionRow(ws, id) },
        ...(NOTES().moveSection ? zoneItems(ws, `${k}|${id}`, sz ? zoneById(ws, sz) : null) : []),
        ...(empty ? [{ label: 'remove', hint: '', run: () => NOTES().removeSection(ws, id) }] : []),
      ];
    }
    if (k === 'note') {
      const n = noteById(ws, id);
      if (!n) return [];
      const w = ws.windows.find((x) => x.noteId === id);
      if (n.kind === 'page') return NOTES() ? [{ label: 'delete', hint: '', run: () => deleteNote(ws, id) }] : [];
      return [
        ...sectionItems(ws, `note|${id}`, 'note', n.parent, 'move to', n.parent ? secSpace(ws, noteById(ws, n.parent)) : zoneIdOf(ws, w)),
        ...(n.parent ? [{ label: 'move out of its section', hint: '', run: () => intoSection(ws, `note|${id}`, '') }] : []),
        ...zoneItems(ws, `note|${id}`, w ? spaceOf(ws, w) : null),
        w ? { label: 'close', hint: '', run: () => closeWin(ws, w) } : NOTES() ? { label: 'delete', hint: '', run: () => deleteNote(ws, id) } : null,
      ].filter(Boolean);
    }
    if (k === 'saved') {
      const s = (ws.saved || []).find((x) => x.id === id);
      if (!s) return [];
      const at = openOf(s, openPages(ws));
      return [
        ...sectionItems(ws, `saved|${id}`, 'page', s.section, 'move to', secSpace(ws, noteById(ws, s.section))),
        ...zoneItems(ws, `saved|${id}`, at ? at.zone : null),
        ...(at ? [{ label: 'close', hint: '', run: () => closeTab(ws, at.w, at.i) }] : []),
        { label: 'remove from saved', hint: '', run: () => removeSaved(ws, id) },
      ];
    }
    if (k === 'tab') {
      const w = findWin(ws, id);
      const p = w && openPages(ws).find((x) => x.w === w && x.i === +(rest || 0));
      if (!p) return [];
      return [
        ...(normUrl(p.url) ? sectionItems(ws, `page|${w.id}|${p.i}`, 'page', null, 'save to', zoneIdOf(ws, w)) : []),
        ...zoneItems(ws, `win|${w.id}`, spaceOf(ws, w)),
        { label: 'close', hint: '', run: () => closeTab(ws, w, p.i) },
      ];
    }
    const w = k === 'win' ? findWin(ws, id) : k === 'reopen' ? ws.closed.find((x) => x.id === id) : null;
    if (!w || !isTerm(w)) return [];
    return [...agentItems(ws, w), ...zoneItems(ws, k === 'win' ? `win|${w.id}` : `closed|${w.id}`, spaceOf(ws, w))];
  }
  /* A window's menu is its row's: one menu per tool, on the window and in the sidebar. */
  function windowItems(ws, w) {
    if (isTerm(w)) return rowItems(ws, 'win', w.id);
    if (w.type === 'note') return rowItems(ws, 'note', w.noteId);
    if (w.type === 'page') {
      /* the row the sidebar shows for its shown tab: the saved row when that page is saved */
      const i = w.tab || 0;
      const p = openPages(ws).find((x) => x.w === w && x.i === i);
      const s = p && findSaved(ws, p.url);
      return s ? rowItems(ws, 'saved', s.id) : rowItems(ws, 'tab', w.id, String(i));
    }
    return [];
  }
  /* A sidebar row's menu; an older session from ⌘K has its own. */
  function rowCtx(e) {
    const srow = e.target.closest('.srow');
    if (srow) {
      const s = foundById(srow.dataset.sess);
      if (!s) return;
      const on = runningOf(s.running);
      const at = flowWinOf(on);
      showMenu(e, s.resumable === false ? [{ label: 'copy session id', hint: `${s.id.slice(0, 8)}…`, run: () => copyText(s.id) }] : [
        at ? { label: 'go to it', hint: at.ws.name, run: () => openFound(s.id) } : { label: 'open here', hint: A.WS[A.cur] ? A.WS[A.cur].name : '', run: () => openFound(s.id) },
        { label: 'fork here', hint: '', run: () => forkSession({ sessionId: s.id, cwd: tilde(s.cwd), title: s.title || 'that session' }) },
        { label: 'copy resume command', hint: `${s.id.slice(0, 8)}…`, run: () => copyResume({ cwd: tilde(s.cwd), sessionId: s.id }) },
      ].filter(Boolean));
      return;
    }
    const row = e.target.closest('.tr[data-act]');
    if (!row) return;
    const [k, id, rest] = row.dataset.act.split('|');
    const ws = wsAt(row);
    if (!ws) return;
    if (k === 'ws') { wsRowMenu(e, ws); return; }
    showMenu(e, rowItems(ws, k, id, rest));
  }

  /* A workspace's row dropped before, after or into another's: moveNode with the place among the siblings it lands
     in, counted without it. */
  function dropWorkspace(ws, to, how) {
    if (!ws || !to || !A.moveNode) return;
    const parent = how === 'into' ? to : parentOf(to);
    const sibs = (parent ? kidsOf(parent) : tops()).filter((x) => x !== ws);
    const index = how === 'into' ? sibs.length : sibs.indexOf(to) + (how === 'after' ? 1 : 0);
    if (how === 'into') { const ui = A.ui; ui.open = [...new Set([...(ui.open || []), wsKey(to)])]; }
    A.moveNode(ws, parent ? parent.id : null, index);
  }
  /* ---------- the sidebars' own input: clicks, ×, renames, drags, the hover card. The tree (left) and the right
     sidebar's list take the same input; a row can be dragged from either onto the other. ---------- */
  /* The click comes in the same task as the release, so nothing can redraw in between; a redraw held back during the
     press happens after the click. */
  function release() {
    if (!pressed) return;
    pressed = false;
    if (held) { held = false; setTimeout(render, 0); }
  }
  /* The row the first click of a double-click was on: when the list changed under the pointer before the second click
     (a ⌘K result opened, and the search cleared), the second click lands on another row and does nothing. */
  let firstAt = '';
  const rowAt = (e) => { const tr = e.target.closest('.tr'); return !tr ? '' : tr.dataset.act || (tr.dataset.sess ? `sess|${tr.dataset.sess}` : ''); };
  /* A row of the right sidebar, clicked: what it stands for, and the keys go with it (a window gets them), as the
     per-workspace sidebar always did; the tree's rows keep the keys in the tree for the arrows (pickResult). */
  function pickHere(tr) {
    const wi = A.WS.indexOf(wsAt(tr));
    if (wi >= 0) perform(tr.dataset.act, wi, false);
  }
  /* Notes go onto note sections, pages (open or saved) onto page sections, anything onto a sub-workspace or a pill. */
  const fits = (what, drop) => {
    const k = what.split('|')[0], d = drop.split('|')[0];
    if (k === 'ws') return d === 'ws';
    return d === 'zone' ? !SOLO : !NOTES() ? false : d === 'note' ? k === 'note' : d === 'page' ? k === 'page' || k === 'saved' : false;
  };
  /* the space a dragged tool is in now ('' for the main space) */
  const curSpaceOf = (ws, what) => {
    const [k, id] = what.split('|');
    const w = k === 'closed' ? ws.closed.find((x) => x.id === id) : k === 'note' ? ws.windows.find((x) => x.noteId === id) : k === 'saved' ? null : findWin(ws, id);
    return w ? zoneIdOf(ws, w) : '';
  };
  /* A workspace's row takes another workspace's row (before it, after it, or into it when workspaces nest), and any
     tool row, from either sidebar: from another workspace it goes there, from its own to its main space. */
  const wsDrop = (t, e) => {
    const to = byId(t.dataset.wsid), k = dragItem.what.split('|')[0];
    if (!to) return null;
    if (k === 'ws') {
      const ws = byId(dragItem.what.slice(3));
      if (!ws || ws === to) return null;
      for (let p = to; p; p = parentOf(p)) if (p === ws) return null;
      const r = t.getBoundingClientRect(), f = (e.clientY - r.top) / Math.max(1, r.height);
      return { t, how: nests() ? (f < 0.28 ? 'before' : f > 0.72 ? 'after' : 'into') : f < 0.5 ? 'before' : 'after' };
    }
    if (k === 'sec' || k === 'folder') return null;
    const from = byId(dragItem.ws);
    if (from === to && !curSpaceOf(from, dragItem.what)) return null;
    return { t, how: 'into' };
  };
  /* a dragged text selection starts its drag on a text node */
  const elOf = (e) => (e.target.nodeType === 1 ? e.target : e.target.parentElement);
  const target = (e) => {
    const t = elOf(e) && elOf(e).closest('[data-drop]');
    if (!t || !dragItem) return null;
    if (t.dataset.drop.startsWith('ws|')) return SOLO ? null : wsDrop(t, e);
    if (dragItem.what.startsWith('ws|') || t.dataset.ws !== dragItem.ws || !wsAt(t) || !fits(dragItem.what, t.dataset.drop)) return null;
    /* the notes outside a section only take a note that is in one */
    if (t.dataset.drop === 'note|') { const n = noteById(wsAt(t), dragItem.what.split('|')[1]); if (!n || !n.parent) return null; }
    return t;
  };
  const LIT = '.drop, .drop-before, .drop-after';
  const unlight = (keep) => lists().forEach((l) => l.querySelectorAll(LIT).forEach((y) => { if (!keep.includes(y)) y.classList.remove('drop', 'area', 'drop-before', 'drop-after'); }));
  /* the notes outside a section light up together, as the one place a note leaves its section */
  const litFor = (t) => (!t ? [] : t.dataset.drop === 'note|' ? [...(inList(t) || sblist).querySelectorAll(`.tr[data-drop="note|"][data-ws="${CSS.escape(t.dataset.ws)}"]`)] : [t]);
  const clearDrop = () => {
    lists().forEach((l) => l.classList.remove('drag-note', 'drag-page', 'drag-any', 'drag-ws'));
    unlight([]);
    spacesEl.querySelectorAll('.drop').forEach((x) => x.classList.remove('drop'));
  };

  function wire() {
    touched.observe(sblist, { subtree: true, childList: true, attributes: true, characterData: true });
    sblist.addEventListener('keydown', listKey);
    /* a press on a row keeps the keys in the list (its click shows the row); on a group heading or empty space too */
    sblist.addEventListener('mousedown', (e) => {
      if (e.button !== 0 || (A.renaming && A.renaming.el.contains(e.target)) || e.target.closest('[contenteditable], input')) return;
      if (e.detail > 1) return;
      keysToList();
    });
    sblist.addEventListener('mouseover', (e) => {
      const row = e.target.closest('.wsr');
      if (row === wsCardRow) return;
      wsCardRow = row;
      hideWsCard();
      if (row && !dragItem && !SOLO) wsCardTimer = setTimeout(() => showWsCard(row), 450);
    });
    sblist.addEventListener('mouseleave', () => { wsCardRow = null; hideWsCard(); });
    ['pointerdown', 'wheel', 'dragstart'].forEach((t) => sblist.addEventListener(t, () => { wsCardRow = null; hideWsCard(); }, true));
    window.addEventListener('shell:left', (e) => { if (!e.detail.shown) { wsCardRow = null; hideWsCard(); hideCard(); } });
    window.addEventListener('shell:right', (e) => { if (!e.detail.open) { cardRow = null; hideCard(); } });
    window.addEventListener('flow:trash', () => render());
    if (window.FlowTrash && window.FlowTrash.mount) window.FlowTrash.mount(document.getElementById('sbtrash'));
    q.addEventListener('input', () => {
      sessAll = false;
      picked = '';
      if (ASK()) ASK().typed(q.value);
      findSessions(q.value.trim().toLowerCase());
      render();
    });
    q.addEventListener('keydown', (e) => {
      if (ASK() && ASK().key(e)) return;
      if (e.isComposing || e.metaKey || e.ctrlKey || e.altKey || !q.value.trim() || !['ArrowDown', 'ArrowUp', 'Enter'].includes(e.key)) return;
      e.preventDefault();
      if (e.key === 'Enter') { pickResult(markPick(), e.timeStamp); return; }
      const list = [...sblist.querySelectorAll('.tr[data-act], .srow')];
      const at = list.findIndex((x) => x.classList.contains('sel'));
      const to = list[Math.min(list.length - 1, Math.max(0, at + (e.key === 'ArrowDown' ? 1 : -1)))];
      if (!to) return;
      picked = rowKey(to);
      markPick();
      touched.takeRecords();
      to.scrollIntoView({ block: 'nearest' });
    });
    document.addEventListener('dragend', release, true);
    document.addEventListener('pointerup', release, true);
    document.addEventListener('pointercancel', release, true);
    /* a release outside the window never arrives: the next move with no button down, or leaving the window, ends it */
    document.addEventListener('pointermove', (e) => { if (pressed && !e.buttons) release(); }, true);
    window.addEventListener('blur', release);

    /* A window dragged by its title bar (app.js calls these on each move and at the release): a page window's shown page
       or a note window's note lights up the section or heading that takes it once app.js has armed it (the pointer
       rested there), as its row would, and is filed there when let go; the window itself stays where it was let go. The
       headings' "+ new section" shows as soon as the pointer is over a list. Workspace rows, chips and pills stay
       app.js's. */
    let winDrag = null;
    windowDrag = (ws, w, el, armed = true) => {
      if (!winDrag) {
        const p = w.type === 'page' ? openPages(ws).find((x) => x.w === w && x.i === (w.tab || 0)) : null;
        const what = w.type === 'note' && w.noteId ? `note|${w.noteId}` : p && !blank(p) && !fileTab(p) ? `page|${w.id}|${p.i}` : '';
        winDrag = { ws: ws.id, what, t: null };
      }
      const L = el && el.closest ? inList(el) : null;
      const over = armed && L ? el.closest('[data-drop]') : null;
      let t = over && winDrag.what && NOTES() && over.dataset.ws === winDrag.ws && !over.dataset.drop.startsWith('zone|') && fits(winDrag.what, over.dataset.drop) ? over : null;
      if (t && t.dataset.drop === 'note|') { const n = noteById(ws, winDrag.what.split('|')[1]); if (!n || !n.parent) t = null; }
      if (winDrag.what && NOTES() && L) L.classList.add(winDrag.what.startsWith('note|') ? 'drag-note' : 'drag-page');
      const lit = litFor(t);
      lists().forEach((l) => l.querySelectorAll('.drop').forEach((y) => { if (!lit.includes(y)) y.classList.remove('drop', 'area'); }));
      lit.forEach((y) => y.classList.add('drop', ...(t.dataset.drop === 'note|' ? ['area'] : [])));
      winDrag.t = t;
      return !!t;
    };
    windowCancel = () => {
      winDrag = null;
      clearDrop();
    };
    windowDrop = (ws) => {
      const d = winDrag;
      winDrag = null;
      clearDrop();
      if (!d || !d.t) return false;
      const drop = d.t.dataset.drop, at = drop.slice(drop.indexOf('|') + 1);
      if (d.t.classList.contains('grp')) A.ui.closed = A.ui.closed.filter((y) => y !== d.t.dataset.grp);
      intoSection(ws, d.what, at, d.t.dataset.sp || '');
      return true;
    };
    nativeDragEnd = () => {
      A.setDragSession(null);
      if (window.FlowFiles) window.FlowFiles.dragEnd();
      viewport.classList.remove('drop');
      /* a drop handled here changed the list while app.js still counted the drag on (it ends it a task later): draw now */
      dragItem = null;
      clearDrop();
      render();
    };
    /* A pill takes any row: another workspace's pill moves it there, this workspace's pill to its main space. */
    const pillAt = (e) => (dragItem && !SOLO && !/^(sec|folder|ws)\|/.test(dragItem.what) ? e.target.closest('#spaces .sp[data-wsid]') : null);
    spacesEl.addEventListener('dragover', (e) => {
      const p = pillAt(e);
      spacesEl.querySelectorAll('.sp.drop').forEach((y) => { if (y !== p) y.classList.remove('drop'); });
      if (!p) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      p.classList.add('drop');
    });
    spacesEl.addEventListener('dragleave', (e) => { if (!spacesEl.contains(e.relatedTarget)) spacesEl.querySelectorAll('.sp.drop').forEach((y) => y.classList.remove('drop')); });
    spacesEl.addEventListener('drop', (e) => {
      const p = pillAt(e);
      if (!p) return;
      e.preventDefault();
      const ws = byId(dragItem.ws), to = byId(p.dataset.wsid), what = dragItem.what;
      dragItem = null;
      clearDrop();
      if (ws && to) moveTo(ws, what, null, to);
    });
    wireList(sblist);
  }

  /* What both lists take: clicks on rows and their ×, group headings, renames, menus, the page card, drags and drops. */
  function wireList(list) {
    const tree = list === sblist;
    /* a rename asked for from this list (a double-click, a row's menu, a "+") is typed in this list */
    list.addEventListener('mousedown', () => { renameIn = list; }, true);
    list.addEventListener('pointerdown', () => { pressed = true; }, true);
    /* a press that starts a drag is no click: the drag holds the list itself (dragItem) and ends without a pointerup */
    list.addEventListener('dragstart', release, true);
    /* A double-click's second press never moves the keys: they stay where its first click put them, until the rename
       the double-click starts takes them (a word can still be picked inside a name being typed). */
    list.addEventListener('mousedown', (e) => { if (e.detail > 1 && !(A.renaming && A.renaming.el.contains(e.target))) e.preventDefault(); });
    list.addEventListener('click', (e) => {
      if (A.renaming && A.renaming.el.contains(e.target)) return;
      const tr = e.target.closest('.tr');
      const at = rowAt(e);
      /* and its second click never acts again: the first one went there, and the double-click renames */
      if (e.detail > 1) return;
      firstAt = at;
      const ws = tr && wsAt(tr);
      const x = e.target.closest('[data-delws], [data-popws], [data-end], [data-detach], [data-close], [data-del], [data-unsave], [data-zpop], [data-delpage]');
      if (x && ws) {
        e.stopPropagation();
        const d = x.dataset;
        if (d.delws) removeWs(ws);
        else if (d.popws) popOut(ws.id);
        else if (d.end) endAgent(ws, d.end);
        else if (d.detach) { const w = findWin(ws, d.detach); if (w) closeWin(ws, w); }
        else if (d.close) {
          const [wid, ti] = d.close.split('|');
          const w = findWin(ws, wid);
          if (w) closeTab(ws, w, +ti);
        } else if (d.del) deleteNote(ws, d.del);
        else if (d.delpage) deletePage(d.delpage);
        else if (d.unsave) removeSaved(ws, d.unsave);
        else popOut(ws.id, d.zpop);
        return;
      }
      if (e.target.closest('[data-more]')) { sessAll = true; findSessions(q.value.trim().toLowerCase()); return; }
      const mk = e.target.closest('[data-make]');
      if (mk) {
        const gk = mk.closest('.grp').dataset.grp;
        A.ui.closed = A.ui.closed.filter((y) => y !== gk);
        const wi = A.WS.indexOf(wsAt(mk.closest('.grp')));
        if (wi >= 0) perform(mk.dataset.make, wi);
        return;
      }
      const g = e.target.closest('.grp');
      if (g) { const k = g.dataset.grp, ui = A.ui; ui.closed = ui.closed.includes(k) ? ui.closed.filter((y) => y !== k) : [...ui.closed, k]; render(); save(); return; }
      const s = e.target.closest('.srow');
      if (s) { pickResult(s); return; }
      const tg = e.target.closest('[data-tog]');
      if (tg) { toggleKey(tg.dataset.tog, tg.dataset.down === '1'); return; }
      if (tr) { if (tree) pickResult(tr); else pickHere(tr); }
    });
    list.addEventListener('contextmenu', rowCtx);
    list.addEventListener('dblclick', (e) => {
      const row = e.target.closest('.tr[data-act]');
      if (!row || (tree && q.value.trim()) || (A.renaming && A.renaming.el.contains(e.target)) || row.dataset.act !== firstAt) return;
      const [k, id] = row.dataset.act.split('|');
      const ws = wsAt(row);
      if (!ws) return;
      if (k === 'ws') { renameWsRow(ws); return; }
      if (k === 'zone') { renameZoneRow(ws, id); return; }
      if (k === 'sec' || k === 'folder') {
        if (!NOTES()) return;
        toggleKey(`${ws.id}:f:${id}`);
        renameSectionRow(ws, id);
        return;
      }
      if (k === 'note') { renameNoteRow(ws, id); return; }
      if (k === 'tab' || k === 'saved') { renamePageRow(ws, row.dataset.act); return; }
      if (k !== 'win' && k !== 'reopen') return;
      const w = findWin(ws, id) || ws.closed.find((x) => x.id === id);
      if (!w || !isTerm(w)) return;
      const label = freshLabel(`win|${id}`, `reopen|${id}`);
      if (label) renameAgent(ws, w, label);
    });
    list.addEventListener('mouseover', (e) => {
      /* the group heading of what the pointer is over: its "+" shows */
      const hov = e.target.closest('.tr, .grp');
      let gEl = hov && hov.classList.contains('grp') ? hov : null;
      for (let x = hov && !gEl && !hov.classList.contains('sph') ? hov.previousElementSibling : null; x && !gEl; x = x.previousElementSibling) {
        if (x.classList.contains('sph')) break;
        if (x.classList.contains('grp')) gEl = x;
      }
      list.querySelectorAll('.grp.over').forEach((x) => { if (x !== gEl) x.classList.remove('over'); });
      if (gEl && !gEl.classList.contains('over')) gEl.classList.add('over');
      const row = e.target.closest('.tr[data-act^="saved|"], .tr[data-act^="tab|"], .tr[data-act^="rec|"]');
      if (row === cardRow) return;
      cardRow = row;
      hideCard();
      if (row && !dragItem) cardTimer = setTimeout(() => showCard(row), 450);
    });
    list.addEventListener('mouseleave', () => { list.querySelectorAll('.grp.over').forEach((x) => x.classList.remove('over')); cardRow = null; hideCard(); });
    ['pointerdown', 'wheel', 'dragstart'].forEach((t) => list.addEventListener(t, () => { cardRow = null; hideCard(); }, true));

    list.addEventListener('dragstart', (e) => {
      const from = elOf(e);
      const d = from && from.closest('[data-drag]');
      if (d && d.dataset.drag.startsWith('files|')) { window.FlowFiles.dragStart(e, d.dataset.drag); return; }
      if (d && d.dataset.drag.startsWith('ws|')) {
        dragItem = { ws: d.dataset.ws, what: d.dataset.drag };
        e.dataTransfer.setData('text/plain', `workspace:${d.dataset.i}`);
        e.dataTransfer.effectAllowed = 'move';
        setTimeout(() => { if (dragItem) lists().forEach((l) => l.classList.add('drag-ws')); }, 0);
        return;
      }
      if (d) {
        dragItem = { ws: d.dataset.ws, what: d.dataset.drag };
        e.dataTransfer.setData('text/plain', `sidebar:${d.dataset.drag}`);
        e.dataTransfer.effectAllowed = 'move';
        /* "+ new section" shows in the group the dragged row can be filed in, "+ new sub-workspace" for any row; after
           the drag has its image */
        const k = d.dataset.drag.split('|')[0];
        const cls = ['drag-any', ...(!NOTES() ? [] : k === 'note' ? ['drag-note'] : k === 'page' || k === 'saved' ? ['drag-page'] : [])];
        setTimeout(() => { if (dragItem) lists().forEach((l) => l.classList.add(...cls)); }, 0);
        return;
      }
      const s = from && from.closest('.srow');
      if (!s) return;
      A.setDragSession(s.dataset.sess);
      e.dataTransfer.setData('text/plain', 'session:' + s.dataset.sess);
      e.dataTransfer.effectAllowed = 'copy';
    });
    /* a workspace's row let go outside the window opens it in a window of its own, as its pill did */
    list.addEventListener('dragend', (e) => {
      const d = elOf(e) && elOf(e).closest('.wsr[data-drag]');
      if (!d || SOLO) return;
      const out = e.screenX < window.screenX || e.screenX > window.screenX + window.outerWidth || e.screenY < window.screenY || e.screenY > window.screenY + window.outerHeight;
      if (out && e.dataTransfer.dropEffect === 'none') popOut(d.dataset.wsid);
    }, true);
    list.addEventListener('dragend', () => nativeDragEnd());
    list.addEventListener('dragover', (e) => {
      const hit = target(e);
      if (hit && hit.how) {
        unlight([hit.t]);
        hit.t.classList.remove('drop', 'drop-before', 'drop-after');
        hit.t.classList.add(hit.how === 'into' ? 'drop' : `drop-${hit.how}`);
        e.preventDefault();
        e.dataTransfer.dropEffect = 'move';
        return;
      }
      const t = hit;
      const lit = litFor(t);
      lists().forEach((l) => l.querySelectorAll('.drop').forEach((y) => { if (!lit.includes(y)) y.classList.remove('drop', 'area'); }));
      if (!t) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      lit.forEach((y) => y.classList.add('drop', ...(t.dataset.drop === 'note|' ? ['area'] : [])));
    });
    list.addEventListener('drop', (e) => {
      const hit = target(e);
      if (hit && hit.how) {
        e.preventDefault();
        const what = dragItem.what, from = byId(dragItem.ws), to = byId(hit.t.dataset.wsid);
        dragItem = null;
        clearDrop();
        if (what.startsWith('ws|')) dropWorkspace(byId(what.slice(3)), to, hit.how);
        else if (from && to) moveTo(from, what, null, to === from ? null : to);
        render();
        return;
      }
      const t = hit;
      if (!t) return;
      e.preventDefault();
      const ws = wsAt(t), what = dragItem.what;
      const drop = t.dataset.drop, kind = drop.slice(0, drop.indexOf('|')), at = drop.slice(drop.indexOf('|') + 1);
      dragItem = null;
      clearDrop();
      /* a heading's drop makes a new one there: its group opens so the new one can be named */
      if (t.classList.contains('grp')) A.ui.closed = A.ui.closed.filter((y) => y !== t.dataset.grp);
      if (kind === 'zone' && at === '+') {
        const zn = A.addZone(ws);
        if (zn) { moveTo(ws, what, zn.id); renameZoneRow(ws, zn.id); }
      } else if (kind === 'zone') moveTo(ws, what, at || null);
      else intoSection(ws, what, at, t.dataset.sp || '');
    });
  }
  /* The right sidebar's list (src/shell/right.js): drawn from now on with the tree, and taking the same input. */
  function attach(el) {
    if (!A || !el || rlist === el) return;
    rlist = el;
    touchedR.observe(el, { subtree: true, childList: true, attributes: true, characterData: true });
    wireList(el);
    render();
  }

  function mount(app) {
    A = app;
    ({ esc, hostOf, prettyTitle, tilde, newId, ago, termTitle, isTerm, noteById, zoneById, findWin, locate, zoneOf, curSpace, inSpace } = app);
    ({ save, go, toast, focusWin, openNote, openPageWin, closeWin, addWindow, reopen, endAgent, popOut, showSpace, moveToSpace } = app);
    ({ moveWindow, frontWin, freeSpot, renameInline, renameAgent, renameZone, showMenu, agentItems, forkSession, copyResume } = app);
    ({ copyText, openSessionIds, WIN, SOLO, SOLO_ZONE } = app);
    ({ sb, sblist, q, spacesEl, viewport } = app.els);
    /* On the workspace tree (runs/h-tree-api.md) a workspace has one space: no zone has an id, every window is in the
       space on screen, and a workspace inside one is made with addChild. app.js passes none of the space hooks then. */
    zoneById = zoneById || (() => null);
    zoneOf = zoneOf || (() => null);
    curSpace = curSpace || (() => null);
    inSpace = inSpace || (() => true);
    showSpace = showSpace || (() => {});
    moveToSpace = moveToSpace || (() => {});
    renameZone = renameZone || (() => {});
    if (!NOTES()) console.error('notes.js did not load, so the sidebar has no sections (load notes.js before sidebar.js)');
    wire();
  }

  window.FlowSidebar = {
    mount, render, attach, migrate, savedHooks, savedSection, openUrl, openConversation, windowItems, stepTop,
    /* the window whose row has the keys' cursor while the list has the keys (⌘T then adds a tab to that page) */
    keysAt: () => {
      if (!A || document.activeElement !== sblist) return null;
      const tr = markCursor(), ws = tr && wsAt(tr);
      if (!ws) return null;
      const [k, id] = tr.dataset.act.split('|');
      if (k === 'tab' || k === 'win') return findWin(ws, id) || null;
      if (k === 'saved') { const s = (ws.saved || []).find((x) => x.id === id), at = s && openOf(s, openPages(ws)); return at ? at.w : null; }
      return null;
    },
    isSaved: (ws, url) => !!findSaved(ws, url),
    nativeDragEnd: () => nativeDragEnd(),
    windowDrag: (ws, w, el, armed) => windowDrag(ws, w, el, armed),
    windowCancel: () => windowCancel(),
    windowDrop: (ws, w) => windowDrop(ws, w),
  };
})();

