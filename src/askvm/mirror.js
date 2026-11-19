'use strict';
// The VM's copy of each Mac transcript (ASK.md Addendum D): the lines the Mac's sender reduced (askvm/reduce.js), each
// written at its own byte offset of the Mac file, with holes where the Mac's lines stayed on the Mac. Offsets read
// here are the Mac's, so the index, the records and the fork tree, which read these files as they read
// ~/.claude/projects, name the exact places on the Mac. A line is written with the newline before it (the end of the
// Mac line before it), so every reader sees it start a line; what lies between is NUL bytes, which none of them takes
// for a line.
//
// Layout: <dir>/claude/projects/<folder>/<uuid>.jsonl for Claude Code, <dir>/codex/<sessions|archived_sessions>/...
// for Codex, as under ~/.claude and ~/.codex on the Mac. files.json keeps, per file, the Mac file's inode and how far
// it is copied (one past its last complete line); a file is only ever written forward, and one the Mac rewrote is
// made again from the start as a new file (new inode), so readers that follow a file by its inode start over.

const fs = require('fs');
const path = require('path');

const KINDS = { claude: 'claude/projects', codex: 'codex' };
const CLAUDE_REL = /^[^/\0]+\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.jsonl$/i;
const CODEX_REL = /^(?:sessions|archived_sessions)\/(?:[^/\0]+\/)*rollout-[^/\0]*\.jsonl$/;
const GAP = 4096;          // lines closer than a disk block go in one write
const OPEN_MAX = 64;
const SAVE_MS = 1000;

function relOk(kind, rel) {
  if (typeof rel !== 'string' || rel.length > 1024 || rel.split('/').some((p) => p === '' || p === '.' || p === '..')) return false;
  return kind === 'claude' ? CLAUDE_REL.test(rel) : kind === 'codex' ? CODEX_REL.test(rel) : false;
}

class Mirror {
  constructor({ dir, log = (t) => console.warn(`[flow-ask] ${t}`) }) {
    this.dir = dir;
    this.log = log;
    this.stateFile = path.join(dir, 'files.json');
    this.files = {};
    this.fds = new Map();      // key -> fd, oldest first
    this.chains = new Map();   // key -> promise of its last write
    this.saveTimer = null;
    fs.mkdirSync(path.join(dir, KINDS.claude), { recursive: true });
    fs.mkdirSync(path.join(dir, KINDS.codex), { recursive: true });
    try {
      const o = JSON.parse(fs.readFileSync(this.stateFile, 'utf8'));
      if (o && typeof o.files === 'object') this.files = o.files;
    } catch (e) {
      if (e.code !== 'ENOENT') log(`mirror: starting over from the files themselves (${this.stateFile}: ${e.message})`);
    }
    // what is on disk wins: a file shorter than its record (a crash before its last write landed) is copied on from there
    for (const [key, f] of Object.entries(this.files)) {
      const [kind, ...rest] = key.split(':');
      let st = null;
      try {
        st = fs.statSync(this.pathOf(kind, rest.join(':')));
      } catch (e) {
        if (e.code !== 'ENOENT') throw e;
      }
      if (!st) delete this.files[key];
      else if (st.size < f.to) f.to = st.size;
    }
  }

  /* Where the copy of a Mac file lives here (kind 'claude' | 'codex', rel: under ~/.claude/projects or ~/.codex). */
  pathOf(kind, rel) {
    if (!relOk(kind, rel)) throw Object.assign(new Error(`not a transcript path: ${kind} ${String(rel).slice(0, 200)}`), { status: 400 });
    return path.join(this.dir, KINDS[kind], rel);
  }

  /* The roots the index and the tree read (sessions.setRoots). */
  roots(host) {
    return [{ dir: path.join(this.dir, 'claude'), codex: path.join(this.dir, 'codex'), host }];
  }

  /* Mirror path -> { kind, rel }, or null for a path that is not a copy. */
  relOf(p) {
    for (const [kind, sub] of Object.entries(KINDS)) {
      const top = path.join(this.dir, sub) + path.sep;
      if (typeof p === 'string' && p.startsWith(top)) return { kind, rel: p.slice(top.length) };
    }
    return null;
  }

  /* How far each listed Mac file is copied: [{ kind, rel, to }], 0 for one not here or another file now (inode). */
  have(list) {
    return (Array.isArray(list) ? list : []).map((x) => {
      const key = `${x.kind}:${x.rel}`;
      const f = relOk(x.kind, x.rel) ? this.files[key] : null;
      return { kind: x.kind, rel: x.rel, to: f && (x.ino == null || f.ino === x.ino) ? f.to : 0 };
    });
  }

  /* Applies one push for a file: { kind, rel, ino, from, to, lines: [[offset, text], ...] } or { kind, rel, gone }.
     -> { to } once copied, or { need } when `from` is not where this copy stops (the sender reads again from there). */
  write(p) {
    const key = `${p.kind}:${p.rel}`;
    const file = this.pathOf(p.kind, p.rel);
    const prev = this.chains.get(key) || Promise.resolve();
    const next = prev.catch(() => {}).then(() => this.writeNow(key, file, p));
    this.chains.set(key, next);
    next.finally(() => {
      if (this.chains.get(key) === next) this.chains.delete(key);
    }).catch(() => {});
    return next;
  }

  async writeNow(key, file, p) {
    const cur = this.files[key];
    if (p.gone) {
      this.close(key);
      await fs.promises.rm(file, { force: true });
      delete this.files[key];
      this.saveSoon();
      return { to: 0, gone: true };
    }
    const from = Number(p.from);
    const to = Number(p.to);
    if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from < 0 || to < from) throw Object.assign(new Error('bad range'), { status: 400 });
    const same = cur && (p.ino == null || cur.ino === p.ino);
    if (from > 0 && (!same || cur.to !== from)) return { need: same ? cur.to : 0 };
    if (from === 0 && cur && (cur.to > 0 || !same)) {
      // the Mac's file was made again (or another file took its name): a new copy, so readers start over. The new
      // file is made before the old one goes, so it cannot get the old one's inode number back.
      this.close(key);
      const tmp = `${file}.${process.pid}.new`;
      await fs.promises.writeFile(tmp, '', { mode: 0o600, flag: 'wx' });
      await fs.promises.rename(tmp, file);
      delete this.files[key];
    }
    const lines = Array.isArray(p.lines) ? p.lines : [];
    let end = from;
    const bufs = lines.map(([off, text]) => {
      const b = Buffer.from(`${String(text)}\n`);
      if (!Number.isSafeInteger(off) || off < end || off + b.length > to) throw Object.assign(new Error(`line at ${off} is outside ${end}..${to}`), { status: 400 });
      end = off + b.length;
      return [off, b];
    });
    const fd = await this.open(key, file);
    let i = 0;
    while (i < bufs.length) {
      // one write for lines that share disk blocks; the newline before each line is the Mac line before it ending
      let j = i + 1;
      while (j < bufs.length && bufs[j][0] - (bufs[j - 1][0] + bufs[j - 1][1].length) < GAP) j += 1;
      const start = Math.max(0, bufs[i][0] - 1);
      const stop = bufs[j - 1][0] + bufs[j - 1][1].length;
      const run = Buffer.alloc(stop - start);
      for (let k = i; k < j; k++) {
        const [off, b] = bufs[k];
        if (off > 0) run[off - 1 - start] = 10;
        b.copy(run, off - start);
      }
      await writeAll(fd, run, start);
      i = j;
    }
    const st = await fs.promises.stat(file);
    if (st.size < to) await new Promise((res, rej) => fs.ftruncate(fd, to, (e) => (e ? rej(e) : res())));
    this.files[key] = { ino: p.ino == null ? null : p.ino, to };
    this.saveSoon();
    return { to };
  }

  async open(key, file) {
    if (this.fds.has(key)) {
      const fd = this.fds.get(key);
      this.fds.delete(key);
      this.fds.set(key, fd);
      return fd;
    }
    await fs.promises.mkdir(path.dirname(file), { recursive: true });
    const w = await new Promise((res, rej) => fs.open(file, fs.constants.O_RDWR | fs.constants.O_CREAT, 0o600, (e, x) => (e ? rej(e) : res(x))));
    this.fds.set(key, w);
    while (this.fds.size > OPEN_MAX) this.close(this.fds.keys().next().value);
    return w;
  }

  close(key) {
    const fd = this.fds.get(key);
    if (fd == null) return;
    this.fds.delete(key);
    fs.close(fd, () => {});
  }

  saveSoon() {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.save();
    }, SAVE_MS);
    this.saveTimer.unref();
  }

  save() {
    const tmp = `${this.stateFile}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ v: 1, files: this.files }), { mode: 0o600 });
    fs.renameSync(tmp, this.stateFile);
  }

  /* Files copied and the bytes they hold on disk (holes take none). */
  async usage() {
    let files = 0;
    let logical = 0;
    let disk = 0;
    for (const key of Object.keys(this.files)) {
      const [kind, ...rest] = key.split(':');
      try {
        const st = await fs.promises.stat(this.pathOf(kind, rest.join(':')));
        files += 1;
        logical += st.size;
        disk += st.blocks * 512;
      } catch (e) {
        if (e.code !== 'ENOENT') throw e;
      }
    }
    return { files, logical, disk };
  }

  shutdown() {
    clearTimeout(this.saveTimer);
    this.saveTimer = null;
    this.save();
    for (const key of [...this.fds.keys()]) this.close(key);
  }
}

function writeAll(fd, buf, pos) {
  return new Promise((res, rej) => {
    const step = (off) => {
      if (off >= buf.length) return res();
      fs.write(fd, buf, off, buf.length - off, pos + off, (e, n) => (e ? rej(e) : step(off + n)));
    };
    step(0);
  });
}

module.exports = { Mirror, relOk };
