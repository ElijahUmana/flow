'use strict';
// What a conversation said last, read from its Claude Code transcript (the append-only JSONL Flow Ask indexes too), for
// the workspace agent: the owner's prompts and Claude's replies with the tools it used, each with its uuid, time and
// byte offset (ASK.md's turn `where`), and when it was last prompted and last written. Read at the moment of asking, so
// it is as fresh as the file.

const fs = require('fs');
const path = require('path');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CHUNK = 512 * 1024;
const MAX_READ = 16 * 1024 * 1024;   // past this much of a transcript's tail the turns asked for are not looked for
const TEXT_MAX = 1200;

/* Where each conversation's transcript is. One listing of every project folder serves every lookup (the owner's Mac
   has some 3,000 transcripts) and is made again at most every RESCAN_MS; a conversation it does not have is looked for
   in each known folder, so one started a moment ago is found at once, and a miss is remembered for MISS_MS. */
const RESCAN_MS = 3000, MISS_MS = 1000;
const where = { root: '', dirs: [], files: new Map(), misses: new Map(), at: -Infinity };
function scan(root) {
  where.root = root;
  where.dirs = [];
  where.files = new Map();
  where.misses = new Map();
  where.at = Date.now();
  let dirs;
  try {
    dirs = fs.readdirSync(root, { withFileTypes: true });
  } catch (e) {
    if (e.code === 'ENOENT') return;
    throw e;
  }
  for (const d of dirs) {
    if (!d.isDirectory()) continue;
    const dir = path.join(root, d.name);
    let list;
    try {
      list = fs.readdirSync(dir);
    } catch (e) {
      if (e.code === 'ENOENT' || e.code === 'ENOTDIR') continue;
      throw e;
    }
    where.dirs.push(dir);
    for (const f of list) if (f.endsWith('.jsonl') && !where.files.has(f)) where.files.set(f, path.join(dir, f));
  }
}
function find(claudeDir, sessionId) {
  if (!UUID_RE.test(String(sessionId || ''))) return null;
  const root = path.join(claudeDir, 'projects'), name = `${sessionId}.jsonl`, now = Date.now();
  const known = where.root === root && where.files.get(name);
  if (known && fs.existsSync(known)) return known;
  if (where.root !== root || now - where.at >= RESCAN_MS) {
    scan(root);
    if (where.files.has(name)) return where.files.get(name);
  } else if (now - (where.misses.get(name) || -Infinity) < MISS_MS) {
    return null;
  } else {
    for (const dir of where.dirs) {
      const f = path.join(dir, name);
      if (fs.existsSync(f)) { where.files.set(name, f); return f; }
    }
  }
  where.misses.set(name, now);
  return null;
}

const clip = (s, n = TEXT_MAX) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
// a reply keeps its end: Claude closes most turns by saying what it did, found or decided
const clipEnd = (s, n = TEXT_MAX) => (s.length > n ? `…${s.slice(s.length - n + 1)}` : s);
// Claude Code's own wrappers around what was typed (slash commands, their output, reminders) are not the owner's words
const WRAPPED = /^<(command-name|command-message|command-args|local-command-stdout|local-command-caveat|system-reminder|bash-input|bash-stdout|bash-stderr)>/;

function toolLine(b) {
  const i = b.input && typeof b.input === 'object' ? b.input : {};
  const what = i.command || i.file_path || i.path || i.pattern || i.url || i.query || i.description || i.prompt || '';
  return clip(`${b.name}${what ? `: ${String(what).replace(/\s+/g, ' ')}` : ''}`, 160);
}

/* One transcript line as a turn: { role: 'owner'|'claude', uuid, at, text, tools } or null (tool results, meta, ...). */
function turnOf(e, max = TEXT_MAX) {
  if (!e || typeof e !== 'object' || e.isMeta || e.isSidechain || !e.message) return null;
  const c = e.message.content;
  if (e.type === 'user') {
    const text = typeof c === 'string' ? c : Array.isArray(c) ? c.filter((b) => b && b.type === 'text').map((b) => b.text).join('\n') : '';
    if (!text.trim() || WRAPPED.test(text.trim()) || (Array.isArray(c) && c.some((b) => b && b.type === 'tool_result'))) return null;
    return { role: 'owner', uuid: e.uuid || null, at: Date.parse(e.timestamp) || 0, text: clip(text.trim(), max) };
  }
  if (e.type === 'assistant' && Array.isArray(c)) {
    const text = clip(c.filter((b) => b && b.type === 'text' && b.text).map((b) => b.text).join('\n').trim(), max);
    const tools = c.filter((b) => b && b.type === 'tool_use' && b.name).map(toolLine);
    if (!text && !tools.length) return null;
    return { role: 'claude', uuid: e.uuid || null, at: Date.parse(e.timestamp) || 0, text, tools };
  }
  return null;
}

/* The last `count` turns of a conversation, oldest first, read from the end of its transcript. One reply is one turn:
   Claude Code writes each block of it (text, each tool use, each tool result) as a line of its own, and they merge
   into the turn of the reply's first line (uuid, offset), with lastUuid its last; its text keeps its end, or with
   lastText is only its last text block (what the Workspace Bar shows as the reply). */
function recent(claudeDir, sessionId, count = 8, textMax = TEXT_MAX, lastText = false) {
  const file = find(claudeDir, sessionId);
  if (!file) return { sessionId, file: null, turns: [], lastPromptAt: 0, lastWriteAt: 0 };
  const st = fs.statSync(file);
  const fd = fs.openSync(file, 'r');
  const lines = [];   // { offset, text } newest first
  let end = st.size, carry = Buffer.alloc(0), read = 0, lastAt = 0;
  try {
    const turnsFound = () => lines.reduce((n, l) => n + (l.turn ? 1 : 0), 0);
    while (end > 0 && read < MAX_READ && turnsFound() < count * 4 + 8) {
      const start = Math.max(0, end - CHUNK), buf = Buffer.alloc(end - start);
      fs.readSync(fd, buf, 0, buf.length, start);
      read += buf.length;
      const all = Buffer.concat([buf, carry]);
      let cut = all.length;
      for (let i = all.length - 1; i >= 0; i--) {
        if (all[i] !== 0x0a) continue;
        const piece = all.subarray(i + 1, cut);
        cut = i;
        if (piece.length) lines.push(parse(piece, start + i + 1));
      }
      carry = all.subarray(0, cut);
      end = start;
      if (start === 0 && carry.length) { lines.push(parse(carry, 0)); carry = Buffer.alloc(0); }
    }
  } finally {
    fs.closeSync(fd);
  }
  function parse(buf, offset) {
    let e = null;
    try {
      e = JSON.parse(buf.toString('utf8'));
    } catch (err) {
      if (!(err instanceof SyntaxError)) throw err;
      return { offset, turn: null };
    }
    const at = e && Date.parse(e.timestamp);
    if (at && at > lastAt) lastAt = at;
    const turn = turnOf(e, textMax);
    return { offset, turn };
  }
  const turns = [];
  for (const l of lines.slice().reverse()) {
    if (!l.turn) continue;
    const t = { ...l.turn, offset: l.offset, where: { kind: 'turn', sessionId, uuid: l.turn.uuid, offset: l.offset, at: l.turn.at } };
    const prev = turns[turns.length - 1];
    if (prev && prev.role === 'claude' && t.role === 'claude') {
      prev.text = lastText ? t.text || prev.text : clipEnd([prev.text, t.text].filter(Boolean).join('\n'), textMax);
      if (lastText && t.text) prev.textAt = t.at;
      prev.tools = [...prev.tools, ...t.tools].slice(-12);
      prev.endAt = t.at;
      prev.lastUuid = t.uuid;
      continue;
    }
    if (lastText && t.role === 'claude') t.textAt = t.text ? t.at : 0;
    turns.push(t);
  }
  const owner = turns.filter((t) => t.role === 'owner');
  return {
    sessionId, file, turns: turns.slice(-count),
    lastPromptAt: owner.length ? owner[owner.length - 1].at : 0,
    lastWriteAt: lastAt || st.mtimeMs,
  };
}

/* When a conversation was last written (its transcript's mtime), 0 with none: a stat, for the states of many windows. */
function lastWrite(claudeDir, sessionId) {
  const file = find(claudeDir, sessionId);
  if (!file) return 0;
  try {
    return fs.statSync(file).mtimeMs;
  } catch (e) {
    if (e.code === 'ENOENT') return 0;
    throw e;
  }
}

/* The owner's own prompts in a conversation since `since` (epoch ms), newest last: what the safety check reads. */
function ownerSaid(claudeDir, sessionId, since = 0, count = 6) {
  return recent(claudeDir, sessionId, count * 3, 20000).turns.filter((t) => t.role === 'owner' && t.at >= since).slice(-count).map((t) => ({ at: t.at, text: t.text }));
}

module.exports = { find, recent, lastWrite, ownerSaid, turnOf };
