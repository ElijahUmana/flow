/* Trash and archive for workspaces (SHELL.md section 4).
   Owner, Notion: "we need to have some sort of trash can for ... workspaces where by i can sort of say restore a
   particular workspace or sub workspace ... if it is say gets deleted ... (and of course should restore everything back
   to their like previous configurations)". Owner, Dec 18: delete a workspace, press undo immediately, or go to the trash,
   and everything comes back exactly as it was. "Archive: just set it aside to come back to later. Archiving should not
   auto close running sessions or agents; the hibernation we have should just keep working."
   Saved shape (SHELL.md "Interfaces fixed now"): doc.ws the top-level workspaces, each with children: [ws...] all the way
   down; doc.trash [{ ws, at, parentId, index }] (plus after and before, the ids of the siblings it sat between, and
   popouts, the frames of its pop-outs to open again); ws.archived = true on a workspace that stays in its place in the
   tree. */
(function () {
  'use strict';

  /* ---------- the model (pure; require('./trash') in node for the tests) ---------- */
  const kids = (ws) => (ws && Array.isArray(ws.children) ? ws.children : []);
  function nodes(list, out = []) {
    for (const ws of Array.isArray(list) ? list : []) {
      if (!ws || typeof ws !== 'object') continue;
      out.push(ws);
      nodes(kids(ws), out);
    }
    return out;
  }
  const inTree = (top, id) => nodes(top).some((ws) => ws.id === id);
  const isTerm = (w) => !!w && (w.type === 'term' || w.type === 'team');
  /* Every window of a workspace and of everything under it, open or closed, with the workspace that holds it. */
  function windowsIn(ws) {
    return nodes([ws]).flatMap((n) => [...(Array.isArray(n.windows) ? n.windows : []), ...(Array.isArray(n.closed) ? n.closed : [])]
      .filter((w) => w && typeof w === 'object').map((w) => ({ ws: n, w })));
  }
  /* A parent's children as they were before any of them went to the trash: the ones in the tree (live, ids in order)
     with each of its entries in the trash put back beside the sibling it followed (after), else before the one it
     preceded (before), else at its old index. An entry's neighbors are recorded in this order, so they may be in the
     trash themselves; an entry waits until its neighbor is placed. skip: the entry being placed now. */
  function anchorAt(seq, e, waiting) {
    if (e.after === null) return 0;
    if (e.after && seq.includes(e.after)) return seq.indexOf(e.after) + 1;
    if (e.after && waiting.has(e.after)) return -1;
    if (e.before && seq.includes(e.before)) return seq.indexOf(e.before);
    if (e.before && waiting.has(e.before)) return -1;
    return Math.min(Number.isInteger(e.index) && e.index >= 0 ? e.index : seq.length, seq.length);
  }
  function sequence(live, trash, parentId, skip) {
    const seq = live.slice();
    const pending = (trash || []).filter((e) => e && e !== skip && (e.parentId || null) === parentId && !seq.includes(e.ws.id));
    const waiting = new Set(pending.map((e) => e.ws.id));
    for (let moved = true; pending.length && moved;) {
      moved = false;
      for (const e of pending.slice()) {
        const at = anchorAt(seq, e, waiting);
        if (at < 0) continue;
        seq.splice(at, 0, e.ws.id);
        pending.splice(pending.indexOf(e), 1);
        waiting.delete(e.ws.id);
        moved = true;
      }
    }
    // neighbors naming each other in a loop (never from Flow's own deletes): by index
    for (const e of pending) seq.splice(anchorAt(seq, { index: e.index }, new Set()), 0, e.ws.id);
    return seq;
  }
  /* The neighbors to record for id, a child of parentId (null: the top level) whose live siblings are live (ids). */
  function around(live, trash, parentId, id) {
    const seq = sequence(live, trash, parentId, null), k = seq.indexOf(id);
    return { after: k > 0 ? seq[k - 1] : null, before: k >= 0 && k + 1 < seq.length ? seq[k + 1] : null };
  }
  /* Where an entry goes back: its place among its siblings as sequence() has it, counted in the siblings in the tree. A
     parent deleted after it is in the trash too, and its entry says where it was; so the entry goes where its nearest
     ancestor still in the tree had it, and to the end of the top level when none is (an ancestor deleted for good). */
  function homeOf(top, trash, entry) {
    let at = entry;
    const seen = new Set();
    while (at.parentId && !inTree(top, at.parentId)) {
      const pid = at.parentId;
      const holder = seen.has(pid) ? null : (trash || []).find((e) => e !== entry && e && nodes([e.ws]).some((n) => n.id === pid));
      seen.add(pid);
      if (!holder) return { parentId: null, index: top.length };
      at = holder;
    }
    const parentId = at.parentId || null;
    const live = (parentId ? kids(nodes(top).find((n) => n.id === parentId)) : top).map((n) => n.id);
    const seq = sequence(live, trash, parentId, at);
    const pos = anchorAt(seq, at, new Set()), here = new Set(live);
    return { parentId, index: seq.slice(0, pos).filter((id) => here.has(id)).length };
  }
  /* Version 11 kept one closed workspace for its silent ⌘Z in ui.workspaceUndos ({ ws, i, keepId, popouts, killed,
     teams, afterIds, afterCurrentId }; the tree's migration to version 12 turns i into at: { parentId, index }). It
     becomes a trash entry, so nothing closed before this version is lost, and the undo points at it ({ trash: id,
     afterIds, afterCurrentId }). Its local terminals were ended at that close (killed); their conversations resume when
     it is restored. A workspace that is in the tree again is left alone. */
  function fromUndos(ui, trash, top, now) {
    if (!ui || !Array.isArray(ui.workspaceUndos)) return 0;
    let moved = 0;
    ui.workspaceUndos = ui.workspaceUndos.flatMap((u) => {
      if (!u || typeof u !== 'object') return [];
      if (!u.ws || typeof u.ws !== 'object') return typeof u.trash === 'string' ? [u] : [];
      if (inTree(top, u.ws.id)) return [];
      if (!trash.some((e) => e.ws.id === u.ws.id)) {
        const place = u.at && typeof u.at === 'object' ? u.at : { parentId: null, index: u.i };
        const ids = Array.isArray(u.afterIds) ? u.afterIds : [], i = Number.isInteger(place.index) ? place.index : top.length;
        // afterIds lists the top level after that close: the neighbors are only known there
        const anchors = place.parentId ? {} : { after: i > 0 && ids[i - 1] ? ids[i - 1] : null, before: ids[i] || null };
        trash.push({ ws: u.ws, at: now, parentId: place.parentId || null, index: i, ...anchors,
          ...(Array.isArray(u.popouts) && u.popouts.length ? { popouts: u.popouts } : {}),
          ...(Array.isArray(u.killed) && u.killed.length ? { killed: u.killed } : {}),
          ...(Array.isArray(u.teams) && u.teams.length ? { teams: u.teams } : {}) });
        moved++;
      }
      return [{ trash: u.ws.id, afterIds: Array.isArray(u.afterIds) ? u.afterIds : [], afterCurrentId: u.afterCurrentId || null, shown: u.keepId === u.ws.id }];
    }).slice(-1);
    return moved;
  }
  /* A saved trash list as it may come from disk: entries with a workspace, oldest first. */
  const clean = (list) => (Array.isArray(list) ? list.filter((e) => e && e.ws && typeof e.ws === 'object' && e.ws.id != null)
    .map((e) => ({ ...e, at: Number(e.at) || 0, parentId: e.parentId || null, index: Number.isInteger(e.index) ? e.index : null,
      ...('after' in e ? { after: e.after || null } : {}), ...('before' in e ? { before: e.before || null } : {}) })) : []);

  const model = { nodes, windowsIn, around, homeOf, fromUndos, clean };
  if (typeof module === 'object' && module.exports) { module.exports = model; return; }

  /* ---------- the runtime (app.js passes its hooks to init) ---------- */
  const UNDO_MS = 8000;              // the toast's undo, as for an ended agent (app.js UNDO_END_MS)
  let H = null;
  let TRASH = [];
  let loaded = false;
  let busy = false;                  // a delete, restore, empty or archive on its way
  let undoAt = -Infinity;            // when this window last deleted a workspace (performance clock)
  let toastFor = null;               // the workspace whose delete the toast on screen offers to undo
  const holds = new Map();           // workspace id -> timer: its Claudes hibernate once the undo's time is over
  const mounts = new Set();
  const drawn = new WeakMap();       // mounted element -> the html it shows
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

  const parentOf = (ws) => (H && typeof H.parentOf === 'function' ? H.parentOf(ws) : null);
  /* Shown in the sidebar's list and reached by the gestures: not archived, nor under an archived workspace. */
  function listed(ws) {
    const seen = new Set();
    for (let n = ws; n && !seen.has(n); n = parentOf(n)) {
      if (n.archived) return false;
      seen.add(n);
    }
    return !!ws;
  }
  const tops = () => H.tops();
  const within = (ws, root) => nodes([root]).includes(ws);
  /* Where the board goes when ws leaves it: its parent when listed, else the next listed top-level workspace, else the one
     before. null when nothing else is listed: the last listed workspace never leaves. */
  function neighborOf(ws) {
    const p = parentOf(ws);
    if (p && listed(p)) return p;
    const list = tops(), i = list.indexOf(p || ws);
    const ok = (x) => x && x !== ws && !within(x, ws) && listed(x);
    for (let k = i + 1; k < list.length; k++) if (ok(list[k])) return list[k];
    for (let k = i - 1; k >= 0; k--) if (ok(list[k])) return list[k];
    return null;
  }
  const canLeave = (ws) => !!parentOf(ws) || !!neighborOf(ws);
  /* Off the board before it leaves: the board shows its neighbor when it showed ws or anything under it. */
  function stepAway(ws) {
    const now = H.current();
    if (now && within(now, ws)) H.show(neighborOf(ws));
  }

  function changed() {
    render();
    window.dispatchEvent(new CustomEvent('flow:trash'));
  }
  const entryOf = (id) => TRASH.find((e) => e.ws.id === id) || null;
  /* The entry left the trash (restored, or gone for good): its undo goes, and so does its toast. */
  function dropUndo(id) {
    const ui = H.ui;
    if (Array.isArray(ui.workspaceUndos)) ui.workspaceUndos = ui.workspaceUndos.filter((u) => u.trash !== id);
    if (toastFor === id) { toastFor = null; H.untoast(); }
  }

  /* Delete: the workspace leaves the tree and the window with everything under it, as it is (windows and places, views,
     notes, pages, file views, its children), into the trash. Nothing ends: pages and file views close and terminal
     clients detach, as when a workspace goes off screen, and the sessions run on. Once the undo's time is over its
     Claudes hibernate (their records kept), so a restore wakes them on demand; until then an undo brings them back
     running. Shells, teams and VM windows cannot hibernate and run on until the trash is emptied. */
  async function remove(ws) {
    if (!H || H.SOLO || busy || !ws || !H.alive(ws) || !canLeave(ws)) return false;
    busy = true;
    let popouts = [], place = null, taken = false, unlock = null;
    try {
      await H.settle(ws);
      popouts = await H.closePopouts(ws);
      await H.flushPages(ws);
      unlock = await H.lock(ws);
      if (!H.alive(ws) || !canLeave(ws)) throw new Error('it is gone or the last workspace left');
      const now = H.current(), shown = !!now && within(now, ws);
      const p = parentOf(ws), beside = around((p ? kids(p) : tops()).map((n) => n.id), TRASH, p ? p.id : null, ws.id);
      stepAway(ws);
      place = H.take(ws);
      taken = true;
      const entry = { ws, at: Date.now(), parentId: place.parentId || null, index: place.index, ...beside, ...(popouts.length ? { popouts } : {}) };
      TRASH.push(entry);
      H.ui.workspaceUndos = [{ trash: ws.id, afterIds: H.ids(), afterCurrentId: H.current() ? H.current().id : null, shown }];
      undoAt = performance.now();
      await H.flush();
      holdThenSleep(entry);
      changed();
      H.toast(`deleted ${ws.name}`, UNDO_MS, { label: 'undo', run: () => restore(ws.id, { undo: true }) });
      toastFor = ws.id;
      return true;
    } catch (err) {
      const recovery = [];
      if (taken && !H.alive(ws)) {
        TRASH = TRASH.filter((e) => e.ws !== ws);
        dropUndo(ws.id);
        try { H.put(ws, place, false); } catch (e) { recovery.push(String((e && e.message) || e)); }
      }
      if (popouts.length) await H.reopenPopouts(ws, popouts).catch((e) => recovery.push(`pop-outs: ${(e && e.message) || e}`));
      console.error(`could not delete ${ws.name}${recovery.length ? `; recovery failed: ${recovery.join('; ')}` : ''}`, err);
      changed();
      return false;
    } finally {
      if (unlock) unlock();
      busy = false;
    }
  }
  function holdThenSleep(entry) {
    clearTimeout(holds.get(entry.ws.id));
    holds.set(entry.ws.id, setTimeout(() => { holds.delete(entry.ws.id); sleepEntry(entry); }, UNDO_MS + 500));
  }
  /* Its Claudes, one at a time (main hibernates one at a time anyway), as the owner's own hibernate (byHand): only a busy
     one is refused, and the next pass (app.js's check, every 30 s) tries it again. */
  async function sleepEntry(entry) {
    for (const { ws, w } of windowsIn(entry.ws)) {
      if (!TRASH.includes(entry) || holds.has(entry.ws.id)) return;
      if (H.sleepable(w)) await H.hibernate(ws, w);
    }
  }
  /* app.js's hibernate check: the Claudes of every entry past its undo time that are still awake. */
  async function sleepPass() {
    if (!H || H.SOLO) return;
    for (const entry of TRASH.slice()) if (!holds.has(entry.ws.id)) await sleepEntry(entry);
  }

  /* Back exactly where it was in the tree (its parent and its place among the siblings), shown when the owner asked for
     it from the trash, or by undo when it was on screen at the delete. Its pop-outs open again where they were. */
  async function restore(id, opts = {}) {
    const entry = entryOf(id);
    if (!H || H.SOLO || busy || !entry) return false;
    busy = true;
    try {
      clearTimeout(holds.get(id));
      holds.delete(id);
      await H.settle(entry.ws);
      if (entry.killed && entry.killed.length) await H.restoreKilled(entry);
      if (!TRASH.includes(entry)) return false;
      const home = homeOf(tops(), TRASH, entry);
      const undo = (H.ui.workspaceUndos || []).find((u) => u.trash === id);
      const show = opts.undo ? !!(undo ? undo.shown : true) : opts.show !== false;
      TRASH.splice(TRASH.indexOf(entry), 1);
      dropUndo(id);
      H.put(entry.ws, home, show);
      await H.flush();
      if (entry.popouts && entry.popouts.length) await H.reopenPopouts(entry.ws, entry.popouts).catch((err) => console.error(`could not open the pop-outs of ${entry.ws.name} again`, err));
      changed();
      return true;
    } catch (err) {
      console.error(`could not restore ${entry.ws.name}`, err);
      changed();
      return false;
    } finally {
      busy = false;
    }
  }
  /* ⌘Z: the last delete in this window, while the workspaces are as that delete left them. */
  function undoPointer() {
    const list = H && Array.isArray(H.ui.workspaceUndos) ? H.ui.workspaceUndos : [];
    return list[list.length - 1] || null;
  }
  function undoReady() {
    const u = undoPointer();
    if (!u || busy || !entryOf(u.trash)) return false;
    return JSON.stringify(H.ids()) === JSON.stringify(u.afterIds || []) && (H.current() ? H.current().id : null) === (u.afterCurrentId || null);
  }
  const undo = () => (undoReady() ? restore(undoPointer().trash, { undo: true }) : Promise.resolve(false));

  /* The one question before anything goes for good, in the look of app.js's workspace question (.wsclose). null: cancel;
     else the ids of the VM terminals to shut down (unticked, the default, leaves them running there). */
  let asking = null;
  function ask({ entries, wins, terms, what }) {
    if (asking) asking.finish(null);
    return new Promise((done) => {
      const vm = terms.filter(({ w }) => w.host), here = terms.filter(({ w }) => !w.host && runs(w)).length;
      const box = document.createElement('form');
      box.className = 'wsclose tz-ask';
      const title = what === 'all' ? 'empty the trash?' : `delete ${entries[0].ws.name} for good?`;
      const gone = what === 'all' ? `${plural(entries.length, 'workspace')} and their ${plural(wins.length, 'window')}` : `its ${plural(wins.length, 'window')}`;
      box.innerHTML = `<div class="wc-title">${esc(title)}</div><div class="wc-detail">${esc(gone)} go for good, with their notes.` +
        `${here ? ` ${esc(plural(here, 'terminal'))} running on this mac end; their conversations stay findable with ⌘K.` : ''}</div>` +
        (vm.length ? '<div class="wc-detail">on the VM:</div>' + vm.map(({ w }) => `<label class="wc-row"><input type="checkbox" data-kill="${esc(w.id)}"><span>${esc(H.title(w))}</span><small>leave running</small></label>`).join('') : '') +
        `<div class="wc-actions"><button type="button" data-cancel>cancel</button><button type="submit" data-go>${what === 'all' ? 'empty trash' : 'delete for good'}</button></div>`;
      const finish = (answer) => {
        if (asking !== state) return;
        asking = null;
        box.remove();
        document.removeEventListener('keydown', onKey, true);
        done(answer);
      };
      const state = { finish };
      const onKey = (e) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); finish(null); } };
      box.addEventListener('change', (e) => {
        const input = e.target.closest('[data-kill]');
        if (input) input.closest('label').querySelector('small').textContent = input.checked ? 'shut down' : 'leave running';
      });
      box.addEventListener('click', (e) => { if (e.target.closest('[data-cancel]')) { e.preventDefault(); finish(null); } });
      box.addEventListener('submit', (e) => {
        e.preventDefault();
        finish(new Set([...box.querySelectorAll('[data-kill]:checked')].map((x) => x.dataset.kill)));
      });
      asking = state;
      document.addEventListener('keydown', onKey, true);
      document.body.appendChild(box);
      box.querySelector('[data-cancel]').focus({ preventScroll: true });
    });
  }
  /* Empty the trash, or delete one entry for good: one question first (owner: VM work never stops without his answer,
     MAC_NOTES 46 D3). Its local terminals end (a hibernated one's record goes); on the VM each ends only if ticked. */
  async function purge(entries, what) {
    if (!H || H.SOLO || busy || !entries.length) return false;
    const wins = entries.flatMap((e) => windowsIn(e.ws));
    const terms = wins.filter(({ w }) => isTerm(w));
    try { live = new Set(await H.live()); } catch (err) { console.error('could not read which terminals run', err); }
    const answer = await ask({ entries, wins, terms, what });
    if (!answer || entries.some((e) => !TRASH.includes(e))) return false;
    if (!answer) return false;
    busy = true;
    const failed = [];
    try {
      for (const e of entries) { clearTimeout(holds.get(e.ws.id)); holds.delete(e.ws.id); }
      await Promise.all(entries.map((e) => H.settle(e.ws)));
      for (const { w } of terms) {
        if (w.host && !answer.has(w.id)) continue;
        try {
          await H.end(w);
        } catch (err) {
          failed.push({ w, err });
        }
      }
      const kept = new Set(failed.map(({ w }) => w));
      const gone = entries.filter((e) => !windowsIn(e.ws).some(({ w }) => kept.has(w)));
      TRASH = TRASH.filter((e) => !gone.includes(e));
      gone.forEach((e) => dropUndo(e.ws.id));
      for (const { w } of terms) if (w.hibernated && !kept.has(w)) H.forget(w);
      await H.flush();
      if (failed.length) H.toast(`could not end ${H.title(failed[0].w)}: ${(failed[0].err && failed[0].err.message) || 'no reason given'}`, 6000);
      return !failed.length;
    } finally {
      busy = false;
      changed();
    }
  }
  const empty = () => purge(TRASH.slice(), 'all');
  const purgeOne = (id) => { const e = entryOf(id); return e ? purge([e], 'one') : Promise.resolve(false); };

  /* Archive: out of the sidebar's list and the gestures, in its place in the tree, untouched: its windows stay built,
     its sessions and agents run on, and the hibernate check treats it as any workspace not on screen. Its pop-outs
     close and open again when it comes back. */
  async function archive(ws) {
    if (!H || H.SOLO || busy || !ws || !H.alive(ws) || ws.archived || !listed(ws) || !canLeave(ws)) return false;
    busy = true;
    try {
      const popouts = await H.closePopouts(ws);
      if (!H.alive(ws) || !canLeave(ws)) { if (popouts.length) await H.reopenPopouts(ws, popouts); return false; }
      stepAway(ws);
      ws.archived = true;
      ws.archivedAt = Date.now();
      if (popouts.length) ws.archivedPopouts = popouts;
      H.changed(ws);
      changed();
      return true;
    } finally {
      busy = false;
    }
  }
  /* Back in the list where it always was; shown when asked (a click on it in the archive, or going to it any other way). */
  async function unarchive(ws, opts = {}) {
    if (!H || H.SOLO || !ws || !ws.archived || !H.alive(ws)) return false;
    const popouts = Array.isArray(ws.archivedPopouts) ? ws.archivedPopouts : [];
    delete ws.archived;
    delete ws.archivedAt;
    delete ws.archivedPopouts;
    H.changed(ws);
    if (opts.show) H.show(ws);
    changed();
    if (popouts.length) await H.reopenPopouts(ws, popouts).catch((err) => console.error(`could not open the pop-outs of ${ws.name} again`, err));
    return true;
  }
  const archivedList = () => (H ? nodes(tops()).filter((ws) => ws.archived) : []);

  /* ---------- the sidebar's footer: two rows, trash and archive, each opening upward into its list ---------- */
  function when(at) {
    const s = (Date.now() - at) / 1000;
    if (!at || s < 0) return '';
    if (s < 60) return 'now';
    if (s < 3600) return `${Math.round(s / 60)}m`;
    if (s < 86400) return `${Math.round(s / 3600)}h`;
    if (s < 7 * 86400) return `${Math.round(s / 86400)}d`;
    return new Date(at).toLocaleString('en-US', { month: 'short', day: 'numeric' });
  }
  const fullWhen = (at) => (at ? new Date(at).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '');
  const plural = (n, one) => `${n} ${one}${n === 1 ? '' : 's'}`;
  /* The terminals that run now: local ones with a tmux session (read every 3 s while a list is open), and VM ones, which
     run on there until the owner shuts them down. */
  let live = new Set(), liveTimer = 0;
  const sessionOf = (id) => String(id == null ? '' : id).replace(/[^A-Za-z0-9_-]/g, '');
  const runs = (w) => isTerm(w) && (w.host ? !w.hibernated : live.has(sessionOf(w.id)));
  function readLive() {
    H.live().then((ids) => {
      const next = new Set(ids);
      if ([...next].join('\n') === [...live].join('\n')) return;
      live = next;
      render();
    }, (err) => console.error('could not read which terminals run', err));
  }
  function watchLive(open) {
    if (open && !liveTimer) { readLive(); liveTimer = setInterval(readLive, 3000); }
    else if (!open && liveTimer) { clearInterval(liveTimer); liveTimer = 0; }
  }
  /* What it holds, in a few words: windows, workspaces inside, what still runs, where it was when not at the top. */
  function holdsText(ws, parentName) {
    const wins = windowsIn(ws), inside = nodes(kids(ws)).length;
    const running = wins.filter(({ w }) => runs(w)).length;
    return [plural(wins.length, 'window'), inside ? `${inside} inside` : '', running ? `${running} running` : '', parentName ? `in ${parentName}` : '']
      .filter(Boolean).join(' · ');
  }
  const nameOf = (id) => { const n = id ? nodes(tops()).find((x) => x.id === id) || nodes(TRASH.map((e) => e.ws)).find((x) => x.id === id) : null; return n ? n.name : ''; };
  const swatch = (ws) => `<span class="tz-sw" style="background:${esc(ws.bg || '#26262a')}"></span>`;
  function trashRow(e) {
    return `<div class="tr tz-row" data-trash="${esc(e.ws.id)}" title="deleted ${esc(fullWhen(e.at))}">${swatch(e.ws)}` +
      `<span class="l">${esc(e.ws.name)}<span class="p">${esc(holdsText(e.ws, nameOf(e.parentId)))}</span></span>` +
      `<span class="m">${esc(when(e.at))}</span><span class="x" data-restore="${esc(e.ws.id)}" title="restore it">↩</span>` +
      `<span class="x" data-purge="${esc(e.ws.id)}" title="delete it for good">×</span></div>`;
  }
  function archiveRow(ws) {
    const p = parentOf(ws);
    return `<div class="tr tz-row" data-archived="${esc(ws.id)}" title="archived ${esc(fullWhen(ws.archivedAt))}">${swatch(ws)}` +
      `<span class="l">${esc(ws.name)}<span class="p">${esc(holdsText(ws, p ? p.name : ''))}</span></span>` +
      `<span class="m">${esc(when(ws.archivedAt))}</span><span class="x" data-unarchive="${esc(ws.id)}" title="back to the list">↩</span>` +
      `<span class="x" data-delete="${esc(ws.id)}" title="delete it">×</span></div>`;
  }
  function html() {
    if (!H || H.SOLO) return '';
    const ui = H.ui, list = TRASH.slice().reverse(), arch = archivedList();
    const head = (k, label, n, open) => `<div class="tz-head${open ? ' open' : ''}${n ? '' : ' none'}" data-tz="${k}"><span class="g">${open ? '▾' : '▸'}</span><span class="l">${label}</span><span class="m">${n || ''}</span></div>`;
    const trashOpen = !!ui.trashOpen, archOpen = !!ui.archiveOpen;
    const trashList = trashOpen ? `<div class="tz-list" data-list="trash">${list.length ? list.map(trashRow).join('') + '<div class="tz-act" data-empty="1">empty trash</div>' : '<div class="empty">nothing in the trash</div>'}</div>` : '';
    const archList = archOpen ? `<div class="tz-list" data-list="archive">${arch.length ? arch.map(archiveRow).join('') : '<div class="empty">nothing archived</div>'}</div>` : '';
    return trashList + head('trash', 'trash', list.length, trashOpen) + archList + head('archive', 'archive', arch.length, archOpen);
  }
  function render() {
    watchLive(!!H && !H.SOLO && mounts.size > 0 && !!(H.ui.trashOpen || H.ui.archiveOpen));
    const out = html();
    for (const el of mounts) {
      if (!el.isConnected) { mounts.delete(el); continue; }
      if (drawn.get(el) === out) continue;
      el.innerHTML = out;
      drawn.set(el, out);
      el.classList.toggle('tz-on', !!out);
    }
  }
  function onClick(e) {
    const el = e.currentTarget, t = e.target;
    const head = t.closest('[data-tz]');
    if (head) {
      const key = head.dataset.tz === 'trash' ? 'trashOpen' : 'archiveOpen';
      H.ui[key] = !H.ui[key];
      H.save();
      render();
      if (H.ui[key]) { const list = el.querySelector(`[data-list="${head.dataset.tz}"]`); if (list) list.scrollIntoView({ block: 'nearest' }); }
      return;
    }
    const x = t.closest('[data-restore], [data-purge], [data-unarchive], [data-delete], [data-empty]');
    if (x) {
      e.stopPropagation();
      if (x.dataset.restore) restore(x.dataset.restore, { show: false });
      else if (x.dataset.purge) purgeOne(x.dataset.purge);
      else if (x.dataset.unarchive) { const ws = H.byId(x.dataset.unarchive); if (ws) unarchive(ws); }
      else if (x.dataset.delete) { const ws = H.byId(x.dataset.delete); if (ws) remove(ws); }
      else empty();
      return;
    }
    const row = t.closest('.tz-row');
    if (!row) return;
    if (row.dataset.trash) restore(row.dataset.trash, { show: true });
    else { const ws = H.byId(row.dataset.archived); if (ws) unarchive(ws, { show: true }); }
  }
  /* Once per element: the sidebar mounts its footer at #sbtrash, and app.js may as well. */
  function mount(el) {
    if (!el || mounts.has(el)) return;
    mounts.add(el);
    el.addEventListener('click', onClick);
    render();
  }

  /* app.js: hooks (see sidebarHooks for the style), then the saved trash. The main window owns the trash; a pop-out keeps
     what it loaded and sends it back unchanged (the store keeps the main window's anyway). */
  function init(hooks, saved) {
    H = hooks;
    TRASH = clean(saved);
    loaded = true;
    render();
  }
  function load(list) {
    if (!loaded || (H && !H.SOLO)) return;
    TRASH = clean(list);
    render();
  }
  /* A window in the trash (by id), so its hibernation record is kept: { entry, ws, w } or null. */
  function holding(id) {
    for (const entry of TRASH) for (const x of windowsIn(entry.ws)) if (x.w.id === id) return { entry, ws: x.ws, w: x.w };
    return null;
  }

  window.FlowTrash = {
    ...model,
    init, load, mount, render,
    doc: () => TRASH,
    list: () => TRASH.slice(),
    archived: archivedList,
    listed, remove, restore, undo, undoReady, undoAt: () => undoAt,
    empty, purge: purgeOne, archive, unarchive, holding, sleepPass,
    busy: () => busy,
  };
})();
