'use strict';
// The text of the pages Flow shows, for the search index (sessions-index.js, search/live.js): read once a page has
// loaded or moved to another address within itself, again when Ask is about to search (what a page shows now), in an
// isolated world so the page's own scripts never see the read, and handed to the index, which keeps it on this Mac
// only. A file shown as a page is read from the file itself, except a VM file, which only its page has here.

const TEXT_JS = `(() => {
  const b = document.body;
  return { url: location.href, title: document.title, text: b ? b.innerText.slice(0, 524288) : '' };
})()`;
const WORLD = 1099;
const SETTLE_MS = 1500;
const AGAIN_MS = 2000;
const READ_MS = 3000;
const WANTED = /^(?:https?:|flow-file:\/\/vm\/|flow-file:\/\/mac\/[^?#]*\.html?(?:[?#]|$))/i;

const guests = new Map();   // webContents id -> { wc, timer, at, sig }
let give = null;

/* onText({ url, title, text, at }): where each page's text goes. */
function init({ onText }) {
  give = onText;
}

function watch(wc) {
  const g = { wc, timer: null, at: 0, sig: '' };
  guests.set(wc.id, g);
  const soon = () => {
    clearTimeout(g.timer);
    g.timer = setTimeout(() => read(g).catch((e) => console.warn(`[flow] page text: ${e.message}`)), SETTLE_MS);
  };
  wc.on('did-stop-loading', soon);
  wc.on('did-navigate-in-page', soon);
  wc.once('destroyed', () => {
    clearTimeout(g.timer);
    guests.delete(wc.id);
  });
}

async function read(g) {
  const wc = g.wc;
  if (!give || wc.isDestroyed() || wc.isLoading() || !WANTED.test(wc.getURL())) return;
  g.at = Date.now();
  let r;
  try {
    r = await Promise.race([
      wc.executeJavaScriptInIsolatedWorld(WORLD, [{ code: TEXT_JS }]),
      new Promise((resolve) => setTimeout(() => resolve(null), READ_MS)),
    ]);
  } catch (e) {
    // a page that went away or crashed while it was read says nothing
    if (wc.isDestroyed()) return;
    throw e;
  }
  if (!r || typeof r.text !== 'string' || !WANTED.test(String(r.url || ''))) return;
  const sig = `${r.url}\n${r.title}\n${r.text.length}\n${r.text.slice(0, 2000)}\n${r.text.slice(-2000)}`;
  if (sig === g.sig) return;
  g.sig = sig;
  await give({ url: String(r.url), title: String(r.title || ''), text: r.text, at: Date.now() });
}

/* Before a search: every page not read in the last AGAIN_MS is read again. */
function refresh() {
  const now = Date.now();
  return Promise.all([...guests.values()].filter((g) => now - g.at >= AGAIN_MS).map((g) => read(g).catch((e) => console.warn(`[flow] page text: ${e.message}`))));
}

module.exports = { init, watch, refresh };
