/* FlowGoTo: takes the owner to the exact place an Ask source names (ASK.md "where" shapes, ~/portwork/search/
   ui-bridge.md). app.js mounts it with hooks into its model; goTo(where, { excerpt, text, title }) resolves to
   { ok, error? } once the place is on screen:
   - turn: the conversation's Flow window (woken or reopened if need be), else it resumes in a new window here (the
     sidebar's openConversation, so the live-elsewhere rules are the ⌘K ones; a VM conversation, where.host, in a window
     on the VM); then its terminal scrolls to the turn through tmux's copy mode (flow.term.find), which marks it;
   - note: the note opens (a note window, or the ✎ pane of an agent or page window) with the caret on the line, lit 2 s;
   - page: its tab shows (opened where it is saved, else here, when no window has it), and the text is found on the
     page and flashes;
   - file: it opens as a page (files-main) at the line, which flashes;
   - window: its workspace and space, and the window focused; with no winId the workspace (and zone) only;
   - scroll: the window focused and its terminal scrolled to that part of its scrollback.
   In a pop-out everything goes to the main window (flow.goTo). */
(() => {
  'use strict';

  const flow = window.flow;
  let H = null;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const fail = (error) => ({ ok: false, error });
  /* a window just made gets its note editors as it is built: a line in one is tried for up to ms */
  async function lineIn(ws, w, key, line, ms = 2000) {
    const end = Date.now() + ms;
    for (;;) {
      if (NOTES().goLine(ws, w, key, line)) return OK;
      if (Date.now() > end) return fail('its note has no such line');
      await sleep(100);
    }
  }
  const OK = { ok: true };
  const wsById = (id) => (id && H.WS.find((ws) => ws.id === id)) || null;
  const goWs = (ws) => { const i = H.WS.indexOf(ws); if (i >= 0 && i !== H.cur && !H.SOLO) H.go(i); };
  const NOTES = () => window.FlowNotes;

  /* ---------- what to look for in a terminal: short runs of whole words, as Claude Code draws them ---------- */
  /* Claude Code draws markdown (no **, `, # or list marks), wraps long lines itself at the width it had when it drew
     them, and puts "❯ " or "⏺ " in front of a turn: a phrase is a line's first whole words, under 40 characters, then
     under 24 and 14 for a terminal that was narrow when the turn was drawn (tmux finds nothing across a wrap). */
  const clean = (l) => String(l).replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/\*\*|__|`/g, '')
    .replace(/^\s*(?:[-*+•]\s+|\d+[.)]\s+|#+\s+|>\s+|❯\s*|⏺\s*)/, '').replace(/\s+/g, ' ').trim();
  function phrases(...texts) {
    const lines = [];
    for (const text of texts) {
      for (const line of String(text || '').split('\n')) {
        if (/^\s*```/.test(line)) continue;
        const l = clean(line).replace(/^…\s*|\s*…$/g, '');
        if (l.length >= 8 && !lines.includes(l)) lines.push(l);
      }
    }
    const out = [];
    for (const max of [40, 24, 14]) {
      for (const l of lines.slice(0, 3)) {
        let p = '';
        for (const word of l.split(' ')) {
          if (`${p} ${word}`.trim().length > max) break;
          p = `${p} ${word}`.trim();
        }
        if (p.length < 8) p = l.slice(0, max);
        if (!out.includes(p)) out.push(p);
      }
    }
    return out;
  }

  /* Claude Code's input box on the screen, as pty.js inputBox reads it: the lines between the last two full-width
     rules, the first starting with its prompt. */
  function boxShows(text, cols) {
    const lines = text.split('\n'), rules = [];
    lines.forEach((l, i) => { if (l.length >= cols - 1 && /^─+$/.test(l)) rules.push(i); });
    if (rules.length < 2) return false;
    return /^[❯!](?:[  ]|$)/.test(lines[rules[rules.length - 2] + 1] || '');
  }
  /* The window's terminal is attached, and a Claude in it shows its input box (the lines under its history), so the
     history is all drawn: { ok } or { error } after ms. */
  async function termReady(w, ms) {
    const end = Date.now() + ms;
    for (;;) {
      const t = H.term(w.id);
      if (t && t.state === 'open' && (w.cmd !== 'claude' || boxShows(t.getText(), t.cols))) return OK;
      if (Date.now() > end) return fail(t && t.state === 'open' ? 'its claude did not show its input box' : 'its terminal did not open');
      await sleep(200);
    }
  }

  /* Scrolls the window's terminal up to the first of the phrases found (nearest the end first), which tmux marks. A
     phrase not found leaves the view where it was. */
  const termOpts = (w) => (w.host ? { host: w.host, attach: w.attach } : undefined);
  /* Out of tmux's copy mode, back at the end: the input box shows again, and a search starts from the end (tmux searches
     up from where its last search began, so a turn below the last one found would be missed). */
  async function toEnd(w) {
    const t = H.term(w.id);
    if (t && t.state === 'open') await flow.term.find(w.id, { leave: true }, termOpts(w));
  }
  /* patience: ms to keep looking in a window that has just opened or woken, whose claude may still be drawing its
     history (the screen it shows first can be the one saved when it went to sleep, input box and all) */
  async function findIn(w, list, patience = 0) {
    const opts = termOpts(w);
    const end = Date.now() + patience;
    for (;;) {
      for (const text of list) {
        const r = await flow.term.find(w.id, { text: text.toLowerCase(), step: 0 }, opts);
        if (!r || !r.ok) return fail((r && r.error) || 'could not search the terminal');
        if (r.found) return { ok: true, phrase: text };
      }
      await flow.term.find(w.id, { leave: true }, opts);
      if (Date.now() > end) return fail('not in what this terminal holds');
      await sleep(400);
    }
  }

  async function wakeIfAsleep(ws, w) {
    const t = H.term(w.id);
    if (!w.hibernated && !(t && (t.state === 'asleep' || t.state === 'waking'))) return OK;
    const r = await H.wakeWin(ws, w);
    return r && r.ok === false ? fail(r.error || r.reason || 'it would not wake') : OK;
  }

  /* ---------- each kind ---------- */
  async function turn(where, x) {
    const id = String(where.sessionId || '').toLowerCase();
    if (!id) return fail('no conversation');
    let w = await window.FlowSidebar.openConversation({ id, cwd: where.cwd || '', title: x.title || '', running: undefined, host: where.host || '' }, true);
    if (!w) {
      const L = [...H.WS].map((ws) => ({ ws, w: ws.windows.find((v) => v.sessionId === id) })).find((y) => y.w);
      if (!L) return fail('could not open the conversation');
      w = L.w;
    }
    const L = H.locate(w.id);
    if (!L) return fail('its window went away');
    H.focusWin(L.ws, L.w);
    const t0 = H.term(L.w.id);
    const fresh = !t0 || t0.state !== 'open';
    const woke = await wakeIfAsleep(L.ws, L.w);
    if (!woke.ok) return woke;
    await toEnd(L.w);
    const ready = await termReady(L.w, 30000);
    if (!ready.ok) return ready;
    const list = phrases(x.text, x.excerpt);
    if (!list.length) return OK;
    const r = await findIn(L.w, list, fresh ? 8000 : 0);
    if (!r.ok) H.toast(`that turn is older than what ${H.title(L.ws, L.w)} still shows`, 5000);
    return r.ok ? { ok: true, window: L.w.id, phrase: r.phrase } : { ...r, window: L.w.id };
  }

  async function scroll(where, x) {
    const L = H.locateAny(where.winId);
    if (!L) return fail('that window is gone');
    goWs(L.ws);
    if (L.ws.closed.includes(L.w)) H.reopen(L.ws, L.w.id);
    const now = H.locate(L.w.id);
    if (!now) return fail('could not open that window');
    H.focusWin(now.ws, now.w);
    const t0 = H.term(now.w.id);
    const fresh = !t0 || t0.state !== 'open';
    const woke = await wakeIfAsleep(now.ws, now.w);
    if (!woke.ok) return woke;
    await toEnd(now.w);
    const ready = await termReady(now.w, 15000);
    if (!ready.ok) return ready;
    const list = phrases(x.excerpt, x.text);
    const r = list.length ? await findIn(now.w, list, fresh ? 4000 : 0) : OK;
    if (!r.ok) H.toast(`that part of ${H.title(now.ws, now.w)} has scrolled out of what it keeps`, 5000);
    return r.ok ? { ok: true, window: now.w.id, phrase: r.phrase } : r;
  }

  /* The note's window: a note window for an id in ws.notes; an agent's (win:<id>) or a page's ✎ pane (page:<key>); an
     ended agent's (session:<conversation>), which comes back in the ✎ pane of its conversation opened again. */
  async function note(where, x) {
    const nid = String(where.noteId || '');
    const line = Number(where.line) || 1;
    if (nid.startsWith('session:')) {
      const w = await window.FlowSidebar.openConversation({ id: nid.slice(8).toLowerCase(), cwd: where.cwd || '', title: x.title || '', running: undefined }, true);
      const L = w && H.locate(w.id);
      if (!L) return fail('could not open the conversation the note was kept with');
      H.focusWin(L.ws, L.w);
      return lineIn(L.ws, L.w, `win:${L.w.id}`, line);
    }
    if (nid.startsWith('win:')) {
      const L = H.locateAny(nid.slice(4));
      if (!L) return fail('that window is gone');
      goWs(L.ws);
      if (L.ws.closed.includes(L.w)) H.reopen(L.ws, L.w.id);
      const now = H.locate(L.w.id);
      if (!now) return fail('could not open that window');
      H.focusWin(now.ws, now.w);
      return lineIn(now.ws, now.w, `win:${now.w.id}`, line);
    }
    if (nid.startsWith('page:')) {
      const key = nid.slice(5);
      const rec = (NOTES().records() || []).find((r) => r.key === key);
      if (!rec) return fail('that page and its note are gone');
      const at = await showPage(rec.url);
      if (!at.ok) return at;
      return lineIn(at.ws, at.w, `page:${at.w.id}`, line);
    }
    const ws = H.WS.find((s) => s.notes.some((n) => n.id === nid));
    if (!ws) return fail('that note is gone');
    goWs(ws);
    const w = NOTES().open(ws, nid);
    if (!w) return fail('could not open the note');
    return lineIn(ws, w, `note:${nid}`, line);
  }

  /* A page by its address, shown: the tab of a window that has it (any workspace, this one first), else opened where
     it is saved, else here. { ok, ws, w, page } once its window is on screen. */
  async function showPage(url, winId) {
    const key = (u) => (NOTES() && NOTES().key(u)) || String(u || '').replace(/#.*$/, '').replace(/\/+$/, '');
    const k = key(url);
    const tabOf = (w) => (Array.isArray(w.tabs) ? w.tabs.findIndex((t) => key(t.url) === k) : -1);
    const here = H.WS[H.cur];
    const order = [here, ...H.WS.filter((ws) => ws !== here)];
    let at = null;
    const asked = winId ? H.locate(winId) : null;
    if (asked && asked.w.type === 'page' && tabOf(asked.w) >= 0) at = { ws: asked.ws, w: asked.w, i: tabOf(asked.w) };
    for (const ws of order) {
      if (at) break;
      const w = ws.windows.find((v) => v.type === 'page' && tabOf(v) >= 0);
      if (w) at = { ws, w, i: tabOf(w) };
    }
    if (at) {
      goWs(at.ws);
      H.focusWin(at.ws, at.w);
      const p = H.page(at.w.id);
      if (p && p.selectTab && (at.w.tab || 0) !== at.i) p.selectTab(at.i);
      return { ok: true, ws: at.ws, w: at.w };
    }
    const savedIn = order.find((ws) => (ws.saved || []).some((s) => key(s.url) === k)) || here;
    goWs(savedIn);
    const w = window.FlowSidebar.openUrl(savedIn, url);
    if (!w) return fail('could not open the page');
    const L = H.locate(w.id);
    if (!L) return fail('could not open the page');
    H.focusWin(L.ws, L.w);
    return { ok: true, ws: L.ws, w: L.w };
  }

  /* The shown tab has loaded (its live page answers): true, or false after ms. */
  async function loaded(w, ms) {
    const end = Date.now() + ms;
    for (;;) {
      const p = H.page(w.id);
      if (p && !p.isLoading() && p.guests().length) return true;
      if (Date.now() > end) return false;
      await sleep(150);
    }
  }

  /* On the shown page, the first of these texts it has, flashed 2.5 s; a page that fills in after it loads is asked
     again for up to 6 s. */
  async function flashOn(w, texts, line) {
    const end = Date.now() + 6000;
    for (;;) {
      const p = H.page(w.id);
      if (!p) return fail('the page went away');
      if (line && await p.findQuote('', { line, ms: 2500 })) return OK;
      for (const t of texts) if (await p.findQuote(t, { ms: 2500 })) return { ok: true, text: t };
      if (Date.now() > end) return fail('the page does not show that text now');
      await sleep(500);
    }
  }
  /* What to find on a page: the source's text, then its sentences, longest first, a few at most. */
  function pageTexts(...texts) {
    const out = [];
    for (const t of texts) {
      const s = String(t || '').replace(/^…\s*|\s*…$/g, '').replace(/\s+/g, ' ').trim();
      if (!s) continue;
      if (s.length <= 300) out.push(s);
      const parts = s.split(/(?<=[.!?])\s+/).map((x) => x.trim()).filter((x) => x.length >= 12).sort((a, b) => b.length - a.length);
      out.push(...parts.slice(0, 4));
    }
    return [...new Set(out)];
  }

  async function page(where, x) {
    const at = await showPage(where.url, where.winId);
    if (!at.ok) return at;
    if (!(await loaded(at.w, 15000))) return fail('the page did not load');
    const texts = pageTexts(where.text, x.excerpt, x.text);
    if (!texts.length) return OK;
    const r = await flashOn(at.w, texts, 0);
    if (!r.ok) H.toast(`${H.title(at.ws, at.w)} does not show that text now`, 5000);
    return r;
  }

  async function file(where, x) {
    const p = String(where.path || '');
    const line = Number(where.line) || 0;
    const name = p.split('/').pop() || p;
    let r = await flow.files.open(null, p);
    /* a file Flow opened before (the index holds only those) is opened again wherever it is now, as a drop would */
    if (r && r.error === 'not in a workspace folder') r = await flow.files.open(null, p, 'dropped');
    if (!r || r.error) { H.toast(`could not open ${name}: ${(r && r.error) || 'no answer'}`, 5000); return fail((r && r.error) || 'could not open it'); }
    if (r.app) return { ok: true, app: true };
    const at = await showPage(r.url);
    if (!at.ok) return at;
    if (!(await loaded(at.w, 15000))) return fail('the file did not load');
    const first = String(x.text || x.excerpt || '').split('\n').map(clean).find((l) => l.length >= 4) || '';
    const found = await flashOn(at.w, first ? [first] : [], line);
    if (!found.ok) H.toast(`${name} has no line ${line} now`, 5000);
    return found;
  }

  async function win(where) {
    if (!where.winId) {
      const ws = wsById(where.ws);
      if (!ws) return fail('that workspace is gone');
      goWs(ws);
      if (where.zone || ws.at) H.showSpace(ws, where.zone && H.zoneById(ws, where.zone) ? where.zone : null);
      return OK;
    }
    const L = H.locateAny(where.winId);
    if (!L) return fail('that window is gone');
    goWs(L.ws);
    if (L.ws.closed.includes(L.w)) H.reopen(L.ws, L.w.id);
    const now = H.locate(L.w.id);
    if (!now) return fail('could not open that window');
    H.focusWin(now.ws, now.w);
    return OK;
  }

  const KINDS = { turn, note, page, file, window: win, scroll };
  /* x: what the source said of itself ({ excerpt, text, title }), used to find the place inside a terminal or page. */
  async function goTo(where, x = {}) {
    if (!where || !KINDS[where.kind]) return fail(`cannot go to a ${where && where.kind}`);
    if (H.SOLO) return flow.goTo(where, x);
    try {
      return await KINDS[where.kind](where, x || {});
    } catch (err) {
      console.error('could not go there', where, err);
      return fail((err && err.message) || String(err));
    }
  }

  function mount(hooks) {
    H = hooks;
    if (!H.SOLO && flow.onGoTo) flow.onGoTo((where, x) => { goTo(where, x); });
  }

  window.FlowGoTo = { mount, goTo, phrases };
})();
