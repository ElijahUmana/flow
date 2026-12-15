/* FlowTree: Flow's workspaces as one tree (owner, Dec 18: "no longer things as 'sub' workspaces ... a folder structure
   where everything at the top is at the same hierarchy level and then you can do sub folders as needed"). The state
   keeps `ws` as the top-level workspaces, each with `children: [ws...]`, the same shape all the way down; every node is
   a full workspace with its own board. Pure functions over that list, for main (store.js migrates with them) and the
   renderer (window.FlowTree). */
(function (root) {
  'use strict';

  const kids = (n) => (n && Array.isArray(n.children) ? n.children : []);
  const isNode = (n) => !!n && typeof n === 'object' && n.id != null;

  /* Every node, depth first: a parent before its children, siblings in order. A node met twice (a loop in a hand-edited
     file) is listed once. */
  function nodes(list) {
    const out = [], seen = new Set();
    const walk = (l) => (Array.isArray(l) ? l : []).forEach((n) => {
      if (!isNode(n) || seen.has(n)) return;
      seen.add(n);
      out.push(n);
      walk(n.children);
    });
    walk(list);
    return out;
  }

  /* Where id is: { node, parent (null at the top), siblings (the array it is in), index, depth }, or null. */
  function find(list, id) {
    if (id == null) return null;
    const key = String(id), seen = new Set();
    const walk = (l, parent, depth) => {
      if (!Array.isArray(l)) return null;
      for (let i = 0; i < l.length; i++) {
        const n = l[i];
        if (!isNode(n) || seen.has(n)) continue;
        seen.add(n);
        if (String(n.id) === key) return { node: n, parent, siblings: l, index: i, depth };
        const r = walk(n.children, n, depth + 1);
        if (r) return r;
      }
      return null;
    };
    return walk(list, null, 0);
  }

  /* The nodes from the top-level one down to id. */
  function path(list, id) {
    const at = find(list, id);
    if (!at) return [];
    const out = [at.node];
    for (let p = at.parent, guard = 0; p && guard < 256; guard++) {
      out.unshift(p);
      const up = find(list, p.id);
      p = up && up.parent;
    }
    return out;
  }
  const topOf = (list, id) => path(list, id)[0] || null;
  /* id's top-level workspace and everything inside it, depth first: what Shift + four fingers steps through. */
  const family = (list, id) => { const top = topOf(list, id); return top ? nodes([top]) : []; };
  /* Is id ancestorId itself or inside it? */
  const within = (list, id, ancestorId) => path(list, id).some((n) => String(n.id) === String(ancestorId));

  /* Takes a node, with everything inside it, out of the tree: { node, parentId, index }, or null. */
  function remove(list, id) {
    const at = find(list, id);
    if (!at) return null;
    at.siblings.splice(at.index, 1);
    return { node: at.node, parentId: at.parent ? at.parent.id : null, index: at.index };
  }

  /* Puts a node in as parentId's child at index (clamped), or at the top level when parentId is null or gone. */
  function insert(list, node, parentId, index) {
    const at = parentId == null ? null : find(list, parentId);
    const into = at ? (Array.isArray(at.node.children) ? at.node.children : (at.node.children = [])) : list;
    const i = Number.isInteger(index) ? Math.max(0, Math.min(index, into.length)) : into.length;
    into.splice(i, 0, node);
    return { parentId: at ? at.node.id : null, index: i };
  }

  /* Reorders or nests: id becomes parentId's child (null: top level) at index, counted among that parent's children as
     they are before the move (what a drop line between two rows points at). False for a missing node or a move into
     itself or below itself. */
  function move(list, id, parentId, index) {
    const at = find(list, id);
    if (!at) return false;
    if (parentId != null && (!find(list, parentId) || within(list, parentId, id))) return false;
    const sameList = (at.parent ? String(at.parent.id) : null) === (parentId == null ? null : String(parentId));
    let i = Number.isInteger(index) ? index : Infinity;
    if (sameList && i > at.index) i--;
    if (sameList && i === at.index) return false;
    at.siblings.splice(at.index, 1);
    insert(list, at.node, parentId, i === Infinity ? undefined : i);
    return true;
  }

  /* ---------- v11 -> v12: every sub-workspace (ws.zones, w.zone) becomes a child workspace with its own board ---------- */
  const VIEW = ['pan', 'panY', 'zoom'];
  const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

  /* Before Nov 1 19:50 UTC a sub-workspace was a region of the main desktop (zone x, y, w, h): the windows inside it,
     open or closed, belong to it and keep their place relative to its left edge (what app.js migrateZones did). */
  function legacyRegions(ws) {
    const old = ws.zones.filter((zn) => zn && zn.x != null);
    if (!old.length) return;
    const inside = (w) => {
      if (w.x == null) return null;
      const cx = w.x + (w.w || 0) / 2, cy = w.y + (w.h || 0) / 2;
      return old.find((zn) => cx >= zn.x && cx <= zn.x + zn.w && cy >= zn.y && cy <= zn.y + zn.h) || null;
    };
    [...ws.windows, ...ws.closed].forEach((w) => {
      const zn = !w.zone && inside(w);
      if (zn) { w.zone = zn.id; w.x = w.x - zn.x + 1.2; }
    });
    old.forEach((zn) => { delete zn.x; delete zn.y; delete zn.w; delete zn.h; zn.pan = 0; });
    ws.at = null;
  }

  /* The first-run demo about the old September codebase (zone z-sept, its windows, note n-sept), which the owner did not
     want (what app.js dropSeptember did on every load of a v11 state). Its terminals go to the closed list. */
  function dropSeptember(ws) {
    const zn = ws.zones.find((z) => z && z.id === 'z-sept');
    const seeded = new Set(['w-sport', 'w-tests', 'w-snote']);
    const inSept = (w) => {
      if (!zn) return false;
      if (w.zone === 'z-sept') return true;
      if (zn.x == null || w.x == null) return false;
      const cx = w.x + (w.w || 0) / 2, cy = w.y + (w.h || 0) / 2;
      return cx >= zn.x && cx <= zn.x + zn.w && cy >= zn.y && cy <= zn.y + zn.h;
    };
    const out = ws.windows.filter((w) => seeded.has(w.id) || inSept(w));
    if (!zn && !out.length) return;
    ws.windows = ws.windows.filter((w) => !out.includes(w));
    out.filter((w) => w.type === 'term' || w.type === 'team').forEach((w) => { w.max = null; delete w.zone; ws.closed.push(w); });
    ws.zones = ws.zones.filter((z) => z !== zn);
    ws.notes = ws.notes.filter((n) => !(n.id === 'n-sept' && n.title === 'september line' && n.body === 'never installed. port the oct 29 search fix first.'));
  }

  /* One top-level v11 workspace in place; returns { ws, moved } where moved maps every id that changed workspace (a
     window, note, section, group) to the child it went to, for the fold keys. */
  function convert(ws, report) {
    const moved = new Map();
    if (!isNode(ws)) return { ws, moved };
    for (const k of ['windows', 'closed', 'notes']) if (!Array.isArray(ws[k])) ws[k] = [];
    ws.zones = (Array.isArray(ws.zones) ? ws.zones : []).filter(isNode);
    dropSeptember(ws);
    legacyRegions(ws);
    const zones = ws.zones, ids = new Set(zones.map((z) => String(z.id)));
    const valid = (zid) => zid != null && ids.has(String(zid));
    const liveZone = valid(ws.at) ? String(ws.at) : null;
    const nodeOf = new Map([[null, ws]]);

    // the children, in the sidebar's order of spaces (depth first, siblings in ws.zones order); a zone whose parent is
    // gone, or that is caught in a loop of parents, goes directly under the workspace, as it was drawn
    const order = [], seen = new Set();
    const under = (z, pid) => (pid ? String(z.parent) === pid : !valid(z.parent));
    const walk = (pid) => zones.forEach((z) => {
      if (!seen.has(z) && under(z, pid)) { seen.add(z); order.push({ z, parent: pid }); walk(String(z.id)); }
    });
    walk(null);
    zones.forEach((z) => { if (!seen.has(z)) order.push({ z, parent: null }); });
    ws.children = Array.isArray(ws.children) ? ws.children : [];
    for (const { z, parent } of order) {
      const { id, name, parent: _p, x: _x, y: _y, w: _w, h: _h, folder, hostFolder, ...rest } = z;
      const live = liveZone === String(id);
      const child = {
        ...rest,
        id, name: typeof name === 'string' && name ? name : 'workspace',
        folder: typeof folder === 'string' && folder ? folder : ws.folder || '~',
        ...(typeof hostFolder === 'string' && hostFolder ? { hostFolder } : typeof ws.hostFolder === 'string' ? { hostFolder: ws.hostFolder } : {}),
        ...(ws.host ? { host: ws.host } : {}),
        ...(ws.bg != null ? { bg: ws.bg } : {}),
        mode: ws.mode || 'float',
        ...(ws.panUnit ? { panUnit: ws.panUnit } : {}),
        windows: [], closed: [], notes: [], saved: [], children: [],
      };
      // the space on screen kept its view on the workspace (ws.pan ...), every other one on its zone
      for (const k of VIEW) {
        const from = live ? ws : z;
        if (has(from, k) && from[k] != null) child[k] = from[k]; else delete child[k];
      }
      (parent ? nodeOf.get(parent) : ws).children.push(child);
      nodeOf.set(String(id), child);
      report.children++;
    }
    // the main space's own view: kept in ws.main* while a sub-workspace was on screen
    if (liveZone) {
      ws.pan = ws.mainPan || 0;
      ws.panY = ws.mainPanY || 0;
      ws.zoom = ws.mainZoom || 1;
    }
    delete ws.mainPan; delete ws.mainPanY; delete ws.mainZoom;
    delete ws.zones;
    ws.at = liveZone;
    if (ws.at == null) delete ws.at;

    const target = (zid) => (valid(zid) ? nodeOf.get(String(zid)) : ws);
    // windows, open and closed, in the order they had
    for (const list of ['windows', 'closed']) {
      const stay = [];
      for (const w of ws[list]) {
        if (!w || typeof w !== 'object') { stay.push(w); continue; }
        const to = target(w.zone);
        delete w.zone;
        if (to === ws) { stay.push(w); continue; }
        to[list].push(w);
        moved.set(String(w.id), to);
        report[list]++;
      }
      ws[list] = stay;
    }

    // notes: a section (top-level folder) with a zone, and everything in it, goes there; a note shown in a window goes
    // where its window went (out of its section when that stays: as moving a window to another workspace does); a closed
    // note with nothing else to place it goes where it was closed (place.zone)
    const notes = ws.notes.filter(isNode), byId = new Map(notes.map((n) => [String(n.id), n]));
    const rootOf = (n) => { let r = n; for (let i = 0; i < 64 && r.parent != null && byId.has(String(r.parent)); i++) r = byId.get(String(r.parent)); return r; };
    const owner = new Map();
    for (const n of notes) {
      const r = rootOf(n);
      let to = r.kind === 'folder' && valid(r.zone) ? target(r.zone) : ws;
      if (to === ws && n.parent == null && n.place && valid(n.place.zone)) to = target(n.place.zone);
      owner.set(n, to);
    }
    const claims = new Map();   // note -> the workspaces whose windows show it, open ones first
    const all = [...new Set(nodeOf.values())];
    for (const list of ['windows', 'closed']) {
      for (const node of all) {
        for (const w of node[list]) {
          const n = w && w.noteId != null ? byId.get(String(w.noteId)) : null;
          if (!n) continue;
          const by = claims.get(n) || [];
          if (!by.includes(node)) by.push(node);
          claims.set(n, by);
        }
      }
    }
    for (const [n, list] of claims) owner.set(n, list[0]);
    const keep = [];
    for (const n of ws.notes) {
      if (!isNode(n)) { keep.push(n); continue; }
      const to = owner.get(n), parent = n.parent != null ? byId.get(String(n.parent)) : null;
      if (parent && owner.get(parent) !== to) delete n.parent;
      if (n.kind === 'folder') delete n.zone;
      if (n.place) delete n.place.zone;
      if (to === ws) keep.push(n);
      else { to.notes.push(n); moved.set(String(n.id), to); report.notes++; }
      // shown in windows of two workspaces (never made by Flow): the others get their own copy, so no window loses it
      for (const other of (claims.get(n) || []).slice(1)) {
        other.notes.push(JSON.parse(JSON.stringify({ ...n, parent: undefined })));
        report.notesCopied++;
      }
    }
    ws.notes = keep;

    // saved pages follow their section; groups, downloads and the VM folders follow their zone
    if (Array.isArray(ws.saved)) {
      const stay = [];
      for (const s of ws.saved) {
        const sec = s && s.section != null ? byId.get(String(s.section)) : null, to = sec ? owner.get(sec) : ws;
        if (!to || to === ws) stay.push(s);
        else { to.saved.push(s); report.saved++; }
      }
      ws.saved = stay;
    }
    for (const key of ['groups', 'downloads', 'vmPlaces']) {
      if (!Array.isArray(ws[key])) continue;
      const stay = [];
      for (const x of ws[key]) {
        if (!x || typeof x !== 'object') { stay.push(x); continue; }
        const to = target(x.zone);
        delete x.zone;
        if (to === ws) { stay.push(x); continue; }
        (Array.isArray(to[key]) ? to[key] : (to[key] = [])).push(x);
        report[key]++;
      }
      if (stay.length) ws[key] = stay; else delete ws[key];
    }
    // folded and unfolded file folders, kept per space as `${zoneId}|${key}`
    if (Array.isArray(ws.filesOpen)) {
      const stay = [];
      for (const k of ws.filesOpen) {
        const m = typeof k === 'string' ? /^([^|]+)\|(.+)$/.exec(k) : null;
        const to = m && valid(m[1]) ? target(m[1]) : null;
        if (to) (to.filesOpen || (to.filesOpen = [])).push(m[2]);
        else stay.push(k);
      }
      if (stay.length) ws.filesOpen = stay; else delete ws.filesOpen;
    }
    report.workspaces++;
    return { ws, moved, zoneIds: [...nodeOf.keys()].filter(Boolean) };
  }

  /* The sidebar's fold keys are `${workspaceId}:<kind>:<id>`: a sub-workspace's heading (z), a section or folder (f), a
     team (t), a group of rows in a space (g). Each follows what it names to the child workspace it went to; a child's
     heading is `${childId}:z:${childId}` (folded until opened, as a sub-workspace's was). */
  function rekey(key, wsId, zoneIds, moved) {
    if (typeof key !== 'string') return key;
    const m = /^([^:]+):([a-z]):(.*)$/.exec(key);
    if (!m || m[1] !== String(wsId)) return key;
    const [, , kind, rest] = m;
    if (kind === 'z' && zoneIds.has(rest)) return `${rest}:z:${rest}`;
    if (kind === 'g') { const g = /^([^:]+):(.+)$/.exec(rest); if (g && zoneIds.has(g[1])) return `${g[1]}:g:${g[2]}`; return key; }
    if ((kind === 'f' || kind === 't') && moved.has(rest)) return `${moved.get(rest).id}:${kind}:${rest}`;
    return key;
  }

  /* doc is a parsed flow-state.json (with main's own keys: popouts). Changes it in place to v12 and returns a report, or
     null when it is not a v11 state. */
  function migrate(doc) {
    if (!doc || typeof doc !== 'object' || doc.v !== 11 || !Array.isArray(doc.ws)) return null;
    const report = { workspaces: 0, children: 0, windows: 0, closed: 0, notes: 0, notesCopied: 0, saved: 0, groups: 0, downloads: 0, vmPlaces: 0, popouts: 0, keys: 0, undo: 0 };
    const ui = doc.ui && typeof doc.ui === 'object' ? doc.ui : null;
    const oldTops = doc.ws.filter(isNode).map((ws) => String(ws.id));
    const oldAt = ui && ui.at != null ? String(ui.at) : null;
    const rekeys = [];
    for (const ws of doc.ws) {
      const r = convert(ws, report);
      rekeys.push({ id: ws && ws.id, zoneIds: new Set(r.zoneIds || []), moved: r.moved });
    }
    // the main window comes back on the board it showed: the sub-workspace on screen in its workspace
    const atTop = oldAt && doc.ws.find((ws) => isNode(ws) && String(ws.id) === oldAt);
    if (atTop && atTop.at != null) ui.at = atTop.at;
    for (const key of ['open', 'closed']) {
      if (!ui || !Array.isArray(ui[key])) continue;
      ui[key] = ui[key].map((k) => {
        let out = k;
        for (const r of rekeys) out = rekey(out, r.id, r.zoneIds, r.moved);
        if (out !== k) report.keys++;
        return out;
      });
    }
    // the one closed workspace kept for ⌘Z: same shape, put back at the top level where it was
    if (ui && Array.isArray(ui.workspaceUndos)) {
      for (const u of ui.workspaceUndos) {
        if (!u || !isNode(u.ws)) continue;
        convert(u.ws, { ...report, workspaces: 0 });
        if (!u.at && Number.isInteger(u.i)) u.at = { parentId: null, index: u.i };
        if (Array.isArray(u.afterIds) && JSON.stringify(u.afterIds.map(String)) === JSON.stringify(oldTops)) u.afterIds = nodes(doc.ws).map((n) => n.id);
        if (u.afterCurrentId != null && String(u.afterCurrentId) === oldAt && ui.at != null) u.afterCurrentId = ui.at;
        report.undo++;
      }
    }
    // pop-outs of a sub-workspace (solo=<ws>&zone=<zone>) now show that child itself
    if (Array.isArray(doc.popouts)) {
      for (const p of doc.popouts) {
        if (!p || typeof p.hash !== 'string') continue;
        const q = new URLSearchParams(p.hash.replace(/^#/, ''));
        const zone = q.get('zone');
        if (!zone) continue;
        q.set('solo', zone);
        q.delete('zone');
        p.hash = q.toString();
        report.popouts++;
      }
    }
    doc.v = 12;
    return report;
  }

  const api = { nodes, find, path, topOf, family, within, remove, insert, move, migrate };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.FlowTree = api;
})(typeof window !== 'undefined' ? window : globalThis);
