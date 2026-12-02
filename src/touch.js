'use strict';
// The trackpad's touches on macOS, for nav (MAC_NOTES 25). A three-finger movement reaches a page as wheels that look
// like two fingers, and the legacy 'swipe' comes only for a quick flick, once, at its end. native/touch (flow_touch.node,
// built on the Mac by native/touch/build-mac.sh) reads the touches themselves, and each Flow window gets them as
// 'fingers' { n, t, dx, pinch, x, y }: n fingers down (0 when lifted), t the event's time in epoch ms, and dx, once three
// or more move mostly sideways, their travel since the last report in the window's px (the trackpad's width is the
// window's), positive when they move left, a wheel's sign; or pinch, once three or more mostly spread or close, how much
// further apart they are than at the last report (2: twice as far), with x y the pointer in the window's px, where the
// pinch is. Only a window whose page asked (preload's onFingers) gets them; that page also gets the legacy 'swipe'
// (watch), module or not, and main's own handling of it gives way there. Without the module (another platform, not
// built, or it failed to load) nothing streams and the swipe is all of three fingers that reaches nav. FLOW_TOUCH_LOG=1
// logs each change in the count, asked for or not, with the travel and what it was (x, y or pinch) when three or more
// fingers lift, and for every gesture event with touches the module's trace: how many touches are in each phase and how
// many rest (MAC_NOTES 28: does a third finger come in another phase, or resting?). Counts only, never positions. It
// also logs each hand-off of macOS's gestures (below) with what set it off and how long it took.

const path = require('path');
const fs = require('fs');
const { execFile, execFileSync, spawn } = require('child_process');
const { app, screen, webContents } = require('electron');
const { TAKEN, macosValues } = require('./touch-restore');

const ADDON = process.env.FLOW_TOUCH_ADDON || path.join(__dirname, '..', 'native', 'touch', 'flow_touch.node');
const RESTORE = path.join(__dirname, 'touch-restore.js');
const LOCK_PT = 4;     // trackpad points of travel (or of spreading or closing) before three fingers count as moving
                       // sideways, up and down, or pinching
const TAP_MS = 250;    // two fingers down no longer than this, and never three, are a tap
const TAPS_MS = 400;   // the second tap of a double tap starts within this of the first one's end
const PINCH_PT = 5;     // trackpad points three fingers spread or close, more than they travel, to be a pinch
const PAN_WAIT_MS = 40; // three fingers wait this long for a fourth before they move the board
const HOLD3_MS = 60;    // three fingers down this long make the touch a three-finger one until every finger lifts
const UP_PT = 14;       // trackpad points four fingers go up (clearly more than sideways) to give macOS Mission Control
const FOUR_PT = 6;      // trackpad points four fingers go sideways, mostly sideways, to switch workspace
const STALE_MS = 1000; // fingers down with no touch event this long have lifted where Flow did not hear it
const UP_MS = 1000;    // after four fingers move up in a Flow window, how long macOS keeps its gestures for a Mission
                       // Control that does not show

/* macOS's own trackpad gestures that take fingers Flow uses (owner's finger map, MAC_NOTES 60; OK given, 54) are Flow's
   only while Flow is the front app and Mission Control is not showing, and macOS's everywhere else (owner, Nov 8:
   "during that time the whole mac stuff works auto"). Four fingers sideways switch Flow's workspaces in Flow, and
   macOS's desktops outside it and in Mission Control. Three fingers step sub-workspaces and pinch the workspace's zoom
   in Flow, and while macOS's three-finger page swipe owns a gesture AppKit hands an app at most two of the three
   touches (MAC_NOTES 32), so macOS's three-finger swipes and tap are Flow's there too (TAKEN). The Accessibility zoom's
   three-finger double tap, which while on keeps a third finger from every app (Nov 8), is off in Flow and as the owner
   set it everywhere else. The gestures go to WindowServer's gesture recognizer directly (the module's gestures(), set
   to 0 for Flow and to the built-in trackpad's stored settings for macOS, which Flow never writes), so the stored
   settings are the owner's all along; at quit, and from a watchdog outside Flow within a second of Flow ending without
   doing so (a crash, a force quit), activateSettings -u applies them again. The zoom gesture has only its stored
   setting, so that is written (the module's zoom()), what it was is kept in userData until it is back, and the
   watchdog and the next start put it back too: macOS never keeps Flow's settings after Flow. A four-finger swipe up in
   a Flow window gives macOS its gestures at once (Mission Control is coming), and the Dock's Mission Control window,
   looked for every 100 ms while Flow is in front, keeps them macOS's until it closes. Only the owner's app does this
   (no FLOW_USER_DATA), or a copy that asks with FLOW_TRACKPAD=1. */
const DEFAULTS = process.env.FLOW_DEFAULTS_BIN || '/usr/bin/defaults';
const ACTIVATE = process.env.FLOW_ACTIVATE_BIN || '/System/Library/PrivateFrameworks/SystemAdministration.framework/Resources/activateSettings';
const ownsTrackpad = () => process.env.FLOW_TRACKPAD === '1' || (process.platform === 'darwin' && !process.env.FLOW_USER_DATA);
const keptFile = () => path.join(app.getPath('userData'), 'trackpad-before-flow.json');
const shell = (v) => `'${String(v).replace(/'/g, "'\\''")}'`;

let held = false;      // Flow hands macOS's gestures over as it comes and goes (takeTrackpad), until giveBack
let flowValues = {};   // { key: 0 } for each of TAKEN that macOS has a value for
let ownBundle = '';    // Flow's bundle id: an app with it in front is Flow (without one, only this process is)
let front = null;      // { bundle, pid } of the front app
let looking = false;   // the module looks for Mission Control (only while Flow is in front)
let mission = false;   // the Dock shows Mission Control
const GONE_MS = 800;   // Mission Control counts as gone once the Dock has shown none of it for this long
let goneTimer = null;  // Mission Control looked gone; it is, if it stays so for GONE_MS

// Flow came (back) to the front: the gestures stay macOS's until the module's first look says whether Mission Control
// shows (it looks only while Flow is in front, so after any other app was in front, as when a space is picked in Mission
// Control, Flow knew nothing; it took the gestures back with Mission Control on screen: owner, Nov 26 00:07)
let checking = false, checkTimer = null;
let leftAt = 0;        // when Flow last left the front
const AWAY_MS = 1000;  // out of the front longer than this, what Flow knew of Mission Control is stale
const CHECK_MS = 500;  // no answer this long (a module that cannot look): Flow's again
let upTimer = null;    // four fingers moved up in a Flow window and no Mission Control has shown yet
let mode = '';         // 'flow' | 'macos': whose the gestures are
let changedAt = 0;     // when mode last changed (epoch ms), for the log
let keptZoom = false;  // the zoom gesture is off because of Flow: the owner's is on

let addon = null;
let refused = false;
const watched = new Map();   // module id -> { win, n, down, sx, sy, ss, ls, spread, axis, sent, up, touchAt, most, tapEnd }
const ids = new WeakMap();   // BrowserWindow -> module id
const wanting = new WeakSet();   // webContents of Flow windows whose page takes the touches
let twoSeq = 0;   // the last two-finger touch's id
const LOG = process.env.FLOW_TOUCH_LOG === '1';

/* Whether this Mac scrolls the content with the fingers (System Settings, Trackpad, Natural scrolling; on unless the
   owner turned it off), read at most every 10 s. Three fingers move the board the same way two fingers scroll a page. */
let natural = { at: 0, on: true, reading: false };
function naturalScrolling() {
  // read in the background, never while a touch waits (a blocking read here held up the trackpad's reports in the
  // middle of a swipe every 10 s); an absent key is macOS's default, natural
  if (Date.now() - natural.at >= 10000 && !natural.reading) {
    natural.reading = true;
    execFile(DEFAULTS, ['read', '-g', 'com.apple.swipescrolldirection'], { encoding: 'utf8', timeout: 2000 }, (err, out) => {
      natural = { at: Date.now(), on: err ? true : String(out).trim() !== '0', reading: false };
    });
  }
  return natural.on;
}

function report(r) {
  if (r.front || r.mission || r.gestures || r.zoom) return handOff(r);
  // The module reads the fingers from the trackpad itself once AppKit's touches go dead (after a screen lock, until
  // Flow restarted: owner, Nov 9 and Nov 24), and from AppKit again once they come back (native/touch/flow_touch.mm).
  if (r.source) {
    console.log(`[flow] trackpad touches: from ${r.source === 'trackpad' ? 'the trackpad itself (AppKit\'s touches went empty)' : 'AppKit again'}`);
    return;
  }
  if (r.compare) {
    if (LOG) console.log(`[flow] touches compared: AppKit counted at most ${r.appkit}, the trackpad itself ${r.trackpad}`);
    return;
  }
  // a contact that landed after a touch of three or more had started (the side of the hand, a palm) is no finger of it
  // (native/touch/flow_touch.mm Track; owner, Nov 24: those turned three-finger moves into four-finger switches)
  if (r.leftOut) {
    console.log(`[flow] touches: a contact ${Math.round(r.ms)} ms and ${Math.round(r.pt)} pt into a touch of three or more fingers was left out of it`);
    return;
  }
  if (r.trace) {
    if (!watched.has(r.win)) return;
    console.log(`[flow] touches trace: ${r.began} began, ${r.moved} moved, ${r.stationary} stationary, ${r.ended} ended, ${r.cancelled} cancelled; ${r.resting} resting; t ${Math.round(r.t)}`);
    return;
  }
  // the trackpad's own frames come whatever macOS does with them: while its gestures are macOS's (Mission Control, a
  // swipe up on the way) they are not Flow's, as AppKit would not have sent them
  if (r.mt && held && mode === 'macos') return;
  if (r.n < 0) {
    if (!refused) console.error('[flow] trackpad touches: AppKit would not give a touch event\'s touches');
    refused = true;
    return;
  }
  const w = watched.get(r.win);
  if (!w || w.win.isDestroyed()) return;
  w.seen = Date.now();
  armStale();
  // A touch that had three or more fingers stays one until every finger is off: AppKit drops a third finger to two and
  // back many times a gesture (26 of the owner's 46 three-finger touches, Nov 10), and each drop ended the move, the
  // pinch or the step and began it again, which is what made three fingers jumpy over an active window.
  // Its moves go on from the fingers still down (each report's travel is only of the touches in it and in the one before,
  // so a finger leaving or coming back never jumps it): a move no longer stops each time AppKit drops one (owner, Nov 10:
  // three fingers "clankiness"). Its spread is kept, which a missing finger would throw.
  if (w.down && r.n > 0 && r.n < 3 && r.t - (w.threeAt || r.t) >= HOLD3_MS) r = { ...r, n: w.held || 3, s: w.spread, held: true };
  // a touch that had four fingers stays a four-finger one until every finger lifts: fingers land and lift through three,
  // and those moments moved the board instead of switching workspace (owner, Nov 10)
  if (w.down && (w.held || 0) >= 4 && r.n > 0 && r.n < 4) r = { ...r, n: w.held, s: w.spread, held: true };
  // Two fingers: how far they have moved on the trackpad since they came down, in parts of its width and height (x to the
  // right, y the total travel up and down), as Chrome's history swiper measures them; the pages follow a swipe between
  // pages by it (guest-preload.js). Their moves are nothing else of Flow's, so they go no further: only to the pages the
  // touch scrolls (followTouch), as Chrome's swiper hears only the view under the fingers. Every page woken by every
  // move of every scroll (about 100 a second) slowed the whole app (owner, Nov 10).
  if (r.n === 2 && !r.held && w.n === 2 && w.two) {
    const x = r.w > 0 ? w.two.x + r.dx / r.w : w.two.x, y = r.h > 0 ? w.two.y + Math.abs(r.dy) / r.h : w.two.y;
    if (x === w.two.x && y === w.two.y) return;
    w.two.x = x;
    w.two.y = y;
    const m = { n: 2, t: r.t, x, y };
    w.two.trail.push(m);
    for (const page of w.two.to) {
      if (page.isDestroyed()) w.two.to.delete(page);
      else page.send('flow:touch', m);
    }
    return;
  }
  const out = { n: r.n, t: r.t, shift: !!r.shift };
  if (r.n >= 3) {
    w.held = Math.max(w.held || 0, r.n);
    if (!w.down) Object.assign(w, { down: true, sx: 0, sy: 0, ss: 0, ls: 0, spread: 0, axis: null, sent: false, up: false, stepped: false, held: r.n, threeAt: r.t, panX: 0, panY: 0, pinched: false, plSent: false, moving3: false, recent: [] });
    w.sx += r.dx;
    w.sy += r.dy;
    // the last moves, for the log line at the lift: how much a hand eases back as it lifts
    if (LOG && !r.held) { (w.recent || (w.recent = [])).push([r.t, r.dx, r.dy]); if (w.recent.length > 8) w.recent.shift(); }
    // the spread changes only while the same fingers stay down (another finger moves the centre and the mean)
    // the spread compares only the same fingers one report to the next: a held report, or a finger coming back, starts
    // it again (a returning finger lands elsewhere, which read as a sudden pinch)
    const real = !r.held;
    const s = r.s > 0 ? r.s : 0, was = real && r.n === w.lastRealN && w.spread > 0 && s > 0 ? w.spread : s, ls = s > 0 ? Math.log(s / was) : 0;
    w.lastRealN = real ? r.n : 0;
    w.ss += s - was;
    w.ls += ls;
    w.spread = s;
    if (!w.axis && Math.max(Math.abs(w.sx), Math.abs(w.sy), Math.abs(w.ss)) >= LOCK_PT) w.axis = Math.abs(w.ss) > Math.max(Math.abs(w.sx), Math.abs(w.sy)) ? 'pinch' : Math.abs(w.sx) > Math.abs(w.sy) ? 'x' : 'y';
    if (r.n >= 4 && !w.up && !w.stepped && w.sy >= UP_PT && w.sy > 2 * Math.abs(w.sx)) {
      w.up = true;
      fourUp();
    }
    // four fingers sideways: one step the moment they have gone FOUR_PT one way on the trackpad (owner, Nov 10: a quick
    // swipe must switch; their own quick swipes were 19 to 46 pt), told to the page as step +-1 once per touch
    if (r.n >= 4 && !w.stepped && Math.abs(w.sx) >= FOUR_PT && Math.abs(w.sx) > 1.5 * Math.abs(w.sy)) {
      w.stepped = true;
      out.step = w.sx > 0 ? -1 : 1;
    }
    // the travel (or the pinch) before the lock goes with its first report
    const pt = w.axis !== 'x' ? 0 : w.sent ? r.dx : w.sx;
    // three fingers pinch only when their spread changes clearly more than they travel (a moving hand's spread wobbles
    // every event, which made every move zoom too: owner, Nov 10); a touch that is a pinch never moves the board, and a
    // move never becomes a pinch
    const travel3 = Math.hypot(w.sx, w.sy);
    if (r.n === 3 && !w.pinched && !w.moving3) {
      if (Math.abs(w.ss) >= PINCH_PT && Math.abs(w.ss) > 0.8 * travel3) { w.pinched = true; w.plSent = false; }
      else if (travel3 >= LOCK_PT && travel3 > 1.5 * Math.abs(w.ss)) w.moving3 = true;
    }
    const pinching3 = r.n === 3 && w.pinched;
    const pl = r.n === 3 ? (pinching3 ? (w.plSent ? ls : w.ls) : 0) : w.axis !== 'pinch' ? 0 : w.sent ? ls : w.ls;
    if (pinching3) w.plSent = true;
    if (w.axis === 'x' || w.axis === 'pinch') w.sent = true;
    if (pt && r.w > 0 && r.n < 4) out.dx = (-pt / r.w) * w.win.getContentBounds().width;
    // three fingers move the board: their travel on screen, the trackpad's width being the window's (y up on the pad).
    // A pinching hand always drifts as it spreads, and that drift slid the board away from the point being zoomed
    // (owner, Dec 18: "it doesn't zoom in a nice way toward that point"): a pinch moves nothing.
    if (r.n === 3 && r.w > 0 && (r.dx || r.dy) && (w.held || 0) < 4 && w.moving3) {
      const k = w.win.getContentBounds().width / r.w;
      // the fingers' travel on screen (right +, down +; the pad's y grows upward), turned the way this Mac scrolls
      // (natural scrolling: the board moves with the fingers, as every two-finger scroll on the Mac does)
      const dir = naturalScrolling() ? 1 : -1;
      w.panX = (w.panX || 0) + dir * r.dx * k;
      w.panY = (w.panY || 0) + dir * -r.dy * k;
      // a fourth finger lands within this of the third: until then the move is held back, then goes all at once
      if (r.t - (w.threeAt || r.t) >= PAN_WAIT_MS) {
        out.pan = { dx: w.panX, dy: w.panY };
        w.panX = 0;
        w.panY = 0;
      }
    }
    if (pl) {
      const c = screen.getCursorScreenPoint(), b = w.win.getContentBounds();
      Object.assign(out, { pinch: Math.exp(pl), x: c.x - b.x, y: c.y - b.y });
    }
  }
  if (LOG && r.n !== w.n) {
    const tail = w.recent && w.recent.length ? `; last moves (ms before the lift: pt right, up): ${w.recent.map(([t, x, y]) => `${Math.round(r.t - t)}: ${x.toFixed(1)},${y.toFixed(1)}`).join(' ')}` : '';
    const lifted = r.n < 3 && w.down ? `; three or more moved ${Math.round(w.sx)} pt sideways, ${Math.round(w.sy)} pt up (${w.axis || 'no direction'})${tail}` : '';
    if (r.n < 3 && w.down) w.recent = [];
    console.log(`[flow] touches: ${r.n} finger${r.n === 1 ? '' : 's'} on a Flow window${lifted}`);
  }
  if ((r.n >= 3) !== (w.n >= 3)) tellPages(w, r.n >= 3);
  if (r.n !== w.n) {
    // a touch of two fingers begins (with whether this Mac scrolls naturally, which turns a swipe's direction) or ends
    // (with where the fingers were last)
    const two = r.n === 2 && !r.held ? { id: ++twoSeq, x: 0, y: 0, trail: [], to: new Set() } : null;
    const extra = r.n === 2 ? { inv: naturalScrolling(), touch: two && two.id } : w.n === 2 && w.two ? { x: w.two.x, y: w.two.y } : null;
    w.two = two;
    tellTouch(w, r.n, r.t, extra);
  }
  if (tapped(w, r)) {
    const c = screen.getCursorScreenPoint(), b = w.win.getContentBounds();
    out.tap2 = { x: c.x - b.x, y: c.y - b.y };
  }
  w.n = r.n;
  if (r.n < 3) { w.down = false; w.held = 0; }
  if (wanting.has(w.win.webContents)) w.win.webContents.send('fingers', out);
}

/* A two-finger double tap (owner, Nov 7, 02-thoughts line 46; MAC_NOTES 58 c: double tap, then swipe the way the page
   should go) is told to the pages in that window as 'flow:double-tap' { t }: the page under the fingers takes the
   swipe that follows as back or forward (guest-preload.js). The window's own page hears it too, as 'fingers' tap2 { x,
   y } at the pointer (returns true): on bare board it brings the space back to 100%, on a window zoomed out it fills
   the view with that window (owner, Dec 18). A touch counts as a tap when two fingers were its most and it lasted at
   most TAP_MS. */
function tapped(w, r) {
  if (r.n > 0 && w.n === 0) Object.assign(w, { touchAt: r.t, most: 0 });
  if (r.n > 0) w.most = Math.max(w.most || 0, r.n);
  if (r.n !== 0 || w.n === 0) return false;
  const tap = w.most === 2 && r.t - w.touchAt <= TAP_MS;
  if (tap && w.tapEnd && w.touchAt - w.tapEnd <= TAPS_MS) {
    w.tapEnd = 0;
    const host = w.win.webContents;
    for (const c of webContents.getAllWebContents()) if (c.hostWebContents === host && !c.isDestroyed()) c.send('flow:double-tap', { t: r.t });
    return true;
  }
  w.tapEnd = tap ? r.t : 0;
  return false;
}

/* Loads the module and starts the stream; false when there is none. */
function start() {
  const wanted = process.env.FLOW_TOUCH_ADDON || process.platform === 'darwin';
  if (!wanted || addon) return !!addon;
  try {
    const m = require(ADDON);
    m.start((r) => {
      try {
        report(r);
      } catch (e) {
        console.error(`[flow] trackpad touches: a report failed: ${e.stack || e.message}`);
      }
    }, { trace: LOG });
    addon = m;
    if (typeof m.reattach === 'function') {
      const { powerMonitor } = require('electron');
      for (const ev of ['unlock-screen', 'resume', 'user-did-become-active']) powerMonitor.on(ev, () => {
        try {
          m.reattach();
          liftAll();
          if (LOG) console.log(`[flow] trackpad touches: watching again after ${ev}`);
        } catch (e) {
          console.error(`[flow] trackpad touches: could not watch again after ${ev}: ${e.message}`);
        }
      });
    }
  } catch (e) {
    console.warn(`[flow] trackpad touches are off (three fingers step sub-workspaces on macOS's swipe alone): ${e.message}`);
    return false;
  }
  // Flow sees three and four fingers only through the module, so macOS keeps its gestures when there is none
  takeTrackpad();
  return true;
}

/* A Flow window takes trackpad touches; its views are taken in again after each load, which can replace them. macOS's
   own swipe goes to a page that takes the trackpad as 'fingers' { swipe: 'left' | 'right', t }, module or not: nav
   decides what it moves (a step to the space beside, or nothing after two fingers moved the board; owner, Nov 7). */
function watch(win) {
  win.on('swipe', (_event, direction) => {
    if (wanting.has(win.webContents) && (direction === 'left' || direction === 'right')) win.webContents.send('fingers', { swipe: direction, t: Date.now() });
  });
  if (!addon) return;
  const take = () => {
    if (win.isDestroyed()) return;
    try {
      const id = addon.watch(win.getNativeWindowHandle());
      if (!watched.has(id)) watched.set(id, { win, n: 0, down: false, sx: 0, sy: 0, ss: 0, ls: 0, spread: 0, axis: null, sent: false, up: false, touchAt: 0, most: 0, tapEnd: 0 });
      ids.set(win, id);
    } catch (e) {
      console.error(`[flow] trackpad touches: could not watch a window: ${e.message}`);
    }
  };
  take();
  win.webContents.on('did-finish-load', take);
  win.once('closed', () => {
    const id = ids.get(win);
    if (id === undefined) return;
    watched.delete(id);
    addon.unwatch(id);
  });
}

/* A Flow window's page takes the touches from now on. */
function want(wc) {
  wanting.add(wc);
}

/* Whether main's own handling of the legacy 'swipe' gives way on win: its page takes the trackpad, and watch passes the
   swipe on to it, so nav decides what it moves. */
function live(win) {
  return wanting.has(win.webContents);
}

function stop() {
  if (addon) addon.stop();
  giveBack();
}

/* `defaults` for one stored setting: verb write or delete, with what follows the key. Only for putting back what a
   Flow from before the hand-off (it turned the stored settings off for its whole run) left when it ended without
   doing so itself. */
const defaultsArgs = (verb, s, ...rest) => (s.at[0] === '-currentHost' ? ['-currentHost', verb, '-g', s.key, ...rest] : [verb, s.at[0], s.key, ...rest]);
const putArgs = (s) => (s.value === null ? defaultsArgs('delete', s) : defaultsArgs('write', s, '-int', String(s.value)));
// macOS takes trackpad settings at once only through activateSettings; without it they wait for the next login.
function activate() {
  try {
    execFileSync(ACTIVATE, ['-u'], { stdio: 'ignore', timeout: 10000 });
  } catch (e) {
    console.error(`[flow] trackpad: macOS did not take the gesture settings at once: ${e.message}`);
  }
}
function setAll(list) {
  for (const s of list) {
    try {
      execFileSync(DEFAULTS, putArgs(s), { stdio: 'ignore', timeout: 5000 });
    } catch (e) {
      // delete of a key that is not there exits 1, which is the state wanted
      if (s.value !== null) console.error(`[flow] trackpad: could not set ${s.key}: ${e.message}`);
    }
  }
  activate();
}

/* What a run that ended still holding the trackpad left, and whose watchdog did not put back: macOS gets it now. */
function putBackLeft(left) {
  if (Array.isArray(left.settings)) {
    setAll(left.settings);
    console.log(`[flow] trackpad: put back the stored gesture settings Flow ${left.pid} left off`);
  } else if (left.zoom) {
    if (!addon.zoomNow(true)) {
      console.error(`[flow] trackpad: macOS would not let Flow turn the zoom gesture back on that Flow ${left.pid} left off`);
      return false;
    }
    console.log(`[flow] trackpad: turned back on the zoom gesture Flow ${left.pid} left off`);
  }
  if (!Array.isArray(left.settings)) activate();
  return true;
}

function writeKept() {
  fs.writeFileSync(keptFile(), JSON.stringify({ pid: process.pid, v: 2, zoom: keptZoom }));
}

/* Starts the hand-off (MAC_NOTES 32 b, 54, 60; owner, Nov 8). */
function takeTrackpad() {
  if (!ownsTrackpad() || held) return;
  if (typeof addon.gestures !== 'function') {
    console.warn('[flow] trackpad: this build of the touch module cannot hand macOS\'s gestures over, so macOS keeps them');
    return;
  }
  let left = null;
  try {
    left = JSON.parse(fs.readFileSync(keptFile(), 'utf8'));
  } catch (e) {
    if (e.code !== 'ENOENT') console.error(`[flow] trackpad: could not read what an earlier Flow left: ${e.message}`);
  }
  if (left && !putBackLeft(left)) return;
  let mac;
  try {
    mac = macosValues(addon);
  } catch (e) {
    console.error(`[flow] trackpad: could not read macOS's gesture settings, so macOS keeps them: ${e.message}`);
    return;
  }
  flowValues = Object.fromEntries(Object.keys(mac).map((k) => [k, 0]));
  try {
    writeKept();
  } catch (e) {
    console.error(`[flow] trackpad: could not keep what macOS had, so macOS keeps its gestures: ${e.message}`);
    return;
  }
  held = true;
  watchdog();
  if (typeof addon.source === 'function') addon.source('trackpad');
  const f = addon.front();
  ownBundle = f.own;
  front = { bundle: f.bundle, pid: f.pid };
  const missing = TAKEN.filter((k) => !(k in mac));
  console.log(`[flow] trackpad: macOS's ${Object.keys(mac).join(', ')} and the zoom gesture are Flow's while Flow is in front, macOS's elsewhere and in Mission Control${missing.length ? `; macOS stores no ${missing.join(', ')}, so it keeps those` : ''}`);
  decide('start');
}

/* Whose the gestures are now: Flow's when Flow is in front, no Mission Control shows and none is coming. */
function decide(why) {
  if (!held) return;
  const inFlow = !!front && (ownBundle ? front.bundle === ownBundle : front.pid === process.pid);
  if (inFlow !== looking) {
    looking = inFlow;
    if (!inFlow) leftAt = Date.now();
    clearTimeout(checkTimer);
    checking = inFlow;
