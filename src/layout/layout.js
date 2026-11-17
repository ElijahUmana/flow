/* FlowLayout: the layout engine (SPACE.md section 2, ~/portwork/ARRANGE-FINAL.md). Pure: no DOM, no state, no
   imports. In the page it is window.FlowLayout (a plain script, CSP script-src 'self'); in Node, module.exports.

   Units are app.js's: x and w in % of the view's width at zoom 1 (VW), y and h in % of its height (VH), positions
   relative to the space. Margins and gaps are nav.js's (SIDE, TOP, GAP_X, GAP_Y), so what the engine makes lines up
   with what beside, makeRoom and freeSpot make. Every style keeps every window it moves at its readability floor or
   larger (FLOOR_PX, "about 80 x 24" for a terminal), uses the board past the view instead of shrinking, never moves a
   pinned window, and moves the rest as little as the style allows.

   solve({ windows, view, intent, moveBudget }) -> { placements, view, labels, stats }
   - windows: [{ id, x, y, w, h, kind, pinned, placed, live, group, focus, lastUsed, lastActive, minW, minH, rel,
     title }]. kind: term, team, page, note or anything else. pinned: never moved or resized. placed: moved by the
     owner's hand since the last apply (live mode, place and close never move it; a style does). live: the terminal's
     process runs (default true for term and team): Monitor puts live ones first, and a live terminal is resized by
     none or at least 8 columns / 3 rows (PRINCIPLES A1.8). group: the primary key the window belongs with. focus: the
     window the owner is in. lastUsed: ms epoch the owner last used it; lastActive: ms epoch it last did anything,
     lastUsed when missing; 0 unknown. minW, minH: the floor in % (when missing, FLOOR_PX with view.vw and view.vh; a
     page's widens as the zoom goes out). rel: { team, talk, folder, from }: its agent team, conversation family,
     project folder, and for a page the window it was opened from.
   - view: { x, y, w, h, zoom, vw, vh, top, dpr }: x, y, w, h what the pane shows, as nav.visible() gives them (w and
     h from the pane: a half-width pane gives a half-width region); z is taken for zoom; vw, vh the px the % are of
     (required); top: the board's top margin in % (FlowNav.TOP, default 6.6); dpr: devicePixelRatio (under 2 no style
     lays out further out than zoom 0.8, else 0.65).
   - intent.style, one of the seven (ARRANGE-FINAL.md, refined by PRINCIPLES.md Part A and ARRANGE-DESIGN.md 5):
     'focus'      the window the owner is in (intent.focus, else focus, else the last used) large in the middle, 0.6 of
                  the view (at most 132 columns), full height; its relatives (conversation family, team, pages it
                  opened, his group, same folder) in readable columns beside it, right then left, strongest nearest,
                  more going on below; the rest parked just past the view's right edge at their floor, newest first.
     'monitor'    every agent terminal in one grid of equal cells at the floor for this zoom, as many as fit across the
                  view (at most 1.25 x the floor wide, centred), rows going on below, live ones by activity then asleep
                  ones; other windows parked; a space with no agent terminals: nothing moves.
     'groups'     a labelled block of whole columns per team, conversation family or project folder (groups of one
                  together in "other"), most recently active first, windows at the column's width and readable height;
                  nothing cut at the view's edge.
     'side'       intent.pick (2 to 4 ids; else the last two used) splitting the view evenly, one row unless another grid
                  is SIDE_PREFER better; the rest parked.
     'desk'       by recency: the last used in the middle at a comfortable size, the next ones in floor-size columns
                  either side of it, nearest first, the oldest parked past the view.
     'timeline'   a row per project folder, left to right in order of last activity, at the floor, 2G between windows
                  more than 2 h apart; every row ends on one now edge, long rows wrap into lines while there is room.
     'straighten' (the default) the owner's own arrangement made clean: edges lined up into rows and columns,
                  near-equal sizes equal, gaps under CLOSE_PX the standard gap G and wider ones 2G, no overlaps, every
                  window at its floor, every left-of and above relation kept, least-squares movement (what the owner
                  looks at, used last, or works in moves least); applied twice, the second moves nothing.
     and for live mode: 'place' (each window not pinned or placed: at intent.at, a point that becomes its corner; else
     beside intent.near, or its group's last used, or the focus window when half of it is in view, on the first side
     with room; else the free spot nearest the middle of the view; nothing else moves) and 'close' (intent.gap
     { x, y, w, h }: what is beside the gap slides into it, the row to its right, else the column under it, up to the
     first pinned or placed window or separation; nothing else moves).
   - intent.only: [ids]: the style lays out only these, inside the box they take now (the rest stay where they are).
   - intent.live: 'open' (the windows not pinned take their slot in the style, nothing else moves) or 'close' (with
     intent.gap: the style closes the gap its own way: monitor's cells move back one cell, groups' columns slide up,
     timeline's rows slide left, the parked strip slides up, side's set regrows to fill its box).
   - for straighten (the workspace agent's nuance): focus: id, at least FOCUS_K times its floor and kept still; keep:
     [ids], not moved; big: [ids], grown in place to BIG_W of the view's width and its height; align: [[ids]], each set
     one row (or column) of equal heights (widths), wrapping at the view's width; group: [[ids]], each set one block
     where its anchor is; put: { left, right, top, bottom: [ids] }, those windows on that side of the rest; show:
     [ids], brought into the view at their floor, zooming out no further than READ_ZOOM.
   - moveBudget: px at zoom 1, the most centre travel summed over the windows the intent does not name; straighten
     drops its optional steps to stay within it (stats.overBudget when even overlaps and floors need more); 0: those
     windows stay exactly where they are.
   - placements: one per window, in the order given; pinned ones unchanged. view: { x, y, zoom } (the space's pan,
     panY and zoom) to apply, or null. labels: [{ key, text, x, y, w, h }] for groups and timeline.
   measure({ windows, view, before }) gives the same stats for any layout. warm() runs every style once on a fixed
   board so the first real arrange of a session is not the one that waits for V8 to compile the engine. */
(function (root, make) {
  const api = make();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.FlowLayout = api;
}(typeof window !== 'undefined' ? window : globalThis, () => {
  'use strict';

  const SIDE = 1.2, TOP = 6.6, GAP_X = 1.2, GAP_Y = 1.8, BOTTOM_PX = 12;
  /* px at 100%: a terminal or team 80 columns x 24 rows of 11.4 px SF Mono with its padding and title bar; a page wide
     enough that its desktop-width text (laid out at 1180 px and scaled down) stays near 10 px; a note's 13 px lines */
  const FLOOR_PX = { term: [576, 470], team: [576, 470], page: [720, 420], note: [320, 240] }, FLOOR_OTHER = [480, 320];
  const SLACK = 0.95;        // "about 80 x 24": within 5% of its floor a window counts as readable and is not grown
  /* the furthest out a style lays anything out (PRINCIPLES A2): terminal text 7.4 screen px on a 2x display, the
     furthest the owner works in his own workspaces; 9 px on a 1x display, where smaller text is mush */
  const READ_ZOOM = 0.65, READ_ZOOM_1X = 0.8;
  /* widest a style makes a window (A2): a terminal 132 columns (longer prose lines stop being readable), a page 1440,
     a note 720 (75 characters); a page that is the main window gets 1024 when there is room (sites' desktop layout) */
  const CAP_PX = { term: 940, team: 940, page: 1440, note: 720 }, PAGE_MAIN_PX = 1024;
  /* a page's text scales with its width (laid out at 1180 px, page.js) and with the zoom, so its floor widens as the
     zoom goes out: 582 px on screen keeps its text at a terminal's 7.4 px (A2) */
  const PAGE_SCREEN_PX = 582;
  const TALL = 2.2;          // no terminal a style lays out is taller than 2.2 x its width (no slim vertical terminals)
  const CELL_MAX = 1.25;     // monitor's cells: at most 1.25 x the floor, the grid centred when capped
  const SIDE_PREFER = 1.15;  // side by side stays one row unless another grid is this much better (ARRANGE-DESIGN 5.4)
  const LIVE_W_PX = 55, LIVE_H_PX = 53;   // a live terminal resizes by 0 or at least 8 columns / 3 rows (A1.8)
  const FOCUS_K = 1.25, BIG_W = 0.62, FOCUS_W = 0.6, FOCUS_MIN = 0.5, DESK_K = 1.35, DESK_W = 0.45;
  const SNAP_K = 0.22, SNAP_MIN_PX = 24, SNAP_MAX_PX = 110;   // edges this close (of the smaller window) line up
  const SIZE_K = 0.1;        // sizes this close become one
  const CLOSE_PX = 100, LABEL_PX = 24, SESSION_MS = 2 * 3600 * 1000;
  const STILL_PX = 0.1;      // straighten has reached its fixed point when no edge moves this much in a pass
  /* a pinned window weighs FIXED_W, the space's start far more: when pinned windows leave no room the solver gives way
     at a pinned window (put back exactly afterwards, and what then overlaps moves to the nearest free spot), never at
     the start of the space */
  const EPS = 0.05, FIXED_W = 1e7, WALL_W = 1e12;
  const LAYOUTS = ['focus', 'monitor', 'groups', 'side', 'desk', 'timeline'];
  const STYLES = [...LAYOUTS, 'straighten', 'place', 'close'];
  const REMOVED = ['tidy', 'kind', 'grid', 'readable', 'arrange'];

  const fin = (v, d) => (Number.isFinite(+v) && v !== null && v !== '' ? +v : d);
  const floorPx = (kind) => FLOOR_PX[kind] || FLOOR_OTHER;
  const bottomPct = (vh) => 100 - Math.max(SIDE, (BOTTOM_PX / vh) * 100);
  const clock = () => (typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now());
  const hit = (p, q, gx = 0, gy = 0) => p.x < q.x + q.w + gx - EPS && q.x < p.x + p.w + gx - EPS && p.y < q.y + q.h + gy - EPS && q.y < p.y + p.h + gy - EPS;
  const isAgent = (w) => w.kind === 'term' || w.kind === 'team';
  const byRecent = (a, b) => b.lastUsed - a.lastUsed || a.i - b.i;
  const byActive = (a, b) => b.lastActive - a.lastActive || a.i - b.i;
  const reading = (a, b) => (Math.abs(a.y - b.y) > Math.min(a.h, b.h) / 2 ? a.y - b.y : a.x - b.x) || a.i - b.i;
  const floorOfW = (w) => ({ w: w.fw, h: w.fh });
  /* A1.8: resizing a live terminal re-wraps its text and redraws Claude's whole screen, so a resize under 8 columns
     (3 rows) is not made: it keeps its size when that is readable and within the caps (capW wide, TALL x its width
     tall), else it changes by the full step */
  function steady(w, s, px, capW = Infinity) {
    if (!w.live || !isAgent(w)) return s;
    const out = { ...s }, dw = (s.w - w.w) * px.x, dh = (s.h - w.h) * px.y;
    if (Math.abs(dw) < LIVE_W_PX) out.w = w.w < w.fw * SLACK ? w.w + LIVE_W_PX / px.x : w.w > capW + 1e-9 ? Math.max(w.fw, w.w - LIVE_W_PX / px.x) : w.w;
    const capH = (TALL * out.w * px.x) / px.y;
    if (Math.abs(dh) < LIVE_H_PX) out.h = w.h < w.fh * SLACK ? w.h + LIVE_H_PX / px.y : w.h > capH + 1e-9 ? Math.max(w.fh, w.h - LIVE_H_PX / px.y) : w.h;
    return out;
  }
  /* A2: the widest a style makes a window, in % */
  const capOf = (w, px) => (CAP_PX[w.kind] ? CAP_PX[w.kind] / px.x : Infinity);
  /* how often an axis had to drop its equalities (lined-up edges closing a cycle of constraints): the tests read it */
  const counts = { cycles: 0, equalities: 0, refused: 0 };

  /* ---------- one axis: least-squares positions under separation constraints ---------- */
  /* Positions p minimizing sum w_i (p_i - d_i)^2 with p_r - p_l >= g for every constraint: the block-merging solver of
     Dwyer, Marriott and Stuckey ("Fast node overlap removal", 2005), satisfy then refine by splitting blocks at
     negative Lagrange multipliers. vars [{ d, w }], cons [{ l, r, g }] by index, no cycles (null if there is one). */
  function vpsc(vars, cons) {
    const V = vars.map((v, i) => ({ i, d: v.d, w: v.w, off: 0, b: null, ins: [], outs: [] }));
    const C = cons.map((c) => ({ l: V[c.l], r: V[c.r], g: c.g, on: false, lm: 0 }));
    C.forEach((c) => { c.l.outs.push(c); c.r.ins.push(c); });
    const order = topo(V);
    if (!order) return null;
    const pos = (v) => v.b.p + v.off;
    const slack = (c) => pos(c.r) - pos(c.l) - c.g;
    const make = (vs) => {
      const b = { vs, ws: 0, wd: 0, p: 0 };
      vs.forEach((v) => { v.b = b; b.ws += v.w; b.wd += v.w * (v.d - v.off); });
      b.p = b.wd / b.ws;
      return b;
    };
    V.forEach((v) => make([v]));
    const absorb = (p, q, d) => {
      p.wd += q.wd - d * q.ws;
      p.ws += q.ws;
      p.p = p.wd / p.ws;
      for (const v of q.vs) { v.off += d; v.b = p; p.vs.push(v); }
      q.vs = [];
    };
    const worstIn = (b) => {
      let best = null, s0 = -1e-9;
      for (const v of b.vs) for (const c of v.ins) { if (c.l.b === b) continue; const s = slack(c); if (s < s0) { s0 = s; best = c; } }
      return best;
    };
    const mergeLeft = (b) => {
      for (let c = worstIn(b), n = 0; c && n <= V.length; c = worstIn(b), n++) {
        const bl = c.l.b, dist = c.l.off + c.g - c.r.off;
        c.on = true;
        if (b.vs.length > bl.vs.length) absorb(b, bl, -dist);
        else { absorb(bl, b, dist); b = bl; }
      }
    };
    const settle = () => {
      for (let n = 0; n <= V.length; n++) {
        let worst = null, s0 = -1e-9;
        for (const c of C) { if (c.l.b === c.r.b) continue; const s = slack(c); if (s < s0) { s0 = s; worst = c; } }
        if (!worst) return;
        mergeLeft(worst.r.b);
      }
    };
    order.forEach((v) => mergeLeft(v.b));
    settle();
    const dfdv = (v, via) => {
      let s = v.w * (pos(v) - v.d);
      for (const c of v.outs) if (c.on && c !== via) { c.lm = dfdv(c.r, c); s += c.lm; }
      for (const c of v.ins) if (c.on && c !== via) { c.lm = -dfdv(c.l, c); s -= c.lm; }
      return s;
    };
    for (let round = 0; round < 64; round++) {
      const blocks = [...new Set(V.map((v) => v.b))];
      let split = false;
      for (const b of blocks) {
        if (b.vs.length < 2) continue;
        dfdv(b.vs[0], null);
        let min = null;
        for (const v of b.vs) for (const c of v.outs) if (c.on && (!min || c.lm < min.lm)) min = c;
        if (!min || min.lm >= -1e-7 * Math.max(1, b.ws)) continue;
        min.on = false;
        const left = new Set([min.l]), stack = [min.l];
        while (stack.length) {
          const v = stack.pop();
          for (const c of v.outs) if (c.on && !left.has(c.r)) { left.add(c.r); stack.push(c.r); }
          for (const c of v.ins) if (c.on && !left.has(c.l)) { left.add(c.l); stack.push(c.l); }
        }
        make(b.vs.filter((v) => left.has(v)));
        make(b.vs.filter((v) => !left.has(v)));
        split = true;
      }
      if (!split) break;
      settle();
    }
    return V.map(pos);
  }
  /* A total order of the variables in which every constraint's left comes before its right (ties: desired position). */
  function topo(V) {
    const deg = new Map(V.map((v) => [v, v.ins.length])), ready = V.filter((v) => !v.ins.length), out = [];
    ready.sort((a, b) => a.d - b.d);
    while (ready.length) {
      const v = ready.shift();
      out.push(v);
      for (const c of v.outs) {
        const k = deg.get(c.r) - 1;
        deg.set(c.r, k);
        if (!k) {
          let i = ready.findIndex((u) => u.d > c.r.d);
          if (i < 0) i = ready.length;
          ready.splice(i, 0, c.r);
        }
      }
    }
    return out.length === V.length ? out : null;
  }

  /* Variables tied by equalities (p_b = p_a + off) solved as one: union-find with offsets, an equality refused when it
     would break a constraint between the two sets or close a cycle of constraints through some other set (vpsc needs
     none), then vpsc on the sets. Which set reaches which is kept as bitsets, updated as sets merge, so the cycle test
     is one AND. Returns positions. */
  function solveAxis(vars, cons, eqs) {
    const n = vars.length, root = vars.map((_, i) => i), off = new Float64Array(n), mem = vars.map((_, i) => [i]);
    const hasFixed = vars.map((v) => v.w >= FIXED_W), adj = vars.map(() => []), outs = vars.map(() => []), ins = vars.map(() => []);
    cons.forEach((c) => { outs[c.l].push(c.r); ins[c.r].push(c.l); });
    const words = (n + 31) >> 5, bit = (b, i) => (b[i >> 5] >>> (i & 31)) & 1;
    const rbuf = new Uint32Array(n * words), fbuf = new Uint32Array(n * words);
    const reach = vars.map((_, i) => rbuf.subarray(i * words, (i + 1) * words)), from = vars.map((_, i) => fbuf.subarray(i * words, (i + 1) * words));
    if (eqs.length) {
      /* the closure of the constraints, in topological order */
      const deg = ins.map((l) => l.length), order = [];
      for (let i = 0; i < n; i++) if (!deg[i]) order.push(i);
      for (let h = 0; h < order.length; h++) for (const r of outs[order[h]]) if (!--deg[r]) order.push(r);
      if (order.length < n) eqs = [];
      for (let h = order.length - 1; h >= 0; h--) { const v = order[h]; for (const r of outs[v]) { reach[v][r >> 5] |= 1 << (r & 31); for (let q = 0; q < words; q++) reach[v][q] |= reach[r][q]; } }
      for (let h = 0; h < order.length; h++) { const v = order[h]; for (const l of ins[v]) { from[v][l >> 5] |= 1 << (l & 31); for (let q = 0; q < words; q++) from[v][q] |= from[l][q]; } }
      /* a constraint some third variable already implies (l before c before r, each gap at least the first's length)
         is dropped: the merges and vpsc then see a few per variable instead of one per pair in a row. A merge it would
         have refused closes a cycle through c and is refused for that. */
      cons = cons.filter((c) => { const a = reach[c.l], b = from[c.r]; for (let q = 0; q < words; q++) if (a[q] & b[q]) return false; return true; });
    }
    cons.forEach((c) => { adj[c.l].push(c); adj[c.r].push(c); });
    const through = (a, b) => {
      for (let q = 0; q < words; q++) {
        let m = reach[a][q] & from[b][q];
        if (a >> 5 === q) m &= ~(1 << (a & 31));
        if (b >> 5 === q) m &= ~(1 << (b & 31));
        if (m) return true;
      }
      return false;
    };
    const live = vars.map((_, i) => i);
    for (const e of eqs) {
      const ra = root[e.a], rb = root[e.b];
      if (ra === rb || (hasFixed[ra] && hasFixed[rb])) continue;
      if (through(ra, rb) || through(rb, ra)) { counts.refused++; continue; }
      let keep = ra, gone = rb, shift = off[e.a] + e.off - off[e.b];
      if (mem[ra].length < mem[rb].length) { keep = rb; gone = ra; shift = off[e.b] - e.off - off[e.a]; }
      const G = mem[gone];
      for (const i of G) { off[i] += shift; root[i] = keep; }
      let bad = false;
      for (let a = 0; a < G.length && !bad; a++) for (const c of adj[G[a]]) if (root[c.l] === keep && root[c.r] === keep && off[c.r] - off[c.l] < c.g - 1e-6) { bad = true; break; }
      if (bad) { for (const i of G) { off[i] -= shift; root[i] = gone; } counts.refused++; continue; }
      counts.equalities++;
      for (const i of G) mem[keep].push(i);
      mem[gone] = [];
      live.splice(live.indexOf(gone), 1);
      hasFixed[keep] = hasFixed[keep] || hasFixed[gone];
      /* the merged set reaches what either reached; whatever reached either now reaches all of that */
      const R = reach[keep], F = from[keep], RG = reach[gone], FG = from[gone];
      for (let q = 0; q < words; q++) { R[q] |= RG[q]; F[q] |= FG[q]; }
      const kb = keep >> 5, km = 1 << (keep & 31), gb = gone >> 5, gm = 1 << (gone & 31);
      R[kb] &= ~km; R[gb] &= ~gm; F[kb] &= ~km; F[gb] &= ~gm;
      for (const y of live) {
        if (y === keep) continue;
        const ry = reach[y], fy = from[y];
        if (ry[gb] & gm) { ry[gb] &= ~gm; ry[kb] |= km; }
        if (fy[gb] & gm) { fy[gb] &= ~gm; fy[kb] |= km; }
        if (bit(F, y)) { for (let q = 0; q < words; q++) ry[q] |= R[q]; ry[kb] |= km; }
        if (bit(R, y)) { for (let q = 0; q < words; q++) fy[q] |= F[q]; fy[kb] |= km; }
      }
    }
    const sets = live, at = new Int32Array(n);
    sets.forEach((r, i) => { at[r] = i; });
    const sv = sets.map((r) => {
      let ws = 0, wd = 0;
      mem[r].forEach((i) => { ws += vars[i].w; wd += vars[i].w * (vars[i].d - off[i]); });
      return { d: wd / ws, w: ws };
    });
    const best = new Map();
    cons.forEach((c) => {
      const l = at[root[c.l]], r = at[root[c.r]];
      if (l === r) return;
      const g = c.g + off[c.l] - off[c.r], k = l * 1e6 + r;
      const b = best.get(k);
      if (!b) best.set(k, { l, r, g }); else if (b.g < g) b.g = g;
    });
    const p = vpsc(sv, [...best.values()]);
    if (!p && eqs.length) counts.cycles++;
    if (!p) return eqs.length ? solveAxis(vars, cons, []) : vars.map((v) => v.d);
    return vars.map((_, i) => p[at[root[i]]] + off[i]);
  }

  /* ---------- input ---------- */
  function prep(input, forSolve) {
    if (!input || typeof input !== 'object') throw new TypeError('layout: expected { windows, view, intent }');
    const { windows, view } = input, intent = input.intent || {};
    if (!Array.isArray(windows)) throw new TypeError('layout: windows must be an array');
    const vw = +(view && view.vw), vh = +(view && view.vh);
    if (!(vw > 0) || !(vh > 0)) throw new TypeError('layout: view.vw and view.vh (the view in px at zoom 1) are required');
    const zoom = fin(view.zoom, fin(view.z, 1)) || 1;
    const V = { x: fin(view.x, 0), y: fin(view.y, 0), w: fin(view.w, 100 / zoom), h: fin(view.h, 100 / zoom), zoom, vw, vh, rz: fin(view.dpr, 2) < 2 ? READ_ZOOM_1X : READ_ZOOM, top: fin(view.top, TOP) };
    const byId = new Map();
    const key = (v) => (v === undefined || v === null || v === '' ? null : String(v));
    const wins = windows.map((w, i) => {
      if (!w || w.id === undefined || w.id === null) throw new TypeError(`layout: window ${i} has no id`);
      const id = String(w.id);
      if (byId.has(id)) throw new TypeError(`layout: window ${id} is given twice`);
      for (const k of ['x', 'y', 'w', 'h']) if (!Number.isFinite(+w[k]) || w[k] === null) throw new TypeError(`layout: window ${id} has no number ${k}`);
      const kind = String(w.kind || w.type || 'other'), f = floorPx(kind), rel = w.rel || {};
      const o = {
        id, i, x: +w.x, y: +w.y, w: +w.w, h: +w.h, kind, pinned: !!w.pinned, placed: !!w.placed, group: key(w.group),
        live: w.live === undefined || w.live === null ? kind === 'term' || kind === 'team' : !!w.live,
        focus: !!w.focus, lastUsed: fin(w.lastUsed, 0), lastActive: Math.max(fin(w.lastActive, 0), fin(w.lastUsed, 0)),
        rel: { team: key(rel.team), talk: key(rel.talk), folder: key(rel.folder), from: key(rel.from) }, title: w.title ? String(w.title) : '',
        fw: fin(w.minW, 0) > 0 ? +w.minW : (f[0] / vw) * 100, fh: fin(w.minH, 0) > 0 ? +w.minH : (f[1] / vh) * 100,
      };
      byId.set(id, o);
      return o;
    });
    if (!forSolve) return { wins, V, byId };
    const style = intent.style === undefined || intent.style === null || intent.style === '' ? 'straighten' : String(intent.style);
    if (REMOVED.includes(style)) throw new Error(`layout: style ${style} was removed (SPACE.md Addendum C); styles: ${STYLES.join(', ')}`);
    if (!STYLES.includes(style)) throw new Error(`layout: no style ${style} (styles: ${STYLES.join(', ')})`);
    const need = (id, what) => {
      const w = byId.get(String(id));
      if (!w) throw new Error(`layout: intent.${what} names no window ${id}`);
      return w;
    };
    const list = (v, what) => (v === undefined || v === null ? [] : Array.isArray(v) ? v.map((id) => need(id, what)) : [need(v, what)]);
    const sets = (v, what) => (v === undefined || v === null ? [] : Array.isArray(v) ? (v.length && !Array.isArray(v[0]) ? [v] : v) : [[v]]).map((s) => list(s, what)).filter((s) => s.length);
    const put = intent.put || {};
    const I = {
      style,
      focus: intent.focus !== undefined && intent.focus !== null ? need(intent.focus, 'focus') : wins.find((w) => w.focus) || null,
      keep: list(intent.keep, 'keep'), big: list(intent.big, 'big'),
      align: sets(intent.align, 'align'), group: sets(intent.group, 'group'),
      put: ['left', 'right', 'top', 'bottom'].map((s) => [s, list(put[s], `put.${s}`)]).filter(([, l]) => l.length),
      show: list(intent.show, 'show'), pick: list(intent.pick, 'pick'),
      only: intent.only === undefined || intent.only === null ? null : new Set(list(intent.only, 'only')),
      near: intent.near !== undefined && intent.near !== null ? need(intent.near, 'near') : null,
      live: intent.live === 'open' || intent.live === 'close' ? intent.live : null,
      at: intent.at && Number.isFinite(+intent.at.x) && Number.isFinite(+intent.at.y) ? { x: +intent.at.x, y: +intent.at.y } : null,
      gap: null,
    };
    if (intent.live !== undefined && intent.live !== null && !I.live) throw new Error(`layout: intent.live is 'open' or 'close', not ${intent.live}`);
    if (style === 'close' || I.live === 'close') {
      const g = intent.gap;
      if (!g || ['x', 'y', 'w', 'h'].some((k) => !Number.isFinite(+g[k]))) throw new TypeError('layout: closing a gap needs intent.gap { x, y, w, h }');
      I.gap = { x: +g.x, y: +g.y, w: +g.w, h: +g.h };
    }
    let budget = Infinity;
    if (input.moveBudget !== undefined && input.moveBudget !== null) {
      budget = +input.moveBudget;
      if (!(budget >= 0)) throw new TypeError('layout: moveBudget must be a number of px, 0 or more');
    }
    return { wins, V, byId, I, budget };
  }

  /* ---------- regions ---------- */
  /* The part of the space a view shows, at a zoom (its own when none is given), inside nav's margins; keepIn: the
     view moved just enough that its margins start no further left or up than the space's own (SIDE, top), as nav's
     freeSpot never puts a window there. vx, vy: the view's own top left. */
  function regionOf(V, zoom, keepIn) {
    const z = zoom || V.zoom, k = 1 / z, s = V.zoom / z, w = V.w * s, h = V.h * s, cx = V.x + V.w / 2, cy = V.y + V.h / 2;
    let vx = cx - w / 2, vy = cy - h / 2;
    if (keepIn) { vx = Math.max(vx, SIDE - SIDE * k); vy = Math.max(vy, V.top - V.top * k); }
    return { vx, vy, z, vw: w, vh: h, x0: vx + SIDE * k, x1: vx + w - SIDE * k, y0: vy + V.top * k, y1: vy + h - (100 - bottomPct(V.vh)) * k, parkX: vx + w + GAP_X, label: (LABEL_PX / V.vh) * 100 * k };
  }
  /* The zoom for a style: the view's own unless it is further out than the readable zoom (then that), out from there
     just enough that need (a width and height in %, at zoom 1, below `labels` label strips, which are a constant
     height on screen) fits, never past the readable zoom. */
  function zoomFor(V, needW, needH, labels = 0) {
    const base = Math.max(V.zoom, V.rz), floor = Math.min(base, V.rz), strip = (labels * LABEL_PX * 100) / V.vh;
    const zw = needW > 0 ? (V.w * V.zoom - 2 * SIDE) / needW : Infinity, zh = needH > 0 ? (V.h * V.zoom - V.top - (100 - bottomPct(V.vh)) - strip) / needH : Infinity;
    return Math.max(floor, Math.min(base, zw, zh));
  }
  const inside = (r, R) => r.x >= R.x0 - EPS && r.y >= R.y0 - EPS && r.x + r.w <= R.x1 + EPS && r.y + r.h <= R.y1 + EPS;
  const seen = (r, V) => r.x < V.x + V.w && r.x + r.w > V.x && r.y < V.y + V.h && r.y + r.h > V.y;
  const fully = (r, V) => r.x >= V.x - EPS && r.y >= V.y - EPS && r.x + r.w <= V.x + V.w + EPS && r.y + r.h <= V.y + V.h + EPS;
  const wallsOf = (wins, V) => ({ x: Math.min(SIDE, ...wins.map((w) => w.x)), y: Math.min(V.top, ...wins.map((w) => w.y)) });

  /* ---------- straighten ---------- */
  /* level 2: everything; 1: no equal sizes; 0: floors and overlaps only (moveBudget steps down through them). */
  function straighten(P, level, fixedIn) {
    const { wins, V, I } = P, px = { x: V.vw / 100, y: V.vh / 100 };
    const R = regionOf(V, Math.max(V.zoom, V.rz));
    const fixed = new Set(fixedIn || wins.filter((w) => w.pinned));
    I.keep.forEach((w) => fixed.add(w));
    const big = new Set(I.big.filter((w) => !fixed.has(w)));
    const focus = I.focus && !fixed.has(I.focus) ? I.focus : null;
    const pageFloor = (w) => (w.kind === 'page' ? Math.max(w.fw, PAGE_SCREEN_PX / Math.max(V.zoom, V.rz) / px.x) : w.fw);
    const size = new Map(wins.map((w) => {
      if (fixed.has(w)) return [w, { w: w.w, h: w.h }];
      const fw = pageFloor(w);
      let tw = w.w >= fw * SLACK ? w.w : fw, th = w.h >= w.fh * SLACK ? w.h : w.fh;
      /* a slim vertical terminal is shortened to TALL x its width (rows do not re-wrap its text, columns would) */
      if (isAgent(w)) th = Math.max(w.fh, Math.min(th, (TALL * tw * px.x) / px.y));
      if (w === focus) { tw = Math.max(tw, w.fw * FOCUS_K); th = Math.max(th, w.fh * FOCUS_K); }
      if (big.has(w)) { tw = Math.max(tw, BIG_W * (R.x1 - R.x0)); th = Math.max(th, R.y1 - R.y0); }
      return [w, { w: tw, h: th }];
    }));
    /* weights: what the owner is looking at, used last, works in or asked to be big moves least */
    const used = wins.filter((w) => w.lastUsed > 0).sort(byRecent);
    const rank = new Map(used.map((w, k) => [w, 1 - k / Math.max(1, used.length)]));
    const weight = (w) => (1 + 3 * (rank.get(w) || 0)) * (seen(w, V) ? 2 : 1) * (w === focus ? 50 : big.has(w) ? 30 : 1);
    const taken = new Set(), units = [];
    const unit = (ms, fx) => {
      const u = { k: units.length, ms, single: ms.length === 1 && !ms[0].block, fixed: !!fx };
      units.push(u);
      return u;
    };
    const anchorOf = (list) => list.find((w) => fixed.has(w)) || (focus && list.includes(focus) ? focus : null)
      || [...list].filter((w) => w.lastUsed > 0).sort(byRecent)[0] || [...list].sort(reading)[0];
    /* list in rows (or columns) wrapping at limit; offsets from the block's top left */
    const flow = (list, across, limit, eqH) => {
      const out = [];
      let a = 0, b = 0, line = 0;
      const L = across ? (s) => s.w : (s) => s.h, T = across ? (s) => s.h : (s) => s.w, G = across ? GAP_X : GAP_Y, GT = across ? GAP_Y : GAP_X;
      list.forEach((w) => {
        const s = size.get(w);
        if (a > 0 && a + L(s) > limit + EPS) { b += line + GT; a = 0; line = 0; }
        out.push(across ? { w, dx: a, dy: b } : { w, dx: b, dy: a });
        a += L(s) + G;
        line = Math.max(line, T(s));
      });
      if (eqH) {
        const rows = new Map();
        out.forEach((o) => { const k = across ? o.dy : o.dx; if (!rows.has(k)) rows.set(k, []); rows.get(k).push(o); });
        rows.forEach((r) => {
          const free = r.filter((o) => !big.has(o.w) && !fixed.has(o.w));
          const m = Math.max(0, ...free.map((o) => T(size.get(o.w))));
          free.forEach((o) => { const s = size.get(o.w); if (across) s.h = m; else s.w = m; });
        });
      }
      return out;
    };
    const block = (offs, at, fx, wt) => {
      const ms = offs.map((o) => ({ w: o.w, dx: o.dx, dy: o.dy, block: true }));
      ms.forEach((m) => taken.add(m.w));
      const u = unit(ms, fx);
      u.x = at.x;
      u.y = at.y;
      u.wt = wt;
      return u;
    };
    const box = (list) => {
      if (!list.length) return { x: R.x0, y: R.y0, w: 0, h: 0 };
      const x = Math.min(...list.map((w) => w.x)), y = Math.min(...list.map((w) => w.y));
      return { x, y, w: Math.max(...list.map((w) => w.x + w.w)) - x, h: Math.max(...list.map((w) => w.y + w.h)) - y };
    };
    let showView = null;
    const show = I.show.filter((w) => !fixed.has(w));
    if (show.length && !show.every((w) => inside(w, regionOf(V)) && w.w >= size.get(w).w - EPS && w.h >= size.get(w).h - EPS)) {
      const area = show.reduce((s, w) => s + (size.get(w).w + GAP_X) * (size.get(w).h + GAP_Y), 0);
      let z = Math.max(V.zoom, V.rz), r = null, offs = null;
      for (;;) {
        r = regionOf(V, z);
        const W = r.x1 - r.x0, H = r.y1 - r.y0;
        if (W * H >= area) {
          offs = flow([...show].sort(reading), true, W, false);
          if (Math.max(...offs.map((o) => o.dy + size.get(o.w).h)) <= H + EPS) break;
        }
        if (z <= Math.min(V.zoom, V.rz) + 1e-9) break;
        z = Math.max(Math.min(V.zoom, V.rz), z / 1.1);
      }
      const W = r.x1 - r.x0, H = r.y1 - r.y0;
      show.forEach((w) => { const s = size.get(w); s.w = Math.max(w.fw, Math.min(s.w, W)); s.h = Math.max(w.fh, Math.min(s.h, H)); });
      offs = flow([...show].sort(reading), true, W, false);
      const bw = Math.max(...offs.map((o) => o.dx + size.get(o.w).w));
      block(offs, { x: r.x0 + Math.max(0, (W - bw) / 2), y: r.y0 }, false, 40 * show.length);
      if (Math.abs(r.z - V.zoom) > 1e-6 || Math.abs(r.vx - V.x) > EPS || Math.abs(r.vy - V.y) > EPS) showView = { x: r.vx, y: r.vy, zoom: r.z };
    }
    I.put.forEach(([side, ids]) => {
      const list = ids.filter((w) => !taken.has(w) && !fixed.has(w)).sort(reading);
      if (!list.length) return;
      const others = wins.filter((w) => !list.includes(w)), bx = box(others.length ? others : list), across = side === 'top' || side === 'bottom';
      const offs = flow(list, across, across ? Math.max(bx.w, R.x1 - R.x0) : Math.max(bx.h, R.y1 - R.y0), true);
      const bw = Math.max(...offs.map((o) => o.dx + size.get(o.w).w)), bh = Math.max(...offs.map((o) => o.dy + size.get(o.w).h));
      const at = side === 'right' ? { x: bx.x + bx.w + GAP_X, y: bx.y } : side === 'left' ? { x: bx.x - GAP_X - bw, y: bx.y }
        : side === 'bottom' ? { x: bx.x, y: bx.y + bx.h + GAP_Y } : { x: bx.x, y: bx.y - GAP_Y - bh };
      block(offs, at, false, 5 * list.length).side = side;
    });
    const anchored = (list, offs, fx) => {
      const a = anchorOf(list), o = offs.find((m) => m.w === a);
      block(offs, { x: a.x - o.dx, y: a.y - o.dy }, fx, 10 * list.length);
    };
    const members = (set) => {
      const list = set.filter((w) => !taken.has(w));
      const a = list.find((w) => fixed.has(w)) || null, free = list.filter((w) => !fixed.has(w));
      return a ? [a, ...free] : free;
    };
    I.group.forEach((set) => {
      const list = members(set);
      if (list.length < 2) return;
      const area = list.reduce((s, w) => s + size.get(w).w * px.x * size.get(w).h * px.y, 0);
      const limit = Math.min(R.x1 - R.x0, Math.max(...list.map((w) => size.get(w).w), (Math.sqrt(area) * 1.3) / px.x));
      anchored(list, flow([...list].sort(reading), true, limit, false), fixed.has(list[0]));
    });
    I.align.forEach((set) => {
      const list = members(set);
      if (list.length < 2) return;
      const cx = list.map((w) => (w.x + w.w / 2) * px.x), cy = list.map((w) => (w.y + w.h / 2) * px.y);
      const across = Math.max(...cx) - Math.min(...cx) >= Math.max(...cy) - Math.min(...cy);
      const kinds = new Map();
      list.filter((w) => !fixed.has(w) && !big.has(w)).forEach((w) => { if (!kinds.has(w.kind)) kinds.set(w.kind, []); kinds.get(w.kind).push(w); });
      kinds.forEach((l) => {
        const m = Math.max(...l.map((w) => (across ? size.get(w).w : size.get(w).h)));
        l.forEach((w) => { if (across) size.get(w).w = m; else size.get(w).h = m; });
      });
      const sorted = [...list].sort((p, q) => (across ? p.x - q.x : p.y - q.y));
      anchored(list, flow(sorted, across, across ? R.x1 - R.x0 : R.y1 - R.y0, true), fixed.has(list[0]));
    });
    /* sizes the owner made nearly equal become equal */
    const singles = wins.filter((w) => !taken.has(w));
    if (level >= 2) {
      const free = singles.filter((w) => !fixed.has(w) && !big.has(w) && w !== focus);
      for (const k of ['w', 'h']) {
        const list = free.map((w) => ({ w, v: size.get(w)[k], f: k === 'w' ? w.fw : w.fh })).sort((a, b) => a.v - b.v);
        for (let i = 0; i < list.length;) {
          let j = i + 1;
          while (j < list.length && list[j].v <= list[i].v * (1 + SIZE_K) && list[j].v - list[j - 1].v <= (list[j - 1].v * SIZE_K) / 2) j++;
          if (j - i > 1) {
            const c = list.slice(i, j), vs = c.map((e) => e.v), mid = vs[Math.floor((vs.length - 1) / 2)] / 2 + vs[Math.ceil((vs.length - 1) / 2)] / 2;
            let m = Math.max(mid, ...c.map((e) => (e.f * SLACK <= e.v ? Math.min(e.f * SLACK, mid) : e.f)));
            /* a live terminal that would keep its own size (A1.8) is what the rest line up with, so they meet in one
               step instead of creeping halfway toward it on every pass */
            const unit = k === 'w' ? px.x : px.y, step = k === 'w' ? LIVE_W_PX : LIVE_H_PX;
            const held = c.filter((e) => e.w.live && isAgent(e.w) && e.v >= e.f * SLACK && Math.abs(e.v - m) * unit < step).sort((a, b) => Math.abs(a.v - m) - Math.abs(b.v - m) || a.w.i - b.w.i)[0];
            if (held) m = held.v;
            /* nothing automatic widens a terminal past its cap (132 columns) */
            c.forEach((e) => { size.get(e.w)[k] = k === 'w' && isAgent(e.w) && e.v <= capOf(e.w, px) ? Math.min(m, capOf(e.w, px)) : m; });
          }
          i = j;
        }
      }
    }
    singles.forEach((w) => { if (!fixed.has(w)) size.set(w, steady(w, size.get(w), px)); });
    singles.forEach((w) => { const u = unit([{ w, dx: 0, dy: 0 }], fixed.has(w)); u.x = w.x; u.y = w.y; });
    finishUnits(units, size, fixed, weight);
    const walls = wallsOf(wins, V);
    const decided = new Map();
    axisPass(units, 'x', level >= 1, decided, walls, px, orderOf(units, 'x'));
    axisPass(units, 'y', level >= 1, decided, walls, px, orderOf(units, 'y'));
    const out = unitsOut(units, size, fixed);
    resolve(wins, out, fixed, walls, R, weight, px);
    return { out, showView, R, walls, fixed };
  }
  /* A1.7, the owner's mental map: every window that stood wholly left of (above) another still does. Only the nearest
     such pairs are needed (a left of c left of b keeps a left of b): a is kept left of b when nothing that is left of b
     starts at or past a's right edge. Pairs taken from where the windows stand now, before sizes change (planned: from
     where a style put them, so settling them around pinned windows keeps the style's own order). */
  function orderOf(units, axis, planned) {
    const X = axis === 'x', list = units.filter((u) => u.single), n = list.length, out = [];
    const at = (u) => (planned ? u : u.ms[0].w);
    const lo = list.map((u) => (X ? at(u).x : at(u).y)), hi = list.map((u, i) => lo[i] + (X ? at(u).w : at(u).h));
    /* by right edge: those wholly before b are a prefix; the latest start among them, a running maximum */
    const byHi = list.map((u, i) => i).sort((a, b) => hi[a] - hi[b] || a - b), most = new Float64Array(n);
    byHi.forEach((i, k) => { most[k] = Math.max(k ? most[k - 1] : -Infinity, lo[i]); });
    for (let j = 0; j < n; j++) {
      let lo0 = 0, hi0 = n;
      while (lo0 < hi0) { const m = (lo0 + hi0) >> 1; if (hi[byHi[m]] <= lo[j] + EPS) lo0 = m + 1; else hi0 = m; }
      if (!lo0) continue;
      /* among those, the latest start (b itself never is one: its right edge is past its left) */
      let last = -Infinity;
      for (let k = 0; k < lo0; k++) { const i = byHi[k]; if (!(list[i].fixed && list[j].fixed) && lo[i] > last) last = lo[i]; }
      for (let k = lo0 - 1; k >= 0 && hi[byHi[k]] > last + EPS; k--) { const i = byHi[k]; if (!(list[i].fixed && list[j].fixed)) out.push([list[i].k, list[j].k]); }
    }
    return out;
  }
  function finishUnits(units, size, fixed, weight) {
    units.forEach((u) => {
      u.w = Math.max(...u.ms.map((m) => m.dx + size.get(m.w).w));
      u.h = Math.max(...u.ms.map((m) => m.dy + size.get(m.w).h));
      if (u.wt === undefined) u.wt = u.ms.reduce((s, m) => s + weight(m.w), 0);
      if (u.fixed) {
        const f = u.ms.find((m) => fixed.has(m.w));
        u.x = f.w.x - f.dx;
        u.y = f.w.y - f.dy;
      }
    });
  }
  function unitsOut(units, size, fixed) {
    const out = new Map();
    units.forEach((u) => u.ms.forEach((m) => out.set(m.w, { x: u.x + m.dx, y: u.y + m.dy, w: size.get(m.w).w, h: size.get(m.w).h })));
    fixed.forEach((w) => out.set(w, { x: w.x, y: w.y, w: w.w, h: w.h }));
    return out;
  }

  /* One axis. Constraints: every pair that would touch along the other axis keeps the gap along this one (a pair that
     overlaps both ways is parted along whichever needs less, decided in the x pass); every unit right of (below) the
     space's start, or with least, of where it is now. Equalities when snap is on (edges lined up, the standard gap between neighbours in a row or
     column): lined-up edges before gaps, the closest to true first, each kept only if it breaks no constraint and
     closes no cycle. */
  function axisPass(units, axis, snap, decided, walls, px, order, least) {
    const X = axis === 'x';
    const p = (u) => (X ? u.x : u.y), len = (u) => (X ? u.w : u.h), q = (u) => (X ? u.y : u.x), qlen = (u) => (X ? u.h : u.w);
    const G = X ? GAP_X : GAP_Y, GQ = X ? GAP_Y : GAP_X, k = X ? px.x : px.y, kq = X ? px.y : px.x;
    const cons = [], pair = new Set(), n = units.length;
    const Q = Float64Array.from(units, q), QE = Float64Array.from(units, (u) => q(u) + qlen(u));
    /* swept in order along the other axis: a pair stops touching there once the next one starts past the first's end */
    const byQ = units.map((u, i) => i).sort((i, j) => Q[i] - Q[j] || i - j);
    for (let ii = 0; ii < n; ii++) {
      const lim = QE[byQ[ii]] + GQ - EPS;
      for (let jj = ii + 1; jj < n && Q[byQ[jj]] < lim; jj++) {
        const i = Math.min(byQ[ii], byQ[jj]), j = Math.max(byQ[ii], byQ[jj]), a = units[i], b = units[j];
        if (a.fixed && b.fixed) continue;
        const sab = p(a) + len(a) + G - p(b), sba = p(b) + len(b) + G - p(a), clash = sab > EPS && sba > EPS;
        if (clash && X) {
          const key = i * 1e6 + j;
          let d = decided.get(key);
          if (!d) {
            const nx = Math.min(sab, sba) * k, ny = Math.min(q(a) + qlen(a) + GQ - q(b), q(b) + qlen(b) + GQ - q(a)) * kq;
            const side = a.side || b.side;
            d = side ? (side === 'left' || side === 'right' ? 'x' : 'y') : nx <= ny ? 'x' : 'y';
            decided.set(key, d);
          }
          if (d !== 'x') continue;
        }
        let l = sab <= sba ? a : b;
        const side = a.side || b.side;
        if (side && !(a.side && b.side)) {
          const s = a.side ? a : b, o = a.side ? b : a;
          if ((X && side === 'left') || (!X && side === 'top')) l = s;
          else if ((X && side === 'right') || (!X && side === 'bottom')) l = o;
        }
        const r = l === a ? b : a;
        cons.push({ l: l.k, r: r.k, g: len(l) + G });
        pair.add(Math.min(l.k, r.k) * 1e6 + Math.max(l.k, r.k));
      }
    }
    (order || []).forEach(([l, r]) => cons.push({ l, r, g: len(units[l]) }));
    const vars = units.map((u) => ({ d: p(u), w: u.fixed ? FIXED_W : u.wt }));
    const wall = vars.length;
    vars.push({ d: X ? walls.x : walls.y, w: WALL_W });
    const w0 = X ? walls.x : walls.y;
    units.forEach((u) => { if (!u.fixed) cons.push({ l: wall, r: u.k, g: least ? Math.max(0, p(u) - w0) : 0 }); });
    const eqs = [];
    if (snap) {
      const singles = units.filter((u) => u.single).sort((a, b) => p(a) - p(b) || a.k - b.k), m = singles.length;
      const tol = (a, b) => Math.min(SNAP_MAX_PX, Math.max(SNAP_MIN_PX, SNAP_K * Math.min(len(a), len(b)) * k)) / k;
      const linked = (a, b) => pair.has(Math.min(a.k, b.k) * 1e6 + Math.max(a.k, b.k));
      for (let i = 0; i < m; i++) {
        const a = singles[i];
        /* lined up: a leading edge within tol, the two one past the other along the other axis and near */
        for (let j = i + 1; j < m && p(singles[j]) - p(a) <= SNAP_MAX_PX / k; j++) {
          const b = singles[j];
          if (linked(a, b) || p(b) - p(a) > tol(a, b)) continue;
          const apart = Math.max(q(b) - q(a) - qlen(a), q(a) - q(b) - qlen(b));
          const overlap = Math.min(p(a) + len(a), p(b) + len(b)) - Math.max(p(a), p(b));
          if (apart <= Math.max(qlen(a), qlen(b)) && overlap > 0) eqs.push({ a: Math.min(a.k, b.k), b: Math.max(a.k, b.k), off: 0, err: (p(b) - p(a)) * k, line: true });
        }
        /* its nearest neighbour after it along this axis sharing at least half of the smaller one's extent */
        let next = null, from0 = 0, to0 = m;
        while (from0 < to0) { const mid = (from0 + to0) >> 1; if (p(singles[mid]) < p(a) + len(a) / 2) from0 = mid + 1; else to0 = mid; }
        for (let j = from0; j < m && !next; j++) {
          const b = singles[j];
          if (b === a) continue;
          const share = Math.min(q(a) + qlen(a), q(b) + qlen(b)) - Math.max(q(a), q(b));
          if (share >= 0.5 * Math.min(qlen(a), qlen(b))) next = b;
        }
        if (!next) continue;
        /* the gap to it: under CLOSE_PX the standard gap, else a separation between clusters, exactly 2G (one already
           at 2G stays 2G, so straightening twice moves nothing) */
        const gap = (p(next) - p(a) - len(a)) * k, sep = gap >= CLOSE_PX || Math.abs(gap - 2 * G * k) <= 2;
        if (linked(a, next)) eqs.push({ a: a.k, b: next.k, off: len(a) + (sep ? 2 * G : G), err: Math.abs(gap - (sep ? 2 : 1) * G * k) });
      }
      /* rows and columns first (the grid the eye reads), then equal gaps; each the closest to true first */
      eqs.sort((e, f) => !!f.line - !!e.line || e.err - f.err || e.a - f.a || e.b - f.b);
    }
    const out = solveAxis(vars, cons, eqs);
    units.forEach((u, i) => { if (u.fixed) return; if (X) u.x = out[i]; else u.y = out[i]; });
  }

  /* What still overlaps (a window boxed in by pinned ones) moves to the nearest free spot. */
  function resolve(wins, out, fixed, walls, R, weight, px) {
    const list = [...wins].sort((a, b) => weight(b) - weight(a));
    for (let round = 0; round < 3; round++) {
      let moved = false;
      for (const w of list) {
        if (fixed.has(w)) continue;
        const r = out.get(w);
        if (!wins.some((o) => o !== w && hit(r, out.get(o)))) continue;
        out.set(w, freeSlot(r, wins.filter((o) => o !== w).map((o) => out.get(o)), [r], walls, R, px));
        moved = true;
      }
      if (!moved) break;
    }
  }

  /* The best free spot for a window of r's size: against the edges of the windows near the anchors (lined up with one
     where it can be), in the region when it can be, nearest the anchors; with none, past the space's end at its top. */
  function freeSlot(r, others, anchors, walls, R, px) {
    const w = r.w, h = r.h, k = px || { x: 1, y: 1 };
    const ax = anchors.length ? anchors : [r];
    const RW = R.x1 - R.x0, RH = R.y1 - R.y0;
    const reach = (o) => ax.some((a) => o.x < a.x + a.w + 2 * RW && o.x + o.w > a.x - 2 * RW && o.y < a.y + a.h + 2 * RH && o.y + o.h > a.y - 2 * RH);
    const pool = others.filter(reach);
    const xs = new Set([R.x0, walls.x]), ys = new Set([R.y0, walls.y]);
    ax.forEach((a) => { xs.add(a.x); ys.add(a.y); });
    [...pool, ...ax].forEach((o) => {
      [o.x, o.x + o.w + GAP_X, o.x + o.w - w, o.x - GAP_X - w].forEach((v) => xs.add(v));
      [o.y, o.y + o.h + GAP_Y, o.y + o.h - h, o.y - GAP_Y - h].forEach((v) => ys.add(v));
    });
    const diag = Math.hypot(RW * k.x, RH * k.y);
    let best = null;
    for (const x of xs) {
      if (x < walls.x - EPS) continue;
      for (const y of ys) {
        if (y < walls.y - EPS) continue;
        const c = { x, y, w, h };
        if (pool.some((o) => hit(c, o, GAP_X, GAP_Y))) continue;
        let cost = Infinity, lined = false;
        ax.forEach((a) => {
          cost = Math.min(cost, Math.hypot((x - a.x) * k.x, (y - a.y) * k.y));
          if (Math.abs(x - a.x) < EPS || Math.abs(y - a.y) < EPS || Math.abs(x + w - a.x - a.w) < EPS || Math.abs(y + h - a.y - a.h) < EPS) lined = true;
        });
        if (!(x >= R.x0 - EPS && y >= R.y0 - EPS && x + w <= R.x1 + EPS && y + h <= R.y1 + EPS)) cost += diag;
        if (lined) cost -= 1;
        cost += (y * k.y + x * k.x) * 1e-6;
        if (best && cost >= best.cost) continue;
        if (others.length !== pool.length && others.some((o) => hit(c, o, GAP_X, GAP_Y))) continue;
        best = { cost, x, y };
      }
    }
    if (best) return { x: best.x, y: best.y, w, h };
    return { x: Math.max(walls.x, ...others.map((o) => o.x + o.w + GAP_X)), y: walls.y, w, h };
  }

  /* ---------- place: where windows not pinned or placed go, nothing else moving (PRINCIPLES A4) ---------- */
  /* slotOf (live mode): each window's slot in the space's style; it goes there, or to the free spot nearest it. Else
     the first rule that applies: intent.at, a point the owner gave, is a corner of the window (the one that keeps it in
     view), the window as large as the free room there holds between its floor and its own size, else on top at its own
     size; intent.near (a source window), else the most recent window of its group, else the focus window when at least
     half of it is in view: beside that source at its size (grown to the window's floor) on the first side with room,
     right, below, left, above, else the free spot nearest its right side; else the free spot nearest the middle of the
     view at its own size, past the view when none in it fits (the view then pans just enough). */
  function place(P, slotOf) {
    const { wins, V, I } = P, px = { x: V.vw / 100, y: V.vh / 100 }, R = regionOf(V);
    const out = new Map(wins.map((w) => [w, { x: w.x, y: w.y, w: w.w, h: w.h }]));
    const fixed = new Set(wins.filter((w) => w.pinned || w.placed || I.keep.includes(w)));
    const free = wins.filter((w) => !fixed.has(w)).sort((a, b) => byRecent(a, b));
    const done = new Set(fixed), walls = wallsOf(wins, V);
    const halfIn = (r) => {
      const ix = Math.min(r.x + r.w, V.x + V.w) - Math.max(r.x, V.x), iy = Math.min(r.y + r.h, V.y + V.h) - Math.max(r.y, V.y);
      return ix > 0 && iy > 0 && ix * iy >= 0.5 * r.w * r.h;
    };
    let pan = null;
    free.forEach((w) => {
      const own = { w: Math.max(w.w, w.fw), h: Math.max(w.h, w.fh) }, others = [...done].map((o) => out.get(o));
      const clear = (r) => r.x >= walls.x - EPS && r.y >= walls.y - EPS && !others.some((o) => hit(r, o, GAP_X, GAP_Y));
      const slot = slotOf && slotOf.get(w);
      let r;
      if (slot) r = freeSlot({ ...slot }, others, [slot], walls, R, px);
      else if (I.at) {
        const sx = Math.round((I.at.x * px.x) / 8) * 8 / px.x, sy = Math.round((I.at.y * px.y) / 8) * 8 / px.y;
        const left = sx > V.x + V.w / 2, up = sy > V.y + V.h / 2;
        const at = (s) => ({ x: left ? sx - s.w : sx, y: up ? sy - s.h : sy, w: s.w, h: s.h });
        r = at(own);
        for (let t = 1; t >= -1e-9; t -= 0.05) {
          const c = at({ w: w.fw + t * (own.w - w.fw), h: w.fh + t * (own.h - w.fh) });
          if (clear(c)) { r = c; break; }
        }
      } else {
        const kin = w.group ? [...done].filter((o) => o.group === w.group).sort(byRecent)[0] : null;
        const src = (I.near && I.near !== w && done.has(I.near) && I.near) || kin || (I.focus && I.focus !== w && done.has(I.focus) && halfIn(out.get(I.focus)) && I.focus) || null;
        if (src) {
          const s = out.get(src), size = { w: Math.max(s.w, w.fw), h: Math.max(s.h, w.fh) };
          const sides = [{ x: s.x + s.w + GAP_X, y: s.y }, { x: s.x, y: s.y + s.h + GAP_Y }, { x: s.x - GAP_X - size.w, y: s.y }, { x: s.x, y: s.y - GAP_Y - size.h }].map((c) => ({ ...c, ...size }));
          r = sides.find(clear) || freeSlot(sides[0], others, [sides[0]], walls, { ...R, x0: -Infinity, y0: -Infinity, x1: Infinity, y1: Infinity }, px);
        } else {
          const mid = { x: V.x + V.w / 2 - own.w / 2, y: V.y + V.h / 2 - own.h / 2, ...own };
          r = freeSlot(mid, others, [mid], walls, R, px);
          if (!inside(r, R)) {
            const dx = r.x + r.w > R.x1 ? r.x + r.w - R.x1 : r.x < R.x0 ? r.x - R.x0 : 0, dy = r.y + r.h > R.y1 ? r.y + r.h - R.y1 : r.y < R.y0 ? r.y - R.y0 : 0;
            pan = { x: V.x + dx, y: V.y + dy, zoom: V.zoom };
          }
        }
      }
      out.set(w, r);
      done.add(w);
    });
    return { out, view: pan };
  }

  /* ---------- close: what is beside a closed window's gap slides into it ---------- */
  const still = (w, I) => w.pinned || w.placed || I.keep.includes(w);
  function close(P, axes) {
    const { wins, V, I } = P, px = { x: V.vw / 100, y: V.vh / 100 }, g = I.gap;
    const out = new Map(wins.map((w) => [w, { x: w.x, y: w.y, w: w.w, h: w.h }]));
    for (const X of axes.map((a) => a === 'x')) {
      const p = (r) => (X ? r.x : r.y), len = (r) => (X ? r.w : r.h), q = (r) => (X ? r.y : r.x), qlen = (r) => (X ? r.h : r.w);
      const G = X ? GAP_X : GAP_Y, GQ = X ? GAP_Y : GAP_X, k = X ? px.x : px.y;
      const shares = (r) => Math.min(q(r) + qlen(r), q(g) + qlen(g)) - Math.max(q(r), q(g)) >= 0.5 * Math.min(qlen(r), qlen(g));
      const after = wins.filter((w) => shares(w) && p(w) >= p(g) + len(g) - EPS).sort((a, b) => p(a) - p(b));
      const chain = [];
      let edge = p(g) + len(g);
      for (const w of after) {
        if (still(w, I) || (p(w) - edge) * k >= CLOSE_PX) break;
        chain.push(w);
        edge = p(w) + len(w);
      }
      if (!chain.length) continue;
      let s = p(chain[0]) - p(g);
      const moving = new Set(chain);
      chain.forEach((m) => wins.forEach((o) => {
        if (moving.has(o) || !(q(m) < q(o) + qlen(o) + GQ - EPS && q(o) < q(m) + qlen(m) + GQ - EPS)) return;
        if (p(o) + len(o) <= p(m) + EPS) s = Math.min(s, p(m) - p(o) - len(o) - G);
      }));
      if (s * k < 1) continue;
      chain.forEach((w) => { const r = out.get(w); out.set(w, X ? { ...r, x: r.x - s } : { ...r, y: r.y - s }); });
      return { out, how: X ? 'row' : 'column' };
    }
    return { out, how: null };
  }
  /* Monitor's way: the cells after the gap, in reading order on its lattice, each move back one cell. */
  function reflow(P) {
    const { wins, I } = P, g = I.gap;
    const out = new Map(wins.map((w) => [w, { x: w.x, y: w.y, w: w.w, h: w.h }]));
    const sx = g.w + GAP_X, sy = g.h + GAP_Y, on = (v, s) => Math.abs(v - Math.round(v / s) * s) < 0.02 * s;
    const lattice = wins.filter((w) => Math.abs(w.w - g.w) < 0.3 && Math.abs(w.h - g.h) < 0.3 && on(w.x - g.x, sx) && on(w.y - g.y, sy));
    const after = lattice.filter((w) => w.y > g.y + EPS || (Math.abs(w.y - g.y) <= EPS && w.x > g.x + EPS)).sort((a, b) => (Math.abs(a.y - b.y) > EPS ? a.y - b.y : a.x - b.x));
    const slots = [{ x: g.x, y: g.y }];
    let n = 0;
    for (const w of after) {
      if (still(w, I)) break;
      const s = slots[n++];
      out.set(w, { ...out.get(w), x: s.x, y: s.y });
      slots.push({ x: w.x, y: w.y });
    }
    return { out, how: n ? 'cells' : null };
  }
  /* Side by side's way (and any set laid out as one box, A5.3): the rest of the set (intent.pick) grows to fill the
     set's box, keeping its outer edges, split the way the set stands (side by side, else one above the other). */
  function regrow(P) {
    const { wins, I } = P, g = I.gap;
    const out = new Map(wins.map((w) => [w, { x: w.x, y: w.y, w: w.w, h: w.h }]));
    const set = I.pick.filter((w) => !still(w, I));
    if (!set.length) return close(P, ['x', 'y']);
    const all = [...set, g], x0 = Math.min(...all.map((r) => r.x)), y0 = Math.min(...all.map((r) => r.y));
    const x1 = Math.max(...all.map((r) => r.x + r.w)), y1 = Math.max(...all.map((r) => r.y + r.h));
    const across = new Set(all.map((r) => Math.round(r.x * 10))).size >= new Set(all.map((r) => Math.round(r.y * 10))).size;
    const order = [...set].sort((a, b) => (across ? a.x - b.x : a.y - b.y) || a.i - b.i), n = order.length;
    const each = across ? (x1 - x0 - (n - 1) * GAP_X) / n : (y1 - y0 - (n - 1) * GAP_Y) / n;
    order.forEach((w, i) => out.set(w, across ? { x: x0 + i * (each + GAP_X), y: y0, w: each, h: y1 - y0 } : { x: x0, y: y0 + i * (each + GAP_Y), w: x1 - x0, h: each }));
    return { out, how: 'box' };
  }

  /* ---------- the one-click styles ---------- */
  /* Windows in columns from x, top to bottom between R.y0 and R.y1 (at their floor unless sizeOf says), the next column
     after; each skips what it would land on. Returns where the next column would start. */
  function stack(list, x, R, obstacles, out, sizeOf) {
    let y = R.y0, colW = 0;
    for (const w of list) {
      const s = (sizeOf || floorOfW)(w);
      for (let guard = 0; guard < 10000; guard++) {
        if (y > R.y0 + EPS && y + s.h > R.y1 + EPS) { x += Math.max(colW, s.w) + GAP_X; y = R.y0; colW = 0; }
        const r = { x, y, w: s.w, h: s.h }, o = obstacles.find((q) => hit(r, q, GAP_X, GAP_Y));
        if (!o) { out.set(w, { ...r, shared: true }); y += s.h + GAP_Y; colW = Math.max(colW, s.w); break; }
        y = o.y + o.h + GAP_Y;
        if (y + s.h > R.y1 + EPS) { x += Math.max(colW, s.w) + GAP_X; y = R.y0; colW = 0; }
      }
    }
    return x + colW + (colW ? GAP_X : 0);
  }
  /* n cells of cw x ch in rows of cols from x0, y0, skipping cells on what is in the way. */
  function cells(n, x0, y0, cw, ch, cols, obstacles) {
    const out = [];
    for (let k = 0; out.length < n && k < n + 10000; k++) {
      const s = { x: x0 + (k % cols) * (cw + GAP_X), y: y0 + Math.floor(k / cols) * (ch + GAP_Y), w: cw, h: ch };
      if (!obstacles.some((o) => hit(s, o, GAP_X, GAP_Y))) out.push(s);
    }
    return out;
  }
  const down = (v) => Math.floor(v + 1e-6);
  /* how close a relative is to the focus window (A3.1): conversation family, agent team, pages it opened or the
     owner's own group, same folder */
  const strength = (f, w) => (f.rel.talk && w.rel.talk === f.rel.talk ? 5 : 0) || (f.rel.team && w.rel.team === f.rel.team ? 4 : 0)
    || (w.rel.from === f.id || f.rel.from === w.id ? 3 : 0) || (f.group && w.group === f.group ? 3 : 0) || (f.rel.folder && w.rel.folder === f.rel.folder ? 1 : 0);
  const groupKey = (w) => w.group || w.rel.team || w.rel.talk || w.rel.folder || null;
  /* a label's words: a folder's last part, a conversation id's title (its most recent window's), else the key */
  const labelText = (key, list) => (!key ? 'other' : /[\\/]/.test(key) ? key.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || key
    : /^[0-9a-f-]{16,}$/i.test(key) ? ([...list].sort(byRecent).find((w) => w.title) || {}).title || key : key);

  /* Equal cells for list (ARRANGE-DESIGN 5.2): live ones by activity, then asleep ones; as many across as fit at the
     floor, stretched to the usable width up to CELL_MAX (one window: up to its cap) and centred when capped; as many
     floor rows as fit, stretched to the usable height; rows going on below. The asleep ones start a new row after a
     2G seam only where the live ones end a row exactly, else they go on in that row. */
  function grid(C, list, R) {
    const live = list.filter((w) => w.live), asleep = list.filter((w) => !w.live), rects = new Map();
    [live, asleep].forEach((l) => l.sort(C.live ? C.liveOrder : byActive));
    const n = list.length;
    if (!n) return { rects, right: R.x0 };
    const cw0 = Math.max(...list.map((w) => w.fw)), ch0 = Math.max(...list.map((w) => w.fh)), W = R.x1 - R.x0, H = R.y1 - R.y0;
    const cols = Math.min(n, Math.max(1, down((W + GAP_X) / (cw0 + GAP_X))));
    const cap = n === 1 ? C.cap(list[0]) : Math.min(CELL_MAX * cw0, ...list.map((w) => C.cap(w, true)));
    const cw = Math.min(cap, Math.max(cw0, (W - (cols - 1) * GAP_X) / cols));
    const seam = live.length && asleep.length && live.length % cols === 0;
    const order = [...live, ...asleep], total = Math.ceil(live.length / cols) + (seam ? Math.ceil(asleep.length / cols) : Math.ceil((n - live.length) / cols + (live.length % cols) / cols) - 0);
    const rowsAll = seam ? Math.ceil(live.length / cols) + Math.ceil(asleep.length / cols) : Math.ceil(n / cols);
    const rows = Math.min(Math.max(1, down((H + GAP_Y) / (ch0 + GAP_Y))), rowsAll || total);
    const ch = C.tall(list[0], cw, Math.max(ch0, (H - (rows - 1) * GAP_Y) / rows));
    const gw = cols * cw + (cols - 1) * GAP_X, x0 = R.x0 + Math.max(0, (W - gw) / 2);
    const put = (l) => (s, i) => rects.set(l[i], { ...s, shared: n > 1 });
    if (seam) {
      cells(live.length, x0, R.y0, cw, ch, cols, C.obstacles).forEach(put(live));
      const y2 = R.y0 + (live.length / cols) * (ch + GAP_Y) + GAP_Y;
      cells(asleep.length, x0, y2, cw, ch, cols, C.obstacles).forEach(put(asleep));
    } else cells(n, x0, R.y0, cw, ch, cols, C.obstacles).forEach(put(order));
    return { rects, right: x0 + gw };
  }
  /* The height that holds k rows of h with gaps (the need of "two rows when there are enough", A1.10). */
  const rowsNeed = (k, h) => k * h + (k - 1) * GAP_Y;

  /* C: { P, V, px, free, obstacles, live, ... }: plans each free window's rect; returns { rects, R, labels, why }. */
  const PLAN = {
    focus(C) {
      const { P, free, px } = C, { I } = P;
      const F = (I.focus && free.includes(I.focus) && I.focus) || [...free].sort(byRecent)[0];
      const rels = free.filter((w) => w !== F && strength(F, w)).sort(C.live ? C.liveOrder : (a, b) => strength(F, b) - strength(F, a) || byRecent(a, b));
      const colW = rels.length ? Math.max(...rels.map((w) => w.fw)) : 0, colH = rels.length ? Math.max(...rels.map((w) => w.fh)) : 0;
      const R = C.region(rels.length ? F.fw + GAP_X + colW : F.fw / FOCUS_W, Math.max(F.fh, colH));
      const W = R.x1 - R.x0, H = R.y1 - R.y0, rects = new Map(), cap = C.cap(F), least = Math.max(F.fw, FOCUS_MIN * W);
      const want = Math.min(cap, Math.max(F.fw, F.kind === 'page' ? Math.min(W, Math.max(FOCUS_W * W, PAGE_MAIN_PX / px.x)) : FOCUS_W * W));
      const per = Math.max(1, down((H + GAP_Y) / (colH + GAP_Y)));
      /* a column of relatives on the right, a second on the left only while the main keeps half the view */
      let cols = rels.length ? 1 : 0, mw = want;
      if (rels.length) {
        mw = Math.max(F.fw, Math.min(want, W - colW - GAP_X));
        /* judged before the cap: the cap's leftover goes to the columns, never into a wider main */
        if (rels.length > 1 && W - 2 * (colW + GAP_X) >= least - EPS) { cols = 2; mw = Math.min(want, W - 2 * (colW + GAP_X)); }
      }
      const cw = cols ? Math.max(colW, Math.min(...rels.map((w) => C.cap(w, true)), (W - mw - cols * GAP_X) / cols)) : 0;
      const bw = mw + cols * (cw + GAP_X), bx = R.x0 + Math.max(0, (W - bw) / 2), fx = cols === 2 ? bx + cw + GAP_X : bx;
      rects.set(F, { x: fx, y: R.y0, w: mw, h: C.tall(F, mw, Math.max(F.fh, H)) });
      /* relatives alternate right then left, strongest nearest the top; a column shares the height among those that
         fit at their floor, the rest of its relatives go on under it at the floor */
      const xs = cols === 2 ? [fx + mw + GAP_X, bx] : cols ? [fx + mw + GAP_X] : [];
      xs.forEach((x, c) => {
        const mine = rels.filter((_, i) => i % cols === c), top = mine.slice(0, per), n = top.length;
        if (!n) return;
        const h = C.tall(mine[0], cw, Math.max(colH, (H - (n - 1) * GAP_Y) / n));
        top.forEach((w, i) => rects.set(w, { x, y: R.y0 + i * (h + GAP_Y), w: cw, h, shared: true }));
        let y = R.y0 + n * (h + GAP_Y);
        mine.slice(per).forEach((w) => { rects.set(w, { x, y, w: cw, h: C.tall(w, cw, colH), shared: true }); y += C.tall(w, cw, colH) + GAP_Y; });
      });
      stack(free.filter((w) => w !== F && !rels.includes(w)).sort(C.parkOrder), Math.max(R.parkX, bx + bw + GAP_X), R, C.obstacles, rects);
      return { rects, R };
    },
    monitor(C) {
      const agents = C.free.filter(isAgent), others = C.free.filter((w) => !isAgent(w));
      /* nothing to monitor: parking every page for an empty grid would be the worst result (A3.2) */
      if (!agents.length) return { rects: new Map(), R: regionOf(C.V), none: true, why: 'no agent terminals here' };
      const fh = Math.max(...agents.map((w) => w.fh));
      const R = C.region(Math.max(...agents.map((w) => w.fw)), rowsNeed(agents.length >= 3 ? 2 : 1, fh));
      const g = grid(C, agents, R);
      stack([...others].sort(C.parkOrder), Math.max(R.parkX, g.right + GAP_X), R, C.obstacles, g.rects);
      return { rects: g.rects, R };
    },
    groups(C) {
      const { free } = C, keyed = new Map();
      free.forEach((w) => { const k = groupKey(w) || ''; if (!keyed.has(k)) keyed.set(k, []); keyed.get(k).push(w); });
      /* a group of one is no group: those go together into a last column "other" (A3.3) */
      const other = [];
      [...keyed.entries()].forEach(([k, l]) => { if (k === '' || l.length < 2) { other.push(...l); keyed.delete(k); } });
      if (!keyed.size) {
        const R = C.region(Math.max(...free.map((w) => w.fw)), rowsNeed(free.length >= 3 ? 2 : 1, Math.max(...free.map((w) => w.fh))));
        return { rects: grid(C, free, R).rects, R, why: 'every window is on its own here, so they are laid out as one grid' };
      }
      if (other.length) keyed.set('', other);
      const last = (l) => Math.max(...l.map((w) => w.lastActive));
      const groups = [...keyed.entries()].sort((a, b) => (a[0] === '') - (b[0] === '') || last(b[1]) - last(a[1]) || a[1][0].i - b[1][0].i);
      groups.forEach((g) => g[1].sort(C.live ? C.liveOrder : byActive));
      /* one column width for the whole apply: as many whole sub-columns as fit at the widest floor, stretched to fill
         the width, capped; a group is a labelled block of sub-columns of `per` windows each (ARRANGE-DESIGN 5.3) */
      const fw = Math.max(...free.map((w) => w.fw)), fh = Math.max(...free.map((w) => w.fh));
      const big = groups.some(([, l]) => l.length >= 3);
      const R0 = C.region(fw, rowsNeed(big ? 2 : 1, fh), 1);
      const L = R0.label, R = { ...R0, y0: R0.y0 + L }, W = R.x1 - R.x0, H = R.y1 - R.y0;
      const k = Math.max(1, down((W + GAP_X) / (fw + GAP_X)));
      const cw = Math.min(Math.max(fw, (W - (k - 1) * GAP_X) / k), Math.max(fw, Math.min(...free.map((w) => C.cap(w, true)))));
      const per = Math.max(1, down((H + GAP_Y) / (fh + GAP_Y)));
      const rects = new Map(), labels = [];
      let x = R.x0;
      const edge = R0.vx + R0.vw;
      groups.forEach(([key, list]) => {
        const n = list.length, rows = Math.min(n, per), h = C.tall(list[0], cw, Math.max(fh, (H - (rows - 1) * GAP_Y) / rows)), subs = Math.ceil(n / per);
        let x0 = null;
        for (let s = 0; s < subs; s++) {
          /* nothing cut at the view's edge: a sub-column that would straddle it starts G past it */
          if (x < edge && x + cw > R.x1 + EPS) x = R.parkX;
          if (x0 === null) x0 = x;
          list.slice(s * per, (s + 1) * per).forEach((w, i) => {
            let r = { x, y: R.y0 + i * (h + GAP_Y), w: cw, h, shared: true };
            for (let o = C.obstacles.find((q) => hit(r, q, GAP_X, GAP_Y)), m = 0; o && m < 100; o = C.obstacles.find((q) => hit(r, q, GAP_X, GAP_Y)), m++) r = { ...r, y: o.y + o.h + GAP_Y };
            rects.set(w, r);
          });
          x += cw + GAP_X;
        }
        labels.push({ key: key || null, text: labelText(key, list), x: x0, y: R0.y0, w: x - GAP_X - x0, h: L * 0.9 });
        x += GAP_X;
      });
      return { rects, R: R0, labels };
    },
    side(C) {
      const { free, P, px } = C, { I } = P;
      let picks = I.pick.filter((w) => free.includes(w)).slice(0, 4);
      if (picks.length < 2) picks = [...picks, ...[...free].sort(byRecent).filter((w) => !picks.includes(w))].slice(0, Math.max(2, picks.length));
      picks.sort(reading);
      const n = picks.length, fw = Math.max(...picks.map((w) => w.fw)), fh = Math.max(...picks.map((w) => w.fh));
      const shapes = [[1, n], [n, 1], ...(n === 4 ? [[2, 2]] : [])];
      /* the grid whose worst cell, against that window's floor, is best (A3.4); side by side (1 x n) unless another is
         SIDE_PREFER times better, or 1 x n is under the floor and the other is not */
      const score = (R, [rows, cols]) => {
        const cw = (R.x1 - R.x0 - (cols - 1) * GAP_X) / cols, ch = (R.y1 - R.y0 - (rows - 1) * GAP_Y) / rows;
        return Math.min(...picks.map((w) => Math.min(Math.min(cw, C.cap(w)) / w.fw, C.tall(w, Math.min(cw, C.cap(w)), ch) / w.fh)));
      };
      const pick = (R) => shapes.slice(1).reduce((b, s) => {
        const a = score(R, s), c = score(R, b);
        return a >= c * SIDE_PREFER - 1e-9 || (c < 1 - 1e-9 && a >= 1 - 1e-9) ? s : b;
      }, shapes[0]);
      let R = C.region(0, 0), best = pick(R);
      if (score(R, best) < 1 - 1e-9) {
        R = C.region(best[1] * fw + (best[1] - 1) * GAP_X, best[0] * fh + (best[0] - 1) * GAP_Y);
        best = pick(R);
      }
      const [rows, cols] = best, W = R.x1 - R.x0, H = R.y1 - R.y0, rects = new Map();
      const cw = Math.max(fw, (W - (cols - 1) * GAP_X) / cols), ch = Math.max(fh, (H - (rows - 1) * GAP_Y) / rows);
      const lay = (order) => {
        const out = new Map(), widths = order.map((w) => Math.min(cw, C.cap(w)));
        let right = R.x0;
        for (let r = 0; r < rows; r++) {
          const line = order.map((w, i) => i).filter((i) => Math.floor(i / cols) === r);
          let x = R.x0 + Math.max(0, (W - line.reduce((s, i) => s + widths[i], 0) - (line.length - 1) * GAP_X) / 2);
          line.forEach((i) => {
            let c = { x, y: R.y0 + r * (ch + GAP_Y), w: widths[i], h: C.tall(order[i], widths[i], ch) };
            /* a cell that would land on a pinned window starts past it (ARRANGE-DESIGN 4.3) */
            for (let o = C.obstacles.find((q) => hit(c, q, GAP_X, GAP_Y)), m = 0; o && m < 100; o = C.obstacles.find((q) => hit(c, q, GAP_X, GAP_Y)), m++) c = { ...c, x: o.x + o.w + GAP_X };
            out.set(order[i], c);
            x = c.x + c.w + GAP_X;
            right = Math.max(right, x);
          });
        }
        return { out, right };
      };
      /* each pick takes the cell that moves the set least (in reading order when it is a tie), so applying the style
         again leaves every pick in its cell */
      const perms = (l) => (l.length < 2 ? [l] : l.flatMap((w, i) => perms([...l.slice(0, i), ...l.slice(i + 1)]).map((p) => [w, ...p])));
      const cost = (m) => [...m].reduce((s, [w, r]) => s + Math.hypot((r.x - w.x) * px.x, (r.y - w.y) * px.y), 0);
      const chosen = perms(picks).map(lay).reduce((b, l) => (!b || cost(l.out) < cost(b.out) - 1e-6 ? l : b), null);
      chosen.out.forEach((r, w) => rects.set(w, r));
      stack(free.filter((w) => !picks.includes(w)).sort(C.parkOrder), Math.max(R.parkX, chosen.right), R, C.obstacles, rects);
      return { rects, R };
    },
    desk(C) {
      const { free, P } = C, { I } = P;
      const order = [...free].sort(byRecent);
      const mid = (I.focus && free.includes(I.focus) && I.focus) || order[0];
      const rest = order.filter((w) => w !== mid);
      const colW = rest.length ? Math.max(...rest.map((w) => w.fw)) : 0, rowH = rest.length ? Math.max(...rest.map((w) => w.fh)) : 0;
      const cap = C.cap(mid), ring = 2 * (colW + GAP_X);
      const needW = rest.length ? Math.max(DESK_K * mid.fw + ring, Math.min(ring / (1 - DESK_W), cap + ring)) : DESK_K * mid.fw;
      const R = C.region(needW, Math.max(mid.fh, rowH));
      const W = R.x1 - R.x0, H = R.y1 - R.y0, rects = new Map();
      const cw = Math.min(W, cap, Math.max(DESK_K * mid.fw, DESK_W * W));
      const each = rest.length ? down((W - cw) / 2 / (colW + GAP_X)) : 0;
      const one = !each && rest.length && W - cw >= colW + GAP_X - EPS;
      /* the block [ring, middle, ring] (or [middle, ring] when only one side fits) centred */
      const bw = cw + (one ? colW + GAP_X : 2 * each * (colW + GAP_X)), cx = R.x0 + Math.max(0, (W - bw) / 2) + (one ? 0 : each * (colW + GAP_X));
      const mh = mid.kind === 'note' ? Math.min(H, DESK_K * mid.fh) : H;
      rects.set(mid, { x: cx, y: R.y0, w: cw, h: C.tall(mid, cw, Math.max(mid.fh, mh)) });
      const per = Math.max(1, down((H + GAP_Y) / (rowH + GAP_Y))), ch = rest.length ? C.tall(rest[0], colW, Math.max(rowH, (H - (per - 1) * GAP_Y) / per)) : 0;
      const slots = [];
      for (let j = 0; j < (one ? 1 : each); j++) {
        for (let r = 0; r < per; r++) {
          slots.push({ x: cx + cw + GAP_X + j * (colW + GAP_X), y: R.y0 + r * (ch + GAP_Y), w: colW, h: ch });
          if (!one) slots.push({ x: cx - GAP_X - colW - j * (colW + GAP_X), y: R.y0 + r * (ch + GAP_Y), w: colW, h: ch });
        }
      }
      const open = slots.filter((s) => !C.obstacles.some((o) => hit(s, o, GAP_X, GAP_Y)));
      /* the working set: one already in a slot keeps it, the rest take the free slots nearest first, by recency */
      const inRing = rest.slice(0, open.length), used = new Set(), at = new Map();
      inRing.forEach((w) => { const k = open.findIndex((s, i) => !used.has(i) && Math.abs(s.x - w.x) < EPS && Math.abs(s.y - w.y) < EPS); if (k >= 0) { used.add(k); at.set(w, k); } });
      inRing.forEach((w) => { if (at.has(w)) return; const k = open.findIndex((_, i) => !used.has(i)); used.add(k); at.set(w, k); });
      at.forEach((k, w) => rects.set(w, { ...open[k], shared: true }));
      stack(rest.slice(open.length), R.parkX, R, C.obstacles, rects);
      return { rects, R };
    },
    timeline(C) {
      const { free } = C;
      const rows = new Map();
      free.forEach((w) => { const k = w.rel.folder || ''; if (!rows.has(k)) rows.set(k, []); rows.get(k).push(w); });
      const last = (l) => Math.max(...l.map((w) => w.lastActive));
      const list = [...rows.entries()].sort((a, b) => (a[0] === '') - (b[0] === '') || last(b[1]) - last(a[1]) || a[1][0].i - b[1][0].i);
      list.forEach(([, l]) => l.sort(C.live ? C.liveOrder : (a, b) => a.lastActive - b.lastActive || a.i - b.i));
      const fh = Math.max(...free.map((w) => w.fh));
      const two = list.length >= 2 || free.length > 1;
      let R = C.region(Math.max(...free.map((w) => w.fw)), rowsNeed(two ? 2 : 1, fh), two ? 2 : 1);
      const W = R.x1 - R.x0, H = R.y1 - R.y0, Lb = R.label;
      /* lines: while there is room for more lines than projects, a project's row wraps into lines of what fits across
         the view, newest line on top; its last line holds the rest and runs left past the view (ARRANGE-DESIGN 5.6) */
      const room = Math.max(1, down((H + GAP_Y) / (fh + Lb + GAP_Y)));
      const gapAt = (l, j) => (l[j].lastActive - l[j - 1].lastActive > SESSION_MS ? 2 * GAP_X : GAP_X);
      const fitFrom = (l, end) => { let used = 0, k = 0; for (let j = end - 1; j >= 0; j--) { used += l[j].fw + (k ? gapAt(l, j + 1) : 0); if (used > W + EPS) break; k++; } return Math.max(1, k); };
      let spare = Math.max(0, room - list.length);
      const lines = [];
      list.forEach(([key, l]) => {
        let end = l.length, first = true;
        while (end > 0) {
          const k = spare > 0 && end > fitFrom(l, end) ? fitFrom(l, end) : end;
          if (k < end) spare--;
          lines.push({ key, l, from: end - k, to: end, first });
          end -= k;
          first = false;
        }
      });
      /* every line ends on one x, now; the view's right margin sits on it */
      const lens = lines.map((ln) => { let x = 0; for (let j = ln.from + 1; j < ln.to; j++) x += ln.l[j - 1].fw + gapAt(ln.l, j); return x + ln.l[ln.to - 1].fw; });
      const end = Math.max(R.x1, SIDE + Math.max(...lens));
      if (end > R.x1 + EPS) { const dx = end - R.x1; R = { ...R, vx: R.vx + dx, x0: R.x0 + dx, x1: end, parkX: R.parkX + dx }; }
      const rects = new Map(), labels = [];
      let y = R.y0;
      lines.forEach((ln, i) => {
        const h = Math.max(...ln.l.slice(ln.from, ln.to).map((w) => w.fh));
        y += Lb;
        let x = end - lens[i];
        for (let j = ln.from; j < ln.to; j++) {
          if (j > ln.from) x += ln.l[j - 1].fw + gapAt(ln.l, j);
          rects.set(ln.l[j], { x, y, w: ln.l[j].fw, h });
        }
        if (ln.first) labels.push({ key: ln.key || null, text: labelText(ln.key, ln.l), x: Math.max(end - lens[i], R.x0), y: y - Lb, w: Math.min(lens[i], R.x1 - R.x0), h: Lb * 0.9 });
        y += h + GAP_Y;
      });
      return { rects, R, labels };
    },
  };

  /* A one-click style: plan the free windows, keep the rules every style keeps (A2 caps and shape, A1.8 live
     terminals), then settle them around what may not move (pinned windows, windows outside the selection) with the
     least movement that keeps every gap. */
  function layoutStyle(P, style) {
    const { wins, V, I } = P, px = { x: V.vw / 100, y: V.vh / 100 };
    const fixed = new Set(wins.filter((w) => w.pinned || I.keep.includes(w) || (I.only && !I.only.has(w))));
    const free = wins.filter((w) => !fixed.has(w));
    const obstacles = [...fixed].map((w) => ({ x: w.x, y: w.y, w: w.w, h: w.h }));
    if (!free.length) return { out: new Map(wins.map((w) => [w, { x: w.x, y: w.y, w: w.w, h: w.h }])), R: regionOf(V), fixed, why: 'every window is pinned' };
    /* a selection lays out inside the box it takes now (the owner's "only within that group space") */
    const sel = I.only ? (() => {
      const x = Math.min(...free.map((w) => w.x)), y = Math.min(...free.map((w) => w.y));
      const x1 = Math.max(...free.map((w) => w.x + w.w)), y1 = Math.max(...free.map((w) => w.y + w.h));
      return { vx: x - SIDE, vy: y - V.top, z: V.zoom, x0: x, y0: y, x1, y1, parkX: x1 + GAP_X, label: (LABEL_PX / V.vh) * 100 / V.zoom };
    })() : null;
    const big = new Set(I.big);
    const C = {
      P, V, px, free, obstacles, live: I.live === 'open',
      parkOrder: (a, b) => (C.live ? C.liveOrder(a, b) : byRecent(a, b)),
      /* live: the order the windows stand in now, the new ones last */
      liveOrder: (a, b) => (a.fresh === b.fresh ? 0 : a.fresh ? 1 : -1) || reading(a, b),
      region: (needW, needH, labels) => {
        if (sel) return { ...sel, x1: Math.max(sel.x1, sel.x0 + needW), y1: Math.max(sel.y1, sel.y0 + needH + (labels || 0) * sel.label) };
        if (C.live) return regionOf(V, Math.max(V.zoom, V.rz), true);
        const z = zoomFor(V, needW, needH, labels);
        C.wanted = Math.min(C.wanted, z);
        return regionOf(V, C.fix || z, true);
      },
      fix: 0, wanted: Infinity,
      /* a note alone in a slot is capped even as the only window; in a shared column it takes the column's width and
         caps its own text (ARRANGE-DESIGN 4.3) */
      cap: (w, shared) => (big.has(w) || (shared && w.kind === 'note') || (free.length === 1 && w.kind !== 'note') ? Infinity : capOf(w, px)),
      tall: (w, width, h) => (isAgent(w) ? Math.min(h, (TALL * width * px.x) / px.y) : h),
    };
    /* page floors at the zoom the style lays out at (A2). Zooming out widens them, which can ask for more room still,
       so when the style zooms out it is laid out at a zoom whose page floors fit at that same zoom (found by halving
       between the floor zoom and the zoom it first asked for): applied again, the style finds that zoom fits and
       keeps it, so nothing moves */
    const pages = free.filter((w) => w.kind === 'page'), base = new Map(pages.map((w) => [w, w.fw]));
    const floorAt = (z) => pages.forEach((w) => { w.fw = Math.max(base.get(w), PAGE_SCREEN_PX / z / px.x); });
    const top = sel ? V.zoom : Math.max(V.zoom, V.rz);
    const run = (z, fix) => { floorAt(z); C.fix = fix ? z : 0; C.wanted = Infinity; return PLAN[style](C); };
    let plan = run(top, false);
    if (pages.length && !sel && plan.R.z < top - 1e-9) {
      const fits = (z) => { const p = run(z, true); return C.wanted >= z - 1e-9 ? p : null; };
      let hi = plan.R.z, lo = Math.min(top, V.rz), best = fits(hi);
      if (best) lo = hi;
      else for (let k = 0; k < 8; k++) { const mid = (lo + hi) / 2, p = fits(mid); if (p) { lo = mid; best = p; } else hi = mid; }
      plan = best || run(lo, true);
    }
    C.fix = 0;
    pages.forEach((w) => { w.fw = base.get(w); });
    if (plan.none) return { out: new Map(wins.map((w) => [w, { x: w.x, y: w.y, w: w.w, h: w.h }])), R: regionOf(V), labels: null, fixed, why: plan.why };
    const size = new Map(wins.map((w) => {
      const r = plan.rects.get(w);
      if (!r || fixed.has(w)) return [w, { x: w.x, y: w.y, w: w.w, h: w.h }];
      const s = steady(w, { w: Math.min(r.w, C.cap(w, r.shared)), h: r.h }, px, C.cap(w, r.shared));
      return [w, { x: r.x, y: r.y, w: s.w, h: C.tall(w, s.w, s.h) }];
    }));
    const units = wins.map((w, k) => { const r = size.get(w); return { k, ms: [{ w, dx: 0, dy: 0 }], single: true, fixed: fixed.has(w), x: fixed.has(w) ? w.x : r.x, y: fixed.has(w) ? w.y : r.y, w: r.w, h: r.h, wt: 1 }; });
    const walls = wallsOf(wins, V);
    const decided = new Map();
    /* settling never pulls a window left of or above where the style put it: what is in the way pushes it on, as a
       slot on a pinned window is skipped for the next one */
    axisPass(units, 'x', false, decided, walls, px, orderOf(units, 'x', true), true);
    axisPass(units, 'y', false, decided, walls, px, orderOf(units, 'y', true), true);
    const out = unitsOut(units, new Map(wins.map((w) => [w, { w: size.get(w).w, h: size.get(w).h }])), fixed);
    resolve(wins, out, fixed, walls, plan.R, () => 1, px);
    return { out, R: plan.R, labels: plan.labels || null, fixed, why: plan.why || '' };
  }

  /* ---------- numbers ---------- */
  function stats(wins, rects, V, before) {
    const px = { x: V.vw / 100, y: V.vh / 100 };
    let overlaps = 0, pinnedOverlaps = 0, underFloor = 0, underStrict = 0, inView = 0, partly = 0;
    const R = wins.map((w) => rects.get(w));
    for (let i = 0; i < wins.length; i++) {
      for (let j = i + 1; j < wins.length; j++) if (hit(R[i], R[j])) { overlaps++; if (wins[i].pinned && wins[j].pinned) pinnedOverlaps++; }
      const w = wins[i], r = R[i];
      if (r.w < w.fw * SLACK - EPS || r.h < w.fh * SLACK - EPS) underFloor++;
      if (r.w < w.fw - EPS || r.h < w.fh - EPS) underStrict++;
      if (fully(r, V)) inView++;
      else if (seen(r, V)) partly++;
    }
    const s = { windows: wins.length, overlaps, pinnedOverlaps, underFloor, underFloorStrict: underStrict, wastedPct: 0, inView, partlyInView: partly, beyond: wins.length - inView - partly };
    /* worked out only when read (the picker solves seven styles at once and never reads it) */
    let w0 = null;
    Object.defineProperty(s, 'wastedPct', { enumerable: true, get: () => (w0 === null ? (w0 = wasted(R, px)) : w0) });
    if (before) {
      let moved = 0, resized = 0, movedPx = 0, touchedUnder = 0;
      wins.forEach((w, i) => {
        const a = before.get(w), b = R[i];
        const d = Math.hypot((b.x + b.w / 2 - a.x - a.w / 2) * px.x, (b.y + b.h / 2 - a.y - a.h / 2) * px.y);
        const rs = Math.abs(b.w - a.w) > 0.01 || Math.abs(b.h - a.h) > 0.01;
        if (d > 0.5 || rs) { moved++; if (b.w < w.fw * SLACK - EPS || b.h < w.fh * SLACK - EPS) touchedUnder++; }
        if (rs) resized++;
        movedPx += d;
      });
      Object.assign(s, { moved, resized, movedPx: Math.round(movedPx), touchedUnderFloor: touchedUnder });
    }
    return s;
  }
  /* Of the box around the windows, the share no window covers, each window counted with half the standard gap around
     it (so windows the usual gap apart waste nothing), in px. */
  function wasted(R, px) {
    if (!R.length) return 0;
    const D = R.map((r) => ({ l: (r.x - GAP_X / 2) * px.x, r: (r.x + r.w + GAP_X / 2) * px.x, t: (r.y - GAP_Y / 2) * px.y, b: (r.y + r.h + GAP_Y / 2) * px.y }));
    const L = Math.min(...D.map((d) => d.l)), Rt = Math.max(...D.map((d) => d.r)), T = Math.min(...D.map((d) => d.t)), B = Math.max(...D.map((d) => d.b));
    const xs = [...new Set(D.flatMap((d) => [d.l, d.r]))].sort((a, b) => a - b);
    let cover = 0;
    for (let i = 0; i + 1 < xs.length; i++) {
      const x0 = xs[i], x1 = xs[i + 1];
      const iv = D.filter((d) => d.l <= x0 && d.r >= x1).map((d) => [d.t, d.b]).sort((a, b) => a[0] - b[0]);
      let len = 0, s = 0, e = -Infinity;
      iv.forEach(([t, b]) => { if (t > e) { if (e > -Infinity) len += e - s; s = t; e = b; } else e = Math.max(e, b); });
      if (e > -Infinity) len += e - s;
      cover += len * (x1 - x0);
    }
    const all = (Rt - L) * (B - T);
    return all > 0 ? Math.round(((all - cover) / all) * 1000) / 10 : 0;
  }

  function measure(input) {
    const { wins, V } = prep(input, false);
    const rects = new Map(wins.map((w) => [w, { x: w.x, y: w.y, w: w.w, h: w.h }]));
    let before = null;
    if (Array.isArray(input.before)) {
      const b = new Map(input.before.map((r) => [String(r.id), r]));
      before = new Map(wins.map((w) => { const r = b.get(w.id) || w; return [w, { x: +r.x, y: +r.y, w: +r.w, h: +r.h }]; }));
    }
    return stats(wins, rects, V, before);
  }

  /* ---------- solve ---------- */
  const LIVE_CLOSE = { monitor: 'cells', groups: ['y', 'x'], timeline: ['x', 'y'], focus: ['y', 'x'], side: 'box', desk: ['y', 'x'], straighten: ['x', 'y'] };
  function solve(input) {
    const t0 = clock();
    const P = prep(input, true), { wins, V, I } = P;
    const named = new Set([I.focus, ...I.keep, ...I.big, ...I.align.flat(), ...I.group.flat(), ...I.put.flatMap(([, l]) => l), ...I.show, ...I.pick, I.near].filter(Boolean));
    const before = new Map(wins.map((w) => [w, { x: w.x, y: w.y, w: w.w, h: w.h }]));
    const px = { x: V.vw / 100, y: V.vh / 100 };
    const travel = (out) => wins.reduce((s, w) => {
      if (named.has(w)) return s;
      const a = before.get(w), b = out.get(w);
      return s + Math.hypot((b.x + b.w / 2 - a.x - a.w / 2) * px.x, (b.y + b.h / 2 - a.y - a.h / 2) * px.y);
    }, 0);
    let out, view = null, labels = null, overBudget = false, why = '', level = null, how = null;
    const style = I.style;
    if (!wins.length) {
      out = new Map();
      why = 'no windows';
    } else if (style === 'close' || I.live === 'close') {
      const how0 = style === 'close' ? ['x', 'y'] : LIVE_CLOSE[style];
      const c = how0 === 'cells' ? reflow(P) : how0 === 'box' ? regrow(P) : close(P, how0);
      out = c.out;
      how = c.how;
      if (!how) why = 'nothing beside the gap can slide into it';
    } else if (style === 'place' || (I.live === 'open' && style === 'straighten')) {
      const pl = place(P);
      out = pl.out;
      view = pl.view;
    } else if (I.live === 'open') {
      /* the style laid out with every window in the order it stands now and the new ones last; each new one goes to
         its slot there, or the free spot nearest it, nothing else moving */
      const fresh = new Set(wins.filter((w) => !w.pinned && !I.keep.includes(w)));
      const copy = new Map(wins.map((w) => [w, { ...w, pinned: false, fresh: fresh.has(w) }]));
      const map = (w) => (w ? copy.get(w) : w);
      const plan = layoutStyle({ ...P, wins: wins.map(map), I: { ...I, focus: map(I.focus), keep: [], only: null, pick: I.pick.map(map) } }, style);
      out = place(P, new Map([...fresh].map((w) => [w, plan.out.get(copy.get(w))]))).out;
    } else if (LAYOUTS.includes(style)) {
      const a = layoutStyle(P, style);
      out = a.out;
      labels = a.labels;
      why = a.why;
      const R = a.R;
      if (!I.only && (Math.abs(R.z - V.zoom) > 1e-6 || Math.abs(R.vx - V.x) > EPS || Math.abs(R.vy - V.y) > EPS)) view = { x: R.vx, y: R.vy, zoom: R.z };
    } else {
      /* moveBudget 0 (A9.2): what the request does not name stays where it is; the named windows go around it */
      let fixedIn = null;
      if (I.only) fixedIn = wins.filter((w) => w.pinned || !I.only.has(w));
      if (P.budget === 0) fixedIn = wins.filter((w) => w.pinned || !named.has(w) || (I.only && !I.only.has(w)));
      for (level = 2; level >= 0; level--) {
        /* to its fixed point: straightening what it made moves nothing (A1.5). Passes stop once nothing moves by
           STILL_PX; a space whose first pass moves nothing that much is already straight and is left exactly as it is */
        wins.forEach((w) => Object.assign(w, before.get(w)));
        let a;
        for (let pass = 0; pass < 8; pass++) {
          a = straighten(P, level, fixedIn);
          let most = 0;
          wins.forEach((w) => {
            const r = a.out.get(w);
            most = Math.max(most, Math.abs(r.x - w.x) * px.x, Math.abs(r.w - w.w) * px.x, Math.abs(r.y - w.y) * px.y, Math.abs(r.h - w.h) * px.y);
            Object.assign(w, { x: r.x, y: r.y, w: r.w, h: r.h });
          });
          if (most < STILL_PX && !pass) wins.forEach((w) => a.out.set(w, { ...before.get(w) }));
          if (most < STILL_PX) break;
        }
        out = a.out;
        view = view || a.showView;
        if (P.budget === 0 || travel(out) <= P.budget + 0.5) break;
        if (level === 0) overBudget = true;
      }
      if (level < 0) level = 0;
      wins.forEach((w) => Object.assign(w, before.get(w)));
      if (P.budget === 0 && !named.size) why = 'moveBudget 0 and no window named, so nothing moves';
    }
    for (const w of wins) {
      const r = out.get(w);
      if (w.pinned || I.keep.includes(w)) out.set(w, before.get(w));
      else if (![r.x, r.y, r.w, r.h].every(Number.isFinite)) throw new Error(`layout: no place found for ${w.id}`);
    }
    /* straighten: the view goes along with the window the owner's attention is on */
    if (!view && wins.length && style === 'straighten' && !I.live) {
      const att = I.focus || [...wins].filter((w) => w.lastUsed > 0).sort(byRecent)[0];
      if (att && seen(before.get(att), V)) {
        const a = before.get(att), b = out.get(att), dx = b.x - a.x, dy = b.y - a.y;
        if (Math.abs(dx * px.x) > 4 || Math.abs(dy * px.y) > 4) view = { x: V.x + dx, y: V.y + dy, zoom: V.zoom };
      }
    }
    const ms = clock() - t0;
    const placements = wins.map((w) => { const r = out.get(w); return { id: w.id, x: r.x, y: r.y, w: r.w, h: r.h }; });
    const after = view ? { ...V, x: view.x, y: view.y, w: (V.w * V.zoom) / view.zoom, h: (V.h * V.zoom) / view.zoom } : V;
    const s = stats(wins, out, after, before);
    if (!why && !s.moved) why = wins.every((w) => w.pinned || I.keep.includes(w)) ? 'every window is pinned' : `already ${style === 'straighten' ? 'straight' : `in ${style}`}`;
    const out2 = { style, live: I.live };
    Object.keys(s).forEach((k) => { if (k !== 'wastedPct') out2[k] = s[k]; });
    Object.defineProperty(out2, 'wastedPct', { enumerable: true, get: () => s.wastedPct });
    return { placements, view, labels, stats: Object.assign(out2, { level, how, overBudget, ms: Math.round(ms * 100) / 100, why }) };
  }

  const RULES = {
    units: '% of the view at zoom 1: x, w of its width; y, h of its height',
    side: SIDE, top: TOP, gapX: GAP_X, gapY: GAP_Y, bottomPx: BOTTOM_PX,
    floorPx: { ...FLOOR_PX, other: FLOOR_OTHER }, floorSlack: SLACK, readZoom: READ_ZOOM,
    readZoom1x: READ_ZOOM_1X, capPx: { ...CAP_PX }, pageScreenPx: PAGE_SCREEN_PX, pageMainPx: PAGE_MAIN_PX, tall: TALL, cellMax: CELL_MAX, sidePrefer: SIDE_PREFER, liveResizePx: [LIVE_W_PX, LIVE_H_PX],
    focusWidth: FOCUS_W, focusScale: FOCUS_K, bigWidth: BIG_W, closePx: CLOSE_PX, labelPx: LABEL_PX, sessionMs: SESSION_MS,
    styles: STYLES.slice(), oneClick: [...LAYOUTS, 'straighten'],
  };
  const floorOf = (kind, vw, vh) => { const f = floorPx(kind); return { w: (f[0] / vw) * 100, h: (f[1] / vh) * 100 }; };
  /* Every style once on a fixed board of 100 windows, so V8 has compiled the engine before the owner's first arrange
     (cold, the first solve of 100 windows takes about ten times a warm one). Meant for idle time after start, a round
     per idle callback; returns the ms it took. */
  function warm() {
    const t0 = clock(), kinds = ['term', 'term', 'term', 'page', 'note', 'team'];
    let seed = 3;
    const r = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
    const windows = Array.from({ length: 100 }, (_, i) => ({ id: `warm${i}`, x: 1.2 + r() * 240, y: 6.6 + r() * 160, w: 12 + r() * 30, h: 15 + r() * 40, kind: kinds[i % 6], lastUsed: i, rel: { folder: `p${i % 4}`, team: i % 7 ? null : 't' } }));
    for (const style of [...LAYOUTS, 'straighten']) solve({ windows, view: { x: 0, y: 0, w: 125, h: 125, zoom: 0.8, vw: 1710, vh: 1075 }, intent: { style } });
    return clock() - t0;
  }
  return { solve, measure, floorOf, warm, RULES, counts, _test: { vpsc } };
}));
