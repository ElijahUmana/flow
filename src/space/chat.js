/* FlowChat: the workspace agent's chat (owner, Dec 18 13:27; BRIEF.md Problem 6). Two pieces:
   - The agent section at the bottom of the right sidebar (section#rpagent, the last child of src/shell/right.js's
     aside#rp, a column whose list takes the rest), about a quarter of its height and sized by the thin divider on its
     top edge (ui.agentShare): a thin state line (idle, thinking, acting), the conversation as plain text (the owner's
     messages and the last text of each of the agent's replies, read from its transcript through flow.agent.thread),
     each action the agent took on the board as a quiet row (flowCtl.onApplied, kept in ws.agentActions; pointing at
     one lights the windows it touched, a click goes to them, the newest has the Undo while it is still the board's
     newest step, which is ⌘Z), and its text box. Links in a reply go to the place they name.
   - ⌘J from anywhere: a small box at the bottom center of the board, the keys in it. Enter sends the words to the
     agent of the workspace on screen and the box goes at once; Esc closes it without sending. The reply shows in the
     section.
   The agent is a headless Claude (window.FlowAgents, tmux); no terminal of it shows anywhere. */
(() => {
'use strict';

const THREAD_TURNS = 40;      // transcript turns the conversation reads
const ACTS = 80;              // action rows kept per workspace
const POLL_MS = 900;          // read again this often while the sidebar shows it or the agent works
const ACTING_MS = 1500;       // the state line says acting this long after an action
const PENDING_MS = 120000;    // a message not yet in the transcript stops showing after this
const GROUP_MIN = 3;          // this many results of one kind in one call make one row ("moved 6 windows")
const NOTE_MS = 8000;
const SAME_PRESS_MS = 150;    // ⌘J comes as this window's keydown and as the menu's accelerator: one press
const SHARE = 0.25, SHARE_MIN = 0.12, SHARE_MAX = 0.8;
const WORDS = { missing: 'not in this build', none: 'starts with your first words', off: 'not running', hibernated: 'asleep',
  starting: 'starting', idle: 'idle', thinking: 'thinking', acting: 'acting' };
const GLYPH = { move: '↔', resize: '⤡', arrange: '▦', focus: '◎', open: '+', close: '×', pin: '⌖', unpin: '⌖', toSpace: '→',
  toWorkspace: '→', space: '◳', show: '◱', hibernate: '☾', wake: '☀', branch: '⑂', type: '⌨', undo: '↶' };

const esc = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const ids = (v) => (Array.isArray(v) ? v.map(String) : []);
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

let H = null;
let sec = null, listEl = null, wordEl = null, dotEl = null, input = null, noteEl = null, grip = null;
let quick = null, quickIn = null;
let shown = null, listHTML = '', hovered = null, pressedAt = -Infinity;
let pollTimer = 0, noteTimer = 0, inFlight = false;
const threads = new Map();          // ws id -> { sid, turns } read from its agent's transcript
const pending = new Map();          // ws id -> [{ text, at }] sent, not yet in the transcript
const sending = new Map();          // ws id -> messages on their way
const recall = new Map();           // ws id -> the last words sent
const actingUntil = new Map();      // ws id -> when the state line stops saying acting
let unApplied = null, unAgents = null;

const agents = () => window.FlowAgents || null;
const ctl = () => window.flowCtl || null;
const node = () => (H ? H.node() : null);
const rowsOf = (ws) => (ws && Array.isArray(ws.agentActions) ? ws.agentActions : []);
const rightOpen = () => document.body.classList.contains('shell-right');

/* ---------- the agent's state ---------- */
function stateOf(ws) {
  const A = agents();
  if (!A) return 'missing';
  if (!ws) return 'none';
  if ((actingUntil.get(ws.id) || 0) > Date.now()) return 'acting';
  const st = A.state(ws), s = (st && st.state) || 'none';
  if (s === 'working') return 'thinking';
  if ((s === 'none' || s === 'off' || s === 'hibernated') && sending.get(ws.id)) return 'starting';
  return s;
}
const busy = (ws) => !!ws && (['thinking', 'acting', 'starting'].includes(stateOf(ws)) || pendingOf(ws).length > 0);

/* ---------- the conversation: the transcript's turns, the messages on their way, the actions ---------- */
async function fetchThread(ws) {
  const A = agents(), rec = A && A.of(ws);
  if (!rec || !rec.sessionId || !window.flow.agent || typeof window.flow.agent.thread !== 'function') { threads.delete(ws.id); return; }
  let r;
  try {
    r = await window.flow.agent.thread(rec.sessionId, THREAD_TURNS);
  } catch (err) {
    console.error(`could not read the conversation of ${ws.name}'s agent`, err);
    return;
  }
  threads.set(ws.id, { sid: rec.sessionId, turns: Array.isArray(r && r.turns) ? r.turns : [] });
}
function turnsOf(ws) {
  const t = threads.get(ws.id), A = agents(), rec = A && A.of(ws);
  return t && rec && t.sid === rec.sessionId ? t.turns : [];
}
/* Messages sent and not in the transcript yet: each owner turn written since the first of them takes one. */
function pendingOf(ws) {
  const list = (pending.get(ws.id) || []).filter((p) => Date.now() - p.at < PENDING_MS);
  if (list.length) {
    const taken = turnsOf(ws).filter((t) => t.role === 'owner' && t.at >= list[0].at - 2000).length;
    list.splice(0, taken);
  }
  if (list.length) pending.set(ws.id, list);
  else pending.delete(ws.id);
  return list;
}
function itemsOf(ws) {
  const turns = turnsOf(ws), out = [];
  for (const t of turns) {
    if (t.role === 'owner') out.push({ kind: 'you', at: t.at, text: t.text });
    else if (t.text) out.push({ kind: 'say', at: t.textAt || t.at, text: t.text });
  }
  for (const p of pendingOf(ws)) out.push({ kind: 'you', at: p.at, text: p.text, pending: true });
  const since = turns.length ? turns[0].at : 0;
  rowsOf(ws).forEach((a, i) => { if ((a.at || 0) >= since) out.push({ kind: 'act', at: a.at || 0, a, i }); });
  return out.sort((x, y) => x.at - y.at);
}

/* A reply as plain text: the markdown it is not drawn with goes, and its links (flow:// places, web pages) are links. */
const LINK = /\[([^\]\n]+)\]\(((?:flow|https?):\/\/[^\s)]+)\)|((?:flow|https?):\/\/[^\s<>()"'`]+)/gi;
function replyHTML(text, ws) {
  const s = String(text).replace(/\*\*([^*\n]+)\*\*/g, '$1').replace(/__([^_\n]+)__/g, '$1').replace(/`([^`\n]+)`/g, '$1').replace(/^#{1,6}\s+/gm, '');
  const out = [];
  let last = 0;
  for (const m of s.matchAll(LINK)) {
    out.push(esc(s.slice(last, m.index)));
    const raw = m[2] || m[3], url = m[3] ? raw.replace(/[.,;:!?]+$/, '') : raw;
    out.push(`<a class="ac-a" data-href="${esc(url)}" title="${esc(url)}">${esc(m[1] || linkLabel(url, ws))}</a>`);
    if (m[3] && url.length < raw.length) out.push(esc(raw.slice(url.length)));
    last = m.index + m[0].length;
  }
  out.push(esc(s.slice(last)));
  return out.join('');
}
function linkLabel(url, ws) {
  const A = agents(), w = A && typeof A.where === 'function' ? A.where(url) : null;
  if (!w) return url.replace(/^https?:\/\/(www\.)?/i, '').slice(0, 60);
  if ((w.kind === 'window' || w.kind === 'page') && w.winId) return H.titleOf(w.winId) || 'that window';
  if (w.kind === 'window' && w.ws) { const L = H.wsById(w.ws); return L ? L.name : 'that workspace'; }
  if (w.kind === 'turn') return 'that turn';
  if (w.kind === 'note') return w.line ? `the note, line ${w.line}` : 'the note';
  if (w.kind === 'file') return `${w.path.split('/').pop()}${w.line ? `:${w.line}` : ''}`;
  return ws ? ws.name : url;
}

/* ---------- drawing ---------- */
function paint(toEnd) {
  if (!sec) return;
  const ws = node();
  if (!ws) { listEl.innerHTML = ''; listHTML = ''; return; }
  const list = itemsOf(ws), c = ctl();
  const newest = c && typeof c.newestStep === 'function' ? c.newestStep() : null;
  let lastAct = -1;
  list.forEach((x, k) => { if (x.kind === 'act') lastAct = k; });
  const html = list.map((x, k) => {
    if (x.kind === 'you') return `<div class="ac-you${x.pending ? ' pending' : ''}">${esc(x.text)}</div>`;
    if (x.kind === 'say') return `<div class="ac-say">${replyHTML(x.text, ws)}</div>`;
    const a = x.a, undo = k === lastAct && !a.undone && a.step && a.step === newest;
    return `<div class="ac-act${a.undone ? ' undone' : ''}${a.ok === false ? ' err' : ''}" data-i="${x.i}" title="${esc(a.text)}">`
      + `<span class="g">${esc(GLYPH[a.op] || '·')}</span><span class="l">${esc(a.text)}</span>`
      + `${undo ? '<button class="ac-undo" data-undo title="take back this change (⌘Z)">Undo</button>' : ''}</div>`;
  }).join('');
  if (html !== listHTML) {
    const atEnd = listEl.scrollHeight - listEl.scrollTop - listEl.clientHeight < 24;
    listHTML = html;
    listEl.innerHTML = html;
    if (toEnd || atEnd) listEl.scrollTop = listEl.scrollHeight;
  } else if (toEnd) {
    listEl.scrollTop = listEl.scrollHeight;
  }
}
function paintState() {
  const ws = node(), s = stateOf(ws);
  if (sec) {
    dotEl.dataset.state = s;
    wordEl.textContent = `agent · ${WORDS[s] || s}`;
    input.placeholder = 'Tell this workspace…';
  }
  if (quick) quick.querySelector('.ac-dot').dataset.state = s;
}
function say(text) {
  if (!sec) { if (text) H.toast(text, 5000); return; }
  clearTimeout(noteTimer);
  noteEl.textContent = text;
  noteEl.hidden = !text;
  if (text) noteTimer = setTimeout(() => { noteEl.hidden = true; }, NOTE_MS);
}

/* ---------- reading again while it matters ---------- */
function loop() {
  if (inFlight) return;
  clearTimeout(pollTimer);
  pollTimer = 0;
  const ws = node();
  if (!ws || document.visibilityState === 'hidden' || (!rightOpen() && !busy(ws))) return;
  pollTimer = setTimeout(tick, POLL_MS);
}
async function tick() {
  pollTimer = 0;
  const ws = node();
  if (!ws || inFlight) return;
  inFlight = true;
  try {
    await fetchThread(ws);
  } finally {
    inFlight = false;
  }
  if (ws === node()) { paint(); paintState(); }
  loop();
}
function refreshNow() {
  clearTimeout(pollTimer);
  pollTimer = 0;
  if (!inFlight) tick();
}

/* ---------- the actions it took on the board ---------- */
const GROUPS = new Set(['move', 'resize', 'open', 'close', 'pin', 'unpin', 'hibernate', 'wake', 'toSpace', 'toWorkspace']);
function linesOf(r, ops) {
  const res = Array.isArray(r.results) ? r.results.filter((x) => x && (x.line || x.error)) : [];
  if (!res.length) {
    const text = String(r.summary || (Array.isArray(r.lines) ? r.lines.join(', ') : '') || r.error || ops.join(', ') || 'did nothing');
    return [{ op: ops[0] || '', text: text.slice(0, 300), touched: ids(r.touched), ok: r.ok !== false }];
  }
  const groups = [];
  for (const x of res) {
    const ok = x.ok !== false, text = ok ? String(x.line || x.op) : `could not ${x.op}: ${x.error || 'no reason given'}`;
    const verb = text.split(' ')[0], g = groups[groups.length - 1];
    if (g && ok && g.ok && g.op === x.op && g.verb === verb && GROUPS.has(x.op)) g.items.push({ text, touched: ids(x.touched) });
    else groups.push({ op: x.op || '', verb, ok, items: [{ text, touched: ids(x.touched) }] });
  }
  return groups.flatMap((g) => (g.items.length >= GROUP_MIN
    ? [{ op: g.op, text: `${g.verb} ${g.items.length} windows`, touched: [...new Set(g.items.flatMap((i) => i.touched))].slice(0, 200), ok: true }]
    : g.items.map((i) => ({ op: g.op, text: i.text.slice(0, 300), touched: i.touched.slice(0, 200), ok: g.ok }))));
}
/* One apply the agent made (flowCtl.onApplied { ws, zone, at, actions, result }): its rows on the workspace whose agent
   made it, the child workspace when it names one. */
function took(e) {
  if (!e || !H) return;
  const ws = H.wsById(e.zone) || H.wsById(e.ws);
  if (!ws) return;
  const r = e.result && typeof e.result === 'object' ? e.result : {};
  const ops = (Array.isArray(e.actions) ? e.actions : []).map((a) => a && a.op).filter(Boolean);
  const at = Number.isFinite(e.at) ? e.at : Date.now();
  let rows;
  if (ops[0] === 'undo') {
    if (r.ok && r.undone) for (const a of rowsOf(ws)) if (a.step === r.undone) a.undone = true;
    rows = [{ op: 'undo', text: r.ok ? 'took back the last change' : `could not take back the last change${r.error ? `: ${r.error}` : ''}`, touched: [], ok: r.ok !== false }];
  } else {
    rows = linesOf(r, ops);
  }
  const step = typeof r.step === 'string' ? r.step : null;
  ws.agentActions = [...rowsOf(ws), ...rows.map((x) => ({ at, step, ...x }))].slice(-ACTS);
  H.save();
  actingUntil.set(ws.id, Date.now() + ACTING_MS);
  if (ws === node()) {
    paintState();
    paint();
    loop();
    setTimeout(() => { paintState(); paint(); }, ACTING_MS + 50);
  }
}
function light(i, on) {
  const ws = node(), a = rowsOf(ws)[i], c = ctl();
  if (a && a.touched && a.touched.length && c && typeof c.highlight === 'function') c.highlight(a.touched, on);
  hovered = on ? i : null;
}
function unlight() { if (hovered !== null) light(hovered, false); }
function undoLast(i) {
  const ws = node(), a = rowsOf(ws)[i], c = ctl();
  if (!a || !c || typeof c.newestStep !== 'function' || c.newestStep() !== a.step) { paint(); return; }
  if (c.undo()) {
    for (const x of rowsOf(ws)) if (x.step === a.step) x.undone = true;
    H.save();
  }
  paint();
}
function goRow(i) {
  const ws = node(), a = rowsOf(ws)[i], c = ctl();
  if (a && a.touched && a.touched.length && c && typeof c.show === 'function') c.show(ws.id, a.touched);
}

/* ---------- sending ---------- */
/* The words to the agent of ws: on the conversation at once, then typed into its Claude (started or woken if it must
   be). { ok, error? } */
async function send(ws, text) {
  const A = agents();
  if (!A) return { ok: false, error: 'this flow has no workspace agent (src/space/agents.js did not load)' };
  recall.set(ws.id, text);
  pending.set(ws.id, [...(pending.get(ws.id) || []), { text, at: Date.now() }]);
  sending.set(ws.id, (sending.get(ws.id) || 0) + 1);
  if (ws === node()) { paint(true); paintState(); }
  let r;
  try {
    r = await A.ask(ws, text);
  } catch (err) {
    r = { ok: false, error: String((err && err.message) || err) };
  }
  sending.set(ws.id, (sending.get(ws.id) || 1) - 1);
  if (!sending.get(ws.id)) sending.delete(ws.id);
  if (!r || !r.ok) {
    const left = (pending.get(ws.id) || []).filter((p) => p.text !== text);
    if (left.length) pending.set(ws.id, left); else pending.delete(ws.id);
  }
  if (ws === node()) { paint(true); paintState(); }
  refreshNow();
  return r || { ok: false, error: 'no answer' };
}
function lastRequest(ws) {
  if (recall.has(ws.id)) return recall.get(ws.id);
  const owners = turnsOf(ws).filter((t) => t.role === 'owner');
  return owners.length ? owners[owners.length - 1].text : '';
}
const grow = (t) => { t.style.height = 'auto'; t.style.height = `${Math.min(t.scrollHeight, 120)}px`; };
function recallInto(e, box) {
  const ws = node(), last = ws ? lastRequest(ws) : '';
  if (!last) return;
  e.preventDefault();
  box.value = last;
  if (box.tagName === 'TEXTAREA') grow(box);
  box.setSelectionRange(last.length, last.length);
}

/* the section's box: Enter sends, ⌘⏎ or ⇧⏎ is a new line, ↑ brings back the last request, Esc gives the keys back */
function boxKey(e) {
  if (e.isComposing) return;
  if (e.key === 'Enter' && (e.metaKey || e.shiftKey) && !e.ctrlKey && !e.altKey) {
    e.preventDefault();
    input.setRangeText('\n', input.selectionStart, input.selectionEnd, 'end');
    grow(input);
    return;
  }
  if (e.key === 'Enter' && !e.ctrlKey && !e.altKey) {
    e.preventDefault();
    const text = input.value.replace(/\s+$/, ''), ws = node();
    if (!text.trim() || !ws) return;
    input.value = '';
    grow(input);
    say('');
    send(ws, text).then((r) => {
      if (r.ok) return;
      if (node() === ws && !input.value) { input.value = text; grow(input); }
      say(`not sent: ${r.error || 'no answer'}`);
    });
    return;
  }
  if (e.key === 'Escape') {
    e.preventDefault();
    e.stopPropagation();
    H.focusBoard();
    return;
  }
  if (e.key === 'ArrowUp' && !input.value) recallInto(e, input);
}
function wakeIfAsleep() {
  const ws = node(), A = agents();
  if (!ws || !A || !A.of(ws) || A.state(ws).state !== 'hibernated') return;
  Promise.resolve(A.wake(ws)).then((r) => { if (r && r.ok === false) say(`it did not wake: ${r.error || 'no reason given'}`); },
    (err) => say(`it did not wake: ${(err && err.message) || err}`));
}

/* ---------- the ⌘J box ---------- */
const quickOpen = () => !!quick && !quick.hidden;
function showQuick() {
  if (!quick || !node()) return;
  quick.hidden = false;
  document.body.classList.add('ac-quick-on');
  paintState();
  quickIn.focus();
  quickIn.select();
  wakeIfAsleep();
}
function hideQuick(keys) {
  if (!quickOpen()) return;
  quick.hidden = true;
  document.body.classList.remove('ac-quick-on');
  if (keys && document.activeElement === quickIn) H.focusBoard();
  else if (document.activeElement === quickIn) quickIn.blur();
}
function quickKey(e) {
  if (e.isComposing) return;
  if (e.key === 'Enter' && !e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey) {
    e.preventDefault();
    const text = quickIn.value.trim(), ws = node();
    if (!text || !ws) return;
    quickIn.value = '';
    hideQuick(true);
    send(ws, text).then((r) => {
      if (r.ok) return;
      quickIn.value = text;
      H.toast(`not sent to ${ws.name}'s agent: ${r.error || 'no answer'} (⌘J has the words)`, 6000);
    });
    return;
  }
  if (e.key === 'Escape') {
    e.preventDefault();
    e.stopPropagation();
    quickIn.value = '';
    hideQuick(true);
    return;
  }
  if (e.key === 'ArrowUp' && !quickIn.value) recallInto(e, quickIn);
}
function jKey() {
  const now = performance.now();
  if (now - pressedAt < SAME_PRESS_MS) return;
  pressedAt = now;
  if (quickOpen()) hideQuick(true);
  else showQuick();
}
function buildQuick() {
  quick = document.createElement('div');
  quick.className = 'ac-quick';
  quick.hidden = true;
  quick.innerHTML = '<i class="ac-dot"></i><input type="text" spellcheck="false" autocomplete="off" placeholder="Tell this workspace…">';
  H.stage().appendChild(quick);
  quickIn = quick.querySelector('input');
  quickIn.addEventListener('keydown', quickKey);
  // clicked away: it goes, keeping what was typed for the next ⌘J
  quickIn.addEventListener('blur', () => hideQuick(false));
  quick.addEventListener('mousedown', (e) => { if (e.target !== quickIn) { e.preventDefault(); quickIn.focus(); } });
}

/* ---------- the section in the right sidebar ---------- */
function shareOf() {
  const v = H.ui && Number(H.ui.agentShare);
  return Number.isFinite(v) && v > 0 ? clamp(v, SHARE_MIN, SHARE_MAX) : SHARE;
}
function startSize(e) {
  if (e.button !== 0) return;
  e.preventDefault();
  grip.setPointerCapture(e.pointerId);
  document.body.classList.add('ac-sizing');
  const box = sec.parentElement.getBoundingClientRect();
  let share = shareOf();
  const move = (ev) => {
    share = clamp((box.bottom - ev.clientY) / box.height, SHARE_MIN, SHARE_MAX);
    sec.style.height = `${(share * 100).toFixed(2)}%`;
  };
  const up = () => {
    grip.removeEventListener('pointermove', move);
    grip.removeEventListener('pointerup', up);
    grip.removeEventListener('pointercancel', up);
    document.body.classList.remove('ac-sizing');
    H.ui.agentShare = Math.round(share * 1000) / 1000;
    H.save();
  };
  grip.addEventListener('pointermove', move);
  grip.addEventListener('pointerup', up);
  grip.addEventListener('pointercancel', up);
}
/* The section, as the right sidebar's last child (made again if the sidebar was rebuilt without it). */
function bind() {
  if (sec && sec.isConnected) return true;
  const rp = H.sidebar();
  if (!rp) return false;
  sec = document.createElement('section');
  sec.className = 'rp-agent';
  sec.id = 'rpagent';
  rp.appendChild(sec);
  sec.innerHTML = '<div class="ac-grip" title="drag to size"></div>'
    + '<div class="ac-state"><i class="ac-dot"></i><span class="ac-word"></span></div>'
    + '<div class="ac-list"></div>'
    + '<div class="ac-note" hidden></div>'
    + '<div class="ac-box"><textarea rows="1" spellcheck="false" autocomplete="off"></textarea></div>';
  sec.style.height = `${(shareOf() * 100).toFixed(2)}%`;
  const $ = (s) => sec.querySelector(s);
  grip = $('.ac-grip');
  wordEl = $('.ac-word');
  dotEl = $('.ac-dot');
  listEl = $('.ac-list');
  noteEl = $('.ac-note');
  input = $('textarea');
  listHTML = '';
  grip.addEventListener('pointerdown', startSize);
  grip.addEventListener('dblclick', () => { delete H.ui.agentShare; sec.style.height = `${SHARE * 100}%`; H.save(); });
  input.addEventListener('keydown', boxKey);
  input.addEventListener('focus', wakeIfAsleep);
  input.addEventListener('input', () => { grow(input); if (!noteEl.hidden) say(''); });
  // its rows and links act without taking the keys from where they are
  sec.addEventListener('mousedown', (e) => { if (e.target.closest('button, .ac-a, .ac-act')) e.preventDefault(); });
  listEl.addEventListener('pointerover', (e) => {
    const row = e.target.closest('.ac-act'), i = row ? +row.dataset.i : null;
    if (i === hovered) return;
    unlight();
    if (i !== null) light(i, true);
  });
  listEl.addEventListener('pointerleave', unlight);
  listEl.addEventListener('click', (e) => {
    const a = e.target.closest('.ac-a');
    if (a) {
      const ws = node(), A = agents();
      if (A && ws) A.go(a.dataset.href, ws);
      return;
    }
    const row = e.target.closest('.ac-act');
    if (!row) return;
    if (e.target.closest('[data-undo]')) undoLast(+row.dataset.i);
    else goRow(+row.dataset.i);
  });
  paintState();
  paint(true);
  if (node()) refreshNow();
  return true;
}

/* What app.js calls whenever what is on screen may have changed (syncVisible). */
function sync() {
  if (!H) return;
  subscribe();
  const bound = !sec || !sec.isConnected ? bind() : true;
  const ws = node(), id = ws ? ws.id : null;
  if (id === shown) return;
  shown = id;
  unlight();
  if (bound) {
    listHTML = '';
    listEl.innerHTML = '';
    if (document.activeElement !== input) { input.value = ''; grow(input); }
    say('');
  }
  paintState();
  paint(true);
  if (ws) refreshNow();
}
function subscribe() {
  const A = agents(), c = ctl();
  if (!unAgents && A && typeof A.onChange === 'function') {
    unAgents = A.onChange((wsId) => {
      if (wsId !== shown) return;
      paintState();
      paint();
      loop();
    });
  }
  if (!unApplied && c && typeof c.onApplied === 'function') unApplied = c.onApplied(took);
}

/* hooks (app.js init): { ui (getter), save, toast(msg, ms), stage() the board's stage, sidebar() the right sidebar's
   aside#rp or null, node() the workspace on screen, wsById(id), titleOf(windowId), focusBoard() } */
function mount(hooks) {
  if (H) return;
  H = hooks;
  buildQuick();
  window.addEventListener('shell:right', (e) => { if (e.detail && e.detail.open) refreshNow(); });
  document.addEventListener('visibilitychange', loop);
  // ⌘J from anywhere in this window (a page's keys come as the menu's action, below)
  window.addEventListener('keydown', (e) => {
    if (!e.metaKey || e.ctrlKey || e.altKey || e.shiftKey || e.isComposing || e.key.toLowerCase() !== 'j') return;
    e.preventDefault();
    e.stopPropagation();
    jKey();
  }, true);
  sync();
}

const takers = window.FlowShell && Array.isArray(window.FlowShell.takers) ? window.FlowShell.takers : [];
window.FlowShell = Object.assign(window.FlowShell || {}, { takers });
takers.push((action) => {
  if (action !== 'agent-panel' || !H) return false;
  jKey();
  return true;
});
window.FlowChat = { mount, sync, quick: showQuick };
})();
