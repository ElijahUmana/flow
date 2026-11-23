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
