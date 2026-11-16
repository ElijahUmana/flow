/* FlowShell.left: the left sidebar's frame (SHELL.md section 2; owner: "it's only when you actually get to the edge edge
   of the side that the vertical bar shows up", "so immersive without necessarily being in full screen mode").
   Pinned, the sidebar stands at the left and the board sits beside it. Unpinned, it is out of sight and slides over the
   board, which does not move, once the pointer rests DWELL_MS on the window's very left edge (a strip EDGE_PX wide, over
   pages and terminals too), and slides away GRACE_MS after the pointer leaves it. ⌘S (and ⌘\) pins and unpins it.
   Pinned, the board keeps its full width and slides right by the sidebar's width, so no window changes size (a window's
   size is a share of the board's, app.js apply; PRINCIPLES.md A0.1): what is pushed past the window's right edge is
   out of view for nav.js ('shell:left' pinned and width), as the right panel's covered strip is.
   Its right edge drags its width (kept in ui.sbWidth, double-click: the default). With the pointer over it, ⌘- ⌘= ⌘0
   zoom only its list (ui.sbZoom): smaller rows, more of them, same width (owner: "minimize the zoom level of just the
   side bar ... it occupies the same space"). A two-finger sideways swipe over it shows the next or previous top-level
   workspace (owner: "if you swipe over that sidebar it's almost the same as clicking on the next workspace in that
   first hierarchy"). Every change of shown, pinned or width is a 'shell:left' event on window, detail { shown, pinned,
   width }. FlowShell is shared: FlowShell.right is the right panel's. */
(() => {
  'use strict';

  const S = window.FlowShell = window.FlowShell || {};
  const DWELL_MS = 120, GRACE_MS = 280, EDGE_PX = 3, SLOP_PX = 10;
  const DEF_W = 260, MIN_W = 180, MAX_W = 560;
  const ZOOMS = [0.6, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5];
  const GAP_MS = 220;          // a wheel gesture ends after this long without an event, by event time (nav.js GAP_MS)
  const SWIPE_FOLLOW = 0.45, SWIPE_MAX = 46;   // the list follows the fingers this much, at most this far (px)

  let h = null, sb = null, list = null, edge = null, grip = null;
  let pinned = true, revealed = false, held = '', dwell = 0, hideTimer = 0, hiding = false, px = -1, py = -1, fingers = 0;

  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const maxW = () => Math.max(MIN_W, Math.min(MAX_W, Math.round(innerWidth * 0.5)));
  const width = () => clamp(Number(h.ui().sbWidth) || DEF_W, MIN_W, maxW());
  const zoomOf = () => (ZOOMS.includes(Number(h.ui().sbZoom)) ? Number(h.ui().sbZoom) : 1);
  const isShown = () => pinned || revealed;

  function emit() {
    window.dispatchEvent(new CustomEvent('shell:left', { detail: { shown: isShown(), pinned, width: width() } }));
  }
  function paint() {
    const w = width();
    document.documentElement.style.setProperty('--sbw', `${w}px`);
    document.documentElement.style.setProperty('--sbz', String(zoomOf()));
    sb.classList.toggle('pinned', pinned);
    sb.classList.toggle('float', !pinned);
    sb.classList.toggle('shown', isShown());
    document.body.classList.toggle('sb-pinned', pinned);
    edge.classList.toggle('armed', !isShown());
    sb.setAttribute('aria-hidden', isShown() ? 'false' : 'true');
  }
  /* The pointer as last seen anywhere in this document (moves, drags), for the hide check. */
  function inside(x = px, y = py) {
    if (x < 0) return false;
    const r = sb.getBoundingClientRect();
    return x >= r.left - SLOP_PX && x <= r.right + SLOP_PX && y >= r.top && y <= r.bottom;
  }
  /* What keeps a revealed sidebar out even with the pointer away: something in it being typed or renamed, one of its
     menus, a drag that started in it, or a hold (⌘K's search). */
  function keptOut() {
    if (held) return true;
    const a = document.activeElement;
    if (a && sb.contains(a) && (a.matches('input, textarea') || a.isContentEditable)) return true;
    return !!h.keepOut();
  }

  function stay() {
    clearTimeout(hideTimer);
    hiding = false;
  }
  function show() {
    stay();
    if (pinned || revealed) return;
    revealed = true;
    paint();
    emit();
  }
  function hide() {
    stay();
    clearTimeout(dwell);
    dwell = 0;
    if (!revealed) return;
    revealed = false;
    held = '';
    /* keys left in a list that slides away go back to the board */
    const a = document.activeElement;
    if (a && sb.contains(a)) { a.blur(); h.toBoard(); }
    paint();
    emit();
  }
  /* A revealed sidebar goes GRACE_MS after the pointer has left it, unless it is kept out; checked again while kept. */
  function hideSoon(ms = GRACE_MS) {
    stay();
    if (pinned || !revealed) return;
    hiding = true;
    hideTimer = setTimeout(() => {
      hiding = false;
      if (pinned || !revealed) return;
      if (inside()) return;
      if (keptOut()) { hideSoon(300); return; }
      hide();
    }, ms);
  }
  function pin() {
    if (pinned) return;
    pinned = true;
    revealed = false;
    stay();
    h.setPinned(true);
    paint();
    emit();
  }
  function unpin() {
    if (!pinned) return;
    pinned = false;
    /* unpinned under the pointer it stays out until the pointer leaves, as a revealed one */
    revealed = inside();
    h.setPinned(false);
    paint();
    emit();
    if (revealed) hideSoon();
  }
  const toggle = () => (pinned ? unpin() : pin());
  /* Out of sight and unpinned: out for a while, kept by `why` until release(why) (⌘K's search holds it while it has the
     keys). */
  function reveal(why) {
    if (why) held = why;
    show();
  }
  function release(why) {
    if (!why || held === why) held = '';
    if (!inside()) hideSoon();
  }

  function setWidth(w, keep) {
    const v = clamp(Math.round(w), MIN_W, maxW());
    h.ui().sbWidth = v;
    paint();
    if (keep) { h.save(); emit(); }
    return v;
  }
  function zoom(step) {
    const at = ZOOMS.indexOf(zoomOf());
    const next = step === 0 ? 1 : ZOOMS[clamp(at + Math.sign(step), 0, ZOOMS.length - 1)];
    if (next === zoomOf()) return next;
    h.ui().sbZoom = next;
    paint();
    h.save();
    return next;
  }

  /* ---------- the left edge: a strip over everything at the window's very edge, and the pointer anywhere in this
     document (during a window drag the strip gets no events); DWELL_MS there reveals ---------- */
  function atEdge(x) {
    if (isShown() || x >= EDGE_PX) { clearTimeout(dwell); dwell = 0; return; }
    if (dwell) return;
    dwell = setTimeout(() => { dwell = 0; if (px >= 0 && px < EDGE_PX && !isShown()) show(); }, DWELL_MS);
  }
  /* A page (a webview) never tells this document where the pointer is: moved from the sidebar straight onto one, the
     sidebar would never learn it left (its hover, its hide). While the pointer is over the sidebar, pages are covered as
     during a drag (app.css body.sb-hover), so the first move off it lands here. */
  function track(e) {
    if (!sb.contains(e.target)) document.body.classList.remove('sb-hover');
    px = e.clientX;
    py = e.clientY;
    if (!pinned) {
      atEdge(px);
      if (revealed) { if (inside()) stay(); else if (!hiding) hideSoon(); }
    }
  }

  /* ---------- the width: a drag on the right edge ---------- */
  function startResize(e) {
    if (e.button !== 0 || !e.isTrusted) return;
    e.preventDefault();
    e.stopPropagation();
    const x0 = e.clientX, w0 = width();
    sb.classList.add('sizing');
    document.body.classList.add('sb-sizing');
    try { grip.setPointerCapture(e.pointerId); } catch (_) { /* a pointer that ended already */ }
    const move = (ev) => {
      if (ev.pointerId !== e.pointerId) return;
      if (!(ev.buttons & 1)) { end(); return; }
      setWidth(w0 + (ev.clientX - x0));
    };
    const end = () => {
      grip.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up, true);
      window.removeEventListener('pointercancel', up, true);
      grip.removeEventListener('lostpointercapture', end);
      window.removeEventListener('blur', end);
      sb.classList.remove('sizing');
      document.body.classList.remove('sb-sizing');
      setWidth(width(), true);
    };
    const up = (ev) => { if (ev.pointerId === e.pointerId) end(); };
    grip.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up, true);
    window.addEventListener('pointercancel', up, true);
    grip.addEventListener('lostpointercapture', end);
    window.addEventListener('blur', end);
  }

  /* ---------- two fingers sideways over the sidebar: the next or previous top-level workspace, once a gesture ---------- */
  let swipe = null;   // { last, acc, axis, done }
  function onWheel(e) {
    if (e.ctrlKey || fingers >= 3) return;
    const t = e.timeStamp;
    if (!swipe || t - swipe.last > GAP_MS) swipe = { last: t, acc: 0, sx: 0, sy: 0, axis: '', done: false };
    swipe.last = Math.max(swipe.last, t);
    const dx = e.deltaX * (e.deltaMode === 1 ? 16 : 1), dy = e.deltaY * (e.deltaMode === 1 ? 16 : 1);
    if (!swipe.axis) {
      swipe.sx += dx;
      swipe.sy += dy;
      if (Math.abs(swipe.sx) + Math.abs(swipe.sy) < 6) { if (Math.abs(dx) > Math.abs(dy)) e.preventDefault(); return; }
      swipe.axis = Math.abs(swipe.sx) > Math.abs(swipe.sy) ? 'x' : 'y';
      if (swipe.axis === 'x') swipe.acc = swipe.sx;
    } else if (swipe.axis === 'x') swipe.acc += dx;
    if (swipe.axis !== 'x') return;
    e.preventDefault();
    if (swipe.done) return;
    const need = Math.max(60, width() * 0.24);
    list.style.transition = 'none';
    list.style.transform = `translateX(${clamp(-swipe.acc * SWIPE_FOLLOW, -SWIPE_MAX, SWIPE_MAX)}px)`;
    list.style.opacity = String(1 - Math.min(0.35, Math.abs(swipe.acc) / need / 3));
    clearTimeout(swipe.back);
    swipe.back = setTimeout(settleList, GAP_MS);
    if (Math.abs(swipe.acc) < need) return;
    swipe.done = true;
    const dir = Math.sign(swipe.acc);
    const went = h.stepTop(dir);
    clearTimeout(swipe.back);
    /* the list of the workspace gone to comes in from the side the fingers came from; at the end, it springs back */
    list.style.transition = 'none';
    list.style.transform = `translateX(${went ? dir * SWIPE_MAX : 0}px)`;
    list.style.opacity = went ? '0.4' : '1';
    requestAnimationFrame(() => requestAnimationFrame(settleList));
  }
  function settleList() {
    list.style.transition = 'transform .22s cubic-bezier(.22,.82,.2,1), opacity .22s';
    list.style.transform = '';
    list.style.opacity = '';
  }

  /* ---------- keys: ⌘S and ⌘\ pin or unpin; ⌘- ⌘= ⌘0 zoom the list while the pointer is over it. A page that has the
     keys sends them as menu actions, taken the same way (FlowShell.takers, read by app.js's onMenu) ---------- */
  const over = () => isShown() && inside(px, py) && px <= sb.getBoundingClientRect().right;
  function onKey(e) {
    if (!e.metaKey || e.altKey || e.ctrlKey || e.isComposing) return;
    const k = e.key.toLowerCase();
    if (!e.shiftKey && (k === 's' || k === '\\')) {
      e.preventDefault();
      e.stopImmediatePropagation();
      toggle();
      return;
    }
    if (!over()) return;
    const step = k === '-' || k === '_' ? -1 : k === '=' || k === '+' ? 1 : k === '0' ? 0 : null;
    if (step === null) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    zoom(step);
  }
  function taker(action) {
    if (action === 'toggle-sidebar') { toggle(); return true; }
    if (!over()) return false;
    if (action === 'page-zoom-in') { zoom(1); return true; }
    if (action === 'page-zoom-out') { zoom(-1); return true; }
    if (action === 'page-zoom-reset') { zoom(0); return true; }
    return false;
  }

  /* hooks: { sb, list, ui(), save(), pinned(), setPinned(v), stepTop(dir) -> bool, keepOut() -> bool, toBoard() } */
  function mount(hooks) {
    h = hooks;
    sb = h.sb;
    list = h.list;
    pinned = !!h.pinned();
    edge = document.createElement('div');
    edge.className = 'sb-edge';
    edge.id = 'sbedge';
    document.body.appendChild(edge);
    grip = document.createElement('div');
    grip.className = 'sb-grip';
    grip.id = 'sbgrip';
    grip.title = 'drag to resize, double-click for the usual width';
    sb.appendChild(grip);
    sb.style.transition = 'none';
    paint();
    void sb.offsetWidth;
    requestAnimationFrame(() => { sb.style.transition = ''; });

    edge.addEventListener('pointerenter', (e) => { px = e.clientX; py = e.clientY; atEdge(0); });
    edge.addEventListener('pointermove', (e) => { px = e.clientX; py = e.clientY; atEdge(0); });
    edge.addEventListener('pointerleave', (e) => { px = e.clientX; py = e.clientY; if (px >= EDGE_PX) { clearTimeout(dwell); dwell = 0; } });
    document.addEventListener('pointermove', track, { capture: true, passive: true });
    document.addEventListener('dragover', track, { capture: true, passive: true });
    sb.addEventListener('pointerenter', () => { stay(); document.body.classList.add('sb-hover'); });
    sb.addEventListener('pointerleave', (e) => { px = e.clientX; py = e.clientY; if (!inside()) hideSoon(); });
    document.documentElement.addEventListener('pointerleave', () => { px = -1; clearTimeout(dwell); dwell = 0; hideSoon(); });
    window.addEventListener('blur', () => { clearTimeout(dwell); dwell = 0; });
    sb.addEventListener('focusout', () => setTimeout(() => { if (!inside()) hideSoon(); }, 0));
    grip.addEventListener('pointerdown', startResize);
    grip.addEventListener('dblclick', () => setWidth(DEF_W, true));
    sb.addEventListener('wheel', onWheel, { passive: false });
    window.addEventListener('keydown', onKey, true);
    (S.takers = S.takers || []).push(taker);
    if (window.flow && window.flow.onFingers) window.flow.onFingers((f) => { fingers = (f && f.n) || 0; });
    window.addEventListener('resize', () => { if (width() !== Number(h.ui().sbWidth)) paint(); });
    emit();
  }

  S.left = {
    mount, show: () => (pinned ? undefined : show()), hide: () => (pinned ? unpin() : hide()), toggle, pin, unpin, reveal, release,
    isShown, isPinned: () => pinned, width, setWidth: (w) => setWidth(w, true), zoom, zoomLevel: zoomOf, over,
    get mounted() { return !!h; },
  };
})();
