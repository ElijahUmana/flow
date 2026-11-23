/* FlowNav: moving around a workspace and laying windows out in it (BRIEF 3.0, nav). app.js mounts it once with hooks
   into its model, where workspaces form a tree (src/tree.js) and every workspace, at any depth, has a board of its own
   with its own pan and zoom (ws.pan, ws.panY, ws.zoom). Pans are % of the view at zoom 1 (pan of its width, panY of its
   height), the unit of window positions, so a board shows the same part of itself in a window of any size.
   Drag the empty desktop to pan; let go while moving and it glides on and slows to a stop. The trackpad, the owner's
   finger map (MAC_NOTES 64): two fingers are the window's under them; three fingers move around the board, steadied,
   and never leave it; four fingers sideways switch between the top-level workspaces, and with Shift step through the
   tree of the one on screen (the workspace, then the ones inside it, depth first); a three-finger pinch zooms the board
   around the fingers; a two-finger pinch zooms only the window under them (its page, note or terminal). */
(() => {
  'use strict';

  /* src/guest-preload.js repeats GAP_MS and DECIDE_PX to thin out a page's wheel events: change them together. */
  const GAP_MS = 220;        // a wheel gesture ends after this long without an event, by event time
  const DECIDE_PX = 4;       // travel that decides a gesture's axis
  const FLICK = 1;           // px/ms on screen: a swipe let go this fast, not pulled back, goes on to the next workspace
  const SWIPE_END_MS = 140;  // a swipe with no step for this long (plus how late its steps have come) has been let go
  const SWIPE_RUB = 90;      // px: the most a swipe pulls the first or last workspace
  const DYING_MS = 40;       // a flick slowing to nothing this long without coming back was let go
  const AXIS = 2.5;          // a two-finger pan this much more along one axis than the other keeps to that axis
  const WS_FINGERS = 4;      // fingers that switch workspaces (or, with Shift, step through the tree of one)
  const STEP = 0.05;         // of the view's width, four fingers travel sideways one way to switch: a short swipe
  const FLING_DECAY_SLOW = 0.995, FLING_DECAY_FAST = 0.988;
  const FLING_MAX = 6;
  const FLING_END = 0.05;
  const VEL_MS = 50;
  const VEL_MIN_MS = 8;
  const STILL_MS = 80;       // a release this long after the last changed sample stays exactly placed; no glide
  const ZMAX = 2.5;
  const FAR = 0.05;          // the furthest out, on every workspace
  const SNAP = Math.log(1.06); // a pinch that ends this close to 100%, either way, settles at 100%
  const PINCH_GAIN = 1.5;    // a three-finger pinch zooms the space this much more than the fingers spread
  const PINCH_HOLD_MS = 50;  // three fingers down this long before a pinch begins make it the workspace's
  const TITLED = 0.4;        // further out (its own bar under 12 px on screen), each window's title bar and resize corner
                             // are drawn at their 100% size; above it a window's own bar covers none of its rows
  const TOP = 1.8, SIDE = 1.2, BOTTOM_PX = 12;
  const BAR_TOP = 6.6;       // the top margin while a top bar lay over the board (until Dec 18); boards keep it
  const EDGE_PX = 40;        // a dragged window this close to a side of the view pans its space
  const EDGE_HIT = 24;       // px of bare desktop along each edge of the view where a double-click makes a view of room,
                             // the outermost px included, as for the dock and the overview
  const ADD = 100;           // % a double-click at a side adds: one view at actual size, at any zoom
  const ATTACH = 2.5;        // windows this close (% of the view) sit against each other and make way together
  const GAP_X = 1.2, GAP_Y = 1.8; // the gaps windows keep beside and under each other, in %
  const DBL_MS = 500;        // a second press this soon after a click on the desktop, in the same place, is a double-click
  const MIN_W = 300, MIN_H = 160; // px at actual size: the smallest window still of use (as splitRect in app.js)
  const NUDGE = 0.15;         // of its own size each way: how far a window made at a point may move from it before others make way
  const PAGE_W = 240;        // px: a page split side by side may be this narrow (lead, Nov 2 13:2x); it shows its narrow layout

  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  /* A space's view as kept on whatever holds it (the workspace for the space on screen). */
  const viewOf = (o) => ({ pan: (o && o.pan) || 0, panY: (o && o.panY) || 0, zoom: (o && o.zoom) || 1 });

  /* Can something between the target and the desktop scroll sideways in this direction? */
  function scrollsX(target, dir, stop) {
    for (let el = target; el && el !== stop && el.nodeType === 1; el = el.parentElement) {
      if (el.scrollWidth <= el.clientWidth + 1) continue;
      const field = el.tagName === 'INPUT' || el.tagName === 'TEXTAREA';
      if (!field && !/^(auto|scroll|overlay)$/.test(getComputedStyle(el).overflowX)) continue;
      if (dir > 0 ? el.scrollLeft + el.clientWidth < el.scrollWidth - 1 : el.scrollLeft > 0) return true;
    }
    return false;
  }

  /* A press that follows its pointer until the press ends, however it ends. move(ev) for each move with the primary
     button down. up(ev) once it is let go: its pointerup heard anywhere, or the first move or capture loss that shows the
     button up, a release that never reached this window (let go outside it, or taken by the system; Chromium then drops
     the capture before the move). cancel(ev) on pointercancel, a capture lost with the button still down, the window
     losing focus to another app or being hidden. A pointerdown a script dispatched has no hand behind it to let go, so
     it starts nothing (null). Returns stop(), which ends it calling neither. */
  function follow(e, el, move, up, cancel) {
    if (!e.isTrusted) return null;
    const id = e.pointerId;
    let over = false;
    const off = () => {
      over = true;
      window.removeEventListener('pointermove', moved, true);
      window.removeEventListener('pointerup', ended, true);
      window.removeEventListener('pointercancel', ended, true);
      el.removeEventListener('lostpointercapture', ended);
      window.removeEventListener('blur', ended);
      document.removeEventListener('visibilitychange', ended);
      if (el.hasPointerCapture(id)) el.releasePointerCapture(id);
    };
    const moved = (ev) => {
      if (ev.pointerId !== id) return;
      if (ev.buttons & 1) { move(ev); return; }
      off();
      up(ev);
    };
    const ended = (ev) => {
      if (over || (ev.type === 'visibilitychange' ? document.visibilityState !== 'hidden' : ev.pointerId !== undefined && ev.pointerId !== id)) return;
      // the keys went into a page's webview in this window (a page window taking them as it is pressed or once it has
      // loaded): Flow still has them and the pointer, so the press goes on
      if (ev.type === 'blur' && document.hasFocus()) return;
      off();
      (ev.type === 'pointerup' || (ev.type === 'lostpointercapture' && !(ev.buttons & 1)) ? up : cancel)(ev);
    };
    el.setPointerCapture(id);
    window.addEventListener('pointermove', moved, true);
    window.addEventListener('pointerup', ended, true);
    window.addEventListener('pointercancel', ended, true);
    el.addEventListener('lostpointercapture', ended);
    window.addEventListener('blur', ended);
    document.addEventListener('visibilitychange', ended);
    return off;
  }

  function mount(h) {
    const vp = h.viewport;
    let fling = null, gest = null, pinchTimer = 0, edgeLoop = null, grab = null, pinching = null;
    const size = () => h.size();
    /* Screen px at the view's right that the pinned agent panel covers (src/shell/right.js, 'shell:right'). It sits over
       the board, so no window changes size (PRINCIPLES.md A0.1); what is in view, framing, panning and room stop at it. */
    let insetR = 0;
    window.addEventListener('shell:right', (e) => {
      const d = e.detail || {}, next = d.pinned && d.width > 0 ? d.width : 0;
      if (next === insetR) return;
      insetR = next;
      edges();
    });
    /* Screen px of the board past the window's right edge while the left sidebar is pinned (src/shell.js, 'shell:left'):
       the board slides right by the sidebar's width instead of narrowing, so no window changes size (PRINCIPLES.md
       A0.1); what is in view, framing, panning and room stop at the window's edge. */
    const L = window.FlowShell && window.FlowShell.left;
    let insetL = L && L.mounted && L.isPinned() ? L.width() : 0;
    window.addEventListener('shell:left', (e) => {
      const d = e.detail || {}, next = d.pinned && d.width > 0 ? d.width : 0;
      if (next === insetL) return;
      insetL = next;
      edges();
    });
    const seenW = (vw) => Math.max(1, vw - insetR - insetL);

    /* ---------- views ---------- */
    /* Kept in % of the view, worked with in px at zoom 1 of this window. */
    const toPx = (p, d) => ((p || 0) / 100) * d, toPct = (x, d) => (x / d) * 100;
    const view = (ws) => { const { vw, vh } = size(); return { x: toPx(ws.pan, vw), y: toPx(ws.panY, vh), z: ws.zoom || 1 }; };
    /* Pans saved before they were kept in % were CSS px at zoom 1 of the window that saved them: converted once, with
       this window's size, and marked (show marks a workspace made since). recover counts them, so the main window saves
       them at its start. Those builds never took a pop-out's view back when it closed, so its popView is marked old:
       takeBack drops it, and a pop-out still open opens at it as before. */
    function toPercent(ws) {
      if (ws.panUnit === '%') return false;
      const { vw, vh } = size();
      const conv = (o, kx, ky) => { if (!o) return; if (o[kx]) o[kx] = toPct(o[kx], vw); if (o[ky]) o[ky] = toPct(o[ky], vh); };
      conv(ws, 'pan', 'panY');
      if (ws.popView) { conv(ws.popView, 'pan', 'panY'); ws.popView.old = true; }
      ws.panUnit = '%';
      return true;
    }
    const converted = h.workspaces().filter(toPercent).length;

    /* ---------- geometry of the board on screen ---------- */
    /* The left start of what is on a board, in %; 0 when it is empty. */
    function contentStart(ws, except) {
      const windows = ws.windows.filter((w) => w !== except);
      return windows.length ? Math.min(...windows.map((w) => h.geo(w).x)) : 0;
    }
    /* The right end of what is on a board, in %. */
    function contentEnd(ws, except) {
      return Math.max(0, ...ws.windows.filter((w) => w !== except).map((w) => { const g = h.geo(w); return g.x + g.w; }));
    }
    /* Room added by a double-click at a side of a board (owner, 21:50 and 22:50) is kept on its workspace: roomRight,
       where it ends at the right, and roomLeft, how much was added before the first window, both in %. */
    /* The right end of a board in %: its windows, at least one view, and room added at its right. */
    const spaceEnd = (ws) => Math.max(100, contentEnd(ws) + SIDE, ws.roomRight || 0);
    const here = (ws) => ws.windows;
    /* The bottom of a board in %: one view, or lower where a window reaches below it (room opened under a window, or a
       window carried down past the bottom). */
    function spaceBottom(ws) {
      return Math.max(100, ...here(ws).map((w) => { const g = h.geo(w); return g.y + g.h + 100 - bottom(); }));
    }
    /* Zooming out goes on to FAR on every workspace (owner, Nov 1 22:28: "zoom progressive out the more i do"). */
    const zmin = () => FAR;
    /* quick: only the canvas moves (a drag's or a glide's frame); what depends on where the view is, the bars and the
       glows, follows when it stops (settle). */
    function show(ws, animate, quick, pinch) {
      const c = h.canvas(ws);
      if (!c) return;
      ws.panUnit = '%';
      const v = view(ws);
      c.style.transformOrigin = '0 0';
      c.classList.toggle('anim', !!animate);
      c.style.transform = `translate(${-v.x * v.z}px, ${-v.y * v.z}px) scale(${v.z})`;
      if (quick) return;
      // what a window part sized in screen px needs (app.css: the resize band, calc(4px * var(--zi, 1)); and the clip
      // margin that lets its outer half take the pointer, which takes no calc(), so a plain length, 10 px on screen out to
      // the far zooms: backlog, batch 9). Both only size what the pointer can take, and every window's style is computed
      // again when they change (2 to 12 ms on the owner's board, Nov 25), so a pinch sets them once it ends.
      if (!pinch) {
        c.style.setProperty('--zi', String(1 / v.z));
        c.style.setProperty('--ocm', 10 / Math.min(1, v.z) + 'px');
      }
      titles(ws, c, v);
      if (ws === h.current()) edges();
    }
    /* Far out a window's own title bar, lights and resize corner would be too small to read or use, so below TITLED each
       window in the space on screen draws them at their 100% size: the bar counter-scaled over its top edge, as wide as
       the window and never taller than it (so it never covers another window); the resize grips keep their size on
       screen by themselves (app.css, --zi). One bar
       per window, the window's own: moving, closing, filing and resizing work with the same hands at any zoom (owner,
       Nov 2 14:03; lead's design 14:1x). A note's bar, empty at 100%, holds its title. A window made or resized, or a
       title changed, while far out shows so within a second. */
    const barSets = new Map();   // ws.id -> { c, on, timer }
    let barH = 0;                // a title bar's height, read once (reading it lays the board out)
    function titles(ws, c, v) {
      const on = v.z < TITLED && !wsAway(ws);
      let t = barSets.get(ws.id);
      if (!on && !t) return;
      if (!t || t.c !== c) {
        t = { c, on: false, timer: 0 };
        barSets.set(ws.id, t);
      }
      t.on = on;
      if (!on) { clearInterval(t.timer); t.timer = 0; fillBars(ws, c, 1); return; }
      fillBars(ws, c, v.z);
      if (!t.timer) t.timer = setInterval(() => { if (h.canvas(ws) === c && t.on) fillBars(ws, c, view(ws).z); else { clearInterval(t.timer); t.timer = 0; } }, 1000);
    }
    function fillBars(ws, c, z) {
      const want = new Map(here(ws).map((w) => [w.id, w])), { vh } = size();
      if (!barH) { const tb0 = c.querySelector(':scope > .win > .tb'); barH = (tb0 && tb0.offsetHeight) || 0; }
      const bar = barH || 30;
      [...c.children].filter((win) => win.classList.contains('win')).forEach((win) => {
        const w = win.style.display !== 'none' && want.get(win.dataset.id), tb = win.querySelector(':scope > .tb');
        const k = w && z < TITLED ? Math.max(1, Math.min(1 / z, ((h.geo(w).h / 100) * vh) / bar)) : 1;
        if (tb) Object.assign(tb.style, k > 1 ? { position: 'relative', zIndex: '6', transformOrigin: '0 0', transform: `scale(${k})`, width: `${100 / k}%` } : { position: '', zIndex: '', transformOrigin: '', transform: '', width: '' });
        // a note's bar has an empty title (its title heads its body, too small to read far out): far out it holds it, and a
        // click on it types into the note's own title, which the bar then covers
        const t = win.classList.contains('note') && tb && tb.querySelector(':scope > .title');
        if (t) {
          const text = k > 1 && typeof h.title === 'function' ? String(h.title(ws, w) || '') : '';
          if (t.textContent !== text) t.textContent = text;
          // on the bar itself: app.js holds the pointer there while it is pressed, so a click lands on the bar, not on its title
          if (!tb.dataset.far) {
            tb.dataset.far = '1';
            tb.addEventListener('click', (e) => {
              const tt = tb.querySelector(':scope > .title'), r = tt && tt.getBoundingClientRect();
              const ed = /scale/.test(tb.style.transform) && r && e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom && win.querySelector('.ned[data-key^="title:"]');
              if (!ed) return;
              ed.focus();
              const sel = window.getSelection();
              sel.selectAllChildren(ed);
              sel.collapseToEnd();
            });
          }
        }
      });
    }
    /* The board has no edges: a view goes wherever it is put, at any zoom (owner, Nov 2 14:08: "drag within workspaces
       is so clipped"). */
    function setView(ws, v, animate, quick) {
      ws.zoom = clamp(v.z || 1, zmin(ws), ZMAX);
      const { vw, vh } = size();
      ws.pan = toPct(v.x || 0, vw);
      ws.panY = toPct(v.y || 0, vh);
      show(ws, animate, quick);
    }
    const setPan = (ws, x, animate) => setView(ws, { ...view(ws), x }, animate);
    /* The canvas is as wide as what is in the space, and never narrower than the view's right end. */
    function sizeCanvas(ws) {
      const c = h.canvas(ws);
      if (!c) return;
      const { vw } = size(), v = view(ws);
      c.style.width = Math.max((spaceEnd(ws) / 100) * vw, v.x + vw / v.z) + 'px';
      setView(ws, v, false);
    }
    /* The glow along the bottom, like the side ones in index.html: more of the space lies below. */
    let glowB = null;
    function edgeB() {
      if (glowB && glowB.isConnected) return glowB;
      glowB = document.createElement('div');
      glowB.className = 'edge';
      glowB.style.cssText = 'top:auto;left:0;right:0;bottom:0;width:auto;height:34px;background:linear-gradient(180deg,transparent,rgba(255,255,255,.075))';
      h.edgeR.parentElement.appendChild(glowB);
      return glowB;
    }
    /* And along the top. */
    let glowT = null;
    function edgeT() {
      if (glowT && glowT.isConnected) return glowT;
      glowT = document.createElement('div');
      glowT.className = 'edge';
      glowT.style.cssText = 'top:0;bottom:auto;left:0;right:0;width:auto;height:34px;background:linear-gradient(0deg,transparent,rgba(255,255,255,.075))';
      h.edgeR.parentElement.appendChild(glowT);
      return glowT;
    }
    /* A glow means a window of the space lies past that side, however far: on a board with no edges, it is the way back. */
    function edges() {
      const ws = h.current();
      if (!ws || !h.canvas(ws)) return;
      showAway(ws);
      const v = view(ws), { vw, vh } = size(), gs = here(ws).map((w) => h.geo(w));
      const past = (f) => gs.some(f);
      h.edgeR.classList.toggle('on', past((g) => ((g.x + g.w) / 100) * vw > v.x + seenW(vw) / v.z + 2));
      h.edgeL.classList.toggle('on', past((g) => (g.x / 100) * vw < v.x - 2));
      edgeB().classList.toggle('on', past((g) => ((g.y + g.h) / 100) * vh > v.y + vh / v.z + 2));
      edgeT().classList.toggle('on', past((g) => (g.y / 100) * vh < v.y - 2));
    }
    /* The part of a board on screen, in the % of window positions (a board off screen: as it was left). */
    function visible(ws) {
      const { vw, vh } = size(), v = view(ws);
      return { x: (v.x / vw) * 100, y: (v.y / vh) * 100, w: (seenW(vw) / vw) * 100 / v.z, h: 100 / v.z, z: v.z };
    }
    /* A point on screen (client px) as a position in the space on screen, in %. */
    function toSpace(ws, cx, cy) {
      const r = vp.getBoundingClientRect(), { vw, vh } = size(), v = view(ws);
      return { x: ((v.x + (cx - r.left) / v.z) / vw) * 100, y: ((v.y + (cy - r.top) / v.z) / vh) * 100 };
    }
    /* Windows use the full height: the dock shows only on approach. The bottom 12 px stay bare desktop, so the dock can
       always come up there, even over a page (a page never tells the app where the pointer is). */
    const bottom = () => 100 - Math.max(SIDE, (BOTTOM_PX / size().vh) * 100);
    function collides(ws, x, y, w, hh) {
      const gap = 1.2;
      return ws.windows.some((o) => {
        const g = h.geo(o);
        return x < g.x + g.w + gap && g.x < x + w + gap && y < g.y + g.h + gap && g.y < y + hh + gap;
      });
    }
    /* The rows a new window may use in a view: inside the view's margins and between the space's own top and bottom,
       which a zoomed-out view shows more than; as near the view as the window's height allows. */
    function rows(ws, vr, k, hh) {
      const floor = spaceBottom(ws) - (100 - bottom()), first = topRow(ws);
      hh = Math.min(hh, (bottom() - first) * Math.min(1, k));
      const top = Math.max(first, vr.y + TOP * k), bot = Math.min(floor, vr.y + bottom() * k);
      if (bot - top >= hh) return { top, bot, hh };
      const t = clamp(top, first, floor - hh);
      return { top: t, bot: t + hh, hh };
    }
    /* A space's first row: TOP, or where its windows still start when it was laid out under the top bar (BAR_TOP), so a
       new window lines up with them instead of sitting above them. Nothing already there moves for it. */
    function topRow(ws) {
      const ys = ws.windows.map((o) => h.geo(o).y);
      return ys.length ? clamp(Math.min(...ys), TOP, BAR_TOP) : TOP;
    }
    /* A new window goes into the space you are in, inside the view: the first empty spot top to bottom, left to right,
       and then the view stays. With none, it goes just past the space's last window, at its top, over nothing; whoever
       opens it brings the view to it (focusWin). A new window never covers another (lead, Nov 2 11:3x). It never goes
       left of the space or above it, which a zoomed-out view also shows. clear: only an empty spot in view, else null. */
    function freeSpot(ws, w, hh, clear) {
      const vr = visible(ws), k = 1 / vr.z, { top, bot, hh: fit } = rows(ws, vr, k, hh);
      w = Math.min(w, vr.w - 2 * SIDE * k);
      hh = fit;
      const left = Math.max(SIDE, vr.x + SIDE * k), right = Math.max(vr.x + vr.w - SIDE * k, left + w);
      for (let y = top; y + hh <= bot + 0.01; y += 1.8 * k) {
        for (let x = left; x + w <= right + 0.01; x += 1.2 * k) {
          if (!collides(ws, x, y, w, hh)) return { x, y, w, h: hh };
        }
      }
      if (clear) return null;
      return { x: contentEnd(ws) + 1.5, y: topRow(ws), w, h: hh };
    }
    /* A new window from the dock or the menu (lead, batch 10): at its own size in the first empty spot in view; else in
       view, in the largest open area that holds at least half its own width and height and the smallest window of use
       (MIN_W x MIN_H), the larger of the two each way, sized to it up to its own size, at its top left; only with none,
       just past the space's last window at its top at its own size, the view brought to it (focusWin) (freeSpot; K4).
       sized (a drop or a right-click at a spot with no way at all, placeRoom): the open area needs only MIN_W x MIN_H. */
    function openSpot(ws, w, hh, sized) {
      const s = freeSpot(ws, w, hh, true);
      if (s) return s;
      const vr = visible(ws), k = 1 / vr.z, { vw, vh } = size(), { top, bot, hh: fit } = rows(ws, vr, k, hh);
      const cw = Math.min(w, vr.w - 2 * SIDE * k);
      const wUse = Math.min(cw, (MIN_W / vw) * 100), hUse = Math.min(fit, (MIN_H / vh) * 100);
      const wMin = sized ? wUse : Math.max(cw / 2, wUse), hMin = sized ? hUse : Math.max(fit / 2, hUse);
      let best = null;
      clearings(ws, null, Math.max(SIDE, vr.x + SIDE * k), vr.x + vr.w - SIDE * k, top, bot).forEach((c) => {
        const W = Math.min(cw, c.R - c.L), H = Math.min(fit, c.B - c.T), area = W * vw * H * vh;
        if (W < wMin - 0.01 || H < hMin - 0.01) return;
        if (!best || area > best.area * 1.001 || (area > best.area * 0.999 && (c.T < best.y - 0.05 || (c.T < best.y + 0.05 && c.L < best.x)))) best = { x: c.L, y: c.T, w: W, h: H, area };
      });
      return best ? { x: best.x, y: best.y, w: best.w, h: best.h } : freeSpot(ws, w, hh);
    }
    /* Its top left corner at the point, moved in just enough to stay inside the view and the space. */
    function placeAt(ws, at, w, hh) {
      const vr = visible(ws), k = 1 / vr.z, { top, bot, hh: fit } = rows(ws, vr, k, hh);
      w = Math.min(w, vr.w - 1.2 * k);
      return { x: Math.max(0.6, clamp(at.x, vr.x + 0.6 * k, vr.x + vr.w - 0.6 * k - w)), y: clamp(at.y, top, bot - fit), w, h: fit };
    }
    /* What green fills: the view, inside its margins. */
    /* The smallest window still of use, in %: MIN_W (a page: PAGE_W) x MIN_H at actual size. */
    function ofUse(type) {
      const { vw, vh } = size();
      return { w: ((type === 'page' ? PAGE_W : MIN_W) / vw) * 100, h: (MIN_H / vh) * 100 };
    }
    function fillRect(ws) {
      const vr = visible(ws), k = 1 / vr.z;
      return { x: vr.x + 0.6 * k, y: vr.y + 4.6 * k, w: 98.8 * k, h: (bottom() - 4.6) * k };
    }
    /* Pans the space on screen just enough that a window is in view, as much of it as fits: past the right side its
       right edge comes in, past the left side (or wider than the view) its left edge. What was in view stays in view as
       far as it can, so a fork that lands beside its parent leaves the parent in view. The zoom stays as it is: making or
       going to a window far out never brings the space back to 100% (owner, Nov 2 14:03). */
    function reveal(ws, g) {
      const vr = visible(ws), { vw, vh } = size(), k = 1 / vr.z;
      let x = vr.x, y = vr.y;
      if (g.x + g.w > vr.x + vr.w) x = g.x + g.w + SIDE * k - vr.w;
      if (g.x < x) x = g.x - SIDE * k;
      if (g.y + g.h > vr.y + vr.h) y = g.y + g.h + (100 - bottom()) * k - vr.h;
      if (g.y < y) y = g.y - TOP * k;
      if (x !== vr.x || y !== vr.y) setView(ws, { x: (x / 100) * vw, y: (y / 100) * vh, z: vr.z }, true);
    }
    /* The first-run layout is drawn under the old top bar, from BAR_TOP to a bottom row ending at 88.4% of the height:
       this stretches it from TOP to the bottom on whatever screen it opens on. Windows you moved are restored where you
       left them, untouched. */
    function fitStart(list) {
      const k = (bottom() - TOP) / (88.4 - BAR_TOP), fy = (y) => TOP + (y - BAR_TOP) * k;
      list.forEach((ws) => ws.windows.forEach((r) => { const b = fy(r.y + r.h); r.y = fy(r.y); r.h = b - r.y; }));
    }
    /* On load: a window dragged past the left edge before that was stopped comes back into reach. A view comes back
       exactly as it was left, wherever that is (the edge glows point to the windows). Returns how many. Only at Flow's
       start: a pop-out leaves the saved state as it is, room added and not used yet included. */
    function recover(list) {
      if (h.solo) return 0;
      let n = converted;
      list.forEach((ws) => {
        // a window saved with no width or height (a page window 0 wide, from Nov 9, drew as a 2 px line: owner, Nov 10)
        // comes back at a new window's size, just past the end of its space, over nothing
        ws.windows.forEach((w) => {
          if (w.w >= 1 && w.h >= 1) return;
          const page = w.type === 'page';
          Object.assign(w, { x: contentEnd(ws, w) + 1.5, y: TOP, w: w.w >= 1 ? w.w : page ? 46 : 34, h: w.h >= 1 ? w.h : page ? 64 : 42 });
          n++;
        });
        [...ws.windows, ...ws.closed].forEach((w) => { if (w.x < 0) { w.x = SIDE; n++; } });
        const l = ws.roomLeft || 0, all = [...ws.windows, ...ws.closed];
        if (l && !all.some((w) => w.x < l)) {
          all.forEach((w) => { w.x -= l; if (w.max) w.max.x -= l; });
          ws.pan = Math.max(0, (ws.pan || 0) - l);
          n++;
        }
        if (l || ws.roomRight) { delete ws.roomLeft; delete ws.roomRight; n++; }
      });
      return n;
    }
    /* The overview's click or drag (src/overview.js): the view centered on x, y (% of the space on screen), at its zoom.
       Along a side where all of the space is in view already, the view stays. */
    function goTo(ws, x, y, animate) {
      stopFling();
      const { vw, vh } = size(), v = view(ws);
      const fitsX = (spaceEnd(ws) / 100) * vw <= seenW(vw) / v.z, fitsY = (spaceBottom(ws) / 100) * vh <= vh / v.z;
      setView(ws, { x: fitsX ? v.x : (x / 100) * vw - seenW(vw) / v.z / 2, y: fitsY ? v.y : (y / 100) * vh - vh / v.z / 2, z: v.z }, animate);
    }

    /* ---------- drag the empty desktop, and let it glide ---------- */
    /* While the desktop is held or glides, the canvas is a layer of its own, so a frame only moves it. */
    function showPan(ws, x, y, z) {
      const c = h.canvas(ws);
      // never while three fingers zoom (a pinch moves the board too): a layer held at one scale is stretched soft, and
      // drawing it again at the new scale along with the pages ran out of tile memory and flashed white (owner, Nov 10)
      if (c && !touch.pinchBy && c.style.willChange !== 'transform') c.style.willChange = 'transform';
      setView(ws, { x, y, z }, false, true);
    }
    function settle(ws) {
      const c = h.canvas(ws);
      if (c) c.style.willChange = '';
      show(ws, false);
      h.changed(ws);
    }
    function stopFling() {
      if (!fling) return;
      const f = fling;
      fling = null;
      cancelAnimationFrame(f.raf);
      settle(f.ws);
    }
    /* A glide ends by itself when the workspace or space changes, or anything else pans or zooms the space. A release
       below the shared animation cutoff still glides once, visibly, then settles: the cutoff is held to a quarter of
       the actual release speed so a one-pixel flick travels a fraction of its direction before stopping. */
    function startFling(ws, x, y, vx, vy, from) {
      const z = view(ws).z, end = Math.min(FLING_END, Math.hypot(vx, vy) * z * 0.25);
      // from: the frame the glide follows on from, so its first step is a whole frame's, as the ones before it
      let last = from || performance.now();
      const frame = (now) => {
        const dt = Math.min(250, Math.max(0, now - last));
        last = now;
        const v0 = view(ws);
        if (h.current() !== ws || v0.z !== z || Math.abs(v0.x - fling.x) > 0.5 || Math.abs(v0.y - fling.y) > 0.5) { stopFling(); return; }
        const speed = Math.hypot(vx, vy) * z;
        const q = clamp(speed / FLING_MAX, 0, 1);
        const decay = FLING_DECAY_SLOW + (FLING_DECAY_FAST - FLING_DECAY_SLOW) * q;
        vx *= Math.pow(decay, dt);
        vy *= Math.pow(decay, dt);
        x += vx * dt;
        y += vy * dt;
        const kept = keptIn(ws, view(ws), x, y);
        if (kept.x !== x) { x = kept.x; vx = 0; }
        if (kept.y !== y) { y = kept.y; vy = 0; }
        showPan(ws, x, y, z);
        const v1 = view(ws);
        fling.x = v1.x;
        fling.y = v1.y;
        if (Math.hypot(vx, vy) * z < end) { stopFling(); return; }
        fling.raf = requestAnimationFrame(frame);
      };
      const v = view(ws);
      fling = { ws, x: v.x, y: v.y, raf: requestAnimationFrame(frame) };
    }
    /* A drag that starts while the space is still sliding somewhere starts from where it is on screen. */
    function freeze(ws) {
      const c = h.canvas(ws);
      if (!c) return;
      const m = new DOMMatrixReadOnly(getComputedStyle(c).transform), v = view(ws);
      const x = -m.m41 / m.a, y = -m.m42 / m.a;
      if (Math.abs(x - v.x) > 0.5 || Math.abs(y - v.y) > 0.5) setView(ws, { x, y, z: v.z }, false, 0);
    }
    function startPan(e, ws, sec) {
      e.preventDefault();
      const a = document.activeElement;
      if (a && a !== document.body && a.blur) a.blur();
      freeze(ws);
      let v0 = view(ws), sx = e.clientX, sy = e.clientY, lx = sx, ly = sy;
      let x = v0.x, y = v0.y, sampled = { x: sx, y: sy, t: e.timeStamp }, moved = false, lastDx = 0, lastDy = 0, recentSpeed = 0, lastMove = e.timeStamp;
      const sample = (c) => {
        const dx = c.clientX - sampled.x, dy = c.clientY - sampled.y;
        if (!dx && !dy) return;
        const distance = Math.hypot(dx, dy), dt = clamp(c.timeStamp - sampled.t, VEL_MIN_MS, VEL_MS);
        moved = true;
        lastDx = dx;
        lastDy = dy;
        recentSpeed = distance / dt;
        lastMove = c.timeStamp;
        sampled = { x: c.clientX, y: c.clientY, t: c.timeStamp };
      };
      /* A pinch while the desktop is held: the drag goes on from the new zoom, under the same point. */
      grab = { ws, rebase: () => {
        v0 = view(ws);
        sx = lx;
        sy = ly;
        x = v0.x;
        y = v0.y;
        sampled = { x: lx, y: ly, t: performance.now() };
        lastDx = 0;
        lastDy = 0;
        recentSpeed = 0;
        lastMove = -Infinity;
      } };
      h.busy(true);
      vp.classList.add('panning');
      const move = (ev) => {
        const all = ev.getCoalescedEvents ? ev.getCoalescedEvents() : [];
        (all.length ? all : [ev]).forEach(sample);
        lx = ev.clientX;
        ly = ev.clientY;
        x = v0.x - (ev.clientX - sx) / v0.z;
        y = v0.y - (ev.clientY - sy) / v0.z;
        showPan(ws, x, y, v0.z);
      };
      const up = (ev) => {
        if (ev.type === 'pointerup' && (ev.clientX !== lx || ev.clientY !== ly)) move(ev);
        grab = null;
        vp.classList.remove('panning');
        h.busy(false);
        click = ev.type === 'pointerup' && !moved ? { t: ev.timeStamp, x: ev.clientX, y: ev.clientY } : null;
        const direction = Math.hypot(lastDx, lastDy), speed = Math.min(recentSpeed, FLING_MAX);
        if (ev.type === 'pointerup' && moved && ev.timeStamp - lastMove < STILL_MS && direction > 0 && h.current() === ws) {
          const k = speed / direction / v0.z;
          startFling(ws, x, y, -lastDx * k, -lastDy * k);
        } else settle(ws);
      };
      follow(e, sec, move, up, up);
    }
    /* The second press of a double-click between two windows opens room there (startRoom); any other press pans. press:
       where the last press on the desktop was, so a double-click counts only where it was let go (not a pull). */
    let click = null, press = null;
    vp.addEventListener('pointerdown', (e) => {
      stopFling();
      slideStop();
      if (e.button !== 0 || !e.target.closest || !e.isTrusted) return;
      const grip = e.target.closest('.win .rz');
      const blank = e.target.matches('.win > .nd, .win .pgc, .win .npane');
      if (!grip && e.target.closest('.win, .away') && !blank) return;
      const sec = e.target.closest('.ws');
      const ws = h.current();
      if (!sec || !ws || sec.dataset.id !== ws.id) return;
      const c = click, again = !!c && e.timeStamp - c.t < DBL_MS && Math.hypot(e.clientX - c.x, e.clientY - c.y) < 6;
      click = null;
      press = { x: e.clientX, y: e.clientY };
      /* Two close windows' resize grips can cover the whole gap between them: a double-click there still opens room,
         and a press that is not one resizes as before. */
      if (grip) {
        if (again && !inBand(e.clientX, e.clientY) && between(ws, toSpace(ws, e.clientX, e.clientY)) && startRoom(e, ws, sec)) { e.stopPropagation(); return; }
        if (e.altKey && startSpace(e, ws, sec, true)) { e.stopPropagation(); return; }
        const x0 = e.clientX, y0 = e.clientY;
        window.addEventListener('pointerup', (u) => { click = u.clientX === x0 && u.clientY === y0 ? { t: u.timeStamp, x: u.clientX, y: u.clientY } : null; }, { once: true, capture: true });
        return;
      }
      if (again && !inBand(e.clientX, e.clientY) && startRoom(e, ws, sec)) return;
      if (e.altKey && !e.target.closest('.win') && startSpace(e, ws, sec)) return;
      startPan(e, ws, sec);
    }, true);

    /* While a dragged window is near a side of the view, its space pans that way and the window goes along: moved(dx, dy)
       gets each step in px at zoom 1; at the bottom that grows the space down. grow(dx), asked first for each step to
       the left, opens room there instead when the window is at the space's own left side (owner, 22:50) and says whether
       it did. cx null stops it. */
    function edgePan(ws, cx, moved, grow, cy) {
      const r = vp.getBoundingClientRect();
      const near = (c, lo, hi) => (c == null ? 0 : c < lo + EDGE_PX ? (c - lo - EDGE_PX) / EDGE_PX : c > hi - EDGE_PX ? (c - hi + EDGE_PX) / EDGE_PX : 0);
      const depth = near(cx, r.left, r.right - insetR - insetL), depthY = cx == null ? 0 : near(cy, r.top, r.bottom);
      if (!depth && !depthY) {
        if (edgeLoop) { cancelAnimationFrame(edgeLoop.raf); edgeLoop = null; }
        return;
      }
      if (edgeLoop) { Object.assign(edgeLoop, { depth, depthY, moved, grow }); return; }
      let last = performance.now();
      const frame = (now) => {
        const dt = Math.min(250, Math.max(0, now - last));
        last = now;
        const v = view(ws), step = (clamp(edgeLoop.depth, -1, 1) * 0.9 * dt) / v.z, down = (clamp(edgeLoop.depthY, -1, 1) * 0.9 * dt) / v.z;
        sizeCanvas(ws);
        // left of or above the space's start the board grows there under the held window instead (app.js: the others move)
        const grew = step < 0 && edgeLoop.grow && edgeLoop.grow(-step, 0), grewY = down < 0 && edgeLoop.grow && edgeLoop.grow(0, -down);
        setView(ws, { x: grew ? v.x : v.x + step, y: grewY ? v.y : v.y + down, z: v.z }, false);
        const d = view(ws).x - v.x, dy = view(ws).y - v.y;
        if (d || dy) edgeLoop.moved(d, dy);
        edgeLoop.raf = requestAnimationFrame(frame);
      };
      edgeLoop = { depth, depthY, moved, grow, raf: requestAnimationFrame(frame) };
    }

    /* ---------- room (owner, 21:50 and 22:50) ---------- */
    /* The windows that make way when room opens at a line of the space on screen: those entirely past it on side (1
       right or below, -1 left) that are in its way along [from, to] (the stretch of the line that opens, in the other
       axis), and the ones in their way or sitting against them (ATTACH or closer), on and on. They all move by the same
       amount, so their arrangement is kept and no window ends up over another. axis 'x': a line down the space at x =
       line; 'y': across it at y = line. closed: closed windows too (only with the whole line). */
    function inWay(ws, axis, line, side, from, to, closed) {
      const X = axis === 'x', all = [...ws.windows, ...(closed ? ws.closed : [])];
      const g = (w) => (ws.windows.includes(w) ? h.geo(w) : w);
      const a0 = (r) => (X ? r.x : r.y), a1 = (r) => (X ? r.x + r.w : r.y + r.h);
      const b0 = (r) => (X ? r.y : r.x), b1 = (r) => (X ? r.y + r.h : r.x + r.w);
      const over = (p0, p1, q0, q1) => p0 < q1 - 0.05 && q0 < p1 - 0.05;
      const past = all.filter((w) => (side > 0 ? a0(g(w)) >= line : a1(g(w)) <= line));
      const moving = new Set(past.filter((w) => b0(g(w)) <= to + 0.05 && from - 0.05 <= b1(g(w))));
      for (let grew = true; grew;) {
        grew = false;
        past.forEach((w) => {
          if (moving.has(w)) return;
          const r = g(w);
          if ([...moving].some((m) => { const q = g(m);
            return over(b0(r), b1(r), b0(q), b1(q)) || (over(a0(r), a1(r), a0(q), a1(q)) && Math.max(b0(r), b0(q)) - Math.min(b1(r), b1(q)) <= ATTACH); })) {
            moving.add(w);
            grew = true;
          }
        });
      }
      return [...moving];
    }
    /* Room opens at a line across the space on screen, along axis ('x': a vertical line at line % of the width, 'y': a
       horizontal one at line % of the height): the windows, open or closed, entirely past it on side (1 right or down,
       -1 left or up) move away from it by amount %, all together, so their arrangement is kept and nothing overlaps; the
       rest stays and so does the view. Left and up keep x, y >= 0 the other way round: the rest and the view move
       instead, so nothing on screen moves. With nothing past the line nothing moves. Returns how many windows lie past. */
    function room(ws, axis, line, side, amount) {
      const all = [...ws.windows, ...ws.closed], X = axis === 'x';
      const past = inWay(ws, axis, line, side, -Infinity, Infinity, true);
      if (!past.length) return 0;
      if (side > 0) h.moveWindows(ws, past, X ? amount : 0, X ? 0 : amount);
      else {
        if (X) ws.pan = (ws.pan || 0) + amount; else ws.panY = (ws.panY || 0) + amount;
        h.moveWindows(ws, all.filter((w) => !past.includes(w)), X ? amount : 0, X ? 0 : amount);
      }
      return past.length;
    }
    /* A double-click on the bare desktop at an edge of the view, any of the four (owner, Nov 1 21:50 and 22:50, "even for
       like below as well"; lead, Nov 2 14:4x), moves the windows lying entirely past that edge one view on (ADD, at
       actual size, whatever the zoom), so a drag shows a view of room there next to what is in view. Nothing on screen
       moves. At the right with nothing past it, the space itself gets a view more there (extendRight). */
    function addRoom(ws, axis, side) {
      stopFling();
      const { vw, vh } = size(), v = view(ws), X = axis === 'x';
      const line = X ? ((side > 0 ? v.x + seenW(vw) / v.z : v.x) / vw) * 100 : ((side > 0 ? v.y + vh / v.z : v.y) / vh) * 100;
      if (!room(ws, axis, line, side, ADD)) {
        if (X && side > 0) extendRight(ws);
        return;
      }
      sizeCanvas(ws);
      h.changed(ws);
    }
    /* More workspace at the right with nothing dragged there (owner, Nov 7, 03/1): the space's right end moves one view on
       (ADD) and the view glides over so the new room is in sight. */
    function extendRight(ws) {
      stopFling();
      const { vw } = size(), v = view(ws), end = spaceEnd(ws);
      remember(ws, [], 0, 0);
      ws.roomRight = end + ADD;
      sizeCanvas(ws);
      setView(ws, { ...v, x: Math.max(v.x, ((end + ADD) / 100) * vw - seenW(vw) / v.z) }, true);
      h.changed(ws);
    }

    /* ---------- space at a point: cut it out or add it (owner, Nov 7: 02/6, 03/5, 03/9) ---------- */
    /* "cut out spaces at different points" and "add just a specific amount of space at a certain point", seeing what it
       does to everything around it. A line across the space (a vertical one at x for axis 'x', a horizontal one at y for
       'y'): the windows entirely past it move together, by the same amount, as room() moves them, so their arrangement
       is kept; the rest never moves. Cutting stops where a moving window would come closer than the usual gap to one
       that stays level with it, or to the space's own start. */
    function spaceAt(ws, axis, line) {
      const X = axis === 'x', moving = inWay(ws, axis, line, 1, -Infinity, Infinity, true);
      const open = moving.filter((w) => ws.windows.includes(w)), stay = here(ws).filter((w) => !moving.includes(w));
      const a0 = (r) => (X ? r.x : r.y), a1 = (r) => (X ? r.x + r.w : r.y + r.h), b0 = (r) => (X ? r.y : r.x), b1 = (r) => (X ? r.y + r.h : r.x + r.w);
      let lo = open.length ? -Infinity : 0;
      open.forEach((m) => {
        const M = h.geo(m);
        lo = Math.max(lo, (X ? SIDE : TOP) - a0(M));
        stay.forEach((s) => { const S = h.geo(s); if (b0(S) < b1(M) - 0.05 && b0(M) < b1(S) - 0.05) lo = Math.max(lo, a1(S) + (X ? GAP_X : GAP_Y) - a0(M)); });
      });
      // nothing past a line down the space: what can go is room added at its right end, back to its windows
      if (!open.length && X) lo = ws.roomRight ? Math.max(100, contentEnd(ws) + SIDE) - ws.roomRight : 0;
      return { moving, open, lo: Math.min(0, lo) };
    }
    /* One step back for ⌘Z: the last change of space, while the windows it moved are still where it left them and no
       other board action came after it (app.js asks with spaceUndo(t), t its own last step's time). */
    let lastSpace = null;
    function remember(ws, moving, dx, dy) {
      lastSpace = { ws, roomRight: ws.roomRight, moving, dx, dy, at: moving.map((w) => [w.x, w.y]), t: performance.now() };
    }
    function spaceUndoReady(after) {
      const u = lastSpace;
      return !!u && u.t > (after || -Infinity) && h.current() === u.ws
        && u.moving.every((w, i) => Math.abs(w.x - u.at[i][0]) < 0.01 && Math.abs(w.y - u.at[i][1]) < 0.01);
    }
    function undoSpace(after) {
      if (!spaceUndoReady(after)) return false;
      const u = lastSpace;
      lastSpace = null;
      stopFling();
      if (u.roomRight === undefined) delete u.ws.roomRight; else u.ws.roomRight = u.roomRight;
      if (u.moving.length) h.moveWindows(u.ws, u.moving, -u.dx, -u.dy, true);
      sizeCanvas(u.ws);
      h.changed(u.ws);
      return true;
    }
    /* Moves what lies past the line by d % (d < 0 cuts, at most down to spaceAt's lo) and remembers it for ⌘Z; past the
       last window, added space across is more room at the right. Returns the amount it moved by. */
    function shiftAt(ws, axis, line, d, slide) {
      const at = spaceAt(ws, axis, line), X = axis === 'x', by = Math.max(at.lo, d);
      if (!at.moving.length) {
        if (!X || Math.abs(by) < 0.01) return 0;
        remember(ws, [], 0, 0);
        ws.roomRight = by < 0 ? ws.roomRight + by : Math.max(spaceEnd(ws), line + by);
        return by;
      }
      if (Math.abs(by) < 0.01) return 0;
      h.moveWindows(ws, at.moving, X ? by : 0, X ? 0 : by, slide);
      remember(ws, at.moving, X ? by : 0, X ? 0 : by);
      return by;
    }
    /* The empty space at a point (the desktop's right-click), cut out down to the usual gap: the gap across (between
       windows side by side) where there is one, else the gap down. Returns whether anything moved. */
    function cutAt(ws, p) {
      stopFling();
      const axis = spaceAt(ws, 'x', p.x).lo < -0.05 ? 'x' : spaceAt(ws, 'y', p.y).lo < -0.05 ? 'y' : null;
      if (!axis || !shiftAt(ws, axis, axis === 'x' ? p.x : p.y, -Infinity, true)) return false;
      sizeCanvas(ws);
      h.changed(ws);
      return true;
    }
    const canCut = (ws, p) => spaceAt(ws, 'x', p.x).lo < -0.05 || spaceAt(ws, 'y', p.y).lo < -0.05;
    /* d % more across the space at p (the desktop's right-click: one view, ADD). */
    function addAt(ws, p, d) {
      stopFling();
      if (!shiftAt(ws, 'x', p.x, d, true)) return false;
      sizeCanvas(ws);
      h.changed(ws);
      return true;
    }
    /* Option-drag on bare desktop: the space tool. From the press point, drag right (or down) and space opens there by
       exactly the amount dragged; drag left (or up) and the space there closes up by that much, down to the usual gap.
       The windows that will move light up as the drag starts and follow the pointer the whole way; a band over the
       stretch shows its size in px at actual size, green while adding, red while cutting. The first 4 px pick across or
       down. Let go: done (⌘Z takes it back); Esc: everything back where it was. */
    /* Two windows a usual gap apart are all resize grip on screen: an Option-press on a grip is the space tool's. Half a
       grip lies over its window's edge: a press there puts the line just outside that edge, so the window itself never
       counts as past it; anywhere else the line is where the press was. */
    function gapLine(ws, p, axis) {
      const X = axis === 'x', c = X ? p.x : p.y, o = X ? p.y : p.x;
      const r = here(ws).map((w) => h.geo(w)).find((g) => (X ? g.x < c && c < g.x + g.w && g.y <= o && o <= g.y + g.h : g.y < c && c < g.y + g.h && g.x <= o && o <= g.x + g.w));
      if (!r) return c;
      const a0 = X ? r.x : r.y, a1 = X ? r.x + r.w : r.y + r.h;
      return c - a0 < a1 - c ? a0 - 0.01 : a1 + 0.01;
    }
    function startSpace(e, ws, sec, grip) {
      if (typeof h.moveWindows !== 'function') return false;
      e.preventDefault();
      stopFling();
      const p = toSpace(ws, e.clientX, e.clientY), z = view(ws).z, sx = e.clientX, sy = e.clientY, { vw, vh } = size();
      let axis = null, at = null, d = 0, done = false, end0 = 0;
      const c = h.canvas(ws), band = document.createElement('div'), label = document.createElement('span');
      band.className = 'spaceband';
      band.appendChild(label);
      const lit = (on) => at && at.open.forEach((w) => { const el = c && c.querySelector(`:scope > .win[data-id="${CSS.escape(w.id)}"]`); if (el) el.classList.toggle('spacemove', on); });
      const paint = () => {
        // room taken back at the right end is drawn where that room is
        const X = axis === 'x', line = X && !at.moving.length && d < 0 ? Math.min(p.x, end0) : X ? p.x : p.y, k = X ? vw : vh, v = view(ws);
        const from = (Math.min(line, line + d) / 100) * k, len = (Math.abs(d) / 100) * k;
        band.classList.toggle('cut', d < 0);
        Object.assign(band.style, X
          ? { left: from + 'px', width: len + 'px', top: v.y + 'px', height: vh / v.z + 'px' }
          : { left: v.x + 'px', width: vw / v.z + 'px', top: from + 'px', height: len + 'px' });
        label.style.fontSize = 12 / v.z + 'px';
        label.textContent = len >= 0.5 ? `${d > 0 ? '+' : '\u2212'}${Math.round(len)} px` : '';
      };
      h.busy(true);
      const move = (ev) => {
        const dx = ev.clientX - sx, dy = ev.clientY - sy;
        if (!axis) {
          if (Math.hypot(dx, dy) < 4) return;
          axis = Math.abs(dx) >= Math.abs(dy) ? 'x' : 'y';
          if (grip) p[axis] = gapLine(ws, p, axis);
          at = spaceAt(ws, axis, axis === 'x' ? p.x : p.y);
          end0 = spaceEnd(ws);
          sec.style.cursor = axis === 'x' ? 'col-resize' : 'row-resize';
          if (c) c.appendChild(band);
          lit(true);
        }
        const X = axis === 'x', want = ((X ? dx : dy) / z / (X ? vw : vh)) * 100;
        // nothing past a line down the space: adding across is room at the right, cutting takes back room added there
        const nd = at.moving.length || X ? Math.max(at.lo, want) : 0;
        if (at.moving.length && Math.abs(nd - d) >= 0.01) h.moveWindows(ws, at.moving, X ? nd - d : 0, X ? 0 : nd - d);
        d = nd;
        paint();
      };
      const end = (ev, cancel) => {
        if (done) return;
        done = true;
        stop();
        window.removeEventListener('keydown', esc, true);
        lit(false);
        band.remove();
        sec.style.cursor = '';
        h.busy(false);
        const X = axis === 'x';
        if (cancel || !at || Math.abs(d) < 0.01) {
          if (at && at.moving.length && d) h.moveWindows(ws, at.moving, X ? -d : 0, X ? 0 : -d, true);
        } else if (at.moving.length) remember(ws, at.moving, X ? d : 0, X ? 0 : d);
        else { remember(ws, [], 0, 0); ws.roomRight = d < 0 ? ws.roomRight + d : Math.max(spaceEnd(ws), p.x + d); }
        sizeCanvas(ws);
        h.changed(ws);
      };
      const esc = (ev) => { if (ev.key !== 'Escape') return; ev.preventDefault(); ev.stopPropagation(); end(null, true); };
      const stop = follow(e, sec, move, end, end);
      window.addEventListener('keydown', esc, true);
      return true;
    }
    if (typeof h.moveWindows !== 'function') console.error('app.js does not pass moveWindows, so a double-click at a side of the view adds no room');
    /* Which side of the view a point is at: 1 right, -1 left, 0 neither (EDGE_HIT px). */
    function sideOf(x) {
      const r = vp.getBoundingClientRect();
      return x >= r.right - EDGE_HIT ? 1 : x <= r.left + EDGE_HIT ? -1 : 0;
    }
    /* Is a point in the band along an edge of the bare desktop (EDGE_HIT px, at the bottom under the dock's box too)? A
       double-click there is the edge's: it never also opens room between two windows. */
    function inBand(x, y) {
      const r = vp.getBoundingClientRect(), top = r.top;
      return x >= r.right - EDGE_HIT || x <= r.left + EDGE_HIT || y >= r.bottom - EDGE_HIT || (y >= top && y <= top + EDGE_HIT);
    }
    /* Which edge of the bare desktop a point is at (EDGE_HIT px): left or right first, then the bottom (not under the
       dock's box: the dock wins there) or the top. */
    function edgeOf(x, y) {
      const r = vp.getBoundingClientRect(), top = r.top;
      const dock = document.getElementById('dock'), d = dock && dock.getBoundingClientRect();
      if (x >= r.right - EDGE_HIT) return { axis: 'x', side: 1 };
      if (x <= r.left + EDGE_HIT) return { axis: 'x', side: -1 };
      if (y >= r.bottom - EDGE_HIT) return d && d.width && x >= d.left && x <= d.right && y >= d.top ? null : { axis: 'y', side: 1 };
      if (y >= top && y <= top + EDGE_HIT) return { axis: 'y', side: -1 };
      return null;
    }
    vp.addEventListener('dblclick', (e) => {
      const ws = h.current(), sec = e.target.closest && e.target.closest('.ws');
      if (!ws || !sec || sec.dataset.id !== ws.id || (e.target.closest('.win, .away') && !e.target.closest('.win .rz')) || typeof h.moveWindows !== 'function') return;
      if (!press || Math.hypot(e.clientX - press.x, e.clientY - press.y) > 6) return;
      const at = edgeOf(e.clientX, e.clientY);
      if (at) addRoom(ws, at.axis, at.side);
    });

    /* ---------- room between windows (owner, 22:50) ---------- */
    /* The two windows a point of bare desktop lies between, one of them at least partly in view: side by side (axis
       'x': the room opens between them and the right one makes way) or one above the other ('y': the lower one makes
       way). With both, the narrower gap on screen. */
    function between(ws, p) {
      const vr = visible(ws), { vw, vh } = size(), list = here(ws).map((w) => ({ w, r: h.geo(w) }));
      const seen = (r) => r.x < vr.x + vr.w && r.x + r.w > vr.x && r.y < vr.y + vr.h && r.y + r.h > vr.y;
      const best = (arr, f) => arr.reduce((b, o) => (!b || f(o) < f(b) ? o : b), null);
      const row = list.filter((o) => o.r.y <= p.y && p.y <= o.r.y + o.r.h), col = list.filter((o) => o.r.x <= p.x && p.x <= o.r.x + o.r.w);
      const L = best(row.filter((o) => o.r.x + o.r.w <= p.x + 0.05), (o) => -(o.r.x + o.r.w)), R = best(row.filter((o) => o.r.x >= p.x - 0.05), (o) => o.r.x);
      const U = best(col.filter((o) => o.r.y + o.r.h <= p.y + 0.05), (o) => -(o.r.y + o.r.h)), D = best(col.filter((o) => o.r.y >= p.y - 0.05), (o) => o.r.y);
      const gx = L && R && (seen(L.r) || seen(R.r)) ? R.r.x - L.r.x - L.r.w : Infinity;
      const gy = U && D && (seen(U.r) || seen(D.r)) ? D.r.y - U.r.y - U.r.h : Infinity;
      if (gx === Infinity && gy === Infinity) return null;
      return (gx / 100) * vw <= (gy / 100) * vh ? { axis: 'x', near: L.r, far: R.r } : { axis: 'y', near: U.r, far: D.r };
    }
    /* The open areas of the space on screen inside [X0, X1] x [Y0, Y1], each the widest clear stretch across a band, the
       usual gaps kept from every window; with p, only those at p (within a gap of it). */
    function clearings(ws, p, X0, X1, Y0, Y1) {
      const obs = here(ws).map((o) => { const g = h.geo(o); return { x0: g.x - GAP_X, x1: g.x + g.w + GAP_X, y0: g.y - GAP_Y, y1: g.y + g.h + GAP_Y }; });
      const ys = [...new Set([Y0, Y1, ...obs.flatMap((o) => [o.y0, o.y1])])].filter((y) => y >= Y0 && y <= Y1).sort((a, b) => a - b);
      const out = [];
      ys.forEach((T, i) => ys.slice(i + 1).forEach((B) => {
        if (p && (T > p.y + GAP_Y || B < p.y - GAP_Y)) return;
        const xs = obs.filter((o) => o.y0 < B - 0.05 && o.y1 > T + 0.05).sort((a, b) => a.x0 - b.x0);
        let x = X0;
        for (const o of [...xs, { x0: X1, x1: Infinity }]) {
          const e = Math.min(o.x0, X1);
          if (e - x > 0.05 && (!p || (x - GAP_X <= p.x && p.x <= e + GAP_X))) out.push({ L: x, R: e, T, B });
          x = Math.max(x, o.x1);
        }
      }));
      return out;
    }
    /* A window r at a spot with no usable open area there, or let go over a window (under), keeps its own size, and
       nothing is left under it (lead, Nov 2 09:1x and 10:3x). First a small nudge of r itself: within about 15% of its
       size each way, the point it was made at (pt) still in it, the usual gap from every window, never above y0 or left
       of x0; then nothing else moves. Else windows past it, starting at or after its top (or its left side), make way down
       (or to the right) by what they overlap it plus the gap: those it would cover or crowd, those they then run into,
       and their row-mates past that side, all by one amount, the way that moves the fewest windows, then the least; the
       rest stays, and windows already over each other stay so. A window before it, above or left of it, is never pushed:
       r goes just past it instead, down or right, whichever is less. The window under the hand makes way too. With no
       way at all, r goes past the space's last window, at its top. dry: only says where it would go, moving nothing. */
    function makeWay(ws, r, dry, under, pt, x0, y0) {
      if (typeof h.moveWindows !== 'function') return r;
      const { vw, vh } = size(), all = here(ws), geo = new Map(all.map((o) => [o, h.geo(o)]));
      const hit = (p, q) => p.x < q.x + q.w - 0.05 && q.x < p.x + p.w - 0.05 && p.y < q.y + q.h - 0.05 && q.y < p.y + p.h - 0.05;
      const pad = (p, q) => p.x < q.x + q.w + GAP_X - 0.05 && q.x < p.x + p.w + GAP_X - 0.05 && p.y < q.y + q.h + GAP_Y - 0.05 && q.y < p.y + p.h + GAP_Y - 0.05;
      const dxs = [0], dys = [0];
      geo.forEach((g) => { if (pad(r, g)) { dxs.push(g.x - GAP_X - r.x - r.w, g.x + g.w + GAP_X - r.x); dys.push(g.y - GAP_Y - r.y - r.h, g.y + g.h + GAP_Y - r.y); } });
      let small = null;
      dxs.forEach((dx) => dys.forEach((dy) => {
        if (Math.abs(dx) > 0.15 * r.w + 0.01 || Math.abs(dy) > 0.15 * r.h + 0.01) return;
        const b = { ...r, x: r.x + dx, y: r.y + dy }, cost = Math.abs(dx) * vw + Math.abs(dy) * vh;
        if ((small && small.cost <= cost) || b.x < (x0 || 0) - 0.01 || b.y < (y0 || 0) - 0.01) return;
        if (pt && (pt.x < b.x - 0.01 || pt.x > b.x + b.w + 0.01 || pt.y < b.y - 0.01 || pt.y > b.y + b.h + 0.01)) return;
        if (![...geo.values()].some((g) => pad(b, g))) small = { b, cost };
      }));
      if (small) return small.b;
      const way = (a, X) => {
        const A0 = (g) => (X ? g.x : g.y), A1 = (g) => (X ? g.x + g.w : g.y + g.h), B0 = (g) => (X ? g.y : g.x), B1 = (g) => (X ? g.y + g.h : g.x + g.w);
        const G = X ? GAP_X : GAP_Y, along = (p, q) => A0(p) < A1(q) - 0.05 && A0(q) < A1(p) - 0.05;
        const crowds = (p, q) => B0(p) < B1(q) - 0.05 && B0(q) < B1(p) - 0.05 && A0(p) < A1(q) + G - 0.05 && A0(q) < A1(p) + G - 0.05;
        const row = (p, q) => along(p, q) && Math.max(B0(p), B0(q)) - Math.min(B1(p), B1(q)) <= ATTACH;
        const past = (o) => o === under || A0(geo.get(o)) >= A0(a) - 0.05;
        const m = all.filter((o) => past(o) && crowds(a, geo.get(o))), need = Math.max(0, ...m.map((o) => A1(a) + G - A0(geo.get(o))));
        const moved = (o) => { const g = geo.get(o); return X ? { ...g, x: g.x + need } : { ...g, y: g.y + need }; };
        for (let grew = true; grew;) {
          grew = false;
          all.forEach((o) => {
            if (m.includes(o)) return;
            const g = geo.get(o);
            if (m.some((q) => (crowds(moved(q), g) && !hit(geo.get(q), g)) || (past(o) && row(geo.get(q), g)))) { m.push(o); grew = true; }
          });
        }
        return all.every((o) => m.includes(o) || !hit(a, geo.get(o))) ? { X, m, need, px: need * (X ? vw : vh) } : null;
      };
      let a = { ...r };
      for (let i = 0; i < 8; i++) {
        const ok = [way(a, false), way(a, true)].filter(Boolean).sort((p, q) => p.m.length - q.m.length || p.px - q.px)[0];
        if (ok) {
          if (ok.need > 0 && !dry) h.moveWindows(ws, ok.m, ok.X ? ok.need : 0, ok.X ? 0 : ok.need, true);
          return a;
        }
        const block = all.filter((o) => o !== under && hit(a, geo.get(o))).map((o) => geo.get(o));
        const down = Math.max(...block.filter((g) => g.y < a.y - 0.05).map((g) => g.y + g.h + GAP_Y));
        const right = Math.max(...block.filter((g) => g.x < a.x - 0.05).map((g) => g.x + g.w + GAP_X));
        const byDown = Number.isFinite(down) ? (down - a.y) * vh : Infinity, byRight = Number.isFinite(right) ? (right - a.x) * vw : Infinity;
        if (byDown === Infinity && byRight === Infinity) break;
        a = byRight < byDown ? { ...a, x: right } : { ...a, y: down };
      }
      return { ...r, x: contentEnd(ws) + 1.5, y: topRow(ws) };
    }
    /* A window made at a point of the desktop: by its right-click menu there, or a dock button carried there and let go,
       held by its title bar at the hand (lead 16:1x, from browse's walk of a busy space: a drop in a gap moved 8 windows a
       page width, one on a page 12, one at the right edge landed out of view). At the hand, at its own size, wholly in
       view where nothing is, else where the hand is; else in the open space at the hand, sized to it down to the smallest
       of use (MIN_W x MIN_H); else nudged a little from where the hand holds it; in a gap between two windows, beside
       the near one with what is past it making way (owner 23:57); let go over a window, into its row in order (lead
       19:2x); on bare desktop with no room at the hand, the nearest open place in view, nothing moving (lead 18:0x); only
       then the windows directly in its
       way make way, right or down only, never up or left (lead 17:15, as the + does), each by just enough, in view if it
       was and one way keeps it so, the way that moves the least in all, what they run into the same way (makeRoom 'rd';
       where that would push one two ways, right or down as for beside(), else down). With no way at all, the first open
       place (openSpot). Never a row a page width when moving one down will do. pt: the hand, else the point; dry: only
       says where, moving nothing. */
    function placeRoom(ws, at, w, hh, hand, dry) {
      /* the view's own bottom, not the space's: on the board a point below the windows is a place too */
      const vr = visible(ws), k = 1 / vr.z, { vw, vh } = size(), { top, hh: fit } = rows(ws, vr, k, hh), bot = Math.max(top + fit, vr.y + bottom() * k);
      const L = Math.max(SIDE, vr.x + SIDE * k), R = Math.max(L, vr.x + vr.w - SIDE * k), H0 = fit;
      // as wide as the view allows, but never under the smallest of use: a view with no room left at all made a page
      // window 0 wide, which drew as a 2 px line (owner, Nov 10); it then goes at its own width and the view comes to it
      const W0 = Math.max(Math.min(w, ofUse().w), Math.min(w, R - L));
      const mw = Math.min(W0, (MIN_W / vw) * 100), mh = Math.min(H0, (MIN_H / vh) * 100), pt = hand || at, wins = here(ws).map((o) => h.geo(o));
      const pad = (r) => wins.some((g) => r.x < g.x + g.w + GAP_X - 0.05 && g.x < r.x + r.w + GAP_X - 0.05 && r.y < g.y + g.h + GAP_Y - 0.05 && g.y < r.y + r.h + GAP_Y - 0.05);
      /* at the hand, at its own size: moved in just enough to be wholly in view where that covers nothing; else right where
         the hand is when that covers nothing, past the view's side or bottom (the view comes to it, focusWin) */
      const spot = { x: clamp(at.x, L, R - W0), y: clamp(at.y, top, bot - H0), w: W0, h: H0 };
      if (!pad(spot)) return spot;
      const raw = { x: Math.max(L, at.x), y: Math.max(top, at.y), w: W0, h: H0 };
      if (!pad(raw)) return raw;
      /* the open space at the hand, the window sized to it down to the smallest of use, as near the spot as it fits */
      const p = { x: clamp(pt.x, L, R), y: clamp(pt.y, top, bot) };
      let best = null;
      clearings(ws, p, L, R, top, bot).forEach((c) => {
        const cw = Math.min(W0, c.R - c.L), ch = Math.min(H0, c.B - c.T);
        if (cw < mw - 0.01 || ch < mh - 0.01) return;
        const x = clamp(spot.x, c.L, c.R - cw), y = clamp(spot.y, c.T, c.B - ch), area = cw * vw * ch * vh, off = Math.abs(x - spot.x) * vw + Math.abs(y - spot.y) * vh;
        if (!best || area > best.area * 1.001 || (area > best.area * 0.999 && off < best.off)) best = { x, y, w: cw, h: ch, area, off };
      });
      if (best) return { x: best.x, y: best.y, w: best.w, h: best.h };
      /* a small nudge of the window itself from where the hand holds it: within NUDGE of its size each way, flush the usual
         gap off a neighbour (just under a window its title bar was let go over); past the view's bottom or right side the
         view comes to it (focusWin), never above or left */
      const dxs = [0], dys = [0];
      wins.forEach((g) => { dxs.push(g.x - GAP_X - raw.x - W0, g.x + g.w + GAP_X - raw.x); dys.push(g.y - GAP_Y - raw.y - H0, g.y + g.h + GAP_Y - raw.y); });
      let near = null;
      dxs.forEach((dx) => dys.forEach((dy) => {
        if (Math.abs(dx) > NUDGE * W0 + 0.01 || Math.abs(dy) > NUDGE * H0 + 0.01) return;
        const r = { ...raw, x: raw.x + dx, y: raw.y + dy }, cost = Math.abs(dx) * vw + Math.abs(dy) * vh;
        if ((near && near.cost <= cost) || r.x < L - 0.01 || r.y < top - 0.01 || pad(r)) return;
        near = { r, cost };
      }));
      if (near) return near.r;
      /* in a gap between two windows, side by side or one over the other (owner 23:57: "dropped in a gap, room is made"):
         beside the near one, level with it as far as the view allows, the usual gap from it, and what is past it in its
         way makes way, all that way; the near one never moves, so nothing jumps over the new window (flows, batch 8).
         Only where it fits in the view there and all in its way is past the near one; else the push below. */
      const bare = !wins.some((g) => pt.x > g.x && pt.x < g.x + g.w && pt.y > g.y && pt.y < g.y + g.h);
      const gap = bare && typeof h.moveWindows === 'function' && between(ws, p);
      if (gap) {
        const X = gap.axis === 'x', n = gap.near;
        const r = X ? { x: n.x + n.w + GAP_X, y: clamp(n.y, top, bot - H0), w: W0, h: H0 } : { x: clamp(n.x, L, R - W0), y: n.y + n.h + GAP_Y, w: W0, h: H0 };
        const fits = X ? r.x >= L - 0.01 && r.x + r.w <= R + 0.01 : r.y >= top - 0.01 && r.y + r.h <= bot + 0.01;
        const past = wins.filter((g) => r.x < g.x + g.w + GAP_X - 0.05 && g.x < r.x + r.w + GAP_X - 0.05 && r.y < g.y + g.h + GAP_Y - 0.05 && g.y < r.y + r.h + GAP_Y - 0.05)
          .every((g) => (X ? g.x >= n.x + n.w - 0.05 : g.y >= n.y + n.h - 0.05));
        const keep = here(ws).find((o) => { const g = h.geo(o); return g.x === n.x && g.y === n.y && g.w === n.w && g.h === n.h; });
        const Rg = fits && past ? makeRoom(ws, r, keep, X ? 'x' : 'y', X ? 'x' : 'y') : null;
        if (Rg && Rg.ok) return dry ? r : settle4(ws, Rg, r);
      }
      /* let go over a window (lead 19:2x, batch 9): the row keeps its order. The hand on its right half: beside it on the
         right; on its left half: in its place, it moving right. Level with it and as wide as the view allows, down to the
         smallest of use; it and what is past it in its way move right, all that way, and a row below reaching under it
         moves down, so nothing jumps over the new window. Only where nothing above reaches into it; beside it that
         failing, in its place; else the push. */
      const U = !bare && typeof h.moveWindows === 'function' && wins.find((g) => pt.x > g.x && pt.x < g.x + g.w && pt.y > g.y && pt.y < g.y + g.h);
      if (U) {
        const y = clamp(U.y, top, bot - H0), keepU = here(ws).find((o) => { const g = h.geo(o); return g.x === U.x && g.y === U.y && g.w === U.w && g.h === U.h; });
        const at2 = (x) => ({ x, y, w: Math.min(W0, R - x), h: H0 }), its = [at2(Math.max(L, U.x)), null, Math.max(L, U.x)];
        for (const [r, keep, from] of pt.x >= U.x + U.w / 2 ? [[at2(U.x + U.w + GAP_X), keepU, U.x + U.w], its] : [its]) {
          const inWay = wins.filter((g) => r.x < g.x + g.w + GAP_X - 0.05 && g.x < r.x + r.w + GAP_X - 0.05 && r.y < g.y + g.h + GAP_Y - 0.05 && g.y < r.y + r.h + GAP_Y - 0.05);
          /* it, or past where the new one starts: right; else, under its top (a row below reaching under it): down; else no way */
          const dir = (g) => (g === U || g.x >= from - 0.05 ? 'x' : g.y >= r.y + 0.05 ? 'y' : null);
          if (r.w < mw - 0.01 || !inWay.every(dir)) continue;
          const Ru = makeRoom(ws, r, keep, 'x', dir, 'one');
          if (Ru.ok) return dry ? r : settle4(ws, Ru, r);
        }
      }
      /* on bare desktop with no room at the hand for even the smallest window (lead 18:0x, batch 9): the nearest open place
         in view, sized to it down to the smallest of use, and nothing moves; a place past the view does not count */
      if (bare) {
        let close = null;
        clearings(ws, null, L, R, top, vr.y + bottom() * k).forEach((c) => {
          const cw = Math.min(W0, c.R - c.L), ch = Math.min(H0, c.B - c.T);
          if (cw < mw - 0.01 || ch < mh - 0.01) return;
          const x = clamp(spot.x, c.L, c.R - cw), y = clamp(spot.y, c.T, c.B - ch);
          const off = Math.hypot((Math.max(0, x - p.x, p.x - (x + cw)) / 100) * vw, (Math.max(0, y - p.y, p.y - (y + ch)) / 100) * vh), area = cw * vw * ch * vh;
          if (!close || off < close.off - 0.5 || (off < close.off + 0.5 && area > close.area)) close = { r: { x, y, w: cw, h: ch }, off, area };
        });
        if (close) return close.r;
      }
      /* what is directly in its way makes way, right or down; the window itself at the space's start when what it would
         leave there is under half the smallest window, a sliver nothing can use */
      if (typeof h.moveWindows === 'function') {
        const r = { ...spot, x: spot.x - L < (MIN_W / 2 / vw) * 100 * k ? L : spot.x, y: spot.y - top < (MIN_H / 2 / vh) * 100 * k ? top : spot.y };
        let Rm = makeRoom(ws, r, null, null, null, 'rd');
        if (!Rm.ok) Rm = makeRoom(ws, r, null, null);
        if (!Rm.ok) Rm = makeRoom(ws, r, null, 'y', 'y');
        if (Rm.ok) return dry ? r : settle4(ws, Rm, r);
      }
      return openSpot(ws, w, hh, true);
    }
    /* The windows in the way of a rect at (a new window, or one just resized or let go) make way, each its own way by just
       enough to stand the usual gap off it: right for one to its right, down for one below it, never up or left (lead,
       batch 7); one that is neither goes def ('x' or 'y'; none: the shorter way), and with only every one goes that way
       (only a function: the way it gives each). Any ways: a window goes one way only. ways 'four': each goes the shortest of its four ways out, up and left too, so what is pushed moves away from where
       it is pushed (lead 16:1x: a resize let go). ways 'rd' (lead 17:15: a drop or "new ... here"): right or down only;
       of the two, one that keeps its title bar in view if it was and either does, then its own shorter one, unless the
       other moves less than half as much in all (it and what it then runs into), so a whole row is not pushed a page
       width when moving the one down will do. What a moved window then runs into goes the same way by the same amount,
       so rows and columns keep their shape. keep never moves. from: where keep stood before a resize; a window it did not
       come nearer to is left as it is (lead 18:5x: only what this resize newly crowds). ok: nothing is left under at,
       nothing runs into keep, nothing lands on another, nothing is pushed two ways. slide: does it. */
    function makeRoom(ws, at, keep, def, only, ways, from) {
      const four = ways === 'four';
      const { vw, vh } = size(), all = here(ws).filter((o) => o !== keep), geo = new Map(all.map((o) => [o, h.geo(o)])), kg = keep && h.geo(keep);
      const hit = (p, q) => p.x < q.x + q.w - 0.05 && q.x < p.x + p.w - 0.05 && p.y < q.y + q.h - 0.05 && q.y < p.y + p.h - 0.05;
      const pad = (p, q) => p.x < q.x + q.w + GAP_X - 0.05 && q.x < p.x + p.w + GAP_X - 0.05 && p.y < q.y + q.h + GAP_Y - 0.05 && q.y < p.y + p.h + GAP_Y - 0.05;
      const apart = (p, q) => Math.max(((q.x - p.x - p.w) / 100) * vw, ((p.x - q.x - q.w) / 100) * vw, ((q.y - p.y - p.h) / 100) * vh, ((p.y - q.y - q.h) / 100) * vh);
      const asIs = (o) => !!from && apart(at, geo.get(o)) >= apart(from, geo.get(o)) - 0.5;
      const needX = (q) => at.x + at.w + GAP_X - q.x, needY = (q) => at.y + at.h + GAP_Y - q.y;
      const dirOf = (q) => (typeof only === 'function' ? only(q) : only) || (q.y >= at.y + at.h / 2 ? 'y' : q.x >= at.x + at.w / 2 ? 'x' : def || ((needX(q) / 100) * vw <= (needY(q) / 100) * vh ? 'x' : 'y'));
      /* four ways: the move that takes q out of at's way, the gap kept, the shortest on screen */
      const out4 = (q) => [[needX(q), 0], [-(q.x + q.w + GAP_X - at.x), 0], [0, needY(q)], [0, -(q.y + q.h + GAP_Y - at.y)]]
        .reduce((b, m) => (Math.abs(m[0] / 100) * vw + Math.abs(m[1] / 100) * vh < Math.abs(b[0] / 100) * vw + Math.abs(b[1] / 100) * vh ? m : b));
      const moves = new Map(), after = (o) => { const q = geo.get(o), d = moves.get(o); return d ? { ...q, x: q.x + d.dx, y: q.y + d.dy } : q; };
      let torn = false;
      const more = (a, b) => (Math.abs(a) > Math.abs(b) + 0.01 ? a : b);
      /* four ways or right-or-down: a window goes one way only; pushed two ways (or along both axes), there is no such room */
      const push = (o, dx, dy) => {
        // a window pinned in place (arranger.js) never makes way: there is no such room
        if (o.pin) { torn = true; return false; }
        const c = moves.get(o) || { dx: 0, dy: 0 };
        if ((dx && c.dx && Math.sign(dx) !== Math.sign(c.dx)) || (dy && c.dy && Math.sign(dy) !== Math.sign(c.dy))) { torn = true; return false; }
        if (ways && ((dx && c.dy) || (dy && c.dx))) { torn = true; return false; }
        const n = { dx: more(dx, c.dx), dy: more(dy, c.dy) };
        if (Math.abs(n.dx - c.dx) < 0.01 && Math.abs(n.dy - c.dy) < 0.01) return false;
        moves.set(o, n);
        return true;
      };
      /* right or down: what moving o alone that way moves in all, in px on screen (it and what it then runs into) */
      const drag = (o, dx, dy) => {
        const set = new Set([o]);
        for (let grew = true; grew;) {
          grew = false;
          [...set].forEach((p) => {
            const P0 = geo.get(p), P = { ...P0, x: P0.x + dx, y: P0.y + dy };
            all.forEach((n) => { const q = geo.get(n); if (set.has(n) || hit(P0, q) || !pad(P, q) || (dx > 0 ? q.x < P0.x : q.y < P0.y)) return; set.add(n); grew = true; });
          });
        }
        return set.size * ((dx / 100) * vw + (dy / 100) * vh);
      };
      const vr = visible(ws), k = 1 / vr.z, tb = (30 / vh) * 100 * k, x0 = vr.x, x1 = vr.x + vr.w, y1 = vr.y + (vr.h * bottom()) / 100;
      const seen = (r) => r.y >= vr.y - 0.05 && r.y + tb <= y1 + 0.05 && Math.min(r.x + r.w, x1) - Math.max(r.x, x0) >= Math.min(r.w, (120 / vw) * 100 * k) - 0.05;
      const rd = (q, o) => {
        const opts = [[needX(q), 0], [0, needY(q)]].filter(([dx, dy]) => dx > 0.01 || dy > 0.01).map(([dx, dy]) => ({ dx, dy, in: seen({ ...q, x: q.x + dx, y: q.y + dy }), cost: drag(o, dx, dy) }));
        const pool = seen(q) && opts.some((m) => m.in) ? opts.filter((m) => m.in) : opts;
        /* its own shorter move, unless the other drags less than half as much in all (a row pushed a page width) */
        const own = pool.reduce((b, m) => (!b || (m.dx / 100) * vw + (m.dy / 100) * vh < (b.dx / 100) * vw + (b.dy / 100) * vh ? m : b), null);
        return pool.find((m) => m !== own && m.cost < own.cost / 2) || own;
      };
      all.filter((o) => pad(at, geo.get(o)) && !asIs(o)).forEach((o) => {
        const q = geo.get(o);
        if (four) { const [dx, dy] = out4(q); if (Math.abs(dx) + Math.abs(dy) > 0.01) push(o, dx, dy); return; }
        if (ways === 'rd') { const m = rd(q, o); if (m) push(o, m.dx, m.dy); return; }
        const X = dirOf(q) === 'x', need = X ? needX(q) : needY(q);
        if (need > 0) push(o, X ? need : 0, X ? 0 : need);
      });
      for (let grew = true; grew && !torn;) {
        grew = false;
        [...moves.keys()].forEach((p) => {
          const d = moves.get(p), P = after(p), p0 = geo.get(p);
          all.forEach((o) => {
            const q = geo.get(o);
            if (o === p || hit(p0, q) || !pad(P, after(o))) return;
            const dx = (d.dx > 0 && q.x >= p0.x) || (d.dx < 0 && q.x + q.w <= p0.x + p0.w) ? d.dx : 0;
            const dy = (d.dy > 0 && q.y >= p0.y) || (d.dy < 0 && q.y + q.h <= p0.y + p0.h) ? d.dy : 0;
            if (push(o, dx, dy)) grew = true;
          });
        });
      }
      const mvd = [...moves.keys()];
      const ok = !torn && !mvd.some((o) => (kg && hit(after(o), kg)) || hit(after(o), at)) && !all.some((o) => !moves.has(o) && !asIs(o) && hit(at, geo.get(o)))
        && !mvd.some((o) => all.some((p) => p !== o && hit(after(o), after(p)) && !hit(geo.get(o), geo.get(p))));
      const slide = () => {
        const groups = new Map();
        moves.forEach((d, o) => { const k = `${d.dx.toFixed(3)},${d.dy.toFixed(3)}`; if (!groups.has(k)) groups.set(k, { d, list: [] }); groups.get(k).list.push(o); });
        groups.forEach(({ d, list }) => h.moveWindows(ws, list, d.dx, d.dy, true));
      };
      return { moves, ok, slide };
    }
    /* After w is resized (or let go), the windows it now covers or comes within the usual gap of make way, w staying as it
       is (lead, batch 7: "the never-cover rule applies when you let go"): what you push moves away from the edge you push,
       on all four edges (lead 16:1x, batch 8), each by just enough and what it runs into the same way (makeRoom, four
       ways), the space growing at its start where that goes past it (room), nothing else moving on screen. Where that
       cannot clear w, right or down as before; else they all go down past it. from: w before the resize, so only what it
       came nearer to moves. Returns how many moved; dry: only counts. */
    function clear(ws, w, dry, from) {
      if (typeof h.moveWindows !== 'function') return 0;
      const r = h.geo(w), at = { x: r.x, y: r.y, w: r.w, h: r.h };
      let R = makeRoom(ws, at, w, null, null, 'four', from);
      if (!R.ok) R = makeRoom(ws, at, w, null, null, null, from);
      if (!R.ok) R = makeRoom(ws, at, w, 'y', 'y', null, from);
      if (!R.ok) return 0;
      if (!dry) settle4(ws, R, at);
      return R.moves.size;
    }
    /* Does R's moves, after growing the board at its start (left or top) by what any of them, or the rect at, goes past it:
       every window of the board and the view move by that much together, so nothing moves on screen; then the moved
       windows slide. Returns at where it is after the growing. */
    function settle4(ws, R, at) {
      const ends = [...R.moves].map(([o, d]) => { const g = h.geo(o); return { x: g.x + d.dx, y: g.y + d.dy }; }).concat(at ? [at] : []);
      const gx = Math.max(0, SIDE - Math.min(SIDE, ...ends.map((e) => e.x))), gy = Math.max(0, TOP - Math.min(TOP, ...ends.map((e) => e.y)));
      if (!gx && !gy) { R.slide(); return at; }
      ws.pan = (ws.pan || 0) + gx;
      ws.panY = (ws.panY || 0) + gy;
      h.moveWindows(ws, [...ws.windows, ...ws.closed], gx, gy, false);
      /* the moved windows slide once the held move has drawn without sliding */
      requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(R.slide)));
      return at && { ...at, x: at.x + gx, y: at.y + gy };
    }
    /* A new window beside w (owner 12:39, "add a new page just like side by side to it"; lead 13:1x), on side 'right',
       'left', 'above' or 'below'. split: the two share w's own rectangle, half each, and nothing else moves; null when a
       half would be under MIN_W (a page: PAGE_W) x MIN_H at actual size.
       Otherwise it is w's size, flush on that side the usual gap away. Only the windows in its way make way, each its
       own way by just enough (makeRoom: right or down, never up or left), and what they run into the same way; w never
       moves. Where the new window or they would go left of the space's start or above its top, the space grows there by
       what is missing. Returns { at, own }: where the new window goes
       and, for a split, w's. dry: only says where, moving nothing; its at is where the new window shows before the view
       comes to it, in the coordinates of now (the same as at unless the space grows). dims: the new window's own size
       ({ w, h } in %) for one that is not w's size, such as a page opened from a terminal's link (lead, batch 7). */
    function beside(ws, w, side, split, dry, dims) {
      const r0 = h.geo(w), g = { x: r0.x, y: r0.y, w: r0.w, h: r0.h }, X = side === 'left' || side === 'right', fwd = side === 'right' || side === 'below', { vw, vh } = size();
      const G = X ? GAP_X : GAP_Y, a0 = X ? g.x : g.y, len = X ? g.w : g.h, put = (r, a, l) => (X ? { ...r, x: a, w: l } : { ...r, y: a, h: l });
      if (split) {
        const half = (len - G) / 2;
        if ((half / 100) * (X ? vw : vh) < (X ? (w.type === 'page' ? PAGE_W : MIN_W) : MIN_H)) return null;
        const first = put(g, a0, half), second = put(g, a0 + half + G, half);
        return fwd ? { at: second, own: first } : { at: first, own: second };
      }
      /* dims: a size of its own ({ w, h } in %) instead of w's, its top (or left side) level with w's */
      const sz = dims ? { w: dims.w, h: dims.h } : { w: g.w, h: g.h }, nl = X ? sz.w : sz.h;
      const at = { ...put(g, fwd ? a0 + len + G : a0 - G - nl, nl), ...(X ? { h: sz.h } : { w: sz.w }) }, all = here(ws).filter((o) => o !== w);
      /* the way for one in the way that is neither right of it nor below it: along the side (right beside it, down under
         it; for the left side down, for the top right, as back toward w is no way) */
      const R = makeRoom(ws, at, w, side === 'right' || side === 'above' ? 'x' : 'y'), moves = R.moves, mvd = [...moves.keys()];
      if (!R.ok) return { at: makeWay(ws, { ...at, x: Math.max(SIDE, at.x), y: Math.max(TOP, at.y) }, dry), moved: all.length };
      const gx = Math.max(0, SIDE - at.x), gy = Math.max(0, TOP - at.y);
      const to = { ...at, x: at.x + gx, y: at.y + gy }, v = view(ws);
      /* The space grows as room at the left does: the view moves with it, so nothing moves on screen until the view comes
         to the new window. At actual size the view cannot sit lower than the space reaches, so where the space is too
         short below, what is there slides down instead. */
      const low = Math.max(100, Math.max(to.y + to.h, ...here(ws).map((o) => { const q = h.geo(o), d = moves.get(o); return q.y + q.h + (d ? d.dy : 0) + gy; })) + 100 - bottom());
      const holdY = gy > 0 && (v.z !== 1 || (v.y / vh) * 100 + gy <= Math.max(0, low - 100 / v.z) + 0.01);
      /* moved: how many windows move (all of them when the space grows), so a caller can pick the side that moves none */
      if (dry) return { at: { ...at, y: holdY || !gy ? at.y : to.y }, moved: gx || gy ? all.length + 1 : mvd.length };
      const slide = R.slide;
      if (gx || gy) {
        if (gx && ws.roomRight) ws.roomRight += gx;
        if (gx) ws.pan = (ws.pan || 0) + gx;
        if (holdY) ws.panY = (ws.panY || 0) + gy;
        const held = gx > 0 || holdY;
        h.moveWindows(ws, [...ws.windows, ...ws.closed], gx, gy, !held);
        /* the windows in the way slide once the held move has drawn without sliding */
        if (mvd.length && held) requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(slide)));
        else slide();
      } else slide();
      return { at: to };
    }
    /* The second press of a double-click between two windows. Let go: the far one (right, or lower) makes way by its own
       width or height, so a window like it fits between them. Held and dragged: the room follows the pointer, wider or
       back down to the usual gap, and stays where you let go. */
    function startRoom(e, ws, sec) {
      if (typeof h.moveWindows !== 'function') return false;
      const p = toSpace(ws, e.clientX, e.clientY), b = between(ws, p);
      if (!b) return false;
      const X = b.axis === 'x', m = inWay(ws, b.axis, X ? p.x : p.y, 1, X ? p.y : p.x, X ? p.y : p.x);
      if (!m.length) return false;
      e.preventDefault();
      stopFling();
      const a0 = (r) => (X ? r.x : r.y), a1 = (r) => (X ? r.x + r.w : r.y + r.h);
      const b0 = (r) => (X ? r.y : r.x), b1 = (r) => (X ? r.y + r.h : r.x + r.w);
      let least = Infinity;
      m.forEach((q) => here(ws).forEach((s) => {
        if (m.includes(s)) return;
        const Q = h.geo(q), S = h.geo(s);
        if (a1(S) <= a0(Q) + 0.05 && b0(S) < b1(Q) - 0.05 && b0(Q) < b1(S) - 0.05) least = Math.min(least, a0(Q) - a1(S) - (X ? GAP_X : GAP_Y));
      }));
      const lo = -Math.max(0, least === Infinity ? 0 : least), z = view(ws).z, sx = e.clientX, sy = e.clientY;
      let d = 0, pulled = false;
      h.busy(true);
      const move = (ev) => {
        const px = X ? ev.clientX - sx : ev.clientY - sy;
        if (!pulled && px === 0) return;
        if (!pulled) sec.style.cursor = X ? 'col-resize' : 'row-resize';
        pulled = true;
        const nd = Math.max(lo, (px / z / (X ? size().vw : size().vh)) * 100);
        if (Math.abs(nd - d) < 0.01) return;
        h.moveWindows(ws, m, X ? nd - d : 0, X ? 0 : nd - d);
        d = nd;
      };
      const up = (ev) => {
        sec.style.cursor = '';
        h.busy(false);
        if (!pulled && ev.type === 'pointerup') h.moveWindows(ws, m, X ? b.far.w + GAP_X : 0, X ? 0 : b.far.h + GAP_Y, true);
        sizeCanvas(ws);
        h.changed(ws);
      };
      follow(e, sec, move, up, up);
      return true;
    }

    /* ---------- four fingers: the next or previous workspace; with Shift, the next or previous one in its tree ---------- */
    /* A sideways swipe moves what is on screen and what is beside it with the fingers, as macOS moves its Spaces
       (owner, Nov 2 14:1x): every step of the fingers' travel 1:1 on screen, the momentum after they lift too. Each
       workspace, at any depth of the tree, is a board of its own on the strip: kind 'ws' goes to the top-level workspace
       beside (where it was last), kind 'space' to the next or previous workspace of the tree on screen, depth first
       (owner: "the only link to the major workspace is the two swipe to go there"). app.js says which one is beside
       (h.beside) and draws it beside the one on screen for the swipe (h.place), wherever it sits on the strip. Let go
       (the fingers lift, or no travel for SWIPE_END_MS, or a forward flick's momentum dies out), it completes past half
       the view, or after a flick of FLICK or faster not pulled back, going on at the speed it had; else it goes back.
       Reaching the next one completes it at once. With none beside that way (a workspace with nothing inside it, the
       first or last one, a pop-out with nothing else in it) it pulls at most SWIPE_RUB and goes back, never to another
       top-level workspace (owner: two swipes in a workspace with no sub-workspaces "still switched between actual
       different workspaces. wtf"). One step at most per gesture; a gesture that goes on by event time after it went
       back picks up again. */
    let slide = null, touch = { n: 0, t: -Infinity, travel: false, was: 0, pinchBy: '' }, touchHeld = false, touchFree = 0;
    const warned = new Set();
    const warnOnce = (k, msg) => { if (!warned.has(k)) { warned.add(k); console.error(msg); } };
    const strip = () => (typeof h.track === 'function' ? h.track() : null);
    const ease = (p) => 1 - Math.pow(1 - p, 3);
    const slides = () => typeof h.beside === 'function' && typeof h.place === 'function' && typeof h.goWs === 'function' && typeof h.stripAt === 'function' && !!strip();
    /* kind: 'ws' (four fingers) or 'space' (Shift + four). */
    function slideStart(ws, kind) {
      slide = { kind, ws, gest, dir: 0, to: undefined, off: 0, shown: 0, v: 0, fwd: 0, lt: 0, late: 0, dying: 0, timer: 0, raf: 0, going: false, placed: null };
      // the same gesture again after a let-go that took it back (its wheels came late): its last event time and speed go on
      if (gest && gest.carry) Object.assign(slide, gest.carry);
      const el = strip();
      if (el) el.style.willChange = 'transform';
      if (!slides()) warnOnce('slides', 'app.js does not pass track, beside, place, stripAt and goWs, so four fingers cannot move between workspaces');
    }
    /* Toward dir: the one beside that way, drawn beside the one on screen. */
    function slideAim(s, dir) {
      if (s.placed) { h.place(s.placed, 0); s.placed = null; }
      s.dir = dir;
      s.to = dir && slides() ? h.beside(s.kind, s.ws, dir) || undefined : undefined;
      if (s.to !== undefined) { h.place(s.to, dir); s.placed = s.to; }
    }
    /* Where it is drawn: the strip, by how far the fingers have taken it. */
    function slidePaint(s) {
      const t = strip();
      if (!t || typeof h.stripAt !== 'function') return;
      t.style.transition = 'none';
      t.style.transform = `translateX(calc(${-h.stripAt(s.ws) * 100}% + ${-s.shown}px))`;
    }
    function slideDraw(s) {
      const { vw } = size(), a = Math.abs(s.off);
      s.shown = s.to === undefined ? (Math.sign(s.off) * SWIPE_RUB * a) / (a + SWIPE_RUB * 1.5) : clamp(s.off, -vw, vw);
      slidePaint(s);
    }
    /* One step of the swipe: dx px at event time t. */
    function slideMove(s, dx, t) {
      if (s.going) return;
      const dt = s.lt ? t - s.lt : 0;
      s.lt = t;
      s.late = Math.max(0, performance.now() - t);
      if (dt > 0) { const v = dx / Math.max(dt, 4); s.v = s.v ? 0.5 * s.v + 0.5 * v : v; }
      s.off += dx;
      const dir = Math.sign(s.off);
      if (dir && dir !== s.dir) slideAim(s, dir);
      if (Math.sign(s.v) === s.dir) s.fwd = Math.max(s.fwd, Math.abs(s.v));
      else if (Math.abs(s.v) > 0.05) { s.fwd = 0; s.dying = 0; }
      if (s.to !== undefined && Math.abs(s.off) >= size().vw) { slideGo(s, true); return; }
      slideDraw(s);
      clearTimeout(s.timer);
      /* by event time: the latest step coming late (a loaded machine) gives it as much longer, not the gesture's latest
         ever (lead, Nov 2 19:1x: that held the board up to a second after the fingers lifted), and it is checked in a
         frame, before which the page is handed any wheels already waiting; fingers still down hold it (their lift lets
         go, as in macOS Spaces) */
      const at = s.lt;
      s.timer = setTimeout(() => requestAnimationFrame(() => { if (s.lt === at && !(s.byTouch && touch.n >= 3)) slideLetGo(s, s.fwd >= FLICK); }), SWIPE_END_MS + Math.min(s.late, 1000));
      /* a forward flick slowing to nothing: its momentum dying out, or fingers about to come back; after DYING_MS of
         event time without coming back, it was the momentum, and the switch goes on from here */
      if (s.to !== undefined && s.fwd >= FLICK && Math.abs(s.v) < FLICK / 6 && !(s.byTouch && touch.n >= 3)) {
        if (!s.dying) s.dying = t;
        else if (t - s.dying >= DYING_MS) slideLetGo(s, true);
      } else s.dying = 0;
    }
    /* Let go: on past half the view, or after a flick not pulled back since (flicked), else back. */
    function slideLetGo(s, flicked) {
      if (slide !== s || s.going) return;
      slideGo(s, s.to !== undefined && (Math.abs(s.off) >= size().vw / 2 || flicked));
    }
    /* On to the one beside (done) or back, from where it is drawn at the speed it had; the rest of the gesture's
       steps go nowhere while it moves. */
    function slideGo(s, done) {
      clearTimeout(s.timer);
      s.going = true;
      s.goingOn = done;
      if (s.gest) s.gest.done = true;
      const from = s.shown, to = done ? s.dir * size().vw : 0, dist = Math.abs(to - from);
      const ms = dist < 0.5 ? 0 : s.quick ? 160 : clamp((3 * dist) / Math.max(Math.abs(s.v), 0.8), 140, done ? 380 : 320), t0 = performance.now();
      const frame = (now) => {
        if (slide !== s) return;
        if (h.current() !== s.ws) { slideEnd(s, false); return; }
        const p = ms ? clamp((now - t0) / ms, 0, 1) : 1;
        s.shown = from + (to - from) * ease(p);
        slidePaint(s);
        if (p < 1) s.raf = requestAnimationFrame(frame);
        else slideEnd(s, done);
      };
      s.raf = requestAnimationFrame(frame);
    }
    /* The one beside becomes the one on screen exactly where it is drawn, or the one on screen is alone again. */
    function slideEnd(s, done) {
      cancelAnimationFrame(s.raf);
      clearTimeout(s.timer);
      if (slide === s) slide = null;
      const g = s.gest;
      if (g) {
        if (done) { g.switched = true; g.last = Math.max(g.last, performance.now()); } else if (!g.switched) { g.done = false; g.carry = { lt: s.lt, v: s.v, fwd: s.fwd }; }
      }
      const t = strip();
      if (t) t.style.willChange = '';
      if (typeof h.goWs === 'function') h.goWs(done && s.to !== undefined ? s.to : s.ws, { still: true });
      if (s.placed) { h.place(s.placed, 0); s.placed = null; }
    }
    /* Anything else that takes the space (a press, a pinch) ends a swipe where it is going. */
    function slideStop() {
      const s = slide;
      if (!s) return;
      slideEnd(s, s.going && s.to !== undefined && Math.abs(s.shown) > size().vw / 2);
    }
    /* The trackpad's touch count from the native stream: while three or more fingers are down, pages are covered so
       their wheels come here and nothing scrolls under them; the fingers lifting let a swipe go at once. travel: the
       touches' own sideways px since the last report, which the fingers then follow instead of the wheels. Three move
       the spaces of the workspace, WS_FINGERS the workspaces. pinch: three fingers spread (above 1) or closed by that
       ratio since the last report, at x, y (the pointer, in this window's px); it zooms the space there as a pinch's
       wheels would. A touch's pinch is the stream's or the wheels', whichever came first (pinchBy), never both, and a
       touch that pinched steps and pans nothing after. */
    function fingers(n, t, travel, pinch, x, y, pan, shift, step) {
      const was = touch.n, same = n >= 3 && was >= 3;
      touch = { n, t, travel: Number.isFinite(travel), was: n >= 3 ? n : was >= 3 ? was : 0, pinchBy: same ? touch.pinchBy : '', shift: !!shift };
      if (n < 3) { threeSince = 0; pinchWait = 1; }
      else if (!threeSince) threeSince = t;
      if (n >= 3) {
        clearTimeout(touchFree);
        if (!touchHeld) { touchHeld = true; h.busy(true); }
        if (pinch > 0) {
          // The stream reports a pinch only of three or more fingers, so it is the space's once three have been down
          // PINCH_HOLD_MS; what they pinched before that waits and goes with the first zoom, so a small quick pinch is
          // not lost (owner, Nov 10: "a three finger pinch over and over again slightly, zero responsiveness": the
          // first events of a quick pinch used to latch it as a window's pinch, which then zoomed nothing).
          pinchWait *= pinch;
          if (touch.pinchBy !== 'wheel' && threeSince > 0 && t - threeSince >= PINCH_HOLD_MS) {
            touch.pinchBy = 'stream';
            zoomAt(-100 * PINCH_GAIN * Math.log(pinchWait), x, y, t, 'stream');
            pinchWait = 1;
          }
        }
        // a pinch is a pinch: a touch that pinched never moves the board, however far the hand drifts as it spreads
        if (n === 3 && pan && !touch.pinchBy) panFingers(pan.dx, pan.dy, t);
        else if (n >= WS_FINGERS && step && !touch.pinchBy) stepTo(shift ? 'space' : 'ws', step);
      } else if (was >= 3) {
        // three fingers let go: the board shows the rest of their move on the next frames, then glides on (panFrame)
        if (pan3) pan3.lifted = t;
        step4 = null;
        if (slide && slide.byTouch) slideLetGo(slide, slide.fwd >= FLICK);
        // the stream's pinch has no reports after its fingers lift: it ends now (a wheels' pinch waits for its last wheels)
        if (pinching && !pinching.over && pinching.by === 'stream') endPinch();
        touchFree = setTimeout(() => { if (touchHeld && touch.n < 3) { touchHeld = false; h.busy(false); } }, GAP_MS);
      }
    }
    /* Three fingers move around the space (owner, Nov 9 note: "the whole three fingers swiping and movement for moving
       around the workspace"), 1:1 with the fingers in any direction, gliding on when they lift fast; never past what is
       in the space (it keeps to the board as two-finger pans did, so it adds no room: owner, "a three finger swipe keeps
       adding an infinite amount of spaces"). dx, dy: the fingers' travel in px on screen since the last report. */
    let pan3 = null;   // while three fingers move the board: see panFingers
    const RESAMPLE_MIN = 8, RESAMPLE_MAX = 40;   // ms: the least and most each frame shows the fingers behind it
    /* How far behind each frame the board shows where the fingers were: far enough that nearly every frame (nine in ten)
       falls between two reports that have come in, so it is drawn from them rather than guessed. It is the 90th
       percentile, over the last REACH_N reports, of how long after one report's touch the next one came in: the gap
       between reports plus how much later than the quickest the next was delivered. The owner's reports came every 12 to
       32 ms and up to 20 ms late (Nov 10), not the 8 ms this was first set for, so most frames ran past the last report
       and the board held, then jumped. */
    let resample = 16;
    const reach = [], REACH_N = 40;
    const PREDICT_MS = 8;    // past the last report, a frame goes on at the fingers' speed at most this long
    const RELEASE_MS = 50;   // a glide's speed: the fingers' over their last this long before they lift
    const RELEASE_STILL_MS = 40;   // fingers that stopped this long before lifting do not glide
    const GLIDE_MIN = 0.1;   // px per ms of the fingers below which a lift does not glide
    const TURN_HOLD_MS = 60; // the fingers going back against the move are shown only once they have for this long
    const AXES = ['x', 'y'];
    /* The fingers' travel in the board's px (x right, y down), along their reports by event time. Each report only adds
       to it; the board is moved once a frame, on requestAnimationFrame, to where the fingers were resample ms before that
       frame (between the two reports around then), as macOS and Chrome resample a scroll to the display: moving the board
       on each report moved it one, two or three reports a frame, unevenly (owner, Nov 10: three fingers "not smooth ...
       clankiness"; measured 24, 24, 72, 24, 12, 12, 36 px a frame for a steady swipe). */
    function panFingers(dx, dy, t) {
      const ws = h.current();
      if (!ws || (!dx && !dy)) return;
      stopFling();
      slideStop();
      if (!pan3 || pan3.ws !== ws || pan3.lifted) {
        // a new touch while the last one's move is still being shown: that one is shown whole at once
        if (pan3) {
          cancelAnimationFrame(pan3.raf);
          const o = pan3, end = (k) => (o.turnT[k] ? o.far[k] : o.at[k]) + o.ease[k];
          const ddx = end('x') - o.shown.x, ddy = end('y') - o.shown.y;
          if (o.ws === ws && (ddx || ddy)) { const v = view(ws), to = keptIn(ws, v, v.x - ddx / v.z, v.y - ddy / v.z); showPan(ws, to.x, to.y, v.z); }
        }
        // the first report carries what the fingers moved since three came down (touch.js holds the move back a moment)
        const t0 = threeSince > 0 && threeSince < t ? Math.max(threeSince, t - 50) : t - 8;
        pan3 = { ws, at: { x: 0, y: 0 }, shown: { x: 0, y: 0 }, samples: [{ t: t0, x: 0, y: 0 }], sx: 0, sy: 0, axis: null, raf: 0, last: t, lifted: 0,
          dir: { x: 0, y: 0 }, far: { x: 0, y: 0 }, farT: { x: t0, y: t0 }, turnT: { x: 0, y: 0 }, ease: { x: 0, y: 0 } };
      }
      // Steadied, as the two-finger pan was (owner, Nov 1 and 2): a move that starts AXIS times more along one axis keeps
      // to that axis, so a hand's wobble does not shake the board, until a step goes clearly more across it than along it
      // (the fingers turned). A move that starts diagonal is free.
      if (pan3.axis === null) {
        pan3.sx += dx;
        pan3.sy += dy;
        if (Math.abs(pan3.sx) + Math.abs(pan3.sy) >= DECIDE_PX * 2) {
          pan3.axis = Math.abs(pan3.sx) > AXIS * Math.abs(pan3.sy) ? 'x' : Math.abs(pan3.sy) > AXIS * Math.abs(pan3.sx) ? 'y' : '';
          dx = pan3.sx;
          dy = pan3.sy;
        } else {
          dx = 0;
          dy = 0;
        }
      } else if (pan3.axis) {
        const across = pan3.axis === 'x' ? dy : dx, along = pan3.axis === 'x' ? dx : dy;
        if (Math.abs(across) > 2 * Math.abs(along) && Math.abs(across) >= DECIDE_PX) pan3.axis = '';
      }
      if (pan3.axis === 'x') dy = 0;
      else if (pan3.axis === 'y') dx = 0;
      // The board moves with the fingers (touch.js turns their travel the way this Mac scrolls): with natural scrolling,
      // fingers up bring what is further down into view, exactly as the two-finger pan did (owner, Nov 10 13:09: three
      // fingers up "to scroll down" went "up and up").
      pan3.at.x += dx;
      pan3.at.y += dy;
      // how long after the last report's touch this one came in (only while the fingers keep moving)
      const prev = pan3.samples[pan3.samples.length - 1];
      if (pan3.real && t - prev.t < 100) {
        reach.push(performance.now() - prev.t);
        if (reach.length > REACH_N) reach.shift();
        resample = clamp(Math.max(...reach), RESAMPLE_MIN, RESAMPLE_MAX);
      }
      pan3.real = true;
      pan3.samples.push({ t, x: pan3.at.x, y: pan3.at.y });
      // The move's way on each axis, its furthest point that way, and a turn back from there. A hand easing back as its
      // fingers lift is a few points against the move in the last tens of ms (owner, Nov 10: a swipe "bounced back"): a
      // turn is shown only once it has lasted TURN_HOLD_MS, so a lift inside that never shows it (panFrame).
      for (const k of AXES) {
        const p = pan3, a = p.at[k];
        if (!p.dir[k]) {
          if (Math.abs(a) >= DECIDE_PX) Object.assign(p, { dir: { ...p.dir, [k]: Math.sign(a) }, far: { ...p.far, [k]: a }, farT: { ...p.farT, [k]: t } });
        } else if (p.dir[k] * a >= p.dir[k] * p.far[k]) {
          p.far[k] = a;
          p.farT[k] = t;
          p.turnT[k] = 0;
        } else if (!p.turnT[k]) {
          p.turnT[k] = t;
        }
      }
      while (pan3.samples.length > 3 && t - pan3.samples[1].t > 250) pan3.samples.shift();
      pan3.last = t;
      if (!pan3.raf) pan3.raf = requestAnimationFrame(panFrame);
    }
    // The fingers' travel at time at: between the two reports around it; past the last, on at their speed for at most
    // PREDICT_MS.
    function travelAt(s, at) {
      const n = s.length, last = s[n - 1];
      if (at >= last.t) {
        const prev = n > 1 ? s[n - 2] : last, span = last.t - prev.t, ahead = Math.min(at - last.t, PREDICT_MS);
        return span > 0 ? { x: last.x + ((last.x - prev.x) / span) * ahead, y: last.y + ((last.y - prev.y) / span) * ahead } : { x: last.x, y: last.y };
      }
      if (at <= s[0].t) return { x: s[0].x, y: s[0].y };
      let i = n - 2;
      while (i > 0 && s[i].t > at) i--;
      const a = s[i], b = s[i + 1], k = (at - a.t) / Math.max(1e-6, b.t - a.t);
      return { x: a.x + (b.x - a.x) * k, y: a.y + (b.y - a.y) * k };
    }
    // The fingers' speed as they lift, px per ms, on each axis: the least-squares slope of their travel over its last
    // RELEASE_MS before they stopped going the move's way (a turn the lift cut short is no part of it), only that way (a
    // hand easing back never sends the board back: owner, Nov 10, "it just bounced back to the right"), and none when
    // the fingers had stopped before lifting.
    function releaseSpeed(p) {
      const v = { x: 0, y: 0 };
      for (const k of AXES) {
        if (!p.dir[k] || (p.axis && p.axis !== k)) continue;
        // a turn the lift cut short was moving the other way up to the lift: the fingers were not still
        const end = p.turnT[k] ? p.farT[k] : p.samples[p.samples.length - 1].t;
        if (p.lifted - end > (p.turnT[k] ? RELEASE_STILL_MS + TURN_HOLD_MS : RELEASE_STILL_MS)) continue;
        const w = p.samples.filter((q) => q.t <= end && end - q.t <= RELEASE_MS);
        if (w.length < 3 || end - w[0].t < 16) continue;
        const mt = w.reduce((s, q) => s + q.t, 0) / w.length, mv = w.reduce((s, q) => s + q[k], 0) / w.length;
        const den = w.reduce((s, q) => s + (q.t - mt) ** 2, 0), slope = den > 0 ? w.reduce((s, q) => s + (q.t - mt) * (q[k] - mv), 0) / den : 0;
        if (Math.sign(slope) === p.dir[k]) v[k] = slope;
      }
      return Math.hypot(v.x, v.y) < GLIDE_MIN ? { x: 0, y: 0 } : v;
    }
    function panFrame(T) {
      const p = pan3;
      if (!p) return;
      p.raf = 0;
      const ws = p.ws;
      if (h.current() !== ws) { pan3 = null; settle(ws); return; }
      // the delay follows resample by at most 1 ms a frame: a jump would show the fingers at an earlier moment than the
      // frame before did (the board held a frame, then took two at once) or skip a stretch of them
      p.delay = p.delay === undefined ? resample : p.delay + clamp(resample - p.delay, -1, 1);
      const last = p.samples[p.samples.length - 1], at = T - p.delay, done = !!p.lifted && at >= last.t;
      // the speed it glides on at, read before a turn the lift cut short is let go
      const sp = done ? releaseSpeed(p) : null;
      const want = done ? { x: p.at.x, y: p.at.y } : travelAt(p.samples, at);
      for (const k of AXES) {
        if (!p.turnT[k]) continue;
        if (done) {
          // the fingers lifted inside a turn: it was the hand easing back, never shown
          p.at[k] = p.far[k];
          want[k] = p.far[k];
          p.turnT[k] = 0;
        } else if (at - p.turnT[k] < TURN_HOLD_MS) {
          want[k] = p.far[k];
        } else {
          // a real turn: the move's way is now back, from here; the board catches up with it over a few frames
          p.ease[k] += p.far[k] - want[k];
          p.dir[k] = -p.dir[k];
          p.far[k] = p.at[k];
          p.farT[k] = p.last;
          p.turnT[k] = 0;
        }
      }
      for (const k of AXES) {
        if (!p.ease[k]) continue;
        want[k] += p.ease[k];
        // once the fingers are off, the frame the glide takes over shows the rest of the catch-up
        p.ease[k] = done || Math.abs(p.ease[k]) < 0.5 ? 0 : p.ease[k] * 0.75;
      }
      // the frame the glide takes over goes as far as the fingers would have by its time (since the last report, or the
      // last frame, whichever is later), so the board never slows for a frame between the move and its glide
      if (sp) for (const k of AXES) want[k] += sp[k] * Math.max(0, at - Math.max(last.t, p.prevAt || -Infinity));
      p.prevAt = at;
      // a frame never moves the board back against the move: only a turn the fingers held (above) does. A guess past the
      // last report that the next report undercuts, or a late report, would otherwise show as a shake.
      for (const k of AXES) if (p.dir[k] && (want[k] - p.shown[k]) * p.dir[k] < 0) want[k] = p.shown[k];
      const dx = want.x - p.shown.x, dy = want.y - p.shown.y;
      p.shown = { x: want.x, y: want.y };
      if (dx || dy) {
        const v = view(ws), to = keptIn(ws, v, v.x - dx / v.z, v.y - dy / v.z);
        showPan(ws, to.x, to.y, v.z);
      }
      if (!sp) { p.raf = requestAnimationFrame(panFrame); return; }
      // the fingers have lifted and the board shows all of their move: it glides on from this very frame, at their speed
      // (the board moves against the view: a view px is a finger px divided by the zoom)
      pan3 = null;
      const v = view(ws);
      if (sp.x || sp.y) startFling(ws, v.x, v.y, -sp.x / v.z, -sp.y / v.z, T);
      else settle(ws);
    }
    /* Where a pan from view v toward (x, y) may go: the space's edges stop at the view's edges, so a pan never shows
       board past what is in the space (owner, Nov 8 note: "it keeps on adding some infinite amount of spaces to the left
       or right"; Nov 29: it still did up and down, when half a view past the windows was allowed on every side). A view
       already further out may still come back in, and does not jump. */
    function keptIn(ws, v, x, y) {
      const { vw, vh } = size(), lim = limits(ws, v.z);
      const bound = (from, to, lo, hi) => (to > from && to > hi ? Math.max(from, hi) : to < from && to < lo ? Math.min(from, lo) : to);
      return { x: bound(v.x, x, toPx(lim.x0, vw), toPx(lim.x1, vw)), y: bound(v.y, y, toPx(lim.y0, vh), toPx(lim.y1, vh)) };
    }
    /* The least and most a space's view (its top left) may be at zoom z, in % of the view at 100%: from the space's start
       (0, or further left where a window starts) to where its end meets the view's right edge, and from its top to where
       its bottom meets the view's bottom. A space no larger than the view stays at its start. */
    function limits(ws, z) {
      const x0 = Math.min(0, contentStart(ws)), y0 = 0, vw = size().vw;
      return { x0, x1: Math.max(x0, spaceEnd(ws) - (seenW(vw) / vw) * 100 / z), y0, y1: Math.max(y0, spaceBottom(ws) - 100 / z) };
    }
    /* Four fingers sideways switch to the workspace beside (with Shift held, the next or previous one in its tree), as soon as
       they have gone STEP_PX one way: a short quick swipe is enough, as macOS's own desktop swipe (owner, Nov 9: "it
       requires me to do a long four finger swipe before it switches"). One switch per touch. */
    let step4 = null;  // { kind, acc, done } for the fingers down now
    function stepFingers(kind, dx) {
      if (!step4 || step4.kind !== kind) step4 = { kind, acc: 0, done: false };
      if (step4.done) return;
      step4.acc += dx;
      if (Math.abs(step4.acc) < STEP * size().vw) return;
      step4.done = true;
      stepTo(kind, Math.sign(step4.acc));
    }
    /* One step to the top-level workspace (kind 'ws') or the workspace of the tree ('space') beside, dir +1 next or -1
       previous, at once. */
    function stepTo(kind, dir) {
      if (!step4) step4 = { kind, acc: 0, done: true };
      step4.done = true;
      const ws = h.current();
      if (!ws) return;
      stopFling();
      slideStop();
      gest = null;
      slideStart(ws, kind);
      const sl = slide;
      sl.quick = true;
      slideAim(sl, dir);
      if (sl.to === undefined) { sl.shown = (dir * SWIPE_RUB) / 3; slidePaint(sl); }
      slideGo(sl, sl.to !== undefined);
    }
    /* Two fingers (wheels) are one gesture with one owner, chosen at its start: three or more fingers down (the touch
       stream) give it to them; else the board (pan), when it started over bare desktop or moves mostly sideways over
       something that cannot scroll that way; else content (a terminal, page or note scrolls as before). The board moves
       with the fingers 1:1 in any direction, and macOS's momentum after they lift carries it on. Steadied: a gesture
       that starts AXIS times more along one axis than the other keeps to that axis, so a hand's wobble does not shake
       the board, until a step moves more across it than along it (the fingers turned); over a window only its sideways
       part moves the board, so up and down stay the window's. The gap that ends a gesture is measured by
       event time, so events that waited behind a slow one stay part of it. bare: the gesture's first event was over
       bare desktop. late: a page's wheel, whose page can tell it used the wheel only after (it scrolled something
       beside the wheel's path, as a spreadsheet does); such a wheel hands the gesture back to the page. Returns whether
       nav took this event. */
    function take(dx, dy, t, canScroll, bare, late) {
      if (touch.n >= 3) {
        if (!touch.travel && !touch.pinchBy && touch.n >= WS_FINGERS && Math.abs(dx) >= Math.abs(dy)) stepFingers(touch.shift ? 'space' : 'ws', dx);
        return true;
      }
      if (!gest || t - gest.last > GAP_MS || gest.owner === 'fingers') {
        if (slide && !slide.going) slideStop();
        gest = { start: t, last: t, sx: 0, sy: 0, travel: 0, owner: '', axis: '', acc: 0, done: false, switched: false, bare: !!bare };
      }
      gest.last = Math.max(gest.last, t);
      gest.travel += Math.abs(dx) + Math.abs(dy);
      if (!gest.owner) {
        gest.sx += dx;
        gest.sy += dy;
        if (Math.abs(gest.sx) + Math.abs(gest.sy) < DECIDE_PX) return Math.abs(dx) > Math.abs(dy) || gest.bare;
        const side = Math.abs(gest.sx) > Math.abs(gest.sy);
        // two fingers are the window's (scroll, a page's back and forward), never the board's, bare board included: three
        // fingers move around the space (owner, Nov 9 note and Nov 10: "two fingers is still being used to move around")
        gest.owner = 'content';
        if (gest.owner === 'content') return false;
        stopFling();
        gest.axis = !gest.bare ? 'x' : Math.abs(gest.sx) > AXIS * Math.abs(gest.sy) ? 'x' : Math.abs(gest.sy) > AXIS * Math.abs(gest.sx) ? 'y' : '';
        dx = gest.sx;
        dy = gest.sy;
      }
      if (gest.owner !== 'pan') return false;
      // a step that moves more across a kept axis than along it, by DECIDE_PX or more, is the fingers turning: free
      const across = gest.axis === 'x' ? dy : dx, along = gest.axis === 'x' ? dx : dy;
      if (gest.bare && gest.axis && Math.abs(across) > Math.abs(along) && Math.abs(across) >= DECIDE_PX) gest.axis = '';
      panBy(gest.axis === 'y' ? 0 : dx, gest.axis === 'x' ? 0 : dy);
      return true;
    }

    let pinchWait = 1;   // a three-finger pinch's ratio not yet applied (before PINCH_HOLD_MS)
    let threeSince = 0;  // when three or more fingers last came down and stayed down (performance clock), 0 under three
    /* A trackpad report's time (t: the touch's own time in epoch ms, from the native module in main) on this page's clock.
       The two clocks drift apart: this page set its own against the wall clock when it loaded, and the owner's ran 34 to
       57 ms behind main's (Nov 10). Taken as it was, every touch was that far in this page's future: three fingers showed
       the board some 50 ms behind them instead of resample ms, by an amount that wandered, and a page's pinch and three
       fingers coming down were compared 50 ms apart. clockOff is the shortest delivery of the last TOOK_N reports (no
       report arrives before its touch; one that was stamped wrong is gone again after TOOK_N), taken as fingers come down
       and kept until they are all off, so the times within one touch never shift against each other. */
    let clockOff = null, clockDown = false;
    const took = [], TOOK_N = 64;
    function touchTime(epoch, n) {
      const own = epoch - performance.timeOrigin;
      took.push(performance.now() - own);
      if (took.length > TOOK_N) took.shift();
      if (clockOff === null || !clockDown) clockOff = Math.min(...took);
      clockDown = n > 0;
      return own + clockOff;
    }
    /* What a pinch at t (performance clock) is for, decided once, at its first event: 'space' only when three or more
       fingers are down as it begins and have been for PINCH_HOLD_MS, else 'win'. A third finger or a thumb grazes the
       trackpad for a few ms as a two-finger pinch begins (the owner's own touches, Nov 8: 7, 8 and 32 ms), and counting
       any three in the moments before made such a pinch the space's: the page zoomed, then the whole workspace (owner,
       Nov 9). Three real fingers are down well before their pinch is (25 measured: 1 under 50 ms). Latched for the whole
       pinch: only no wheel for GAP_MS starts another. With no touch stream (no module) every pinch is the window's. */
    let pinchK = null;   // { kind, last }
    function pinchKind(t) {
      if (pinchK && t - pinchK.last <= GAP_MS) { pinchK.last = Math.max(pinchK.last, t); return pinchK.kind; }
      const three = touch.n >= 3 && threeSince > 0 && t - threeSince >= PINCH_HOLD_MS;
      pinchK = { kind: three ? 'space' : 'win', last: t };
      return pinchK.kind;
    }
    let panSave = 0;
    function panBy(dx, dy) {
      const ws = h.current();
      if (!ws) return;
      const v = view(ws), to = keptIn(ws, v, v.x + dx / v.z, v.y + dy / v.z);
      showPan(ws, to.x, to.y, v.z);
      clearTimeout(panSave);
      panSave = setTimeout(() => settle(ws), GAP_MS);
    }

    /* ---------- pinch: zoom the space around the fingers ---------- */
    /* Chromium hands a trackpad pinch over as ctrl-wheel events, zoom factor exp(-deltaY / 100) per event. The board
       point under the pointer as a pinch begins stays under the pointer for the whole pinch, exactly, as on a Miro board
       (owner, Nov 1 18:53; Dec 18: "zoom into whatever window I'm zooming over, with precision"): pinching in over a
       window brings that window toward full view around that point, and pinching out draws everything toward it, so
       what is in view stays in view. A pointer that moves during the pinch takes the point along. Only the look
       changes: windows keep their layout size, so terminals keep their columns and rows. Nothing holds the zoom during a
       pinch; one that ends within SNAP of 100% settles there, gliding, around the pointer:
       that is the way back to 100%.
       Like a swipe, a pinch is one gesture by event time (t), so events that waited behind a slow frame stay part of it,
       and its end, which saves the view, waits as long again as the last event waited (the stream's ends as its fingers
       lift), and for whatever is held (a window, the desktop) to be let go; once another space is on screen, there is
       nothing to save. */
    /* The space at zoom z, the point px, py of the view (px from its top left) staying put. */
    function zoomAround(ws, z, px, py) {
      const v = view(ws), { vw, vh } = size();
      Object.assign(ws, { zoom: z, pan: toPct(v.x + px / v.z - px / z, vw), panY: toPct(v.y + py / v.z - py / z, vh) });
    }
    /* The space at zoom z with the pinch's board point (ax, ay, px at zoom 1) under its pointer (px, py of the view). */
    function zoomAnchored(ws, p, z) {
      const { vw, vh } = size();
      Object.assign(ws, { zoom: z, pan: toPct(p.ax - p.px / z, vw), panY: toPct(p.ay - p.py / z, vh) });
    }
    /* A pinch's zoom is drawn once a frame: the touch stream reports two or three times a frame, and drawing each one
       laid the board out again each time (6 to 18 ms of every frame on a busy board, Nov 25). */
    let zoomFrame = 0, zoomWs = null;
    function showSoon(ws) {
      zoomWs = ws;
      if (zoomFrame) return;
      zoomFrame = requestAnimationFrame(() => {
        zoomFrame = 0;
        const w = zoomWs;
        zoomWs = null;
        if (!w) return;
        show(w, false, false, true);
      });
    }
    /* by: what drives the pinch, 'stream' (the touches) or 'wheel' (Chromium's). */
    function zoomAt(dy, cx, cy, t, by) {
      const ws = h.current();
      if (!ws) return;
      stopFling();
      slideStop();
      // where the board is on screen and the point under the pointer, read once a pinch (reading it lays the board out)
      if (!pinching || pinching.over || pinching.ws !== ws || t - pinching.last > GAP_MS) {
        const r = vp.getBoundingClientRect(), v = view(ws);
        // three fingers that were moving the board stop where it is shown: from here they pinch
        if (pan3) { cancelAnimationFrame(pan3.raf); pan3 = null; }
        pinching = { ws, last: t, rect: r, ax: v.x + (cx - r.left) / v.z, ay: v.y + (cy - r.top) / v.z };
      }
      const p = pinching, r = p.rect;
      p.by = by;
      p.last = Math.max(p.last, t);
      p.px = cx - r.left;
      p.py = cy - r.top;
      const v = view(ws), z = clamp(Math.exp(Math.log(v.z) - dy / 100), zmin(ws), ZMAX);
      const c = h.canvas(ws);
      if (c && c.style.willChange) c.style.willChange = '';
      zoomAnchored(ws, p, z);
      showSoon(ws);
      const w = view(ws);
      if (grab && grab.ws === ws && (w.z !== v.z || w.x !== v.x || w.y !== v.y)) grab.rebase();
      clearTimeout(pinchTimer);
      pinchTimer = setTimeout(endPinch, 250 + clamp(performance.now() - t, 0, 1000));
    }
    function endPinch() {
      clearTimeout(pinchTimer);
      const p = pinching;
      if (!p || p.over) return;
      // something held (a window, the desktop) is let go first; the pinch's own fingers lifting are not a hold
      if (document.body.classList.contains('busy') && !(touchHeld && touch.n < 3)) { pinchTimer = setTimeout(endPinch, 250); return; }
      p.over = true;
      const ws = p.ws, here = !!h.canvas(ws) && h.current() === ws, z = view(ws).z;
      if (here && z !== 1 && Math.abs(Math.log(z)) <= SNAP) {
        zoomAnchored(ws, p, 1);
        setView(ws, view(ws), true);
      } else if (h.canvas(ws)) show(ws, false);
      h.changed(ws);
    }
    /* A pinch (Chromium's ctrl-wheel) zooms the space only with three fingers down (the owner's Miro zoom, MAC_NOTES
       58 a / 60). With two it belongs to what is under them (58 b): over a window it goes to that window as a bubbling
       'flow-pinch' { factor, x, y, t } (factor the zoom ratio of this event; its note or terminal zooms itself; a page
       zooms itself in guest-preload and never sends its pinch here), and over bare desktop it does nothing. A space's
       pinch keeps its last wheels, which can come after the lift, by event time. */
    function pinchAt(e) {
      const dy = e.deltaY * (e.deltaMode === 1 ? 16 : 1);
      const kind = pinchKind(e.timeStamp);
      if (kind === 'space') {
        if (!touch.pinchBy) touch.pinchBy = 'wheel';
        if (touch.pinchBy === 'wheel') zoomAt(dy, e.clientX, e.clientY, e.timeStamp, 'wheel');
        return;
      }
      const win = e.target.closest && e.target.closest('.win');
      if (win) e.target.dispatchEvent(new CustomEvent('flow-pinch', { bubbles: true, detail: { factor: Math.exp(-dy / 100), x: e.clientX, y: e.clientY, t: performance.timeOrigin + e.timeStamp } }));
    }
    vp.addEventListener('wheel', (e) => {
      if (e.ctrlKey) {
        e.preventDefault();
        e.stopPropagation();
        pinchAt(e);
        return;
      }
      if (pinching && e.timeStamp - pinching.last < GAP_MS) return;
      const bare = !!e.target.closest && !e.target.closest('.win, .away') && !!e.target.closest('.ws');
      if (take(e.deltaX, e.deltaY, e.timeStamp, (dir) => scrollsX(e.target, dir, vp), bare)) {
        e.preventDefault();
        e.stopPropagation();
      }
    }, { capture: true, passive: false });

    /* ---------- removing a workspace ---------- */
    /* A workspace as itself or by its index in the list of every workspace. */
    const wsOf = (x) => (typeof x === 'number' ? h.workspaces()[x] : x);
    function removeWorkspace(which) {
      const ws = wsOf(which);
      return ws && typeof h.closeWorkspace === 'function' ? h.closeWorkspace(ws) : false;
    }

    /* ---------- a popped-out workspace lives only in its pop-out ---------- */
    /* In the main window a workspace open in a pop-out, or inside one that is, has no page and no terminal client of its
       own (each page loads once, each terminal has one tmux client) and shows only its name and "in another window"; a
       click brings that window forward. A pop-out takes the workspace it shows and every workspace inside it. */
    let away = new Set();   // ids of the workspaces open in pop-outs
    /* Only once app.js passes release and refresh (its side of this) does a pop-out take a workspace away from here. */
    const awayOn = !h.solo && typeof h.release === 'function' && typeof h.refresh === 'function';
    const lineOf = (ws) => (typeof h.path === 'function' ? h.path(ws) : [ws]);
    /* The workspace whose pop-out holds ws (itself or one it is inside), or null. */
    const holderAway = (ws, set = away) => (awayOn && ws ? lineOf(ws).find((n) => set.has(String(n.id))) || null : null);
    const wsAway = (ws) => !!holderAway(ws);
    const awayEls = new Map();
    function showAway(ws) {
      const c = ws && h.canvas(ws), sec = c && c.parentElement;
      if (!sec) return;
      const on = wsAway(ws);
      let el = awayEls.get(ws.id);
      if (!on) { if (el) el.style.display = 'none'; return; }
      if (!el || el.parentElement !== sec) {
        el = document.createElement('div');
        el.className = 'away';
        el.style.cssText = 'position:absolute;inset:0;z-index:5;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:4px;cursor:pointer;user-select:none;-webkit-user-select:none';
        el.addEventListener('click', () => bringAway(ws));
        sec.appendChild(el);
        awayEls.set(ws.id, el);
      }
      if (el.dataset.name !== ws.name) {
        const line = (text, css) => Object.assign(document.createElement('div'), { textContent: text, style: css });
        el.replaceChildren(line(ws.name, 'color:#cfcfd4;font-size:14px'), line('in another window', 'color:#8d8d93;font-size:12px'));
        el.dataset.name = ws.name;
      }
      el.style.display = 'flex';
    }
    /* Brings forward the pop-out that holds this workspace. */
    function bringAway(ws) {
      const at = holderAway(ws), space = { ws: at ? at.id : ws.id };
      window.flow.focusPopout(space).then((ok) => {
        if (!ok) console.warn(`flow: no window holds ${space.ws} any more, so none came forward`);
      }, (err) => console.error('flow: could not bring the pop-out forward', err));
    }
    function setAway(list) {
      if (!awayOn) return;
      const before = away;
      away = new Set((Array.isArray(list) ? list : []).map((p) => p && p.ws).filter(Boolean).map(String));
      h.workspaces().forEach((ws) => {
        const now = wsAway(ws), then = !!holderAway(ws, before);
        if (now !== then) {
          if (now) ws.windows.forEach((w) => h.release(w));
          h.refresh(ws);
        }
        if (takeBack(ws)) h.changed(ws);
      });
      showAway(h.current());
    }
    /* A workspace's view moves with it between windows. Its pop-out keeps the view it shows as popView (app.js); once the
       workspace is not in a pop-out, that view is its own here. */
    function takeBack(ws) {
      const pv = ws.popView;
      if (!pv || wsAway(ws)) return 0;
      delete ws.popView;
      if (pv.old) return 1;
      Object.assign(ws, viewOf(pv));
      if (h.canvas(ws)) sizeCanvas(ws);
      return 1;
    }
    let ready = Promise.resolve();
    if (awayOn && (!window.flow.popouts || !window.flow.onPopouts)) {
      console.error('flow.popouts is missing (preload), so a popped-out space also stays live in the main window');
    } else if (awayOn) {
      ready = window.flow.popouts().then(setAway, (err) => console.error('flow: could not read which spaces are popped out', err));
      window.flow.onPopouts(setAway);
    }

    return {
      /* geometry app.js calls in place of its own */
      setPan, sizeCanvas, edges, visible, toSpace, bottom, collides, contentStart, contentEnd, freeSpot, openSpot, placeAt, fillRect, ofUse,
      reveal, fitStart, topRow, recover, zoom: (ws) => view(ws).z, edgePan, placeRoom, beside, clear, sideOf,
      cutAt, canCut, addAt, extendRight, undoSpace, spaceUndoReady, spaceAt,
      /* ⌘0 over the board and a two-finger double tap on bare board (app.js routes both): the space back to 100%, gliding,
         the point under at (client px) kept where it is; at null or outside the board, the middle of the view. */
      actualSize: (ws, at) => {
        stopFling();
        const { vw, vh } = size(), r = vp.getBoundingClientRect();
        const on = !!at && at.x >= r.left && at.x < r.right && at.y >= r.top && at.y < r.bottom;
        zoomAround(ws, 1, on ? at.x - r.left : seenW(vw) / 2, on ? at.y - r.top : vh / 2);
        setView(ws, view(ws), true);
        h.changed(ws);
      },
      /* The view glides so box (in % of the view at 100%) shows whole and as large as fits, never past 100%: the overview
         and a group's name (owner Nov 7, image 02-03). One asked-for move, like actualSize; a box smaller than the view is
         centred at 100%. */
      frameTo: (ws, box, margin = 0.05) => {
        if (!box || !(box.w > 0) || !(box.h > 0)) return;
        stopFling();
        const { vw, vh } = size(), sw = seenW(vw), bw = (box.w / 100) * vw, bh = (box.h / 100) * vh;
        const z = clamp(Math.min((sw * (1 - 2 * margin)) / bw, (vh * (1 - 2 * margin)) / bh, 1), zmin(ws), ZMAX);
        const cx = ((box.x + box.w / 2) / 100) * vw, cy = ((box.y + box.h / 2) / 100) * vh;
        setView(ws, { x: cx - sw / z / 2, y: cy - vh / z / 2, z }, true);
        h.changed(ws);
      },
      /* The view of the board on screen to a pan, panY and zoom (the arranger's), gliding when asked. */
      glide: (ws, v, animate) => { stopFling(); const { vw, vh } = size(); setView(ws, { x: toPx(v.pan, vw), y: toPx(v.panY, vh), z: v.zoom }, animate); h.changed(ws); },
      removeWorkspace,
      /* The space on screen as a sheet, in % of the view (what the overview draws), and the overview's way to move over it. */
      sheet: (ws) => ({ w: spaceEnd(ws), h: spaceBottom(ws) }), goTo,
      /* Is this window's workspace open in a pop-out (main window only)? app.js gives it no body and no frame then. */
      away: (ws) => wsAway(ws),
      /* Brings forward the pop-out that holds this window's workspace. */
      focusAway: (ws) => bringAway(ws),
      /* Resolves once the main window knows which workspaces are popped out; app.js awaits it before building windows. */
      ready,
      /* Whether app.js passes release and refresh, so a popped-out workspace lives only in its pop-out. */
      popoutsLive: awayOn,
      /* Whether a gesture nav took (two fingers moving the board, three or four moving spaces or workspaces) still goes
         on at event time t (performance clock): a wheel then belongs to it, not to a page under the fingers. */
      swiping: (t) => touch.n >= 3 || (!!gest && (gest.owner === 'pan' || gest.owner === 'fingers') && t - gest.last <= GAP_MS),
      /* The trackpad from main (touch.js): { n, t, dx, pinch, x, y } n fingers down (0 when lifted) at t epoch ms; dx,
         when the stream has it, the touches' sideways px since the last report (MAC_NOTES 25); pinch, their spread's
         ratio since then, at x, y; pan { dx, dy }, three fingers' travel on screen; shift, Shift held; a { swipe }
         (macOS's own swipe) is the page's now and ignored here. */
      fingers: (f) => {
        if (!f) return;
        const t = Number.isFinite(+f.t) ? touchTime(+f.t, +f.n || 0) : performance.now();
        if (f.swipe) return;
        fingers(Math.max(0, +f.n || 0), t, f.dx === undefined || f.dx === null ? undefined : +f.dx, +f.pinch || 0, +f.x || 0, +f.y || 0,
          f.pan && (Number.isFinite(+f.pan.dx) || Number.isFinite(+f.pan.dy)) ? { dx: +f.pan.dx || 0, dy: +f.pan.dy || 0 } : null, !!f.shift,
          f.step === 1 || f.step === -1 ? f.step : 0);
      },
      /* A page's wheel event (page.js onWheel): dx, dy in px, t epoch ms, used when the page could use it. behind: the
         page is behind another window; the wheel reached nav from the window itself (app.js backPageWheel sends the page
         a copy), and a sideways swipe there moves to the next space at once, whatever the page does with it: the page
         is brought in front to scroll it sideways. So its report is not used. */
      wheel: (w) => {
        if (!w || w.ctrl || w.behind) return;
        const t = Number.isFinite(+w.t) ? +w.t - performance.timeOrigin : performance.now();
        if (pinching && t - pinching.last < GAP_MS) return;
        take(+w.dx || 0, +w.dy || 0, t, () => !!w.used, false, true);
      },
      /* A page's pinch, from its preload through page.js (onPinch): x, y in this window's CSS px; t epoch ms. Only a
         three-finger pinch zooms the space (MAC_NOTES 60) and this returns true; under two the page zooms itself and this
         returns false (the page takes a pinch it took itself before it reaches here at all). Which a pinch is comes from
         pinchKind, latched once: never from the count at one event alone. */
      pinch: (p) => {
        if (!p) return false;
        const t = Number.isFinite(+p.t) ? +p.t - performance.timeOrigin : performance.now();
        if (pinchKind(t) !== 'space') return false;
        if (!touch.pinchBy) touch.pinchBy = 'wheel';
        if (touch.pinchBy !== 'wheel') return false;
        zoomAt((+p.deltaY || 0) * (p.deltaMode === 1 ? 16 : 1), +p.x || 0, +p.y || 0, t, 'wheel');
        return true;
      },
    };
  }

  window.FlowNav = { mount, viewOf, follow, TOP };
})();

