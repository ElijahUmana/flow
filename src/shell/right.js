/* FlowShell.right: the right sidebar, the workspace on screen (owner, Dec 18: "the vertical sidebar on the right shows the
   normal stuff for that workspace (the things for the workspace), and swiping on that sidebar swipes between the
   different sub workspaces"). The mirror of the left sidebar (src/shell.js): hidden until the pointer rests DWELL_MS on
   the window's very right edge, it slides over the board and goes HIDE_MS after the pointer and the keys have left it;
   pinned, it stays beside the board and its width is out of the view's usable part (nav.js insetR, 'shell:right'), so no
   window on the board changes size. Its left edge drags its width; ⌘- ⌘= ⌘0 or a pinch over it zoom only it. Width, zoom
   and pin are kept in ui.right.
   It shows what is in the workspace on screen and nothing else (owner, Dec 18 13:18): a quiet line with its name, then
   its agents, notes, browser and files, drawn by src/sidebar.js (FlowSidebar.attach) with the rows, menus, renames and
   drags they had in the left sidebar. A two-finger sideways swipe over it shows the next or previous workspace of this
   tree, depth first, as Shift + four fingers do. */
(() => {
'use strict';

const W_DEFAULT = 300, W_MIN = 200, W_MAX = 0.5;   // px; W_MAX is of the window's width
const Z_MIN = 0.6, Z_MAX = 2, Z_STEP = 1.1;
const DWELL_MS = 120, HIDE_MS = 280;                // the left sidebar's own, so both edges feel the same
/* The edge strip: the window's last EDGE_PX. A frameless window (Linux, body.frameless) that does not fill the screen
   keeps its last BORDER_PX for resizing and the page never sees the pointer there (measured: test/right-x.mjs), so
   there the strip is the EDGE_PX just inside that border. */
const EDGE_PX = 3, BORDER_PX = 5;
const GAP_MS = 220;                                 // a wheel gesture ends after this long without an event (nav.js GAP_MS)
const SWIPE_FOLLOW = 0.45, SWIPE_MAX = 46;          // the list follows the fingers this much, at most this far (px)
const PIN_SVG = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3"><rect x="1.5" y="2.5" width="13" height="11" rx="2"/><path d="M10 2.5v11"/><path class="fill" d="M10.6 3.1h2.4a1 1 0 0 1 1 1v7.8a1 1 0 0 1-1 1h-2.4z" stroke="none"/></svg>';

const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

let H = null;
let el = null, edge = null, grip = null, nameEl = null, pinBtn = null, list = null;
let open = false, pinned = false, width = W_DEFAULT, zoom = 1;
let sizing = false, lastPt = null, fingers = 0, headOf = '';
let dwellTimer = 0, hideTimer = 0, zoomSave = 0, sizeFrame = 0;

const maxW = () => Math.max(W_MIN, Math.round(innerWidth * W_MAX));
const shownW = () => clamp(width, W_MIN, maxW());
const focusIn = () => !!el && el.contains(document.activeElement);
const menuUp = () => !!document.querySelector('body > .ctx, .wsm');
const busy = () => document.body.classList.contains('busy');
const hits = (r, p) => p.x >= r.left && p.x <= r.right && p.y >= r.top && p.y <= r.bottom;
/* The pointer is on the sidebar: Chromium's hover, or where the pointer was last seen in this document when it has not
   moved since the sidebar slid under it. Leaving it clears lastPt, so a pointer gone into a page (whose moves this
   document never sees) is not taken as still here. */
const pointerOn = () => !!el && (el.matches(':hover') || (!!lastPt && hits(el.getBoundingClientRect(), lastPt)));
/* The pointer or the keys are on it: ⌘- ⌘= ⌘0 and a pinch zoom it then, not the page or the board. */
const here = () => open && (pointerOn() || focusIn());
/* Something in it is being typed in place (a rename): it stays out. */
const typing = () => { const a = document.activeElement; return !!a && el.contains(a) && (a.isContentEditable || a.matches('input, textarea')); };

/* ---------- the frame: shown, pinned, width, zoom ---------- */
function prefs() {
  const r = H.ui.right && typeof H.ui.right === 'object' ? H.ui.right : {};
  pinned = !!r.pinned;
  open = pinned;
  width = Number.isFinite(r.width) ? r.width : W_DEFAULT;
  zoom = Number.isFinite(r.zoom) ? clamp(r.zoom, Z_MIN, Z_MAX) : 1;
}
function keep() {
  clearTimeout(zoomSave);
  zoomSave = 0;
  H.ui.right = { pinned, width: Math.round(width), zoom: Math.round(zoom * 1000) / 1000 };
  H.save();
}
// the inner size, which is current when 'resize' comes (outerWidth can still be the old one on Linux); frameless, they agree
const fillsScreen = () => innerWidth >= screen.availWidth && innerHeight >= screen.availHeight;
const edgeW = () => EDGE_PX + (document.body.classList.contains('frameless') && !fillsScreen() ? BORDER_PX : 0);
function paintFrame() {
  const root = document.documentElement.style, w = shownW();
  edge.style.width = `${edgeW()}px`;
  root.setProperty('--rp-w', `${w}px`);
  root.setProperty('--shell-right', pinned ? `${w}px` : '0px');
  el.style.setProperty('--rp-z', String(zoom));
  el.classList.toggle('on', open);
  el.setAttribute('aria-hidden', open ? 'false' : 'true');
  document.body.classList.toggle('shell-right', open);
  document.body.classList.toggle('shell-right-pinned', pinned);
  pinBtn.classList.toggle('on', pinned);
  pinBtn.title = pinned ? 'unpin: it hides when you leave it' : 'pin: keep it open beside the board';
  edge.hidden = open;
}
function announce() {
  window.dispatchEvent(new CustomEvent('shell:right', { detail: { open, pinned, width: shownW() } }));
}

function show() {
  if (!el) return;
  clearTimeout(hideTimer);
  if (open) return;
  open = true;
  paintFrame();
  paintHead();
  // the list is drawn only while the sidebar is out
  H.render();
  announce();
}
function hide() {
  if (!el || !open) return;
  clearTimeout(hideTimer);
  clearTimeout(dwellTimer);
  dwellTimer = 0;
  const was = pinned;
  open = false;
  pinned = false;
  if (focusIn()) H.focusBoard();
  paintFrame();
  if (was) keep();
  announce();
}
function pin(on) {
  if (!el) return;
  const want = on === undefined ? !pinned : !!on;
  if (want === pinned) return;
  pinned = want;
  if (pinned) show();
  paintFrame();
  keep();
  announce();
  if (!pinned) hideSoon();
}
function toggle() {
  if (open) hide();
  else show();
}

/* Shown by the edge, it stays while the pointer is on it, the keys or a rename are in it, a menu is up, it is being
   sized or a window is carried. */
function hideSoon() {
  clearTimeout(hideTimer);
  if (!open || pinned) return;
  hideTimer = setTimeout(() => {
    if (!open || pinned) return;
    if (sizing || pointerOn() || typing() || menuUp() || H.dragging()) { hideSoon(); return; }
    hide();
  }, HIDE_MS);
}
function reveal() {
  dwellTimer = 0;
  if (open || busy() || !edge.matches(':hover')) return;
  show();
  // a pointer that went on past the edge before the sidebar was in never enters it: it goes again
  hideSoon();
}
/* The very edge, with no button held and no drag of Flow's on (a window carried to the edge pans the board there). */
function arm(e) {
  if (open || busy() || e.buttons) {
    clearTimeout(dwellTimer);
    dwellTimer = 0;
    return;
  }
  if (!dwellTimer) dwellTimer = setTimeout(reveal, DWELL_MS);
}

function zoomStep(dir) {
  const next = dir === 0 ? 1 : zoom * (dir > 0 ? Z_STEP : 1 / Z_STEP);
  // a step across 100% stops there, as a page's zoom does
  setZoom((zoom < 1 && next > 1) || (zoom > 1 && next < 1) ? 1 : next);
}
function setZoom(z) {
  zoom = clamp(z, Z_MIN, Z_MAX);
  if (Math.abs(zoom - 1) < 0.004) zoom = 1;
  el.style.setProperty('--rp-z', String(zoom));
  clearTimeout(zoomSave);
  zoomSave = setTimeout(keep, 300);
}

function startSize(e) {
  if (e.button !== 0) return;
  e.preventDefault();
  grip.setPointerCapture(e.pointerId);
  sizing = true;
  document.body.classList.add('rp-sizing');
  const move = (ev) => {
    width = clamp(innerWidth - ev.clientX, W_MIN, maxW());
    if (!sizeFrame) sizeFrame = requestAnimationFrame(() => { sizeFrame = 0; paintFrame(); });
  };
  const up = () => {
    grip.removeEventListener('pointermove', move);
    grip.removeEventListener('pointerup', up);
    grip.removeEventListener('pointercancel', up);
    cancelAnimationFrame(sizeFrame);
    sizeFrame = 0;
    sizing = false;
    document.body.classList.remove('rp-sizing');
    paintFrame();
    keep();
    announce();
    hideSoon();
  };
  grip.addEventListener('pointermove', move);
  grip.addEventListener('pointerup', up);
  grip.addEventListener('pointercancel', up);
}
function resetWidth() {
  width = W_DEFAULT;
  paintFrame();
  keep();
  announce();
}

/* ---------- its head: the workspace's name, one quiet line ---------- */
function paintHead() {
  const ws = H.node();
  if (!ws || ws.name === headOf) return;
  headOf = ws.name;
  nameEl.textContent = ws.name;
}
/* What app.js calls whenever what is on screen may have changed (syncVisible); the list itself is drawn by sidebar.js
   with the tree. */
function sync() {
  if (el && open) paintHead();
}

/* ---------- two fingers sideways over it: the next or previous workspace of this tree, once a gesture ---------- */
let swipe = null;   // { last, acc, sx, sy, axis, done, back }
function settleList() {
  list.style.transition = 'transform .22s cubic-bezier(.22,.82,.2,1), opacity .22s';
  list.style.transform = '';
  list.style.opacity = '';
}
function onWheel(e) {
  if (e.ctrlKey) {
    // a pinch over it is its own zoom, never the board's or a page's
    e.preventDefault();
    e.stopPropagation();
    setZoom(zoom * Math.exp(-(e.deltaY * (e.deltaMode === 1 ? 16 : 1)) / 100));
    return;
  }
  // three or more fingers are the board's (traversal, four fingers, Shift + four fingers), wherever the pointer is
  if (fingers >= 3) return;
  const t = e.timeStamp;
  if (!swipe || t - swipe.last > GAP_MS) swipe = { last: t, acc: 0, sx: 0, sy: 0, axis: '', done: false, back: 0 };
  swipe.last = Math.max(swipe.last, t);
  const dx = e.deltaX * (e.deltaMode === 1 ? 16 : 1), dy = e.deltaY * (e.deltaMode === 1 ? 16 : 1);
  if (!swipe.axis) {
    swipe.sx += dx;
    swipe.sy += dy;
    if (Math.abs(swipe.sx) + Math.abs(swipe.sy) < 6) { if (Math.abs(dx) > Math.abs(dy)) e.preventDefault(); return; }
    swipe.axis = Math.abs(swipe.sx) > Math.abs(swipe.sy) ? 'x' : 'y';
    if (swipe.axis === 'x') swipe.acc = swipe.sx;
  } else if (swipe.axis === 'x') swipe.acc += dx;
  // up and down scroll the list
  if (swipe.axis !== 'x') return;
  e.preventDefault();
  e.stopPropagation();
  if (swipe.done) return;
  const need = Math.max(60, shownW() * 0.24);
  list.style.transition = 'none';
  list.style.transform = `translateX(${clamp(-swipe.acc * SWIPE_FOLLOW, -SWIPE_MAX, SWIPE_MAX)}px)`;
  list.style.opacity = String(1 - Math.min(0.35, Math.abs(swipe.acc) / need / 3));
  clearTimeout(swipe.back);
  swipe.back = setTimeout(settleList, GAP_MS);
  if (Math.abs(swipe.acc) < need) return;
  swipe.done = true;
  const dir = Math.sign(swipe.acc);
  const went = H.step(dir);
  clearTimeout(swipe.back);
  if (went) paintHead();
  /* what is in the workspace gone to comes in from the side the fingers came from; with none there, it springs back */
  list.style.transition = 'none';
  list.style.transform = `translateX(${went ? dir * SWIPE_MAX : 0}px)`;
  list.style.opacity = went ? '0.4' : '1';
  requestAnimationFrame(() => requestAnimationFrame(settleList));
}

/* ---------- build ---------- */
function build() {
  edge = document.createElement('div');
  edge.className = 'rp-edge';
  el = document.createElement('aside');
  el.className = 'rp';
  el.id = 'rp';
  el.innerHTML = '<div class="rp-grip" title="drag to size, double-click for the usual width"></div>'
    + '<div class="rp-head"><div class="rp-name"></div>'
    + `<button class="rp-pin">${PIN_SVG}</button></div>`
    + '<div class="rp-list" id="rplist" tabindex="-1"></div>';
  document.body.appendChild(edge);
  document.body.appendChild(el);
  const $ = (s) => el.querySelector(s);
  grip = $('.rp-grip');
  nameEl = $('.rp-name');
  pinBtn = $('.rp-pin');
  list = $('.rp-list');

  edge.addEventListener('pointerenter', arm);
  edge.addEventListener('pointermove', arm);
  edge.addEventListener('pointerleave', () => { clearTimeout(dwellTimer); dwellTimer = 0; });
  // a row being dragged brings it out at the edge too, as it does the left sidebar
  edge.addEventListener('dragenter', () => { if (!open && !dwellTimer) dwellTimer = setTimeout(() => { dwellTimer = 0; show(); }, DWELL_MS); });
  edge.addEventListener('dragleave', () => { clearTimeout(dwellTimer); dwellTimer = 0; });
  el.addEventListener('pointerenter', () => clearTimeout(hideTimer));
  el.addEventListener('pointerleave', () => { lastPt = null; hideSoon(); });
  el.addEventListener('dragover', () => clearTimeout(hideTimer));
  el.addEventListener('dragleave', (e) => { if (!el.contains(e.relatedTarget)) hideSoon(); });
  el.addEventListener('focusout', (e) => { if (!el.contains(e.relatedTarget)) hideSoon(); });
  // its buttons act without taking the keys
  el.addEventListener('mousedown', (e) => { if (e.target.closest('button')) e.preventDefault(); });
  document.addEventListener('pointermove', (e) => { lastPt = { x: e.clientX, y: e.clientY }; }, { capture: true, passive: true });
  document.documentElement.addEventListener('pointerleave', () => { lastPt = null; hideSoon(); });
  el.addEventListener('wheel', onWheel, { capture: true, passive: false });
  grip.addEventListener('pointerdown', startSize);
  grip.addEventListener('dblclick', resetWidth);
  pinBtn.addEventListener('click', () => pin());
  window.addEventListener('resize', () => { if (!el) return; paintFrame(); if (pinned) announce(); });
  if (window.flow && window.flow.onFingers) window.flow.onFingers((f) => { fingers = (f && f.n) || 0; });
  // ⌘- ⌘= ⌘0 zoom it while the pointer or the keys are on it. Keys that a page has never come here: those reach it as
  // menu actions (the taker below).
  window.addEventListener('keydown', (e) => {
    if (!e.metaKey || e.ctrlKey || e.altKey || e.isComposing) return;
    const k = e.key.toLowerCase();
    const dir = k === '=' || k === '+' ? 1 : k === '-' || k === '_' ? -1 : k === '0' ? 0 : null;
    if (dir === null || !here()) return;
    e.preventDefault();
    e.stopPropagation();
    zoomStep(dir);
  }, true);
}

/* hooks (app.js init): { ui, save, node() the workspace on screen, step(dir) to the next or previous one of its tree
   (false when there is none), attach(list) and render() its list (sidebar.js), dragging() a window being carried,
   focusBoard() } */
function mount(hooks) {
  if (el) return;
  H = hooks;
  prefs();
  build();
  H.attach(list);
  paintFrame();
  if (open) { paintHead(); H.render(); }
  // the board learns a pin kept from the last run
  announce();
}

const takers = window.FlowShell && Array.isArray(window.FlowShell.takers) ? window.FlowShell.takers : [];
window.FlowShell = Object.assign(window.FlowShell || {}, { takers });
takers.push((action) => {
  if (!el || !here()) return false;
  const dir = { 'page-zoom-in': 1, 'page-zoom-out': -1, 'page-zoom-reset': 0 }[action];
  if (dir === undefined) return false;
  zoomStep(dir);
  return true;
});
window.FlowShell.right = {
  mount, sync, show, hide, toggle, pin,
  isOpen: () => open,
  isPinned: () => pinned,
  width: () => shownW(),
  zoom: () => zoom,
};
})();
