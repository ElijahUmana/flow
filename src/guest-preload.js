'use strict';
// Preload of every page <webview>, set by main in will-attach-webview (a page never gets Flow's own preload). It runs in
// an isolated world and gives the page nothing. A trackpad pinch (a wheel with ctrlKey) the page does not take itself
// zooms inside the page as Chrome's does: it goes to main as 'flow:pinch-page' (below), never to the workspace. To the
// host's <webview> element it reports:
// - 'flow:wheel' { dx, dy, t, used }: the other wheels nav needs (below); every wheel still reaches the page. A sideways
//   swipe the page leaves alone moves Flow to the next sub-workspace (nav). used: the page took the event, something
//   under the pointer can scroll that way, or the page scrolled something sideways during the gesture; t: the event's
//   time in epoch ms.
// - From src/touch.js, 'flow:double-tap' { t }: a two-finger double tap on the trackpad; see TURN_MS below.
// - 'flow:swipe' { dir, p } and 'flow:swipe-end' { dir, go }: a two-finger swipe between pages, its arrow and whether it
//   goes back or forward (swipeWheel below), from the touches src/touch.js sends ('flow:touch' { n, t, x, y }).
// To main: 'flow:page-navigate' { type, url, delta } before each navigation the page starts itself to another
// document, so main can repeat it after the user chose Leave over the page's unsaved-changes guard; 'flow:edited' at the
// owner's first edit in this document (a trusted input event: typing, pasting, cutting, dropping), so a window closing
// asks only pages that can hold the owner's unsaved text. From main: 'flow:zoom' level, this page's own zoom.

const { ipcRenderer, webFrame, contextBridge } = require('electron');

// In an iframe of the page (main.js runs this preload in every frame of a page) only the swipe between pages needs it:
// Chrome's history swiper hears whether a scroll moved anything anywhere in the page, iframes included, and so does the
// page's own frame here (swipeWheel), told through Flow's window (page.js) of each wheel in an iframe (whether the iframe
// cancelled it, whether its way up keeps its overscroll) and of each scroll in one. Nothing else of this preload runs in
// an iframe.
if (window.top !== window) {
  const keepsOverscroll = (path) => path.some((el) => {
    if (!el || el.nodeType !== 1) return false;
    const cs = getComputedStyle(el);
    if (cs.overscrollBehaviorX !== 'none' && cs.overscrollBehaviorX !== 'contain') return false;
    return el === document.documentElement || el === document.body || /^(auto|scroll|hidden|overlay)$/.test(cs.overflowX) || /^(auto|scroll|hidden|overlay)$/.test(cs.overflowY);
  });
  let toldAt = -Infinity;
  window.addEventListener('scroll', () => {
    const now = performance.now();
    if (now - toldAt < 16) return;
    toldAt = now;
    ipcRenderer.sendToHost('flow:sub-scrolled');
  }, { capture: true, passive: true });
  window.addEventListener('wheel', (e) => {
    if (!e.isTrusted) return;
    if (e.ctrlKey) { ipcRenderer.sendToHost('flow:sub-wheel', { pinch: true }); return; }
    const k = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? innerWidth : 1, dx = e.deltaX * k, dy = e.deltaY * k;
    const path = e.composedPath();
    for (const el of [document.body, document.documentElement]) if (el && !path.includes(el)) path.push(el);
    setTimeout(() => ipcRenderer.sendToHost('flow:sub-wheel', { dx, dy, cancelled: e.defaultPrevented, keep: keepsOverscroll(path) }), 0);
  }, { capture: true, passive: true });
  return;
}

ipcRenderer.on('flow:zoom', (_event, level) => webFrame.setZoomLevel(level));

// The camera and microphone the page holds, for the control in its address bar. The guest is sandboxed and isolated, so
// pageMedia runs in the page's own world (contextBridge.executeInMainWorld, before the page's scripts) and wraps
// getUserMedia to keep every stream it hands out; it gives the preload back the functions that tell what is live and stop
// or restore a device, and leaves nothing else in the page. A stopped track ends the camera light at once, the same as
// Chrome's switch; the site's next request is refused by main.
// The wrappers sit where Chrome's own functions are (getUserMedia on MediaDevices.prototype, one RTCPeerConnection that is
// webkitRTCPeerConnection too and its prototype's constructor), with their names, lengths and property attributes, and
// each is a bound function, so its source reads as native code from any frame: bot checks (DataDome, Cloudflare) read
// these. They call only what they took before the page ran, so a page's own wrappers never see them.
function pageMedia() {
  const md = navigator.mediaDevices;
  const MD = window.MediaDevices && window.MediaDevices.prototype;
  if (!md || !MD || typeof MD.getUserMedia !== 'function') return null;
  const { apply, construct, defineProperty: define, getOwnPropertyDescriptor: describe, ownKeys, getPrototypeOf, setPrototypeOf } = Reflect;
  const bind = Function.prototype.bind;
  const then = Promise.prototype.then;
  const getter = (proto, name) => describe(proto, name).get;
  const original = MD.getUserMedia;
  const tracksOf = MediaStream.prototype.getTracks;
  const removeTrack = MediaStream.prototype.removeTrack;
  const addTrack = MediaStream.prototype.addTrack;
  const stopTrack = MediaStreamTrack.prototype.stop;
  const kindOf = getter(MediaStreamTrack.prototype, 'kind');
  const stateOf = getter(MediaStreamTrack.prototype, 'readyState');
  const listen = EventTarget.prototype.addEventListener;
  const add = Set.prototype.add;
  const drop = Set.prototype.delete;
  const each = Set.prototype.forEach;
  const mediaElements = Document.prototype.querySelectorAll;
  const srcObject = describe(HTMLMediaElement.prototype, 'srcObject');
  const play = HTMLMediaElement.prototype.play;
  const disguise = (target, name) => {
    const bound = apply(bind, target, [null]);
    define(bound, 'name', { value: name });
    return bound;
  };
  const got = [];          // { stream, constraints } for every stream the page was handed
  const pcs = new Set();   // every open peer connection, so a device that comes back reaches the call too
  const gum = disguise(function (...args) {
    return apply(then, apply(original, md, args), [(stream) => {
      got[got.length] = { stream, constraints: args[0] || {} };
      return stream;
    }]);
  }, original.name);
  define(MD, 'getUserMedia', { ...describe(MD, 'getUserMedia'), value: gum });

  const Peer = window.RTCPeerConnection;
  let senders = null;
  let senderTrack = null;
  let replaceTrack = null;
  if (typeof Peer === 'function') {
    const pcState = getter(Peer.prototype, 'connectionState');
    senders = Peer.prototype.getSenders;
    senderTrack = getter(RTCRtpSender.prototype, 'track');
    replaceTrack = RTCRtpSender.prototype.replaceTrack;
    const make = function (...args) {
      if (!new.target) return apply(Peer, this, args);
      const pc = construct(Peer, args, new.target);
      apply(add, pcs, [pc]);
      apply(listen, pc, ['connectionstatechange', () => { if (apply(pcState, pc, []) === 'closed') apply(drop, pcs, [pc]); }]);
      return pc;
    };
    make.prototype = Peer.prototype;
    const Wrapped = disguise(make, Peer.name);
    define(Wrapped, 'prototype', describe(Peer, 'prototype'));
    for (const key of ownKeys(Peer)) if (key !== 'length' && key !== 'name' && key !== 'prototype') define(Wrapped, key, describe(Peer, key));
    setPrototypeOf(Wrapped, getPrototypeOf(Peer));
    define(Peer.prototype, 'constructor', { ...describe(Peer.prototype, 'constructor'), value: Wrapped });
    for (const name of ['RTCPeerConnection', 'webkitRTCPeerConnection']) {
      const d = describe(window, name);
      if (d && d.value === Peer) define(window, name, { ...d, value: Wrapped });
    }
  }

  const tracks = (kind, state) => {
    const out = [];
    for (let i = 0; i < got.length; i++) {
      const list = apply(tracksOf, got[i].stream, []);
      for (let j = 0; j < list.length; j++) if ((!kind || apply(kindOf, list[j], []) === kind) && apply(stateOf, list[j], []) === state) out[out.length] = list[j];
    }
    return out;
  };
  const live = () => {
    let camera = false;
    let microphone = false;
    for (const t of tracks(null, 'live')) if (apply(kindOf, t, []) === 'video') camera = true; else microphone = true;
    return { camera, microphone };
  };
  return {
    held: live,
    stop(kind) {
      for (const t of tracks(kind, 'live')) apply(stopTrack, t, []);
      return live();
    },
    // Back on: every stream that lost this device gets a fresh track from the same constraints, in place, and every
    // call that was sending the old one sends the new one. The page keeps its own stream object and needs to do nothing.
    async resume(kind) {
      const key = kind === 'video' ? 'video' : 'audio';
      const open = [];
      apply(each, pcs, [(pc) => { open[open.length] = pc; }]);
      for (const g of got) {
        let old = null;
        for (const t of apply(tracksOf, g.stream, [])) if (!old && apply(kindOf, t, []) === kind && apply(stateOf, t, []) === 'ended') old = t;
        if (!old || !g.constraints[key]) continue;
        let fresh = null;
        for (const t of apply(tracksOf, await apply(original, md, [{ [key]: g.constraints[key] }]), [])) if (!fresh && apply(kindOf, t, []) === kind) fresh = t;
        if (!fresh) continue;
        apply(removeTrack, g.stream, [old]);
        apply(addTrack, g.stream, [fresh]);
        for (const pc of open) {
          for (const sender of apply(senders, pc, [])) {
            if (apply(senderTrack, sender, []) !== old) continue;
            await apply(replaceTrack, sender, [fresh]).catch((e) => console.error(`flow: a call could not take the device back: ${e.message}`));
          }
        }
        for (const el of apply(mediaElements, document, ['video, audio'])) {
          if (apply(srcObject.get, el, []) !== g.stream) continue;
          apply(srcObject.set, el, [g.stream]);
          apply(play, el, []).catch(() => {});
        }
      }
      return live();
    },
  };
}
// Synchronously, before the page's own scripts run, so a site that asks on load is wrapped too.
let media = null;
try {
  media = contextBridge.executeInMainWorld({ func: pageMedia });
} catch (e) {
  console.error(`flow: the camera and microphone control cannot see this page: ${e.message}`);
}
const report = () => ipcRenderer.sendToHost('flow:using', media ? media.held() : { camera: false, microphone: false });
setInterval(report, 1500);
ipcRenderer.on('flow:using-ask', report);
ipcRenderer.on('flow:media-resume', async (_event, device) => {
  const kind = device === 'camera' ? 'video' : device === 'microphone' ? 'audio' : '';
  if (!kind) return;
  if (media) await media.resume(kind);
  report();
});
ipcRenderer.on('flow:media-stop', (_event, device) => {
  const kind = device === 'camera' ? 'video' : device === 'microphone' ? 'audio' : '';
  if (!kind) return;
  if (media) media.stop(kind);
  report();
});

let edited = false;
window.addEventListener('input', (e) => {
  if (edited || !e.isTrusted) return;
  edited = true;
  ipcRenderer.send('flow:edited');
}, { capture: true, passive: true });

// A form post is left out: repeating it would need its data.
navigation.addEventListener('navigate', (e) => {
  if (!e.isTrusted || e.destination.sameDocument || e.formData || e.downloadRequest !== null) return;
  const delta = e.navigationType === 'traverse' && e.destination.index >= 0 && navigation.currentEntry ? e.destination.index - navigation.currentEntry.index : null;
  ipcRenderer.send('flow:page-navigate', { type: e.navigationType, url: e.destination.url, delta });
});

// A pinch over a layer the page puts on top of itself (an image viewer, a dialog) belongs to that layer: once the layer
// goes (taken out, hidden, or fading out), the page goes back to the zoom it had when that pinch began (owner, Nov 10: a
// picture zoomed in Slack's viewer left the whole page zoomed after the viewer closed). A pinch over the page itself
// stays, as in Chrome. A layer: an open <dialog>, a role=dialog or aria-modal element, or a fixed element over half the
// view or more; the nearest one under the fingers.
let zoomLayer = null;   // { el, s, ox, oy, timer, mo }: the layer and the page's scale and place before its pinch began
const PINCH_MAX = 5;    // main.js PINCH_MAX: the most Flow zooms a page, the guest's upper zoom limit
function layerAt(x, y) {
  const W = document.documentElement.clientWidth, H = document.documentElement.clientHeight;
  for (let el = document.elementFromPoint(x, y); el && el !== document.documentElement && el !== document.body; el = el.parentElement) {
    if (el.tagName === 'DIALOG' && el.open) return el;
    const role = el.getAttribute('role');
    if (role === 'dialog' || role === 'alertdialog' || el.getAttribute('aria-modal') === 'true') return el;
    if (getComputedStyle(el).position !== 'fixed') continue;
    const r = el.getBoundingClientRect();
    if (Math.max(0, Math.min(r.right, W) - Math.max(r.left, 0)) * Math.max(0, Math.min(r.bottom, H) - Math.max(r.top, 0)) >= 0.5 * W * H) return el;
  }
  return null;
}
function layerShown(el) {
  if (!el.isConnected || !el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return false;
  const r = el.getBoundingClientRect();
  return r.width > 0 && r.height > 0;
}
// The layer, or a box it is in, has begun to go: it runs a transition or an animation that ends transparent or hidden
// (one inside it, a spinner, is the layer's own business)
function leaving(el) {
  for (let e = el; e && e !== document.documentElement; e = e.parentElement) {
    for (const a of e.getAnimations()) {
      const k = a.effect && typeof a.effect.getKeyframes === 'function' ? a.effect.getKeyframes() : [], end = k[k.length - 1];
      if (end && ((end.opacity !== undefined && +end.opacity <= 0.05) || end.visibility === 'hidden')) return true;
    }
  }
  return false;
}
const layerGoing = (z) => !layerShown(z.el) || leaving(z.el);
function dropZoomLayer() {
  if (!zoomLayer) return;
  clearInterval(zoomLayer.timer);
  zoomLayer.mo.disconnect();
  zoomLayer = null;
}
// The zoomed page's visual viewport is moved to (x, y) of the layout viewport: a fixed-position marker (fixed is in
// layout-viewport coordinates) is brought to the top-left of the view, which moves only the visual viewport. The page
// sees no scroll of its own.
function anchorAt(x, y) {
  const m = document.createElement('div');
  m.style.cssText = `position:fixed;left:${x}px;top:${y}px;width:1px;height:1px;pointer-events:none;visibility:hidden`;
  document.documentElement.appendChild(m);
  m.scrollIntoView({ block: 'start', inline: 'start', behavior: 'instant' });
  m.remove();
}
/* The page back to the zoom it had before the layer's pinch, now: before the next frame is drawn, and before Chromium
   keeps the zoom in a history entry. Chromium saves the page's zoom into the entry it is on at every change
   (frame_loader.cc SaveScrollState), each entry a page pushes copies it (document_loader.cc CopyViewStateFrom), and going
   back to one restores it (owner, Nov 10: after zooming in Slack's viewer, the page he went back to showed zoomed and
   popped back a second later, when a poll here noticed and main's debugger set it back). A page's preload can set only
   the guest's zoom limits; changing them resets the zoom into them at the next layout (page.cc SetDefaultPageScaleLimits,
   with Electron's initial scale of 1), and reading the layout runs that layout at once. Limits of 1 to PINCH_MAX again
   leave a reset to 1 for the next layout: nothing for a page that was at 1; a page that was zoomed (s) has its zoom set
   again by main's debugger (flow:zoom-keep), whose message is in the page's queue before this returns. */
function zoomBack() {
  const z = zoomLayer;
  if (!z) return;
  dropZoomLayer();
  if (!(visualViewport.scale > z.s + 0.001)) return;
  const kept = z.s > 1.001;
  // a hair over s, so the debugger's s is a change of scale, the only thing that clears the reset the limits leave
  const s = kept ? z.s * 1.0001 : 1;
  webFrame.setVisualZoomLevelLimits(s, s);
  document.documentElement.getBoundingClientRect();
  if (kept) anchorAt(z.ox, z.oy);
  webFrame.setVisualZoomLevelLimits(1, PINCH_MAX);
  if (kept) ipcRenderer.sendSync('flow:zoom-keep', z.s);
}
function watchZoomLayer() {
  const z = zoomLayer;
  if (!z) return;
  // zoomed back to where it was by hand: nothing to undo
  if (visualViewport.scale <= z.s + 0.001) { dropZoomLayer(); return; }
  if (layerGoing(z)) zoomBack();
}
function pinchOver(x, y) {
  if (zoomLayer && layerShown(zoomLayer.el)) return;
  dropZoomLayer();
  const el = layerAt(x, y);
  if (!el) return;
  // the layer going is seen in the same task that takes it away, hides it or starts it fading (the observer's callback
  // runs before the next frame); the poll is for a layer a style sheet hides
  const z = { el, s: visualViewport.scale, ox: visualViewport.offsetLeft, oy: visualViewport.offsetTop, timer: setInterval(watchZoomLayer, 250), mo: null };
  z.mo = new MutationObserver(() => { if (zoomLayer === z && layerGoing(z)) zoomBack(); });
  z.mo.observe(document.documentElement, { subtree: true, childList: true, attributes: true, attributeFilter: ['class', 'style', 'hidden', 'open', 'aria-hidden'] });
  zoomLayer = z;
}
// a fade or a slide out started by the page's own style (a :hover, a stylesheet) rather than by a change seen above
const layerAnimates = (e) => { const z = zoomLayer; if (z && e.target instanceof Element && e.target.contains(z.el) && leaving(z.el)) zoomBack(); };
document.addEventListener('transitionrun', layerAnimates, true);
document.addEventListener('animationstart', layerAnimates, true);
// Any navigation of the page takes the layer's zoom with it, before the entry it leaves is saved: a link, a push (a
// viewer that opens its picture as a page of its own), back or forward (Chromium fires navigate for each, and for a
// cross-document one to the same site; navigation_request.cc MaybeDispatchNavigateEventForCrossDocumentTraversal);
// pagehide for one to another site or typed in the address bar.
navigation.addEventListener('navigate', zoomBack);
window.addEventListener('pagehide', zoomBack);
window.addEventListener('wheel', (e) => {
  if (!e.ctrlKey || !e.isTrusted || window.top !== window) return;
  // After the page's own handlers (setTimeout): a page that takes the pinch itself (a map, Figma) keeps it; otherwise it
  // is reported to the host, which zooms the page inside at the fingers, as Chrome's pinch does, unless the fingers make
  // it the space's pinch (page.js, nav.js pinchKind).
  setTimeout(() => {
    if (e.defaultPrevented) return;
    pinchOver(e.clientX, e.clientY);
    ipcRenderer.sendToHost('flow:pinch', { deltaY: e.deltaY * (e.deltaMode === 1 ? 16 : 1), x: e.clientX, y: e.clientY, vv: { s: visualViewport.scale, ox: visualViewport.offsetLeft, oy: visualViewport.offsetTop } });
  }, 0);
}, { capture: true, passive: true });
// main moves a zoomed page's visual viewport to keep the point under the fingers still (anchorAt)
ipcRenderer.on('flow:pinch-anchor', (_event, at) => {
  if (!at || !Number.isFinite(at.x) || !Number.isFinite(at.y)) return;
  anchorAt(at.x, at.y);
});

function scrollerX(el) {
  if (!el || el.nodeType !== 1 || el.scrollWidth <= el.clientWidth + 1) return false;
  let ox = getComputedStyle(el).overflowX;
  if (el === document.scrollingElement) {
    if (ox === 'visible' && document.body) ox = getComputedStyle(document.body).overflowX;
    return ox !== 'hidden' && ox !== 'clip';
  }
  return el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || /^(auto|scroll|overlay)$/.test(ox);
}

// A page pinched in (its visual viewport smaller than the layout viewport) pans sideways before anything in it scrolls:
// whether it can still pan that way (owner, Nov 10: a sideways swipe over a zoomed-in picture went back a page).
function viewportScrollsX(dir) {
  const v = window.visualViewport;
  if (!v || !(v.scale > 1.001)) return false;
  const room = document.documentElement.clientWidth - v.width;
  return dir > 0 ? v.offsetLeft < room - 1 : v.offsetLeft > 1;
}

function scrollsX(path, dir) {
  if (viewportScrollsX(dir)) return true;
  for (const el of path) if (scrollerX(el) && (dir > 0 ? el.scrollLeft + el.clientWidth < el.scrollWidth - 1 : el.scrollLeft > 0)) return true;
  return false;
}

// Whether anything in the document can scroll sideways (found), by walks of its elements in idle time, a few ms at a
// time: of the whole document once the page has loaded and after each resize, and, while nothing is found, of what the
// page adds and the boxes it adds it to (a Sheet builds its grid once its data is in, 12 s after its address on a slow
// load). A whole walk costs about 3 µs an element (50 ms for a long Wikipedia article on the Linux VM), too much for a
// wheel to wait on; a walk for the page's additions waits 100 times what the last walk cost, so a page that keeps
// changing spends at most about 1% on them. One in a shadow root or a frame is left out: its scroll events never reach
// the document's listener below, so holding wheels for it would only delay the switch.
let found = false;
let walking = null;   // the walk in progress
let added = [];       // what the page added since the last walk began; null: over 1000, so the next walk is a whole one
let nextAt = 0;       // no walk for the page's additions before this (performance.now())
let soonTimer = 0;
const adds = new MutationObserver((records) => {
  for (const r of records) {
    // many at once: the box they went into stands for them (each node read here costs about 3 µs)
    if (r.addedNodes.length > 50) added.push(r.target);
    else for (const n of r.addedNodes) if (n.nodeType === 1) added.push(n);
    if (added.length > 1000) {
      // the whole walk to come looks again at everything, and observes again as it starts
      added = null;
      adds.disconnect();
      break;
    }
  }
  soon();
});
function soon() {
  if (walking || soonTimer || (added && !added.length)) return;
  const wait = nextAt - performance.now();
  if (wait > 0) soonTimer = setTimeout(() => { soonTimer = 0; soon(); }, wait);
  else look(!added);
}
function* elements(roots) {
  if (!roots) {
    const walk = document.createTreeWalker(document.documentElement || document, NodeFilter.SHOW_ELEMENT);
    for (let el = walk.currentNode; el; el = walk.nextNode()) yield el;
    return;
  }
  const seen = new Set();
  for (const root of roots) {
    if (!root.isConnected || seen.has(root)) continue;
    // the boxes it went into: one of them may be wider than its view now
    for (let a = root.parentElement; a && !seen.has(a); a = a.parentElement) {
      seen.add(a);
      yield a;
    }
    const walk = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
    for (let el = walk.currentNode; el; el = walk.nextNode()) {
      if (seen.has(el)) continue;
      seen.add(el);
      yield el;
    }
  }
}
function look(whole) {
  const items = elements(whole ? null : added);
  added = [];
  if (whole && document.documentElement) adds.observe(document.documentElement, { childList: true, subtree: true });
  walking = items;
  let spent = 0;
  const step = (deadline) => {
    if (walking !== items) return;
    const start = performance.now();
    const until = start + Math.max(deadline.timeRemaining(), 4);
    let hit = false;
    for (let it = items.next(); !it.done; it = items.next()) {
      if (scrollerX(it.value)) {
        hit = true;
        break;
      }
      if (performance.now() > until) {
        spent += performance.now() - start;
        requestIdleCallback(step, { timeout: 1000 });
        return;
      }
    }
    spent += performance.now() - start;
    walking = null;
    nextAt = performance.now() + 100 * spent;
    if (whole || hit) found = hit;
    if (found) {
      adds.disconnect();
      added = [];
      return;
    }
    soon();
  };
  requestIdleCallback(step, { timeout: 1000 });
}
window.addEventListener('load', () => look(true));
window.addEventListener('resize', () => look(true));

// nav gives each wheel gesture one owner, decided by its first 4 px of travel (nav.js take()), so a scroll that starts
// vertical stays with the page even if it drifts sideways. Only what that needs is sent (a fast scroll is 60 to 120
// wheels a second): every event until the gesture is decided, every mostly sideways one, and one per 100 ms to keep the
// gesture open (nav ends it after 220 ms without one, by event time). The timeout reads defaultPrevented after the
// page's own listeners have run.
// A page can also scroll with its own code, which the event does not show: a Sheet's grid is a canvas, and its wheel
// listener moves a scroller beside it without preventDefault. So a gesture whose wheels go on while something in the page
// scrolls sideways is the page's (scroll events reach the document's capture listener from any element). On a page where
// something can scroll sideways (found above) or has (moved), sideways wheels are held until that is known, each keeping
// its own time; any other page sends them at once, so switching over it is as quick as ever. A busy page answers late,
// and it is late to handle the wheel too: a real Sheet, from no CPU throttling to 6x, handled the first wheel 28 to
// 1000 ms after it was made and answered 46 to 688 ms after that. So the hold is HOLD_MS plus how late the first held
// wheel reached the page, at most HOLD_MAX_MS, and a scroll counts for a gesture until GAP_MS plus that lateness after
// the page handled its last wheel (by the wheels' own times it would come too late).
const GAP_MS = 220;
const DECIDE_PX = 4;
const KEEP_MS = 100;
const HOLD_MS = 80;
const HOLD_MAX_MS = 600;
let gesture = null;   // { last, seen, late, travel, sent, used, open, held, timer }: event times in epoch ms; seen: when
                      //   the page handled its last wheel (performance.now()), late: how long after it was made
let moved = false;
const lefts = new WeakMap();   // element -> its scrollLeft at its last scroll event
const send = (m) => ipcRenderer.sendToHost('flow:wheel', m);
function settle(g) {
  clearTimeout(g.timer);
  g.open = false;
  for (const m of g.held.splice(0)) send({ ...m, used: g.used });
}
document.addEventListener('scroll', (e) => {
  const el = e.target === document ? document.scrollingElement : e.target;
  if (!el || el.nodeType !== 1) return;
  const before = lefts.get(el);
  const left = el.scrollLeft;
  lefts.set(el, left);
  if (before === undefined ? left === 0 : left === before) return;
  moved = true;
  const g = gesture;
  if (!g || g.used || performance.now() - g.seen > GAP_MS + g.late) return;
  g.used = true;
  if (g.open) settle(g);
}, { capture: true, passive: true });
// A two-finger double tap on the trackpad (src/touch.js 'flow:double-tap'), then a swipe sideways over this page within
// TURN_MS, goes back (the fingers move right) or forward (left), once, as Chrome's two-finger page swipe does; the
// swipe is the page's, so the board does not move with it. A double tap that came while this page was being scrolled
// (two quick flicks, not taps) does nothing.
const TURN_MS = 1500;
const SWIPE_SETTLE_MS = 600;  // a document this new takes no swipe yet (the last page's swipe is still coming in)
let turnUntil = 0;
let lastWheel = -Infinity;
// Three or more fingers on the trackpad are the workspace's (src/touch.js 'flow:fingers'): while they are down this page
// takes none of their wheels, so it neither scrolls nor zooms under a three- or four-finger move (owner, Nov 10: "four
// finger swipes keep moving the windows themselves").
const swallow = (e) => { if (e.isTrusted) { e.preventDefault(); e.stopImmediatePropagation(); } };
let manyFingers = false;
let manyTimer = 0;
ipcRenderer.on('flow:fingers', (_event, on) => {
  clearTimeout(manyTimer);
  if (on) manyTimer = setTimeout(() => ipcRenderer.emit('flow:fingers', null, false), 1500);
  if (!!on === manyFingers) return;
  manyFingers = !!on;
  if (manyFingers) window.addEventListener('wheel', swallow, { capture: true, passive: false });
  else window.removeEventListener('wheel', swallow, { capture: true });
});
// Two fingers sideways over a page go back or forward as Chrome's history swiper does: a port of
// chrome/browser/renderer_host/chrome_render_widget_host_view_mac_history_swiper.mm (read from chromium/src main, Nov 10
// 2026; owner, Nov 10: "read Chrome's source and see how they handle it"). A touch of two fingers (src/touch.js
// 'flow:touch' { n, x, y, inv }: x their travel to the right, y their total travel up and down, in parts of the trackpad's
// width and height; inv: this Mac scrolls naturally) goes through Chrome's states:
// - pending, until the page has shown what it did with the touch's first scroll. Chrome asks the renderer whether that
//   first scroll was consumed; here, whether the page cancelled it (preventDefault: an image viewer moving a picture it
//   zoomed itself, a map) or anything scrolled with it within two frames (a scroll box, this page pinched in, the page
//   itself). Consumed: the touch is the page's to the end. Not consumed, and the page lets overscroll through sideways
//   (overscroll-behavior-x, as Chrome's DidOverscroll), and the fingers have moved 0.001 sideways: on its next scroll
//   it becomes
// - potential: the arrow is shown at the side it would go (natural scrolling: fingers right go back), drawn by how far
//   the fingers have gone sideways since they came down: full at SWIPE_FULL of the trackpad's width ('flow:swipe'
//   { dir, p }); tracking once they have gone SWIPE_TRACK;
// - cancelled for the rest of the touch, in any state, once the fingers have gone up or down more than twice as far as
//   sideways, or further than 1.3 times sideways and over SWIPE_UP_LOWER of its height, or over SWIPE_UP of it;
// - completed when they lift: back or forward if the arrow was full ('flow:swipe-end' { dir, go }), else nothing. A lift
//   Flow did not hear (macOS took the trackpad) cancels.
// Wheels with no two fingers down (momentum after a lift, a mouse) never start one while the trackpad stream runs. With
// no stream, Chrome's touchless rule: the same first-scroll test, then mostly sideways, full at SWIPE_TOUCHLESS_PX of
// scrolling, ended by a gap of GAP_MS. A touch that pinched is never one either. dir: -1 back, 1 forward, as ‹ and ›.
const SWIPE_FULL = 0.08;          // Chrome's kHistorySwipeThreshold
const SWIPE_TRACK = 0.01;         // kConsumeEventThreshold
const SWIPE_MIN = 0.001;          // the least sideways travel that gives a direction
const SWIPE_UP = 0.24;            // kCancelEventVerticalThreshold
const SWIPE_UP_LOWER = 0.01;      // kCancelEventVerticalLowerThreshold
const SWIPE_TOUCHLESS_PX = 200;   // kTouchlessHistorySwipeThreshold
let fingers = 0;           // fingers on the trackpad, from the stream
let touchKnown = false;    // the trackpad stream runs
let deadTouch = false;     // this touch had three or more fingers: the workspace's until every finger is off
let coastAt = -Infinity;   // the last momentum wheel after a lift (performance.now())
let scrolledAt = -Infinity;   // when anything in this page last scrolled, the page pinched in included
window.addEventListener('scroll', () => { scrolledAt = performance.now(); }, { capture: true, passive: true });
if (window.visualViewport) visualViewport.addEventListener('scroll', () => { scrolledAt = performance.now(); }, { passive: true });
// hs: the touch's swipe: { state ('pending' | 'potential' | 'tracking' | 'completed' | 'cancelled'), x, y, inv, first
// ('' | 'waiting' | 'consumed' | 'free'), dir, sentP, pinched, touchless, tx, ty, at, timer, touch (main's id for it),
// following (this page has asked main for its moves) }
let hs = null;
// where ‹ and › can go now (page.js): a swipe starts only toward one, as Chrome's swiper checks before it shows its arrow
let navCan = { back: true, fwd: true };
ipcRenderer.on('flow:nav-can', (_event, c) => { if (c) navCan = { back: !!c.back, fwd: !!c.fwd }; });
ipcRenderer.sendToHost('flow:nav-can?');
const canGo = (dir) => (dir < 0 ? navCan.back : navCan.fwd);
const freshSwipe = (touchless, inv) => ({ state: 'pending', x: 0, y: 0, inv: !!inv, first: '', dir: 0, sentP: -1, pinched: false, touchless, tx: 0, ty: 0, at: performance.now(), timer: 0 });
const shown = (s) => s && (s.state === 'potential' || s.state === 'tracking');
function pathOf(e) {
  const path = e.composedPath();
  if (document.scrollingElement && !path.includes(document.scrollingElement)) path.push(document.scrollingElement);
  return path;
}
// Chrome's DidOverscroll carries the overscroll-behavior of where the scroll ended; a scroll container on the way, or the
// page itself, that keeps its overscroll (none, contain) keeps the swipe from starting
function overscrollAllowed(path) {
  for (const el of [...path, document.body, document.documentElement]) {
    if (!el || el.nodeType !== 1) continue;
    const cs = getComputedStyle(el);
    if (cs.overscrollBehaviorX !== 'none' && cs.overscrollBehaviorX !== 'contain') continue;
    if (el === document.documentElement || el === document.body || /^(auto|scroll|hidden|overlay)$/.test(cs.overflowX) || /^(auto|scroll|hidden|overlay)$/.test(cs.overflowY)) return false;
  }
  return true;
}
function swipeProgress(s) {
  if (s.touchless) return (s.dir > 0 ? s.tx : -s.tx) / SWIPE_TOUCHLESS_PX;
  return (s.x / SWIPE_FULL) * (s.dir > 0 ? 1 : -1) * (s.inv ? -1 : 1);
}
function tellSwipe(s) {
  const p = Math.max(0, Math.min(1, Math.round(swipeProgress(s) * 100) / 100));
  if (p === s.sentP) return;
  s.sentP = p;
  ipcRenderer.sendToHost('flow:swipe', { dir: s.dir, p });
}
// Chrome stops passing the touch's scrolls to the page once its swipe is tracking: main holds them back (flow:swipe-hold),
// asked again every HOLD_AGAIN_MS while it tracks (a hold ends by itself 3 s after the last ask, and at the next gesture)
const HOLD_AGAIN_MS = 500;
function holdScrolls(s, on) {
  if (on && performance.now() - (s.heldAt || -Infinity) < HOLD_AGAIN_MS) return;
  s.heldAt = on ? performance.now() : 0;
  ipcRenderer.send('flow:swipe-hold', on);
}
function cancelSwipe(s) {
  if (!s || s.state === 'completed' || s.state === 'cancelled') return;
  if (s.state === 'tracking') holdScrolls(s, false);
  if (shown(s)) ipcRenderer.sendToHost('flow:swipe-end', { dir: s.dir, go: false });
  s.state = 'cancelled';
  clearTimeout(s.timer);
}
function completeSwipe(s) {
  clearTimeout(s.timer);
  if (!shown(s)) return;
  ipcRenderer.sendToHost('flow:swipe-end', { dir: s.dir, go: swipeProgress(s) >= 1 });
  s.state = 'completed';
}
// Chrome's shouldCancelHorizontalSwipeWithCurrentPoint
function wentUpOrDown(s) {
  const yd = s.y, xd = Math.abs(s.x);
  return yd > 2 * xd || (yd * 1.3 > xd && yd > SWIPE_UP_LOWER) || yd > SWIPE_UP;
}
// Chrome's processTouchEventForHistorySwiping: false when nothing more is to be done with this touch
function touchMoved(s) {
  if (s.state === 'cancelled' || s.state === 'completed') return false;
  if (wentUpOrDown(s)) { cancelSwipe(s); return false; }
  if (s.state === 'pending') return false;
  if (s.state === 'potential' && Math.abs(s.x) > SWIPE_TRACK) s.state = 'tracking';
  if (s.state === 'tracking') holdScrolls(s, true);
  tellSwipe(s);
  return true;
}
// The first scroll of the touch: consumed if the page cancelled it or anything scrolled with it within two frames (three
// for a wheel in an iframe, whose scrolls come through Flow's window).
function firstScroll(s, cancelled, path, at, frames = 2) {
  if (s.first === 'consumed' || s.first === 'free') return;
  if (cancelled) { s.first = 'consumed'; return; }
  if (s.first === 'waiting') return;
  s.first = 'waiting';
  const verdict = (n) => requestAnimationFrame(() => {
    if (n > 1) { verdict(n - 1); return; }
    if (s.first !== 'waiting') return;
    s.first = scrolledAt >= at || !overscrollAllowed(path) ? 'consumed' : 'free';
  });
  verdict(frames);
}
// An iframe's wheels and scrolls (its own preload, through page.js): the same swipe as the page's own.
ipcRenderer.on('flow:sub-scrolled', () => { scrolledAt = performance.now(); });
ipcRenderer.on('flow:sub-wheel', (_event, a) => {
  if (!a) return;
  if (a.pinch) { pinchedTouch(); return; }
  if (manyFingers) return;
  swipeWheel([], +a.dx || 0, +a.dy || 0, !!a.cancelled || !!a.keep, performance.now(), 3);
});
ipcRenderer.on('flow:touch', (_event, m) => {
  const n = Math.max(0, Math.round(+(m && m.n) || 0)), was = fingers;
  touchKnown = true;
  fingers = n;
  const at = (s) => { if (Number.isFinite(+m.x)) s.x = +m.x; if (Number.isFinite(+m.y)) s.y = +m.y; };
  if (n >= 3) { deadTouch = true; cancelSwipe(hs); return; }
  if (n === 0) deadTouch = false;
  if (n === 2 && was < 2) {
    cancelSwipe(hs);
    hs = deadTouch ? null : freshSwipe(false, m.inv);
    if (hs) hs.touch = m.touch;
    coastAt = -Infinity;
  } else if (n === 2 && hs && !hs.touchless) {
    at(hs);
    touchMoved(hs);
  } else if (n < 2 && was >= 2) {
    coastAt = performance.now();
    const s = hs;
    if (s && !s.touchless) {
      at(s);
      if (m.cancelled) cancelSwipe(s);
      else if (touchMoved(s)) completeSwipe(s);
    }
  }
});
// The touch's moves before this page followed it (followTouch in src/touch.js), in order: its swipe sees every point.
ipcRenderer.on('flow:touch-trail', (_event, trail) => {
  if (!hs || hs.touchless || fingers !== 2 || !Array.isArray(trail)) return;
  for (const m of trail) {
    if (Number.isFinite(+m.x)) hs.x = +m.x;
    if (Number.isFinite(+m.y)) hs.y = +m.y;
    touchMoved(hs);
  }
});
// A page that has just loaded learns whether the trackpad stream runs: the momentum of the swipe that brought it here
// must not start a swipe of its own
ipcRenderer.invoke('flow:touch-state').then((st) => { if (st && st.known) { touchKnown = true; fingers = Math.max(fingers, st.n || 0); if (!fingers) coastAt = performance.now(); } }, () => {});
// A touch that pinched is the page's or the space's, never a swipe between pages.
function pinchedTouch() {
  if (!hs) return;
  hs.pinched = true;
  if (shown(hs)) cancelSwipe(hs);
}
// One wheel, after its dispatch (setTimeout: cancelled tells whether the page took it; path taken during it, at its
// dispatch time). Chrome's handleScrollWheelEvent. Returns whether the wheel is part of a swipe.
function swipeWheel(path, dx, dy, cancelled, at, frames) {
  const now = performance.now();
  if (fingers < 2) {
    // momentum after a lift (each within GAP_MS of the last) or a mouse: never, while the trackpad stream runs
    if (touchKnown) {
      if (now - coastAt <= GAP_MS) coastAt = now;
      return false;
    }
    if (!hs || !hs.touchless || now - hs.at > GAP_MS) {
      if (hs && hs.touchless) completeSwipe(hs);
      hs = freshSwipe(true, false);
    }
  } else if (!hs || hs.touchless) {
    return false;   // the touch began before this page heard of it, or had three fingers
  }
  const s = hs;
  s.at = now;
  if (s.state === 'cancelled' || s.state === 'completed') return false;
  // the touch scrolls this page: from now on main sends it the fingers' moves (only it can make the touch a swipe)
  if (!s.touchless && !s.following) {
    s.following = true;
    ipcRenderer.send('flow:touch-follow', s.touch);
  }
  firstScroll(s, cancelled, path, at, frames);
  if (s.touchless) {
    const k = window.visualViewport && visualViewport.scale > 1 ? visualViewport.scale : 1;
    s.tx += dx * k;
    s.ty += dy * k;
    clearTimeout(s.timer);
    s.timer = setTimeout(() => { if (hs === s) completeSwipe(s); }, GAP_MS);
  }
  if (s.state !== 'pending') {
    if (s.touchless) {
      if (Math.abs(s.ty) > Math.abs(s.tx) * 1.5 && Math.abs(s.ty) > 30) { cancelSwipe(s); return false; }
      tellSwipe(s);
    }
    return shown(s);
  }
  if (s.first !== 'free' || s.pinched) return false;
  if (s.touchless) {
    // a page just opened by a swipe gets the last of its wheels: never a new one
    if (now < SWIPE_SETTLE_MS || Math.abs(s.tx) <= Math.abs(s.ty) || !canGo(dx > 0 ? 1 : -1)) return false;
    s.dir = dx > 0 ? 1 : -1;
    s.state = 'tracking';
    tellSwipe(s);
    return true;
  }
  if (Math.abs(s.x) < SWIPE_MIN) return false;
  const dir = (s.x > 0) !== s.inv ? 1 : -1;
  if (!canGo(dir)) return false;
  s.dir = dir;
  s.state = 'potential';
  tellSwipe(s);
  return true;
}
ipcRenderer.on('flow:double-tap', (_event, { t }) => {
  if (Number.isFinite(t) && t - lastWheel > 2 * GAP_MS) turnUntil = t + TURN_MS;
});
window.addEventListener('wheel', (e) => {
  if (e.ctrlKey && e.isTrusted) pinchedTouch();
  if (e.ctrlKey || !e.isTrusted || manyFingers) return;
  const t = performance.timeOrigin + e.timeStamp;
  lastWheel = t;
  const k = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? innerWidth : 1;
  const dx = e.deltaX * k;
  const dy = e.deltaY * k;
  if (!gesture || t - gesture.last > GAP_MS) gesture = { last: t, seen: 0, late: 0, travel: 0, sent: -Infinity, used: false, open: true, held: [], timer: 0, turn: t <= turnUntil };
  if (gesture.turn && gesture.travel + Math.abs(dx) + Math.abs(dy) >= DECIDE_PX && Math.abs(dx) > Math.abs(dy)) {
    gesture.turn = false;
    turnUntil = 0;
    gesture.used = true;
    if (dx < 0) history.back();
    else history.forward();
    // that was this touch's going back or forward: it is not a swipe between pages as well
    if (hs) cancelSwipe(hs);
  }
  const swPath = pathOf(e), swG = gesture, swAt = performance.now();
  setTimeout(() => { if (swipeWheel(swPath, dx, dy, e.defaultPrevented, swAt)) swG.used = true; }, 0);
  gesture.last = Math.max(gesture.last, t);
  gesture.seen = performance.now();
  const late = Math.max(0, performance.timeOrigin + gesture.seen - t);
  gesture.late = late;
  const deciding = gesture.travel < DECIDE_PX;
  gesture.travel += Math.abs(dx) + Math.abs(dy);
  const sideways = Math.abs(dx) > Math.abs(dy);
  if (!deciding && !sideways && t - gesture.sent < KEEP_MS) return;
  gesture.sent = t;
  let could = false;
  if (sideways) {
    const path = e.composedPath();
    if (document.scrollingElement && !path.includes(document.scrollingElement)) path.push(document.scrollingElement);
    could = scrollsX(path, dx > 0 ? 1 : -1);
  }
  const g = gesture;
  setTimeout(() => {
    if (could || e.defaultPrevented) g.used = true;
    if (g.open && !g.used && (g.held.length || (sideways && (found || moved)))) {
      g.held.push({ dx, dy, t });
      if (!g.timer) g.timer = setTimeout(() => settle(g), Math.min(HOLD_MAX_MS, HOLD_MS + late));
      return;
    }
    if (g.open) settle(g);
    send({ dx, dy, t, used: g.used });
  }, 0);
}, { capture: true, passive: true });

// Marks: sentences the owner quoted in this page's note, painted with the CSS Custom Highlight API, so the site's DOM
// never changes (page.js asks, notes.js decides what). From the host: 'flow:marks' [{ text }], the whole set ([] clears),
// and 'flow:find-quote' { id, text }. To the host: 'flow:mark-hover' { text, x, y, w, h } or null (CSS px in this page's
// viewport), 'flow:mark-click' { text }, 'flow:find-quote' { id, found }. A quote is matched with all whitespace ignored
// (a quote can span elements and lines), its first occurrence only; one that is not on the page is skipped, and for 15 s
// after the marks arrive one is still looked for in what the page adds or changes (only there, so a busy page stays
// cheap).
const MARK = 'flow-mark';
const FLASH = 'flow-mark-flash';
const SKIP = /^(SCRIPT|STYLE|NOSCRIPT|TEXTAREA|TEMPLATE)$/;
let wanted = [];          // the quotes the host asked for
let marks = [];           // [{ text, range }] found on this page
let styled = false;
let watcher = null;
let watchUntil = 0;
let rescan = 0;
let changed = new Set();  // nodes the page added or changed since the last look
let hovered = null;

function markStyle() {
  if (styled) return;
  styled = true;
  webFrame.insertCSS(`::highlight(${MARK}){background-color:rgba(255,213,74,.5)}::highlight(${FLASH}){background-color:rgba(255,170,0,.85)}`);
}

// The text under root without whitespace, kept as runs: each run of non-space characters remembers its text node and
// where it starts there, so a match maps back to the page.
function textMap(root) {
  const nodes = [];
  const runStart = [];
  const runNode = [];
  const runOff = [];
  const parts = [];
  let length = 0;
  if (root) {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
      acceptNode: (n) => (n.parentNode && SKIP.test(n.parentNode.nodeName) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT),
    });
    const run = /\S+/g;
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const d = n.data;
      let k = -1;
      run.lastIndex = 0;
      for (let m = run.exec(d); m; m = run.exec(d)) {
        if (k < 0) {
          k = nodes.length;
          nodes.push(n);
        }
        runStart.push(length);
        runNode.push(k);
        runOff.push(m.index);
        parts.push(m[0]);
        length += m[0].length;
      }
    }
  }
  const text = parts.join('');
  const lower = text.toLowerCase();
  return { text, lower: lower.length === text.length ? lower : '', nodes, runStart, runNode, runOff };
