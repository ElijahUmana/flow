/* FlowTeams: Claude Code agent teams (BRIEF 3.0, Teams). app.js mounts it once with hooks into its model.
   A lead that runs inside Flow's tmux starts each teammate as a pane of its own window. Flow moves every teammate to a
   window of its own beside the team, in the team's space ("agent of the teams are ACTUALLY a different terminal
   winbdow being spawned up", cli-code-manager-live.md:75), and keeps the teammate's session id. After a Mac restart
   that window resumes the teammate's own conversation; the team link cannot come back (Claude Code 2.1.296 gives a
   resumed lead a new team), and the window says so. A terminal dropped on a team keeps its own window and record and
   sits beside the team, grouped with it, without becoming a teammate.
   This is Flow's one pane poller: only windows on screen are polled, so no tmux call and no ssh runs for a team
   nobody is looking at (BRIEF 3.0: the Mac stays light). term.js takes the lists through setPanes. */
(() => {
  'use strict';

  const POLL_MS = 1500;
  const SETTLE_MS = 3000;
  const SETTLE_TRIES = 10;

  let A = null;
  let locate, save, toast, addWindow, removeWindow, apply, sizeCanvas, focusWin, bringFront, besideSpot, toSpace, bottom;
  let geo, elOf, termTitle, splitTitle, renderTitle, onTermTitle, scheduleSidebar, renderSidebar, remoteOpts, newId;
  let tilde, setDragging, edgePan, keepSpaceOrigin, rectHas, WIN, viewport;

  const PANES = new Map();     // window id -> its last flow.term.panes() list
  const paneErr = new Set();   // window ids whose last poll failed (logged once)
  const busy = new Set();      // polls and lookups in flight
  const locking = new Set();   // workspace ids accepting no new pane moves while existing ones settle
  const closing = new Set();   // workspace ids whose final close snapshot is coupled to shutdown
  const mutations = new Map(); // workspace id -> pane moves already in flight when closing began
  const notMate = new Map();   // `${team id} ${pane id}` -> the pane's command when it was not a teammate
  const slow = new Map();      // lookup key -> how many times in a row pty.js's ps timed out for it
  let warnedMate = false;
  /* On a loaded machine ps can take longer than pty.js waits for it: that lookup runs again (the next pane poll, the next
     settle), so it is no error. One that has timed out SLOW_TRIES times in a row is reported, once. */
  const SLOW_TRIES = 20;
  function failed(key, err, what) {
    if (!/timed out$/.test(String((err && err.message) || err))) {
      slow.delete(key);
      console.error(what, err);
      return;
    }
    const n = (slow.get(key) || 0) + 1;
    slow.set(key, n);
    if (n === SLOW_TRIES) console.error(`${what}: ps timed out ${n} times in a row`, err);
  }

  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const leadPane = (list) => list.reduce((a, b) => (b.index < a.index ? b : a));
  const isClosing = (ws) => !!(ws && closing.has(ws.id));
  const isBlocked = (ws) => !!(ws && (locking.has(ws.id) || closing.has(ws.id)));
  function trackMutation(ws, promise) {
    if (!ws) return promise;
    if (!mutations.has(ws.id)) mutations.set(ws.id, new Set());
    const set = mutations.get(ws.id);
    set.add(promise);
    promise.finally(() => {
      set.delete(promise);
      if (!set.size) mutations.delete(ws.id);
    }).catch(() => {});
    return promise;
  }

  function paneName(p) {
    return splitTitle(p.title || '').text || p.command || `pane ${p.index}`;
  }
  /* Panes still inside a team window, for the sidebar (a lead's own window, or teammates not moved out yet). */
  function members(w) {
    const list = PANES.get(w.id) || [];
    return list.length < 2 ? [] : list;
  }
  /* Where a new agent of this workspace runs: this Mac, or the VM when the workspace menu set ws.host (BRIEF 3.0). A VM
     folder is kept as typed ('~' when unset), so the VM expands it. */
  const runsOn = (ws) => (ws.host
    ? { host: ws.host, where: 'on the VM', cwd: ws.hostFolder || '~' }
    : { where: 'this Mac', cwd: ws.folder });
  /* The workspace menu's folder and "runs on" rows (ux's FlowWsMenu). The VM is the owner's ssh host claude-agents,
     the host of the first-run VM windows. A VM folder is typed, since the Mac's picker cannot browse the VM; '' unsets
     it (the VM home). Changing where a workspace runs moves nothing that is already running. */
  const VM_HOST = 'claude-agents';
  function runsOnMenu(ws, pickFolder) {
    return {
      folder: ws.host ? ws.hostFolder || '~' : ws.folder,
      ...(ws.host
        ? { onFolderText: (text) => { if (text) ws.hostFolder = text; else delete ws.hostFolder; renderSidebar(); save(); } }
        : { onFolder: pickFolder }),
      runsOn: ws.host ? 'vm' : 'mac',
      onRunsOn: (where) => {
        if (where === 'vm') ws.host = VM_HOST;
        else delete ws.host;
        renderSidebar();
        save();
      },
    };
  }
  /* The few words a teammate window shows once its link to the lead is gone. */
  const label = (w) => (w.mate && w.mate.unlinked ? 'team link ended' : '');

  /* ---------- the one poller: windows on screen only ---------- */
  function onScreen(w) {
    const r = WIN.get(w.id);
    if (!r || !r.term || !r.vis || document.hidden || r.el.style.display === 'none') return false;
    const a = r.el.getBoundingClientRect(), b = viewport.getBoundingClientRect();
    return a.right > b.left && a.left < b.right && a.bottom > b.top && a.top < b.bottom;
  }
  function poll() {
    const ws = A.WS[A.cur];
    if (!ws || isBlocked(ws)) return;
    ws.windows.forEach((w) => {
      if (!onScreen(w)) return;
      if (w.type === 'team' || w.attach || w.pollTitle) pollPanes(w.id);
      if (w.mate && !w.sessionId) findSession(w);
    });
  }
  function pollPanes(id) {
    if (busy.has(id)) return;
    const L = locate(id);
    if (!L || isBlocked(L.ws)) return;
    busy.add(id);
    window.flow.term.panes(id, remoteOpts(L.w)).then((got) => {
      const list = Array.isArray(got) ? got : [];
      const sig = (l) => JSON.stringify(l.map((p) => [p.paneId, p.index, p.title, p.command]));
      const was = PANES.get(id) || [];
      PANES.set(id, list);
      paneErr.delete(id);
      const r = WIN.get(id);
      if (r && r.term && r.term.setPanes) r.term.setPanes(list);
      if (sig(was) !== sig(list)) scheduleSidebar();
      const T = locate(id);
      if (!T || isClosing(T.ws) || !list.length) return;
      if (T.w.type === 'team') adopt(T.ws, T.w, list);
      /* A window on the VM's own tmux server (an attach window, or a pane taken out of one) gets no titles from it: a
         team takes its lead's pane title, any other window its active pane's. Sessions Flow makes on the VM run on
