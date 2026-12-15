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
  main { max-width: 46rem; padding: 2rem; }
  h1 { font-size: 1.25rem; margin: 0 0 .5rem; }
  p { margin: 0 0 1rem; opacity: .75; }
  table { border-collapse: collapse; width: 100%; }
  th, td { text-align: left; padding: .35rem .5rem; border-top: 1px solid color-mix(in srgb, CanvasText 15%, transparent); }
  th { width: 9rem; font-weight: 500; opacity: .7; }
  td { word-break: break-all; font-family: ui-monospace, monospace; font-size: 12px; }
</style>
<main>
  <h1>${error ? 'the sign-in came back with an error' : 'the sign-in came back'}</h1>
  <p>${esc(url.pathname)} on port ${url.port}</p>
  <table>${rows || '<tr><td>no parameters</td></tr>'}</table>
</main>`;
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
}

// A webview's session is set when it is made, so a page or popup that sends itself or a frame to an address of the
// other kind (a report, or from a report a web page or another file) does not go there: when the owner clicked or
// typed, its window opens a main frame's address in the same tab with a webview of its own (page.js, 'current-tab').
// guest: the page it belongs to.
function keepKind(wc, guest) {
  if (inFilePages(wc)) wc.setWebRTCIPHandlingPolicy('disable_non_proxied_udp');
  wc.on('will-frame-navigate', (event) => {
    if (!crossesKind(wc, event.url)) return;
    event.preventDefault();
    if (event.isMainFrame && takeActivation(wc)) sendNewWindow(guest, event.url, 'current-tab');
    else console.warn(`[flow] kept ${event.isMainFrame ? 'a page' : 'a frame'} from loading ${event.url.slice(0, 120)} in place`);
  });
  wc.on('will-redirect', (event) => {
    if (!crossesKind(wc, event.url)) return;
    event.preventDefault();
    console.warn(`[flow] stopped a redirect to ${event.url.slice(0, 120)}`);
  });
}

const pages = new Map();   // guest id -> page state

function hardenGuest(guest) {
  const id = guest.id;
  const page = { zoom: null, intent: null, blockedAt: 0, allowedUntil: 0, asked: {}, using: {}, visible: false, sleeping: false,
    popups: new Set(), openingPopups: new Set() };   // asked/using: a media device the site requested / has live
  pages.set(id, page);
  const restore = nextRestore;
  nextRestore = null;
  if (restore) {
    guest.once('did-attach', () => {
      guest.navigationHistory.restore({ index: restore.index, entries: restore.entries }).catch((e) => {
        // the page went away while its entry loaded (its window closed, or a quit): nothing to load it into
        if (guest.isDestroyed()) return;
        console.warn(`[flow] could not restore the history of ${restore.src}: ${e.message}`);
        guest.loadURL(restore.src).catch((err) => console.warn(`[flow] could not load ${restore.src}: ${err.message}`));
      });
    });
  }
  trackActivation(guest);
  keepKind(guest, guest);
  guest.setWindowOpenHandler((details) => openFromPage(guest, details, guest));
  guest.on('did-create-window', (win) => hardenPopup(win, guest));
  guest.on('context-menu', (_event, params) => guestContextMenu(guest, params));
  guest.on('login', (event, details, authInfo, callback) => {
    if (!details.isMainFrame || authInfo.isProxy) return;
    event.preventDefault();
    askLogin(guest, details.url, !details.firstAuthAttempt, callback);
  });
  // A page guarding unsaved typing never stops a navigation (owner, Nov 1 20:47): it goes on, and the page's own
  // unload handlers run, as after Chrome's Leave. Closing is the window's (page.js keeps such a page 10 s).
  guest.on('will-prevent-unload', (event) => event.preventDefault());
  guest.on('did-navigate', () => {
    if (page.zoom !== null) guest.send('flow:zoom', page.zoom);
  });
  guest.on('destroyed', () => {
    pages.delete(id);
    page.openingPopups.clear();
    for (const win of page.popups) if (!win.isDestroyed()) win.destroy();
    page.popups.clear();
    for (const ask of asks.values()) if (ask.guestId === id) ask.settle(false);
    for (const login of logins.values()) if (login.guestId === id) login.settle(null);
  });
}

// A tab comes back after a quit or a crash with its back/forward history and scroll (principle 5): the window keeps
// pageHistory() with the tab, and before it inserts the restored tab's webview it calls restorePageNext(src, history).
// That webview then loads nothing itself (Chromium restores history only into a page that has loaded nothing): its
// guest gets the history at did-attach. Electron creates the guest right after will-attach-webview, in the same call.
const HISTORY_MAX = 15;
function pageHistory(guest) {
  const h = guest.navigationHistory;
  const all = h.getAllEntries();
  const index = h.getActiveIndex();
  const from = Math.max(0, Math.min(index - 9, all.length - HISTORY_MAX));
  return { index: index - from, entries: all.slice(from, from + HISTORY_MAX).map(({ url, title, pageState }) => ({ url, title, pageState })) };
}

// Where Chromium's PDF viewer shows a page's PDF, and putting it back there after a restart. The viewer runs in an
// extension frame inside the page's guest, which only main can reach; viewport_ is the viewer's own object, so each call
// checks it is there (null or false when not).
const PDF_VIEWER = 'chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai/';
const pdfFrame = (guest) => guest.mainFrame.framesInSubtree.find((f) => f.url.startsWith(PDF_VIEWER)) || null;

async function pdfPlace(guest) {
  const f = pdfFrame(guest);
  if (!f) return null;
  return f.executeJavaScript(`(() => { const p = document.querySelector('pdf-viewer')?.viewport_;
    return p && p.position ? { x: p.position.x, y: p.position.y } : null; })()`);
}

// Once a page's PDF has loaded: the viewer's thumbnails pane closes (once, with the viewer's own toggle, so its ≡ opens it
// again), then a place kept from before a restart is set. Closing the pane lays the pages out again, and the viewer cuts
// a place short until its pages are laid out, so the place is done once it has held on two tries in a row (every 200 ms,
// for up to 6 s).
async function pdfShown(guest, at) {
  const place = at && Number.isFinite(at.x) && Number.isFinite(at.y) ? { x: Number(at.x), y: Number(at.y) } : null;
  let toggled = false;
  let held = 0;
  let failure = null;
  for (let i = 0; i < 30 && !guest.isDestroyed(); i++) {
    const f = pdfFrame(guest);
    const r = f && await f.executeJavaScript(`(() => {
      const v = document.querySelector('pdf-viewer'), p = v && v.viewport_;
      if (!p || typeof p.setPosition !== 'function') return null;
      if (${!toggled} && !v.sidenavCollapsed_ && typeof v.onSidenavToggleClick_ === 'function') {
        v.onSidenavToggleClick_();
        return { toggled: true };
      }
      const there = ${place ? `Math.abs(p.position.x - ${place.x}) < 2 && Math.abs(p.position.y - ${place.y}) < 2` : 'true'};
      if (!there) p.setPosition(${place ? `{ x: ${place.x}, y: ${place.y} }` : 'p.position'});
      return { there };
    })()`).catch((e) => {
      failure = e;
      return null;
    });
    if (r && r.toggled) toggled = true;
    held = r && r.there ? held + 1 : 0;
    if (held >= 2) return true;
    await new Promise((res) => setTimeout(res, 200));
  }
  if (failure) console.warn(`[flow] could not set up a page's PDF (pane, place): ${failure.message}`);
  return false;
}

const restores = new Map();   // host webContents id -> [{ src, history, at }] waiting for their webview (10 s at most)
let nextRestore = null;       // set by will-attach-webview, taken by the guest it creates

function expectRestore(hostId, src, history) {
  const entries = history && Array.isArray(history.entries) ? history.entries : [];
  const index = history && history.index;
  const ok = entries.length > 0 && entries.length <= 50 && Number.isInteger(index) && index >= 0 && index < entries.length &&
    entries.every((e) => e && typeof e.url === 'string' && /^(https?|flow-file):/i.test(e.url) && (e.title == null || typeof e.title === 'string') &&
      (e.pageState == null || (typeof e.pageState === 'string' && e.pageState.length < 262144)));
  if (!ok) return false;
  const list = (restores.get(hostId) || []).filter((r) => Date.now() - r.at < 10000);
  list.push({ src, at: Date.now(), history: { index, entries: entries.map(({ url, title, pageState }) => (pageState ? { url, title: title || '', pageState } : { url, title: title || '' })) } });
  restores.set(hostId, list);
  return true;
}

function takeRestore(hostId, src) {
  const waiting = (restores.get(hostId) || []).filter((r) => Date.now() - r.at < 10000);
  const at = src ? waiting.findIndex((r) => r.src === src) : -1;
  const found = at >= 0 ? waiting.splice(at, 1)[0] : null;
  if (waiting.length) restores.set(hostId, waiting);
  else restores.delete(hostId);
  if (!found) return null;
  // One saved before pages kept their kind may hold both: it keeps those of its page's.
  const { index, entries } = found.history;
  const kept = entries.filter((e) => isFilePage(e.url) === isFilePage(src));
  const active = kept.indexOf(entries[index]);
  return active >= 0 ? { src, index: active, entries: kept } : null;
}

// A page guarding unsaved changes (beforeunload) gets no dialog: the navigation stops and the page's window asks
// inline (page:unload-blocked). Leave calls allowUnload: the next unload of that page goes through for 10 s, and main
// repeats the navigation if the page started it (a link or a script; the guest preload sends where it was going) or
// the page's context menu did; otherwise allowUnload resolves false and the window repeats its own action.
function navigatePage(guest, run) {
  const page = pages.get(guest.id);
  if (page) page.intent = { at: Date.now(), run };
  run();
}

function pageNavigating(event, to) {
  const guest = event.sender;
  const page = pages.get(guest.id);
  if (!page || !event.senderFrame || event.senderFrame.parent || !to || typeof to !== 'object') {
    console.warn('[flow] ignored flow:page-navigate from a sender that is not a page');
    return;
  }
  let run = null;
  if (to.type === 'reload') run = () => guest.reload();
  else if (to.type === 'traverse' && Number.isInteger(to.delta)) run = () => guest.navigationHistory.goToOffset(to.delta);
  else if ((to.type === 'push' || to.type === 'replace') && /^https?:/i.test(to.url)) {
    run = crossesKind(guest, to.url) ? () => sendNewWindow(guest, to.url, 'current-tab')
      : () => guest.loadURL(to.url).catch((e) => console.warn(`[flow] could not go on to ${to.url}: ${e.message}`));
  }
  page.intent = run && { at: Date.now(), run };
}

function allowUnload(guest) {
  const page = pages.get(guest.id);
  page.allowedUntil = Date.now() + 10000;
  const intent = page.intent;
  page.intent = null;
  if (!intent || Math.abs(intent.at - page.blockedAt) > 1000) return false;
  intent.run();
  return true;
}

// Closing a page destroys its webview, which never asks the page, so the window asks first. Each frame answers by
// Chromium's rule: its guard counts only once the frame has had user activation. The page's own handlers run, as they
// do in Chrome when the user picks Stay.
const UNSAVED_CHECK = `(() => {
  const e = document.createEvent('BeforeUnloadEvent');
  e.initEvent('beforeunload', false, true);
  dispatchEvent(e);
  return navigator.userActivation.hasBeenActive && (e.defaultPrevented || !!e.returnValue);
})()`;

function within(ms, promise) {
  let timer;
  const late = new Promise((_resolve, reject) => { timer = setTimeout(() => reject(new Error(`no answer in ${ms} ms`)), ms); });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

// Quitting, or closing a Flow window, destroys its pages without asking them (Electron never runs a webview's
// beforeunload then). A Flow window that shows unsaved pages (flow.onUnsavedPages) is asked first: when one of its
// pages has unsaved changes the quit or close waits, the window gets window:unsaved-pages { action, pages }, and
// flow.closeAnyway(action) goes on. A window that does not listen closes as it always did.
const unsavedShown = new Set();   // webContents ids of Flow windows listening for window:unsaved-pages
const closeAnyway = new WeakSet();   // Flow windows the owner closes with unsaved pages: not asked again
const closeNow = new WeakSet();   // Flow windows that were asked and saved what they show: their close goes on
let quitAnyway = false;
let quitChecking = false;
let quitReady = false;   // every window was asked: the quit goes on
let quitGone = false;    // the quit has taken the windows off the screen: nothing can be shown any more
let startAgain = false;  // the owner opened Flow again while it was quitting

// Flow opened again (a second launch, or a Dock click on macOS) once a quit has taken the windows away: this instance
// is on its way out and that quit cannot be undone, so a new one starts once it has exited, with what it saved.
function openedWhileQuitting() {
  if (!quitGone && !quitting) return false;
  if (!startAgain) {
    startAgain = true;
    app.relaunch();
    console.log('[flow] opened again while quitting: Flow starts again once it has exited');
  }
  return true;
}

// Then a window that saves what it shows (flow.onFlushPages: its pages read their scroll and the state is written) is
// asked to, and the quit or close waits for its answer, at most FLUSH_WAIT_MS.
const flushShown = new Set();   // webContents ids of Flow windows listening for window:flush-pages
const flushWaits = new Map();   // request id -> { wcId, done }
const FLUSH_WAIT_MS = 2000;
let flushSeq = 0;
const shownPages = (pages) => (Array.isArray(pages) ? pages.map(String) : null);

function flushPagesOf(wins) {
  return Promise.all(wins.filter((w) => !w.isDestroyed() && flushShown.has(w.webContents.id)).map((w) => new Promise((resolve) => {
    const id = ++flushSeq;
    const wcId = w.webContents.id;
    const timer = setTimeout(() => {
      flushWaits.delete(id);
      console.error(`[flow] window ${wcId} did not save what it shows within ${FLUSH_WAIT_MS} ms; going on`);
      resolve();
    }, FLUSH_WAIT_MS);
    flushWaits.set(id, { wcId, done: () => { clearTimeout(timer); flushWaits.delete(id); resolve(); } });
    w.webContents.send('window:flush-pages', id);
  })));
}

function forgetFlush(wcId) {
  flushShown.delete(wcId);
  for (const f of [...flushWaits.values()]) if (f.wcId === wcId) f.done();
}

const guestsOf = (win) => webContents.getAllWebContents().filter((w) => w.getType() === 'webview' && !w.isDestroyed() && w.hostWebContents &&
  w.hostWebContents.id === win.webContents.id);

// Once nothing needs asking, a window on its way out (its close, or a quit) leaves the screen at once and saves what it
// shows behind it. Hidden, its renderer and pages would be throttled as background pages, so they stop being throttled
// first; its frame is read before it hides.
const leaving = new WeakSet();
const readFrame = new WeakMap();   // Flow window -> reads its frame (bounds, maximized, full screen) into what is kept of it

function leaveScreen(win) {
  if (win.isDestroyed() || leaving.has(win)) return;
  for (const wc of [win.webContents, ...guestsOf(win)]) wc.setBackgroundThrottling(false);
  // macOS would leave a full-screen window's Space behind, empty, if the window hid: that one goes as it closes.
  if (win.isFullScreen()) return;
  const read = readFrame.get(win);
  if (read) read();
  leaving.add(win);
  win.hide();
}

async function unsavedPagesOf(win) {
  const guests = guestsOf(win).filter((g) => touched.has(g.id));
  const flags = await Promise.all(guests.map((g) => hasUnsavedChanges(g)));
  return guests.filter((g, i) => flags[i] && !g.isDestroyed()).map((g) => ({ guestId: g.id, url: g.getURL(), title: g.getTitle() }));
}

// Whether those windows may close now; each one holding unsaved pages is told instead.
async function mayClose(wins, action) {
  const asked = wins.filter((w) => !w.isDestroyed() && unsavedShown.has(w.webContents.id));
  const found = await Promise.all(asked.map((w) => unsavedPagesOf(w)));
  let held = false;
  asked.forEach((w, i) => {
    if (!found[i].length || w.isDestroyed()) return;
    held = true;
    w.webContents.send('window:unsaved-pages', { action, pages: found[i] });
  });
  return !held;
}

async function hasUnsavedChanges(guest) {
  const answers = await Promise.all(guest.mainFrame.framesInSubtree.map((frame) => within(1000, frame.executeJavaScript(UNSAVED_CHECK)).catch((e) => {
    console.warn(`[flow] could not ask ${frame.url} about unsaved changes: ${e.message}`);
    return false;
  })));
  return answers.includes(true);
}

// Zoom is per page. Chromium zooms every page of a site together (webContents.setZoomLevel), so the guest preload
// zooms only its own page (webFrame.setZoomLevel), and main sets it again for each new document of the page.
const ZOOM_FACTORS = [0.25, 0.33, 0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4, 5];   // Chrome's steps
const levelOf = (factor) => Math.log(factor) / Math.log(1.2);

function setPageZoom(guest, level) {
  const page = pages.get(guest.id);
  page.zoom = Math.min(Math.max(level, levelOf(ZOOM_FACTORS[0])), levelOf(ZOOM_FACTORS[ZOOM_FACTORS.length - 1]));
  guest.send('flow:zoom', page.zoom);
  return page.zoom;
}

function zoomPage(guest, step) {
  const page = pages.get(guest.id);
  // ⌘0 takes a pinch away too, as Chrome's reset does (components/zoom/page_zoom.cc: the default zoom level and
  // SetPageScale(1)); only a page pinched before has one
  if (step === 0 && page.pinchReady) {
    if (!guest.debugger.isAttached()) guest.debugger.attach('1.3');
    guest.debugger.sendCommand('Emulation.setPageScaleFactor', { pageScaleFactor: 1 }).catch((err) => console.warn(`[flow] ⌘0 could not take a page's pinch away: ${err.message}`));
  }
  const factor = 1.2 ** (page.zoom || 0);
  let next = 1;
  if (step > 0) next = ZOOM_FACTORS.find((f) => f > factor + 0.001) || factor;
  else if (step < 0) next = ZOOM_FACTORS.findLast((f) => f < factor - 0.001) || factor;
  return setPageZoom(guest, levelOf(next));
}

// A two-finger pinch over a page zooms inside it as Chrome's does (MAC_NOTES 58 b): the page is magnified, not laid out
// again, and the point under the fingers stays under them. A webview never applies the pinch its guest receives, so main
// sets Chromium's own page scale on the guest's debugger and moves its visual viewport to keep that point still. From 1x
// (Chrome does not pinch below the page's own size) to 5x; a new document starts at 1x, as in Chrome.
const PINCH_MAX = 5;
const PINCH_GAIN = 0.01;   // a ctrl+wheel delta of -100 px (Chromium's trackpad pinch) is e^1 ≈ 2.7x
async function pinchPage(guest, p) {
  const page = pages.get(guest.id);
  if (!page || guest.isDestroyed()) return null;
  // set: straight to a scale, at a place (ox, oy)
  if (p && p.set !== undefined) {
    const to = Math.min(PINCH_MAX, Math.max(1, Number(p.set)));
    const ox = Number(p.ox), oy = Number(p.oy);
    if (!Number.isFinite(to) || !Number.isFinite(ox) || !Number.isFinite(oy)) return null;
    if (!guest.debugger.isAttached()) guest.debugger.attach('1.3');
    await guest.debugger.sendCommand('Emulation.setPageScaleFactor', { pageScaleFactor: to });
    guest.send('flow:pinch-anchor', { x: ox, y: oy });
    return to;
  }
  const d = Number(p && p.deltaY);
  const x = Number(p && p.x);
  const y = Number(p && p.y);
  const vv = p && p.vv;
  if (!Number.isFinite(d) || !Number.isFinite(x) || !Number.isFinite(y) || !vv || !(vv.s > 0)) return null;
  const from = vv.s;
  const to = Math.min(PINCH_MAX, Math.max(1, from * Math.exp(-d * PINCH_GAIN)));
  if (Math.abs(to - from) < 1e-4) return from;
  // the page point under the fingers, in the layout viewport: it must be under the same screen point at the new scale
  const ox = vv.ox + x / from - x / to;
  const oy = vv.oy + y / from - y / to;
  if (!page.pinchReady) {
    await guest.setVisualZoomLevelLimits(1, PINCH_MAX);
    // Chromium applies the guest's limits to its host window too: Flow's own window would then take every pinch that
    // goes past the page's most and magnify the whole board (owner, Nov 8 22:20). Flow's window never magnifies.
    const host = guest.hostWebContents;
    if (host && !host.isDestroyed()) await host.setVisualZoomLevelLimits(1, 1);
    page.pinchReady = true;
  }
  if (!guest.debugger.isAttached()) guest.debugger.attach('1.3');
  await guest.debugger.sendCommand('Emulation.setPageScaleFactor', { pageScaleFactor: to });
  guest.send('flow:pinch-anchor', { x: ox, y: oy });
  return to;
}

// A link to another app (zoommtg:, slack:, ...) opens only after the page's window asked inline (page:open-external,
// answered by answerExternal); no answer in 60 s is no. mailto: opens at once.
const asks = new Map();
let lastAsk = 0;
const isAppLink = (url) => /^[a-z][a-z0-9+.-]*:/i.test(url) &&
  !/^(https?|mailto|file|flow-file|javascript|data|blob|about|chrome|chrome-extension|chrome-untrusted|devtools|view-source|filesystem|ws|wss):/i.test(url);

function askExternal(guest, url, answer) {
  const host = guest.hostWebContents;
  if (!host || host.isDestroyed()) {
    console.warn(`[flow] blocked a page link to ${url}: its window is gone`);
    answer(false);
    return;
  }
  const requestId = ++lastAsk;
  const timer = setTimeout(() => {
    console.warn(`[flow] no answer about opening ${url} in 60 s, not opened`);
    settle(false);
  }, 60000);
  function settle(open) {
    clearTimeout(timer);
    asks.delete(requestId);
    answer(open);
  }
  asks.set(requestId, { hostId: host.id, guestId: guest.id, settle });
  host.send('page:open-external', { guestId: guest.id, url, requestId });
}

// A site's own sign-in on a page (HTTP auth): its window asks for a name and password in the page's area (page:login,
// answered by answerPageLogin; again: the last ones did not work) and the answer goes to the site. A page that starts
// another navigation or goes away, or no answer in 5 minutes, answers nothing, and the site's own page shows. A proxy's
// or a frame's sign-in is not asked. The name and password are never logged or kept.
const logins = new Map();   // request id -> { hostId, guestId, settle }
function askLogin(guest, url, again, callback) {
  const host = guest.hostWebContents;
  if (!host || host.isDestroyed()) {
    callback();
    return;
  }
  const requestId = ++lastAsk;
  const away = (details) => { if (details.isMainFrame && !details.isSameDocument) settle(null); };
  const timer = setTimeout(() => settle(null), 300000);
  function settle(answer) {
    if (!logins.delete(requestId)) return;
    clearTimeout(timer);
    if (!guest.isDestroyed()) guest.off('did-start-navigation', away);
    if (answer) callback(answer.user, answer.password);
    else callback();
  }
  logins.set(requestId, { hostId: host.id, guestId: guest.id, settle });
  guest.on('did-start-navigation', away);
  host.send('page:login', { guestId: guest.id, requestId, host: new URL(url).host, again });
}

// Page downloads go straight into the downloads folder, no dialog, "name (1).ext" on a clash (dev and test runs with
// FLOW_USER_DATA keep them in userData/Downloads). When one starts, its page's window is told (download:started) and
// says which workspace the page is in (download:workspace). When it is done, the page's tab shows it (page:download)
// and it lands in that workspace's downloads however the tab ended (download:done, to the page's window, or to the
// main window when that one has closed).
const downloaded = new Set();   // files Flow saved, the only paths showItemInFolder opens
const reserved = new Set();     // paths of downloads still running
const going = new Map();        // download id -> { hostId: the page's window, wsId: its workspace once that window says }
let downloadSeq = 0;
const downloadsDir = () => (process.env.FLOW_USER_DATA ? path.join(app.getPath('userData'), 'Downloads') : app.getPath('downloads'));

function downloadPath(name) {
  const dir = downloadsDir();
  fs.mkdirSync(dir, { recursive: true });
  const ext = path.extname(name);
  const base = path.basename(name, ext) || 'download';
  let file = path.join(dir, base + ext);
  for (let n = 1; fs.existsSync(file) || reserved.has(file); n++) file = path.join(dir, `${base} (${n})${ext}`);
  return file;
}

function trackDownload(item, wc) {
  const file = downloadPath(path.basename(item.getFilename() || 'download'));
  reserved.add(file);
  item.setSavePath(file);
  const id = ++downloadSeq;
  const guestId = wc && !wc.isDestroyed() && wc.getType() === 'webview' ? wc.id : null;
  const host = guestId == null ? null : wc.hostWebContents;
  const at = { hostId: host ? host.id : null, wsId: null };
  going.set(id, at);
  if (host && !host.isDestroyed()) host.send('download:started', { id, guestId });
  item.once('done', (_event, state) => {
    reserved.delete(file);
    going.delete(id);
    if (state === 'completed') downloaded.add(file);
    const d = { id, url: item.getURL(), file, state, bytes: item.getReceivedBytes() };
    const hostLive = !!host && !host.isDestroyed();
    if (hostLive && !wc.isDestroyed()) host.send('page:download', { ...d, guestId });
    const main = flowWindows().find((w) => mainContents.has(w.webContents.id));
    const to = hostLive ? host : main && main.webContents;
    if (to && at.wsId) to.send('download:done', { ...d, wsId: at.wsId });
    if (state !== 'completed') console.warn(`[flow] download of ${item.getURL()} ${state}`);
  });
}

// Chromium writes cookies to disk about every 30 s, so a crash could lose a login made just before it: changes are
// written within 2 s. Session cookies (no expiry) would end at every quit: they are kept for 30 days instead, so
// logins come back after a quit or a reboot, as with Chrome's "continue where you left off". SameSite=None ones are
// left alone: Electron's cookie API does not say whether a cookie is partitioned (CHIPS, a third-party frame's cookie
// kept per top-level site), and a copy would be unpartitioned, sent to that site from every page that embeds it.
const SESSION_COOKIE_DAYS = 30;
function keepSessionCookie(ses, c) {
  const host = c.domain.replace(/^\./, '');
  const details = { url: `${c.secure ? 'https' : 'http'}://${host}${c.path || '/'}`, name: c.name, value: c.value, path: c.path,
    secure: c.secure, httpOnly: c.httpOnly, sameSite: c.sameSite, expirationDate: Date.now() / 1000 + SESSION_COOKIE_DAYS * 86400 };
  if (!c.hostOnly) details.domain = c.domain;
  ses.cookies.set(details).catch((e) => console.error(`[flow] could not keep the session cookie ${c.name} of ${host}: ${e.message}`));
}

const PROMPTED = new Set(['media', 'geolocation', 'notifications', 'clipboard-read', 'midi', 'midiSysex', 'display-capture']);
const ALLOWED = new Set(['fullscreen', 'clipboard-sanitized-write', 'pointerLock', 'window-management']);
const decisions = new Map();   // `${origin} ${permission}` -> boolean, the user's answers, kept in the state file
const crossOriginFrame = (frame, top) => !!top && originOf(frame) !== originOf(top);

// The microphone and the camera are answered apart (media:audio, media:video), as in Chrome.
function permissionKeys(origin, permission, mediaTypes) {
  if (permission === 'media' && mediaTypes.length) return mediaTypes.map((t) => `${origin} media:${t}`);
  return [`${origin} ${permission}`];
}

// A site the owner allowed still gets nothing until macOS has granted Flow the device; macOS only shows its own
// prompt when Flow asks it, so ask on the first allowed use (MAC_NOTES 41 b).
async function macMedia(mediaTypes) {
  if (process.platform !== 'darwin') return true;
  const devices = mediaTypes.filter((t) => t === 'video' || t === 'audio').map((t) => (t === 'video' ? 'camera' : 'microphone'));
  for (const device of devices) {
    const status = systemPreferences.getMediaAccessStatus(device);
    if (status === 'granted') continue;
    if (status !== 'not-determined') {
      console.warn(`[flow] macOS has ${status} Flow's ${device}; turn it on in System Settings > Privacy & Security > ${device === 'camera' ? 'Camera' : 'Microphone'}`);
      return false;
    }
    if (!(await systemPreferences.askForMediaAccess(device))) return false;
  }
  return true;
}

// A page's camera and microphone answers, for the small control in its address bar, and that control's own answers. A
// preference (MAC_NOTES 41 b, owner: "turn off my camera"): off is kept for the site and refused before the site can ask,
// on is kept too. It is the same map the dialog writes, so the next ask matches whichever way the owner last chose.
const MEDIA = ['media:video', 'media:audio'];
const mediaDevices = (key) => (key === 'media:video' ? ['video'] : key === 'media:audio' ? ['audio'] : []);
function mediaState(origin) {
  return Object.fromEntries(MEDIA.map((m) => {
    const v = decisions.get(`${origin} ${m}`);
    return [m === 'media:video' ? 'camera' : 'microphone', v === true ? 'on' : v === false ? 'off' : 'ask'];
  }));
}
// The OS gate is the stricter one, so a site answer of "on" still reads off when macOS has the device blocked.
function macState(device) {
  if (process.platform !== 'darwin' || !systemPreferences.getMediaAccessStatus) return 'ask';
  const status = systemPreferences.getMediaAccessStatus(device);
  return status === 'granted' ? 'ask' : status === 'not-determined' ? 'ask' : 'off';
}
async function setMedia(guest, device, state) {
  const kind = device === 'camera' ? 'media:video' : device === 'microphone' ? 'media:audio' : null;
  if (!kind) throw new Error(`flow: no device ${device}`);
  const origin = mediaOrigin(guest);
  if (!origin) throw new Error('flow: this page has no site to answer for');
  const key = `${origin} ${kind}`;
  if (state === 'ask') decisions.delete(key);
  else decisions.set(key, state === 'on');
  store.setPermissions(Object.fromEntries(decisions));
  if (state === 'on' && process.platform === 'darwin' && systemPreferences.getMediaAccessStatus) {
    const os = systemPreferences.getMediaAccessStatus(device);
    if (os === 'not-determined' && systemPreferences.askForMediaAccess) {
      if (!(await systemPreferences.askForMediaAccess(device))) {
        decisions.set(key, false);
        store.setPermissions(Object.fromEntries(decisions));
        return mediaState(origin);
      }
    } else if (os !== 'granted') {
      decisions.set(key, false);
      store.setPermissions(Object.fromEntries(decisions));
    }
  }
  mediaChanged(guest);
  return mediaState(origin);
}
// The control in the address bar repaints whenever the site asks, so a fresh ask shows up without a reload.
function mediaChangedOnly(guest) {
  const p = guest && pages.get(guest.id);
  if (p) { const now = Date.now(); p.using.camera = now; p.using.microphone = now; }
  mediaChanged(guest);
}
function mediaChanged(guest) {
  const host = guest && guest.hostWebContents;
  if (host && !host.isDestroyed()) host.send('page:media-changed');
}
// `asked` is what the control's visibility turns on: a site that asked and was not yet answered for a device, or has an
// answer, shows it; a site that never asked stays bare (a file page included, whose origin is null).
function mediaFor(guest) {
  const origin = mediaOrigin(guest);
  const p = pages.get(guest.id);
  const now = Date.now();
  const asked = { camera: !!(p && p.asked.video), microphone: !!(p && p.asked.audio) };
  // `live`: the site is holding the device now, or was answered under a second ago (a grant takes a moment to apply).
  const live = { camera: !!p && now - (p.using.camera || 0) < 4000, microphone: !!p && now - (p.using.microphone || 0) < 4000 };
  return { origin, ...mediaState(origin), asked, live, mac: { camera: macState('camera'), microphone: macState('microphone') } };
}
// A page's own answer key. A file page has no origin, so it is keyed on its file: URL (the same page reopened gets the
// same answers, and no other page inherits them).
const mediaOrigin = (guest) => { const o = originOf(guest.getURL()); return o && o !== 'null' ? o : (guest.getURL() || '').replace(/#.*$/, ''); };
function originOf(u) {
  try { return new URL(u).origin; } catch { return ''; }
}
function permissionLabel(permission, details) {
  if (permission === 'media') {
    const types = details.mediaTypes || [];
    if (types.includes('video') && types.includes('audio')) return 'use your camera and microphone';
    if (types.includes('video')) return 'use your camera';
    return 'use your microphone';
  }
  return {
    geolocation: 'know your location',
    notifications: 'show notifications',
    'clipboard-read': 'read your clipboard',
    midi: 'use your MIDI devices',
    midiSysex: 'use your MIDI devices',
    'display-capture': 'record your screen',
  }[permission] || permission;
}

// A workspace file's HTML page (a report) runs in a session of its own that reaches no network: its proxy goes nowhere,
// loopback included, and its WebRTC may only use the proxy. No page policy covers WebRTC: STUN over UDP and TURN over
// TCP would reach the network from any frame of the page, a blank frame it makes included. Its pages are served only
// once it is cut off. Pages of either kind keep it (keepKind).
const FILE_PAGES = 'persist:flow-files';
const isFilePage = (url) => /^flow-file:[^?#]*\.html?(?:[?#]|$)/i.test(url || '');
const inFilePages = (wc) => wc.session === session.fromPartition(FILE_PAGES);
const crossesKind = (wc, url) => (inFilePages(wc) ? /^(?:https?|flow-file):/i.test(url) && !isFilePage(url) : isFilePage(url));

const SECURE_URLS = { urls: ['https://*/*'] };
const GOOGLE_SIGN_IN = /^https:\/\/accounts\.(?:google|youtube)\.com\//i;

// Electron's network stack sends no client hints with a navigation, which Chrome always does, so this adds Chrome's
// low-entropy hints to every https request and the high-entropy ones an origin asked for with Accept-CH.
function addClientHints(ses) {
  // Electron keeps one listener per webRequest event. This owns these two slots for persist:flow.
  const { low, high } = chromeHints();
  const lowHints = Object.entries(low).map(([name, value]) => ({ name, value, lower: name.toLowerCase() }));
  const highHints = new Map(Object.entries(high).map(([name, value]) => [name.toLowerCase(), { name, value }]));
  const accepted = new Map();
  ses.webRequest.onHeadersReceived(SECURE_URLS, (details, callback) => {
    const origin = new URL(details.url).origin;
    let found = false;
    let cleared = false;
    const requested = new Set();
    for (const [name, entries] of Object.entries(details.responseHeaders || {})) {
      const lower = name.toLowerCase();
      const values = Array.isArray(entries) ? entries : [entries];
      if (lower === 'clear-site-data' && values.some((value) => /(?:^|,)\s*"(?:clientHints|\*)"\s*(?:,|$)/i.test(String(value)))) cleared = true;
      if (lower !== 'accept-ch') continue;
      found = true;
      for (const value of values) {
        for (const token of String(value).split(',')) {
          const normalized = token.trim().toLowerCase();
          if (normalized) requested.add(normalized);
        }
      }
    }
    if (cleared) accepted.delete(origin);
    else if (found) accepted.set(origin, requested);
    callback({});
  });
  ses.webRequest.onBeforeSendHeaders(SECURE_URLS, (details, callback) => {
    const headers = details.requestHeaders;
    const present = new Map(Object.keys(headers).map((name) => [name.toLowerCase(), name]));
    for (const { name, value, lower } of lowHints) {
      if (present.has(lower)) headers[present.get(lower)] = value; else headers[name] = value;
    }
    for (const token of accepted.get(new URL(details.url).origin) || []) {
      const hint = highHints.get(token);
      if (!hint) continue;
      if (present.has(token)) headers[present.get(token)] = hint.value; else headers[hint.name] = hint.value;
    }
    if (GOOGLE_SIGN_IN.test(details.url)) headers[present.get('user-agent') || 'User-Agent'] = ELECTRON_UA;
    callback({ requestHeaders: headers });
  });
}

// A guest webview is created from webPreferences, so it keeps Chromium's own agent and brand list whatever the session
// says: Google then sees an engine with no Chrome brand and refuses the sign-in. Set the same identity on the guest and
// on its own debugger, which is what Chromium builds the client hints from.
// A cross-site iframe (its own renderer) and a worker take the override only from a debugging session of their own.
// Without one, DataDome's check at captcha-delivery.com and Cloudflare's Turnstile, both cross-site iframes, read a Chrome
// agent beside Electron's brand list with no "Google Chrome" and other languages, and neimanmarcus.com refused the page
// (measured on the Mac, Nov 9). So each one is attached as it starts, held until it has the same identity, and let run;
// an iframe's own iframes and workers are followed the same way. A popup a page opens (a sign-in window, hardenPopup)
// gets the same, from its first document.
function chromeIdentity(contents) {
  const identity = {
    userAgent: CHROME_UA,
    acceptLanguage: 'en-US,en',
    platform: NAVIGATOR_PLATFORM,
    userAgentMetadata: {
      brands: CHROME_BRANDS,
      fullVersionList: CHROME_FULL_BRANDS,
      fullVersion: process.versions.chrome,
      platform: 'macOS',
      platformVersion: process.getSystemVersion(),
      architecture: CHROME_ARCHITECTURES[process.arch].architecture,
      model: '',
      mobile: false,
      bitness: CHROME_ARCHITECTURES[process.arch].bitness,
      wow64: false,
    },
  };
  const FOLLOW = { autoAttach: true, waitForDebuggerOnStart: true, flatten: true };
  const dbg = contents.debugger;
  const send = (method, params, sessionId) => (sessionId ? dbg.sendCommand(method, params, sessionId) : dbg.sendCommand(method, params));
  const failed = (what) => (e) => console.error(`[flow] could not describe ${what} as Chrome: ${e.message}`);
  try {
    if (!dbg.isAttached()) dbg.attach('1.3');
    dbg.on('message', (_event, method, params) => {
      if (method !== 'Target.attachedToTarget') return;
      const { sessionId, targetInfo } = params;
      const what = `a page's ${targetInfo.type} ${targetInfo.url}`;
      const steps = [send('Network.setUserAgentOverride', identity, sessionId).catch(failed(what))];
      if (targetInfo.type === 'iframe') steps.push(send('Target.setAutoAttach', FOLLOW, sessionId).catch(failed(`the frames and workers of ${what}`)));
      Promise.all(steps)
        .then(() => send('Runtime.runIfWaitingForDebugger', {}, sessionId))
        .catch((e) => console.error(`[flow] could not let ${what} run: ${e.message}`));
    });
    send('Network.setUserAgentOverride', identity).catch(failed('this page'));
    send('Target.setAutoAttach', FOLLOW).catch(failed("this page's frames and workers"));
  } catch (e) {
    failed('this page')(e);
  }
}

// A guest gets its debugger once it is attached to its <webview>.
function chromeGuestIdentity(contents) {
  contents.once('did-attach', () => chromeIdentity(contents));
}

function setupPageSession() {
  for (const [key, allowed] of Object.entries(store.getPermissions())) if (typeof allowed === 'boolean') decisions.set(key, allowed);
  const pages = session.fromPartition('persist:flow');
  addClientHints(pages);
  setupPages(pages);
  passkeys.attach(pages, bringForward);
  const reports = session.fromPartition(FILE_PAGES);
  reports.setProxy({ proxyRules: 'socks5://127.0.0.1:1', proxyBypassRules: '<-loopback>' })
    .then(() => setupPages(reports), (e) => console.error(`[flow] reports will not open: their session could not be cut off the network: ${e.message}`));
}

function setupPages(ses) {
  // Not ses.setUserAgent(): it makes Chromium drop the brand list for every guest in the session. Guests get the agent
  // in chromeGuestIdentity instead, and the main window uses app.userAgentFallback above.
  ses.on('will-download', (_event, item, wc) => trackDownload(item, wc));
  files.serveOn(ses);
  let flushing = null;
  ses.cookies.on('changed', (_event, cookie, _cause, removed) => {
    if (!removed && cookie.session && cookie.sameSite !== 'no_restriction') keepSessionCookie(ses, cookie);
    if (flushing) return;
    flushing = setTimeout(() => {
      flushing = null;
      ses.cookies.flushStore().catch((e) => console.error(`[flow] could not save cookies: ${e.message}`));
    }, 2000);
  });
  // Being asked means the site is trying to use the device now: that is when the page's control shows. It goes again once
  // the request is answered and whatever came of it (active() below clears it when the device is not in use).
  ses.setPermissionRequestHandler((wc, permission, callback, details) => {
    if (permission === 'media') mediaChangedOnly(wc);
    // A plain link to another scheme never reaches setWindowOpenHandler: it asks for 'openExternal'. A web address
    // asked for this way (OAuth links in chat pages do it) is still Flow's to show, so it becomes a tab rather than
    // leaving for whatever browser is the default. Only a scheme another app owns goes out.
    if (permission === 'openExternal') {
      const url = details.externalURL || '';
      if (wc && wc.getType() === 'webview') {
        if (/^https?:/i.test(url)) {
          sendNewWindow(wc, url, 'foreground-tab');
          return callback(false);
        }
        if (isAppLink(url)) return askExternal(wc, url, callback);
      }
      if (/^mailto:/i.test(url)) return callback(true);
      console.warn(`[flow] blocked a page link to ${url}`);
      return callback(false);
    }
    if (ALLOWED.has(permission)) return callback(true);
    if (!PROMPTED.has(permission)) return callback(false);
    if (permission === 'notifications' && details.isMainFrame === false && crossOriginFrame(details.requestingUrl, wc.getURL())) return callback(false);
    let origin = '';
    try {
      origin = new URL(details.requestingUrl || wc.getURL()).origin;
    } catch (e) {
      return callback(false);
    }
    const keys = permissionKeys(origin, permission, details.mediaTypes || []);
    const grant = (allowed) => {
      if (permission === 'media') mediaChangedOnly(wc);
      if (!allowed || permission !== 'media') return callback(allowed);
      macMedia(details.mediaTypes || []).then(callback, (e) => {
        console.error(`[flow] could not ask macOS for the camera or microphone: ${e.message}`);
        callback(false);
      });
    };
    if (keys.some((k) => decisions.get(k) === false)) return callback(false);
  if (permission === 'media') {
    const p = pages.get(wc.id);
    if (p) for (const t of details.mediaTypes || []) p.asked[t] = true;
  }
  mediaChanged(wc);
    if (keys.every((k) => decisions.get(k) === true)) return grant(true);
    const host = wc.hostWebContents;
    const win = host ? BrowserWindow.fromWebContents(host) : null;
    const box = { type: 'question', buttons: ['allow', "don't allow"], defaultId: 1, cancelId: 1, message: `${origin} wants to ${permissionLabel(permission, details)}` };
    (win ? dialog.showMessageBox(win, box) : dialog.showMessageBox(box)).then(({ response }) => {
      for (const k of keys) decisions.set(k, response === 0);
      store.setPermissions(Object.fromEntries(decisions));
      grant(response === 0);
    }, (e) => {
      console.error(`[flow] permission prompt failed: ${e.message}`);
      callback(false);
    });
  });
  // What a page reads (Notification.permission, permissions.query) and what Chromium checks before showing a
  // notification: the user's answer. One never asked stays granted, Electron's default, since Electron has no "ask".
  // A cross-origin iframe never gets notifications, as in Chrome, which reads "denied" there.
  ses.setPermissionCheckHandler((_wc, permission, requestingOrigin, details) => {
    if (permission === 'notifications' && crossOriginFrame(requestingOrigin, details.embeddingOrigin)) return false;
    if (!PROMPTED.has(permission) || !URL.canParse(requestingOrigin)) return true;
    const keys = permissionKeys(new URL(requestingOrigin).origin, permission, details.mediaType ? [details.mediaType] : []);
    return !keys.some((k) => decisions.get(k) === false);
  });
}

app.on('web-contents-created', (_event, contents) => {
  const type = contents.getType();
  if (type === 'window') {
    contents.on('will-attach-webview', (event, webPreferences, params) => {
      webPreferences.preload = path.join(__dirname, 'guest-preload.js');
      webPreferences.nodeIntegration = false;
      // the preload runs in every frame of a page (still sandboxed, isolated, with no Node): in an iframe it only reports
      // wheels and scrolls for the swipe between pages (guest-preload.js); a page's iframes get nothing else from it
      webPreferences.nodeIntegrationInSubFrames = true;
      webPreferences.contextIsolation = true;
      webPreferences.sandbox = true;
      webPreferences.webSecurity = true;
      webPreferences.allowRunningInsecureContent = false;
      webPreferences.webviewTag = false;
      webPreferences.experimentalFeatures = false;
      webPreferences.spellcheck = true;
      delete webPreferences.enableBlinkFeatures;
      // Every page runs in persist:flow and a report in FILE_PAGES, whatever partition its <webview> asked for: Electron
      // builds the guest from webPreferences, so params.partition alone would leave a webview without the attribute in
      // the default session.
      const src = params.src || '';
      webPreferences.partition = isFilePage(src) ? FILE_PAGES : 'persist:flow';
      params.partition = webPreferences.partition;
      if (src && !/^(https?:|flow-file:|about:blank$)/i.test(src)) {
        event.preventDefault();
        console.warn(`[flow] refused a webview for ${src}`);
        return;
      }
      nextRestore = takeRestore(contents.id, src);
      if (nextRestore) delete params.src;
    });
  } else if (type === 'webview') {
    chromeGuestIdentity(contents);
    hardenGuest(contents);
    pageTexts.watch(contents);
  }
});

// ---------- Full Disk Access (macOS) ----------

// Flow's terminals and agents, and touch.js's trackpad settings, reach what macOS keeps behind Full Disk Access, and only
// the person at the Mac can turn it on. One grant lasts through every build: Flow's code identity is fixed (sign-flow.sh,
// so.flow.app and one certificate). Opening a file that only Full Disk Access may read tells: EPERM without it.
// FLOW_FULL_DISK_PROBE (paths, colon-separated) checks other files instead, on any platform.
const FULL_DISK_FILES = process.env.FLOW_FULL_DISK_PROBE ? process.env.FLOW_FULL_DISK_PROBE.split(':').filter(Boolean)
  : process.platform === 'darwin' ? [path.join(HOME, 'Library/Application Support/com.apple.TCC/TCC.db'), '/Library/Application Support/com.apple.TCC/TCC.db']
    : [];
const FULL_DISK_SETTINGS = 'x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles';
const FULL_DISK_EVERY_MS = 3000;
const FULL_DISK_SAY = {
  granted: 'on',
  needed: 'off',
  restart: 'on for a new Flow process; this one keeps the old answer until Flow starts again',
  unknown: `no answer from ${FULL_DISK_FILES.join(', ')}`,
};
// state: 'granted', 'needed', 'restart' or 'unknown'. The setup card (app.js) goes to the first main window that asks,
// at most once a launch; card is that window while the card shows.
const fullDisk = { state: null, wanting: new Set(), card: null, shown: false, sent: null, timer: null, checking: null };

// { file, reads } for the first file that answers, null when none does
async function readsProtected() {
  for (const file of FULL_DISK_FILES) {
    let fh = null;
    try {
      fh = await fs.promises.open(file, 'r');
      await fh.read(Buffer.alloc(1), 0, 1, 0);
      return { file, reads: true };
    } catch (e) {
      if (e.code === 'EPERM') return { file, reads: false };
    } finally {
      if (fh) await fh.close().catch(() => {});
    }
  }
  return null;
}

// macOS can keep a running process on the answer it had before the grant; a new process of Flow's gets the one it has now
const newProcessReads = (file) => new Promise((resolve) => {
  execFile('/usr/bin/head', ['-c', '1', file], { timeout: 5000 }, (err) => resolve(!err));
});

async function fullDiskNow() {
  const r = await readsProtected();
  if (!r) return 'unknown';
  if (r.reads) return 'granted';
  return (await newProcessReads(r.file)) ? 'restart' : 'needed';
}

function checkFullDisk() {
  if (!fullDisk.checking) {
    fullDisk.checking = fullDiskNow().then((state) => {
      if (state !== fullDisk.state) console.log(`[flow] full disk access: ${FULL_DISK_SAY[state]}`);
      fullDisk.state = state;
      updateFullDisk();
    }, (e) => console.error(`[flow] could not check full disk access: ${e.message}`)).finally(() => { fullDisk.checking = null; });
  }
  return fullDisk.checking;
}

// The card window hears each change; the card goes for good once Flow has the access. While it shows, Flow checks again
// every FULL_DISK_EVERY_MS and whenever a Flow window comes to the front.
function updateFullDisk() {
  const lacking = fullDisk.state === 'needed' || fullDisk.state === 'restart';
  if (lacking && !fullDisk.shown) {
    const wc = [...fullDisk.wanting].find((w) => !w.isDestroyed() && mainContents.has(w.id));
    if (wc) {
      fullDisk.shown = true;
      fullDisk.card = wc;
      wc.once('destroyed', () => closeFullDiskCard(wc));
    }
  }
  const say = fullDisk.state === 'granted' ? 'granted' : lacking ? fullDisk.state : null;
  if (fullDisk.card && say && say !== fullDisk.sent) {
    fullDisk.sent = say;
    fullDisk.card.send('access:full-disk', say);
  }
  if (say === 'granted') fullDisk.card = null;
  if (fullDisk.card && !fullDisk.timer) fullDisk.timer = setInterval(checkFullDisk, FULL_DISK_EVERY_MS);
  if (!fullDisk.card && fullDisk.timer) {
    clearInterval(fullDisk.timer);
    fullDisk.timer = null;
  }
}

function closeFullDiskCard(wc) {
  if (fullDisk.card !== wc) return;
  fullDisk.card = null;
  updateFullDisk();
}

// Quits as ⌘Q quits (every window is kept) and starts Flow again once this process has exited. A packaged Flow on macOS
// starts through LaunchServices, as from the Dock, so it is its own responsible process and macOS reads Flow's own grants
// for it (MAC_NOTES 82); -n so a test copy never brings up another Flow. Its FLOW_ variables and arguments go with it.
let restartAfterQuit = false;
function restartFlow() {
  restartAfterQuit = true;
  app.quit();
}
function relaunchFlow() {
  const bundle = path.resolve(process.execPath, '..', '..', '..');
  if (process.platform !== 'darwin' || !app.isPackaged || path.extname(bundle) !== '.app') {
    app.relaunch();
    console.log('[flow] restarting: Flow starts again once it has exited');
    return;
  }
  const env = Object.keys(process.env).filter((k) => k.startsWith('FLOW_')).flatMap((k) => ['--env', `${k}=${process.env[k]}`]);
  const args = process.argv.slice(1);
  app.relaunch({ execPath: '/usr/bin/open', args: ['-n', ...(BACKGROUND ? ['-g'] : []), ...env, bundle, ...(args.length ? ['--args', ...args] : [])] });
  console.log(`[flow] restarting: open -n ${bundle} once Flow has exited`);
}

// ---------- hibernating (batch 29) ----------

// A workspace's terminals as the state has them: its windows, open or closed, and its agent (src/space/agent.js).
const stateTerms = (ws) => [...(Array.isArray(ws.windows) ? ws.windows : []), ...(Array.isArray(ws.closed) ? ws.closed : []),
  ...(ws.agent && typeof ws.agent === 'object' ? [ws.agent] : [])];

// A window as the state has it, open or closed: { ws, w }, or null when the state does not have it (yet).
// Every workspace the state has: the tree (children all the way down), those in the trash, and one a version 11 close
// kept for its undo.
function stateWorkspaces(doc) {
  const out = [];
  const walk = (list) => {
    for (const ws of Array.isArray(list) ? list : []) if (ws && typeof ws === 'object') { out.push(ws); walk(ws.children); }
  };
  walk(doc && doc.ws);
  for (const e of doc && Array.isArray(doc.trash) ? doc.trash : []) walk(e && e.ws ? [e.ws] : []);
  for (const u of doc && doc.ui && Array.isArray(doc.ui.workspaceUndos) ? doc.ui.workspaceUndos : []) walk(u && u.ws ? [u.ws] : []);
  return out;
}

function stateWindow(id) {
  const doc = store.load();
  for (const ws of stateWorkspaces(doc)) {
    const w = stateTerms(ws).find((x) => x && String(x.id) === id);
    if (w) return { ws, w };
  }
  return null;
}

// The workspace agent's spec when that is what found is, so it hibernates and wakes with its own flags.
const agentSpace = (found) => (found && found.ws.agent === found.w ? { sessionId: String(found.w.sessionId || ''), ws: String(found.ws.id), name: String(found.ws.name || found.ws.id) } : null);

// Main's own look at whether a window may hibernate (the renderer's view can be old); pty checks its processes.
function hibernate(id, opts) {
  const found = stateWindow(id), w = found && found.w;
  const why = !w ? '' : w.type !== 'term' || w.cmd !== 'claude' ? 'not a claude window'
    : w.host ? 'runs on another host' : w.attach ? 'attached to a session flow did not start'
      : w.mate ? 'a teammate' : w.awake === true ? 'kept awake' : '';
  const space = agentSpace(found);
  return why ? { ok: false, reason: why } : pty.hibernate(id, { byHand: !!(opts && opts.byHand), ...(space ? { space } : {}) });
}

// A wake with no record is a plain resume of the window's conversation in its folder, and a fork with no transcript of its
// own starts as that fork again: as the renderer says, else as the state has them.
function wakeOpts(id, opts) {
  const o = opts && typeof opts === 'object' ? opts : {};
  const found = stateWindow(id), space = o.space && typeof o.space === 'object' ? o.space : agentSpace(found);
  const folder = found ? found.w.cwd || found.ws.folder : '';
  return {
    ...(space ? { space } : {}),
    sessionId: o.sessionId ? String(o.sessionId) : found && found.w.sessionId ? String(found.w.sessionId) : '',
    forkFrom: o.forkFrom ? String(o.forkFrom) : found && found.w.forkFrom ? String(found.w.forkFrom) : '',
    cwd: o.cwd ? String(o.cwd) : folder ? String(folder) : '',
    cols: Number(o.cols) || 0,
    rows: Number(o.rows) || 0,
  };
}

// The windows the state has, open or closed, in the tree or the trash: id -> hibernated.
function knownWindows() {
  const known = new Map();
  for (const ws of stateWorkspaces(store.load())) {
    for (const w of stateTerms(ws)) {
      if (w && w.id != null) known.set(String(w.id), !!w.hibernated);
    }
  }
  return known;
}

const HIBERNATE_AFTER = [1, 5, 15, 30, 0];   // minutes; 0 is never
function hibernateMinutes() {
  const doc = store.load(), m = doc && doc.ui ? doc.ui.hibernateMin : undefined;
  return HIBERNATE_AFTER.includes(m) ? m : 5;
}

// ---------- the workspace agent's MCP server (src/space/mcp.js) ----------

let claudeConfigDir = '';   // the CLAUDE_CONFIG_DIR Flow's terminals run with (pty's login environment), else ~/.claude
const spaceCalls = new Map();   // call id -> { resolve, reject, timer, wc }
let spaceCallN = 0;
/* A call to the main window's flowCtl (src/space/ctl.js): the board's model lives there. */
function spaceCall(method, args, ms = 120000) {
  const win = flowWindows().find((w) => mainContents.has(w.webContents.id));
  if (!win) return Promise.reject(new Error('Flow\'s main window is not open'));
  const id = ++spaceCallN;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { spaceCalls.delete(id); reject(new Error(`Flow's window did not answer ${method} within ${ms / 1000} s`)); }, ms);
    spaceCalls.set(id, { resolve, reject, timer, wc: win.webContents.id });
    win.webContents.send('space:call', id, method, args);
  });
}
/* The text on a page window's shown tab (its live guest at url, else its first), read in a world of its own so the page's
   scripts cannot see or change the reading. { title, text, cut } or { error }. */
async function pageText(guestIds, url, chars) {
  const live = (Array.isArray(guestIds) ? guestIds : []).map((id) => webContents.fromId(Number(id)))
    .filter((g) => g && !g.isDestroyed() && g.getType() === 'webview' && pages.has(g.id));
  const guest = live.find((g) => g.getURL() === url) || live[0];
  if (!guest) return { error: 'the page is not loaded (its window is not on screen or not opened yet)' };
  const n = Math.max(0, Math.min(40000, Number(chars) || 0));
  return guest.executeJavaScriptInIsolatedWorld(1717, [{ code: `(() => { const t = document.body ? document.body.innerText : ''; return { title: document.title, url: location.href, text: t.slice(0, ${n}), cut: t.length > ${n} }; })()` }]);
}
/* What the open terminals are doing, read off their screens, and since when, from their transcripts:
   id -> { state: working|waiting|idle|other|not running, since, lastWrite }. */
async function terminalStates(list) {
  const out = {};
  await Promise.all((Array.isArray(list) ? list : []).slice(0, 400).map(async (t) => {
    const id = String(t && t.id);
    const r = await pty.screen(id, { host: t && t.host ? String(t.host) : '', attach: t && t.attach ? String(t.attach) : '', lines: 1 })
      .catch((e) => ({ ok: false, error: e.message }));
    const state = r.ok ? r.state : 'not running';
    let since = 0, lastWrite = 0;
    if (t && t.sessionId) {
      try {
        const dir = claudeConfigDir || path.join(HOME, '.claude');
        lastWrite = spaceTurns.lastWrite(dir, String(t.sessionId));
        since = state === 'working' ? spaceTurns.recent(dir, String(t.sessionId), 1).lastPromptAt : lastWrite;
      } catch (e) {
        console.error(`[flow] could not read ${t.sessionId}'s transcript for its state: ${e.message}`);
      }
    }
    out[id] = { state, since: since || 0, lastWrite: lastWrite || 0 };
  }));
  return out;
}
/* The workspace agent's conversation for the Workspace Bar (src/space/bar.js): its last turns, each reply as its last
   text block, read again only when its transcript changed. { turns } or { turns: [], missing: true } before it has one. */
const THREAD_MAX = 80, THREAD_TEXT = 4000;
const threads = new Map();   // session id -> { size, mtimeMs, count, value }
function agentThread(sessionId, count) {
  const n = Math.max(1, Math.min(THREAD_MAX, Math.floor(count) || 30));
  const dir = claudeConfigDir || path.join(HOME, '.claude');
  const file = spaceTurns.find(dir, sessionId);
  if (!file) return { turns: [], missing: true };
  let st;
  try {
    st = fs.statSync(file);
  } catch (e) {
    if (e.code === 'ENOENT') return { turns: [], missing: true };
    throw e;
  }
  const had = threads.get(sessionId);
  if (had && had.size === st.size && had.mtimeMs === st.mtimeMs && had.count === n) return had.value;
  const r = spaceTurns.recent(dir, sessionId, n, THREAD_TEXT, true);
  const value = { turns: r.turns.map((t) => ({ role: t.role, at: t.at, textAt: t.textAt || 0, text: t.text, uuid: t.uuid || null })) };
  threads.set(sessionId, { size: st.size, mtimeMs: st.mtimeMs, count: n, value });
  return value;
}

// ---------- IPC ----------

function trusted(event) {
  const frame = event.senderFrame;
  return flowContents.has(event.sender.id) && !!frame && !frame.parent;
}

function handle(channel, fn) {
  ipcMain.handle(channel, (event, ...args) => {
    if (!trusted(event)) throw new Error(`flow: ${channel} is only available to Flow windows`);
    return fn(event, ...args);
  });
}

function on(channel, fn) {
  ipcMain.on(channel, (event, ...args) => {
    if (!trusted(event)) {
      console.warn(`[flow] ignored ${channel} from an untrusted sender`);
      return;
    }
    fn(event, ...args);
  });
}

// ⌘V of an image in a terminal: Claude Code takes an image by its file path. Never written under ~/.claude.
// Electron 45's clipboard is the promise-based ClipboardItem API (readImage() is gone).
async function saveClipboardImage() {
  for (const item of await clipboard.read()) {
    const type = item.types.includes('image/png') ? 'image/png' : item.types.find((t) => t.startsWith('image/'));
    if (!type) continue;
    const data = Buffer.from(await (await item.getType(type)).arrayBuffer());
    const png = type === 'image/png' ? data : nativeImage.createFromBuffer(data).toPNG();
    if (!png.length) continue;
    const dir = path.join(app.getPath('userData'), 'pasted-images');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = path.join(dir, `paste-${new Date().toISOString().replace(/[:.]/g, '-')}-${crypto.randomBytes(3).toString('hex')}.png`);
    fs.writeFileSync(file, png, { mode: 0o600, flag: 'wx' });
    return file;
  }
  return null;
}

function setupIpc() {
  ipcMain.on('flow:info', (event) => {
    event.returnValue = trusted(event) ? { version: app.getVersion() } : { version: '' };
  });

  handle('state:load', (event) => store.load(event.sender.id));
  on('state:save', (event, obj, pages, base) => store.save(obj, event.sender.id, shownPages(pages), base));
  on('fingers:wanted', (event) => touch.want(event.sender));
  on('access:full-disk-wanted', (event) => {
    const wc = event.sender;
    if (!mainContents.has(wc.id)) return;
    // asked again from the card's window: its page was replaced, and the card with it
    if (fullDisk.card === wc) closeFullDiskCard(wc);
    if (!fullDisk.wanting.has(wc)) {
      fullDisk.wanting.add(wc);
      wc.once('destroyed', () => fullDisk.wanting.delete(wc));
    }
    updateFullDisk();
  });
  on('access:full-disk-open', () => {
    shell.openExternal(FULL_DISK_SETTINGS).catch((e) => console.error(`[flow] could not open Full Disk Access in System Settings: ${e.message}`));
  });
  on('access:full-disk-closed', (event) => closeFullDiskCard(event.sender));
  on('app:restart', () => restartFlow());
  on('win:lights', (event, shown) => {
    const w = BrowserWindow.fromWebContents(event.sender);
    if (process.platform !== 'darwin' || !w || w.isDestroyed()) return;
    lightsShown.set(w, shown === true);
    w.setWindowButtonVisibility(shown === true);
  });
  // a frameless window's own controls (the sidebar's .wctl); its menu button opens the app menu, which has no bar here
  on('win:control', (event, what, x, y) => {
    const w = BrowserWindow.fromWebContents(event.sender);
    if (!w || w.isDestroyed()) return;
    if (what === 'close') w.close();
    else if (what === 'minimize') w.minimize();
    else if (what === 'maximize') { if (w.isMaximized()) w.unmaximize(); else w.maximize(); }
    else if (what === 'menu') Menu.getApplicationMenu().popup({ window: w, x: Math.round(Number(x) || 0), y: Math.round(Number(y) || 0) });
  });
  handle('win:state', (event) => {
    const w = BrowserWindow.fromWebContents(event.sender);
    return w ? { maximized: w.isMaximized(), fullScreen: w.isFullScreen() } : null;
  });
  handle('state:flush', (event, obj, pages, base) => store.flush(obj, event.sender.id, shownPages(pages), base));

  handle('term:open', (event, opts) => pty.open(event.sender, opts));
  on('term:write', (event, id, data) => pty.write(event.sender.id, id, data));
  on('term:resize', (event, id, cols, rows) => pty.resize(event.sender.id, id, cols, rows));
  on('term:detach', (event, id) => pty.detach(event.sender.id, id));
  handle('term:kill', (_event, id, opts) => pty.kill(id, opts));
  handle('term:restoreAttach', (_event, id, opts) => pty.restoreAttach(id, opts));
  handle('term:exists', (_event, id, opts) => pty.exists(id, opts));
  handle('term:list', (_event, expected) => pty.list(expected));
  handle('term:panes', (_event, id, opts) => pty.panes(id, opts));
  handle('term:liveSessions', (_event, ids) => pty.liveSessions(ids));
  handle('term:titles', (_event, ids) => pty.titles(ids));
  handle('term:find', (_event, id, op, opts) => pty.find(id, op, opts));
  handle('term:breakPane', (_event, id, paneId, newId) => pty.breakPane(id, paneId, newId));
  handle('term:joinPane', (event, srcId, dstId) => pty.joinPane(event.sender.id, srcId, dstId));
  handle('term:teammate', (_event, id, paneId, opts) => pty.teammate(id, paneId, opts));
  handle('term:resumeCommand', (_event, sessionId, opts) => pty.resumeCommand(sessionId, opts));
  handle('term:holds', (_event, id, sessionId, opts) => pty.holds(id, sessionId, opts));
  handle('term:hibernate', (_event, id, opts) => hibernate(String(id), opts));
  handle('term:wake', (_event, id, opts) => pty.wake(String(id), wakeOpts(String(id), opts)));
  // the workspace agent (src/space/agents.js): its Claude started with no terminal client, the owner's words typed in,
  // and the titles that say whether it works
  handle('agent:start', (_event, id, opts) => pty.startAgent(String(id), opts));
  handle('agent:type', (_event, id, text) => pty.agentType(String(id), String(text)));
  handle('agent:status', (_event, ids) => pty.agentStatus(Array.isArray(ids) ? ids.map(String) : []));
  handle('agent:turn', (_event, session, uuid) => pty.agentTurn(String(session), String(uuid || '')));
  handle('agent:stop', (_event, id) => pty.agentStop(String(id)));
  handle('agent:thread', (_event, session, count) => agentThread(String(session), Number(count)));
  handle('term:slept', (_event, id) => pty.slept(String(id)));
  handle('term:forget', (_event, id) => pty.forget(String(id)));
  handle('term:held', () => pty.held());
  handle('term:branch', (_event, id) => pty.branch(String(id)));
  handle('term:front', (_event, id) => pty.front(String(id)));

  on('space:reply', (event, id, r) => {
    const c = spaceCalls.get(id);
    if (!c || c.wc !== event.sender.id) return;
    spaceCalls.delete(id);
    clearTimeout(c.timer);
    if (r && r.ok) c.resolve(r.value);
    else c.reject(new Error((r && r.error) || 'no answer'));
  });
  handle('space:config', (_event, scope) => space.configFor(scope));
  on('space:said', (_event, scope, text) => space.noteSaid(scope, text));
  handle('space:type', (_event, id, text, enter, opts) => pty.typeInto(String(id), String(text), !!enter, opts));
  handle('space:states', (_event, list) => terminalStates(list));

  handle('sessions:list', () => sessions.list());
  handle('sessions:search', (_event, query, opts) => sessions.search(query, opts));
  // Only the two guards that reopen a conversation ask this. A claude Flow has just ended (still exiting) is left out:
  // the window opens at once, and pty's open starts its terminal's claude once that one has exited.
  handle('sessions:running', async () => (await sessions.running()).filter((r) => !pty.isEnding(r.pid)));
  handle('sessions:has', (_event, id) => sessions.has(id));
  // Ask's index (sessions.js query, sessions-index.js): units of everything Flow can take the owner to, by words and
  // vectors, and the text of the ones the panel cites
  handle('search:query', (_event, opts) => sessions.query(opts));
  handle('search:passages', (_event, ids) => sessions.passages(ids));
  handle('search:embed', (_event, texts) => sessions.embed(texts));
  handle('search:info', () => sessions.info());
  handle('search:conversations', (_event, opts) => sessions.conversations(opts));
  handle('search:segments', (_event, id) => sessions.segments(id));
  handle('search:df', (_event, words) => sessions.df(words));
  handle('search:suggest', (_event, words) => sessions.suggest(words));
  // Ask's sources from a pop-out (goto.js): the main window goes there and comes forward
  handle('goto:go', (_event, where, x) => {
    const win = flowWindows().find((w) => mainContents.has(w.webContents.id));
    if (!win) return { ok: false, error: 'the main window is not open' };
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
    win.webContents.send('goto', where, x);
    return { ok: true };
  });
  // the Ports view (ports-view.js): the port manager's list, or why there is none. A manager that took the connection
  // but does not answer (stopped, hung) says so after 8 s instead of holding the view.
  handle('ports:list', async () => {
    try {
      return { ok: true, ...(await portsClient.list({ timeout: 8000 })) };
    } catch (e) {
      if (!(e instanceof portsClient.PortsError)) throw e;
      return { ok: false, missing: e.code === 'no-manager', error: e.message };
    }
  });

  // Ask's ordered list (src/rank): updates follow on rank:update to the window that asked, the last one final.
  handle('rank:run', (event, input) => askRank.run(event.sender, input));
  handle('rank:stop', (_event, id) => askRank.stop(id));
  handle('rank:warm', () => askRank.warm());

  handle('files:list', (_event, host, dir) => files.list(host, dir));
  handle('files:exist', (_event, paths) => files.exist(paths));
  handle('files:open', async (_event, host, file, how) => {
    const r = await files.open(host, file, how === 'dropped' ? 'dropped' : undefined);
    // a file opened in its own app is one Flow opened: Ask finds it by its lines
    if (r && r.app && !host) sessions.fileOpened(file).catch((e) => console.error(`[flow] search index: ${e.message}`));
    return r;
  });
  on('files:watch', (event, dirs) => files.watch(event.sender, dirs));
  on('files:reveal', (_event, file) => files.reveal(file));
  handle('files:copy', (_event, host, p, macDir) => vmfiles.copy(host, p, macDir == null ? undefined : macDir));
  handle('files:put', (_event, macFile, host, dir, opts) => vmfiles.put(macFile, host, dir, opts));
  handle('files:retry', () => vmfiles.retryNow());

  // A space already in a pop-out comes forward instead of opening twice. A pop-out on its way out never comes back:
  // its space opens again once it has saved and closed. frame: where a new pop-out opens (one closePopout gave).
  const openWindow = (h, frame) => {
    const space = spaceOf(h);
    const open = space && popoutOf(space);
    if (open && leaving.has(open)) open.once('closed', () => { if (!quitting) openWindow(h, frame); });
    else if (open) bringForward(open);
    else createWindow(h, false, frame);
  };
  const frameOf = (f) => (f && typeof f === 'object' && ['x', 'y', 'width', 'height'].every((k) => Number.isFinite(f[k]))
    ? { x: f.x, y: f.y, width: f.width, height: f.height, maximized: !!f.maximized, fullScreen: !!f.fullScreen } : undefined);
  // Flow Ask's answer box (answer.js): the places of a ranked list with their quoted lines and the answer as prose,
  // read from the index; a conversation's window and workspace come from Flow's own state
  const windowOf = (sessionId) => {
    const doc = store.load();
    for (const ws of doc && Array.isArray(doc.ws) ? doc.ws : []) {
      for (const w of [...(ws.windows || []), ...(ws.closed || [])]) {
        if (w && w.sessionId === sessionId) return { title: w.title || w.label || '', ws: ws.name || '' };
      }
    }
    return null;
  };
  // s-tree's conversation families (src/forktree.js) give the prose its "a branch of ..." lines; a build without them says
  // no relation
  let tree = null;
  try {
    tree = require('./forktree');
  } catch (e) {
    if (e.code !== 'MODULE_NOT_FOUND' || !String(e.message).includes("'./forktree'")) throw e;
  }
  handle('answer:places', (_event, req) => answer.places(req, {
    passages: sessions.passages, embed: sessions.embed, windowOf, tree,
    sentences: typeof sessions.query === 'function' ? (q) => sessions.query(q) : null,
  }));
  // A native menu at the pointer for the renderer's own items (term.js's terminal menu): the chosen item's id, or null
  // when it is dismissed.
  handle('menu:popup', (event, items, at) => new Promise((resolve) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    const list = Array.isArray(items) ? items.slice(0, 30) : [];
    if (!win || !list.length) { resolve(null); return; }
    let chosen = null;
    const menu = Menu.buildFromTemplate(list.map((it) => (it && it.type === 'separator' ? { type: 'separator' }
      : { label: String(it && it.label), enabled: !(it && it.enabled === false), click: () => { chosen = String(it.id); } })));
    const p = at && Number.isFinite(at.x) && Number.isFinite(at.y) ? { x: Math.round(at.x), y: Math.round(at.y) } : {};
    menu.popup({ window: win, ...p, callback: () => resolve(chosen) });
  }));
  // the Flow window's own undo, redo or paste: app.js's when no note has the keys (the Edit menu sends it 'undo' and
  // 'redo'), and term.js's terminal menu, whose Paste goes in as ⌘V does (into xterm's textarea, then its paste handler)
  on('edit:native', (event, cmd) => {
    if (cmd === 'undo') event.sender.undo();
    else if (cmd === 'redo') event.sender.redo();
    else if (cmd === 'paste') event.sender.paste();
    else console.warn(`[flow] edit:native: no such edit ${String(cmd).slice(0, 40)}`);
  });
  on('window:open', (_event, hash, frame) => openWindow(String(hash || '').replace(/^#/, ''), frameOf(frame)));
  // A workspace closed while it is popped out (app.js closeWorkspace): its pop-out closes at once, saving what it shows,
  // with no question about unsaved pages (owner, Nov 1 20:46), and its frame comes back, for an undo to open it there
  // again. Null when no window holds that workspace.
  handle('popouts:close', async (_event, space) => {
    const win = space && typeof space === 'object' && space.ws ? popoutOf({ ws: String(space.ws) }) : null;
    if (!win) return null;
    const entry = popouts.get(win);
    const closed = new Promise((resolve) => win.once('closed', resolve));
    if (!leaving.has(win)) {
      closeAnyway.add(win);
      win.close();
    }
    await closed;
    return { ...entry.bounds, maximized: !!entry.maximized, fullScreen: !!entry.fullScreen };
  });
  handle('popouts:list', () => openSpaces());
  handle('popouts:frames', () => openSpaceFrames());
  handle('popouts:focus', (_event, space) => {
    const win = space && typeof space === 'object' && space.ws ? popoutOf({ ws: String(space.ws) }) : null;
    if (!win || leaving.has(win)) return false;
    bringForward(win);
    return true;
  });
  handle('dialog:pickFolder', async (event, defaultPath) => {
    let start = defaultPath ? String(defaultPath) : HOME;
    if (start === '~' || start.startsWith('~/')) start = path.join(HOME, start.slice(1));
    const win = BrowserWindow.fromWebContents(event.sender);
    const r = await dialog.showOpenDialog(win, { properties: ['openDirectory', 'createDirectory'], defaultPath: start, buttonLabel: 'Choose' });
    return r.canceled || !r.filePaths.length ? null : r.filePaths[0];
  });
  handle('clipboard:saveImage', () => saveClipboardImage());
  handle('clipboard:writeText', (_event, text) => clipboard.writeText(String(text)));

  // A Flow window acts only on the pages it holds.
  const ownedPage = (event, guestId) => {
    const guest = webContents.fromId(Number(guestId));
    const host = guest && !guest.isDestroyed() && guest.getType() === 'webview' ? guest.hostWebContents : null;
    const page = host && host.id === event.sender.id ? pages.get(guest.id) : null;
    return page ? { guest, page } : null;
  };
  const guestOf = (event, guestId) => {
    const owned = ownedPage(event, guestId);
    if (owned) return owned.guest;
    throw new Error(`flow: no page ${guestId} in this window`);
  };
  on('page:visible', (event, guestId, visible) => {
    const owned = ownedPage(event, guestId);
    if (!owned) return;
    const next = visible === true;
    if (next) owned.page.sleeping = false;
    if (owned.page.visible === next) return;
    owned.page.visible = next;
    for (const win of owned.page.popups) syncPopupVisibility(win, owned.page);
  });
  ipcMain.on('page:sleep', (event, guestId, sleeping) => {
    event.returnValue = false;
    if (!trusted(event)) {
      console.warn('[flow] ignored page:sleep from an untrusted sender');
      return;
    }
    const owned = ownedPage(event, guestId);
    if (!owned) return;
    if (sleeping === true) {
      if (owned.page.popups.size || owned.page.openingPopups.size) return;
      owned.page.sleeping = true;
    } else owned.page.sleeping = false;
    event.returnValue = true;
  });
  handle('page:allowUnload', (event, guestId) => allowUnload(guestOf(event, guestId)));
  handle('page:hasUnsavedChanges', (event, guestId) => hasUnsavedChanges(guestOf(event, guestId)));
  handle('page:zoom', (event, guestId, step) => zoomPage(guestOf(event, guestId), Math.sign(Number(step) || 0)));
  handle('page:pinch', (event, guestId, p) => pinchPage(guestOf(event, guestId), p));
  handle('page:setZoom', (event, guestId, level) => setPageZoom(guestOf(event, guestId), Number(level) || 0));
  handle('page:history', (event, guestId) => pageHistory(guestOf(event, guestId)));
  handle('page:media', (event, guestId) => mediaFor(guestOf(event, guestId)));
  handle('page:setMedia', (event, guestId, device, state) => setMedia(guestOf(event, guestId), String(device), String(state)));
  handle('page:pdfPlace', (event, guestId) => pdfPlace(guestOf(event, guestId)));
  handle('page:pdfShown', (event, guestId, at) => pdfShown(guestOf(event, guestId), at));
  on('window:unsaved-shown', (event) => unsavedShown.add(event.sender.id));
  on('window:flush-shown', (event, shown) => (shown === false ? forgetFlush(event.sender.id) : flushShown.add(event.sender.id)));
  on('window:pages-flushed', (event, id) => {
    const f = flushWaits.get(id);
    if (f && f.wcId === event.sender.id) f.done();
  });
  on('window:close-anyway', (event, action) => {
    if (action === 'quit') {
      quitAnyway = true;
      app.quit();
      return;
    }
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win) return;
    closeAnyway.add(win);
    win.close();
  });
  handle('page:restoreNext', (event, src, history) => expectRestore(event.sender.id, String(src), history));
  on('page:answerExternal', (event, requestId, open) => {
    const ask = asks.get(requestId);
    if (!ask || ask.hostId !== event.sender.id) {
      console.warn(`[flow] answerExternal: no open question ${requestId} for this window`);
      return;
    }
    ask.settle(open === true);
  });
  on('page:answerLogin', (event, requestId, answer) => {
    const login = logins.get(requestId);
    if (!login || login.hostId !== event.sender.id) {
      console.warn(`[flow] answerPageLogin: no open sign-in ${requestId} for this window`);
      return;
    }
    login.settle(answer && typeof answer.user === 'string' && typeof answer.password === 'string' ? answer : null);
  });
  on('download:workspace', (event, id, wsId) => {
    const at = going.get(id);
    if (!at || at.hostId !== event.sender.id || typeof wsId !== 'string' || !wsId) {
      console.warn(`[flow] download:workspace: no download ${id} started in this window`);
      return;
    }
    at.wsId = wsId;
  });
  ipcMain.on('flow:page-navigate', pageNavigating);
  ipcMain.on('flow:edited', (event) => {
    if (pages.has(event.sender.id)) touched.add(event.sender.id);
  });
  // a page's swipe between pages is tracking (true; asked again while it does) or was cancelled (false): the trackpad's
  // scroll events are held back from the page meanwhile, as Chrome's history swiper does (guest-preload.js)
  ipcMain.on('flow:swipe-hold', (event, on) => { if (pages.has(event.sender.id)) touch.holdScroll(!!on); });
  // a page zoomed before a layer's pinch has that zoom set again as the layer goes (guest-preload.js zoomBack): sent
  // before the reply to this synchronous message, so it is queued in the page before the page goes on
  ipcMain.on('flow:zoom-keep', (event, s) => {
    const guest = event.sender, to = Number(s);
    if (pages.has(guest.id) && to > 1 && to <= PINCH_MAX) {
      if (!guest.debugger.isAttached()) guest.debugger.attach('1.3');
      guest.debugger.sendCommand('Emulation.setPageScaleFactor', { pageScaleFactor: to }).catch((err) => console.warn(`[flow] a page's zoom could not be kept at ${to}: ${err.message}`));
    }
    event.returnValue = null;
  });
  // a page that two fingers' touch has just scrolled follows that touch's moves (touch.js followTouch)
  ipcMain.on('flow:touch-follow', (event, id) => { if (pages.has(event.sender.id) && Number.isInteger(id)) touch.followTouch(event.sender, id); });
  // a page that has just loaded asks whether the trackpad stream runs and how many fingers are down (guest-preload.js)
  ipcMain.handle('flow:touch-state', (event) => (pages.has(event.sender.id) ? touch.touchState(event.sender.hostWebContents) : null));
  on('shell:showItemInFolder', (_event, file) => {
    if (!downloaded.has(file)) {
      console.warn(`[flow] showItemInFolder refused ${file}: not a file Flow downloaded`);
      return;
    }
    shell.showItemInFolder(file);
  });
  on('shell:openExternal', (_event, url) => {
    if (!/^(https?|mailto):/i.test(url)) {
      console.warn(`[flow] openExternal refused ${url}`);
      return;
    }
    shell.openExternal(url).catch((e) => console.error(`[flow] could not open ${url}: ${e.message}`));
  });
}

// ---------- app ----------

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  store = new Store(app.getPath('userData'), { broadcast: broadcastState, onCorrupt: reportCorruptState, alive: (id) => flowContents.has(id),
    isMain: (id) => mainContents.has(id), workspaceOf: workspaceOfContents });
  vmfiles.init({ spawn: pty.sshSpawn, sshRetry: pty.sshRetry, openPath: (f) => shell.openPath(f), cacheDir: path.join(app.getPath('userData'), 'vm-files'), downloads: downloadsDir() });
  askvm.install({ sessions, rank: require('./rank/flow'), answer: require('./answer'), digests: require('./digests'), pageText: require('./page-text'), store, pty, handle,
    send: (channel, ...args) => { for (const w of flowWindows()) w.webContents.send(channel, ...args); }, userData: app.getPath('userData') });
  files.init({ store, home: HOME, vm: vmfiles });
  spaceAgent.init({ userData: app.getPath('userData') });
  askRank.init({ sessions, store, userData: app.getPath('userData') });
  pty.init({ socket: SOCKET, version: app.getVersion(), userData: app.getPath('userData'),
    notify: (channel, ...args) => { for (const w of flowWindows()) w.webContents.send(channel, ...args); } }).then((env) => {
    if (env.CLAUDE_CONFIG_DIR) sessions.setClaudeDir(env.CLAUDE_CONFIG_DIR.replace(/^~(?=$|\/)/, HOME));
    if (env.CLAUDE_CONFIG_DIR) claudeConfigDir = env.CLAUDE_CONFIG_DIR.replace(/^~(?=$|\/)/, HOME);
    if (env.CODEX_HOME) sessions.setCodexDir(env.CODEX_HOME.replace(/^~(?=$|\/)/, HOME));
    sessions.setTmux(pty.info());
  });

  app.on('second-instance', () => {
    if (openedWhileQuitting()) return;
    const w = flowWindows()[0];
    if (!w) {
      if (app.isReady()) createWindow('', true);
      return;
    }
    if (BACKGROUND) {
      showInBackground(w);
      return;
    }
    if (w.isMinimized()) w.restore();
    w.show();
    w.focus();
  });

  // Ask reads the store's document as it is when a question comes (notes just typed), not only the file it writes.
  let searchDoc = null;
  let searchRev = 0;
  sessions.setStateFile(path.join(app.getPath('userData'), 'flow-state.json'), () => {
    if (store.doc !== searchDoc) {
      searchDoc = store.doc;
      searchRev += 1;
    }
    return { rev: searchRev, doc: searchDoc };
  });
  pageTexts.init({ onText: (p) => sessions.pageText(p) });
  sessions.setPagesFresh(() => pageTexts.refresh());
  sessions.onIndexed((e) => {
    for (const w of flowWindows()) w.webContents.send('search:indexed', e);
  });

  app.whenReady().then(() => {
    app.setAboutPanelOptions({ applicationName: 'Flow', applicationVersion: app.getVersion(), iconPath: ICON });
    if (process.platform === 'darwin' && !app.isPackaged) app.dock.setIcon(ICON);
    // Flow's own authenticator keeps credentials in Flow's login-keychain namespace and asks macOS to verify the owner
    // before every use. The separate hybrid transport lets the owner use a passkey from a phone.
    try {
      app.configureWebAuthn({ hybridTransport: true, platformPasskeys: false, touchID: { useDefaultKeychain: true, promptReason: 'use your Flow passkey on $1' } });
    } catch (e) {
      console.error(`[flow] passkeys unavailable: ${e.message}`);
    }
    setupPageSession();
    // Flow holds no port: a sign-in that must come back on a fixed port gets it from the port manager while it waits.
    portsInstall.ensureRunning({ appPath: app.getAppPath() }).then((r) => {
      if (r.ok) console.log(`[flow] port manager: ${r.mode} on ${r.socket}, pid ${r.pid}${r.started ? ', started' : ''}`);
      else console.error(`[flow] the port manager is not running (${r.mode} on ${r.socket}): ${r.error}`);
    });
    // before any window can hibernate or wake one (pty waits for it)
    pty.tidyRecords(knownWindows());
    setupIpc();
    space.start({ dir: path.join(app.getPath('userData'), 'space'), call: spaceCall, claudeDir: () => claudeConfigDir || path.join(HOME, '.claude'),
      pty: { screen: pty.screen, typeInto: pty.typeInto }, pageText, appPath: app.getAppPath(), version: app.getVersion() })
      .then((r) => console.log(`[flow] workspace agent tools on ${r.socket}`), (e) => console.error(`[flow] the workspace agent's tools are not available: ${e.message}`));
    buildMenu();
    touch.start();
    // Ask's fork tree (forktree.js): which conversations are branches of which, read from the transcripts in its own thread
    tree.start({ env: pty.ready() });
    createWindow('', true);
    if (FULL_DISK_FILES.length) checkFullDisk();
    // Pop-outs open at the last quit or crash come back where they were; one for a workspace that is gone is dropped.
    const doc = store.load();
    const known = new Set(FlowTree.nodes(doc && Array.isArray(doc.ws) ? doc.ws : []).map((w) => w.id));
    for (const p of store.getPopouts().slice()) {
      const solo = new URLSearchParams(p.hash).get('solo');
      if (solo && !known.has(solo)) continue;
      createWindow(p.hash, false, { ...p.bounds, maximized: p.maximized, fullScreen: p.fullScreen });
    }
    savePopouts(false);
    // Warm the sessions index so the first search is instant.
    setTimeout(() => {
      sessions.list().catch((e) => console.error(`[flow] could not index Claude Code sessions: ${e.message}`));
      digests.start().catch((e) => console.error(`[flow] could not start the conversation records: ${e.message}`));
    }, 1500);
  });

  app.on('activate', () => {
    if (openedWhileQuitting()) return;
    if (app.isReady() && flowWindows().length === 0) createWindow('', true);
  });

  // back from System Settings, say
  app.on('browser-window-focus', () => {
    if (fullDisk.card) checkFullDisk();
  });

  app.on('before-quit', (event) => {
    const wins = flowWindows();
    if (!quitReady && wins.some((w) => (!quitAnyway && unsavedShown.has(w.webContents.id)) || flushShown.has(w.webContents.id))) {
      event.preventDefault();
      if (quitChecking) return;
      quitChecking = true;
      (async () => {
        if (!quitAnyway && !(await mayClose(wins, 'quit'))) return false;
        quitGone = true;
        for (const w of BrowserWindow.getAllWindows()) leaveScreen(w);
        await flushPagesOf(flowWindows());
        return true;
      })().then((go) => {
        quitChecking = false;
        if (!go) {
          restartAfterQuit = false;
          return;
        }
        quitReady = true;
        app.quit();
      }, (e) => {
        quitChecking = false;
        console.error(`[flow] could not ask the windows before quitting, quitting: ${e.message}`);
        quitReady = true;
        app.quit();
      });
      return;
    }
    // The windows close now, in no fixed order, each saving as it goes (no store yet: a second instance quitting).
    if (store) store.freezeOwners();
    quitting = true;
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });

  let exiting = false;
  app.on('will-quit', (event) => {
    if (exiting) {
      event.preventDefault();
      return;
    }
    // the quit can no longer be called off: only now may the relauncher wait for this process to exit
    if (restartAfterQuit) {
      restartAfterQuit = false;
      relaunchFlow();
    }
    try {
      store.flushPending();
    } catch (e) {
      console.error(`[flow] could not save state on quit: ${e.message}`);
    }
    try {
      digests.stop();
    } catch (e) {
      console.error(`[flow] could not stop the conversation records: ${e.message}`);
    }
    try {
      sessions.stop();
    } catch (e) {
      console.error(`[flow] could not stop the session index: ${e.message}`);
    }
    askRank.close();
    try {
      vmfiles.shutdown();
    } catch (e) {
      console.error(`[flow] could not end the VM file loops: ${e.message}`);
    }
    try {
      touch.stop();
    } catch (e) {
      console.error(`[flow] could not stop the trackpad touches: ${e.message}`);
    }
    tree.stop().catch((e) => console.error(`[flow] could not stop the fork tree: ${e.message}`));
    try {
      askvm.stop();
    } catch (e) {
      console.error(`[flow] could not stop Ask's sender: ${e.message}`);
    }
    try {
      space.stop();
    } catch (e) {
      console.error(`[flow] could not close the workspace agent's socket: ${e.message}`);
    }
    try {
      portsInstall.stop();
    } catch (e) {
      console.error(`[flow] could not let go of the port manager: ${e.message}`);
    }
    if (!pty.pending()) return;
    // Quit only once every terminal client has reported its exit (pty.shutdown says why).
    event.preventDefault();
    exiting = true;
    pty.shutdown()
      .catch((e) => console.error(`[flow] quit: ${e.message}`))
      .finally(() => app.exit(0));
  });
}

