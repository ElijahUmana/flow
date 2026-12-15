'use strict';
// Flow main process (BRIEF 2.6, 2.7): windows, menu, webview hardening, IPC for window.flow.

const { execFile } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { app, BrowserWindow, Menu, clipboard, dialog, ipcMain, nativeImage, protocol, screen, session, shell, systemPreferences, webContents } = require('electron');

const ROOT = path.join(__dirname, '..');
const HOME = os.homedir();

if (process.env.FLOW_USER_DATA) {
  const dir = path.resolve(process.env.FLOW_USER_DATA);
  fs.mkdirSync(dir, { recursive: true });
  app.setPath('userData', dir);
}
if (process.env.FLOW_CDP_PORT) app.commandLine.appendSwitch('remote-debugging-port', String(process.env.FLOW_CDP_PORT));
// ONNX Runtime (Ask's local models) posts telemetry to mobile.events.data.microsoft.com unless this is in the process
// environment. Its worker threads load it with a copy of process.env that never reaches the library, so it is set here.
process.env.ORT_DISABLE_TELEMETRY = '1';
// Tile memory per window and per page. Chromium picks it once, from the display Flow starts on: 512 MB when that is under
// 3500 px wide, so a Flow started on the laptop and moved to a 2x monitor runs short while a pinch draws everything at a
// new scale, and pages flash white (owner's Loom, Nov 10). It is a ceiling, used only as the screen needs it.
app.commandLine.appendSwitch('force-gpu-mem-available-mb', '2048');
const SOCKET = process.env.FLOW_TMUX_SOCKET || 'flow';
const ENTRY = process.env.FLOW_ENTRY ? path.resolve(ROOT, process.env.FLOW_ENTRY) : path.join(__dirname, 'index.html');
// Test runs on a Mac where the owner works in the installed Flow: no window takes focus.
const BACKGROUND = process.env.FLOW_BACKGROUND === '1';
// an agent's Flow draws on a desktop no display shows (showInBackground), where Chromium would stop drawing it
if (BACKGROUND) for (const s of ['disable-backgrounding-occluded-windows', 'disable-renderer-backgrounding', 'disable-background-timer-throttling']) app.commandLine.appendSwitch(s);

// Pages present as the Chrome on this Mac: its agent (the shortened "156.0.0.0", no Electron token) and its client hints
// on every https request (addClientHints, chromeGuestIdentity). Akamai's edge resets the stream of a page whose agent has
// the Electron token, and answers a Chrome agent without the hints with 403 (mckinsey.com, measured on the Mac, Nov 8).
// Google's sign-in is the other way round: a Chrome agent from this engine gets "This browser or app may not be secure",
// and Electron's own agent with the Chrome brand in the hints goes on to the human check (Nov 7, again Nov 8). Google
// decides on the request header, not navigator.userAgent, so only requests to its sign-in hosts carry ELECTRON_UA.
const CHROME_MAJOR = process.versions.chrome.split('.')[0];
const CHROME_PLATFORM = process.platform === 'darwin' ? 'Macintosh; Intel Mac OS X 10_15_7'
  : process.platform === 'win32' ? 'Windows NT 10.0; Win64; x64' : 'X11; Linux x86_64';
const CHROME_UA = `Mozilla/5.0 (${CHROME_PLATFORM}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${CHROME_MAJOR}.0.0.0 Safari/537.36`;
const ELECTRON_UA = `Mozilla/5.0 (${CHROME_PLATFORM}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${process.versions.chrome} Electron/${process.versions.electron} Safari/537.36`;
// navigator.platform as Chrome gives it, "MacIntel" on Apple silicon too. Akamai's page sensor blocked aa.com, easyjet.com,
// marriott.com, emirates.com and hilton.com on the reload after it read "macOS" there (measured on the Mac, Nov 8).
const NAVIGATOR_PLATFORM = process.platform === 'darwin' ? 'MacIntel' : process.platform === 'win32' ? 'Win32' : 'Linux x86_64';
app.userAgentFallback = CHROME_UA;

const quoteHint = (value) => JSON.stringify(String(value ?? ''));
const brandHint = (list) => list.map(({ brand, version }) => `${quoteHint(brand)};v=${quoteHint(version)}`).join(', ');
const CHROME_ARCHITECTURES = {
  arm: { architecture: 'arm', bitness: '32' },
  arm64: { architecture: 'arm', bitness: '64' },
  ia32: { architecture: 'x86', bitness: '32' },
  x64: { architecture: 'x86', bitness: '64' },
};
// Google reads a UA without a "Google Chrome" brand (Electron's own "Not:A-Brand", "Chromium") as a browser embedded in
// another app and refuses sign-in, so both brand lists carry the Chrome brand. A guest webview is built from
// webPreferences and never takes the session UA, so this same metadata goes on each guest (chromeGuestIdentity below).
const CHROME_BRANDS = [{ brand: 'Not:A-Brand', version: '8' }, { brand: 'Chromium', version: CHROME_MAJOR }, { brand: 'Google Chrome', version: CHROME_MAJOR }];
const CHROME_FULL_BRANDS = [{ brand: 'Not:A-Brand', version: '8.0.0.0' }, { brand: 'Chromium', version: process.versions.chrome }, { brand: 'Google Chrome', version: process.versions.chrome }];
function chromeHints() {
  const platform = process.platform === 'darwin' ? 'macOS' : process.platform === 'win32' ? 'Windows' : 'Linux';
  const platformVersion = process.platform === 'darwin' && typeof process.getSystemVersion === 'function' ? process.getSystemVersion() : '';
  const cpu = CHROME_ARCHITECTURES[process.arch];
  if (!cpu) throw new Error(`[flow] cannot describe Chromium architecture ${process.arch}`);
  return {
    low: {
      'Sec-CH-UA': brandHint(CHROME_BRANDS),
      'Sec-CH-UA-Mobile': '?0',
      'Sec-CH-UA-Platform': quoteHint(platform),
    },
    high: {
      'Sec-CH-UA-Arch': quoteHint(cpu.architecture),
      'Sec-CH-UA-Bitness': quoteHint(cpu.bitness),
      'Sec-CH-UA-Full-Version': quoteHint(process.versions.chrome),
      'Sec-CH-UA-Full-Version-List': brandHint(CHROME_FULL_BRANDS),
      'Sec-CH-UA-Model': '""',
      'Sec-CH-UA-WoW64': '?0',
      'Sec-CH-UA-Form-Factors': '"Desktop"',
      'Sec-CH-UA-Platform-Version': quoteHint(platformVersion),
    },
  };
}

const BG = '#0b0b0d';
// centered in the sidebar's 38 px top strip, where app.css draws a frameless window's own controls (.wctl)
const LIGHTS_AT = { x: 14, y: 13 };
const lightsShown = new WeakMap();   // window -> whether its sidebar shows, so its traffic lights do (macOS)
const DEFAULT_SIZE = { width: 1500, height: 940 };
const POPOUT_SIZE = { width: 1280, height: 820 };
// A packaged Mac Flow shows its bundle's Resources/flow.icns; Linux and an unpackaged Mac run need the icon set by hand.
const ICON = path.join(ROOT, 'native/icons/hicolor/512x512/apps/flow.png');

const pty = require('./pty');
const spaceAgent = require('./space/agent');
const sessions = require('./sessions');
const pageTexts = require('./page-text');
const digests = require('./digests');
const askRank = require('./rank/flow');
const files = require('./files-main');
const vmfiles = require('./vmfiles');
const tree = require('./forktree');
const touch = require('./touch');
const passkeys = require('./passkeys');
const portsInstall = require('./ports/install');
const portsClient = require('./ports/client');
const space = require('./space/mcp');
const spaceTurns = require('./space/turns');
const answer = require('./answer');
// Ask on the VM (the default) or on this Mac: one setting in front of the index, ranking and answer calls (askvm/flow.js)
const askvm = require('./askvm/flow');
// Before ready, and only once for every scheme: pages open a workspace's files at flow-file: addresses.
protocol.registerSchemesAsPrivileged([files.privileges]);
const { Store } = require('./store');
const FlowTree = require('./tree');

const flowContents = new Set();   // webContents ids of Flow windows (the only trusted IPC senders)
const mainContents = new Set();   // those of them that are the main window (not a pop-out)
const windowLabels = new WeakMap();   // BrowserWindow -> 'main' or its pop-out hash, for the FLOW_BACKGROUND log lines
const popouts = new Map();   // open pop-out BrowserWindow -> { hash, bounds }, kept in the state file to reopen them
let quitting = false;        // set by before-quit: pop-outs closing on the way out stay on that list
let store = null;

function flowWindows() {
  return BrowserWindow.getAllWindows().filter((w) => !w.isDestroyed() && flowContents.has(w.webContents.id));
}

// ---------- state ----------

function broadcastState(doc, exceptId) {
  for (const w of flowWindows()) {
    if (w.webContents.id !== exceptId) w.webContents.send('state:changed', doc);
  }
}

function reportCorruptState(backup, err) {
  const show = () => dialog.showMessageBox({
    type: 'warning',
    message: 'flow could not read its saved state',
    detail: `${err.message}\n\nthe unreadable file was kept at ${backup}. flow starts fresh.`,
  });
  if (app.isReady()) show();
  else app.whenReady().then(show);
}

// ---------- windows ----------

function onScreen(b) {
  if (!b || ![b.x, b.y, b.width, b.height].every(Number.isFinite)) return false;
  return screen.getAllDisplays().some(({ workArea: a }) => {
    const w = Math.min(b.x + b.width, a.x + a.width) - Math.max(b.x, a.x);
    const h = Math.min(b.y + b.height, a.y + a.height) - Math.max(b.y, a.y);
    return w >= 200 && h >= 120;
  });
}

function fitSize(size, near) {
  const area = (near ? screen.getDisplayMatching(near) : screen.getPrimaryDisplay()).workArea;
  return { width: Math.min(size.width, area.width), height: Math.min(size.height, area.height), area };
}

function windowFrame(primary, saved) {
  const kept = (s) => ({ x: s.x, y: s.y, width: s.width, height: s.height, maximized: !!s.maximized, fullScreen: !!s.fullScreen });
  if (!primary && onScreen(saved)) return kept(saved);
  if (primary) {
    const saved = store.getBounds();
    if (onScreen(saved)) return kept(saved);
    const { width, height, area } = fitSize(DEFAULT_SIZE);
    return { x: area.x + Math.round((area.width - width) / 2), y: area.y + Math.round((area.height - height) / 2), width, height };
  }
  const from = BrowserWindow.getFocusedWindow() || flowWindows()[0];
  const near = from ? from.getBounds() : null;
  const { width, height, area } = fitSize(POPOUT_SIZE, near);
  const x = near ? Math.min(near.x + 36, area.x + area.width - width) : area.x + Math.round((area.width - width) / 2);
  const y = near ? Math.min(near.y + 36, area.y + area.height - height) : area.y + Math.round((area.height - height) / 2);
  return { x, y, width, height };
}

// e2e reads these lines to prove FLOW_BACKGROUND never focuses or hides a window.
const shownAt = new WeakMap();   // BrowserWindow -> when showInBackground showed it
function showInBackground(win) {
  toHiddenDesktop(win);
  win.showInactive();
  toHiddenDesktop(win);
  shownAt.set(win, Date.now());
  console.log(`[flow] background: ${windowLabels.get(win)} shown inactive, isFocused=${win.isFocused()}`);
}

/* An agent's Flow opens on a desktop the owner is not looking at (owner, Nov 28: never "the one im currently on, both on
   the mac and on whatever monitor"): a desktop no display shows, the one the owner was on longest ago (space-watch keeps
   ~/.local/state/agent-window/spaces.json; one never seen counts as longest ago). With every desktop on screen there is
   none, and the window opens behind, inactive. macOS moves only a process's own windows, so Flow does it itself. */
const SPACES_SEEN = path.join(os.homedir(), '.local', 'state', 'agent-window', 'spaces.json');
let spacesNative;
function spacesApi() {
  if (spacesNative !== undefined) return spacesNative;
  spacesNative = null;
  if (process.platform !== 'darwin') return null;
  const file = process.env.FLOW_TOUCH_ADDON || path.join(__dirname, '..', 'native', 'touch', 'flow_touch.node');
  try {
    const m = require(file);
    if (typeof m.spaces === 'function' && typeof m.moveToSpace === 'function') spacesNative = m;
    else console.log(`[flow] background: ${file} has no spaces(), so windows open on the desktop on screen`);
  } catch (e) {
    console.log(`[flow] background: could not load ${file} (${e.message}), so windows open on the desktop on screen`);
  }
  return spacesNative;
}
function hiddenDesktop(api) {
  const displays = api.spaces();
  const shown = new Set(displays.map((d) => d.current));
  const free = displays.flatMap((d) => d.spaces.filter((s) => s.type === 0 && !shown.has(s.id)).map((s) => s.id));
  if (!free.length) return null;
  let seen = {};
  try {
    seen = JSON.parse(fs.readFileSync(SPACES_SEEN, 'utf8')).seen || {};
  } catch (e) {
    if (e.code !== 'ENOENT' && !(e instanceof SyntaxError)) throw e;
  }
  return free.sort((a, b) => (seen[a] || 0) - (seen[b] || 0))[0];
}
function toHiddenDesktop(win) {
  const api = spacesApi();
  if (!api || win.isDestroyed()) return;
  const label = windowLabels.get(win) || `window ${win.id}`;
  const space = hiddenDesktop(api);
  if (space == null) {
    console.log(`[flow] background: every desktop is on screen, so ${label} opens behind, inactive`);
    return;
  }
  const on = api.moveToSpace(Number(String(win.getMediaSourceId()).split(':')[1]), space);
  console.log(`[flow] background: ${label} on desktop ${space}, which no display shows${on.includes(space) ? '' : `; macOS has it on ${JSON.stringify(on)}`}`);
}

const callerStack = () => String(new Error().stack).split('\n').slice(2).map((l) => l.trim().replace(/^at /, '')).join(' < ');

// A JS caller that focused the window synchronously (focus(), show(), ...) appears in the stack below the emit frame.
function logBackgroundFocus(win) {
  const shown = shownAt.get(win);
  const fc = webContents.getFocusedWebContents();
  console.log(`[flow] background: ${windowLabels.get(win)} got focus; ${shown ? `${Date.now() - shown} ms after it was shown` : 'before it was shown'}, ` +
    `focused contents ${fc ? `${fc.getType()} ${fc.id}` : 'none'}, stack: ${callerStack()}`);
}

// Calls that can activate a window, logged with their caller: a 'focus' the OS delivers later (always on Linux)
// carries no JS stack of its own. A window hidden by a hide() call is marked, so a 'hide' from macOS can be told apart.
const hideCalled = new WeakSet();   // windows a hide() call hid, until they show again
if (BACKGROUND) {
  const hide = BrowserWindow.prototype.hide;
  BrowserWindow.prototype.hide = function (...args) {
    hideCalled.add(this);
    return hide.apply(this, args);
  };
  for (const [owner, name] of [[BrowserWindow.prototype, 'focus'], [BrowserWindow.prototype, 'show'], [BrowserWindow.prototype, 'moveTop'],
    [BrowserWindow.prototype, 'restore'], [app, 'focus'], [app, 'show']]) {
    const original = owner[name];
    if (typeof original !== 'function') continue;
    owner[name] = function (...args) {
      console.log(`[flow] background: ${owner === app ? 'app' : windowLabels.get(this)} ${name}() called; stack: ${callerStack()}`);
      return original.apply(this, args);
    };
  }
}

function savePopouts(now) {
  store.setPopouts([...popouts.values()].map(({ hash, bounds, maximized, fullScreen }) => ({ hash, bounds, ...(maximized ? { maximized } : {}),
    ...(fullScreen ? { fullScreen } : {}) })), now);
}

// The workspaces open in pop-outs, { ws } each (a pop-out shows that workspace and those inside it), sent to every Flow
// window when one opens or closes: a popped-out workspace lives only in its pop-out, and the main window shows it as in
// another window.
function spaceOf(hash) {
  const q = new URLSearchParams(hash);
  return q.get('solo') ? { ws: q.get('solo') } : null;
}

function workspaceOfContents(id) {
  for (const [win, { hash }] of popouts) {
    if (win.isDestroyed() || win.webContents.id !== id) continue;
    const space = spaceOf(hash);
    return space ? space.ws : null;
  }
  return null;
}

function openSpaces() {
  return [...popouts.entries()].filter(([w]) => !w.isDestroyed()).map(([, { hash }]) => spaceOf(hash)).filter(Boolean);
}

function openSpaceFrames() {
  return [...popouts.entries()].filter(([w]) => !w.isDestroyed()).map(([w, entry]) => {
    const space = spaceOf(entry.hash);
    if (!space) return null;
    const bounds = w.isMinimized() ? entry.bounds : w.getNormalBounds();
    return { ...space, frame: { ...bounds, maximized: w.isMaximized(), fullScreen: w.isFullScreen() } };
  }).filter(Boolean);
}

function popoutOf(space) {
  return [...popouts.entries()].find(([w, { hash }]) => {
    const s = !w.isDestroyed() && spaceOf(hash);
    return s && s.ws === space.ws;
  })?.[0] || null;
}

function sendPopouts() {
  const list = openSpaces();
  for (const w of flowWindows()) w.webContents.send('popouts:changed', list);
}

function bringForward(win) {
  if (BACKGROUND) {
    showInBackground(win);
    return;
  }
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

// primary: the main Flow window (its frame is remembered). Pop-outs from openWindow are not primary; they are
// remembered with their bounds until the user closes them (savedBounds: where a restored pop-out was).
function createWindow(hash, primary, savedBounds) {
  const frame = windowFrame(primary, savedBounds);
  const win = new BrowserWindow({
    x: frame.x,
    y: frame.y,
    width: frame.width,
    height: frame.height,
    minWidth: 640,
    minHeight: 420,
    show: false,
    title: 'Flow',
    // No title bar: the board fills the window. macOS keeps its traffic lights at the top left of the sidebar, shown
    // only while the sidebar is (win:lights); elsewhere the window has no frame and the sidebar draws its own.
    ...(process.platform === 'darwin' ? { titleBarStyle: 'hidden', trafficLightPosition: LIGHTS_AT } : { frame: false }),
    backgroundColor: BG,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      webviewTag: true,
    },
  });
  const wc = win.webContents;
  const wcId = wc.id;
  flowContents.add(wcId);
  if (primary) mainContents.add(wcId);
  // the lights come with the sidebar once the page says it shows; never over the board before that
  if (process.platform === 'darwin') {
    lightsShown.set(win, false);
    win.setWindowButtonVisibility(false);
    // and stay as the sidebar has them across full screen, whatever macOS puts back
    for (const ev of ['enter-full-screen', 'leave-full-screen']) win.on(ev, () => { if (!win.isDestroyed()) win.setWindowButtonVisibility(lightsShown.get(win) === true); });
  }
  const sendFrame = () => { if (!win.isDestroyed()) wc.send('win:state', { maximized: win.isMaximized(), fullScreen: win.isFullScreen() }); };
  for (const ev of ['maximize', 'unmaximize', 'enter-full-screen', 'leave-full-screen']) win.on(ev, sendFrame);
  if (process.platform !== 'darwin') win.setIcon(ICON);
  if (frame.maximized) win.maximize();
  // Not when Flow starts in the background: full screen would take the owner's screen. It stays remembered for the next
  // start until the window itself enters or leaves full screen.
  if (frame.fullScreen && !BACKGROUND) win.setFullScreen(true);
  let heldFull = frame.fullScreen && BACKGROUND;
  for (const ev of ['enter-full-screen', 'leave-full-screen']) win.on(ev, () => { heldFull = false; });
  const fullNow = () => win.isFullScreen() || heldFull;

  windowLabels.set(win, primary ? 'main' : hash);
  touch.watch(win);
  if (BACKGROUND) {
    win.on('focus', () => logBackgroundFocus(win));
    // A 'hide' no hide() call made came from macOS, not from Flow's code.
    win.on('hide', () => console.log(hideCalled.has(win) ? `[flow] background: ${windowLabels.get(win)} hidden`
      : `[flow] background: ${windowLabels.get(win)} out of sight per macOS (Flow did not hide it)`));
    win.on('show', () => hideCalled.delete(win));
  }
  // macOS three-finger swipe; it only fires with Trackpad > More Gestures > Swipe between pages set to two or three fingers.
  // With the touches streaming (touch.js) nav has the gesture already, and this would switch once more.
  win.on('swipe', (_event, direction) => {
    if (touch.live(win)) return;
    if (direction === 'left') sendMenu('next-ws', win);
    else if (direction === 'right') sendMenu('prev-ws', win);
  });
  // Once: a page that paints after the fallback below showed it must not show it again (show() brings Flow forward).
  let revealed = false;
  const reveal = () => {
    if (revealed || leaving.has(win)) return;
    revealed = true;
    if (BACKGROUND) showInBackground(win);
    else win.show();
    // a window sent full screen before it showed can come up out of it (Nov 26 01:17: the owner's Flow, saved full
    // screen, started windowed); shown, it goes full screen if it was meant to and is not
    if (frame.fullScreen && !BACKGROUND) setTimeout(() => { if (!win.isDestroyed() && !win.isFullScreen()) win.setFullScreen(true); }, 1500);
  };
  win.once('ready-to-show', () => reveal());
  // A window whose page never paints still has to appear, so its errors can be seen.
  const showAnyway = setTimeout(() => { if (!win.isDestroyed() && !win.isVisible()) reveal(); }, 4000);
  win.once('show', () => clearTimeout(showAnyway));

  wc.on('context-menu', (_event, params) => textMenu(wc, params));
  // Nothing may navigate a Flow window away from Flow (a dropped file, a stray link): that would
  // destroy every live terminal and page in it.
  wc.on('will-navigate', (event, url) => {
    event.preventDefault();
    console.warn(`[flow] blocked navigation of a Flow window to ${url}`);
  });
  wc.setWindowOpenHandler(({ url }) => {
    console.warn(`[flow] blocked window.open from a Flow window: ${url}`);
    return { action: 'deny' };
  });
  // A reload or crash replaces the page: its tmux clients belong to the old page.
  wc.on('did-start-navigation', (details) => {
    if (!details.isMainFrame || details.isSameDocument) return;
    pty.detachAll(wcId);
    unsavedShown.delete(wcId);
    forgetFlush(wcId);
  });
  wc.on('render-process-gone', (_event, details) => {
    console.error(`[flow] renderer of window ${wcId} is gone (${details.reason}, exit ${details.exitCode})`);
    pty.detachAll(wcId);
  });
  wc.on('console-message', (event) => {
    if (event.level !== 'error') return;
    console.error(`[flow renderer ${wcId}] ${event.message} (${event.sourceId}:${event.lineNumber})`);
  });
  wc.on('destroyed', () => {
    flowContents.delete(wcId);
    mainContents.delete(wcId);
    unsavedShown.delete(wcId);
    if (store) store.forget(wcId);
    forgetFlush(wcId);
    pty.detachAll(wcId);
  });
  let asking = false;
  win.on('close', (event) => {
    if (quitReady || quitAnyway || closeNow.has(win) || (!unsavedShown.has(wcId) && !flushShown.has(wcId))) return;
    event.preventDefault();
    if (asking) return;
    asking = true;
    (async () => {
      if (!closeAnyway.has(win) && !(await mayClose([win], 'close'))) return false;
      leaveScreen(win);
      await flushPagesOf([win]);
      return true;
    })().then((go) => {
      asking = false;
      if (!go || win.isDestroyed()) return;
      closeNow.add(win);
      win.close();
    }, (e) => {
      asking = false;
      console.error(`[flow] could not ask window ${wcId} before closing it, closing: ${e.message}`);
      closeNow.add(win);
      if (!win.isDestroyed()) win.close();
    });
  });

  if (primary) {
    let timer = null;
    const remember = () => {
      if (win.isDestroyed() || win.isMinimized() || leaving.has(win)) return;
      store.setBounds({ ...win.getNormalBounds(), maximized: win.isMaximized(), ...(fullNow() ? { fullScreen: true } : {}) });
    };
    readFrame.set(win, remember);
    const later = () => {
      clearTimeout(timer);
      timer = setTimeout(remember, 400);
    };
    for (const ev of ['resize', 'move', 'maximize', 'unmaximize', 'enter-full-screen', 'leave-full-screen']) win.on(ev, later);
    win.on('close', () => {
      clearTimeout(timer);
      remember();
    });
  } else {
    const entry = { hash, bounds: win.getNormalBounds() };
    popouts.set(win, entry);
    savePopouts(true);
    sendPopouts();
    let timer = null;
    const remember = () => {
      if (win.isDestroyed() || win.isMinimized() || leaving.has(win)) return;
      entry.bounds = win.getNormalBounds();
      entry.maximized = win.isMaximized();
      entry.fullScreen = fullNow();
    };
    readFrame.set(win, remember);
    const later = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        remember();
        savePopouts(false);
      }, 400);
    };
    for (const ev of ['resize', 'move', 'maximize', 'unmaximize', 'enter-full-screen', 'leave-full-screen']) win.on(ev, later);
    win.on('close', () => {
      clearTimeout(timer);
      remember();
    });
    win.on('closed', () => {
      if (!quitting) popouts.delete(win);
      savePopouts(true);
      sendPopouts();
    });
  }

  win.loadFile(ENTRY, hash ? { hash } : {}).catch((e) => console.error(`[flow] could not load ${ENTRY}: ${e.message}`));
  return win;
}

// ---------- menu ----------

const isFlowWindow = (w) => !!w && !w.isDestroyed() && flowContents.has(w.webContents.id);

const EDITS = { 'select-all': 'selectAll', undo: 'undo', redo: 'redo' };   // menu actions a page or a plain window does itself
function sendMenu(action, win) {
  // a page that has the keys selects, undoes and redoes in itself
  const fc = EDITS[action] && webContents.getFocusedWebContents();
  if (fc && fc.getType() === 'webview') {
    fc[EDITS[action]]();
    return;
  }
  // A sign-in popup is a plain window: ⌘W closes it and the edits act in it, every other action goes to a Flow window.
  if (win && !win.isDestroyed() && !isFlowWindow(win) && (action === 'close-window' || EDITS[action])) {
    if (action === 'close-window') win.close();
    else win.webContents[EDITS[action]]();
    return;
  }
  const focused = BrowserWindow.getFocusedWindow();
  const target = isFlowWindow(win) ? win : isFlowWindow(focused) ? focused : flowWindows()[0];
  if (target) {
    target.webContents.send('menu', action);
    return;
  }
  if (action === 'close-window') return;
  const fresh = createWindow('', true);
  fresh.webContents.once('did-finish-load', () => fresh.webContents.send('menu', action));
}

function buildMenu() {
  const act = (label, action, accelerator) => ({ label, accelerator, click: (_item, win) => sendMenu(action, win) });
  const template = [
    {
      label: app.name,
      submenu: [
        { role: 'about' },
        { type: 'separator' },
        { role: 'services' },
        { type: 'separator' },
        { role: 'hide' },
        { role: 'hideOthers' },
        { role: 'unhide' },
        { type: 'separator' },
        { role: 'quit' },
      ],
    },
    {
      label: 'File',
      submenu: [
        act('New Agent', 'new-agent', 'Command+N'),
        act('New Shell', 'new-shell', 'Alt+Command+T'),
        act('New Team', 'new-team', 'Alt+Command+N'),
        act('New Note', 'new-note', 'Shift+Command+N'),
        act('New Page', 'new-page-window', 'Alt+Command+P'),
        act('New Workspace Inside', 'new-inside'),
        { type: 'separator' },
        act('New Tab', 'new-page', 'Command+T'),
        { label: 'New Beside', submenu: [
          act('Right', 'beside-right', 'Control+Command+Right'),
          act('Left', 'beside-left', 'Control+Command+Left'),
          act('Above', 'beside-above', 'Control+Command+Up'),
          act('Below', 'beside-below', 'Control+Command+Down'),
        ] },
        act('New Workspace', 'new-workspace', 'Control+Command+N'),
        { type: 'separator' },
        act('Reopen Closed Tab', 'tab-reopen', 'Shift+Command+T'),
        act('Close Window', 'close-window', 'Command+W'),
        { type: 'separator' },
        act('Print…', 'page-print', 'Command+P'),
      ],
    },
    {
      label: 'Edit',
      submenu: [
        act('Undo', 'undo', 'Command+Z'),
        act('Redo', 'redo', 'Shift+Command+Z'),
        { type: 'separator' },
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        { role: 'pasteAndMatchStyle' },
        { role: 'delete' },
        act('Select All', 'select-all', 'Command+A'),
        { type: 'separator' },
        act('Find', 'find', 'Command+F'),
        act('Search', 'search', 'Command+K'),
      ],
    },
    {
      label: 'View',
      submenu: [
        act('Toggle Sidebar', 'toggle-sidebar', 'Command+S'),
        { ...act('Toggle Sidebar', 'toggle-sidebar', 'Command+\\'), visible: false },
        act('Workspace Agent', 'agent-panel', 'Command+J'),
        act('Arrange…', 'arrange', 'Control+Command+A'),
        // one key per arrange style, in the picker's order (arranger.js STYLES)
        ...['Focus', 'Monitor', 'Columns by Group', 'Side by Side', 'Desk', 'Timeline', 'Straighten'].map((name, i) => ({ ...act(`Arrange: ${name}`, `arrange-${i + 1}`, `Control+Command+${i + 1}`), visible: false })),
        act('Pin in Place', 'pin', 'Shift+Command+P'),
        act('Ports', 'ports'),
        { type: 'separator' },
        // the main window keeps the delay (ui.hibernateMin) and runs the check, so the choice goes to it
        { label: 'Hibernate Away Workspaces', submenu: HIBERNATE_AFTER.map((m) => ({
          label: m ? `After ${m} Minute${m === 1 ? '' : 's'}` : 'Never', type: 'radio', checked: m === hibernateMinutes(),
          click: () => sendMenu(`hibernate-after-${m}`, flowWindows().find((w) => mainContents.has(w.webContents.id))),
        })) },
        { type: 'separator' },
        { role: 'togglefullscreen' },
        { role: 'toggleDevTools', accelerator: 'Alt+Command+I', visible: false },
      ],
    },
    {
      label: 'Page',
      submenu: [
        act('Reload Page', 'reload-page', 'Command+R'),
        act('Back', 'page-back', 'Command+['),
        act('Forward', 'page-forward', 'Command+]'),
        { type: 'separator' },
        act('Next Tab', 'tab-next', 'Shift+Command+]'),
        { ...act('Next Tab', 'tab-next', 'Control+Tab'), visible: false },
        act('Previous Tab', 'tab-prev', 'Shift+Command+['),
        { ...act('Previous Tab', 'tab-prev', 'Control+Shift+Tab'), visible: false },
        ...[1, 2, 3, 4, 5, 6, 7, 8].map((k) => ({ ...act(`Tab ${k}`, `tab-${k}`, `Command+${k}`), visible: false })),
        { ...act('Last Tab', 'tab-last', 'Command+9'), visible: false },
        { type: 'separator' },
        act('Zoom In', 'page-zoom-in', 'Command+Plus'),
        { ...act('Zoom In', 'page-zoom-in', 'Command+='), visible: false },   // ⌘+ without Shift, as in Chrome
        act('Zoom Out', 'page-zoom-out', 'Command+-'),
        act('Actual Size', 'page-zoom-reset', 'Command+0'),
        { type: 'separator' },
        act('Focus Address', 'focus-address', 'Command+L'),
        act('Save Page', 'save-page', 'Command+D'),
      ],
    },
    {
      label: 'Window',
      role: 'window',
      submenu: [
        { role: 'minimize' },
        { role: 'zoom' },
        { type: 'separator' },
        { label: 'Close', accelerator: 'Shift+Command+W', click: (_item, win) => { if (win) win.close(); } },
        { type: 'separator' },
        { role: 'front' },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// ---------- webviews ----------

function sendNewWindow(guest, url, disposition) {
  const host = !guest.isDestroyed() && guest.hostWebContents;
  if (!host || host.isDestroyed()) {
    console.warn(`[flow] a page asked to open ${url} but its window is gone`);
    return;
  }
  host.send('page:new-window', { url, disposition, guestId: guest.id });
}

// Text in Flow itself (a note, a title, the address bar, search, a terminal's selection): the Mac's text menu, spelling
// first. app.js shows its own menus elsewhere, so this comes only where app.js leaves the right-click to Chromium.
function textMenu(wc, params) {
  const flags = params.editFlags || {};
  if (!params.isEditable && !(params.selectionText && params.selectionText.trim())) return;
  const items = [];
  if (params.isEditable && params.misspelledWord) {
    for (const word of (params.dictionarySuggestions || []).slice(0, 5)) items.push({ label: word, click: () => wc.replaceMisspelling(word) });
    if (!items.length) items.push({ label: 'No Spelling Suggestions', enabled: false });
    items.push({ label: 'Add to Dictionary', click: () => wc.session.addWordToSpellCheckerDictionary(params.misspelledWord) }, { type: 'separator' });
  }
  if (params.isEditable) items.push({ label: 'Cut', enabled: !!flags.canCut, click: () => wc.cut() });
  items.push({ label: 'Copy', enabled: !!flags.canCopy, click: () => wc.copy() });
  if (params.isEditable) items.push({ label: 'Paste', enabled: !!flags.canPaste, click: () => wc.paste() });
  const win = BrowserWindow.fromWebContents(wc);
  if (win) Menu.buildFromTemplate(items).popup({ window: win });
}

function guestContextMenu(guest, params) {
  const nav = guest.navigationHistory;
  const flags = params.editFlags || {};
  const items = [];
  // Spelling first, as in Chrome: Chromium's suggestions for the misspelled word under the pointer.
  if (params.misspelledWord) {
    for (const word of (params.dictionarySuggestions || []).slice(0, 5)) items.push({ label: word, click: () => guest.replaceMisspelling(word) });
    if (!items.length) items.push({ label: 'No Spelling Suggestions', enabled: false });
    items.push({ label: 'Add to Dictionary', click: () => guest.session.addWordToSpellCheckerDictionary(params.misspelledWord) }, { type: 'separator' });
  }
  items.push(
    { label: 'Back', enabled: nav.canGoBack(), click: () => navigatePage(guest, () => nav.goBack()) },
    { label: 'Forward', enabled: nav.canGoForward(), click: () => navigatePage(guest, () => nav.goForward()) },
    { label: 'Reload', click: () => navigatePage(guest, () => guest.reload()) },
    { type: 'separator' },
  );
  if (params.isEditable) items.push({ label: 'Cut', enabled: !!flags.canCut, click: () => { touched.add(guest.id); guest.cut(); } });
  items.push(
    { label: 'Copy', enabled: !!flags.canCopy, click: () => guest.copy() },
    { label: 'Paste', enabled: params.isEditable && !!flags.canPaste, click: () => { touched.add(guest.id); guest.paste(); } },
    { label: 'Select All', enabled: flags.canSelectAll !== false, click: () => guest.selectAll() },
  );
  // The selection may sit where the page's own script cannot read it (Chromium's PDF viewer, cross-origin frames).
  if (params.selectionText && params.selectionText.trim()) {
    items.push({ label: 'Clip to Note', click: () => {
      const host = guest.hostWebContents;
      if (host && !host.isDestroyed()) host.send('page:clip', { guestId: guest.id, text: params.selectionText });
    } });
  }
  if (params.linkURL) {
    items.push(
      { type: 'separator' },
      { label: 'Copy Link', click: () => clipboard.writeText(params.linkURL).catch((e) => console.error(`[flow] could not copy the link: ${e.message}`)) },
      { label: 'Open Link in New Page', click: () => sendNewWindow(guest, params.linkURL, 'new-page') },
    );
  }
  if (params.mediaType === 'image' && /^(https?|data):/i.test(params.srcURL || '')) {
    items.push(
      { type: 'separator' },
      { label: 'Open Image in New Page', enabled: /^https?:/i.test(params.srcURL), click: () => sendNewWindow(guest, params.srcURL, 'new-page') },
      { label: 'Copy Image', click: () => guest.copyImageAt(params.x, params.y) },
      { label: 'Copy Image Address', click: () => clipboard.writeText(params.srcURL).catch((e) => console.error(`[flow] could not copy the image address: ${e.message}`)) },
      { label: 'Save Image', click: () => guest.downloadURL(params.srcURL) },
    );
  }
  items.push({ type: 'separator' }, { label: 'Inspect', click: () => guest.inspectElement(params.x, params.y) });
  const host = guest.hostWebContents;
  const win = host ? BrowserWindow.fromWebContents(host) : null;
  Menu.buildFromTemplate(items).popup(win ? { window: win, frame: params.frame } : { frame: params.frame });
}

// A page opens a page, a window or another app only from the owner's own action, as a browser's popup blocker allows:
// within ACTIVATION_MS of a click or key in it or in any frame of it (input main sees on its way in, which the page
// cannot make), once per action; a new document starts without one. Anything else is dropped, with no sign in the
// window (logged at most once a minute per page).
const ACTIVATION_MS = 5000;
const ACTIVATING = new Set(['mouseDown', 'rawKeyDown', 'keyDown', 'touchEnd', 'gestureTap']);
const activatedAt = new WeakMap();   // webContents -> when the owner last clicked or pressed a key in it
const droppedLogAt = new WeakMap();   // webContents -> when a dropped open of it was last logged

// The pages the owner has edited text in since they loaded (the guest preload says so at the first trusted input event,
// and an editing key into a frame of another site, which the preload cannot see, counts too): only these can hold unsaved
// text of the owner's, so a close or a quit asks only these, and a window with none goes at once.
const touched = new Set();   // webContents ids
const EDIT_KEYS = new Set(['Backspace', 'Delete', 'Enter', 'Process', 'Dead']);
const edits = (input) => (input.meta || input.control ? /^[vxz]$/i.test(input.key) : input.key.length === 1 || EDIT_KEYS.has(input.key));

// input-event sees input into the page itself, the before-* events also into frames of other sites inside it; each
// misses some of what the other sees.
function trackActivation(wc) {
  const id = wc.id;
  wc.once('destroyed', () => touched.delete(id));
  wc.on('input-event', (_event, input) => {
    if (ACTIVATING.has(input.type)) activatedAt.set(wc, Date.now());
  });
  wc.on('before-mouse-event', (_event, mouse) => {
    if (mouse.type === 'mouseDown') activatedAt.set(wc, Date.now());
  });
  wc.on('before-input-event', (_event, input) => {
    if (input.type !== 'keyDown') return;
    if (input.key !== 'Escape') activatedAt.set(wc, Date.now());
    if (edits(input)) touched.add(id);
  });
  wc.on('did-navigate', () => {
    activatedAt.delete(wc);
    touched.delete(id);
  });
}

function takeActivation(wc) {
  const at = activatedAt.get(wc);
  if (!at || Date.now() - at > ACTIVATION_MS) return false;
  activatedAt.delete(wc);
  return true;
}

// window.open with features (a sign-in popup) or of about:blank (a window the page points somewhere next) stays a real
// popup, because sign-in flows (Notion's, Figma's "Continue with Google") need window.opener. Links (a shift-click is
// 'new-window' too, with no features) and a plain window.open open as Flow pages. Whatever a popup opens follows the
// same rule; its pages go to the opener's window. from: the page or popup asking.
function openFromPage(guest, { url, disposition, features }, from) {
  const page = pages.get(guest.id);
  if (page && page.sleeping) return { action: 'deny' };
  if (!takeActivation(from)) {
    if (Date.now() - (droppedLogAt.get(from) || 0) > 60000) {
      droppedLogAt.set(from, Date.now());
      console.warn(`[flow] dropped ${url}: a page opened it with no click or key from the owner`);
    }
    return { action: 'deny' };
  }
  if ((disposition === 'new-window' && features && /^https?:/i.test(url) && !inFilePages(guest)) || url === 'about:blank') {
    if (!page) return { action: 'allow' };
    page.openingPopups.add({});
    return { action: 'allow', overrideBrowserWindowOptions: { show: false } };
  }
  if (/^https?:/i.test(url)) sendNewWindow(guest, url, disposition);
  else if (/^mailto:/i.test(url)) shell.openExternal(url).catch((e) => console.error(`[flow] could not open ${url}: ${e.message}`));
  else if (isAppLink(url)) askExternal(guest, url, (open) => { if (open) shell.openExternal(url).catch((e) => console.error(`[flow] could not open ${url}: ${e.message}`)); });
  else console.warn(`[flow] blocked a page popup to ${url}`);
  return { action: 'deny' };
}

const popupHiddenByWorkspace = new WeakSet();
function syncPopupVisibility(win, page, activate = false) {
  if (win.isDestroyed()) return;
  if (!page.visible) {
    if (!win.isMinimized() && win.isVisible()) {
      popupHiddenByWorkspace.add(win);
      win.hide();
    }
    return;
  }
  if (popupHiddenByWorkspace.delete(win)) (activate ? win.show() : BACKGROUND ? showInBackground(win) : win.showInactive());
}

function hardenPopup(win, guest) {
  const page = pages.get(guest.id);
  if (page) {
    const pending = page.openingPopups.values().next().value;
    if (pending) page.openingPopups.delete(pending);
    page.popups.add(win);
    popupHiddenByWorkspace.add(win);
    // Hidden popup renderers must keep timers and media alive.
    win.webContents.setBackgroundThrottling(false);
    win.on('show', () => { if (!page.visible) syncPopupVisibility(win, page); });
    win.on('closed', () => {
      page.popups.delete(win);
      popupHiddenByWorkspace.delete(win);
    });
    syncPopupVisibility(win, page, true);
  }
  chromeIdentity(win.webContents);
  trackActivation(win.webContents);
  keepKind(win.webContents, guest);
  win.webContents.on('did-fail-load', (_event, code, _description, url, isMainFrame) => {
    if (!isMainFrame || code === -3 || !SIGNIN_RE.test(url)) return;
    win.webContents.loadURL(signinPage(url)).catch((e) => console.warn(`[flow] could not show what a sign-in brought back: ${e.message}`));
  });
  win.webContents.setWindowOpenHandler((details) => openFromPage(guest, details, win.webContents));
  win.webContents.on('did-create-window', (child) => hardenPopup(child, guest));
}

// A sign-in coming back to a local port (an OAuth redirect) that no program took, in a sign-in popup: Flow holds no port
// for it, so the popup says what came back, never the state (a tab does the same in page.js cameBack).
const SIGNIN_RE = /^http:\/\/(?:localhost|127\.0\.0\.1):\d{1,5}\/callback\/?(?:[?#]|$)/i;
function signinPage(u) {
  const url = new URL(u);
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
  const rows = [...url.searchParams].filter(([k]) => k !== 'state').map(([k, v]) => `<tr><th>${esc(k)}</th><td>${esc(v.slice(0, 300))}</td></tr>`).join('');
  const error = url.searchParams.has('error');
  const html = `<!doctype html><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<title>${error ? 'sign-in failed' : 'signed in'}</title>
<style>
  :root { color-scheme: light dark; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center;
         font: 14px/1.5 -apple-system, BlinkMacSystemFont, sans-serif; background: Canvas; color: CanvasText; }
