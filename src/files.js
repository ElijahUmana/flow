/* FlowFiles: a workspace's files in the sidebar (BRIEF 3.0), under each workspace that has some, at any depth of the
   tree. One row for each place they live: the workspace folder on the Mac, its folder on the VM when it runs there
   ("on the VM"), and what its pages downloaded. A folder
   unfolds in place, one level at a time. A click on a file opens it as a page, or in the Mac's app when Flow cannot
   show it. Dragging a row onto a terminal types its path. Only the folders the sidebar shows are listed and watched. */
(() => {
  'use strict';

  const flow = window.flow;
  const SHOW = 300;   // names of one folder drawn before an "n more" row
  const DEEPEST = 8;  // deeper folders keep this indent (files.css)
  let A = null;
  let carried = null;   // this window's file row being dragged; cleared at drag end or its one board drop

  /* ---------- listings, one per folder shown, refreshed when it changes ---------- */
  const keyOf = (host, p) => `${host || ''}\n${p}`;
  const join = (dir, name) => (dir.endsWith('/') ? dir + name : `${dir}/${name}`);
  const baseName = (p) => String(p).split('/').filter(Boolean).pop() || p;
  const listings = new Map();   // keyOf(host, dir) -> { ok, path, entries, total, error, loading, stale, all }

  function listing(host, dir) {
    const k = keyOf(host, dir);
    let L = listings.get(k);
    if (!L) {
      L = { ok: null, path: '', entries: [], total: 0, error: '', loading: false, stale: true, all: false };
      listings.set(k, L);
    }
    if (L.stale && !L.loading) load(host, dir, L);
    return L;
  }
  const shape = (L) => `${L.ok}|${L.error}|${L.total}|${L.entries.map((e) => `${e.kind}:${e.name}`).join('/')}`;
  function load(host, dir, L) {
    L.loading = true;
    L.stale = false;
    flow.files.list(host, dir).then((r) => {
      L.loading = false;
      const before = shape(L);
      const failed = L.ok === false;
      L.ok = !!(r && r.ok);
      // A VM folder is asked for as typed ('~/src'); its listing says where that is, and its rows use that path.
      L.path = (L.ok && r.path) || dir;
      L.entries = L.ok ? r.entries : [];
      L.total = L.ok ? r.total : 0;
      L.error = L.ok ? '' : (r && r.error) || 'could not list it';
      // The VM is back: its other folders that failed meanwhile are listed again when they show.
      if (host && failed && L.ok) listings.forEach((X, k) => { if (X.ok === false && k.startsWith(`${host}\n`)) X.stale = true; });
      if (L.stale) load(host, dir, L);
      else if (shape(L) !== before) A.renderSidebar();
    }, (e) => {
      L.loading = false;
      L.ok = false;
      L.error = 'could not list it';
      console.error(`files: could not list ${dir}${host ? ` on ${host}` : ''}`, e);
      A.renderSidebar();
    });
  }

  /* ---------- rows: stable ids for what each row stands for ---------- */
  const nodes = new Map();   // id -> { t: 'dir'|'file'|'more'|'dls', ws, host, path, key }
  const ids = new Map();
  let seq = 0;
  function idOf(n) {
    const k = `${n.t}\n${n.ws.id}\n${keyOf(n.host, n.path || '')}`;
    let id = ids.get(k);
    if (!id) {
      id = (++seq).toString(36);
      ids.set(k, id);
    }
    nodes.set(id, n);
    return `files|${id}`;
  }
  const nodeOf = (act) => nodes.get(String(act).split('|')[1]) || null;

  /* Where a workspace's files live: its folder on the Mac, and its folder on the VM when it runs there. Each row is
     named as Finder names a folder (the VM's home folder as "home"). */
  function placesOf(ws) {
    const out = [];
    if (ws.folder) out.push({ host: null, path: A.expand(ws.folder), label: baseName(A.expand(ws.folder)), where: '' });
    if (ws.host) {
      const typed = ws.hostFolder || '~';
      out.push({ host: ws.host, path: typed, label: typed === '~' ? 'home' : baseName(typed), where: 'on the VM' });
    }
    // A workspace that runs on this Mac can still have agents on the VM: their folders there are its VM files too.
    (ws.vmPlaces || []).filter((v) => !out.some((o) => o.host === v.host && o.path === v.path))
      .forEach((v) => out.push({ host: v.host, path: v.path, label: v.path === '~' ? 'home' : baseName(v.path), where: 'on the VM' }));
    return out;
  }
  /* The folder each VM window of a workspace works in: a team's lead pane's (teams.js polls it, an attach team like the
     VM's ccm included), else a terminal's own cwd as Flow started it. Kept in ws.vmPlaces, so they show at once after a
     restart and main lets their files open; a team not polled yet keeps the folder last seen for it. */
  function noteVmPlaces(ws) {
    if (ws.host && !ws.vmPlaces) return;
    const T = window.FlowTeams;
    const got = [];
    if (!ws.host) ws.windows.forEach((w) => {
      if (!w.host) return;
      const panes = T && T.members ? T.members(w) : [];
      const lead = panes.length ? panes.reduce((a, b) => (b.index < a.index ? b : a)) : null;
      const kept = (ws.vmPlaces || []).find((v) => v.win === w.id);
      const p = lead && lead.cwd ? lead.cwd : w.type === 'term' && !w.attach ? w.cwd || '~' : kept && kept.path;
      if (p && !got.some((g) => g.host === w.host && g.path === p)) got.push({ host: w.host, path: p, win: w.id });
    });
    if (JSON.stringify(got) === JSON.stringify(ws.vmPlaces || [])) return;
    if (got.length) ws.vmPlaces = got;
    else delete ws.vmPlaces;
    A.save();
  }
  /* What a workspace's pages downloaded. */
  const downloadsOf = (ws) => ws.downloads || [];
  const unfolded = (ws, key) => (ws.filesOpen || []).includes(key);
  function toggle(ws, key) {
    const list = ws.filesOpen || (ws.filesOpen = []);
    const i = list.indexOf(key);
    if (i >= 0) list.splice(i, 1);
    else list.push(key);
    A.renderSidebar();
    A.save();
  }

  /* The file a page shows, as keyOf(host, path), from its address flow-file://mac/<sig>/<path> or
     flow-file://vm/<sig>/<host>/<path>; null for any other page. */
  function fileOfPage(url) {
    const m = /^flow-file:\/\/(mac|vm)\/[^/]+\/(.*)$/i.exec(url || '');
    if (!m) return null;
    let parts;
    try {
      parts = m[2].split('/').filter(Boolean).map(decodeURIComponent);
    } catch (e) {
      if (e instanceof URIError) return null;
      throw e;
    }
    if (m[1].toLowerCase() === 'mac') return keyOf(null, '/' + parts.join('/'));
    const host = parts.shift();
    return host ? keyOf(host, '/' + parts.join('/')) : null;
  }

  let shownDirs = [];
  let frame = null;   // the folders one draw of the sidebar shows, gathered over its rows() calls (one per workspace)
  /* Whether a workspace has files to show. */
  function has(ws) {
    return placesOf(ws).length > 0 || downloadsOf(ws).length > 0;
  }
  /* The sidebar draws a workspace's files from these (add is its row maker; open, its open pages { w, i, url }). Folded
     places cost one row and no listing. A file open as a page is marked on its own row, as an open saved page is: ↗,
     and × closes it; it gets no row in browser, so nothing shows twice or moves when a file opens. */
  function rows(ws, add, open) {
    if (!flow.files) return;
    noteVmPlaces(ws);
    if (!frame) {
      frame = [];
      queueMicrotask(() => {
        shownDirs = frame;
        frame = null;
        sync();
      });
    }
    const want = [];
    const opened = new Map();
    (open || []).forEach((p) => { const k = fileOfPage(p.url); if (k && !opened.has(k)) opened.set(k, `${p.w.id}|${p.i}`); });
    const fileRow = (depth, host, p, label) => {
      const act = idOf({ t: 'file', ws, host, path: p });
      const at = opened.get(keyOf(host, p));
      add('files', depth, at ? '↗' : '', label, '', act, { drag: act, close: at || '' });
    };
    const tree = (host, dir, level) => {
      const depth = Math.min(level, DEEPEST);
      const L = listing(host, dir);
      // A VM folder that could not be listed stays watched: the VM side retries and says when it is back.
      if (L.ok || (host && L.ok === false)) want.push({ host, dir });
      const names = L.entries.filter((e) => !e.name.startsWith('.'));
      const list = L.all ? names : names.slice(0, SHOW);
      list.forEach((e) => {
        const p = join(L.path || dir, e.name);
        if (e.kind !== 'dir') {
          fileRow(depth, host, p, e.name);
          return;
        }
        const key = keyOf(host, p);
        const down = unfolded(ws, key);
        const sub = down ? listing(host, p) : null;
        const act = idOf({ t: 'dir', ws, host, path: p, key });
        add('files', depth, down ? '▾' : '▸', e.name, sub && sub.ok === false ? sub.error : '', act, { dim: !!(sub && sub.ok === false), drag: act });
        if (down) tree(host, p, level + 1);
      });
      // Past SHOW names a click draws the rest; past what main lists (5000) the folder opens in Finder.
      const more = names.length > list.length ? names.length - list.length : L.total - L.entries.length;
      if (more > 0) add('files', depth, '', `${more} more`, '', idOf({ t: 'more', ws, host, path: dir }), { dim: true });
    };
    placesOf(ws).forEach((pl) => {
      const key = keyOf(pl.host, pl.path);
      const down = unfolded(ws, key);
      const L = down ? listing(pl.host, pl.path) : null;
      const meta = [pl.where, L && L.ok === false ? L.error : ''].filter(Boolean).join(' · ');
      const act = idOf({ t: 'dir', ws, host: pl.host, path: pl.path, key });
      add('files', 0, down ? '▾' : '▸', pl.label, meta, act, { dim: !!(L && L.ok === false), drag: act });
      if (down) tree(pl.host, pl.path, 1);
    });
    const dls = downloadsOf(ws);
    if (dls.length) {
      checkDownloads(ws);
      const key = 'downloads';
      const down = unfolded(ws, key);
      add('files', 0, down ? '▾' : '▸', 'downloads', dls.length, idOf({ t: 'dls', ws, host: null, path: '', key }));
      if (down) {
        dls.forEach((d) => fileRow(1, null, d.file, baseName(d.file)));
        [...new Set(dls.map((d) => d.file.slice(0, d.file.lastIndexOf('/')) || '/'))].forEach((dir) => want.push({ host: null, dir, downloads: true }));
      }
    }
    frame.push(...want);
  }

  /* ---------- a workspace's own folder, for its heading's "folder" item ---------- */
  /* The folder in use there, as shown (on the VM as typed). */
  function folderOf(ws) {
    if (ws.host) return ws.hostFolder || '~';
    return A.tilde(A.expand(ws.folder || '~'));
  }
  /* On a Mac workspace the Mac's folder picker chooses it; false when nothing was chosen, or on the VM, whose folders
     the picker cannot browse (the item types one there: setFolder). */
  async function pickFolder(ws) {
    if (!ws || ws.host) return false;
    const p = await flow.pickFolder(A.expand(ws.folder || '~'));
    if (!p) return false;
    ws.folder = A.tilde(p);
    A.renderSidebar();
    A.save();
    return true;
  }
  /* A typed folder: on the VM as the VM's shells read it ('~/x', 'x' from the home folder, '/x'); on the Mac only
     '~', '~/x' or '/x'. '' on the VM goes back to its home folder. */
  function setFolder(ws, typed) {
    if (!ws || typeof typed !== 'string') return false;
    const v = typed.trim();
    if (!ws.host && !(v === '~' || v.startsWith('~/') || v.startsWith('/'))) return false;
    if (ws.host) { if (v) ws.hostFolder = v; else delete ws.hostFolder; }
    else ws.folder = v;
    A.renderSidebar();
    A.save();
    return true;
  }

  /* ---------- downloads: each finished one is kept in the workspace whose page downloaded it ---------- */
  function downloaded(ws, d) {
    if (!ws || !d || d.state !== 'completed' || !d.file) return;
    const list = ws.downloads || (ws.downloads = []);
    const i = list.findIndex((x) => x.file === d.file);
    if (i >= 0) list.splice(i, 1);
    list.unshift({ file: d.file, url: d.url || '', at: Date.now() });
    checked.set(ws, list.map((x) => x.file).join('\n'));
    A.renderSidebar();
    A.save();
  }
  /* A download moved or trashed in Finder leaves the list. Checked when the list changes or the window comes back. */
  const checked = new WeakMap();   // ws -> the downloads it was checked with
  function checkDownloads(ws) {
    const sig = ws.downloads.map((x) => x.file).join('\n');
    if (checked.get(ws) === sig) return;
    checked.set(ws, sig);
    const files = ws.downloads.map((x) => x.file);
    flow.files.exist(files).then((there) => {
      const gone = new Set(files.filter((_f, i) => !there[i]));
      if (!gone.size) return;
      ws.downloads = (ws.downloads || []).filter((x) => !gone.has(x.file));
      checked.set(ws, ws.downloads.map((x) => x.file).join('\n'));
      A.renderSidebar();
      A.save();
    }, (e) => {
      checked.delete(ws);
      console.error(`files: could not check the downloads of ${ws.name}`, e);
    });
  }

  /* ---------- watching: the folders shown in the sidebar, while it shows them ---------- */
  let watching = '[[],[]]', syncing = false;
  function syncSoon() {
    if (syncing) return;
    syncing = true;
    queueMicrotask(() => { syncing = false; sync(); });
  }
  /* The files a page tab shows in the workspace on screen (on this Mac or the VM): main re-renders such a tab when its file
     changes. Not a pdf: its viewer would start again at the first page. */
  const PDF_RE = /\.pdf$/i;
