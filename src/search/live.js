'use strict';
// Everything Flow can take the owner to besides transcripts, for the search index worker (sessions-index.js): its
// workspaces and sub-workspaces, windows, notes (note windows, an agent's or a page's ✎ note, an ended agent's note),
// pages (their records, and their text once a page has loaded), files Flow opened, and the scrollback of open
// terminals. Each source gives units ({ key, kind, text, where, title, at }); a unit keeps its number while its key and
// text stay the same, so a note edited in one paragraph re-embeds that paragraph only. All of it is small next to the
// transcripts and lives in memory, searched as one lowercased string; live.json keeps the numbers (and what only a
// loaded page could say) across restarts.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');
const { key: pageKey } = require('../page-key');

const MAX_UNIT = 1000;
const FILE_MAX = 8 * 1024 * 1024;
const SCROLL_MAX = 4 * 1024 * 1024;
const PAGE_MAX = 512 * 1024;
const SCROLL_EVERY = 5000;
const SCROLL_AGAIN = 15000;
const FILES_EVERY = 30000;
const BINARY_EXT = /\.(?:png|jpe?g|gif|webp|heic|ico|bmp|tiff?|pdf|zip|gz|tgz|bz2|xz|7z|dmg|pkg|app|exe|dll|so|dylib|node|wasm|mp[34]|m4a|mov|avi|mkv|wav|aiff?|flac|ogg|webm|ttf|otf|woff2?|sqlite|db|bin|onnx|pt|safetensors)$/i;

const lower = (s) => s.replace(/[A-Z]+/g, (m) => m.toLowerCase());
const hashOf = (s) => crypto.createHash('sha1').update(s).digest('base64url').slice(0, 12);
const oneLine = (s) => String(s || '').replace(/\s+/g, ' ').trim();
const bytes = (s) => Buffer.byteLength(s);
const sanitize = (id) => String(id == null ? '' : id).replace(/[^A-Za-z0-9_-]/g, '');

/* Lines (1-based numbers from first) grouped into units of at most MAX_UNIT bytes. blankBreaks: a blank line ends a
   unit (notes, by paragraph); otherwise lines run on until the unit is full (files). A line longer than a unit is cut. */
function group(lines, first, blankBreaks) {
  const out = [];
  let cur = [];
  let at = 0;
  let size = 0;
  const end = () => {
    if (cur.some((l) => l.trim())) out.push({ line: at, text: cur.join('\n') });
    cur = [];
    size = 0;
  };
  lines.forEach((raw, i) => {
    const n = first + i;
    if (blankBreaks && !raw.trim()) {
      end();
      return;
    }
    let l = raw;
    while (bytes(l) > MAX_UNIT) {
      end();
      let cut = Math.min(l.length, MAX_UNIT);
      while (bytes(l.slice(0, cut)) > MAX_UNIT) cut = Math.floor(cut * 0.9);
      const sp = l.lastIndexOf(' ', cut);
      if (sp > cut * 0.6) cut = sp;
      out.push({ line: n, text: l.slice(0, cut) });
      l = l.slice(cut).replace(/^ /, '');
    }
    const b = bytes(l) + 1;
    if (cur.length && size + b > MAX_UNIT) end();
    if (!cur.length) at = n;
    cur.push(l);
    size += b;
  });
  end();
  return out;
}

/* Scrollback lines cut where the content says (a line whose hash ends a piece), so lines trimmed off the top or added
   at the bottom change only the first or last piece and the rest keep their keys. */
function scrollPieces(lines) {
  const out = [];
  let cur = [];
  let at = 1;
  let size = 0;
  const end = () => {
    if (cur.some((l) => l.trim())) out.push({ line: at, text: cur.join('\n') });
    cur = [];
    size = 0;
  };
  lines.forEach((raw, i) => {
    let l = raw.replace(/\s+$/, '');
    if (bytes(l) > MAX_UNIT) l = l.slice(0, MAX_UNIT / 2);
    if (cur.length && size + bytes(l) + 1 > MAX_UNIT) end();
    if (!cur.length) at = i + 1;
    cur.push(l);
    size += bytes(l) + 1;
    if (size >= 300 && crypto.createHash('md5').update(l).digest()[0] % 6 === 0) end();
  });
  end();
  return out;
}

/* Up to 70 characters before pos and 150 after, on one line, with … where the text goes on. */
function excerpt(text, pos, len) {
  const flat = (s) => s.replace(/\s+/g, ' ');
  const p = Math.max(0, Math.min(pos || 0, text.length));
  const from = Math.max(0, p - 70);
  const to = Math.min(text.length, p + (len || 0) + 150);
  const a = flat(text.slice(from, p)).replace(/^\S*\s/, from > 0 ? '' : '$&');
  return `${from > 0 ? '…' : ''}${from > 0 ? a : flat(text.slice(0, p))}${flat(text.slice(p, to))}${to < text.length ? '…' : ''}`.trim();
}

/* The local path or VM place a flow-file: address names (its key, so without the signature). */
function fileOfUrl(url) {
  const k = pageKey(url);
  const m = /^flow-file:\/\/(mac|vm\/([^/]+))\/(.*)$/.exec(k || '');
  if (!m) return null;
  const parts = m[3].split('/').map((x) => {
    try {
      return decodeURIComponent(x);
    } catch (e) {
      return x;
    }
  });
  return { host: m[2] ? decodeURIComponent(m[2]) : null, path: `/${parts.join('/')}`, key: k };
}

class Live {
  /* gen: the index's generation; numbers saved under another one are given again. nextNo(): a new unit number (shared
     with the transcripts). onAdded(nos), onDropped(nos), onIndexed(kind, count). */
  constructor({ dir, gen, nextNo, onAdded, onDropped, onIndexed }) {
    this.file = path.join(dir, 'live.json');
    this.gen = gen;
    this.tmp = `${this.file}.${process.pid}.tmp`;
    this.nextNo = nextNo;
    this.onAdded = onAdded;
    this.onDropped = onDropped;
    this.onIndexed = onIndexed;
    this.units = new Map();     // no -> unit
    this.bySrc = new Map();     // source -> Map(key -> no)
    this.ghosts = new Map();    // source -> Map(key -> no): scrollback numbers from the last run, until captured again
    this.opened = [];           // [{ path, at }]: files opened in their own app
    this.state = { file: '', mtimeMs: 0, size: 0, doc: null };
    this.pageWins = new Map();  // page key -> [{ ws, winId }]
    this.terms = new Map();     // tmux session name -> { ws, winId }
    this.files = new Map();     // path -> { size, mtimeMs, host, from }
    this.panes = new Map();     // pane id -> { activity, at, winId }
    this.big = null;
    this.dirty = false;
    this.savedAt = 0;
    this.load();
  }

  load() {
    let o = null;
    try {
      o = JSON.parse(fs.readFileSync(this.file, 'utf8'));
    } catch (e) {
      if (e.code !== 'ENOENT') console.warn(`[flow] search index: starting the live sources over, ${this.file} was unreadable: ${e.message}`);
    }
    if (!o || o.v !== 1) return;
    const again = o.gen !== this.gen;
    if (again) this.dirty = true;
    for (const x of o.units || []) {
      if (!x || typeof x.no !== 'number' || typeof x.key !== 'string' || typeof x.src !== 'string') continue;
      const u = again ? { ...x, no: this.nextNo() } : x;
      if (u.text == null) {
        if (!this.ghosts.has(u.src)) this.ghosts.set(u.src, new Map());
        this.ghosts.get(u.src).set(u.key, u.no);
        continue;
      }
      this.units.set(u.no, { ...u });
      if (!this.bySrc.has(u.src)) this.bySrc.set(u.src, new Map());
      this.bySrc.get(u.src).set(u.key, u.no);
    }
    this.opened = Array.isArray(o.opened) ? o.opened.filter((x) => x && typeof x.path === 'string') : [];
  }

  /* Written at most every 10 s while something changed; scrollback keeps only its keys (its text is read again). */
  save(force) {
    if (!this.dirty || (!force && Date.now() - this.savedAt < 10000)) return;
    this.dirty = false;
    this.savedAt = Date.now();
    const units = [];
    for (const u of this.units.values()) {
      units.push(u.src.startsWith('scroll:') ? { no: u.no, key: u.key, src: u.src } : u);
    }
    for (const [src, m] of this.ghosts) for (const [key, no] of m) units.push({ no, key, src });
    fs.writeFileSync(this.tmp, JSON.stringify({ v: 1, gen: this.gen, units, opened: this.opened }));
    fs.renameSync(this.tmp, this.file);
  }

  /* Puts a source's units in place of what it had: a unit with the same key and text keeps its number. */
  replace(src, list, kind) {
    const old = this.bySrc.get(src) || new Map();
    const ghost = this.ghosts.get(src);
    const next = new Map();
    const added = [];
    const dropped = [];
    const seen = new Map();
    for (const u of list) {
      let k = u.key;
      const c = seen.get(k) || 0;
      seen.set(k, c + 1);
      if (c) k = `${k}#${c}`;
      let no = old.has(k) ? old.get(k) : ghost && ghost.has(k) ? ghost.get(k) : null;
      const prev = no != null ? this.units.get(no) : null;
      if (prev && prev.text === u.text) {
        prev.where = u.where;
        prev.title = u.title;
        prev.at = u.at || 0;
        prev.line = u.line;
      } else if (no != null && !prev && ghost && ghost.get(k) === no) {
        this.units.set(no, { ...u, key: k, no, src });
        ghost.delete(k);
      } else {
        if (prev) {
          dropped.push(no);
          this.units.delete(no);
        }
        no = this.nextNo();
        this.units.set(no, { ...u, key: k, no, src });
        added.push(no);
      }
      next.set(k, no);
    }
    for (const [k, no] of old) {
      if (next.has(k)) continue;
      this.units.delete(no);
      dropped.push(no);
    }
    if (next.size) this.bySrc.set(src, next);
    else this.bySrc.delete(src);
    if (added.length || dropped.length) {
      this.big = null;
      this.dirty = true;
      if (dropped.length) this.onDropped(dropped);
      if (added.length) this.onAdded(added);
      this.onIndexed(kind, added.length);
    }
    return { added: added.length, dropped: dropped.length };
  }

  /* Scrollback numbers not found again after every open terminal was read once. */
  dropGhosts() {
    const nos = [];
    for (const m of this.ghosts.values()) nos.push(...m.values());
    this.ghosts.clear();
    if (nos.length) {
      this.dirty = true;
      this.onDropped(nos);
    }
  }

  // ---------- Flow's state: workspaces, windows, notes, pages ----------

  /* Reads flow-state.json when it changed. */
  readState(file) {
    let st;
    try {
      st = fs.statSync(file);
    } catch (e) {
      if (e.code === 'ENOENT') return false;
      throw e;
    }
    if (this.state.file === file && st.mtimeMs === this.state.mtimeMs && st.size === this.state.size) return false;
    let doc;
    try {
      doc = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (e) {
      // the store writes it by rename, so a bad read is a file that is not Flow's; read it again when it changes
      console.warn(`[flow] search index: could not read ${file}: ${e.message}`);
      Object.assign(this.state, { file, mtimeMs: st.mtimeMs, size: st.size });
      return false;
    }
    Object.assign(this.state, { file, mtimeMs: st.mtimeMs, size: st.size, doc });
    this.fromState(doc);
    return true;
  }

  fromState(doc) {
    const ws = Array.isArray(doc && doc.ws) ? doc.ws.filter((w) => w && w.id) : [];
    const pages = doc && doc.pages && typeof doc.pages === 'object' ? doc.pages : {};
    const units = [];
    const notes = [];
    const pageWins = new Map();
    const terms = new Map();
    const files = new Map();
    const addFile = (f, from) => {
      if (f && f.path && !files.has(f.path)) files.set(f.path, { host: f.host || null, from });
    };
    const winOfPage = (k, v) => {
      if (!k) return;
      if (!pageWins.has(k)) pageWins.set(k, []);
      if (!pageWins.get(k).some((x) => x.winId === v.winId)) pageWins.get(k).push(v);
    };
    const noteUnits = (text, title, where, key) => {
      const lines = String(text || '').split('\n');
      for (const p of group(lines, 1, true)) {
        notes.push({ key: `${key}:${hashOf(p.text)}`, kind: 'note', text: p.text, line: p.line, where: { ...where, line: p.line }, title, at: 0 });
      }
    };
    for (const w of ws) {
      const wsName = String(w.name || w.id);
      const zones = Array.isArray(w.zones) ? w.zones.filter((z) => z && z.id) : [];
      units.push({ key: `ws:${w.id}`, kind: 'window', text: [wsName, w.folder ? `folder ${w.folder}` : '', zones.length ? `spaces: ${zones.map((z) => z.name || z.id).join(', ')}` : ''].filter(Boolean).join('\n'),
        where: { kind: 'window', ws: w.id }, title: `workspace ${wsName}`, at: 0 });
      for (const z of zones) {
        units.push({ key: `zone:${w.id}:${z.id}`, kind: 'window', text: [String(z.name || z.id), z.folder ? `folder ${z.folder}` : '', `in ${wsName}`].filter(Boolean).join('\n'),
          where: { kind: 'window', ws: w.id, zone: z.id }, title: `${wsName} › ${z.name || z.id}`, at: 0 });
      }
      const wsNotes = Array.isArray(w.notes) ? w.notes.filter((n) => n && n.id) : [];
      const noteById = new Map(wsNotes.map((n) => [n.id, n]));
      for (const n of wsNotes) {
        if (n.kind === 'note') {
          const title = oneLine(n.title) || oneLine(String(n.body || '').split('\n').find((l) => l.trim()) || '') || 'untitled';
          if (n.titleSet && oneLine(n.title)) notes.push({ key: `notetitle:${w.id}:${n.id}`, kind: 'note', text: oneLine(n.title), line: 1, where: { kind: 'note', ws: w.id, noteId: n.id, line: 1 }, title, at: 0 });
          noteUnits(n.body, title, { kind: 'note', ws: w.id, noteId: n.id }, `note:${w.id}:${n.id}`);
        } else if (n.kind === 'page' && n.url) {
          const k = pageKey(n.url);
          if (k && !pages[k]) units.push({ key: `page:${k}`, kind: 'page', text: [oneLine(n.title), n.url].filter(Boolean).join('\n'), where: { kind: 'page', url: n.url, text: '' }, title: oneLine(n.title) || n.url, at: 0, pageKey: k });
          if (k && String(n.body || '').trim()) noteUnits(n.body, oneLine(n.title) || n.url, { kind: 'note', ws: w.id, noteId: `page:${k}`, url: n.url }, `pagebody:${w.id}:${n.id}`);
          addFile(fileOfUrl(n.url), 'page');
        }
      }
      for (const [list, closed] of [[w.windows, false], [w.closed, true]]) {
        for (const x of Array.isArray(list) ? list : []) {
          if (!x || !x.id) continue;
          const isTerm = x.type === 'term' || x.type === 'team';
          let title = oneLine(x.title) || oneLine(x.label);
          const lines = [];
          if (x.type === 'page') {
            const n = noteById.get(x.noteId);
            const tabs = Array.isArray(x.tabs) && x.tabs.length ? x.tabs.filter((t) => t && t.url) : n && n.url ? [{ url: n.url, title: n.title }] : [];
            if (!title) title = oneLine((tabs[x.tab || 0] || tabs[0] || {}).title) || oneLine(n && n.title) || 'page';
            for (const t of tabs) {
              lines.push([oneLine(t.title), t.url].filter(Boolean).join(' '));
              if (!closed) winOfPage(pageKey(t.url), { ws: w.id, winId: x.id });
              addFile(fileOfUrl(t.url), 'page');
            }
          } else if (x.type === 'note') {
            const n = noteById.get(x.noteId);
            if (!title) title = oneLine(n && n.title) || 'note';
          } else if (isTerm) {
            if (!title) title = x.type === 'team' ? 'team' : 'terminal';
            lines.push([x.cmd || '', x.cwd ? `in ${x.cwd}` : '', x.host ? `on ${x.host}` : '', x.attach ? `tmux ${x.attach}` : ''].filter(Boolean).join(' '));
            if (!closed && !x.host) terms.set(`flow_${sanitize(x.id)}`, { ws: w.id, winId: x.id, title });
            if (String(x.note || '').trim()) noteUnits(x.note, title, { kind: 'note', ws: w.id, noteId: `win:${x.id}` }, `winnote:${w.id}:${x.id}`);
          } else if (x.type === 'files') {
            if (!title) title = 'files';
          }
          units.push({ key: `win:${w.id}:${x.id}`, kind: 'window', text: [title, ...lines, closed ? 'closed' : ''].filter(Boolean).join('\n'),
            where: { kind: 'window', ws: w.id, winId: x.id, ...(x.zone ? { zone: x.zone } : {}), ...(closed ? { closed: true } : {}) }, title, at: 0,
            ...(x.sessionId ? { sessionId: String(x.sessionId).toLowerCase() } : {}) });
        }
      }
      const sn = w.sessionNotes && typeof w.sessionNotes === 'object' ? w.sessionNotes : {};
      for (const [sid, text] of Object.entries(sn)) noteUnits(text, `note of ${sid.slice(0, 8)}`, { kind: 'note', ws: w.id, noteId: `session:${sid}` }, `sessnote:${w.id}:${sid}`);
      for (const s of Array.isArray(w.saved) ? w.saved : []) {
        const k = s && pageKey(s.url);
        if (k && !pages[k]) units.push({ key: `page:${k}`, kind: 'page', text: [oneLine(s.title), s.url].filter(Boolean).join('\n'), where: { kind: 'page', url: s.url, text: '' }, title: oneLine(s.title) || s.url, at: s.at || 0, pageKey: k });
        if (s) addFile(fileOfUrl(s.url), 'saved');
      }
      for (const d of Array.isArray(w.downloads) ? w.downloads : []) if (d && d.file) addFile({ path: d.file, host: null }, 'download');
    }
    for (const [k, r] of Object.entries(pages)) {
      if (!r || r.gone || !r.url) continue;
      const name = oneLine(r.name) || oneLine(r.title);
      units.push({ key: `page:${k}`, kind: 'page', text: [name, oneLine(r.title) !== name ? oneLine(r.title) : '', r.url, oneLine(r.about)].filter(Boolean).join('\n'),
        where: { kind: 'page', url: r.url, text: '' }, title: name || r.url, at: r.at || 0, pageKey: k });
      if (String(r.note || '').trim()) noteUnits(r.note, name || r.url, { kind: 'note', noteId: `page:${k}`, url: r.url }, `pagenote:${k}`);
      addFile(fileOfUrl(r.url), 'page');
    }
    for (const o of this.opened) addFile({ path: o.path, host: null }, 'opened');
    // a page's units name a file Flow opened as a page: its where is the file's
    for (const u of units) {
      const f = u.kind === 'page' && fileOfUrl(u.where.url);
      if (f) Object.assign(u, { kind: 'file', where: { kind: 'file', path: f.path, line: 1, ...(f.host ? { host: f.host } : {}) } });
    }
    this.pageWins = pageWins;
    this.terms = terms;
    this.wsNames = new Map(ws.map((w) => [w.id, String(w.name || w.id)]));
    for (const [p, f] of files) if (!this.files.has(p)) this.files.set(p, { size: -1, mtimeMs: -1, host: f.host, from: f.from });
    for (const p of [...this.files.keys()]) {
      if (files.has(p)) continue;
      this.files.delete(p);
      this.replace(`file:${p}`, [], 'file');
    }
    const a = this.replace('state', units, 'window');
    const b = this.replace('notes', notes, 'note');
    return a.added + b.added;
  }

  // ---------- pages: their text, from main once a page has loaded ----------

  pageText({ url, title, text, at }) {
    const k = pageKey(url);
    if (!k) return 0;
    const body = String(text || '').slice(0, PAGE_MAX);
    const f = fileOfUrl(url);
    const lines = body.split('\n');
    if (f && f.host) {
      // a VM file shown as a page: its lines are the file's (a text file is shown as it is)
      const list = group(lines, 1, false).map((p) => ({ key: `vmfile:${k}:${hashOf(p.text)}`, kind: 'file', text: p.text, line: p.line,
        where: { kind: 'file', host: f.host, path: f.path, line: p.line }, title: path.basename(f.path), at: at || Date.now() }));
      return this.replace(`vmfile:${k}`, list, 'file').added;
    }
    if (f) return 0;   // a file on this Mac is read from the file itself, with its line numbers
    const name = oneLine(title) || url;
    const list = group(lines.map((l) => l.replace(/\s+$/, '')), 1, true).map((p) => ({ key: `pagetext:${k}:${hashOf(p.text)}`, kind: 'page', text: p.text, line: p.line,
      where: { kind: 'page', url, text: '' }, title: name, at: at || Date.now(), pageKey: k }));
    return this.replace(`pagetext:${k}`, list, 'page').added;
  }

  fileOpened(p) {
    if (typeof p !== 'string' || !p.startsWith('/')) return;
    this.opened = [{ path: p, at: Date.now() }, ...this.opened.filter((x) => x.path !== p)].slice(0, 500);
    this.dirty = true;
    if (!this.files.has(p)) this.files.set(p, { size: -1, mtimeMs: -1, host: null, from: 'opened' });
  }

  // ---------- files Flow opened: read from disk, by lines ----------

  async readFiles() {
    let added = 0;
    for (const [p, f] of this.files) {
      if (f.host) {
        // a VM file has no copy here: its name and place are a unit, its lines come with its page (pageText)
        added += this.replace(`file:${p}@${f.host}`, [{ key: `vmname:${f.host}:${p}`, kind: 'file', text: `${path.basename(p)}\n${p} on ${f.host}`, line: 1,
          where: { kind: 'file', host: f.host, path: p, line: 1 }, title: path.basename(p), at: 0 }], 'file').added;
        continue;
      }
      let st;
      try {
        st = await fs.promises.stat(p);
      } catch (e) {
        if (e.code !== 'ENOENT' && e.code !== 'ENOTDIR' && e.code !== 'EACCES' && e.code !== 'EPERM') throw e;
        if (f.size !== -2) {
          f.size = -2;
          added += this.replace(`file:${p}`, [], 'file').added;
        }
        continue;
      }
      if (st.size === f.size && st.mtimeMs === f.mtimeMs) continue;
      f.size = st.size;
      f.mtimeMs = st.mtimeMs;
      const name = { key: `fname:${p}`, kind: 'file', text: `${path.basename(p)}\n${p}`, line: 1, where: { kind: 'file', path: p, line: 1 }, title: path.basename(p), at: st.mtimeMs };
      let list = [name];
      if (st.isFile() && st.size <= FILE_MAX && !BINARY_EXT.test(p)) {
        let data;
        try {
          data = await fs.promises.readFile(p);
        } catch (e) {
          if (e.code !== 'ENOENT' && e.code !== 'EACCES' && e.code !== 'EPERM') throw e;
          data = null;
        }
        if (data && data.subarray(0, 8192).indexOf(0) < 0) {
          list = list.concat(group(data.toString('utf8').split('\n'), 1, false).map((g) => ({ key: `file:${p}:${hashOf(g.text)}`, kind: 'file', text: g.text, line: g.line,
            where: { kind: 'file', path: p, line: g.line }, title: path.basename(p), at: st.mtimeMs })));
        }
      }
      added += this.replace(`file:${p}`, list, 'file').added;
    }
    return added;
  }

  /* A file's text sent by the machine it is on ({ path, text, mtimeMs }), as readFiles reads one here. */
  fileText(o) {
    if (!o || typeof o.path !== 'string' || typeof o.text !== 'string') throw new Error('file needs { path, text } and may have mtimeMs');
    const p = o.path;
    const at = Number(o.mtimeMs) || Date.now();
    const list = [{ key: `fname:${p}`, kind: 'file', text: `${path.basename(p)}\n${p}`, line: 1, where: { kind: 'file', path: p, line: 1 }, title: path.basename(p), at }]
      .concat(group(o.text.slice(0, FILE_MAX).split('\n'), 1, false).map((g) => ({ key: `file:${p}:${hashOf(g.text)}`, kind: 'file', text: g.text, line: g.line,
        where: { kind: 'file', path: p, line: g.line }, title: path.basename(p), at })));
    return this.replace(`filetext:${p}`, list, 'file').added;
  }

  // ---------- terminal scrollback (Flow's tmux server) ----------

  /* eager: read every pane whose output changed (a question is being asked), not only those not read for a while. */
  async readScroll(tmux, eager) {
    if (!tmux || !tmux.bin || !tmux.socket) return 0;
    const run = (args) => new Promise((resolve) => {
      execFile(tmux.bin, ['-u', '-L', tmux.socket, ...args], { maxBuffer: 64 * 1024 * 1024, encoding: 'utf8' }, (err, stdout, stderr) => resolve({ err, stdout, stderr }));
    });
    const ls = await run(['list-panes', '-a', '-F', '#{session_name}\t#{pane_id}\t#{window_activity}\t#{history_size}']);
    if (ls.err) {
      if (/no server running|error connecting|No such file/i.test(ls.stderr || '')) {
        this.scrolled = true;
        return 0;
      }
      throw new Error(`tmux list-panes: ${(ls.stderr || ls.err.message).trim()}`);
    }
    const live = new Set();
    let added = 0;
    const now = Date.now();
    for (const line of ls.stdout.split('\n')) {
      const [sess, pane, activity, hist] = line.split('\t');
      const t = this.terms.get(sess);
      if (!t || !pane) continue;
      live.add(pane);
      const p = this.panes.get(pane);
      const stamp = `${activity}:${hist}`;
      if (p && (p.stamp === stamp || (!eager && now - p.at < SCROLL_AGAIN))) continue;
      const c = await run(['capture-pane', '-p', '-J', '-S', '-', '-E', '-', '-t', pane]);
      if (c.err) continue;   // the pane closed between the list and the capture
      this.panes.set(pane, { stamp, at: now, winId: t.winId });
      added += this.scrollOf(pane, t, c.stdout, now);
    }
    for (const pane of [...this.panes.keys()]) {
      if (live.has(pane)) continue;
      this.panes.delete(pane);
      this.replace(`scroll:${pane}`, [], 'scroll');
    }
    for (const src of [...this.bySrc.keys()]) {
      if (src.startsWith('scroll:') && !live.has(src.slice(7))) this.replace(src, [], 'scroll');
    }
    if (!this.scrolled) {
      this.scrolled = true;
      this.dropGhosts();
    }
    return added;
  }

  /* A terminal's scrollback (tmux capture-pane -p -J -S -) as units of pane, of window t ({ ws, winId, title }). */
  scrollOf(pane, t, captured, at) {
    let text = String(captured).replace(/\s+$/, '');
    if (bytes(text) > SCROLL_MAX) text = text.slice(-SCROLL_MAX);
    const list = scrollPieces(text.split('\n')).map((s) => ({ key: `scroll:${t.winId}:${hashOf(s.text)}`, kind: 'scroll', text: s.text, line: s.line,
      where: { kind: 'scroll', ws: t.ws, winId: t.winId, pane, line: s.line }, title: t.title, at }));
    return this.replace(`scroll:${pane}`, list, 'scroll').added;
  }

  /* A capture sent with a question by the machine the terminal is on ({ ws, winId, pane, title, text }). */
  scrollText(o) {
    if (!o || typeof o.winId !== 'string' || typeof o.text !== 'string') throw new Error('scroll needs { winId, text } and may have ws, pane, title');
    return this.scrollOf(String(o.pane || o.winId), { ws: o.ws || '', winId: o.winId, title: String(o.title || '') }, o.text, Date.now());
  }

  // ---------- search ----------

  /* One lowercased string of every unit, rebuilt when a unit changed: a term is found with one indexOf pass. */
  text() {
    if (this.big) return this.big;
    const parts = [];
    const starts = [];
    const nos = [];
    let at = 0;
    for (const u of this.units.values()) {
      starts.push(at);
      nos.push(u.no);
      const lc = lower(u.text);
      parts.push(lc);
      at += lc.length + 1;
    }
    this.big = { s: parts.join('\u0000'), starts, nos };
    return this.big;
  }

  /* For each unit with any of the terms at the start of a word: hits per term and where the first was. */
  hits(terms, allow) {
    const { s, starts, nos } = this.text();
    const found = new Map();
    terms.forEach((t, k) => {
      if (!t) return;
      let i = s.indexOf(t);
      let r = 0;
      while (i >= 0) {
        let lo = r;
        let hi = starts.length - 1;
        while (lo < hi) {
          const mid = (lo + hi + 1) >> 1;
          if (starts[mid] <= i) lo = mid;
          else hi = mid - 1;
        }
        r = lo;
        const no = nos[r];
        const u = this.units.get(no);
        const prev = i > starts[r] ? s.charCodeAt(i - 1) : 32;
        const atWordStart = !/[\p{L}\p{N}_]/u.test(String.fromCharCode(prev));
        if (u && atWordStart && (!allow || allow(u.kind))) {
          let h = found.get(no);
          if (!h) found.set(no, (h = { no, tf: new Array(terms.length).fill(0), first: -1 }));
          h.tf[k] += 1;
          if (h.first < 0) h.first = i - starts[r];
        }
        i = s.indexOf(t, i + t.length);
      }
    });
    return found;
  }

  get(no) {
    return this.units.get(no) || null;
  }
}

module.exports = { Live, excerpt };
