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
