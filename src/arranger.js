/* FlowArranger: the seven arrange styles, their picker, live mode and pins (~/portwork/ARRANGE-FINAL.md, owner, Dec 18).
   The layout engine (src/layout/layout.js, FlowLayout.solve) decides where each window goes; this file asks it, shows
   the answer, and puts it there. The old ways (readable, tidy, kind, focus, grid and ⌃⌘A cycling through them) are gone
   (owner: "these arrange styles are stupid, not well thought out at all").
   - Styles: focus, monitor, columns by group, side by side, desk, timeline, straighten. Each works on the selected
     windows when two or more are selected (one selected is the one to focus), else on the whole space. No window is
     made smaller than it reads at (a terminal 80 x 24, a page 720 x 420 px, a note 320 x 240 at 100%); what does not
     fit goes past the view, and the view pans or zooms to what matters.
   - ⌃⌘A opens the picker, a strip at the bottom of the board with a thumbnail of each style for this space; the lit one
     shows on the board as outlines and nothing moves until Enter (or a click); ⌥Enter keeps it live; Esc leaves
     everything exactly as it was. ⌃⌘1 to ⌃⌘7 apply one at once. The same seven are in the sidebar's menu of a space.
     Each space remembers its last style.
   - Live: a space whose style is kept live puts a new window in that style's slot and closes the gap a closed one
     leaves. A window the owner drags there stays where he put it and is pinned there.
   - Pins (the pin on a title bar, ⇧⌘P, "pin in place") are never moved by any style or by the workspace agent unless
     it names them.
   - Every apply is one board step: one ⌘Z takes it back, live included. */
(() => {
'use strict';

const STYLES = [
  { id: 'focus', name: 'focus', hint: 'the one you are in, large' },
  { id: 'monitor', name: 'monitor', hint: 'every agent, readable' },
  { id: 'groups', name: 'columns by group', short: 'columns', hint: 'a column per team or project' },
  { id: 'side', name: 'side by side', hint: 'two to four, split evenly' },
  { id: 'desk', name: 'desk', hint: 'recent ones in the middle' },
  { id: 'timeline', name: 'timeline', hint: 'by when each was active' },
  { id: 'straighten', name: 'straighten', hint: 'yours, made clean' },
];
const FIRST = 'straighten';   // the picker's first light in a space with no style yet: the one that keeps his own arrangement
const COLS = 80, ROWS = 24;
const TERM_FONT = '11.4px "SF Mono", ui-monospace, Menlo, Monaco, Consolas, monospace';   // term.js FONT_SIZE, FONT_FAMILY
const ROW_PX = 11.4 * 1.55;                       // term.js ROW_PITCH
const TERM_PAD_W = 24 + 2, TERM_PAD_H = 14 + 30 + 2;   // .fterm padding, the title bar, the border
const FLOOR = { page: { w: 720, h: 420 }, note: { w: 320, h: 240 } };
/* A new window's own size, in px at 100% (PRINCIPLES.md A4.9): a terminal 100 x 30 cells, a team a little larger, a page
   at the width sites lay out for the desktop, a note square at about 70 characters a line. */
const NEW_PX = { term: { w: 713, h: 576 }, team: { w: 800, h: 640 }, page: { w: 1024, h: 640 }, note: { w: 480, h: 480 } };
/* An apply's glide (PRINCIPLES.md A7.1): every window and the view together, 180 ms plus 60 ms per 1000 screen px of the
   longest travel (a window's middle, or the view), at most 360 ms; fast start, soft landing, no overshoot. */
const GLIDE_MS = 180, GLIDE_PER_KPX = 60, GLIDE_MAX_MS = 360, GLIDE_EASE = 'cubic-bezier(0.2, 0, 0, 1)';
const WATCH_MS = 2000;        // how often the agents of the space on screen are looked at, for when each was last active

let cellW = 0;
function charWidth() {
  if (cellW) return cellW;
  try {
    const ctx = new OffscreenCanvas(1, 1).getContext('2d');
    ctx.font = TERM_FONT;
    cellW = ctx.measureText('W'.repeat(80)).width / 80;
  } catch (err) {
    console.error('could not measure the terminal font; using SF Mono\'s width', err);
    cellW = 6.87;
  }
  return cellW;
}
/* The smallest a window may be made, in px at 100% (terminals and teams 80 x 24 at their font). */
function floorPx(type) {
  if (type === 'term' || type === 'team') return { w: Math.ceil(COLS * charWidth() + TERM_PAD_W), h: Math.ceil(ROWS * ROW_PX + TERM_PAD_H) };
  return FLOOR[type] || FLOOR.note;
}
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
/* Claude Code's terminal title starts with a braille spinner while it works. */
const WORKING = /^[\u2800-\u28ff]/;

/* h: { current() -> { ws, sid } | null, windows(ws, sid), front(ws, sid), size() -> { vw, vh }, visible(ws, sid),
   onScreen(ws, sid), holder(ws, sid), board(fn), undo(), layout(ws), setView(ws, sid, view, animate), elOf(w),
   canvas(ws), viewport() (where the picker and the preview sit), save(), fit(), toast(msg, ms),
   groupOf(ws, id) -> { id, name } | null, selected() -> ids, title(ws, w), oscTitle(w), sessionAt(sessionId) -> ms | 0 } */
function attach(h) {
  const L = () => window.FlowLayout;
  let gliding = null;   // { timer, els }: the glide of the last apply, while Esc can still take it back
  let grabbed = null;   // the windows the hand pressed on and where they were
  let picker = null;    // the open picker: { ws, sid, el, i, live, plans, ghosts }
  const active = new Map();   // window id -> when its Claude was last seen working (ms)
  let watchTimer = 0;

  const near = (a, b) => Math.abs(a - b) < 0.01;
  /* the board's top margin in %: 6.6 under the old top bar, FlowNav.TOP once the frame has none */
  const topRow = () => (window.FlowNav && Number.isFinite(window.FlowNav.TOP) ? window.FlowNav.TOP : 6.6);
  const same = (w, p) => near(w.x, p.x) && near(w.y, p.y) && near(w.w, p.w) && near(w.h, p.h);
  const record = (ws, sid) => { const o = h.holder(ws, sid); return (o && o.arrange) || null; };
  const styleOf = (id) => STYLES.find((s) => s.id === id) || null;
  const pct = (px, d) => (px / d) * 100;
  /* what a space looks like, to know whether it still is what the last apply made */
  const sig = (list) => JSON.stringify(list.map((w) => [w.id, ...[w.x, w.y, w.w, w.h].map((v) => Math.round(v * 100) / 100)]).sort());
  /* placed by hand since the space's last apply: live help leaves it where the hand put it */
  const handHeld = (ws, sid, w) => { const a = record(ws, sid); return !!(w.placed && (!a || w.placed > a.at)); };
  /* when a window was last active: its Claude seen working, its conversation's last prompt, the owner's last use */
  const lastActive = (w) => Math.max(active.get(w.id) || 0, (w.sessionId && h.sessionAt(w.sessionId)) || 0, w.used || 0);

  /* ---------- what the engine is told ---------- */
  /* Its agent team, its conversation and that conversation's forks, its project folder, the window it was opened from;
     group: a group the owner made, else the team, else the conversation family (when it has forks here). */
  function relations(ws, list) {
    const bySession = new Map(), out = new Map();
    list.forEach((w) => { if (w.sessionId) bySession.set(w.sessionId, w); });
    const root = (w) => { let r = w; for (let i = 0; i < 32 && r.forkFrom && bySession.has(r.forkFrom); i++) r = bySession.get(r.forkFrom); return r; };
    const family = new Map();
    list.forEach((w) => { if (w.sessionId) { const k = root(w).sessionId; family.set(k, (family.get(k) || 0) + 1); } });
    const from = new Map();
    list.forEach((w) => { if (w.linkTo) from.set(w.linkTo, w.id); });
    list.forEach((w) => {
      const agent = w.type === 'term' || w.type === 'team';
      const team = w.type === 'team' ? w.id : w.mate && w.mate.lead ? w.mate.lead : null;
      const talk = w.sessionId && family.get(root(w).sessionId) > 1 ? root(w).sessionId : null;
      const rel = { team: team && `team:${team}`, talk: talk && `talk:${talk}`, folder: agent && (w.cwd || ws.folder) ? `folder:${w.cwd || ws.folder}` : null, from: from.get(w.id) || null };
      const g = h.groupOf(ws, w.id);
      out.set(w.id, { rel, group: (g && `group:${g.id}`) || rel.team || rel.talk || null });
    });
    return out;
  }

  function input(ws, sid, style, hold, opts = {}) {
    const { vw, vh } = h.size(), list = h.windows(ws, sid), front = h.front(ws, sid), rel = relations(ws, list), v = h.visible(ws, sid);
    const only = (opts.only || []).filter((id) => list.some((w) => w.id === id));
    const focus = opts.focus || (front && front.id) || null;
    const windows = list.map((w) => {
      const f = floorPx(w.type), r = rel.get(w.id);
      return { id: w.id, x: w.x, y: w.y, w: w.w, h: w.h, kind: w.type, pinned: !!hold(w) || (only.length > 0 && !only.includes(w.id)),
        group: r.group, rel: r.rel, focus: w.id === focus, lastUsed: w.used || w.z || 0, lastActive: lastActive(w),
        live: (w.type === 'term' || w.type === 'team') && !w.hibernated, placed: handHeld(ws, sid, w),
        minW: pct(f.w, vw), minH: pct(f.h, vh), title: h.title(ws, w) };
    });
    const intent = { style, ...(focus ? { focus } : {}), ...(only.length ? { only } : {}), ...opts.intent };
    if (style === 'side') {
      const recent = [...list].sort((a, b) => (b.used || b.z || 0) - (a.used || a.z || 0)).map((w) => w.id);
      intent.pick = (opts.pick || (only.length >= 2 ? only : recent.slice(0, 2))).slice(0, 4);
    }
    const view = { x: v.x, y: v.y, w: v.w, h: v.h, zoom: v.z, vw, vh, top: topRow(), dpr: window.devicePixelRatio || 1 };
    return { list, rel, input: { windows, view, intent } };
  }

  /* What a style would do, nothing changed: { list, rects (what moves), moved, view, labels, stats }. */
  function plan(ws, sid, style, hold, opts = {}) {
    if (!L() || typeof L().solve !== 'function') throw new Error('the layout engine (src/layout/layout.js) did not load');
    const { list, rel, input: inp } = input(ws, sid, style, hold, opts);
    if (!list.length) return { list, rects: {}, moved: [], view: null, labels: [], stats: null };
    const t0 = performance.now(), res = L().solve(inp), ms = performance.now() - t0;
    const byId = new Map(list.map((w) => [w.id, w])), rects = {}, moved = [];
    res.placements.forEach((p) => {
      const w = byId.get(p.id);
      if (!w || hold(w) || same(w, p)) return;
      rects[p.id] = { x: p.x, y: p.y, w: p.w, h: p.h };
      moved.push(p.id);
    });
    const cur = h.visible(ws, sid), rv = res.view;
    const view = rv && !(near(rv.x, cur.x) && near(rv.y, cur.y) && Math.abs(rv.zoom - cur.z) < 0.001) ? rv : null;
    const labels = Array.isArray(res.labels) && res.labels.length ? res.labels.map((l) => ({ ...l, text: l.text && l.text !== l.key ? l.text : groupName(ws, String(l.key || ''), list) }))
      : style === 'groups' ? columnLabels(ws, list, rel, rects) : [];
    return { list, rects, moved, view, labels, focus: inp.intent.focus || null, stats: { ...res.stats, wallMs: Math.round(ms * 100) / 100 } };
  }
  /* Columns by group, when the engine names no columns: each group standing in one column (one left edge and width)
     gets its name over that column. */
  function columnLabels(ws, list, rel, rects) {
    const by = new Map();
    list.forEach((w) => { const g = rel.get(w.id).group || rel.get(w.id).rel.folder; if (!g) return; if (!by.has(g)) by.set(g, []); by.get(g).push({ w, r: rects[w.id] || w }); });
    const out = [];
    by.forEach((items, g) => {
      const r0 = items[0].r;
      if (!items.every(({ r }) => near(r.x, r0.x) && near(r.w, r0.w))) return;
      const top = items.reduce((p, q) => (q.r.y < p.r.y ? q : p));
      out.push({ text: groupName(ws, g, items.map((i) => i.w)), x: top.r.x, y: top.r.y, w: top.r.w });
    });
    return out;
  }
  function groupName(ws, key, list) {
    const i = key.indexOf(':'), k = key.slice(0, i), v = key.slice(i + 1);
    if (k === 'group') { const g = (ws.groups || []).find((x) => x.id === v); return g ? g.name : 'group'; }
    if (k === 'team') { const t = list.find((w) => w.id === v) || ws.windows.find((w) => w.id === v); return t ? h.title(ws, t) : 'team'; }
    if (k === 'talk') { const t = list.find((w) => w.sessionId === v) || list[0]; return t ? h.title(ws, t) : 'conversation'; }
    if (k === 'folder') return v.replace(/\/+$/, '').split('/').pop() || v;
    return v;
  }

  /* ---------- putting it there ---------- */
  /* The moved windows and the canvas take the apply's timing; terminals hold their fit until it lands, so they redraw
     once, at their new size. */
  function glide(list, rects, ws, sid, view) {
    const { vw, vh } = h.size(), cur = h.visible(ws, sid), z = cur.z;
    const travel = Math.max(0, ...list.filter((w) => rects[w.id]).map((w) => { const r = rects[w.id]; return Math.hypot(((r.x + r.w / 2 - w.x - w.w / 2) / 100) * vw * z, ((r.y + r.h / 2 - w.y - w.h / 2) / 100) * vh * z); }),
      view ? Math.hypot(((view.x - cur.x) / 100) * vw * z, ((view.y - cur.y) / 100) * vh * z) : 0);
    const reduce = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const ms = reduce ? 0 : Math.round(Math.min(GLIDE_MAX_MS, GLIDE_MS + (GLIDE_PER_KPX * travel) / 1000));
    const els = list.filter((w) => rects[w.id]).map((w) => h.elOf(w)).filter(Boolean), canvas = h.canvas(ws);
    [...els, canvas].filter(Boolean).forEach((el) => { el.style.transitionDuration = `${ms}ms`; el.style.transitionTimingFunction = GLIDE_EASE; });
    if (window.FlowTerm && window.FlowTerm.hold) window.FlowTerm.hold(true);
    return { els: [...els, canvas].filter(Boolean), end: ms };
  }
  /* The glide is over (or cut short): everything at its final place at once, terminals fit. */
  function endGlide(now) {
    if (!gliding) return;
    const g = gliding;
    gliding = null;
    clearTimeout(g.timer);
    if (now) {
      g.els.forEach((el) => { el.style.transition = 'none'; });
      void document.body.offsetWidth;
    }
    g.els.forEach((el) => { el.style.transition = ''; el.style.transitionDuration = ''; el.style.transitionTimingFunction = ''; });
    if (window.FlowTerm && window.FlowTerm.hold) window.FlowTerm.hold(false);
  }
  /* Puts a plan on the board as one board step. mark: the space's record after it (an apply), or null (live help, which
     keeps the record). */
  function put(ws, sid, p, mark, animate) {
    const onScreen = h.onScreen(ws, sid);
    endGlide(true);
    const anim = animate && onScreen ? glide(p.list, p.rects, ws, sid, p.view) : null;
    h.board(() => {
      p.list.forEach((w) => { const r = p.rects[w.id]; if (!r) return; Object.assign(w, r); w.max = null; });
      const o = h.holder(ws, sid);
      if (mark && o) o.arrange = { ...mark, sig: sig(p.list), labels: p.labels || [] };
      h.layout(ws);
      if (p.view) h.setView(ws, sid, { pan: p.view.x, panY: p.view.y, zoom: p.view.zoom }, !!anim);
      h.fit();
      h.save();
    });
    if (anim) gliding = { els: anim.els, timer: setTimeout(() => endGlide(false), anim.end + 40) };
    paintSoon();
  }

  /* Applies a style to a space (the one on screen unless opts.ws): the selection when two or more are selected, else the
     whole space; pins stay. opts: { ws, sid, live, keep: [ids] (stay this time), only, focus, pick, intent, animate }.
     Returns { ok, moved, stats, view, live, reason }. */
  function apply(styleId, opts = {}) {
    const c = opts.ws ? { ws: opts.ws, sid: opts.sid === undefined ? null : opts.sid } : h.current();
    if (!c) return { ok: false, moved: [], reason: 'no space on screen' };
    const s = styleOf(styleId);
    if (!s) throw new Error(`there is no arrange style ${styleId}`);
    const keep = new Set(opts.keep || []), hold = (w) => !!w.pin || keep.has(w.id);
    const sel = opts.only || (h.onScreen(c.ws, c.sid) ? h.selected() : []);
    const p = plan(c.ws, c.sid, s.id, hold, { only: sel.length >= 2 ? sel : [], focus: opts.focus || (sel.length === 1 ? sel[0] : null), pick: opts.pick, intent: opts.intent });
    if (!p.list.length) return { ok: false, moved: [], reason: 'nothing to arrange here' };
    if (p.list.every(hold)) return { ok: false, moved: [], reason: p.list.length === 1 ? 'its one window is pinned' : 'every window here is pinned' };
    const live = !!opts.live, was = record(c.ws, c.sid), mark = { style: s.id, live, at: Date.now() };
    if (!p.moved.length && !p.view) {
      // nothing moves; a change of style or of live is still a step of its own
      if (!was || was.style !== s.id || !!was.live !== live) h.board(() => { const o = h.holder(c.ws, c.sid); if (o) o.arrange = { ...mark, sig: sig(p.list), labels: p.labels || [] }; h.save(); });
      paintSoon();
      return { ok: false, moved: [], stats: p.stats, live, reason: (p.stats && p.stats.why) || `already ${s.name}` };
    }
    put(c.ws, c.sid, p, mark, opts.animate !== false);
    return { ok: true, moved: p.moved, stats: p.stats, view: p.view, live };
  }
  /* A key, the picker, a menu row: a toast says why when nothing moved. */
  function applyNow(styleId, live, where) {
    let r;
    try {
      r = apply(styleId, { live, ...(where || {}) });
    } catch (err) {
      console.error(`could not arrange as ${styleId}`, err);
      h.toast(`could not arrange: ${(err && err.message) || err}`, 5000);
      return false;
    }
    if (!r.ok && !(r.live && /^already/.test(r.reason || ''))) h.toast(r.reason, 2500);
    return r.ok;
  }
  /* ⌃⌘1 to ⌃⌘7: the style in the picker's order; a style kept live stays live. */
  function applyKey(n) {
    const s = STYLES[n - 1], c = h.current();
    if (!s || !c) return false;
    const a = record(c.ws, c.sid);
    return applyNow(s.id, !!(a && a.live && a.style === s.id));
  }

  /* ---------- where a new window opens (PRINCIPLES.md A4) ---------- */
  /* Never over the owner's windows unless he put it there, never smaller than its floor, and nothing else moves or
     resizes for it. G: nav.js's gaps. */
  const GX = 1.2, GY = 1.8;
  const clearOf = (list, r) => !list.some((o) => r.x < o.x + o.w + GX - 0.01 && o.x < r.x + r.w + GX - 0.01 && r.y < o.y + o.h + GY - 0.01 && o.y < r.y + r.h + GY - 0.01);
  const kindOf = (type) => (type === 'agent' || type === 'shell' ? 'term' : type);
  /* a kind's own size for a new window, in % */
  function defaultSize(type) {
    const { vw, vh } = h.size(), d = NEW_PX[kindOf(type)] || NEW_PX.note;
    return { w: pct(d.w, vw), h: pct(d.h, vh) };
  }
  function sized(type, size) {
    const { vw, vh } = h.size(), f = floorPx(kindOf(type));
    return { w: Math.max(size.w || 0, pct(f.w, vw)), h: Math.max(size.h || 0, pct(f.h, vh)) };
  }
  /* The free place for a window of size s nearest to want (its top left), where ok(r) holds: the free-space search of
     Bell and Feiner done on the candidate edges (the space's start, every window's edges with the gap). */
  function nearestFree(list, s, want, ok) {
    const xs = new Set([want.x, GX, ...list.flatMap((o) => [o.x, o.x + o.w + GX, o.x - GX - s.w, o.x + o.w - s.w])]);
    const ys = new Set([want.y, topRow(), ...list.flatMap((o) => [o.y, o.y + o.h + GY, o.y - GY - s.h, o.y + o.h - s.h])]);
    const { vw, vh } = h.size();
    let best = null;
    xs.forEach((x) => ys.forEach((y) => {
      const r = { x, y, w: s.w, h: s.h };
      if (x < 0 || y < 0 || !ok(r) || !clearOf(list, r)) return;
      const d = Math.hypot(((x - want.x) / 100) * vw, ((y - want.y) / 100) * vh);
      if (!best || d < best.d - 0.01) best = { r, d };
    }));
    return best ? best.r : null;
  }
  /* A4.1, at a point the owner gave: a corner of the window exactly there (the top left one, or for a point in the
     right half of the view the top right, in the bottom half a bottom one; corner 'tl' when the hand held the window by
     its title bar there), snapped to 8 px, at the largest size from its default down to its floor that fits over no
     window; if not even the floor fits, at its default size on top. */
  function spawnAt(ws, sid, type, pt, size, corner) {
    const { vw, vh } = h.size(), v = h.visible(ws, sid), f = floorPx(kindOf(type)), list = h.windows(ws, sid);
    const snap = (val, d) => ((Math.round(((val / 100) * d) / 8) * 8) / d) * 100;
    const right = corner !== 'tl' && pt.x > v.x + v.w / 2, low = corner !== 'tl' && pt.y > v.y + v.h / 2;
    const px = snap(pt.x, vw), py = snap(pt.y, vh);
    const fw = pct(f.w, vw), fh = pct(f.h, vh), W0 = Math.max(size.w, fw), H0 = Math.max(size.h, fh);
    const at = (w, hh) => ({ x: right && px - w >= 0 ? px - w : px, y: low && py - hh >= 0 ? py - hh : py, w, h: hh });
    let best = null;
    for (let i = 0; i <= 8; i++) for (let j = 0; j <= 8; j++) {
      const r = at(W0 - ((W0 - fw) * i) / 8, H0 - ((H0 - fh) * j) / 8);
      if (clearOf(list, r) && (!best || r.w * r.h > best.w * best.h + 1e-6)) best = r;
    }
    return best || at(W0, H0);
  }
  /* A4.2, from a window (a fork, a teammate, a page from a link): beside it at its size raised to the new one's floor,
     on the first side with room, right, below, left, above; else the free place nearest its right side. */
  function spawnBeside(ws, sid, src, type, size, away) {
    const s = sized(type, size || { w: src.w, h: src.h }), list = h.windows(ws, sid), v = h.visible(ws, sid);
    /* A4.3, made by an agent (a teammate): never inside the view the owner is looking at */
    const out = (r) => !away || !h.onScreen(ws, sid) || r.x >= v.x + v.w || r.x + r.w <= v.x || r.y >= v.y + v.h || r.y + r.h <= v.y;
    const sides = [{ x: src.x + src.w + GX, y: src.y }, { x: src.x, y: src.y + src.h + GY }, { x: src.x - GX - s.w, y: src.y }, { x: src.x, y: src.y - GY - s.h }];
    for (const p of sides) { const r = { ...p, ...s }; if (r.x >= 0 && r.y >= 0 && out(r) && clearOf(list, r)) return r; }
    return nearestFree(list, s, sides[0], (r) => r.x >= src.x + src.w && out(r));
  }
  /* A4.4's source: the window in front when at least half of it is in view (what he makes next belongs with it). */
  function source(ws, sid) {
    const f = h.onScreen(ws, sid) && h.front(ws, sid), v = h.visible(ws, sid);
    if (!f) return null;
    const ix = Math.max(0, Math.min(f.x + f.w, v.x + v.w) - Math.max(f.x, v.x)), iy = Math.max(0, Math.min(f.y + f.h, v.y + v.h) - Math.max(f.y, v.y));
    return ix * iy >= (f.w * f.h) / 2 ? f : null;
  }
  /* A4.4, from nothing (a key, the dock, a menu): the free place nearest the middle of the view at its default size
     (raised to its floor), else at its floor, else the nearest past the view (whoever opens it brings the view to it). */
  function spawnCenter(ws, sid, type, size) {
    const src = source(ws, sid);
    // rule 2's size, the source's own, but a note no wider than its 75 characters (A2)
    if (src) return spawnBeside(ws, sid, src, type, type === 'note' ? { w: Math.min(src.w, pct(720, h.size().vw)), h: src.h } : undefined);
    const list = h.windows(ws, sid), v = h.visible(ws, sid), k = 1 / v.z, top = topRow();
    const inView = (r) => r.x >= v.x + GX * k - 0.01 && r.x + r.w <= v.x + v.w - GX * k + 0.01 && r.y >= v.y + top * k - 0.01 && r.y + r.h <= v.y + v.h - GY * k + 0.01;
    for (const s of [sized(type, size), sized(type, { w: 0, h: 0 })]) {
      const want = { x: v.x + v.w / 2 - s.w / 2, y: v.y + v.h / 2 - s.h / 2 };
      const r = nearestFree(list, s, want, inView);
      if (r) return r;
    }
    const s = sized(type, size);
    return nearestFree(list, s, { x: v.x + v.w / 2 - s.w / 2, y: v.y + v.h / 2 - s.h / 2 }, () => true);
  }
  /* A4.6, reopened, woken or restored: exactly where it was; if something is there now, the free place nearest it. */
  function spawnBack(ws, sid, w) {
    const list = h.windows(ws, sid).filter((o) => o !== w), r = { x: w.x, y: w.y, w: w.w, h: w.h };
    return clearOf(list, r) ? r : nearestFree(list, r, r, () => true);
  }
  /* A4.5, sent to another space or workspace: beside the window used last there, else the middle of its view. */
  function spawnInto(ws, sid, w) {
    const last = h.windows(ws, sid).filter((o) => o !== w).reduce((a, b) => (!a || (b.used || b.z || 0) > (a.used || a.z || 0) ? b : a), null);
    return last ? spawnBeside(ws, sid, last, w.type, { w: w.w, h: w.h }) : spawnCenter(ws, sid, w.type, { w: w.w, h: w.h });
  }

  /* The window under the pointer, or the one taking keys within 600 ms of the last one, is under the owner's hand:
     nothing automatic moves it (PRINCIPLES.md A13.3). */
  let hand = { x: -1, y: -1 }, keyAt = -Infinity;
  function underHand(w) {
    const el = h.elOf(w);
    if (!el || el.style.display === 'none') return false;
    const r = el.getBoundingClientRect();
    if (hand.x >= r.left && hand.x <= r.right && hand.y >= r.top && hand.y <= r.bottom) return true;
    return el.contains(document.activeElement) && performance.now() - keyAt < 600;
  }
  /* A window just closed (at: where it was, front: it had the keys): which one has them next, without the view moving
     (PRINCIPLES.md A5.4): the one in front before it when that is in view, else the one in view nearest it. */
  function nextFocus(ws, sid, at) {
    const v = h.visible(ws, sid), list = h.windows(ws, sid);
    const seen = (w) => Math.min(w.x + w.w, v.x + v.w) > Math.max(w.x, v.x) && Math.min(w.y + w.h, v.y + v.h) > Math.max(w.y, v.y);
    const before = list.reduce((a, b) => (!a || (b.z || 0) > (a.z || 0) ? b : a), null);
    if (before && seen(before)) return before;
    const c = { x: at.x + at.w / 2, y: at.y + at.h / 2 }, { vw, vh } = h.size();
    return list.filter(seen).reduce((a, b) => { const d = (w) => Math.hypot(((w.x + w.w / 2 - c.x) / 100) * vw, ((w.y + w.h / 2 - c.y) / 100) * vh); return !a || d(b) < d(a) ? b : a; }, null);
  }

  /* ---------- live ---------- */
  /* A window about to open in a live space: that style's slot for it, at its own size raised to its floor (nearW: the
     window it comes from); null when the space is not live, so the caller places it as usual. */
  function slot(ws, sid, type, size, nearW) {
    const a = record(ws, sid);
    if (!a || !a.live) return null;
    const { vw, vh } = h.size(), f = floorPx(type), id = '\u0000new', v = h.visible(ws, sid);
    try {
      const { input: inp } = input(ws, sid, a.style, () => true, { intent: { live: 'open', ...(nearW ? { near: nearW.id } : {}) } });
      inp.windows.push({ id, x: v.x, y: v.y, w: Math.max(size.w, pct(f.w, vw)), h: Math.max(size.h, pct(f.h, vh)), kind: type, pinned: false, placed: false, live: type === 'term' || type === 'team',
        group: nearW ? (inp.windows.find((o) => o.id === nearW.id) || {}).group || null : null, rel: { team: null, talk: null, folder: null, from: nearW ? nearW.id : null },
        focus: false, lastUsed: Date.now(), lastActive: Date.now(), minW: pct(f.w, vw), minH: pct(f.h, vh), title: '' });
      const p = L().solve(inp).placements.find((o) => o.id === id);
      return p ? { x: p.x, y: p.y, w: p.w, h: p.h } : null;
    } catch (err) {
      console.error(`the live ${a.style} could not find a slot for the new window`, err);
      return null;
    }
  }
  /* A window just closed or gone from a live space (at: where it was): the gap closes. Inside the caller's board step,
     so the close and this are one ⌘Z. */
  function gap(ws, sid, at) {
    const a = record(ws, sid);
    if (!a || !a.live || !at) return [];
    try {
      const p = plan(ws, sid, a.style, (w) => !!w.pin || handHeld(ws, sid, w) || underHand(w), { intent: { live: 'close', gap: { x: at.x, y: at.y, w: at.w, h: at.h } } });
      if (p.moved.length) put(ws, sid, { ...p, view: null, labels: [] }, null, true);
      return p.moved;
    } catch (err) {
      console.error(`the live ${a.style} could not close the gap`, err);
      return [];
    }
  }

  /* ---------- the space on screen: when its agents were active, the labels of its style ---------- */
  function watch() {
    clearTimeout(watchTimer);
    watchTimer = 0;
    const c = h.current();
    if (!c) return;
    const list = h.windows(c.ws, c.sid).filter((w) => (w.type === 'term' || w.type === 'team') && !w.hibernated);
    list.forEach((w) => { const t = h.oscTitle(w); if (t && WORKING.test(t)) active.set(w.id, Date.now()); });
    if (list.length) watchTimer = setTimeout(watch, WATCH_MS);
  }
  let paintFrame = 0;
  function paintSoon() {
    if (paintFrame) return;
    paintFrame = requestAnimationFrame(() => { paintFrame = 0; paint(); });
  }
  /* A label (ARRANGE-DESIGN.md 4.2): the group's name only, 12 px on screen at any zoom (12 / zoom px of board), its
     baseline 7 px above the column's top; a timeline row's label stays at the view's left margin while the row is on
     screen. */
  function placeLabel(el, l, v, timeline) {
    const { vw, vh } = h.size(), k = 1 / v.z, x0 = (l.x / 100) * vw, w = ((l.w || 20) / 100) * vw;
    const top = l.h ? (l.y / 100) * vh + ((l.h / 100) * vh) - 31 * k : (l.y / 100) * vh - 31 * k;
    const left = timeline ? Math.max(x0, (v.x / 100) * vw + 12 * k) : x0;
    Object.assign(el.style, { left: `${left + 2 * k}px`, top: `${top}px`, width: `${Math.max(0, w - (left - x0) - 4 * k)}px`, fontSize: `${12 * k}px`, lineHeight: `${24 * k}px`, height: `${24 * k}px` });
  }
  /* The names over the columns and rows of the space's style, while the space still is as that apply left it. */
  function paint() {
    const c = h.current();
    document.querySelectorAll('.arr-label').forEach((el) => { if (!c || el.parentElement !== h.canvas(c.ws)) el.remove(); });
    if (!c) return;
    const canvas = h.canvas(c.ws);
    if (!canvas) return;
    const a = record(c.ws, c.sid), list = h.windows(c.ws, c.sid), v = h.visible(c.ws, c.sid);
    const want = a && Array.isArray(a.labels) && a.labels.length && a.sig === sig(list) ? a.labels : [];
    const have = [...canvas.querySelectorAll(':scope > .arr-label')];
    have.slice(want.length).forEach((el) => el.remove());
    want.forEach((l, i) => {
      let el = have[i];
      if (!el) { el = document.createElement('div'); el.className = 'arr-label'; canvas.appendChild(el); }
      placeLabel(el, l, v, a.style === 'timeline');
      if (el.textContent !== l.text) el.textContent = l.text;
    });
  }

  /* ---------- the picker (ARRANGE-DESIGN.md 6 and 7) ---------- */
  const DWELL_MS = 80;
  function open() {
    if (picker) { close(); return true; }
    const c = h.current();
    if (!c) return false;
    if (!h.windows(c.ws, c.sid).length) { h.toast('nothing to arrange here', 2500); return false; }
    const a = record(c.ws, c.sid), { vw, vh } = h.size(), stage = h.viewport();
    const narrow = stage.getBoundingClientRect().width < 1200, tw = narrow ? 116 : 140, th = Math.round((tw * vh) / vw);
    const el = document.createElement('div');
    el.className = `arr-picker${narrow ? ' narrow' : ''}`;
    el.innerHTML = `<div class="arr-row"><div class="arr-styles">${STYLES.map((s, i) => `<button class="arr-style${a && a.style === s.id ? ' last' : ''}" data-i="${i}" data-style="${s.id}" title="${esc(s.hint)}">`
      + `<div class="arr-thumb" style="width:${tw}px;height:${th}px"></div><div class="arr-under"><span class="arr-name">${esc(s.short || s.name)}</span><span class="arr-key">\u2303\u2318${i + 1}</span></div></button>`).join('')}</div>`
      + '<button class="arr-keep"><span class="arr-box"></span>keep live<span class="arr-k">\u2325\u21a9</span></button></div>'
      + '<div class="arr-help">\u2190 \u2192 or 1-7 preview\u2003\u21a9 apply\u2003esc leave as it was</div>';
    stage.appendChild(el);
    picker = { ws: c.ws, sid: c.sid, el, i: Math.max(0, STYLES.findIndex((s) => s.id === ((a && a.style) || FIRST))), live: !!(a && a.live), liveStyle: a && a.live ? a.style : null, plans: new Map(), ghosts: null, dwell: 0, tw, th };
    STYLES.forEach((s, i) => thumb(i));
    // a card lights when the pointer rests on it a moment, not as it sweeps across the strip
    el.addEventListener('pointermove', (e) => {
      const b = e.target.closest('.arr-style');
      if (!picker) return;
      clearTimeout(picker.dwell);
      if (b && +b.dataset.i !== picker.i) picker.dwell = setTimeout(() => { if (picker) light(+b.dataset.i); }, DWELL_MS);
    });
    el.addEventListener('click', (e) => {
      if (!picker) return;
      if (e.target.closest('.arr-keep')) { picker.live = !picker.live; paintPicker(); return; }
      const b = e.target.closest('.arr-style');
      if (b && !b.classList.contains('off')) choose(+b.dataset.i, picker.live || e.altKey);
    });
    light(picker.i);
    requestAnimationFrame(() => { if (picker && picker.el === el) el.classList.add('on'); });
    return true;
  }
  function planFor(i) {
    if (!picker) return null;
    if (!picker.plans.has(i)) {
      let p;
      try {
        const sel = h.selected();
        p = plan(picker.ws, picker.sid, STYLES[i].id, (w) => !!w.pin, { only: sel.length >= 2 ? sel : [], focus: sel.length === 1 ? sel[0] : null });
      } catch (err) {
        console.error(`could not lay out ${STYLES[i].id} for the picker`, err);
        p = { error: (err && err.message) || String(err) };
      }
      picker.plans.set(i, p);
    }
    return picker.plans.get(i);
  }
  /* where the view is after a plan: its own view, else the one on screen */
  const afterView = (p) => { const v = h.visible(picker.ws, picker.sid); return p.view ? { x: p.view.x, y: p.view.y, w: 100 / p.view.zoom, h: 100 / p.view.zoom, z: p.view.zoom } : v; };
  const mainOf = (p) => { const f = p.list.find((w) => w.id === (p.focus || '')) || h.front(picker.ws, picker.sid); return f ? f.id : null; };
  /* A thumbnail: the screen the style gives this space, at the pane's shape; what lies past its right edge is a +N. */
  function thumb(i) {
    const p = planFor(i), box = picker.el.querySelectorAll('.arr-thumb')[i], card = box && box.closest('.arr-style');
    if (!box) return;
    if (!p || p.error) { box.innerHTML = '<div class="arr-none">could not lay it out</div>'; return; }
    const none = STYLES[i].id === 'monitor' && !p.moved.length && /no agent/.test((p.stats && p.stats.why) || '');
    card.classList.toggle('off', none);
    if (none) { box.innerHTML = '<div class="arr-none">no agents here</div>'; return; }
    const v = afterView(p), k = picker.tw / v.w, main = ['focus', 'desk'].includes(STYLES[i].id) ? mainOf(p) : null;
    const kh = picker.th / v.h, posY = (r) => `left:${((r.x - v.x) * k).toFixed(1)}px;top:${((r.y - v.y) * kh).toFixed(1)}px;width:${Math.max(1, r.w * k).toFixed(1)}px;height:${Math.max(1, r.h * kh).toFixed(1)}px`;
    const rects = p.list.map((w) => ({ w, r: p.rects[w.id] || w }));
    const out = rects.filter(({ r }) => r.x >= v.x + v.w - 0.01).length;
    box.innerHTML = rects.map(({ w, r }) => `<i class="t-${esc(w.type)}${w.hibernated ? ' t-asleep' : ''}${w.pin ? ' t-pin' : ''}${w.id === main ? ' t-main' : ''}" style="${posY(r)}"></i>`).join('')
      + (p.labels || []).map((l) => `<em style="${posY({ x: l.x, y: l.y, w: Math.min(l.w || 10, 14), h: Math.max(l.h || 1.5, 1.5) })}"></em>`).join('')
      + (out ? `<b class="arr-plus">+${out}</b>` : '') + (picker.liveStyle === STYLES[i].id ? '<b class="arr-live">live</b>' : '');
  }
  function paintPicker() {
    if (!picker) return;
    picker.el.querySelectorAll('.arr-style').forEach((b, i) => b.classList.toggle('on', i === picker.i));
    picker.el.querySelector('.arr-keep').classList.toggle('on', picker.live);
  }
  /* The lit style: its card, and outlines where each window will be on screen after it; the board dims and nothing
     moves. */
  function light(i) {
    if (!picker) return;
    picker.i = (i + STYLES.length) % STYLES.length;
    paintPicker();
    ghost(planFor(picker.i), STYLES[picker.i].id);
  }
  function ghost(p, style) {
    const canvas = h.canvas(picker.ws), stage = h.viewport();
    if (!canvas || !stage) return;
    let g = picker.ghosts;
    if (!g) {
      g = document.createElement('div');
      g.className = 'arr-ghosts';
      stage.appendChild(g);
      picker.ghosts = g;
      canvas.classList.add('arr-dim');
      requestAnimationFrame(() => { if (picker && picker.ghosts === g) g.classList.add('on'); });
    }
    if (!p || p.error) { g.replaceChildren(); return; }
    const { vw, vh } = h.size(), v = afterView(p), z = v.z || 1, main = ['focus', 'desk'].includes(style) ? mainOf(p) : null;
    const scr = (r) => ({ left: ((r.x - v.x) / 100) * vw * z, top: ((r.y - v.y) / 100) * vh * z, width: (r.w / 100) * vw * z, height: (r.h / 100) * vh * z });
    const have = new Map([...g.querySelectorAll(':scope > .arr-ghost')].map((e) => [e.dataset.id, e]));
    const keep = new Set();
    p.list.forEach((w) => {
      const r = p.rects[w.id] || w, s = scr(r);
      let e = have.get(w.id);
      if (!e) {
        e = document.createElement('div');
        e.className = 'arr-ghost';
        e.dataset.id = w.id;
        e.innerHTML = '<div class="arr-band"><span class="arr-gname"></span><span class="arr-gcells"></span></div>';
        g.appendChild(e);
      }
      keep.add(w.id);
      e.classList.toggle('main', w.id === main);
      Object.assign(e.style, { left: `${s.left}px`, top: `${s.top}px`, width: `${s.width}px`, height: `${s.height}px`, borderRadius: `${10 * z}px` });
      const band = e.firstChild;
      band.style.height = `${30 * z}px`;
      band.style.fontSize = `${12}px`;
      const name = h.title(picker.ws, w), cells = w.type === 'term' || w.type === 'team' ? cellsOf(r) : '';
      if (band.firstChild.textContent !== name) band.firstChild.textContent = name;
      if (band.lastChild.textContent !== cells) band.lastChild.textContent = cells;
    });
    have.forEach((e, id) => { if (!keep.has(id)) e.remove(); });
    // the labels of the layout it makes, at 70%
    g.querySelectorAll(':scope > .arr-glabel').forEach((e) => e.remove());
    (p.labels || []).forEach((l) => {
      const e = document.createElement('div'), s = scr({ x: l.x, y: l.y, w: l.w || 10, h: l.h || 2 });
      e.className = 'arr-glabel';
      e.textContent = l.text;
      Object.assign(e.style, { left: `${s.left}px`, top: `${s.top}px`, width: `${s.width}px` });
      g.appendChild(e);
    });
  }
  /* a terminal's columns and rows at a rect, as it will draw them */
  function cellsOf(r) {
    const { vw, vh } = h.size();
    return `${Math.max(1, Math.floor(((r.w / 100) * vw - TERM_PAD_W) / charWidth()))}\u00d7${Math.max(1, Math.floor(((r.h / 100) * vh - TERM_PAD_H) / ROW_PX))}`;
  }
  function close() {
    if (!picker) return;
    const p = picker;
    picker = null;
    clearTimeout(p.dwell);
    const canvas = h.canvas(p.ws);
    if (canvas) canvas.classList.remove('arr-dim');
    if (p.ghosts) { const g = p.ghosts; g.classList.remove('on'); setTimeout(() => g.remove(), 130); }
    p.el.classList.remove('on');
    setTimeout(() => p.el.remove(), 130);
  }
  function choose(i, live) {
    if (!picker) return;
    const s = STYLES[i], where = { ws: picker.ws, sid: picker.sid };
    close();
    applyNow(s.id, live, where);
  }
  /* While the picker is open it has the keys: arrows or 1 to 7 light a style, Enter applies it, ⌥Enter keeps it live,
     Esc leaves. */
  function pickerKey(e) {
    if (!picker) return false;
    const k = e.key;
    if (k === 'Escape') close();
    else if (k === 'ArrowRight' || k === 'ArrowDown' || (k === 'Tab' && !e.shiftKey)) light(picker.i + 1);
    else if (k === 'ArrowLeft' || k === 'ArrowUp' || (k === 'Tab' && e.shiftKey)) light(picker.i - 1);
    else if (k === 'Enter') { if (!picker.el.querySelectorAll('.arr-style')[picker.i].classList.contains('off')) choose(picker.i, picker.live || e.altKey); }
    else if (/^[1-7]$/.test(k) && !e.metaKey && !e.ctrlKey) light(+k - 1);
    else if (e.metaKey || e.ctrlKey) return false;
    return true;
  }

  /* ---------- pins ---------- */
  /* inside a board step: where the board's undo carries pins, one ⌘Z takes it back */
  function pin(ws, w, on) {
    if (!!w.pin === !!on) return false;
    h.board(() => {
      if (on) w.pin = true;
      else delete w.pin;
      h.save();
    });
    const el = h.elOf(w);
    if (el) el.classList.toggle('pinned', !!on);
    return true;
  }
  const togglePin = (ws, w) => pin(ws, w, !w.pin);

  /* ---------- the hand's own placement ---------- */
  /* A press on a window's title bar or resize grip, or on a group's name; when that drag ends with the window (or the
     group) somewhere else, the hand placed it: live help leaves it there, and in a live space it is pinned there. */
  function grab(e) {
    if (!e.isTrusted || e.button !== 0) return;
    const c = h.current();
    if (!c) return;
    const t = e.target, win = t.closest && t.closest('.win'), frame = t.closest && t.closest('.gframe');
    let ids = null;
    if (win && (t.closest('.rz') || (t.closest('.tb') && t.closest('.tb').parentElement === win && !t.closest('button, [data-l]')))) ids = [win.dataset.id];
    else if (frame && t.closest('.glabel')) {
      const g = (c.ws.groups || []).find((x) => x.id === frame.dataset.group);
      ids = g ? [...g.ids] : null;
    }
    if (!ids) return;
    const list = h.windows(c.ws, c.sid).filter((w) => ids.includes(w.id));
    grabbed = { ws: c.ws, sid: c.sid, geo: new Map(list.map((w) => [w, { x: w.x, y: w.y, w: w.w, h: w.h, zone: w.zone || null }])) };
  }
  function dragEnded() {
    const g = grabbed;
    grabbed = null;
    if (!g) return;
    const live = !!(record(g.ws, g.sid) || {}).live;
    let any = false;
    g.geo.forEach((o, w) => {
      if (same(w, o) && (w.zone || null) === o.zone) return;
      w.placed = Date.now();
      if (live && (w.zone || null) === (g.sid || null)) pin(g.ws, w, true);
      any = true;
    });
    if (any) { h.save(); paintSoon(); }
  }

  /* A window's menu: pin or unpin it. */
  const windowItems = (ws, w) => [w.pin
    ? { label: 'unpin', hint: '\u21e7\u2318P', run: () => pin(ws, w, false) }
    : { label: 'pin in place', hint: '\u21e7\u2318P', run: () => pin(ws, w, true) }];
  /* One click per style for any space (the sidebar's menu of a space), then keeping its style live or not. */
  function spaceItems(ws, sid = null) {
    const a = record(ws, sid), cur = (a && styleOf(a.style)) || styleOf(FIRST);
    return [
      ...STYLES.map((s, i) => ({ label: `arrange: ${s.name}`, hint: `\u2303\u2318${i + 1}`, style: s.id, run: () => applyNow(s.id, !!(a && a.live && a.style === s.id), { ws, sid }) })),
      a && a.live
        ? { label: `stop keeping ${cur.name} live`, hint: '', run: () => h.board(() => { const o = h.holder(ws, sid); if (o) o.arrange = { ...a, live: false }; h.save(); }) }
        : { label: `keep ${cur.name} live`, hint: '\u2325\u23ce', run: () => applyNow(cur.id, true, { ws, sid }) },
    ];
  }

  /* The engine's first solves of a session are several times slower than later ones: five rounds of its warm-up in idle
     time after Flow starts, so the first arrange the owner asks for is as quick as the rest. */
  let warmRounds = 5;
  const warmUp = () => {
    if (!warmRounds-- || !L() || typeof L().warm !== 'function') return;
    try { L().warm(); } catch (err) { console.error('the layout engine could not warm up', err); return; }
    requestIdleCallback(warmUp, { timeout: 5000 });
  };
  requestIdleCallback(warmUp, { timeout: 5000 });
  document.addEventListener('pointermove', (e) => { hand = { x: e.clientX, y: e.clientY }; }, { capture: true, passive: true });
  document.addEventListener('keydown', () => { keyAt = performance.now(); }, true);
  document.addEventListener('pointerdown', (e) => {
    hand = { x: e.clientX, y: e.clientY };
    // any input while an apply glides puts everything at its final place at once (PRINCIPLES.md A7.4); ⌘Z still undoes it
    if (gliding) endGlide(true);
    grab(e);
    if (picker && !picker.el.contains(e.target)) close();
  }, true);
  window.addEventListener('wheel', () => { if (gliding) endGlide(true); }, { capture: true, passive: true });
  window.addEventListener('keydown', (e) => {
    if (gliding) endGlide(true);
    if (picker && pickerKey(e)) { e.preventDefault(); e.stopImmediatePropagation(); }
  }, true);
  /* syncVisible: the space on screen or its windows changed */
  function changed() {
    if (picker) { const c = h.current(); if (!c || c.ws !== picker.ws || c.sid !== picker.sid) close(); }
    paintSoon();
    if (!watchTimer) watchTimer = setTimeout(watch, 50);
  }

  return { styles: () => STYLES.map((s, i) => ({ ...s, key: `\u2303\u2318${i + 1}` })), open, close, isOpen: () => !!picker,
    apply, applyNow, applyKey, plan: (ws, sid, style, opts = {}) => plan(ws, sid, style, (w) => !!w.pin || (opts.keep || []).includes(w.id), opts),
    planHere: (style, opts = {}) => { const c = h.current(); return c ? plan(c.ws, c.sid, style, (w) => !!w.pin || (opts.keep || []).includes(w.id), opts) : null; },
    slot, gap, nextFocus, defaultSize, spawnAt, spawnBeside, spawnCenter, spawnBack, spawnInto, pin, togglePin, dragEnded, windowItems, spaceItems, record, changed, paint: paintSoon, floorPx,
    lastActive, gliding: () => !!gliding };
}

window.FlowArranger = { attach, floorPx, STYLES };
})();
