/* FlowAsk: Ask, in ⌘K (ASK.md 1, Addenda A and B). Enter on a query that reads as a question or a description (or ⌥⏎
   on any) opens the panel under the search field: the best places in Flow for it, best first, each with the exact lines
   quoted from it and the words that matched lit. Everything is local: flow.rank (s-rank) finds and orders, flow.answer
   (s-answer) groups by place and picks the lines, and the list on screen is replaced in place as better ones come (the
   index's at once, then the expanded and reranked ones). A click on a place, or ↑↓ and Enter, or ⌘1-9, goes to its
   exact place through FlowGoTo; a click on a quoted line goes to that line's own place. A changed question with Enter
   narrows or redirects the same search (the earlier questions go with it); Esc closes; ⌘⏎ makes the places a note.
   The index, ranker and answer run on the VM by default (Addenda D and E): when it cannot be reached, or has not answered
   1.5 s after Enter, the panel shows the Mac's own word results meanwhile and says so.
   ~/portwork/search/ui-bridge.md says how flow.search, flow.rank and flow.answer reach this window. */
(() => {
  'use strict';

  const flow = window.flow;
  const K = 30;             // results asked of the index when there is no ranker
  const SHOW_LINES = 3;     // quoted lines a place shows before "n more"
  const VM_WAIT = 1500;     // ms after Enter with no list from the VM before the Mac's own word results show
  let H = null;
  let el = null, scroller = null, foot = null;
  let thread = [];          // [{ q, t0, history, places, terms, stage, done, error, seq, shownSeq, timing }]
  let shown = false;
  let sel = 0;
  let pre = { text: '', p: null, places: null, timer: 0 };
  let mode = null;          // { on: 'vm' | 'mac', vm: { reachable, error?, rttMs? } }: where Ask searches (Addendum E)
  const times = [];         // per question: { first, final, stages } ms after Enter, for tests and the report

  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const now = () => performance.now();
  const last = () => thread[thread.length - 1] || null;

  /* ---------- does it read as a question, or as a description of something (owner, Dec 18: "a lot of what I'm asking
     for is going to be rough English descriptions") ---------- */
  const ASKS = /^(?:where|what|which|when|why|how|who|whose|whom|did|do|does|is|are|was|were|can|could|should|would|will|have|has|had|find|show|list|tell|remind|give|any|explain|summari[sz]e)\b/i;
  const PLAIN = /\b(?:the|that|this|those|these|an?|where|when|which|who|what|how|about|with|from|into|last|yesterday|today|week|night|morning|ago|before|after|kept|was|were|did|my|i|we)\b/i;
  function isQuestion(text) {
    const t = String(text || '').trim(), words = t.split(/\s+/).filter(Boolean).length;
    if (t.endsWith('?') && words >= 2) return true;
    if (ASKS.test(t) && words >= 3) return true;
    return words >= 4 || (words === 3 && PLAIN.test(t));
  }

  /* ---------- quoted text with what matched lit: s-answer's ranges, else its words (or the question's) ---------- */
  const STOP = new Set('the and for that this with from have what where when which who how did does was were are is can could should would will about into your you our their there here then than them they its it not but all any some one two out get got had has been just like make made more most much only over such very also why'.split(' '));
  const termsOf = (q) => [...new Set(String(q).toLowerCase().match(/[\p{L}\p{N}_-]{3,}/gu) || [])].filter((w) => !STOP.has(w)).slice(0, 12);
  function lit(text, hits, terms) {
    const s = String(text || '');
    let spans = Array.isArray(hits) ? hits.filter((h) => Array.isArray(h) && h[1] > h[0]).map((h) => [Math.max(0, h[0]), Math.min(s.length, h[1])]) : [];
    if (!spans.length && terms.length) {
      const low = s.toLowerCase();
      for (const t of terms) for (let i = low.indexOf(t); t && i >= 0; i = low.indexOf(t, i + t.length)) spans.push([i, i + t.length]);
    }
    spans = spans.sort((a, b) => a[0] - b[0]).reduce((out, h) => {
      const p = out[out.length - 1];
      if (p && h[0] <= p[1]) p[1] = Math.max(p[1], h[1]);
      else out.push([...h]);
      return out;
    }, []);
    let html = '', at = 0;
    for (const [a, b] of spans) { html += `${esc(s.slice(at, a))}<mark>${esc(s.slice(a, b))}</mark>`; at = b; }
    return html + esc(s.slice(at));
  }

  /* ---------- how a place and its lines say where they are ---------- */
  const GLYPH = { turn: '›_', digest: '✦', note: '✎', page: '↗', file: '▤', window: '▢', scroll: '≡' };
  function when(at) {
    if (!at) return '';
    const d = new Date(at), t = d.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hour12: false });
    const today = new Date();
    if (d.toDateString() === today.toDateString()) return `today ${t}`;
    const m = d.toLocaleString('en-US', { month: 'short' });
    return d.getFullYear() === today.getFullYear() ? `${m} ${d.getDate()} ${t}` : `${m} ${d.getDate()} ${d.getFullYear()}`;
  }
  const short = (u) => String(u || '').replace(/^https?:\/\/(www\.)?/, '').replace(/[?#].*$/, '').replace(/\/$/, '');
  /* who said a line: you, the agent (Claude, or Codex for a Codex conversation), or "recap" for a what-happened record */
  const whoOf = (who, provider) => {
    const w = String(who || '').toLowerCase();
    return w === 'user' ? 'you' : w === 'assistant' ? (String(provider || '').toLowerCase() === 'codex' ? 'codex' : 'claude') : w;
  };
  /* The heading a note line sits under: the nearest markdown heading above it. */
  function headingOf(body, line) {
    const h = String(body || '').split('\n').slice(0, Math.max(0, line - 1)).reverse().find((l) => /^#{1,6}\s+\S/.test(l));
    return h ? h.replace(/^#+\s+/, '').trim() : '';
  }
  const wsName = (id) => { const ws = H.WS.find((x) => x.id === id); return ws ? ws.name : ''; };
  function placeOf(p) {
    const w = p.where || {};
    if (w.kind === 'turn') return [p.kind === 'digest' ? 'what happened' : '', when(p.at || w.at), w.cwd ? H.tilde(w.cwd) : ''].filter(Boolean).join(' · ');
    if (w.kind === 'note') {
      const nid = String(w.noteId || '');
      const ws = H.WS.find((x) => x.notes.some((n) => n.id === nid));
      const n = ws && ws.notes.find((x) => x.id === nid);
      const head = n ? headingOf(n.body, w.line) : '';
      const of = nid.startsWith('win:') ? 'an agent\'s ✎ note' : nid.startsWith('page:') ? 'the page\'s note' : nid.startsWith('session:') ? 'an ended agent\'s note' : ws && ws !== H.WS[H.cur] ? ws.name : '';
      return [head ? `under ${head}` : '', of].filter(Boolean).join(' · ');
    }
    if (w.kind === 'page') return short(w.url);
    if (w.kind === 'file') return H.tilde(w.path || '');
    if (w.kind === 'window') return !w.winId ? (w.zone ? `sub-workspace in ${wsName(w.ws)}` : 'workspace') : `${w.closed ? 'closed ' : ''}window in ${wsName(w.ws) || 'a workspace'}`;
    if (w.kind === 'scroll') return 'scrollback';
    return '';
  }
  /* A line's gutter: who said it and the turn for a conversation, the line's number for a note, a file or scrollback. */
  function gutterOf(l) {
    const w = l.where || {};
    if (w.kind === 'turn') {
      const who = whoOf(l.who || w.role, w.provider);
      return { cls: who === 'you' ? 'you' : who === 'claude' || who === 'codex' ? 'them' : 'n', text: [who, w.turn ? `t${w.turn}` : ''].filter(Boolean).join(' '), title: when(l.at || w.at) };
    }
    if (w.line && (w.kind === 'note' || w.kind === 'file' || w.kind === 'scroll')) return { cls: 'n', text: String(w.line), title: `line ${w.line}` };
    return null;
  }

  /* ---------- drawing ---------- */
  function placeHTML(p, i, t, terms) {
    const n = i + 1;
    const lines = (p.lines || []).slice(0, SHOW_LINES);
    const more = (p.more || 0) + Math.max(0, (p.lines || []).length - SHOW_LINES);
    const mono = p.kind === 'file' || p.kind === 'scroll';
    const lineHTML = (l, k) => {
      const g = gutterOf(l);
      return `<div class="askq${mono ? ' mono' : ''}" data-l="${k}"><span class="askq-g${g ? ` ${g.cls}` : ''}"${g && g.title ? ` title="${esc(g.title)}"` : ''}>${g ? esc(g.text) : ''}</span>`
        + `<span class="askq-t">${lit(l.text, l.hits, terms)}</span></div>`;
    };
    const why = String(p.why || '').trim();
    return `<div class="askc${t === last() && i === sel ? ' sel' : ''}" data-n="${n}"><div class="askc-h"><span class="askc-n">${n}</span><span class="askc-g">${GLYPH[p.kind] || '·'}</span>`
      + `<span class="askc-tt">${esc(p.title || 'untitled')}</span><span class="askc-w">${esc(placeOf(p))}</span></div>`
      + `${why ? `<div class="askc-y">${esc(why)}</div>` : ''}<div class="askc-l">${lines.map(lineHTML).join('')}`
      + `${more ? `<div class="askq-more">${more} more line${more === 1 ? '' : 's'} there</div>` : ''}</div></div>`;
  }
  /* The answer as prose (Addendum C): sentences said in the transcripts, quoted, with their place's number, joined by
     sentences of exact facts; each opens the turn it comes from. */
  function proseHTML(t, terms) {
    const paras = [];
    t.prose.forEach((x, i) => {
      if (!paras.length || x.para) paras.push([]);
      const said = !!x.said, n = Number(x.place) || 0;
      const text = said ? `“${lit(x.text, x.hits, terms)}”` : esc(x.text);
      const num = said && n ? `<button class="askm" data-n="${n}" tabindex="-1">${n}</button>` : '';
      paras[paras.length - 1].push(`<span class="aps${said ? ' said' : ''}${x.where ? ' go' : ''}" data-s="${i}">${text}</span>${num}`);
    });
    return `<div class="ask-prose">${paras.map((p) => `<p>${p.join(' ')}</p>`).join('')}</div>`;
  }
  function turnHTML(t, k) {
    const latest = k === thread.length - 1;
    const terms = t.terms && t.terms.length ? t.terms.map((x) => String(x).toLowerCase()) : termsOf(t.q);
    let body;
    const prose = t.prose.length ? proseHTML(t, terms) : '';
    if (t.error && !t.places.length) body = `<div class="ask-err">${esc(t.error)}</div>`;
    else if (!t.places.length) body = t.done ? '<div class="ask-none">nothing in flow matches this</div>' : '<div class="ask-wait">searching</div>';
    else if (latest || t.open) body = `${prose}${prose ? '<div class="ask-sh">places</div>' : ''}<div class="ask-src">${t.places.map((p, i) => placeHTML(p, i, t, terms)).join('')}</div>`;
    else body = `${prose}<button class="ask-more" data-open="${k}">${t.places.length} place${t.places.length === 1 ? '' : 's'}</button>`;
    const note = t.note ? `<div class="ask-note">${esc(t.note)}</div>` : '';
    return `<section class="ask-turn${latest ? '' : ' old'}" data-k="${k}"><div class="ask-q">${esc(t.q)}</div>${note}${body}</section>`;
  }
  /* The setting: where Ask searches, a click switches it; its title says how the VM answers. */
  function modeHTML() {
    if (!mode) return '';
    const vm = mode.vm || {};
    const how = vm.reachable === false ? `the VM cannot be reached${vm.error ? `: ${vm.error}` : ''}` : Number.isFinite(vm.rttMs) ? `the VM answers in ${Math.round(vm.rttMs)} ms` : '';
    const title = `Ask searches ${mode.on === 'vm' ? 'on the VM' : 'on this Mac'}${how ? ` (${how})` : ''}; click to search ${mode.on === 'vm' ? 'on this Mac' : 'on the VM'}`;
    return `<button class="ask-on${vm.reachable === false && mode.on === 'vm' ? ' off' : ''}" data-on="1" title="${esc(title)}">${mode.on === 'vm' ? 'on the VM' : 'on this Mac'}</button>`;
  }
  function footHTML() {
    const t = last();
    const keys = '<span class="ask-keys"><b>↑↓</b> <b>⏎</b> open · <b>⌘1-9</b> · <b>⌘⏎</b> as a note · <b>esc</b></span>';
    if (!t) return `${modeHTML()}${keys}`;
    const count = t.places.length ? `${t.places.length} place${t.places.length === 1 ? '' : 's'}` : '';
    /* where this answer came from, when no switch says it or it differs from the setting (the Mac's own results) */
    const from = t.mac ? 'on this Mac' : !mode && t.on === 'vm' ? 'on the VM' : !mode && t.on === 'mac' ? 'on this Mac' : '';
    const state = t.done ? [[count, t.timing.final != null ? `in ${Math.round(t.timing.final)} ms` : ''].filter(Boolean).join(' '), from].filter(Boolean).join(' · ')
      : `<span class="ask-busy">${t.places.length ? 'refining' : 'searching'}</span>`;
    return `${modeHTML()}<span class="ask-state">${state}</span>${keys}`;
  }
  async function switchMode() {
    if (!mode || !flow.ask || !flow.ask.setMode) return;
    try {
      mode = await flow.ask.setMode(mode.on === 'vm' ? 'mac' : 'vm');
    } catch (err) {
      console.error('Ask: could not switch where it searches', err);
    }
    if (foot) foot.innerHTML = footHTML();
  }
  function draw() {
    if (!el) return;
    const keep = scroller.scrollTop;
    scroller.innerHTML = thread.map(turnHTML).join('');
    foot.innerHTML = footHTML();
    scroller.scrollTop = keep;
  }
  /* Drawn now (a list comes a few times a question, never per frame); painted is called once the frame that shows it
     has been painted: a task queued from that frame's animation callback runs after its paint. */
  function redraw(t, painted) {
    if (!thread.includes(t)) return;
    draw();
    if (painted) requestAnimationFrame(() => setTimeout(painted, 0));
  }

  /* The panel hangs under the search field, as wide as reads well, over the board. */
  function place() {
    if (!el) return;
    const r = H.q.getBoundingClientRect();
    const left = Math.max(8, r.left);
    el.style.left = `${left}px`;
    el.style.top = `${r.bottom + 6}px`;
    el.style.width = `${Math.max(300, Math.min(660, innerWidth - left - 16))}px`;
    el.style.maxHeight = `${Math.max(200, innerHeight - r.bottom - 22)}px`;
  }
  function open() {
    if (!el) build();
    place();
    el.hidden = false;
    shown = true;
  }
  function hide() {
    if (el) el.hidden = true;
    shown = false;
  }
  /* Esc, or a new search: the thread ends and a ranker still running stops. */
  function close() {
    stop();
    thread = [];
    sel = 0;
    hide();
    if (scroller) scroller.innerHTML = '';
  }
  function stop() {
    const t = last();
    if (t) clearTimeout(t.vmWait);
    if (!t || t.done) return;
    t.done = true;
    t.stopped = true;
    if (t.rankId && flow.rank && flow.rank.stop) flow.rank.stop(t.rankId);
  }

  /* ---------- asking ---------- */
  function search(text) {
    if (!flow.search || !flow.search.query) return Promise.reject(new Error('search is not in this build of flow'));
    return flow.search.query({ text, k: K });
  }
  const placesOf = (question, history, results, terms) => flow.answer.places({ question, thread: history, results: Array.isArray(results) ? results : [], ...(terms ? { terms } : {}) });
  /* While a question is typed, the index is asked already, and its list made places, so Enter only has to draw them. */
  function typed(text) {
    clearTimeout(pre.timer);
    const t = String(text || '').trim();
    if (shown && !t) close();
    if (!shown && thread.length && t !== last().q) close();
    /* a follow-up (the panel is up) is searched with the question before it, so nothing typed ahead serves it */
    if (shown || !t || !isQuestion(t) || !flow.search) return;
    pre.timer = setTimeout(() => {
      if (pre.text === t) return;
      const p = search(t);
      const ahead = { text: t, p, places: null, timer: 0 };
      if (flow.answer && flow.answer.places) ahead.places = p.then((list) => placesOf(t, [], list));
      ahead.p.catch(() => {});
      if (ahead.places) ahead.places.catch(() => {});
      pre = ahead;
    }, 90);
  }

  /* A list for turn t (the index's, or one of the ranker's), shown once s-answer has made it places with their lines. A
     list that resolves after a newer one is on screen is dropped. */
  /* m: { stage, final, terms, rankMs, on } of the list; ready: its places, already asked for (the typed-ahead list's) */
  async function present(t, results, m, ready) {
    const { stage, final, terms, rankMs, on } = m;
    const seq = ++t.seq;
    const arrived = now() - t.t0;
    let r;
    try {
      if (!flow.answer || !flow.answer.places) throw new Error('this build of flow cannot show answers');
      r = await (ready || placesOf(t.q, t.history, results, terms));
    } catch (err) {
      console.error('Ask: could not make the places', err);
      if (final) { t.error = `could not show the places: ${(err && err.message) || err}`; t.done = true; redraw(t); }
      return;
    }
    if (seq < t.shownSeq || !thread.includes(t) || t.stopped) return;
    const answered = now() - t.t0;
    const picked = t === last() && t.places[sel] ? t.places[sel].id : '';
    clearTimeout(t.vmWait);
    t.mac = false;
    t.note = '';
    t.places = Array.isArray(r && r.places) ? r.places : [];
    t.prose = Array.isArray(r && r.prose) ? r.prose.filter((x) => x && typeof x.text === 'string' && x.text.trim()) : [];
    t.terms = Array.isArray(r && r.terms) ? r.terms : null;
    t.shownSeq = seq;
    t.stage = stage;
    if (final) t.done = true;
    if (on) t.on = on;
    if (picked && t === last()) sel = Math.max(0, t.places.findIndex((p) => p.id === picked));
    redraw(t, () => {
      const ms = now() - t.t0;
      if (t.timing.first == null && t.places.length) t.timing.first = ms;
      if (final) {
        t.timing.final = ms;
        if (t === last() && foot) foot.innerHTML = footHTML();
      }
      /* when the list reached this window, when its places came back, and the ranker's own time for it */
      t.timing.stages.push({ stage, ms: Math.round(ms), arrived: Math.round(arrived), answered: Math.round(answered), ...(rankMs != null ? { rankMs } : {}),
        ...(r && Number.isFinite(r.ms) ? { answerMs: Math.round(r.ms) } : {}),
        places: t.places.length, top: t.places.length ? t.places[0].id : '' });
    });
  }

  /* ---------- when the VM cannot answer: the Mac's own word search (today's ⌘K) as places ---------- */
  const unreachable = (err) => !!err && (err.code === 'unreachable' || /\bunreachable\b/i.test(String(err.message || err)));
  const WHO = { you: 'user', claude: 'assistant', summary: 'recap' };
  /* every telling word of the question must be in a conversation (the word search's rule), then only its three and two
     longest, so a long question still finds something */
  async function macPlaces(q) {
    const words = termsOf(q).sort((a, b) => b.length - a.length);
    for (const n of [...new Set([words.length, 3, 2])].filter((x) => x >= 1 && x <= words.length)) {
      const r = await flow.sessions.search(words.slice(0, n).join(' '), { limit: 12 });
      const list = (r && r.results) || [];
      if (!list.length) continue;
      return list.map((x) => {
        const where = { kind: 'turn', sessionId: x.id, cwd: x.cwd || '' };
        const lines = (x.hits || []).filter((h) => WHO[h.kind]).slice(0, 2).map((h) => ({ text: String(h.text || ''), where, who: WHO[h.kind] }));
        return { id: `mac:${x.id}`, kind: 'turn', title: x.title || 'untitled session', where, at: x.lastAt || 0, lines };
      });
    }
    return [];
  }
  async function fallBack(t, note, final) {
    t.note = note;
    if (final) t.done = true;
    if (t.shownSeq && !t.mac) return;
    let places = [];
    try {
      places = await macPlaces(t.q);
    } catch (err) {
      console.error('Ask: the word search on this Mac failed too', err);
    }
    if (!thread.includes(t) || t.stopped || (t.shownSeq && !t.mac)) return;
    t.mac = true;
    t.places = places;
    t.prose = [];
    redraw(t, () => {
      if (t.timing.first == null && t.places.length) t.timing.first = now() - t.t0;
      t.timing.stages.push({ stage: 'mac', ms: Math.round(now() - t.t0), places: t.places.length });
    });
  }

  async function ask(question, opts = {}) {
    const q = String(question || '').trim();
    if (!q) return null;
    const t0 = opts.at != null ? opts.at : now();
    const follow = shown && thread.length && last().q !== q;
    stop();
    if (!follow) thread = [];
    const t = { q, t0, history: thread.map((x) => ({ question: x.q })), places: [], prose: [], terms: null, note: '', mac: false, stage: '', done: false, error: '', seq: 0, shownSeq: 0,
      timing: { first: null, final: null, stages: [] } };
    times.push(t.timing);
    thread.push(t);
    sel = 0;
    open();
    draw();
    if (follow) requestAnimationFrame(() => { const s = scroller.querySelector(`.ask-turn[data-k="${thread.length - 1}"]`); if (s) scroller.scrollTop = s.offsetTop - 8; });
    const fail = (err) => {
      clearTimeout(t.vmWait);
      if (unreachable(err)) { fallBack(t, 'the VM cannot be reached: these are word results from this Mac', true); return; }
      t.error = `could not search: ${(err && err.message) || err}`;
      t.done = true;
      redraw(t);
    };
    /* the VM is slow: what the Mac finds shows meanwhile, and the VM's list replaces it when it comes */
    t.vmWait = setTimeout(() => { if (!t.shownSeq && !t.done && !t.stopped) fallBack(t, 'the VM has not answered yet: these are word results from this Mac'); }, VM_WAIT);
    /* the index's list, asked for while the question was typed, shows at once; the ranker's lists replace it */
    const ahead = !follow && pre.text === q && pre.p ? pre.p : null;
    const aheadPlaces = ahead ? pre.places : null;
    pre = { text: '', p: null, places: null, timer: 0 };
    let ranked = false;
    if (!flow.rank || !flow.rank.run) {
      const saving = !ahead && H.flushPending();
      if (saving) await saving.catch((err) => console.error('Ask: could not save the latest edits before searching', err));
      try { present(t, await (ahead || search(q)), { stage: 'instant', final: true }, aheadPlaces); } catch (err) { fail(err); }
      return t;
    }
    if (ahead) ahead.then((list) => { if (!ranked && !t.done) present(t, list, { stage: 'typed', final: false }, aheadPlaces); }, () => {});
    const saving = H.flushPending();
    if (saving) await saving.catch((err) => console.error('Ask: could not save the latest edits before searching', err));
    if (t.stopped) return t;
    try {
      const r = await flow.rank.run({ question: q, thread: t.history }, (u) => {
        if (!u || !thread.includes(t) || t.stopped) return;
        if (Array.isArray(u.results)) {
          ranked = true;
          present(t, u.results, { stage: u.stage || '', final: !!u.final, terms: Array.isArray(u.terms) ? u.terms : null, rankMs: Number.isFinite(u.ms) ? Math.round(u.ms) : null, on: u.on === 'vm' || u.on === 'mac' ? u.on : '' });
        } else if (u.error) {
          /* a VM out of reach is expected now and then, and the panel says so; anything else is a fault */
          if (u.code === 'unreachable') console.warn(`Ask: the VM cannot be reached: ${u.error}`);
          else console.error(`Ask: the search failed: ${u.error}`);
          fail({ message: u.error, code: u.code });
        }
      });
      t.rankId = r && r.id;
    } catch (err) {
      fail(err);
    }
    return t;
  }

  /* ---------- going to a place, or one of its lines ---------- */
  async function go(n, t = last(), line = -1) {
    const p = t && t.places[n - 1];
    if (!p) return false;
    const l = line >= 0 ? (p.lines || [])[line] : null;
    const where = (l && l.where) || p.where;
    const text = l ? l.text : ((p.lines || [])[0] || {}).text || '';
    hide();
    H.q.blur();
    const r = await window.FlowGoTo.goTo(where, { excerpt: text, text, title: p.title || '' });
    if (r && r.ok === false && r.error) console.warn(`Ask: could not go to place ${n}: ${r.error}`);
    return r;
  }
  /* still: picked by the pointer, which must not scroll the list out from under itself */
  /* a sentence of the prose: the turn it was said in, or the one a fact sentence names */
  async function goSentence(t, i) {
    const x = t.prose[i];
    if (!x || !x.where) return false;
    const p = t.places[(Number(x.place) || 0) - 1];
    hide();
    H.q.blur();
    const r = await window.FlowGoTo.goTo(x.where, { excerpt: x.text, text: x.text, title: (p && p.title) || '' });
    if (r && r.ok === false && r.error) console.warn(`Ask: could not go to the sentence "${String(x.text).slice(0, 60)}": ${r.error}`);
    return r;
  }
  function pick(i, still) {
    const t = last();
    if (!t || !t.places.length) return;
    sel = Math.max(0, Math.min(t.places.length - 1, i));
    el.querySelectorAll('.ask-turn:last-child .askc').forEach((c, k) => c.classList.toggle('sel', k === sel));
    const c = el.querySelector(`.ask-turn:last-child .askc[data-n="${sel + 1}"]`);
    if (c && !still) c.scrollIntoView({ block: 'nearest' });
  }

  /* ---------- the places as a note (⌘⏎): each with its lines; page addresses kept, so they are links there ---------- */
  function noteText() {
    return thread.map((t) => {
      const places = t.places.map((p, i) => {
        const w = p.where || {};
        const at = w.kind === 'page' && w.url ? w.url : placeOf(p);
        const head = `[${i + 1}] ${p.title || 'untitled'}${at ? ` · ${at}` : ''}`;
        const lines = (p.lines || []).map((l) => { const g = gutterOf(l); return `    ${g ? `${g.text}: ` : ''}${String(l.text).replace(/\s+/g, ' ').trim()}`; });
        return [head, ...lines].join('\n');
      });
      const prose = t.prose.map((x) => (x.said ? `“${String(x.text).trim()}”${x.place ? ` [${x.place}]` : ''}` : String(x.text).trim())).join(' ');
      return [thread.length > 1 ? t.q : '', prose ? `${prose}\n` : '', places.length ? places.join('\n') : 'nothing in flow matched this'].filter(Boolean).join('\n');
    }).join('\n\n');
  }
  function asNote() {
    const t = thread[0];
    if (!t) return null;
    const w = H.noteWith(t.q.replace(/\s+/g, ' ').slice(0, 120), noteText());
    if (w) { hide(); H.q.blur(); }
    return w;
  }

  /* ---------- keys, from the search field (sidebar.js asks first) ---------- */
  let menuAt = 0, menuN = 0;
  function key(e) {
    if (e.isComposing) return false;
    const text = H.q.value.trim();
    const enter = e.key === 'Enter';
    if (enter && e.altKey && !e.metaKey && !e.ctrlKey && text) { e.preventDefault(); ask(text, { at: e.timeStamp }); return true; }
    if (!shown) return false;
    const t = last();
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); return true; }
    if (enter && e.metaKey) { e.preventDefault(); asNote(); return true; }
    if (e.metaKey && /^[1-9]$/.test(e.key)) {
      e.preventDefault();
      menuAt = now();
      menuN = +e.key;
      go(+e.key);
      return true;
    }
    if (e.metaKey || e.ctrlKey || e.altKey) return false;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); pick(sel + (e.key === 'ArrowDown' ? 1 : -1)); return true; }
    if (enter) {
      e.preventDefault();
      if (text && t && text !== t.q) ask(text, { at: e.timeStamp });
      else if (t && t.places.length) go(sel + 1);
      return true;
    }
    return false;
  }
  /* ⌘1-⌘9 as the menu sends them (tab-1 ... tab-last): place n while the panel is up. A key the panel already took comes
     here too on some systems; it is not opened twice. */
  function menuKey(n) {
    if (!shown || document.activeElement !== H.q) return false;
    if (menuN === n && now() - menuAt < 400) return true;
    go(n);
    return true;
  }
  /* ⌘K: a thread put away by going to a place comes back with its question. */
  function searchOpened() {
    if (!shown && thread.length && H.q.value.trim() === last().q) { open(); draw(); }
  }

  function build() {
    el = document.createElement('div');
    el.id = 'askp';
    el.className = 'askp';
    el.hidden = true;
    el.innerHTML = '<div class="ask-scroll"></div><div class="ask-foot"></div>';
    scroller = el.firstChild;
    foot = el.lastChild;
    document.body.appendChild(el);
    /* presses never take the keys from the search field, so ↑↓ and Enter keep working after a click */
    el.addEventListener('mousedown', (e) => e.preventDefault());
    el.addEventListener('click', (e) => {
      const more = e.target.closest('[data-open]');
      if (more) { thread[+more.dataset.open].open = true; draw(); return; }
      if (e.target.closest('[data-on]')) { switchMode(); return; }
      const turn = e.target.closest('.ask-turn');
      const t = turn && thread[+turn.dataset.k];
      const num = e.target.closest('.askm');
      if (num && t) { go(+num.dataset.n, t); return; }
      const sentence = e.target.closest('.aps.go');
      if (sentence && t) { goSentence(t, +sentence.dataset.s); return; }
      const c = e.target.closest('.askc');
      if (!c || !t) return;
      const line = e.target.closest('.askq');
      go(+c.dataset.n, t, line ? +line.dataset.l : -1);
    });
    el.addEventListener('mousemove', (e) => {
      const c = e.target.closest('.ask-turn:last-child .askc');
      if (c && +c.dataset.n - 1 !== sel) pick(+c.dataset.n - 1, true);
    });
    /* a press anywhere else puts the panel away; ⌘K brings it back while the question is still in the field */
    document.addEventListener('pointerdown', (e) => {
      if (shown && !el.contains(e.target) && e.target !== H.q) hide();
    }, true);
    window.addEventListener('resize', () => { if (shown) place(); });
  }

  function mount(hooks) {
    H = hooks;
    /* the ranker readies its names and model while the question is typed, so the first Enter does not wait for them */
    H.q.addEventListener('focus', () => { if (flow.rank && flow.rank.warm) flow.rank.warm(); });
    if (flow.ask && flow.ask.mode) {
      const take = (m) => { mode = m && (m.on === 'vm' || m.on === 'mac') ? m : null; if (foot) foot.innerHTML = footHTML(); };
      flow.ask.mode().then(take, (err) => console.error('Ask: could not read where it searches', err));
      if (flow.ask.onMode) flow.ask.onMode(take);
    }
  }

  window.FlowAsk = {
    mount, ask, key, menuKey, typed, close, searchOpened, isQuestion, asNote, go,
    get shown() { return shown; },
    state: () => ({ shown, sel, mode: mode && mode.on, thread: thread.map((t) => ({ q: t.q, done: t.done, error: t.error, stage: t.stage, note: t.note, mac: !!t.mac, prose: t.prose.map((x) => ({ text: x.text, said: !!x.said, where: x.where || null, place: x.place || 0 })),
      places: t.places.map((p) => ({ id: p.id, kind: p.kind, title: p.title, where: p.where, lines: (p.lines || []).map((l) => ({ text: l.text, where: l.where })) })) })) }),
    times: () => times.map((x) => ({ ...x, stages: x.stages.slice() })),
  };
})();
